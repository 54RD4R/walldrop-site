// Unified Node.js server for WallDrop4K:
// - Serves the Eleventy-generated static site (_site/) on port 3000 (0.0.0.0)
// - Runs Eleventy watch/rebuild cleanly in the background
// - Delivers 3-resolution & screen-matched downloads with Content-Disposition: attachment
// - Serves ONNX Runtime Web assets and verified Real-ESRGAN weights for browser-side AI upscaling
// - Provides GitHub-integrated Admin Studio API (/api/admin/*)
const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const matter = require("gray-matter");
const sharp = require("sharp");
sharp.concurrency(2);
sharp.cache({ files: 0, memory: 48 });
const Eleventy = require("@11ty/eleventy");

const { readImageMeta } = require("./src/_11ty/image-meta.js");
const {
  buildWallpaperVariants,
  cleanupWallpaperGeneratedAssets,
} = require("./src/_11ty/variant-helpers.js");
const {
  UpscaleError,
  getUpscaleCapabilities,
  ensureModelCached,
  saveBrowserUpscaledMaster,
  upscaleWallpaper,
} = require("./src/_11ty/upscale-service.js");
const {
  GITHUB_MAX_FILE_BYTES,
  validateFileForGitHub,
} = require("./src/_11ty/storage-service.js");
const {
  getRepoConfig,
  verifyRepoPushAccess,
  getBranchHeadAndTree,
  fetchRepoFile,
  commitTreeChanges,
  deleteRepoFile,
  syncWallpaperToGitHub,
  syncFilesToGitHub,
} = require("./src/_11ty/github-sync.js");
const {
  WALLPAPERS_DIR,
  ARTICLES_DIR,
  ASSETS_WALLPAPERS_DIR,
  CACHE_DOWNLOADS_DIR,
  sanitizeSlug,
  resolveConfined,
  resolveWebAssetPath,
  normalizeSeoInput,
  loadArticleRecord,
  listArticles,
  loadAllSettings,
  saveSettingsBundle,
  scanAssetHealth,
  deleteOrphanedAsset,
  findDuplicateLocalAsset,
  getAssetRefCount,
} = require("./src/_11ty/admin-store.js");
const {
  PINTEREST_CALLBACK_PATH,
  STATE_COOKIE_NAME,
  parseCookies,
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
} = require("./src/_11ty/pinterest-service.js");
const {
  MetadataAiError,
  getAiMetadataCapabilities,
  analyzeWallpaperMetadata,
} = require("./src/_11ty/metadata-ai-service.js");

const PORT = Number(process.env.PORT || 3000);
const SITE_DIR = path.join(__dirname, "_site");
const CACHE_BASE_DIR = path.resolve(
  (process.env.WALLDROP_CACHE_DIR && process.env.WALLDROP_CACHE_DIR.trim()) || path.join(__dirname, ".cache")
);
const rawSessionSecret = process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.trim();
const SESSION_SIGNING_KEY = rawSessionSecret
  ? crypto.createHash("sha256").update(rawSessionSecret, "utf8").digest()
  : crypto.randomBytes(32);
const CLAIMED_AUTH_PATH = path.join(CACHE_BASE_DIR, "admin-auth.json");
const ALLOWED_DECODED_FORMATS = new Set(["png", "jpeg", "webp", "avif"]);

const app = express();
// Trust Nginx upstream TLS headers (X-Forwarded-Proto: https) so Secure; SameSite=None cookies work cleanly
app.set("trust proxy", 1);
app.use(express.json({ limit: "4mb" }));

function constantTimeMatch(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function loadClaimedAuth() {
  if (!fs.existsSync(CLAIMED_AUTH_PATH)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(CLAIMED_AUTH_PATH, "utf8"));
    if (parsed && parsed.salt && parsed.hash) return parsed;
  } catch {
    return null;
  }
  return null;
}

function saveClaimedAuth(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(secret), salt, 64).toString("hex");
  fs.mkdirSync(path.dirname(CLAIMED_AUTH_PATH), { recursive: true });
  fs.writeFileSync(CLAIMED_AUTH_PATH, JSON.stringify({ salt, hash, claimedAt: new Date().toISOString() }, null, 2));
}

function verifyClaimedSecret(secret) {
  const rec = loadClaimedAuth();
  if (!rec || !secret) return false;
  const candidate = crypto.scryptSync(String(secret), rec.salt, 64);
  const stored = Buffer.from(rec.hash, "hex");
  if (candidate.length !== stored.length) return false;
  return crypto.timingSafeEqual(candidate, stored);
}

function getEnvAdminSecret() {
  return (process.env.ADMIN_SECRET && process.env.ADMIN_SECRET.trim()) || "";
}

function isAdminSetupPending() {
  return !getEnvAdminSecret() && !loadClaimedAuth();
}

function verifySecretAgainstConfigured(secret) {
  const envSecret = getEnvAdminSecret();
  if (envSecret) return constantTimeMatch(secret, envSecret);
  return verifyClaimedSecret(secret);
}

function issueAdminSessionToken() {
  const payload = Buffer.from(
    JSON.stringify({ role: "admin", iat: Date.now(), exp: Date.now() + 12 * 60 * 60 * 1000 })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SIGNING_KEY).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyAdminSessionToken(token) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", SESSION_SIGNING_KEY).update(payload).digest("base64url");
  if (!constantTimeMatch(sig, expected)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed && parsed.role === "admin" && Number(parsed.exp) > Date.now();
  } catch {
    return false;
  }
}

// Eleventy build serialization so rapid admin saves never race
let buildPromise = null;
let rebuildQueued = false;

async function runEleventyBuild() {
  if (buildPromise) {
    rebuildQueued = true;
    return buildPromise;
  }
  buildPromise = (async () => {
    try {
      const dataPrefix = path.join(__dirname, "src", "_data") + path.sep;
      const eleventyCfgPath = path.join(__dirname, ".eleventy.js");
      for (const key of Object.keys(require.cache)) {
        if (key.startsWith(dataPrefix) || key === eleventyCfgPath || key.endsWith(".11tydata.js")) {
          delete require.cache[key];
        }
      }
      try {
        const TemplateContent = require("@11ty/eleventy/src/TemplateContent");
        if (TemplateContent && TemplateContent._inputCache) TemplateContent._inputCache.clear();
        if (TemplateContent && TemplateContent._compileCache) TemplateContent._compileCache.clear();
      } catch {
        // fallback if Eleventy internals differ
      }
      const elev = new Eleventy("src", "_site", { configPath: ".eleventy.js" });
      await elev.write();
    } catch (err) {
      console.error("[eleventy] Build error:", err);
    } finally {
      buildPromise = null;
      if (rebuildQueued) {
        rebuildQueued = false;
        await runEleventyBuild();
      }
    }
  })();
  return buildPromise;
}

// Multer storage for uploaded wallpapers (saves untouched original to src/assets/wallpapers/)
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(ASSETS_WALLPAPERS_DIR, { recursive: true });
      cb(null, ASSETS_WALLPAPERS_DIR);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || ".png").toLowerCase();
      const base = path
        .basename(file.originalname || "wallpaper", ext)
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "") || "wallpaper";
      const candidate = `${base}${ext}`;
      if (!fs.existsSync(path.join(ASSETS_WALLPAPERS_DIR, candidate))) {
        return cb(null, candidate);
      }
      return cb(null, `${base}-${Date.now().toString(36)}${ext}`);
    },
  }),
  limits: { fileSize: GITHUB_MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error("Only PNG, JPG, WebP, or AVIF images are allowed."));
  },
});

const uploadUpscaled = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: GITHUB_MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(png|webp|jpeg|jpg)$/i.test(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error("Upscaled master must be PNG, WebP, or JPG."));
  },
});

const uploadAnalyzeMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: GITHUB_MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error("Only PNG, JPG, WebP, or AVIF images are allowed."));
  },
});

