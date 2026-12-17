// Admin Studio data store helpers: path confinement, article CRUD,
// settings/categories JSON persistence, and asset reference auditing.
const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");
const sharp = require("sharp");
const { formatFileSize } = require("./image-meta.js");
const { computeGitBlobSha } = require("./storage-service.js");

const ROOT_DIR = process.cwd();
const SRC_DIR = path.join(ROOT_DIR, "src");
const WALLPAPERS_DIR = path.join(SRC_DIR, "wallpapers");
const ARTICLES_DIR = path.join(SRC_DIR, "articles");
const ASSETS_WALLPAPERS_DIR = path.join(SRC_DIR, "assets", "wallpapers");
const UPSCALED_DIR = path.join(SRC_DIR, "assets", "upscaled");
const DATA_DIR = path.join(SRC_DIR, "_data");
const CACHE_BASE_DIR = path.resolve(
  (process.env.WALLDROP_CACHE_DIR && process.env.WALLDROP_CACHE_DIR.trim()) || path.join(ROOT_DIR, ".cache")
);
const CACHE_DOWNLOADS_DIR = path.join(CACHE_BASE_DIR, "downloads");

function sanitizeSlug(raw) {
  return String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function resolveConfined(baseDir, userRelative) {
  const clean = String(userRelative || "").replace(/^\/+/, "");
  if (!clean || clean.includes("\0")) {
    throw new Error("Invalid path.");
  }
  const baseResolved = path.resolve(baseDir);
  const resolved = path.resolve(baseResolved, clean);
  if (!resolved.startsWith(baseResolved + path.sep)) {
    throw new Error("Path escapes target directory.");
  }
  return resolved;
}

function resolveWebAssetPath(webPath) {
  if (!webPath) return null;
  const rel = String(webPath).replace(/^\/+/, "");
  try {
    return resolveConfined(SRC_DIR, rel);
  } catch {
    return null;
  }
}

function normalizeSeoInput({ seoTitle, seoDescription, seoOgImage }, existingSeo = {}) {
  const next = {};
  const t = seoTitle !== undefined ? String(seoTitle).trim() : String(existingSeo.title || "").trim();
  const d = seoDescription !== undefined ? String(seoDescription).trim() : String(existingSeo.description || "").trim();
  const og = seoOgImage !== undefined ? String(seoOgImage).trim() : String(existingSeo.ogImage || "").trim();
  if (t) next.title = t;
  if (d) next.description = d;
  if (og) next.ogImage = og;
  return Object.keys(next).length ? next : null;
}

function loadArticleRecord(file) {
  const fileSlug = path.basename(file, ".md");
  const full = resolveConfined(ARTICLES_DIR, file);
  const parsed = matter.read(full);
  const imgFs = resolveWebAssetPath(parsed.data.image);
  const imageExists = Boolean(imgFs && fs.existsSync(imgFs));
  const slug = sanitizeSlug(parsed.data.slug || fileSlug) || fileSlug;

  return {
    fileSlug,
    slug,
    title: parsed.data.title || fileSlug,
    excerpt: parsed.data.excerpt || "",
    category: parsed.data.category || "Guides",
    wallpaperFormat: parsed.data.wallpaperFormat || "",
    image: parsed.data.image || "",
    imageExists,
    imageAlt: parsed.data.imageAlt || "",
    gradientClass: parsed.data.gradientClass || "grad-5",
    date: parsed.data.date || null,
    author: parsed.data.author || "Saad Jutt",
    readTime: String(parsed.data.readTime || "5 min read").trim(),
    seo: parsed.data.seo || {},
    body: parsed.content.trim(),
    url: `/article/${slug}/`,
  };
}

function listArticles() {
  if (!fs.existsSync(ARTICLES_DIR)) return [];
  const files = fs.readdirSync(ARTICLES_DIR).filter((f) => f.endsWith(".md"));
  const items = files.map(loadArticleRecord);
  items.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return items;
}

function loadAllSettings() {
  const readJson = (name) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), "utf8"));
  return {
    settings: readJson("settings.json"),
    site: readJson("site.json"),
    features: readJson("features.json"),
    categories: readJson("categories.json"),
  };
}

