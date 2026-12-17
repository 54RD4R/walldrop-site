// Modular AI Image Upscaling Service for WallDrop4K.
//
// Default engine: Free browser-based Real-ESRGAN (ONNX Runtime Web + WebGPU / WASM fallback)
// using verified open-source BSD-3-Clause models derived from https://github.com/xinntao/Real-ESRGAN.
//
// - Removes all mandatory paid API dependencies (no Replicate, no fal.ai).
// - Preserves original files in src/assets/wallpapers/* untouched forever.
// - Saves validated AI-upscaled 4K masters as high-quality WebP in src/assets/upscaled/<slug>-4k.webp
//   ready for atomic GitHub commit & Eleventy deployment.
// - Updates wallpaper frontmatter (upscaledImage, upscaledAt, upscaledProvider, upscaledModel, upscaledBackend)
//   and refreshes all 3-tier download variants (Screen Optimised, QHD / 2K, Ultra HD / 4K).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");
const sharp = require("sharp");
const { readImageMeta } = require("./image-meta.js");
const { buildWallpaperVariants } = require("./variant-helpers.js");
const { getStorageCapabilities, storeAssetFile } = require("./storage-service.js");

const WALLPAPERS_DIR = path.join(process.cwd(), "src", "wallpapers");
const UPSCALED_DIR = path.join(process.cwd(), "src", "assets", "upscaled");
const CACHE_BASE_DIR = path.resolve(
  (process.env.WALLDROP_CACHE_DIR && process.env.WALLDROP_CACHE_DIR.trim()) || path.join(process.cwd(), ".cache")
);
const MODELS_CACHE_DIR = path.join(CACHE_BASE_DIR, "models");

const BROWSER_MODELS = {
  "realesr-general-x4v3": {
    id: "realesr-general-x4v3",
    name: "Real-ESRGAN General x4v3 (Balanced)",
    architecture: "SRVGGNetCompact (xinntao/Real-ESRGAN v0.2.5.0)",
    filename: "realesr_general_x4v3_dn50.onnx",
    url: "https://huggingface.co/openpixels-app/browser-models/resolve/main/realesr_general_x4v3_dn50.onnx",
    sha256: "b345bc59c38dbb78d871b5adf9519c475fe243c198f70cc9d0b97a464715d50b",
    bytes: 4866422,
    sizeLabel: "4.6 MB",
    scale: 4,
    license: "BSD-3-Clause",
    defaultTileWebGpu: 192,
    defaultTileWasm: 128,
  },
  "realesrgan-x4plus-anime": {
    id: "realesrgan-x4plus-anime",
    name: "Real-ESRGAN x4plus Anime 6B",
    architecture: "RRDBNet 6-block (xinntao/Real-ESRGAN v0.2.2.4)",
    filename: "realesrgan_x4plus_anime_6b_w16.onnx",
    url: "https://huggingface.co/openpixels-app/browser-models/resolve/main/realesrgan_x4plus_anime_6b_w16.onnx",
    sha256: "26e4edb17ecd25676f58ffca1af3352cbd928bd4bc2eaec1461b7b72be0a2c41",
    bytes: 9023048,
    sizeLabel: "8.6 MB",
    scale: 4,
    license: "BSD-3-Clause",
    defaultTileWebGpu: 160,
    defaultTileWasm: 96,
  },
  "realesrgan-x4plus": {
    id: "realesrgan-x4plus",
    name: "Real-ESRGAN x4plus (High Detail)",
    architecture: "RRDBNet 23-block (xinntao/Real-ESRGAN v0.1.0)",
    filename: "realesrgan_x4plus_w16.onnx",
    url: "https://huggingface.co/openpixels-app/browser-models/resolve/main/realesrgan_x4plus_w16.onnx",
    sha256: "29fbb9bc95708f9f63966804a389be77fe060dbdda882402bd1592a10908d364",
    bytes: 33724311,
    sizeLabel: "32.2 MB",
    scale: 4,
    license: "BSD-3-Clause",
    defaultTileWebGpu: 128,
    defaultTileWasm: 64,
  },
};

