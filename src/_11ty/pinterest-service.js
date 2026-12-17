// Pinterest API v5 OAuth 2.0, encrypted token store, rate-limit retry client,
// board listing, and persistent sync configuration for WallDrop4K Admin Studio.
//
// Security boundaries:
// - Never reads/writes anything inside src/ or public artifacts; all state and encrypted
//   tokens reside under .cache/pinterest/ (gitignored, 0600 permissions).
// - Requests only least-privilege scopes: boards:read, pins:read.
// - Never returns access_token, refresh_token, or app secrets to browser code.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PINTEREST_API_BASE = "https://api.pinterest.com/v5";
const PINTEREST_AUTH_BASE = "https://www.pinterest.com/oauth/";
const PINTEREST_SCOPES = ["boards:read", "pins:read"];
const PINTEREST_CALLBACK_PATH = "/api/admin/pinterest/callback";
const STATE_COOKIE_NAME = "pinterest_oauth_nonce";

const CACHE_BASE_DIR = path.resolve(
  (process.env.WALLDROP_CACHE_DIR && process.env.WALLDROP_CACHE_DIR.trim()) || path.join(process.cwd(), ".cache")
);
const CACHE_DIR = path.join(CACHE_BASE_DIR, "pinterest");
const CREDS_PATH = path.join(CACHE_DIR, "credentials.enc.json");
const MASTER_KEY_PATH = path.join(CACHE_DIR, "master.key");
const CONFIG_PATH = path.join(CACHE_DIR, "config.json");

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 200;

if (!globalThis.__walldropPinterestOAuthStates) {
  globalThis.__walldropPinterestOAuthStates = new Map();
}
const pendingOAuthStates = globalThis.__walldropPinterestOAuthStates;

let inFlightRefreshPromise = null;

function ensureCacheDir() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

function getAppUrl() {
  const raw = String(process.env.APP_URL || "http://localhost:3000").trim();
  return raw.replace(/\/+$/, "");
}

function getExpectedOrigin() {
  return new URL(getAppUrl()).origin;
}

function getPinterestRedirectUri() {
  return `${getAppUrl()}${PINTEREST_CALLBACK_PATH}`;
}

function getAppCredentials() {
  const appId = String(process.env.PINTEREST_APP_ID || "").trim();
  const appSecret = String(process.env.PINTEREST_APP_SECRET || "").trim();
  return { appId, appSecret, configured: Boolean(appId && appSecret) };
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function getEncryptionKey() {
  const envKey = String(process.env.PINTEREST_TOKEN_ENCRYPTION_KEY || "").trim();
  if (envKey) {
    return {
      key: crypto.createHash("sha256").update(envKey, "utf8").digest(),
      source: "env",
    };
  }
  ensureCacheDir();
  if (!fs.existsSync(MASTER_KEY_PATH)) {
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(MASTER_KEY_PATH, generated, { mode: 0o600 });
  }
  const hex = fs.readFileSync(MASTER_KEY_PATH, "utf8").trim();
  return {
    key: Buffer.from(hex, "hex"),
    source: "workspace",
  };
}

function encryptTokenRecord(payload) {
  ensureCacheDir();
  const { key } = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CREDS_PATH, JSON.stringify(envelope, null, 2), { mode: 0o600 });
}

function decryptTokenRecord() {
  if (!fs.existsSync(CREDS_PATH)) return null;
  try {
    const envelope = JSON.parse(fs.readFileSync(CREDS_PATH, "utf8"));
    if (!envelope || !envelope.iv || !envelope.tag || !envelope.data) return null;
    const { key } = getEncryptionKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    return null;
  }
}

function defaultScheduleInterval() {
  const raw = Number(process.env.PINTEREST_SYNC_INTERVAL_MINUTES || 60);
  if (!Number.isFinite(raw) || raw < 5) return 60;
  return Math.min(1440, Math.round(raw));
}

