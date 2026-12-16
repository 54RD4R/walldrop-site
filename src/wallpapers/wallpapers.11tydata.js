const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");
const { toWebpThumbnail, toWebpDisplayImage, toJpegSocialImage } = require("../_11ty/image-helpers.js");
const { plainText } = require("../_11ty/text-helpers.js");
const { readImageMeta } = require("../_11ty/image-meta.js");
const { buildWallpaperVariants } = require("../_11ty/variant-helpers.js");

function resolveExistingSource(imageWebPath) {
  if (!imageWebPath) return null;
  const rel = String(imageWebPath).replace(/^\/+/, "");
  const full = path.join("src", rel);
  return fs.existsSync(full) ? full : null;
}

function isDraftWallpaper(data) {
  return Boolean(data && (data.draft === true || data.status === "draft"));
}

module.exports = {
  layout: "wallpaper.njk",

  permalink: (data) =>
    isDraftWallpaper(data) ? false : `/wallpaper/${data.page.fileSlug}/index.html`,

  eleventyComputed: {
    eleventyExcludeFromCollections: (data) => isDraftWallpaper(data),

    // True only when the referenced original file actually exists on disk.
    imageAvailable: (data) => Boolean(resolveExistingSource(data.image)),

    // Width, height, file size, format, and resolution label, read from the
    // uploaded image at build time. null if there's no image on disk yet.
    imageMeta: async (data) => {
      const srcPath = resolveExistingSource(data.image);
      if (!srcPath) {
        if (data.image) console.warn(`[imageMeta] Missing source file for ${data.page.fileSlug}: ${data.image}`);
        return null;
      }
      try {
        return await readImageMeta(srcPath);
      } catch (err) {
        console.warn(`[imageMeta] Could not read ${data.image}: ${err.message}`);
        return null;
      }
    },

    // Build and cache the three downloadable resolution tiers (Screen Optimised,
    // QHD / 2K, Ultra HD / 4K) while preserving the original file untouched.
    variants: async (data) => {
      const srcPath = resolveExistingSource(data.image);
      if (!srcPath) return null;
      try {
        const meta = await readImageMeta(srcPath);
        return await buildWallpaperVariants({
          slug: data.page.fileSlug,
          imageWebPath: data.image,
          upscaledWebPath: data.upscaledImage || null,
          origMeta: meta,
        });
      } catch (err) {
        console.warn(`[variants] Could not build variants for ${data.page.fileSlug}: ${err.message}`);
        return null;
      }
    },

    // Alt text for the main image.
    imageAlt: (data) => data.imageAlt || data.title,

    // Compressed 1920px WebP for on-screen preview (hero and detail stage).
    // Uses GitHub-stored preview when available, otherwise generates via eleventy-img.
    displayImage: async (data) => {
      const slug = data.page && data.page.fileSlug;
      if (slug && resolveExistingSource(`/assets/previews/${slug}-display.webp`)) {
        return `/assets/previews/${slug}-display.webp`;
      }
      const srcPath = resolveExistingSource(data.image);
      if (!srcPath) return null;
      try {
        return await toWebpDisplayImage(srcPath);
      } catch (err) {
        console.warn(`[displayImage] Falling back to original for ${data.image}: ${err.message}`);
        return data.image;
      }
    },

    // Breadcrumb trail (visible on the page and in BreadcrumbList JSON-LD):
    // Home > Desktop/Mobile > subcategory > this wallpaper.
    breadcrumbs: (data) => {
      const list = (data.categories && data.categories[data.category]) || [];
      const sub = list.find((c) => c.slug === data.subcategory);
      const subUrl = `/category/${data.category}/${data.subcategory}/`;
      return [
        { name: "Home", url: "/" },
        { name: data.category === "desktop" ? "Desktop" : "Mobile", url: subUrl },
        { name: sub ? sub.name : data.subcategory, url: subUrl },
        { name: data.title, url: data.page.url },
      ];
    },

    seoTitle: (data) => (data.seo && data.seo.title) || data.title,

    metaDescription: (data) => {
      if (data.seo && data.seo.description) return data.seo.description;
      try {
        const raw = fs.readFileSync(data.page.inputPath, "utf8");
        return plainText(matter(raw).content, 160);
      } catch (err) {
        console.warn(`[metaDescription] Falling back to site description for ${data.page.inputPath}: ${err.message}`);
        return (data.settings && data.settings.description) || "";
      }
    },

    // Compressed 480px WebP thumbnail for grid cards. Uses GitHub-stored thumbnail if present.
    cardImage: async (data) => {
      if (data.thumbnail && resolveExistingSource(data.thumbnail)) return data.thumbnail;
      const slug = data.page && data.page.fileSlug;
      if (slug && resolveExistingSource(`/assets/previews/${slug}-thumb.webp`)) {
        return `/assets/previews/${slug}-thumb.webp`;
      }
      const srcPath = resolveExistingSource(data.image);
      if (!srcPath) return null;
      try {
        return await toWebpThumbnail(srcPath);
      } catch (err) {
        console.warn(`[cardImage] Falling back to full image for ${data.image}: ${err.message}`);
        return data.image;
      }
    },

    // og:image / twitter:image — normalized 1200px JPEG or sitewide default.
    ogImage: async (data) => {
      const candidate = (data.seo && data.seo.ogImage) || data.image;
      const srcPath = resolveExistingSource(candidate);
      if (!srcPath) return data.defaultOgImage;
      try {
        return await toJpegSocialImage(srcPath);
      } catch (err) {
        console.warn(`[ogImage] Falling back to default share image for ${candidate}: ${err.message}`);
        return data.defaultOgImage;
      }
    },
  },
};