async function inspectAndDeduplicateUpload(imgFile) {
  if (!imgFile) return { filePath: null, webPath: "", warning: null, deduplicatedFrom: null };
  const stat = fs.statSync(imgFile.path);
  const sizeCheck = validateFileForGitHub(imgFile.originalname || imgFile.filename, stat.size);
  if (!sizeCheck.ok) {
    if (fs.existsSync(imgFile.path)) fs.unlinkSync(imgFile.path);
    const err = new Error(sizeCheck.error);
    err.status = 413;
    throw err;
  }

  let meta;
  try {
    meta = await sharp(imgFile.path).metadata();
  } catch {
    if (fs.existsSync(imgFile.path)) fs.unlinkSync(imgFile.path);
    const err = new Error(`Uploaded file "${imgFile.originalname || imgFile.filename}" is not a valid image.`);
    err.status = 400;
    throw err;
  }

  if (!meta || !ALLOWED_DECODED_FORMATS.has(String(meta.format || "").toLowerCase())) {
    if (fs.existsSync(imgFile.path)) fs.unlinkSync(imgFile.path);
    const err = new Error("Unsupported decoded image format. Allowed: PNG, JPG, WebP, AVIF.");
    err.status = 400;
    throw err;
  }

  const buf = fs.readFileSync(imgFile.path);
  const duplicate = findDuplicateLocalAsset(buf, imgFile.filename);
  if (duplicate) {
    if (fs.existsSync(imgFile.path)) fs.unlinkSync(imgFile.path);
    return {
      filePath: path.join(ASSETS_WALLPAPERS_DIR, duplicate.filename),
      webPath: duplicate.webPath,
      warning: sizeCheck.warning,
      deduplicatedFrom: duplicate.webPath,
      meta,
    };
  }

  return {
    filePath: imgFile.path,
    webPath: `/assets/wallpapers/${imgFile.filename}`,
    warning: sizeCheck.warning,
    deduplicatedFrom: null,
    meta,
  };
}

// Serve ONNX Runtime Web runtime bundles and WASM backends from same-origin
app.use(
  "/vendor/ort",
  express.static(path.join(__dirname, "node_modules", "onnxruntime-web", "dist"), {
    maxAge: "30d",
    immutable: true,
  })
);

// Admin auth middleware:
// - Verifies HMAC-signed session token, configured/claimed admin secret, or verified GitHub push PAT.
// - Never permits unauthenticated visitors to mutate content or invoke server GITHUB_TOKEN.
async function resolveAdminContext(req, res, next) {
  const providedSecret = req.get("X-Admin-Secret") || "";
  const authHeader = req.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const headerGh = (req.get("X-GitHub-Token") || "").trim();
  const isSessionBearer = verifyAdminSessionToken(bearer);
  const isSecretAuthed =
    isSessionBearer ||
    (providedSecret && verifySecretAgainstConfigured(providedSecret)) ||
    (bearer && verifySecretAgainstConfigured(bearer));

  const explicitGh = headerGh || (!isSessionBearer && !verifySecretAgainstConfigured(bearer) ? bearer : "");
  const ghToken = (explicitGh || (isSecretAuthed ? process.env.GITHUB_TOKEN || "" : "")).trim();

  if (isSecretAuthed) {
    req.adminAuth = { mode: getEnvAdminSecret() ? "secret" : "claimed", ghToken };
    return next();
  }

  if (explicitGh) {
    try {
      const { repo } = getRepoConfig(req.get("X-GitHub-Repo"));
      const check = await verifyRepoPushAccess(explicitGh, repo);
      if (check.ok) {
        req.adminAuth = { mode: "github", ghToken: explicitGh, repo };
        return next();
      }
    } catch {
      // fall through to 401
    }
  }

  return res.status(401).json({
    ok: false,
    error: isAdminSetupPending()
      ? "Set up an admin passcode first to unlock Admin Studio."
      : "Admin authentication required.",
    code: isAdminSetupPending() ? "SETUP_REQUIRED" : "UNAUTHORIZED",
  });
}

app.post("/api/admin/claim", (req, res) => {
  if (!isAdminSetupPending()) {
    return res.status(409).json({
      ok: false,
      error: "Admin passcode is already configured. Sign in instead.",
    });
  }
  const secret = String((req.body && req.body.secret) || "").trim();
  if (secret.length < 4) {
    return res.status(400).json({ ok: false, error: "Choose a passcode with at least 4 characters." });
  }
  saveClaimedAuth(secret);
  return res.status(201).json({ ok: true, mode: "claimed", token: issueAdminSessionToken() });
});

app.post("/api/admin/login", (req, res) => {
  if (isAdminSetupPending()) {
    return res.status(403).json({
      ok: false,
      error: "No admin passcode has been set yet. Complete first-run setup first.",
      code: "SETUP_REQUIRED",
    });
  }
  const secret = String((req.body && req.body.secret) || "");
  if (!verifySecretAgainstConfigured(secret)) {
    return res.status(401).json({ ok: false, error: "Invalid admin secret." });
  }
  return res.json({ ok: true, mode: getEnvAdminSecret() ? "secret" : "claimed", token: issueAdminSessionToken() });
});

// ==========================================================
// Public Capabilities & Three-Resolution Download Endpoint
// ==========================================================
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, siteBuilt: fs.existsSync(path.join(SITE_DIR, "index.html")) });
});

app.get("/api/capabilities", (_req, res) => {
  const upscale = getUpscaleCapabilities();
  const aiMeta = getAiMetadataCapabilities();
  const { repo, branch } = getRepoConfig();
  res.json({
    upscaleAvailable: upscale.available,
    upscaleMode: upscale.mode,
    upscaleProvider: upscale.provider,
    defaultModel: upscale.defaultModel,
    models: upscale.models,
    aiMetadataAvailable: aiMeta.available,
    aiMetadataModel: aiMeta.model,
    storage: upscale.storage,
    githubRepo: repo,
    githubBranch: branch,
    githubServerTokenConfigured: Boolean(process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()),
    pinterestConfigured: getAppCredentials().configured,
    pinterestRedirectUri: getPinterestRedirectUri(),
    adminAuthRequired: true,
    adminNeedsSetup: isAdminSetupPending(),
  });
});

app.get("/download/:slug/:tier", async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const tier = String(req.params.tier || "original").toLowerCase();
    const mdPath = path.join(WALLPAPERS_DIR, `${slug}.md`);

    if (!fs.existsSync(mdPath)) {
      return res.status(404).send("Wallpaper not found.");
    }

    const parsed = matter.read(mdPath);
    if (parsed.data.draft === true || parsed.data.status === "draft") {
      return res.status(404).send("Wallpaper not found.");
    }
    if (!parsed.data.image) {
      return res.status(404).send("Wallpaper image not available.");
    }

    const origRel = String(parsed.data.image).replace(/^\/+/, "");
    const origFsPath = path.join(__dirname, "src", origRel);
    if (!fs.existsSync(origFsPath)) {
      return res.status(404).send("Source wallpaper file not found.");
    }

    const origMeta = await readImageMeta(origFsPath);
    const variants = await buildWallpaperVariants({
      slug,
      imageWebPath: parsed.data.image,
      upscaledWebPath: parsed.data.upscaledImage || null,
      origMeta,
    });

    let chosen = null;
    if (tier === "original") {
      chosen = variants.original;
    } else if (tier === "4k" || tier === "uhd") {
      chosen = variants.uhd.available ? variants.uhd : null;
    } else if (tier === "2k" || tier === "qhd") {
      chosen = variants.qhd.available ? variants.qhd : null;
    } else if (tier === "screen") {
      const reqW = Number(req.query.w || 0);
      const reqH = Number(req.query.h || 0);
      const targetLong = Math.max(reqW, reqH);

      if (targetLong >= 640 && targetLong <= 4096) {
        // Pick the closest pre-built tier >= targetLong, or generate exact screen-fitted JPEG
        const match = variants.screenPool.find((p) => Math.max(p.width, p.height) >= targetLong);
        if (match && Math.abs(Math.max(match.width, match.height) - targetLong) <= 220) {
          chosen = match;
        } else {
          // Generate cached aspect-preserved screen-fitted file (never enlarging beyond master)
          const masterSource =
            variants.uhd && variants.uhd.source === "ai-upscaled" && parsed.data.upscaledImage
              ? path.join(__dirname, "src", String(parsed.data.upscaledImage).replace(/^\/+/, ""))
              : origFsPath;
          const masterMeta = await readImageMeta(masterSource);
          const masterLong = Math.max(masterMeta.width, masterMeta.height);
          const clampedLong = Math.min(targetLong, masterLong);

          const cacheDir = path.join(CACHE_DOWNLOADS_DIR, slug);
          fs.mkdirSync(cacheDir, { recursive: true });
          const customName = `screen-${clampedLong}.webp`;
          const customPath = path.join(cacheDir, customName);

          if (!fs.existsSync(customPath)) {
            await sharp(masterSource)
              .rotate()
              .resize({
                width: clampedLong,
                height: clampedLong,
                fit: "inside",
                withoutEnlargement: true,
                kernel: sharp.kernel.lanczos3,
              })
              .webp({ quality: 94, smartSubsample: true, effort: 2 })
              .toFile(customPath);
          }

          const customMeta = await sharp(customPath).metadata();
          const dlName = `walldrop4k-${slug}-${customMeta.width}x${customMeta.height}.webp`;
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Content-Disposition", `attachment; filename="${dlName}"`);
          return res.sendFile(customPath);
        }
      }
      if (!chosen) chosen = variants.screen;
    }

    if (!chosen || !chosen.url) {
      return res.status(404).send("Requested resolution variant is not available for this wallpaper.");
    }

    // Resolve file from _site (for generated downloads) or src (for untouched originals/upscaled)
    const relUrl = String(chosen.url).replace(/^\/+/, "");
    const candidateSite = path.join(SITE_DIR, relUrl);
    const candidateSrc = path.join(__dirname, "src", relUrl);
    const finalFile = fs.existsSync(candidateSite)
      ? candidateSite
      : fs.existsSync(candidateSrc)
      ? candidateSrc
      : null;

    if (!finalFile) {
      return res.status(404).send("Generated wallpaper file is missing.");
    }

    const downloadFilename = chosen.downloadName || `walldrop4k-${slug}-${chosen.width}x${chosen.height}.${chosen.ext || "jpg"}`;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadFilename}"`);
    return res.sendFile(finalFile);
  } catch (err) {
    console.error("[download] Error:", err);
    return res.status(500).send("Download failed.");
  }
});

