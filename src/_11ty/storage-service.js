// GitHub-backed workspace storage helpers & Git blob/limit validation for WallDrop4K.
//
// Originals, compressed previews, generated download variants, upscaled 4K masters,
// and Markdown/JSON content live inside the repository tree (src/assets/*, src/wallpapers/*)
// and are committed atomically to GitHub via the Git Data API in github-sync.js.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const GITHUB_WARN_FILE_BYTES = 25 * 1024 * 1024; // 25 MB soft warning
const GITHUB_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB practical GitHub limit (100 MB hard ceiling)
const GITHUB_MAX_COMMIT_BYTES = 75 * 1024 * 1024; // Batch commit payload threshold

function formatMb(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(1) + " MB";
}

function computeGitBlobSha(bufferOrString) {
  const buf = Buffer.isBuffer(bufferOrString)
    ? bufferOrString
    : Buffer.from(String(bufferOrString), "utf8");
  const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
  return crypto.createHash("sha1").update(header).update(buf).digest("hex");
}

function validateFileForGitHub(label, sizeOrBuffer) {
  const bytes = Buffer.isBuffer(sizeOrBuffer) ? sizeOrBuffer.length : Number(sizeOrBuffer || 0);
  if (bytes > GITHUB_MAX_FILE_BYTES) {
    return {
      ok: false,
      bytes,
      maxBytes: GITHUB_MAX_FILE_BYTES,
      error: `${label} is ${formatMb(bytes)}, exceeding the ${formatMb(GITHUB_MAX_FILE_BYTES)} GitHub repository storage limit (GitHub rejects files near 100 MB and slows clones). Upload a smaller source instead of silently compressing the original.`,
    };
  }
  const warning =
    bytes > GITHUB_WARN_FILE_BYTES
      ? `${label} is large (${formatMb(bytes)}). GitHub commits work best under ${formatMb(GITHUB_WARN_FILE_BYTES)} per file.`
      : null;
  return { ok: true, bytes, warning, maxBytes: GITHUB_MAX_FILE_BYTES };
}

function getStorageCapabilities() {
  const repo = String(process.env.GITHUB_REPO || "54RD4R/walldrop-site").trim();
  const branch = String(process.env.GITHUB_BRANCH || "main").trim();
  return {
    mode: "github",
    provider: "github",
    repo,
    branch,
    warnFileBytes: GITHUB_WARN_FILE_BYTES,
    maxFileBytes: GITHUB_MAX_FILE_BYTES,
    maxCommitBytes: GITHUB_MAX_COMMIT_BYTES,
    recommendation: `GitHub storage active (${repo}@${branch}) for originals, previews, variants & metadata (max ${formatMb(GITHUB_MAX_FILE_BYTES)} per file).`,
  };
}

async function storeAssetFile({ localFsPath, localWebUrl, buffer }) {
  if (localFsPath && buffer) {
    fs.mkdirSync(path.dirname(localFsPath), { recursive: true });
    fs.writeFileSync(localFsPath, buffer);
  }
  const dataBuf = buffer || fs.readFileSync(localFsPath);
  return {
    provider: "github-workspace",
    localFsPath,
    localWebUrl,
    url: localWebUrl,
    bytes: dataBuf.length,
    gitSha: computeGitBlobSha(dataBuf),
  };
}

module.exports = {
  GITHUB_WARN_FILE_BYTES,
  GITHUB_MAX_FILE_BYTES,
  GITHUB_MAX_COMMIT_BYTES,
  computeGitBlobSha,
  validateFileForGitHub,
  getStorageCapabilities,
  storeAssetFile,
};
