// GitHub Git Data API storage & sync engine for WallDrop4K Admin Studio (/manage/).
//
// Uses the GitHub Git Data API (refs, commits, blobs, trees) so multi-file wallpaper
// uploads (original + compressed preview/thumbnail + Screen/2K/4K variants + markdown)
// and bulk batches commit atomically in minimal commits with SHA-1 blob deduplication
// and explicit GitHub file-size / payload guards.
const fs = require("fs");
const path = require("path");
const {
  GITHUB_MAX_FILE_BYTES,
  GITHUB_MAX_COMMIT_BYTES,
  computeGitBlobSha,
  validateFileForGitHub,
} = require("./storage-service.js");

const GITHUB_API = "https://api.github.com";
const DEFAULT_REPO = "54RD4R/walldrop-site";
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function normalizeRepoSlug(raw) {
  const cleaned = String(raw || DEFAULT_REPO)
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  if (!REPO_SLUG_RE.test(cleaned)) {
    throw new Error(`Invalid GitHub repository format "${cleaned}". Expected owner/repo.`);
  }
  return cleaned;
}

function getRepoConfig(overrideRepo) {
  const repo = normalizeRepoSlug(overrideRepo || process.env.GITHUB_REPO || DEFAULT_REPO);
  const branch = String(process.env.GITHUB_BRANCH || "main").trim() || "main";
  return { repo, branch };
}

function encodeRepoPath(repoPath) {
  return String(repoPath || "")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "walldrop4k-admin-studio",
    "Content-Type": "application/json",
  };
}

async function ghFetch(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...githubHeaders(token),
      ...(options.headers || {}),
    },
  });
  return res;
}

async function verifyRepoPushAccess(token, repo) {
  if (!token) return { ok: false, status: 401, error: "GitHub token is required." };
  const cleanRepo = normalizeRepoSlug(repo);
  const res = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}`, token);
  if (!res.ok) {
    return { ok: false, status: res.status, error: `GitHub returned ${res.status} for ${cleanRepo}.` };
  }
  const data = await res.json();
  if (!data.permissions || !data.permissions.push) {
    return { ok: false, status: 403, error: `GitHub account lacks push access to ${cleanRepo}.` };
  }
  return {
    ok: true,
    repo: data.full_name,
    defaultBranch: data.default_branch,
    private: Boolean(data.private),
    sizeKb: data.size || 0,
  };
}

async function getBranchHeadAndTree(token, repo, branch) {
  const cleanRepo = normalizeRepoSlug(repo);
  const refRes = await ghFetch(
    `${GITHUB_API}/repos/${cleanRepo}/git/ref/heads/${encodeURIComponent(branch)}`,
    token
  );
  if (!refRes.ok) {
    const err = await refRes.text();
    throw new Error(`Could not resolve branch "${branch}" on ${cleanRepo} (${refRes.status}): ${err}`);
  }
  const refJson = await refRes.json();
  const headSha = refJson.object && refJson.object.sha;

  const commitRes = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}/git/commits/${headSha}`, token);
  if (!commitRes.ok) {
    const err = await commitRes.text();
    throw new Error(`Could not inspect head commit ${headSha} (${commitRes.status}): ${err}`);
  }
  const commitJson = await commitRes.json();
  const baseTreeSha = commitJson.tree && commitJson.tree.sha;

  const treeRes = await ghFetch(
    `${GITHUB_API}/repos/${cleanRepo}/git/trees/${baseTreeSha}?recursive=1`,
    token
  );
  if (!treeRes.ok) {
    const err = await treeRes.text();
    throw new Error(`Could not inspect repository tree (${treeRes.status}): ${err}`);
  }
  const treeJson = await treeRes.json();

  const treeByPath = new Map();
  const assetPathsBySha = new Map();
  for (const entry of treeJson.tree || []) {
    if (entry.type !== "blob") continue;
    treeByPath.set(entry.path, { sha: entry.sha, size: entry.size || 0 });
    if (entry.path.startsWith("src/assets/")) {
      if (!assetPathsBySha.has(entry.sha)) assetPathsBySha.set(entry.sha, []);
      assetPathsBySha.get(entry.sha).push(entry.path);
    }
  }

  return {
    headSha,
    baseTreeSha,
    truncated: Boolean(treeJson.truncated),
    treeByPath,
    assetPathsBySha,
  };
}