// ==========================================================
// Real-ESRGAN ONNX Model Cache & Browser-Upscaled Master Upload
// ==========================================================
app.get("/api/admin/models/:modelId", resolveAdminContext, async (req, res) => {
  try {
    const spec = await ensureModelCached(req.params.modelId);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("X-Model-Sha256", spec.sha256);
    return res.sendFile(spec.localPath);
  } catch (err) {
    if (err instanceof UpscaleError) {
      return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
    }
    return res.status(500).json({ ok: false, error: err.message || "Failed to load model." });
  }
});

app.post(
  "/api/admin/wallpapers/:slug/upscaled-master",
  resolveAdminContext,
  uploadUpscaled.single("upscaledFile"),
  async (req, res) => {
    try {
      const slug = sanitizeSlug(req.params.slug);
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ ok: false, error: "Upscaled image file is required." });
      }
      const modelId = String((req.body && req.body.modelId) || "realesr-general-x4v3").trim();
      const backend = String((req.body && req.body.backend) || "webgpu").trim();
      const skipBuild = Boolean(req.body && (req.body.skipBuild === "true" || req.body.skipBuild === true));

      const result = await saveBrowserUpscaledMaster(slug, req.file.buffer, { modelId, backend });
      if (!skipBuild) {
        await runEleventyBuild();
      }
      const item = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });

      let githubSynced = null;
      if ((req.body && (req.body.syncGithub === "true" || req.body.syncGithub === true)) && req.adminAuth.ghToken) {
        const { repo, branch } = getRepoConfig(req.body.githubRepo);
        const assetRelPaths = [
          item.image ? `src${item.image}` : null,
          ...(item.variants && Array.isArray(item.variants.repoPaths) ? item.variants.repoPaths : []),
        ].filter(Boolean);
        githubSynced = await syncWallpaperToGitHub({
          token: req.adminAuth.ghToken,
          repo,
          branch,
          slug,
          mdRelPath: `src/wallpapers/${slug}.md`,
          assetRelPaths,
        });
      }

      return res.json({ ok: true, slug, ...result, item, githubSynced });
    } catch (err) {
      if (err instanceof UpscaleError) {
        return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
      }
      console.error("[upscale:upload] Unexpected error:", err);
      return res.status(500).json({ ok: false, error: err.message || "Failed to save upscaled master." });
    }
  }
);

app.post("/api/upscale/:slug", resolveAdminContext, async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const force = Boolean(req.body && req.body.force);
    const skipBuild = Boolean(req.body && req.body.skipBuild);
    const result = await upscaleWallpaper(slug, { force });
    if (!skipBuild) {
      await runEleventyBuild();
    }
    return res.json({ ok: true, slug, ...result });
  } catch (err) {
    if (err instanceof UpscaleError) {
      return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
    }
    console.error("[upscale] Unexpected error:", err);
    return res.status(500).json({ ok: false, error: err.message || "Upscale failed." });
  }
});

// ==========================================================
// Admin Studio API (GitHub + Workspace Wallpapers & Variants)
// ==========================================================
function isDraftFrontmatter(data) {
  return Boolean(data && (data.draft === true || data.status === "draft"));
}