class UpscaleError extends Error {
  constructor(message, status = 500, code = "UPSCALE_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Pluggable external provider hook (empty by default so no paid APIs are required or called).
const externalProviders = new Map();

function getUpscaleCapabilities() {
  const models = Object.values(BROWSER_MODELS).map((m) => ({
    id: m.id,
    name: m.name,
    architecture: m.architecture,
    sizeLabel: m.sizeLabel,
    bytes: m.bytes,
    scale: m.scale,
    license: m.license,
    defaultTileWebGpu: m.defaultTileWebGpu,
    defaultTileWasm: m.defaultTileWasm,
    cachedOnServer: fs.existsSync(path.join(MODELS_CACHE_DIR, m.filename)),
  }));

  return {
    available: true,
    mode: "browser-realesrgan",
    provider: "browser-realesrgan",
    defaultModel: "realesr-general-x4v3",
    models,
    externalProviders: Array.from(externalProviders.keys()),
    storage: getStorageCapabilities(),
  };
}

function getModelSpec(modelId) {
  const clean = String(modelId || "realesr-general-x4v3").trim();
  return BROWSER_MODELS[clean] || null;
}

async function ensureModelCached(modelId) {
  const spec = getModelSpec(modelId);
  if (!spec) {
    throw new UpscaleError(`Unknown Real-ESRGAN model "${modelId}".`, 404, "UNKNOWN_MODEL");
  }

  fs.mkdirSync(MODELS_CACHE_DIR, { recursive: true });
  const localPath = path.join(MODELS_CACHE_DIR, spec.filename);

  const verifyFileSha = (filePath) => {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    return hash === spec.sha256;
  };

  if (fs.existsSync(localPath)) {
    if (verifyFileSha(localPath)) {
      return { ...spec, localPath };
    }
    fs.unlinkSync(localPath);
  }

  const res = await fetch(spec.url);
  if (!res.ok) {
    throw new UpscaleError(`Could not fetch Real-ESRGAN weights (${res.status}).`, 502, "MODEL_DOWNLOAD_FAILED");
  }

  const buf = Buffer.from(await res.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (actualSha !== spec.sha256) {
    throw new UpscaleError("Downloaded Real-ESRGAN model failed SHA-256 verification.", 502, "MODEL_CHECKSUM_MISMATCH");
  }

  const tmpPath = `${localPath}.tmp-${Date.now()}`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, localPath);

  return { ...spec, localPath };
}

async function saveUpscaledMaster(slug, outputBuffer) {
  fs.mkdirSync(UPSCALED_DIR, { recursive: true });
  const meta = await sharp(outputBuffer).metadata();
  const rot = meta.orientation >= 5;
  const w = rot ? meta.height : meta.width;
  const h = rot ? meta.width : meta.height;
  const longSide = Math.max(w || 0, h || 0);

  let pipeline = sharp(outputBuffer).rotate();
  // Normalize 4x outputs above 4600px cleanly to crisp 4K (3840px long edge)
  // while preserving exact aspect ratio and fine Real-ESRGAN detail.
  if (longSide > 4600) {
    pipeline = pipeline.resize({
      width: 3840,
      height: 3840,
      fit: "inside",
      withoutEnlargement: true,
      kernel: sharp.kernel.lanczos3,
    });
  }

  // Prefer high-quality WebP for generated 4K masters to avoid unnecessary JPEG compression
  // while keeping downloads fast and compact compared to giant uncompressed PNGs.
  const webpBuf = await pipeline
    .clone()
    .webp({ quality: 95, smartSubsample: true, effort: 5 })
    .toBuffer();

  const webpPath = path.join(UPSCALED_DIR, `${slug}-4k.webp`);
  const stored = await storeAssetFile({
    localFsPath: webpPath,
    localWebUrl: `/assets/upscaled/${slug}-4k.webp`,
    buffer: webpBuf,
  });

  // Remove any legacy PNG/JPG master so variant-helpers picks up the clean WebP master.
  for (const oldExt of ["png", "jpg", "jpeg"]) {
    const oldPath = path.join(UPSCALED_DIR, `${slug}-4k.${oldExt}`);
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }

  return {
    fsPath: webpPath,
    webUrl: `/assets/upscaled/${slug}-4k.webp`,
    storageProvider: stored.provider,
    bytes: stored.bytes,
  };
}

async function saveBrowserUpscaledMaster(slug, outputBuffer, { modelId = "realesr-general-x4v3", backend = "webgpu" } = {}) {
  const mdPath = path.join(WALLPAPERS_DIR, `${slug}.md`);
  if (!fs.existsSync(mdPath)) {
    throw new UpscaleError(`Wallpaper "${slug}" not found.`, 404, "NOT_FOUND");
  }

  const parsed = matter.read(mdPath);
  if (!parsed.data.image) {
    throw new UpscaleError(`Wallpaper "${slug}" has no source image.`, 400, "NO_IMAGE");
  }

  const origFsPath = path.join(process.cwd(), "src", String(parsed.data.image).replace(/^\/+/, ""));
  if (!fs.existsSync(origFsPath)) {
    throw new UpscaleError(`Source image file missing on disk: ${parsed.data.image}`, 404, "MISSING_SOURCE");
  }

  const origMeta = await readImageMeta(origFsPath);
  const origLong = Math.max(origMeta.width, origMeta.height);

  let outMeta;
  try {
    outMeta = await sharp(outputBuffer).metadata();
  } catch {
    throw new UpscaleError("Uploaded upscaled file is not a valid image.", 400, "INVALID_IMAGE");
  }

  const rot = outMeta.orientation >= 5;
  const outW = rot ? outMeta.height : outMeta.width;
  const outH = rot ? outMeta.width : outMeta.height;
  const outLong = Math.max(outW || 0, outH || 0);

  if (outLong <= origLong) {
    throw new UpscaleError(
      `Upscaled result (${outW}×${outH}) is not higher resolution than source (${origMeta.width}×${origMeta.height}).`,
      400,
      "INVALID_UPSCALE_DIMENSIONS"
    );
  }

  const saved = await saveUpscaledMaster(slug, outputBuffer);

  parsed.data.upscaledImage = saved.webUrl;
  parsed.data.upscaledAt = new Date().toISOString();
  parsed.data.upscaledProvider = "browser-realesrgan";
  parsed.data.upscaledModel = String(modelId || "realesr-general-x4v3");
  parsed.data.upscaledBackend = String(backend || "webgpu");
  delete parsed.data.upscaledRemoteUrl;

  const updatedMd = matter.stringify(parsed.content, parsed.data);
  fs.writeFileSync(mdPath, updatedMd, "utf8");

  const variants = await buildWallpaperVariants({
    slug,
    imageWebPath: parsed.data.image,
    upscaledWebPath: saved.webUrl,
    origMeta,
    persistToRepo: true,
  });

  return {
    cached: false,
    already4k: false,
    provider: "browser-realesrgan",
    modelId: parsed.data.upscaledModel,
    backend: parsed.data.upscaledBackend,
    storageProvider: saved.storageProvider,
    upscaledImage: saved.webUrl,
    variants,
  };
}

async function prepareOrRefreshUpscale(slug, { force = false } = {}) {
  const mdPath = path.join(WALLPAPERS_DIR, `${slug}.md`);
  if (!fs.existsSync(mdPath)) {
    throw new UpscaleError(`Wallpaper "${slug}" not found.`, 404, "NOT_FOUND");
  }

  const parsed = matter.read(mdPath);
  if (!parsed.data.image) {
    throw new UpscaleError(`Wallpaper "${slug}" has no source image.`, 400, "NO_IMAGE");
  }

  const origFsPath = path.join(process.cwd(), "src", String(parsed.data.image).replace(/^\/+/, ""));
  if (!fs.existsSync(origFsPath)) {
    throw new UpscaleError(`Source image file missing on disk: ${parsed.data.image}`, 404, "MISSING_SOURCE");
  }

  const origMeta = await readImageMeta(origFsPath);
  const origLong = Math.max(origMeta.width, origMeta.height);

  if (origLong >= 3840 && !force) {
    const variants = await buildWallpaperVariants({
      slug,
      imageWebPath: parsed.data.image,
      upscaledWebPath: parsed.data.upscaledImage || null,
      origMeta,
    });
    return { cached: true, already4k: true, provider: "native", variants };
  }

  if (parsed.data.upscaledImage && !force) {
    const existingPath = path.join(process.cwd(), "src", String(parsed.data.upscaledImage).replace(/^\/+/, ""));
    if (fs.existsSync(existingPath)) {
      const variants = await buildWallpaperVariants({
        slug,
        imageWebPath: parsed.data.image,
        upscaledWebPath: parsed.data.upscaledImage,
        origMeta,
      });
      return { cached: true, already4k: false, provider: parsed.data.upscaledProvider || "cached", variants };
    }
  }

  throw new UpscaleError(
    "AI upscaling runs locally in the Admin Studio browser via Real-ESRGAN ONNX. Upload the upscaled master to /api/admin/wallpapers/:slug/upscaled-master.",
    400,
    "BROWSER_UPSCALE_REQUIRED"
  );
}

module.exports = {
  BROWSER_MODELS,
  MODELS_CACHE_DIR,
  UpscaleError,
  getUpscaleCapabilities,
  getModelSpec,
  ensureModelCached,
  saveUpscaledMaster,
  saveBrowserUpscaledMaster,
  upscaleWallpaper: prepareOrRefreshUpscale,
};