function saveSettingsBundle(payload) {
  const current = loadAllSettings();
  const changedRelPaths = [];

  if (payload.settings && typeof payload.settings === "object") {
    const s = payload.settings;
    const nextSettings = {
      title: String(s.title ?? current.settings.title ?? "WallDrop4K").trim() || "WallDrop4K",
      tagline: String(s.tagline ?? current.settings.tagline ?? "").trim(),
      description: String(s.description ?? current.settings.description ?? "").trim(),
      contactEmail: String(s.contactEmail ?? current.settings.contactEmail ?? "").trim(),
      social: {
        twitter: String((s.social && s.social.twitter) ?? (current.settings.social && current.settings.social.twitter) ?? "").trim(),
        instagram: String((s.social && s.social.instagram) ?? (current.settings.social && current.settings.social.instagram) ?? "").trim(),
        pinterest: String((s.social && s.social.pinterest) ?? (current.settings.social && current.settings.social.pinterest) ?? "").trim(),
      },
    };
    fs.writeFileSync(path.join(DATA_DIR, "settings.json"), JSON.stringify(nextSettings, null, 2) + "\n", "utf8");
    changedRelPaths.push("src/_data/settings.json");
  }

  if (payload.site && typeof payload.site === "object") {
    const nextSite = {
      ...current.site,
      operator: String(payload.site.operator ?? current.site.operator ?? "").trim(),
      jurisdiction: String(payload.site.jurisdiction ?? current.site.jurisdiction ?? "").trim(),
    };
    fs.writeFileSync(path.join(DATA_DIR, "site.json"), JSON.stringify(nextSite, null, 2) + "\n", "utf8");
    changedRelPaths.push("src/_data/site.json");
  }

  if (payload.features && typeof payload.features === "object") {
    const nextFeatures = {
      ...current.features,
      newsletterEnabled: Boolean(payload.features.newsletterEnabled),
    };
    fs.writeFileSync(path.join(DATA_DIR, "features.json"), JSON.stringify(nextFeatures, null, 2) + "\n", "utf8");
    changedRelPaths.push("src/_data/features.json");
  }

  if (payload.categories && typeof payload.categories === "object") {
    const sanitizeCatList = (arr) =>
      (Array.isArray(arr) ? arr : [])
        .map((c) => ({
          slug: sanitizeSlug(c.slug),
          name: String(c.name || "").trim(),
          description: String(c.description || "").trim(),
          gradient: String(c.gradient || "grad-1").trim(),
        }))
        .filter((c) => c.slug && c.name);

    const nextCategories = {
      ...current.categories,
      desktop: payload.categories.desktop
        ? sanitizeCatList(payload.categories.desktop)
        : current.categories.desktop,
      mobile: payload.categories.mobile
        ? sanitizeCatList(payload.categories.mobile)
        : current.categories.mobile,
    };
    fs.writeFileSync(path.join(DATA_DIR, "categories.json"), JSON.stringify(nextCategories, null, 2) + "\n", "utf8");
    changedRelPaths.push("src/_data/categories.json");
  }

  return { updated: loadAllSettings(), changedRelPaths };
}

function normalizeWebRef(val) {
  if (!val || typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed.startsWith("/")) return null;
  return trimmed.replace(/\\/g, "/");
}

function collectAssetReferences() {
  const refs = new Map(); // webPath -> Set("wallpaper:slug" | "article:slug")
  const missingSources = [];

  const addRef = (webPath, ownerLabel) => {
    const norm = normalizeWebRef(webPath);
    if (!norm) return;
    if (!refs.has(norm)) refs.set(norm, new Set());
    refs.get(norm).add(ownerLabel);
  };

  if (fs.existsSync(WALLPAPERS_DIR)) {
    for (const file of fs.readdirSync(WALLPAPERS_DIR).filter((f) => f.endsWith(".md"))) {
      const slug = path.basename(file, ".md");
      const parsed = matter.read(path.join(WALLPAPERS_DIR, file));
      const d = parsed.data || {};
      const owner = `wallpaper:${slug}`;
      addRef(d.image, owner);
      addRef(d.thumbnail, owner);
      addRef(d.upscaledImage, owner);
      if (d.seo && d.seo.ogImage) addRef(d.seo.ogImage, owner);

      const imgFs = resolveWebAssetPath(d.image);
      if (!imgFs || !fs.existsSync(imgFs)) {
        missingSources.push({
          type: "wallpaper",
          slug,
          title: d.title || slug,
          category: d.category || "desktop",
          subcategory: d.subcategory || "4k",
          expectedPath: d.image || "",
          editUrl: `/manage/?tab=wallpapers&slug=${encodeURIComponent(slug)}`,
        });
      }
    }
  }

  if (fs.existsSync(ARTICLES_DIR)) {
    for (const file of fs.readdirSync(ARTICLES_DIR).filter((f) => f.endsWith(".md"))) {
      const slug = path.basename(file, ".md");
      const parsed = matter.read(path.join(ARTICLES_DIR, file));
      const d = parsed.data || {};
      const owner = `article:${slug}`;
      addRef(d.image, owner);
      if (d.seo && d.seo.ogImage) addRef(d.seo.ogImage, owner);

      if (d.image) {
        const imgFs = resolveWebAssetPath(d.image);
        if (!imgFs || !fs.existsSync(imgFs)) {
          missingSources.push({
            type: "article",
            slug,
            title: d.title || slug,
            expectedPath: d.image,
            editUrl: `/manage/?tab=articles&slug=${encodeURIComponent(slug)}`,
          });
        }
      }
    }
  }

  return { refs, missingSources };
}