function removeBuiltWallpaperOutput(slug, { removeAssets = false, removedWebRefs = [] } = {}) {
  try {
    const cleanSlug = sanitizeSlug(slug);
    if (!cleanSlug) return;
    const targets = [path.join(SITE_DIR, "wallpaper", cleanSlug)];
    if (removeAssets) {
      targets.push(
        path.join(SITE_DIR, "assets", "variants", cleanSlug),
        path.join(SITE_DIR, "assets", "downloads", cleanSlug),
        path.join(SITE_DIR, "assets", "previews", `${cleanSlug}-thumb.webp`),
        path.join(SITE_DIR, "assets", "previews", `${cleanSlug}-display.webp`)
      );
      for (const webRef of removedWebRefs) {
        if (webRef && webRef.startsWith("/assets/")) {
          const rel = webRef.replace(/^\/+/, "");
          targets.push(resolveConfined(SITE_DIR, rel));
        }
      }
    }
    for (const target of targets) {
      if (target && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[eleventy] Stale _site cleanup warning:", err.message);
  }
}

async function loadWallpaperRecord(file, { persistToRepo = false } = {}) {
  const slug = path.basename(file, ".md");
  const full = resolveConfined(WALLPAPERS_DIR, file);
  const parsed = matter.read(full);
  const imgFs = resolveWebAssetPath(parsed.data.image);
  const imageExists = Boolean(imgFs && fs.existsSync(imgFs));
  const draft = isDraftFrontmatter(parsed.data);

  let meta = null;
  let variants = null;
  if (imageExists) {
    try {
      meta = await readImageMeta(imgFs);
      variants = await buildWallpaperVariants({
        slug,
        imageWebPath: parsed.data.image,
        upscaledWebPath: parsed.data.upscaledImage || null,
        origMeta: meta,
        persistToRepo,
      });
    } catch (err) {
      console.warn(`[admin] Could not inspect ${slug}:`, err.message);
    }
  }

  return {
    slug,
    title: parsed.data.title || slug,
    frontmatterSlug: parsed.data.slug || slug,
    category: parsed.data.category || "desktop",
    subcategory: parsed.data.subcategory || "4k",
    image: parsed.data.image || null,
    upscaledImage: parsed.data.upscaledImage || null,
    upscaledProvider: parsed.data.upscaledProvider || null,
    imageAlt: parsed.data.imageAlt || "",
    tags: Array.isArray(parsed.data.tags) ? parsed.data.tags : [],
    date: parsed.data.date || null,
    featured: Boolean(parsed.data.featured),
    trending: Boolean(parsed.data.trending),
    draft,
    status: draft ? "draft" : "published",
    seo: parsed.data.seo || {},
    body: parsed.content.trim(),
    imageExists,
    meta,
    variants,
    url: `/wallpaper/${slug}/`,
  };
}

function collectWallpaperSyncRelPaths(record) {
  const paths = [];
  if (record.image) paths.push(`src${record.image}`);
  if (record.seo && record.seo.ogImage && String(record.seo.ogImage).startsWith("/")) {
    paths.push(`src${record.seo.ogImage}`);
  }
  if (record.variants && Array.isArray(record.variants.repoPaths)) {
    paths.push(...record.variants.repoPaths);
  }
  return Array.from(new Set(paths));
}

function removeUploadedTemps(...files) {
  for (const f of files) {
    if (f && f.path && fs.existsSync(f.path)) {
      try {
        fs.unlinkSync(f.path);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

const uploadWallpaperFields = upload.fields([
  { name: "imageFile", maxCount: 1 },
  { name: "ogImageFile", maxCount: 1 },
]);

app.post("/api/admin/github/verify", async (req, res) => {
  try {
    const providedSecret = req.get("X-Admin-Secret") || "";
    const authHeader = req.get("Authorization") || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const isAdminAuthed =
      verifyAdminSessionToken(bearer) ||
      (providedSecret && verifySecretAgainstConfigured(providedSecret)) ||
      (bearer && verifySecretAgainstConfigured(bearer));

    const suppliedToken = String((req.body && req.body.token) || req.get("X-GitHub-Token") || "").trim();
    const token = suppliedToken || (isAdminAuthed ? (process.env.GITHUB_TOKEN || "").trim() : "");
    if (!token) {
      return res.status(401).json({ ok: false, error: "GitHub token is required." });
    }

    const { repo, branch } = getRepoConfig((req.body && req.body.repo) || req.get("X-GitHub-Repo"));
    const result = await verifyRepoPushAccess(token, repo);
    if (!result.ok) {
      return res.status(result.status).json(result);
    }
    return res.json({
      ok: true,
      repo: result.repo,
      branch,
      private: result.private,
      sizeKb: result.sizeKb,
      adminToken: issueAdminSessionToken(),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/github/status", resolveAdminContext, async (req, res) => {
  try {
    const { repo, branch } = getRepoConfig(req.query.repo || req.get("X-GitHub-Repo"));
    if (!req.adminAuth.ghToken) {
      return res.json({
        ok: true,
        connected: false,
        repo,
        branch,
        message: "No active GitHub token configured for this session.",
      });
    }
    const access = await verifyRepoPushAccess(req.adminAuth.ghToken, repo);
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, connected: false, repo, branch, error: access.error });
    }
    const tree = await getBranchHeadAndTree(req.adminAuth.ghToken, access.repo, branch);
    let assetFiles = 0;
    let assetBytes = 0;
    let wallpaperDocs = 0;
    for (const [p, entry] of tree.treeByPath.entries()) {
      if (p.startsWith("src/assets/")) {
        assetFiles += 1;
        assetBytes += entry.size || 0;
      } else if (p.startsWith("src/wallpapers/") && p.endsWith(".md")) {
        wallpaperDocs += 1;
      }
    }
    return res.json({
      ok: true,
      connected: true,
      repo: access.repo,
      branch,
      headSha: tree.headSha,
      sizeKb: access.sizeKb,
      wallpaperDocs,
      assetFiles,
      assetBytes,
      truncated: tree.truncated,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/github/file", resolveAdminContext, async (req, res) => {
  try {
    const token = req.adminAuth.ghToken;
    if (!token) {
      return res.status(401).json({ ok: false, error: "GitHub token required to retrieve files from repository." });
    }
    const repoPath = String(req.query.path || "").trim().replace(/^\/+/, "");
    if (!repoPath || repoPath.includes("..")) {
      return res.status(400).json({ ok: false, error: "Valid repository file path is required." });
    }
    const { repo, branch } = getRepoConfig(req.query.repo || req.get("X-GitHub-Repo"));
    const fetched = await fetchRepoFile(token, repo, branch, repoPath);
    if (!fetched) {
      return res.status(404).json({ ok: false, error: `File not found in ${repo}@${branch}: ${repoPath}` });
    }

    const ext = path.extname(repoPath).toLowerCase();
    const mimeMap = {
      ".webp": "image/webp",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".avif": "image/avif",
      ".md": "text/markdown; charset=utf-8",
      ".json": "application/json; charset=utf-8",
    };
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-GitHub-Sha", fetched.sha || "");
    res.setHeader("Content-Type", mimeMap[ext] || "application/octet-stream");
    return res.send(fetched.buffer);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/github/pull/:slug", resolveAdminContext, async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const token = (req.body && req.body.token) || req.adminAuth.ghToken;
    if (!token) {
      return res.status(401).json({ ok: false, error: "GitHub token required to pull from repository." });
    }
    const { repo, branch } = getRepoConfig(req.body && req.body.repo);
    const mdRelPath = `src/wallpapers/${slug}.md`;
    const mdRemote = await fetchRepoFile(token, repo, branch, mdRelPath);
    if (!mdRemote) {
      return res.status(404).json({ ok: false, error: `Wallpaper "${slug}" not found in ${repo}@${branch}.` });
    }

    const mdLocalPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
    fs.mkdirSync(WALLPAPERS_DIR, { recursive: true });
    fs.writeFileSync(mdLocalPath, mdRemote.buffer);

    const parsed = matter(mdRemote.buffer.toString("utf8"));
    const remoteAssetsToPull = [];
    if (parsed.data && parsed.data.image) remoteAssetsToPull.push(`src${parsed.data.image}`);
    if (parsed.data && parsed.data.upscaledImage) remoteAssetsToPull.push(`src${parsed.data.upscaledImage}`);
    if (parsed.data && parsed.data.seo && parsed.data.seo.ogImage) {
      remoteAssetsToPull.push(`src${parsed.data.seo.ogImage}`);
    }

    const pulledAssets = [];
    for (const rel of Array.from(new Set(remoteAssetsToPull))) {
      const cleanRel = rel.replace(/^\/+/, "");
      const localAbs = resolveConfined(__dirname, cleanRel);
      const fileRemote = await fetchRepoFile(token, repo, branch, cleanRel);
      if (fileRemote) {
        fs.mkdirSync(path.dirname(localAbs), { recursive: true });
        fs.writeFileSync(localAbs, fileRemote.buffer);
        pulledAssets.push(cleanRel);
      }
    }

    const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
    await runEleventyBuild();
    return res.json({ ok: true, slug, repo, branch, pulledAssets, item: record });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/rebuild", resolveAdminContext, async (_req, res) => {
  try {
    await runEleventyBuild();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/wallpapers", resolveAdminContext, async (_req, res) => {
  try {
    const files = fs.readdirSync(WALLPAPERS_DIR).filter((f) => f.endsWith(".md"));
    const items = await Promise.all(files.map((f) => loadWallpaperRecord(f)));
    items.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    res.json({ ok: true, items });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post(
  "/api/admin/wallpapers/analyze-metadata",
  resolveAdminContext,
  uploadAnalyzeMemory.single("imageFile"),
  async (req, res) => {
    try {
      let imageBuffer = req.file && req.file.buffer ? req.file.buffer : null;

      if (!imageBuffer && req.body && req.body.slug) {
        const slug = sanitizeSlug(req.body.slug);
        if (!slug) {
          return res.status(400).json({ ok: false, error: "Invalid wallpaper slug." });
        }
        const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
        if (!fs.existsSync(mdPath)) {
          return res.status(404).json({ ok: false, error: `Wallpaper "${slug}" not found.` });
        }
        const parsed = matter.read(mdPath);
        const imgFsPath = resolveWebAssetPath(parsed.data && parsed.data.image);
        if (!imgFsPath || !fs.existsSync(imgFsPath)) {
          return res.status(404).json({ ok: false, error: "Existing wallpaper source image not found." });
        }
        imageBuffer = fs.readFileSync(imgFsPath);
      }

      if (!imageBuffer) {
        return res.status(400).json({
          ok: false,
          error: "Select a wallpaper image first before running AI metadata analysis.",
        });
      }

      const result = await analyzeWallpaperMetadata({ imageBuffer });
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof MetadataAiError) {
        return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
      }
      console.error("[admin:analyze-metadata] Error:", err.message);
      return res.status(err.status || 500).json({ ok: false, error: err.message || "AI metadata analysis failed." });
    }
  }
);

app.post("/api/admin/wallpapers", resolveAdminContext, uploadWallpaperFields, async (req, res) => {
  const imgFile = req.files && req.files.imageFile && req.files.imageFile[0];
  const ogFile = req.files && req.files.ogImageFile && req.files.ogImageFile[0];
  try {
    const title = String(req.body.title || "").trim();
    const slug = sanitizeSlug(req.body.slug || title);
    if (!title || !slug) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(400).json({ ok: false, error: "Title and valid slug are required." });
    }

    const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
    if (fs.existsSync(mdPath)) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(409).json({ ok: false, error: `Wallpaper "${slug}" already exists.` });
    }

    const warnings = [];
    const inspectedImg = imgFile ? await inspectAndDeduplicateUpload(imgFile) : null;
    if (inspectedImg && inspectedImg.warning) warnings.push(inspectedImg.warning);

    const inspectedOg = ogFile ? await inspectAndDeduplicateUpload(ogFile) : null;
    if (inspectedOg && inspectedOg.warning) warnings.push(inspectedOg.warning);

    const imageWebPath = inspectedImg
      ? inspectedImg.webPath
      : req.body.image
      ? String(req.body.image).trim()
      : "";

    const ogWebPath = inspectedOg ? inspectedOg.webPath : req.body.seoOgImage;

    const tags = String(req.body.tags || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    const seoObj = normalizeSeoInput({
      seoTitle: req.body.seoTitle,
      seoDescription: req.body.seoDescription,
      seoOgImage: ogWebPath,
    });

    const isDraft = req.body.status === "draft" || req.body.draft === "true" || req.body.draft === true;
    const data = {
      title,
      slug,
      category: req.body.category === "mobile" ? "mobile" : "desktop",
      subcategory: String(req.body.subcategory || (req.body.category === "mobile" ? "iphone" : "4k")).trim(),
      image: imageWebPath,
      gradientClass: null,
      tags,
      date: req.body.date || new Date().toISOString(),
      featured: req.body.featured === "true" || req.body.featured === true,
      trending: req.body.trending === "true" || req.body.trending === true,
      draft: isDraft,
      status: isDraft ? "draft" : "published",
      imageAlt: String(req.body.imageAlt || title).trim(),
    };
    if (seoObj) data.seo = seoObj;

    const body = String(req.body.body || "").trim();
    fs.writeFileSync(mdPath, matter.stringify(body ? `${body}\n` : "", data), "utf8");

    const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
    await runEleventyBuild();

    let githubSynced = null;
    if ((req.body.syncGithub === "true" || req.body.syncGithub === true) && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      githubSynced = await syncWallpaperToGitHub({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        slug,
        mdRelPath: `src/wallpapers/${slug}.md`,
        assetRelPaths: collectWallpaperSyncRelPaths(record),
      });
    }

    res.status(201).json({
      ok: true,
      item: record,
      warnings,
      deduplicatedFrom: inspectedImg ? inspectedImg.deduplicatedFrom : null,
      githubSynced,
    });
  } catch (err) {
    removeUploadedTemps(imgFile, ogFile);
    console.error("[admin:create] Error:", err);
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/wallpapers/bulk", resolveAdminContext, upload.array("images", 30), async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  if (!files.length) {
    return res.status(400).json({ ok: false, error: "Select at least one image to upload." });
  }

  let itemsMeta = {};
  if (req.body && req.body.itemsMeta) {
    try {
      const parsed = JSON.parse(String(req.body.itemsMeta));
      if (Array.isArray(parsed)) {
        parsed.forEach((m, idx) => {
          if (m && typeof m === "object") {
            itemsMeta[String(idx)] = m;
            if (m.filename) itemsMeta[m.filename] = m;
          }
        });
      } else if (parsed && typeof parsed === "object") {
        itemsMeta = parsed;
      }
    } catch {
      removeUploadedTemps(...files);
      return res.status(400).json({ ok: false, error: "Invalid itemsMeta JSON payload." });
    }
  }

  const sharedCategory = String((req.body && req.body.category) || "auto").trim();
  const sharedSubcategory = String((req.body && req.body.subcategory) || "").trim();
  const sharedTags = String((req.body && req.body.tags) || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const sharedDraft = req.body && (req.body.status === "draft" || req.body.draft === "true" || req.body.draft === true);
  const sharedFeatured = req.body && (req.body.featured === "true" || req.body.featured === true);
  const sharedTrending = req.body && (req.body.trending === "true" || req.body.trending === true);
  const syncGithub = Boolean(req.body && (req.body.syncGithub === "true" || req.body.syncGithub === true));

  const created = [];
  const failed = [];
  const warnings = [];
  const upsertsMap = new Map();

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const override = itemsMeta[file.originalname] || itemsMeta[String(i)] || {};
    try {
      const inspected = await inspectAndDeduplicateUpload(file);
      if (inspected.warning) warnings.push(inspected.warning);

      const fallbackTitle = path
        .basename(file.originalname || "wallpaper", path.extname(file.originalname || ""))
        .replace(/[-_]+/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim() || "Untitled Wallpaper";

      const title = String(override.title || fallbackTitle).trim();
      const baseSlug = sanitizeSlug(override.slug || title) || `wallpaper-${Date.now().toString(36)}`;
      let slug = baseSlug;
      if (override.slug && fs.existsSync(resolveConfined(WALLPAPERS_DIR, `${slug}.md`))) {
        throw new Error(`Wallpaper "${slug}" already exists.`);
      }
      let suffix = 2;
      while (fs.existsSync(resolveConfined(WALLPAPERS_DIR, `${slug}.md`))) {
        slug = `${baseSlug}-${suffix++}`;
      }

      const rot = inspected.meta && inspected.meta.orientation >= 5;
      const w = inspected.meta ? (rot ? inspected.meta.height : inspected.meta.width) : 0;
      const h = inspected.meta ? (rot ? inspected.meta.width : inspected.meta.height) : 0;
      const rawCat = override.category || sharedCategory;
      const category = rawCat === "mobile" ? "mobile" : rawCat === "desktop" ? "desktop" : h > w ? "mobile" : "desktop";
      const subcategory = String(
        override.subcategory || sharedSubcategory || (category === "mobile" ? "iphone" : Math.max(w, h) >= 3840 ? "4k" : "ultra-hd")
      ).trim();

      const tags = Array.isArray(override.tags)
        ? override.tags.map((t) => String(t).trim()).filter(Boolean)
        : override.tags
        ? String(override.tags).split(",").map((t) => t.trim()).filter(Boolean)
        : sharedTags;

      const isDraft =
        override.status !== undefined
          ? override.status === "draft"
          : override.draft !== undefined
          ? Boolean(override.draft)
          : sharedDraft;

      const data = {
        title,
        slug,
        category,
        subcategory,
        image: inspected.webPath,
        gradientClass: null,
        tags,
        date: new Date().toISOString(),
        featured: override.featured !== undefined ? Boolean(override.featured) : sharedFeatured,
        trending: override.trending !== undefined ? Boolean(override.trending) : sharedTrending,
        draft: isDraft,
        status: isDraft ? "draft" : "published",
        imageAlt: String(override.imageAlt || `${title} wallpaper`).trim(),
      };

      const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
      fs.writeFileSync(mdPath, matter.stringify("", data), "utf8");

      const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
      created.push({
        item: record,
        deduplicatedFrom: inspected.deduplicatedFrom,
      });

      upsertsMap.set(`src/wallpapers/${slug}.md`, { repoPath: `src/wallpapers/${slug}.md`, fsPath: mdPath });
      for (const rel of collectWallpaperSyncRelPaths(record)) {
        const abs = path.join(__dirname, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          upsertsMap.set(rel, { repoPath: rel, fsPath: abs });
        }
      }
    } catch (err) {
      removeUploadedTemps(file);
      failed.push({ filename: file.originalname, error: err.message });
    }
  }

  if (created.length > 0) {
    await runEleventyBuild();
  }

  let githubSynced = null;
  if (syncGithub && req.adminAuth.ghToken && upsertsMap.size > 0) {
    try {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      githubSynced = await commitTreeChanges({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        message: `chore(wallpapers): bulk upload ${created.length} wallpaper(s)`,
        upserts: Array.from(upsertsMap.values()),
      });
    } catch (err) {
      return res.status(created.length ? 207 : err.status || 500).json({
        ok: false,
        error: err.message,
        created,
        failed,
        warnings,
      });
    }
  }

  return res.status(created.length ? 201 : 400).json({
    ok: created.length > 0,
    createdCount: created.length,
    failedCount: failed.length,
    created,
    failed,
    warnings,
    githubSynced,
    error: created.length === 0 && failed.length ? failed[0].error : undefined,
  });
});

app.put("/api/admin/wallpapers/:slug", resolveAdminContext, uploadWallpaperFields, async (req, res) => {
  const imgFile = req.files && req.files.imageFile && req.files.imageFile[0];
  const ogFile = req.files && req.files.ogImageFile && req.files.ogImageFile[0];
  try {
    const slug = sanitizeSlug(req.params.slug);
    const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
    if (!fs.existsSync(mdPath)) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(404).json({ ok: false, error: `Wallpaper "${slug}" not found.` });
    }

    const parsed = matter.read(mdPath);
    const data = { ...parsed.data };
    const warnings = [];
    const deleteRelPaths = [];

    if (req.body.title !== undefined) data.title = String(req.body.title).trim();
    if (req.body.category !== undefined) data.category = req.body.category === "mobile" ? "mobile" : "desktop";
    if (req.body.subcategory !== undefined) data.subcategory = String(req.body.subcategory).trim();
    if (req.body.imageAlt !== undefined) data.imageAlt = String(req.body.imageAlt).trim();
    if (req.body.featured !== undefined) data.featured = req.body.featured === "true" || req.body.featured === true;
    if (req.body.trending !== undefined) data.trending = req.body.trending === "true" || req.body.trending === true;
    if (req.body.status !== undefined || req.body.draft !== undefined) {
      const nextDraft = req.body.status === "draft" || req.body.draft === "true" || req.body.draft === true;
      data.draft = nextDraft;
      data.status = nextDraft ? "draft" : "published";
    }
    if (req.body.tags !== undefined) {
      data.tags = Array.isArray(req.body.tags)
        ? req.body.tags
        : String(req.body.tags)
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
    }

    const inspectedImg = imgFile ? await inspectAndDeduplicateUpload(imgFile) : null;
    if (inspectedImg && inspectedImg.warning) warnings.push(inspectedImg.warning);

    const inspectedOg = ogFile ? await inspectAndDeduplicateUpload(ogFile) : null;
    if (inspectedOg && inspectedOg.warning) warnings.push(inspectedOg.warning);

    if (inspectedImg) {
      data.image = inspectedImg.webPath;
      delete data.upscaledImage;
      delete data.upscaledAt;
      delete data.upscaledProvider;
      delete data.upscaledModel;
      delete data.upscaledBackend;
      deleteRelPaths.push(...cleanupWallpaperGeneratedAssets(slug));
    } else if (req.body.image !== undefined && String(req.body.image).trim()) {
      const nextWeb = String(req.body.image).trim();
      if (nextWeb !== data.image) {
        deleteRelPaths.push(...cleanupWallpaperGeneratedAssets(slug));
      }
      data.image = nextWeb;
    }

    if (
      req.body.seoTitle !== undefined ||
      req.body.seoDescription !== undefined ||
      req.body.seoOgImage !== undefined ||
      inspectedOg
    ) {
      const seoObj = normalizeSeoInput(
        {
          seoTitle: req.body.seoTitle,
          seoDescription: req.body.seoDescription,
          seoOgImage: inspectedOg ? inspectedOg.webPath : req.body.seoOgImage,
        },
        data.seo || {}
      );
      if (seoObj) data.seo = seoObj;
      else delete data.seo;
    }

    const nextBody = req.body.body !== undefined ? String(req.body.body).trim() : parsed.content.trim();
    fs.writeFileSync(mdPath, matter.stringify(nextBody ? `${nextBody}\n` : "", data), "utf8");

    const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
    await runEleventyBuild();
    if (data.draft) {
      removeBuiltWallpaperOutput(slug);
    }

    let githubSynced = null;
    if ((req.body.syncGithub === "true" || req.body.syncGithub === true) && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      const assetRelPaths = collectWallpaperSyncRelPaths(record);
      const keepSet = new Set(assetRelPaths);
      githubSynced = await syncWallpaperToGitHub({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        slug,
        mdRelPath: `src/wallpapers/${slug}.md`,
        assetRelPaths,
        deleteRelPaths: deleteRelPaths.filter((p) => !keepSet.has(p)),
      });
    }

    res.json({
      ok: true,
      item: record,
      warnings,
      deduplicatedFrom: inspectedImg ? inspectedImg.deduplicatedFrom : null,
      githubSynced,
    });
  } catch (err) {
    removeUploadedTemps(imgFile, ogFile);
    console.error("[admin:update] Error:", err);
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/wallpapers/:slug", resolveAdminContext, async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
    if (!fs.existsSync(mdPath)) {
      return res.status(404).json({ ok: false, error: `Wallpaper "${slug}" not found.` });
    }

    const parsed = matter.read(mdPath);
    const oldImage = parsed.data && parsed.data.image ? String(parsed.data.image).trim() : "";
    const oldOgImage = parsed.data && parsed.data.seo && parsed.data.seo.ogImage ? String(parsed.data.seo.ogImage).trim() : "";
    const keepAsset = req.query.keepAsset === "true";

    fs.unlinkSync(mdPath);

    const deleteRelPaths = [
      `src/wallpapers/${slug}.md`,
      ...cleanupWallpaperGeneratedAssets(slug),
    ];

    const removedWebRefs = [];
    if (!keepAsset) {
      for (const webRef of [oldImage, oldOgImage]) {
        if (webRef && webRef.startsWith("/assets/wallpapers/") && getAssetRefCount(webRef) === 0) {
          const fsTarget = resolveWebAssetPath(webRef);
          if (fsTarget && fs.existsSync(fsTarget)) {
            fs.unlinkSync(fsTarget);
            deleteRelPaths.push(`src${webRef}`);
            removedWebRefs.push(webRef);
          }
        }
      }
    }

    await runEleventyBuild();
    removeBuiltWallpaperOutput(slug, { removeAssets: true, removedWebRefs });

    let githubDeleted = null;
    if (req.query.syncGithub === "true" && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.query.githubRepo);
      githubDeleted = await commitTreeChanges({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        message: `chore(wallpapers): remove ${slug} and generated assets`,
        upserts: [],
        deletes: deleteRelPaths,
      });
    }

    res.json({ ok: true, deleted: slug, removedAssets: deleteRelPaths, githubDeleted });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/wallpapers/batch", resolveAdminContext, async (req, res) => {
  try {
    const action = String((req.body && req.body.action) || "");
    const slugs = Array.isArray(req.body && req.body.slugs) ? req.body.slugs.map(sanitizeSlug).filter(Boolean) : [];
    if (!slugs.length) {
      return res.status(400).json({ ok: false, error: "Select at least one wallpaper." });
    }

    const results = [];
    const syncUpserts = new Map();

    for (const slug of slugs) {
      const mdPath = resolveConfined(WALLPAPERS_DIR, `${slug}.md`);
      if (!fs.existsSync(mdPath)) {
        results.push({ slug, ok: false, error: "Not found" });
        continue;
      }

      if (action === "set-featured" || action === "set-trending") {
        const parsed = matter.read(mdPath);
        const key = action === "set-featured" ? "featured" : "trending";
        parsed.data[key] = Boolean(req.body.value);
        fs.writeFileSync(mdPath, matter.stringify(parsed.content, parsed.data), "utf8");
        results.push({ slug, ok: true });
      } else if (action === "set-draft" || action === "set-published") {
        const parsed = matter.read(mdPath);
        const isDraft = action === "set-draft";
        parsed.data.draft = isDraft;
        parsed.data.status = isDraft ? "draft" : "published";
        fs.writeFileSync(mdPath, matter.stringify(parsed.content, parsed.data), "utf8");
        results.push({ slug, ok: true });
      } else if (action === "refresh-variants") {
        const cacheDir = resolveConfined(CACHE_DOWNLOADS_DIR, slug);
        if (fs.existsSync(cacheDir)) fs.rmSync(cacheDir, { recursive: true, force: true });
        await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
        results.push({ slug, ok: true });
      } else if (action === "github-sync") {
        const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
        syncUpserts.set(`src/wallpapers/${slug}.md`, { repoPath: `src/wallpapers/${slug}.md`, fsPath: mdPath });
        for (const rel of collectWallpaperSyncRelPaths(record)) {
          const abs = path.join(__dirname, rel);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            syncUpserts.set(rel, { repoPath: rel, fsPath: abs });
          }
        }
        results.push({ slug, ok: true });
      } else {
        return res.status(400).json({ ok: false, error: `Unsupported batch action: ${action}` });
      }
    }

    let githubSynced = null;
    if (action === "github-sync") {
      const token = (req.body && req.body.token) || req.adminAuth.ghToken;
      if (!token) {
        return res.status(401).json({ ok: false, error: "GitHub token required to push to repository." });
      }
      const { repo, branch } = getRepoConfig(req.body && req.body.repo);
      await runEleventyBuild();
      githubSynced = await commitTreeChanges({
        token,
        repo,
        branch,
        message: `chore(wallpapers): batch sync ${results.filter((r) => r.ok).length} wallpaper(s)`,
        upserts: Array.from(syncUpserts.values()),
      });
    } else {
      await runEleventyBuild();
    }

    if (action === "set-draft") {
      for (const r of results) {
        if (r.ok) removeBuiltWallpaperOutput(r.slug);
      }
    }

    res.json({ ok: true, action, processed: results.length, results, githubSynced });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/variants/:slug", resolveAdminContext, async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const cacheDir = resolveConfined(CACHE_DOWNLOADS_DIR, slug);
    if (fs.existsSync(cacheDir)) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
    const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
    await runEleventyBuild();
    res.json({ ok: true, item: record });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/github/sync/:slug", resolveAdminContext, async (req, res) => {
  try {
    const slug = sanitizeSlug(req.params.slug);
    const token = (req.body && req.body.token) || req.adminAuth.ghToken;
    if (!token) {
      return res.status(401).json({ ok: false, error: "GitHub token required to push to repository." });
    }
    const { repo, branch } = getRepoConfig(req.body && req.body.repo);
    const record = await loadWallpaperRecord(`${slug}.md`, { persistToRepo: true });
    const synced = await syncWallpaperToGitHub({
      token,
      repo,
      branch,
      slug,
      mdRelPath: `src/wallpapers/${slug}.md`,
      assetRelPaths: collectWallpaperSyncRelPaths(record),
    });
    res.json({ ok: true, repo, branch, synced });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

// ==========================================================
// Admin Studio API — Articles, Settings/Categories & Asset Health
// ==========================================================
app.get("/api/admin/articles", resolveAdminContext, (_req, res) => {
  try {
    res.json({ ok: true, items: listArticles() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/articles", resolveAdminContext, uploadWallpaperFields, async (req, res) => {
  const imgFile = req.files && req.files.imageFile && req.files.imageFile[0];
  const ogFile = req.files && req.files.ogImageFile && req.files.ogImageFile[0];
  try {
    const title = String(req.body.title || "").trim();
    const slug = sanitizeSlug(req.body.slug || title);
    if (!title || !slug) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(400).json({ ok: false, error: "Article title and valid slug are required." });
    }

    const mdPath = resolveConfined(ARTICLES_DIR, `${slug}.md`);
    if (fs.existsSync(mdPath)) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(409).json({ ok: false, error: `Article "${slug}" already exists.` });
    }

    const inspectedImg = imgFile ? await inspectAndDeduplicateUpload(imgFile) : null;
    const inspectedOg = ogFile ? await inspectAndDeduplicateUpload(ogFile) : null;
    const imageWebPath = inspectedImg
      ? inspectedImg.webPath
      : req.body.image
      ? String(req.body.image).trim()
      : "";

    const seoObj = normalizeSeoInput({
      seoTitle: req.body.seoTitle,
      seoDescription: req.body.seoDescription,
      seoOgImage: inspectedOg ? inspectedOg.webPath : req.body.seoOgImage,
    });

    const data = {
      title,
      slug,
      excerpt: String(req.body.excerpt || "").trim(),
      category: String(req.body.category || "Guides").trim(),
      image: imageWebPath,
      imageAlt: String(req.body.imageAlt || title).trim(),
      gradientClass: String(req.body.gradientClass || "grad-5").trim(),
      date: req.body.date || new Date().toISOString(),
      author: String(req.body.author || "Saad Jutt").trim(),
      readTime: String(req.body.readTime || "5 min read").trim(),
    };
    if (req.body.wallpaperFormat === "desktop" || req.body.wallpaperFormat === "mobile") {
      data.wallpaperFormat = req.body.wallpaperFormat;
    }
    if (seoObj) data.seo = seoObj;

    const body = String(req.body.body || "").trim();
    fs.writeFileSync(mdPath, matter.stringify(body ? `${body}\n` : "", data), "utf8");
    await runEleventyBuild();

    const record = loadArticleRecord(`${slug}.md`);

    let githubSynced = null;
    if (req.body.syncGithub === "true" && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      const upserts = [{ repoPath: `src/articles/${slug}.md`, fsPath: mdPath }];
      if (inspectedImg) upserts.push({ repoPath: `src${inspectedImg.webPath}`, fsPath: inspectedImg.filePath });
      if (inspectedOg) upserts.push({ repoPath: `src${inspectedOg.webPath}`, fsPath: inspectedOg.filePath });
      githubSynced = await syncFilesToGitHub({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        message: `chore(articles): publish ${slug}`,
        upserts,
      });
    }

    res.status(201).json({ ok: true, item: record, githubSynced });
  } catch (err) {
    removeUploadedTemps(imgFile, ogFile);
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.put("/api/admin/articles/:fileSlug", resolveAdminContext, uploadWallpaperFields, async (req, res) => {
  const imgFile = req.files && req.files.imageFile && req.files.imageFile[0];
  const ogFile = req.files && req.files.ogImageFile && req.files.ogImageFile[0];
  try {
    const fileSlug = sanitizeSlug(req.params.fileSlug);
    const mdPath = resolveConfined(ARTICLES_DIR, `${fileSlug}.md`);
    if (!fs.existsSync(mdPath)) {
      removeUploadedTemps(imgFile, ogFile);
      return res.status(404).json({ ok: false, error: `Article "${fileSlug}" not found.` });
    }

    const parsed = matter.read(mdPath);
    const data = { ...parsed.data };

    if (req.body.title !== undefined) data.title = String(req.body.title).trim();
    if (req.body.slug !== undefined && sanitizeSlug(req.body.slug)) data.slug = sanitizeSlug(req.body.slug);
    if (req.body.excerpt !== undefined) data.excerpt = String(req.body.excerpt).trim();
    if (req.body.category !== undefined) data.category = String(req.body.category).trim();
    if (req.body.author !== undefined) data.author = String(req.body.author).trim();
    if (req.body.readTime !== undefined) data.readTime = String(req.body.readTime).trim();
    if (req.body.imageAlt !== undefined) data.imageAlt = String(req.body.imageAlt).trim();
    if (req.body.wallpaperFormat !== undefined) {
      if (req.body.wallpaperFormat === "desktop" || req.body.wallpaperFormat === "mobile") {
        data.wallpaperFormat = req.body.wallpaperFormat;
      } else {
        delete data.wallpaperFormat;
      }
    }

    const inspectedImg = imgFile ? await inspectAndDeduplicateUpload(imgFile) : null;
    const inspectedOg = ogFile ? await inspectAndDeduplicateUpload(ogFile) : null;
    if (inspectedImg) {
      data.image = inspectedImg.webPath;
    } else if (req.body.image !== undefined) {
      data.image = String(req.body.image).trim();
    }

    if (
      req.body.seoTitle !== undefined ||
      req.body.seoDescription !== undefined ||
      req.body.seoOgImage !== undefined ||
      inspectedOg
    ) {
      const seoObj = normalizeSeoInput(
        {
          seoTitle: req.body.seoTitle,
          seoDescription: req.body.seoDescription,
          seoOgImage: inspectedOg ? inspectedOg.webPath : req.body.seoOgImage,
        },
        data.seo || {}
      );
      if (seoObj) data.seo = seoObj;
      else delete data.seo;
    }

    const nextBody = req.body.body !== undefined ? String(req.body.body).trim() : parsed.content.trim();
    fs.writeFileSync(mdPath, matter.stringify(nextBody ? `${nextBody}\n` : "", data), "utf8");
    await runEleventyBuild();

    const record = loadArticleRecord(`${fileSlug}.md`);
    let githubSynced = null;
    if (req.body.syncGithub === "true" && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      const upserts = [{ repoPath: `src/articles/${fileSlug}.md`, fsPath: mdPath }];
      if (inspectedImg) upserts.push({ repoPath: `src${inspectedImg.webPath}`, fsPath: inspectedImg.filePath });
      if (inspectedOg) upserts.push({ repoPath: `src${inspectedOg.webPath}`, fsPath: inspectedOg.filePath });
      githubSynced = await syncFilesToGitHub({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        message: `chore(articles): update ${fileSlug}`,
        upserts,
      });
    }

    res.json({ ok: true, item: record, githubSynced });
  } catch (err) {
    removeUploadedTemps(imgFile, ogFile);
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/articles/:fileSlug", resolveAdminContext, async (req, res) => {
  try {
    const fileSlug = sanitizeSlug(req.params.fileSlug);
    const mdPath = resolveConfined(ARTICLES_DIR, `${fileSlug}.md`);
    if (!fs.existsSync(mdPath)) {
      return res.status(404).json({ ok: false, error: `Article "${fileSlug}" not found.` });
    }
    fs.unlinkSync(mdPath);
    await runEleventyBuild();

    let githubDeleted = null;
    if (req.query.syncGithub === "true" && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.query.githubRepo);
      githubDeleted = await deleteRepoFile(
        req.adminAuth.ghToken,
        repo,
        branch,
        `src/articles/${fileSlug}.md`,
        `chore(articles): remove ${fileSlug}`
      );
    }
    res.json({ ok: true, deleted: fileSlug, githubDeleted });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/settings", resolveAdminContext, (_req, res) => {
  try {
    res.json({ ok: true, ...loadAllSettings() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put("/api/admin/settings", resolveAdminContext, async (req, res) => {
  try {
    const { updated, changedRelPaths } = saveSettingsBundle(req.body || {});
    await runEleventyBuild();

    let githubSynced = null;
    if (req.body && req.body.syncGithub && req.adminAuth.ghToken && changedRelPaths.length) {
      const { repo, branch } = getRepoConfig(req.body.githubRepo);
      githubSynced = await syncFilesToGitHub({
        token: req.adminAuth.ghToken,
        repo,
        branch,
        message: "chore(settings): update site settings and categories",
        upserts: changedRelPaths.map((rel) => ({ repoPath: rel, fsPath: path.join(__dirname, rel) })),
      });
    }
    res.json({ ok: true, ...updated, githubSynced });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/assets", resolveAdminContext, async (_req, res) => {
  try {
    const audit = await scanAssetHealth();
    res.json({ ok: true, ...audit });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/assets", resolveAdminContext, async (req, res) => {
  try {
    const scope = String((req.body && req.body.scope) || "");
    const filename = String((req.body && req.body.filename) || "");
    const syncGithub = Boolean(req.body && req.body.syncGithub);
    const result = deleteOrphanedAsset(scope, filename);

    let githubDeleted = null;
    if (syncGithub && req.adminAuth.ghToken) {
      const { repo, branch } = getRepoConfig(req.body && req.body.githubRepo);
      githubDeleted = await deleteRepoFile(
        req.adminAuth.ghToken,
        repo,
        branch,
        result.repoRelPath,
        `chore(assets): remove unreferenced ${filename}`
      );
    }

    res.json({ ok: true, ...result, githubDeleted });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/cache/rebuild", resolveAdminContext, async (_req, res) => {
  try {
    if (fs.existsSync(CACHE_DOWNLOADS_DIR)) {
      fs.rmSync(CACHE_DOWNLOADS_DIR, { recursive: true, force: true });
    }
    await runEleventyBuild();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==========================================================
// Stage 1: Pinterest OAuth 2.0, Account Status & Board Config
// ==========================================================
const PINTEREST_STATE_COOKIE_OPTS = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
  path: PINTEREST_CALLBACK_PATH,
};

app.get("/api/admin/pinterest/auth-url", resolveAdminContext, (_req, res) => {
  try {
    const { state, nonce } = createOAuthState();
    const url = buildAuthorizeUrl(state);
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...PINTEREST_STATE_COOKIE_OPTS,
      maxAge: 10 * 60 * 1000,
    });
    return res.json({ ok: true, url, redirectUri: getPinterestRedirectUri() });
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.get([PINTEREST_CALLBACK_PATH, `${PINTEREST_CALLBACK_PATH}/`], async (req, res) => {
  const errParam = typeof req.query.error === "string" ? req.query.error : "";
  const errDesc = typeof req.query.error_description === "string" ? req.query.error_description : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const cookies = parseCookies(req.headers.cookie);
  const stateNonce = cookies[STATE_COOKIE_NAME] || "";

  res.clearCookie(STATE_COOKIE_NAME, PINTEREST_STATE_COOKIE_OPTS);

  if (errParam) {
    return res.status(400).type("html").send(renderOAuthCallbackHtml(false, errDesc || errParam));
  }
  if (!code || !consumeOAuthState(state, stateNonce)) {
    return res
      .status(400)
      .type("html")
      .send(renderOAuthCallbackHtml(false, "Invalid or expired Pinterest OAuth state. Please try connecting again."));
  }

  try {
    await exchangeAuthorizationCode(code);
    return res.type("html").send(renderOAuthCallbackHtml(true));
  } catch (err) {
    console.error("[pinterest:callback] Error:", err.message);
    return res
      .status(err.status && err.status < 500 ? err.status : 500)
      .type("html")
      .send(renderOAuthCallbackHtml(false, err.message || "Pinterest token exchange failed."));
  }
});

app.get("/api/admin/pinterest/status", resolveAdminContext, (_req, res) => {
  try {
    return res.json({ ok: true, ...getPinterestStatus() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/admin/pinterest/disconnect", resolveAdminContext, async (_req, res) => {
  try {
    await disconnectAccount();
    return res.json({ ok: true, ...getPinterestStatus() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/admin/pinterest/boards", resolveAdminContext, async (req, res) => {
  try {
    const bookmark = req.query.bookmark ? String(req.query.bookmark) : null;
    const data = await listBoards({ bookmark });
    return res.json({ ok: true, ...data });
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.put("/api/admin/pinterest/config", resolveAdminContext, (req, res) => {
  try {
    updateConfig({
      board: req.body && req.body.board !== undefined ? req.body.board : undefined,
      schedule: req.body && req.body.schedule !== undefined ? req.body.schedule : undefined,
    });
    return res.json({ ok: true, ...getPinterestStatus() });
  } catch (err) {
    return res.status(err.status || 400).json({ ok: false, error: err.message });
  }
});

// While the initial Eleventy build is still running on a cold start,
// serve an auto-refreshing 200 loading shell instead of a 404 error.
app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api/")) {
    return next();
  }
  if (fs.existsSync(path.join(SITE_DIR, "index.html"))) {
    return next();
  }
  res.status(200).type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>WallDrop4K — Preparing gallery...</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #07070b; color: #f2f2f7; font-family: system-ui, sans-serif; }
    .box { text-align: center; padding: 24px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #f5c877; display: inline-block; margin-right: 8px; animation: p 1s infinite alternate; }
    @keyframes p { from { opacity: 0.3; } to { opacity: 1; } }
    p { color: #9a9aab; margin: 8px 0 0; font-size: 14px; }
  </style>
</head>
<body>
  <div class="box">
    <div><span class="dot"></span><strong>Building WallDrop4K...</strong></div>
    <p>Preparing wallpaper previews and download tiers. This page refreshes automatically.</p>
  </div>
  <script>
    setInterval(function () {
      fetch('/api/health').then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.siteBuilt) window.location.reload();
      }).catch(function () {});
    }, 800);
  </script>
</body>
</html>`);
});

// Static Eleventy output
app.use(
  express.static(SITE_DIR, {
    extensions: ["html"],
    index: ["index.html"],
  })
);

// Structured JSON error handler for Multer/API routes
app.use((err, req, res, next) => {
  if (!err) return next();
  if (req.path.startsWith("/api/")) {
    const status = err.name === "MulterError" ? 400 : err.status || 400;
    return res.status(status).json({ ok: false, error: err.message || "Request failed." });
  }
  return res.status(500).send(err.message || "Server error");
});

// 404 fallback using Eleventy's built 404.html
app.use((req, res) => {
  const notFound = path.join(SITE_DIR, "404.html");
  if (fs.existsSync(notFound)) {
    return res.status(404).sendFile(notFound);
  }
  return res.status(404).send("Not found");
});

// Bind port 3000 immediately when started directly; build _site if missing or stale
if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`WallDrop4K server listening on http://0.0.0.0:${PORT}`);
    const indexExists = fs.existsSync(path.join(SITE_DIR, "index.html"));
    if (!indexExists || process.env.BUILD_ON_START === "true") {
      runEleventyBuild().then(() => {
        console.log("[eleventy] Initial build complete.");
      });
    } else {
      console.log("[eleventy] Existing _site/ detected; ready immediately.");
    }
  });
}

module.exports = { app, runEleventyBuild };
