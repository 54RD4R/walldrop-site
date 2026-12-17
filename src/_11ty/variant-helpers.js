// Three-resolution download variant & compressed preview generator for WallDrop4K.
//
// Preserves the untouched original upload in src/assets/wallpapers/* at all times.
// Compressed thumbnails & detail previews for Admin Studio uploads live in
// src/assets/previews/<slug>-{thumb,display}.webp so they commit cleanly to GitHub.
// Generated download variants (Screen Optimised tiers, QHD / 2K) are stored as
// high-quality WebP files (Lanczos3, aspect-ratio preserved) in src/assets/variants/<slug>/
// when persisted for GitHub storage, with .cache/downloads/<slug>/ fallback for legacy items.
const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
sharp.concurrency(2);
sharp.cache({ files: 0, memory: 48 });

const { formatFileSize, resolutionLabel } = require("./image-meta.js");

const CACHE_BASE_DIR = path.resolve(
  (process.env.WALLDROP_CACHE_DIR && process.env.WALLDROP_CACHE_DIR.trim()) || path.join(process.cwd(), ".cache")
);
const CACHE_ROOT = path.join(CACHE_BASE_DIR, "downloads");
const OUTPUT_ROOT = path.join(process.cwd(), "_site", "assets", "downloads");
const REPO_VARIANTS_ROOT = path.join(process.cwd(), "src", "assets", "variants");
const REPO_PREVIEWS_ROOT = path.join(process.cwd(), "src", "assets", "previews");
const UPSCALED_DIR = path.join(process.cwd(), "src", "assets", "upscaled");
const WEBP_VARIANT_QUALITY = 94;

// Limit concurrent sharp variant pipelines during Eleventy builds so 4K/8K
// wallpapers never allocate multi-gigabyte C++ heap spikes in containers.
let activeVariantJobs = 0;
const variantQueue = [];
function withVariantSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeVariantJobs += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeVariantJobs -= 1;
          if (variantQueue.length > 0) {
            const next = variantQueue.shift();
            next();
          }
        });
    };
    if (activeVariantJobs < 2) {
      run();
    } else {
      variantQueue.push(run);
    }
  });
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function normalizeExt(ext) {
  const clean = String(ext || "webp").toLowerCase();
  return clean === "jpeg" ? "jpg" : clean;
}

function scaledDimensions(srcW, srcH, targetLongSide) {
  const longSide = Math.max(srcW, srcH);
  if (longSide <= targetLongSide) {
    return { width: srcW, height: srcH };
  }
  const ratio = targetLongSide / longSide;
  return {
    width: Math.max(1, Math.round(srcW * ratio)),
    height: Math.max(1, Math.round(srcH * ratio)),
  };
}

function findCachedUpscaledPath(slug, explicitUpscaled) {
  if (explicitUpscaled) {
    const clean = explicitUpscaled.replace(/^\/+/, "");
    const candidate = path.join(process.cwd(), "src", clean);
    if (fs.existsSync(candidate)) {
      return { fsPath: candidate, webUrl: "/" + clean.replace(/\\/g, "/") };
    }
  }
  for (const ext of ["webp", "png", "jpg", "jpeg"]) {
    const candidate = path.join(UPSCALED_DIR, `${slug}-4k.${ext}`);
    if (fs.existsSync(candidate)) {
      return { fsPath: candidate, webUrl: `/assets/upscaled/${slug}-4k.${ext}` };
    }
  }
  return null;
}

async function generateDownscaledWebp(masterFsPath, destFilePath, targetLongSide) {
  await sharp(masterFsPath)
    .rotate()
    .resize({
      width: targetLongSide,
      height: targetLongSide,
      fit: "inside",
      withoutEnlargement: true,
      kernel: sharp.kernel.lanczos3,
    })
    .webp({ quality: WEBP_VARIANT_QUALITY, smartSubsample: true, effort: 1 })
    .toFile(destFilePath);
}