async function scanAssetHealth() {
  const { refs, missingSources } = collectAssetReferences();

  const inspectDir = async (dir, webPrefix, scope) => {
    if (!fs.existsSync(dir)) return [];
    const entries = fs.readdirSync(dir).filter((f) => !f.startsWith("."));
    const out = [];
    for (const filename of entries) {
      const full = path.join(dir, filename);
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const webPath = `${webPrefix}/${filename}`;
      const owners = refs.has(webPath) ? Array.from(refs.get(webPath)) : [];
      let width = null;
      let height = null;
      try {
        const m = await sharp(full).metadata();
        const rot = m.orientation >= 5;
        width = rot ? m.height : m.width;
        height = rot ? m.width : m.height;
      } catch {
        // non-image or unreadable
      }
      out.push({
        scope,
        filename,
        webPath,
        bytes: stat.size,
        fileSize: formatFileSize(stat.size),
        dimensions: width && height ? `${width} × ${height}` : "—",
        referenced: owners.length > 0,
        referencedBy: owners,
      });
    }
    return out;
  };

  const wallpaperAssets = await inspectDir(ASSETS_WALLPAPERS_DIR, "/assets/wallpapers", "wallpapers");
  const upscaledAssets = await inspectDir(UPSCALED_DIR, "/assets/upscaled", "upscaled");
  const allAssets = wallpaperAssets.concat(upscaledAssets);
  const orphanedAssets = allAssets.filter((a) => !a.referenced);

  let cacheFiles = 0;
  let cacheBytes = 0;
  if (fs.existsSync(CACHE_DOWNLOADS_DIR)) {
    for (const sub of fs.readdirSync(CACHE_DOWNLOADS_DIR)) {
      const subDir = path.join(CACHE_DOWNLOADS_DIR, sub);
      if (!fs.statSync(subDir).isDirectory()) continue;
      for (const f of fs.readdirSync(subDir)) {
        const p = path.join(subDir, f);
        const st = fs.statSync(p);
        if (st.isFile() && f !== "manifest.json") {
          cacheFiles += 1;
          cacheBytes += st.size;
        }
      }
    }
  }

  return {
    missingSources,
    orphanedAssets,
    totals: {
      totalAssets: allAssets.length,
      orphanedCount: orphanedAssets.length,
      missingCount: missingSources.length,
      totalAssetBytes: allAssets.reduce((acc, a) => acc + a.bytes, 0),
      totalAssetSize: formatFileSize(allAssets.reduce((acc, a) => acc + a.bytes, 0)),
      cacheFiles,
      cacheSize: formatFileSize(cacheBytes),
    },
  };
}

function deleteOrphanedAsset(scope, filename) {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.startsWith(".")) {
    throw new Error("Invalid asset filename.");
  }
  const baseDir = scope === "upscaled" ? UPSCALED_DIR : scope === "wallpapers" ? ASSETS_WALLPAPERS_DIR : null;
  if (!baseDir) throw new Error("Invalid asset scope.");

  const targetPath = resolveConfined(baseDir, filename);
  if (!fs.existsSync(targetPath)) {
    throw new Error("Asset file does not exist.");
  }

  const webPath = scope === "upscaled" ? `/assets/upscaled/${filename}` : `/assets/wallpapers/${filename}`;
  const { refs } = collectAssetReferences();
  if (refs.has(webPath)) {
    throw new Error(`Refusing to delete referenced asset (${Array.from(refs.get(webPath)).join(", ")}).`);
  }

  fs.unlinkSync(targetPath);
  const repoRelPath = scope === "upscaled" ? `src/assets/upscaled/${filename}` : `src/assets/wallpapers/${filename}`;
  return { deleted: webPath, repoRelPath };
}

function findDuplicateLocalAsset(fileBuffer, excludeRelFilename = null) {
  if (!fs.existsSync(ASSETS_WALLPAPERS_DIR)) return null;
  const targetSha = computeGitBlobSha(fileBuffer);
  for (const name of fs.readdirSync(ASSETS_WALLPAPERS_DIR)) {
    if (name.startsWith(".") || name === excludeRelFilename) continue;
    const full = path.join(ASSETS_WALLPAPERS_DIR, name);
    const st = fs.statSync(full);
    if (!st.isFile() || st.size !== fileBuffer.length) continue;
    const sha = computeGitBlobSha(fs.readFileSync(full));
    if (sha === targetSha) {
      return { filename: name, webPath: `/assets/wallpapers/${name}`, gitSha: sha };
    }
  }
  return null;
}

function getAssetRefCount(webPath) {
  const { refs } = collectAssetReferences();
  const set = refs.get(normalizeWebRef(webPath));
  return set ? set.size : 0;
}

module.exports = {
  SRC_DIR,
  WALLPAPERS_DIR,
  ARTICLES_DIR,
  ASSETS_WALLPAPERS_DIR,
  UPSCALED_DIR,
  DATA_DIR,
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
};