async function createBlob(token, repo, buffer) {
  const res = await ghFetch(`${GITHUB_API}/repos/${repo}/git/blobs`, token, {
    method: "POST",
    body: JSON.stringify({
      content: buffer.toString("base64"),
      encoding: "base64",
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`GitHub blob upload failed (${res.status}): ${err}`);
  }
  const json = await res.json();
  return json.sha;
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, worker);
  await Promise.all(workers);
  return out;
}

/**
 * Commit a batch of file upserts and deletions to GitHub atomically using the Git Data API.
 * - Rejects files > 50 MB cleanly before sending.
 * - Deduplicates unchanged files via Git blob SHA-1 comparison.
 * - Detects identical asset blobs already in src/assets/ and surfaces warnings.
 * - Automatically splits oversized multi-file bulk uploads into safe <75 MB commit chunks.
 */
async function commitTreeChanges({ token, repo, branch, message, upserts = [], deletes = [] }) {
  if (!token) throw new Error("GitHub token is required.");
  const cleanRepo = normalizeRepoSlug(repo);

  // Materialize buffers and enforce GitHub size limits up front
  const preparedUpserts = [];
  const warnings = [];
  for (const item of upserts) {
    if (!item || !item.repoPath) continue;
    const cleanRel = String(item.repoPath).replace(/^\/+/, "");
    let buf;
    if (Buffer.isBuffer(item.content)) {
      buf = item.content;
    } else if (typeof item.content === "string") {
      buf = Buffer.from(item.content, "utf8");
    } else if (item.fsPath && fs.existsSync(item.fsPath)) {
      buf = fs.readFileSync(item.fsPath);
    } else {
      continue;
    }

    const check = validateFileForGitHub(cleanRel, buf);
    if (!check.ok) {
      const err = new Error(check.error);
      err.status = 413;
      err.code = "GITHUB_FILE_TOO_LARGE";
      throw err;
    }
    if (check.warning) warnings.push(check.warning);

    preparedUpserts.push({
      repoPath: cleanRel,
      buf,
      bytes: buf.length,
      localSha: computeGitBlobSha(buf),
    });
  }

  const cleanDeletes = Array.from(
    new Set(deletes.map((d) => String(d || "").replace(/^\/+/, "")).filter(Boolean))
  );

  // Inspect remote branch tree for deduplication
  const snapshot = await getBranchHeadAndTree(token, cleanRepo, branch);
  const { treeByPath, assetPathsBySha, truncated } = snapshot;

  const changedUpserts = [];
  const unchangedPaths = [];
  const duplicateAssets = [];

  for (const u of preparedUpserts) {
    const existing = treeByPath.get(u.repoPath);
    if (existing && existing.sha === u.localSha) {
      unchangedPaths.push(u.repoPath);
      continue;
    }
    if (u.repoPath.startsWith("src/assets/") && assetPathsBySha.has(u.localSha)) {
      const matches = assetPathsBySha.get(u.localSha).filter((p) => p !== u.repoPath);
      if (matches.length) {
        duplicateAssets.push({ path: u.repoPath, existingPaths: matches });
      }
    }
    changedUpserts.push(u);
  }

  const effectiveDeletes = truncated
    ? cleanDeletes
    : cleanDeletes.filter((p) => treeByPath.has(p));

  if (!changedUpserts.length && !effectiveDeletes.length) {
    return {
      ok: true,
      committed: false,
      repo: cleanRepo,
      branch,
      skippedReason: "Remote repository already matches these files; skipped unnecessary commit.",
      unchangedCount: unchangedPaths.length,
      warnings,
      duplicateAssets,
      commits: [],
      results: [],
    };
  }

  // Group into payload-safe chunks so bulk commits never exceed GitHub API ceilings
  const chunks = [];
  let currentChunk = { upserts: [], deletes: [], bytes: 0 };
  for (const u of changedUpserts) {
    if (
      currentChunk.upserts.length > 0 &&
      currentChunk.bytes + u.bytes > GITHUB_MAX_COMMIT_BYTES
    ) {
      chunks.push(currentChunk);
      currentChunk = { upserts: [], deletes: [], bytes: 0 };
    }
    currentChunk.upserts.push(u);
    currentChunk.bytes += u.bytes;
  }
  currentChunk.deletes = effectiveDeletes;
  if (currentChunk.upserts.length > 0 || currentChunk.deletes.length > 0) {
    chunks.push(currentChunk);
  }

  let headSha = snapshot.headSha;
  let baseTreeSha = snapshot.baseTreeSha;
  const commits = [];
  const results = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const chunkMsg =
      chunks.length > 1 ? `${message} (part ${i + 1}/${chunks.length})` : message;

    // Upload blobs (bounded concurrency to respect GitHub secondary rate limits)
    const createdBlobs = await mapWithConcurrency(chunk.upserts, 4, async (u) => {
      const sha = await createBlob(token, cleanRepo, u.buf);
      return { path: u.repoPath, sha, bytes: u.bytes };
    });

    const treeEntries = [
      ...createdBlobs.map((b) => ({
        path: b.path,
        mode: "100644",
        type: "blob",
        sha: b.sha,
      })),
      ...chunk.deletes.map((delPath) => ({
        path: delPath,
        mode: "100644",
        type: "blob",
        sha: null,
      })),
    ];

    const commitAttempt = async (curHead, curTree) => {
      const tRes = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}/git/trees`, token, {
        method: "POST",
        body: JSON.stringify({ base_tree: curTree, tree: treeEntries }),
      });
      if (!tRes.ok) {
        const err = await tRes.text();
        throw new Error(`GitHub tree creation failed (${tRes.status}): ${err}`);
      }
      const tJson = await tRes.json();

      const cRes = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}/git/commits`, token, {
        method: "POST",
        body: JSON.stringify({
          message: chunkMsg,
          tree: tJson.sha,
          parents: [curHead],
        }),
      });
      if (!cRes.ok) {
        const err = await cRes.text();
        throw new Error(`GitHub commit creation failed (${cRes.status}): ${err}`);
      }
      const cJson = await cRes.json();

      const refRes = await ghFetch(
        `${GITHUB_API}/repos/${cleanRepo}/git/refs/heads/${encodeURIComponent(branch)}`,
        token,
        {
          method: "PATCH",
          body: JSON.stringify({ sha: cJson.sha, force: false }),
        }
      );
      return { refRes, commitSha: cJson.sha, treeSha: tJson.sha };
    };

    let outcome = await commitAttempt(headSha, baseTreeSha);
    if (outcome.refRes.status === 422) {
      // Branch moved concurrently; refresh head/tree once and retry cleanly
      const refreshed = await getBranchHeadAndTree(token, cleanRepo, branch);
      outcome = await commitAttempt(refreshed.headSha, refreshed.baseTreeSha);
    }
    if (!outcome.refRes.ok) {
      const err = await outcome.refRes.text();
      throw new Error(`GitHub ref update failed (${outcome.refRes.status}): ${err}`);
    }

    headSha = outcome.commitSha;
    baseTreeSha = outcome.treeSha;
    commits.push(outcome.commitSha);

    for (const b of createdBlobs) {
      results.push({ action: "upsert", path: b.path, commit: outcome.commitSha, bytes: b.bytes });
    }
    for (const d of chunk.deletes) {
      results.push({ action: "delete", path: d, commit: outcome.commitSha });
    }
  }

  return {
    ok: true,
    committed: true,
    repo: cleanRepo,
    branch,
    commits,
    commitSha: commits[commits.length - 1],
    unchangedCount: unchangedPaths.length,
    warnings,
    duplicateAssets,
    results,
  };
}