async function generateCompressedPreviews(slug, origFsPath) {
  if (!origFsPath || !fs.existsSync(origFsPath)) return null;
  ensureDir(REPO_PREVIEWS_ROOT);

  const thumbFile = `${slug}-thumb.webp`;
  const displayFile = `${slug}-display.webp`;
  const thumbFs = path.join(REPO_PREVIEWS_ROOT, thumbFile);
  const displayFs = path.join(REPO_PREVIEWS_ROOT, displayFile);

  await sharp(origFsPath)
    .rotate()
    .resize({ width: 480, height: 480, fit: "inside", withoutEnlargement: true, kernel: sharp.kernel.lanczos3 })
    .webp({ quality: 75, effort: 2 })
    .toFile(thumbFs);

  await sharp(origFsPath)
    .rotate()
    .resize({ width: 1920, height: 1920, fit: "inside", withoutEnlargement: true, kernel: sharp.kernel.lanczos3 })
    .webp({ quality: 82, effort: 2 })
    .toFile(displayFs);

  return {
    thumbRepoPath: `src/assets/previews/${thumbFile}`,
    thumbWebUrl: `/assets/previews/${thumbFile}`,
    displayRepoPath: `src/assets/previews/${displayFile}`,
    displayWebUrl: `/assets/previews/${displayFile}`,
  };
}

function copyIfNeeded(src, dest) {
  ensureDir(path.dirname(dest));
  const srcStat = fs.statSync(src);
  if (fs.existsSync(dest)) {
    const destStat = fs.statSync(dest);
    if (destStat.size === srcStat.size && destStat.mtimeMs >= srcStat.mtimeMs) {
      return;
    }
  }
  fs.copyFileSync(src, dest);
}

function cleanupWallpaperGeneratedAssets(slug) {
  const removedRepoPaths = [];
  const previewTargets = [
    path.join(REPO_PREVIEWS_ROOT, `${slug}-thumb.webp`),
    path.join(REPO_PREVIEWS_ROOT, `${slug}-display.webp`),
  ];
  for (const p of previewTargets) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      removedRepoPaths.push(path.relative(process.cwd(), p).replace(/\\/g, "/"));
    }
  }

  const repoVarDir = path.join(REPO_VARIANTS_ROOT, slug);
  if (fs.existsSync(repoVarDir)) {
    for (const f of fs.readdirSync(repoVarDir)) {
      const full = path.join(repoVarDir, f);
      if (fs.statSync(full).isFile()) {
        removedRepoPaths.push(`src/assets/variants/${slug}/${f}`);
      }
    }
    fs.rmSync(repoVarDir, { recursive: true, force: true });
  }

  for (const ext of ["webp", "png", "jpg", "jpeg"]) {
    const up = path.join(UPSCALED_DIR, `${slug}-4k.${ext}`);
    if (fs.existsSync(up)) {
      fs.unlinkSync(up);
      removedRepoPaths.push(`src/assets/upscaled/${slug}-4k.${ext}`);
    }
  }

  const cacheDir = path.join(CACHE_ROOT, slug);
  if (fs.existsSync(cacheDir)) fs.rmSync(cacheDir, { recursive: true, force: true });

  const outDir = path.join(OUTPUT_ROOT, slug);
  if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });

  return removedRepoPaths;
}

/**
 * Build and cache downloadable resolution variants for one wallpaper.
 *
 * When `persistToRepo: true` is passed (from Admin Studio upload/edit/upscale/sync),
 * derived WebP tiers and compressed previews are also written into
 * src/assets/variants/<slug>/ and src/assets/previews/ so GitHub & Cloudflare Pages
 * store and serve every tier directly.
 *
 * Returns null if the original file is missing on disk.
 */