function defaultConfig() {
  return {
    account: null,
    selectedBoard: null,
    schedule: {
      enabled: false,
      intervalMinutes: defaultScheduleInterval(),
      lastRunAt: null,
      lastSuccessAt: null,
      nextRunAt: null,
      lastError: null,
    },
    updatedAt: null,
  };
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return defaultConfig();
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const base = defaultConfig();
    return {
      account: parsed.account || null,
      selectedBoard: parsed.selectedBoard || null,
      schedule: {
        ...base.schedule,
        ...(parsed.schedule || {}),
      },
      updatedAt: parsed.updatedAt || null,
    };
  } catch {
    return defaultConfig();
  }
}

function saveConfig(nextConfig) {
  ensureCacheDir();
  const payload = {
    ...defaultConfig(),
    ...nextConfig,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return payload;
}

// ==========================================================
// OAuth 2.0 CSRF State & Callback Helpers
// ==========================================================
function createOAuthState() {
  const now = Date.now();
  for (const [key, entry] of pendingOAuthStates.entries()) {
    if (entry.expiresAt <= now) pendingOAuthStates.delete(key);
  }
  while (pendingOAuthStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingOAuthStates.keys().next().value;
    if (!oldest) break;
    pendingOAuthStates.delete(oldest);
  }
  const state = crypto.randomBytes(32).toString("hex");
  const nonce = crypto.randomBytes(32).toString("hex");
  pendingOAuthStates.set(state, {
    nonceHash: sha256Hex(nonce),
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce };
}

function consumeOAuthState(incomingState, cookieNonce) {
  if (!incomingState || !cookieNonce) return false;
  const entry = pendingOAuthStates.get(String(incomingState));
  if (!entry) return false;
  pendingOAuthStates.delete(String(incomingState));
  if (entry.expiresAt <= Date.now()) return false;

  const expected = Buffer.from(entry.nonceHash, "utf8");
  const actual = Buffer.from(sha256Hex(cookieNonce), "utf8");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function buildAuthorizeUrl(state) {
  const { appId, configured } = getAppCredentials();
  if (!configured) {
    const err = new Error(
      "Pinterest OAuth is not configured. Set PINTEREST_APP_ID and PINTEREST_APP_SECRET in server environment secrets."
    );
    err.status = 500;
    throw err;
  }
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: getPinterestRedirectUri(),
    response_type: "code",
    scope: PINTEREST_SCOPES.join(","),
    state,
  });
  return `${PINTEREST_AUTH_BASE}?${params.toString()}`;
}

function normalizeTokenResponse(tokenJson, existingRefreshToken = null) {
  const now = Date.now();
  const expiresInSec = Number(tokenJson.expires_in || 2592000);
  const refreshExpiresInSec = Number(
    tokenJson.refresh_token_expires_in || 5184000
  );
  return {
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token || existingRefreshToken || null,
    tokenType: tokenJson.token_type || "bearer",
    scope: tokenJson.scope || PINTEREST_SCOPES.join(","),
    expiresAt: now + expiresInSec * 1000,
    refreshExpiresAt:
      tokenJson.refresh_token || existingRefreshToken
        ? now + refreshExpiresInSec * 1000
        : null,
    obtainedAt: new Date(now).toISOString(),
  };
}

async function requestPinterestToken(formParams) {
  const { appId, appSecret, configured } = getAppCredentials();
  if (!configured) {
    throw new Error("PINTEREST_APP_ID and PINTEREST_APP_SECRET are required.");
  }
  const basicAuth = Buffer.from(`${appId}:${appSecret}`, "utf8").toString("base64");
  const res = await fetch(`${PINTEREST_API_BASE}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(formParams),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }
  if (!res.ok || !json.access_token) {
    const detail = json.message || json.error_description || json.error || `HTTP ${res.status}`;
    const err = new Error(`Pinterest token request failed: ${detail}`);
    err.status = res.status >= 400 ? res.status : 500;
    throw err;
  }
  return json;
}

async function refreshStoredTokens() {
  if (inFlightRefreshPromise) return inFlightRefreshPromise;

  inFlightRefreshPromise = (async () => {
    const current = decryptTokenRecord();
    if (!current || !current.refreshToken) {
      const err = new Error("Pinterest session expired and no refresh token is available. Re-connect Pinterest.");
      err.status = 401;
      throw err;
    }
    const tokenJson = await requestPinterestToken({
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
    });
    const next = normalizeTokenResponse(tokenJson, current.refreshToken);
    encryptTokenRecord(next);
    return next.accessToken;
  })();

  try {
    return await inFlightRefreshPromise;
  } finally {
    inFlightRefreshPromise = null;
  }
}

async function getValidAccessToken({ forceRefresh = false } = {}) {
  const creds = decryptTokenRecord();
  if (!creds || !creds.accessToken) {
    const err = new Error("Pinterest account is not connected.");
    err.status = 401;
    throw err;
  }
  const nearExpiry = Date.now() >= Number(creds.expiresAt || 0) - 5 * 60 * 1000;
  if (forceRefresh || nearExpiry) {
    return await refreshStoredTokens();
  }
  return creds.accessToken;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pinterestFetch(endpointPath, options = {}) {
  let token = await getValidAccessToken();
  let refreshedOnce = false;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(`${PINTEREST_API_BASE}${endpointPath}`, {
      ...options,
      headers: {
        Accept: "application/json",
        ...(options.headers || {}),
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 401 && !refreshedOnce) {
      refreshedOnce = true;
      token = await getValidAccessToken({ forceRefresh: true });
      continue;
    }

    if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
      const retryAfterSec = Number(res.headers.get("retry-after") || 0);
      const waitMs = retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 15000) : 700 * 2 ** (attempt - 1);
      await sleep(waitMs);
      continue;
    }

    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { message: text };
    }

    if (!res.ok) {
      const apiMsg = json.message || json.error || `Pinterest API error (${res.status})`;
      const code = json.code ? ` [${json.code}]` : "";
      const err = new Error(`${apiMsg}${code}`);
      err.status = res.status;
      err.pinterestCode = json.code || null;
      throw err;
    }
    return json;
  }
  throw new Error("Pinterest API request failed after retries.");
}

async function fetchUserAccount() {
  const data = await pinterestFetch("/user_account");
  return {
    username: data.username || "",
    accountType: data.account_type || "",
    businessName: data.business_name || "",
    profileImage: data.profile_image || "",
    websiteUrl: data.website_url || "",
  };
}

async function exchangeAuthorizationCode(code) {
  const tokenJson = await requestPinterestToken({
    grant_type: "authorization_code",
    code: String(code),
    redirect_uri: getPinterestRedirectUri(),
    continuous_refresh: "true",
  });
  const normalized = normalizeTokenResponse(tokenJson);
  encryptTokenRecord(normalized);

  let account = null;
  try {
    account = await fetchUserAccount();
  } catch (err) {
    console.warn("[pinterest] Connected, but /user_account lookup failed:", err.message);
  }

  const cfg = loadConfig();
  saveConfig({
    ...cfg,
    account,
  });

  return { account, scopes: normalized.scope };
}

async function disconnectAccount() {
  if (fs.existsSync(CREDS_PATH)) {
    fs.unlinkSync(CREDS_PATH);
  }
  const cfg = loadConfig();
  saveConfig({
    ...cfg,
    account: null,
    selectedBoard: null,
    schedule: {
      ...cfg.schedule,
      enabled: false,
      nextRunAt: null,
    },
  });
}

async function listBoards({ bookmark = null, pageSize = 50 } = {}) {
  const params = new URLSearchParams({
    page_size: String(Math.min(Math.max(Number(pageSize) || 50, 1), 100)),
  });
  if (bookmark) params.set("bookmark", String(bookmark));

  const data = await pinterestFetch(`/boards?${params.toString()}`);
  const items = Array.isArray(data.items) ? data.items : [];
  return {
    boards: items.map((b) => ({
      id: String(b.id),
      name: b.name || "Untitled Board",
      description: b.description || "",
      privacy: b.privacy || "PUBLIC",
      pinCount: Number(b.pin_count || 0),
      followerCount: Number(b.follower_count || 0),
      coverUrl:
        (b.media && b.media.image_cover_url) ||
        (b.media && Array.isArray(b.media.pin_thumbnail_urls) && b.media.pin_thumbnail_urls[0]) ||
        null,
    })),
    bookmark: data.bookmark || null,
  };
}

function updateConfig({ board, schedule } = {}) {
  const cfg = loadConfig();
  let nextBoard = cfg.selectedBoard;
  if (board !== undefined) {
    if (!board || !board.id) {
      nextBoard = null;
    } else {
      nextBoard = {
        id: String(board.id).trim(),
        name: String(board.name || "Selected Board").trim(),
        privacy: String(board.privacy || "PUBLIC").trim(),
        pinCount: Number(board.pinCount || 0),
      };
    }
  }

  const curSched = cfg.schedule || defaultConfig().schedule;
  let nextSched = { ...curSched };
  if (schedule && typeof schedule === "object") {
    const enabled = Boolean(schedule.enabled);
    const intervalRaw = Number(schedule.intervalMinutes || curSched.intervalMinutes || 60);
    const intervalMinutes = Math.min(1440, Math.max(5, Math.round(Number.isFinite(intervalRaw) ? intervalRaw : 60)));
    nextSched = {
      ...curSched,
      enabled,
      intervalMinutes,
      nextRunAt: enabled ? new Date(Date.now() + intervalMinutes * 60 * 1000).toISOString() : null,
    };
  }

  return saveConfig({
    ...cfg,
    selectedBoard: nextBoard,
    schedule: nextSched,
  });
}

function getPinterestStatus() {
  const { configured } = getAppCredentials();
  const creds = decryptTokenRecord();
  const cfg = loadConfig();
  const keyInfo = getEncryptionKey();
  const connected = Boolean(creds && creds.accessToken);
  const expiresAtIso = creds && creds.expiresAt ? new Date(creds.expiresAt).toISOString() : null;
  const refreshExpiresAtIso =
    creds && creds.refreshExpiresAt ? new Date(creds.refreshExpiresAt).toISOString() : null;

  return {
    configured,
    connected,
    scopes: creds && creds.scope ? String(creds.scope).split(/[,\s]+/).filter(Boolean) : PINTEREST_SCOPES,
    hasRefreshToken: Boolean(creds && creds.refreshToken),
    tokenExpiresAt: expiresAtIso,
    refreshExpiresAt: refreshExpiresAtIso,
    encryptionMode: keyInfo.source,
    redirectUri: getPinterestRedirectUri(),
    account: connected ? cfg.account : null,
    selectedBoard: cfg.selectedBoard || null,
    schedule: cfg.schedule,
    schedulingNote:
      "Schedule preferences persist on disk, and the background timer runs while the Node server stays warm. On scale-to-zero / static deployments where idle processes sleep, use Manual Sync or an external cron calling POST /api/admin/pinterest/sync.",
    stats: {
      totalDiscovered: 0,
      pendingReview: 0,
      alreadyImported: 0,
      failed: 0,
    },
  };
}

function renderOAuthCallbackHtml(success, errorMessage = "") {
  const payload = success
    ? { type: "OAUTH_AUTH_SUCCESS" }
    : { type: "OAUTH_AUTH_ERROR", error: String(errorMessage || "Pinterest authentication failed.") };
  const safeJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const statusText = success
    ? "Pinterest account connected. This window will close automatically."
    : "Pinterest connection could not complete. You can close this window and retry.";

  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Pinterest OAuth</title></head>
  <body style="font-family:system-ui,sans-serif;background:#07070b;color:#f2f2f7;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
    <div>
      <p>${statusText}</p>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = "/manage/";
        }
      })();
    </script>
  </body>
</html>`;
}

module.exports = {
  PINTEREST_CALLBACK_PATH,
  STATE_COOKIE_NAME,
  PINTEREST_SCOPES,
  parseCookies,
  getAppUrl,
  getExpectedOrigin,
  getPinterestRedirectUri,
  getAppCredentials,
  createOAuthState,
  consumeOAuthState,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  disconnectAccount,
  listBoards,
  updateConfig,
  getPinterestStatus,
  renderOAuthCallbackHtml,
  // Exported for testing token encryption/refresh cleanly
  encryptTokenRecord,
  decryptTokenRecord,
  pinterestFetch,
};