async function fetchRepoFile(token, repo, branch, repoPath) {
  const cleanRepo = normalizeRepoSlug(repo);
  const cleanRel = String(repoPath || "").replace(/^\/+/, "");
  if (!cleanRel) throw new Error("Repository path is required.");

  const res = await ghFetch(
    `${GITHUB_API}/repos/${cleanRepo}/contents/${encodeRepoPath(cleanRel)}?ref=${encodeURIComponent(branch)}`,
    token
  );

  if (res.status === 404) return null;

  if (res.ok) {
    const json = await res.json();
    if (json && json.content) {
      return {
        path: json.path,
        sha: json.sha,
        size: json.size,
        buffer: Buffer.from(json.content, "base64"),
      };
    }
    if (json && json.sha) {
      const blobRes = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}/git/blobs/${json.sha}`, token);
      if (blobRes.ok) {
        const blobJson = await blobRes.json();
        return {
          path: cleanRel,
          sha: json.sha,
          size: json.size,
          buffer: Buffer.from(blobJson.content || "", "base64"),
        };
      }
    }
  }

  // Fallback for >1 MB files where /contents/ returns 403 too_large
  if (res.status === 403) {
    const { treeByPath } = await getBranchHeadAndTree(token, cleanRepo, branch);
    const entry = treeByPath.get(cleanRel);
    if (!entry) return null;
    const blobRes = await ghFetch(`${GITHUB_API}/repos/${cleanRepo}/git/blobs/${entry.sha}`, token);
    if (!blobRes.ok) {
      const err = await blobRes.text();
      throw new Error(`GitHub blob fetch failed (${blobRes.status}): ${err}`);
    }
    const blobJson = await blobRes.json();
    return {
      path: cleanRel,
      sha: entry.sha,
      size: entry.size,
      buffer: Buffer.from(blobJson.content || "", "base64"),
    };
  }

  const err = await res.text();
  throw new Error(`GitHub file fetch failed for ${cleanRel} (${res.status}): ${err}`);
}

async function syncWallpaperToGitHub({ token, repo, branch, slug, mdRelPath, assetRelPaths = [], deleteRelPaths = [] }) {
  const upserts = [];
  for (const rel of Array.from(new Set(assetRelPaths))) {
    if (!rel) continue;
    const cleanRel = String(rel).replace(/^\/+/, "");
    const abs = path.join(process.cwd(), cleanRel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      upserts.push({ repoPath: cleanRel, fsPath: abs });
    }
  }
  if (mdRelPath) {
    const cleanMd = String(mdRelPath).replace(/^\/+/, "");
    const mdAbs = path.join(process.cwd(), cleanMd);
    if (fs.existsSync(mdAbs)) {
      upserts.push({ repoPath: cleanMd, fsPath: mdAbs });
    }
  }
  return commitTreeChanges({
    token,
    repo,
    branch,
    message: `chore(wallpapers): sync ${slug}`,
    upserts,
    deletes: deleteRelPaths,
  });
}

async function syncFilesToGitHub({ token, repo, branch, message, upserts = [], deletes = [] }) {
  return commitTreeChanges({
    token,
    repo,
    branch,
    message: message || "chore(admin): sync content changes",
    upserts,
    deletes,
  });
}

async function deleteRepoFile(token, repo, branch, repoPath, message) {
  return commitTreeChanges({
    token,
    repo,
    branch,
    message: message || `chore(admin): remove ${repoPath}`,
    upserts: [],
    deletes: [repoPath],
  });
}

module.exports = {
  DEFAULT_REPO,
  GITHUB_MAX_FILE_BYTES,
  normalizeRepoSlug,
  getRepoConfig,
  verifyRepoPushAccess,
  getBranchHeadAndTree,
  fetchRepoFile,
  commitTreeChanges,
  syncWallpaperToGitHub,
  syncFilesToGitHub,
  deleteRepoFile,
};