async function buildWallpaperVariants({ slug, imageWebPath, upscaledWebPath, origMeta, persistToRepo = false }) {
  if (!imageWebPath || !origMeta) return null;

  const origRel = imageWebPath.replace(/^\/+/, "");
  const origFsPath = path.join(process.cwd(), "src", origRel);
  if (!fs.existsSync(origFsPath)) return null;

  const origStat = fs.statSync(origFsPath);
  const origLong = Math.max(origMeta.width, origMeta.height);

  const upscaled = findCachedUpscaledPath(slug, upscaledWebPath);
  let masterFsPath = origFsPath;
  let masterW = origMeta.width;
  let masterH = origMeta.height;
  let masterStat = origStat;
  let hasAiUpscale = false;

  if (upscaled) {
    try {
      const upMeta = await sharp(upscaled.fsPath).metadata();
      const rot = upMeta.orientation >= 5;
      const upW = rot ? upMeta.height : upMeta.width;
      const upH = rot ? upMeta.width : upMeta.height;
      if (Math.max(upW, upH) > origLong) {
        masterFsPath = upscaled.fsPath;
        masterW = upW;
        masterH = upH;
        masterStat = fs.statSync(upscaled.fsPath);
        hasAiUpscale = true;
      }
    } catch (err) {
      console.warn(`[variants] Could not read upscaled master for ${slug}: ${err.message}`);
    }
  }

  const masterLong = Math.max(masterW, masterH);
  const cacheDir = path.join(CACHE_ROOT, slug);
  const repoVarDir = path.join(REPO_VARIANTS_ROOT, slug);
  const outputDir = path.join(OUTPUT_ROOT, slug);
  const cacheManifestPath = path.join(cacheDir, "manifest.json");
  const repoManifestPath = path.join(repoVarDir, "manifest.json");

  const signature = `webp-v3:${origStat.size}:${Math.round(origStat.mtimeMs)}|${masterStat.size}:${Math.round(masterStat.mtimeMs)}|${masterW}x${masterH}`;

  const tryReadManifest = (manifestFile, baseDir) => {
    if (!fs.existsSync(manifestFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      if (parsed && parsed.signature === signature) {
        const allExist = Object.values(parsed.derived || {}).every((item) =>
          fs.existsSync(path.join(baseDir, item.filename))
        );
        if (allExist) return { manifest: parsed, baseDir };
      }
    } catch {
      return null;
    }
    return null;
  };

  let resolved =
    tryReadManifest(repoManifestPath, repoVarDir) ||
    (!persistToRepo ? tryReadManifest(cacheManifestPath, cacheDir) : null);

  let sourceDir = resolved ? resolved.baseDir : persistToRepo ? repoVarDir : cacheDir;
  let manifest = resolved ? resolved.manifest : null;

  if (!manifest) {
    const targetDir = persistToRepo ? repoVarDir : cacheDir;
    const targetManifestPath = path.join(targetDir, "manifest.json");
    sourceDir = targetDir;

    manifest = await withVariantSlot(async () => {
      const existing = tryReadManifest(targetManifestPath, targetDir);
      if (existing) return existing.manifest;

      ensureDir(targetDir);
      const derived = {};

      const tiersToBuild = [
        { key: "hd", longSide: 1280, minMaster: 1450 },
        { key: "fhd", longSide: 1920, minMaster: 2050 },
        { key: "2k", longSide: 2560, minMaster: 2800 },
      ];

      for (const tier of tiersToBuild) {
        if (masterLong >= tier.minMaster) {
          const dims = scaledDimensions(masterW, masterH, tier.longSide);
          const filename = `${slug}-${dims.width}x${dims.height}.webp`;
          const destFile = path.join(targetDir, filename);
          await generateDownscaledWebp(masterFsPath, destFile, tier.longSide);
          const fileBytes = fs.statSync(destFile).size;
          derived[tier.key] = {
            filename,
            url: `/assets/downloads/${slug}/${filename}`,
            repoPath: persistToRepo ? `src/assets/variants/${slug}/${filename}` : null,
            width: dims.width,
            height: dims.height,
            dimensions: `${dims.width} × ${dims.height}`,
            fileSize: formatFileSize(fileBytes),
            bytes: fileBytes,
            format: "WEBP",
            ext: "webp",
          };
        }
      }

      const built = { signature, derived };
      fs.writeFileSync(targetManifestPath, JSON.stringify(built, null, 2));
      if (persistToRepo) {
        ensureDir(cacheDir);
        fs.writeFileSync(cacheManifestPath, JSON.stringify(built, null, 2));
      }
      return built;
    });
  } else if (persistToRepo && sourceDir !== repoVarDir) {
    // Copy existing valid derived files into src/assets/variants/<slug>/ for GitHub storage
    ensureDir(repoVarDir);
    for (const item of Object.values(manifest.derived)) {
      const srcFile = path.join(sourceDir, item.filename);
      const dstFile = path.join(repoVarDir, item.filename);
      if (fs.existsSync(srcFile)) copyIfNeeded(srcFile, dstFile);
      item.repoPath = `src/assets/variants/${slug}/${item.filename}`;
    }
    fs.writeFileSync(repoManifestPath, JSON.stringify(manifest, null, 2));
    sourceDir = repoVarDir;
  }

  if (persistToRepo) {
    const thumbFs = path.join(REPO_PREVIEWS_ROOT, `${slug}-thumb.webp`);
    const displayFs = path.join(REPO_PREVIEWS_ROOT, `${slug}-display.webp`);
    if (
      !fs.existsSync(thumbFs) ||
      !fs.existsSync(displayFs) ||
      fs.statSync(thumbFs).mtimeMs < origStat.mtimeMs
    ) {
      await generateCompressedPreviews(slug, origFsPath);
    }
  }

  // Ensure all derived files exist in _site/assets/downloads/<slug>/
  for (const item of Object.values(manifest.derived)) {
    const srcFile = path.join(sourceDir, item.filename);
    const outFile = path.join(outputDir, item.filename);
    if (fs.existsSync(srcFile)) {
      copyIfNeeded(srcFile, outFile);
    }
  }

  const origExt = normalizeExt(origMeta.ext);
  const originalVariant = {
    available: true,
    url: imageWebPath,
    downloadName: `walldrop4k-${slug}-${origMeta.width}x${origMeta.height}.${origExt}`,
    width: origMeta.width,
    height: origMeta.height,
    dimensions: origMeta.dimensions,
    fileSize: origMeta.fileSize,
    bytes: origStat.size,
    format: origMeta.format,
    ext: origExt,
    label: origMeta.label,
    source: "original",
  };

  // Tier 1: Ultra HD / 4K (preserves native 4K/8K original untouched, or uses cached AI-upscaled master)
  let fourK;
  if (origLong >= 3840) {
    fourK = {
      available: true,
      needsUpscale: false,
      source: "native",
      badge: origLong >= 7680 ? "Native 8K" : "Native 4K",
      url: originalVariant.url,
      downloadName: originalVariant.downloadName,
      width: originalVariant.width,
      height: originalVariant.height,
      dimensions: originalVariant.dimensions,
      fileSize: originalVariant.fileSize,
      format: originalVariant.format,
      ext: originalVariant.ext,
      label: originalVariant.label,
    };
  } else if (hasAiUpscale && masterLong >= 3840) {
    const upExt = normalizeExt(path.extname(upscaled.fsPath).slice(1));
    const upBytes = masterStat.size;
    fourK = {
      available: true,
      needsUpscale: false,
      source: "ai-upscaled",
      badge: "AI Upscaled 4K",
      url: upscaled.webUrl,
      downloadName: `walldrop4k-${slug}-${masterW}x${masterH}-ai-4k.${upExt}`,
      width: masterW,
      height: masterH,
      dimensions: `${masterW} × ${masterH}`,
      fileSize: formatFileSize(upBytes),
      format: upExt.toUpperCase(),
      ext: upExt,
      label: resolutionLabel(masterLong),
    };
  } else {
    const ratio4k = 3840 / origLong;
    fourK = {
      available: false,
      needsUpscale: true,
      source: "unavailable",
      badge: "Needs AI Upscale",
      width: Math.round(origMeta.width * ratio4k),
      height: Math.round(origMeta.height * ratio4k),
      dimensions: `${Math.round(origMeta.width * ratio4k)} × ${Math.round(origMeta.height * ratio4k)}`,
      fileSize: "—",
      format: "WEBP",
      ext: "webp",
      label: "4K",
    };
  }

  // Tier 2: QHD / 2K
  let twoK;
  if (manifest.derived["2k"]) {
    const d = manifest.derived["2k"];
    twoK = {
      available: true,
      needsUpscale: false,
      source: hasAiUpscale && origLong < 2560 ? "ai-derived" : "derived",
      badge: "QHD / 2K",
      url: d.url,
      downloadName: `walldrop4k-${slug}-${d.width}x${d.height}.${d.ext}`,
      width: d.width,
      height: d.height,
      dimensions: d.dimensions,
      fileSize: d.fileSize,
      format: d.format,
      ext: d.ext,
      label: "2K",
    };
  } else if (origLong >= 2560 && origLong < 2800) {
    twoK = {
      available: true,
      needsUpscale: false,
      source: "native",
      badge: "Native 2K",
      url: originalVariant.url,
      downloadName: originalVariant.downloadName,
      width: originalVariant.width,
      height: originalVariant.height,
      dimensions: originalVariant.dimensions,
      fileSize: originalVariant.fileSize,
      format: originalVariant.format,
      ext: originalVariant.ext,
      label: "2K",
    };
  } else {
    const ratio2k = 2560 / origLong;
    twoK = {
      available: false,
      needsUpscale: true,
      source: "unavailable",
      badge: "Source below 2K",
      width: Math.round(origMeta.width * ratio2k),
      height: Math.round(origMeta.height * ratio2k),
      dimensions: `${Math.round(origMeta.width * ratio2k)} × ${Math.round(origMeta.height * ratio2k)}`,
      fileSize: "—",
      format: "WEBP",
      ext: "webp",
      label: "2K",
    };
  }

  // Tier 3: Screen Optimised
  const screenPool = [];
  if (manifest.derived.hd) screenPool.push({ ...manifest.derived.hd, key: "hd" });
  if (manifest.derived.fhd) screenPool.push({ ...manifest.derived.fhd, key: "fhd" });
  if (twoK.available) screenPool.push({ ...twoK, key: "2k" });
  if (fourK.available) screenPool.push({ ...fourK, key: "4k" });
  if (!screenPool.some((p) => p.width === originalVariant.width && p.height === originalVariant.height)) {
    screenPool.push({ ...originalVariant, key: "original" });
  }
  screenPool.sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height));

  const defaultScreen =
    manifest.derived.fhd
      ? {
          available: true,
          url: manifest.derived.fhd.url,
          downloadName: `walldrop4k-${slug}-${manifest.derived.fhd.width}x${manifest.derived.fhd.height}.${manifest.derived.fhd.ext}`,
          width: manifest.derived.fhd.width,
          height: manifest.derived.fhd.height,
          dimensions: manifest.derived.fhd.dimensions,
          fileSize: manifest.derived.fhd.fileSize,
          format: manifest.derived.fhd.format,
          ext: manifest.derived.fhd.ext,
        }
      : {
          available: true,
          url: originalVariant.url,
          downloadName: originalVariant.downloadName,
          width: originalVariant.width,
          height: originalVariant.height,
          dimensions: originalVariant.dimensions,
          fileSize: originalVariant.fileSize,
          format: originalVariant.format,
          ext: originalVariant.ext,
        };

  const repoPaths = [];
  if (fs.existsSync(path.join(REPO_PREVIEWS_ROOT, `${slug}-thumb.webp`))) {
    repoPaths.push(`src/assets/previews/${slug}-thumb.webp`);
  }
  if (fs.existsSync(path.join(REPO_PREVIEWS_ROOT, `${slug}-display.webp`))) {
    repoPaths.push(`src/assets/previews/${slug}-display.webp`);
  }
  if (fs.existsSync(repoVarDir)) {
    for (const f of fs.readdirSync(repoVarDir)) {
      if (f.endsWith(".webp") || f === "manifest.json") {
        repoPaths.push(`src/assets/variants/${slug}/${f}`);
      }
    }
  }
  if (hasAiUpscale && upscaled) {
    repoPaths.push(`src${upscaled.webUrl}`);
  }

  return {
    original: originalVariant,
    screen: defaultScreen,
    screenPool: screenPool.map((p) => ({
      key: p.key,
      url: p.url,
      downloadName: p.downloadName || `walldrop4k-${slug}-${p.width}x${p.height}.${p.ext || "webp"}`,
      width: p.width,
      height: p.height,
      dimensions: p.dimensions,
      fileSize: p.fileSize,
      format: p.format,
      ext: p.ext || "webp",
    })),
    qhd: twoK,
    uhd: fourK,
    hasAiUpscale,
    effectiveLabel: fourK.available ? fourK.label : origMeta.label,
    effectiveDimensions: fourK.available ? fourK.dimensions : origMeta.dimensions,
    repoPaths: Array.from(new Set(repoPaths)),
  };
}

module.exports = {
  buildWallpaperVariants,
  generateCompressedPreviews,
  cleanupWallpaperGeneratedAssets,
  scaledDimensions,
};
