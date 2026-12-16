const fs = require("fs");
const path = require("path");
const { plainText } = require("./src/_11ty/text-helpers.js");
const pluginRss = require("@11ty/eleventy-plugin-rss");
const markdownIt = require("markdown-it");

// Pipe tables typed into the CMS come back escaped: every row starts with
// "\|", rows are separated by blank lines, and there's no "|---|" header
// separator, so markdown shows them as raw text. This rebuilds those runs
// of rows into a real markdown table before parsing (first row = header).
// Normal, correctly written tables are left alone. The source files are
// never changed, so this keeps working after future CMS saves.
function repairEscapedTables(src) {
  const lines = src.split(/\r?\n/);
  const out = [];
  const isEscapedRow = (l) => /^\s*\\\|.*\|\s*$/.test(l);
  const isSeparator = (l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);
  let i = 0;
  while (i < lines.length) {
    if (!isEscapedRow(lines[i])) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const rows = [];
    let j = i;
    while (j < lines.length && (isEscapedRow(lines[j]) || isSeparator(lines[j]) || lines[j].trim() === "")) {
      if (lines[j].trim() !== "") rows.push(lines[j].trim().replace(/\\\|/g, "|"));
      j += 1;
    }
    if (rows.length >= 2) {
      if (!isSeparator(rows[1])) {
        const cols = rows[0].replace(/^\||\|$/g, "").split("|").length;
        rows.splice(1, 0, "|" + " --- |".repeat(cols));
      }
      out.push("", ...rows, "");
    } else {
      out.push(...lines.slice(i, j));
    }
    i = j;
  }
  return out.join("\n");
}

module.exports = function (eleventyConfig) {
  eleventyConfig.addPlugin(pluginRss);

  // ============ Markdown ============
  // Same settings as Eleventy's default (html: true; tables are on in
  // markdown-it by default), plus: escaped CMS tables are repaired (see
  // repairEscapedTables above), and every table is wrapped in a scroll box
  // so wide tables scroll sideways on phones instead of breaking the page.
  const md = markdownIt({ html: true });
  const parse = md.parse.bind(md);
  md.parse = (src, env) => parse(repairEscapedTables(src), env);
  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => "</table></div>\n";
  eleventyConfig.setLibrary("md", md);

  // Favicon fallback for browsers and crawlers that ask for /favicon.ico.
  eleventyConfig.addPassthroughCopy("src/favicon.ico");

  // ============ Passthrough copy — static files ship to _site untouched ============
  eleventyConfig.addPassthroughCopy("src/style.css");
  eleventyConfig.addPassthroughCopy("src/script.js");
  eleventyConfig.addPassthroughCopy("src/manage.js");
  eleventyConfig.addPassthroughCopy("src/realesrgan-worker.js");
  eleventyConfig.addPassthroughCopy("src/favicon.svg");
  eleventyConfig.addPassthroughCopy("src/assets");
  eleventyConfig.addPassthroughCopy("src/admin");
  // Cloudflare Pages reads this from the build output root.
  eleventyConfig.addPassthroughCopy("src/_headers");

  // One id per build, added to the CSS and JS URLs so a new deploy always
  // loads fresh files, even in browsers that cached an earlier version.
  eleventyConfig.addGlobalData("buildId", () => Date.now().toString(36));
  eleventyConfig.addPassthroughCopy("src/_redirects");

  // Decap CMS's admin/index.html is a static app shell (loads the CMS
  // script itself), not an Eleventy template — don't run it through the
  // HTML template engine, just ship it as-is via the passthrough above.
  eleventyConfig.ignores.add("src/admin/index.html");

  // ============ Filters ============

  // Look up a category object by its slug — this is what keeps the nav,
  // footer, and every wallpaper's "tag" pill in sync with categories.json
  // automatically, instead of hand-typing category names in templates.
  eleventyConfig.addFilter("findBySlug", (list, slug) => {
    return (list || []).find((item) => item.slug === slug);
  });

  // "Sep 3, 2026" — used for the "Added" row on wallpaper/article pages.
  // A missing/unparsable date (e.g. a CMS entry saved without one) falls
  // back to "" instead of rendering "Invalid Date" to a visitor.
  eleventyConfig.addFilter("readableDate", (dateObj) => {
    const d = new Date(dateObj);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  });

  // "2026-09-03" — used in sitemap.xml and JSON-LD, where dates must be ISO.
  // new Date(undefined).toISOString() throws (RangeError: Invalid time
  // value), which would otherwise take down the whole build over one
  // wallpaper/article missing its date — fall back to "" instead.
  eleventyConfig.addFilter("isoDate", (dateObj) => {
    const d = new Date(dateObj);
    if (Number.isNaN(d.getTime())) return "";
    return d.toISOString().split("T")[0];
  });

  // Strip markdown/HTML down to a plain-text excerpt for JSON-LD, capped
  // at `length` characters. Shared with wallpapers.11tydata.js's
  // auto-generated meta description — see src/_11ty/text-helpers.js.
  eleventyConfig.addFilter("plainText", plainText);

  // Pull the leading number out of a "3840 × 2160" style string, for
  // JSON-LD ImageObject width/height.
  eleventyConfig.addFilter("dimension", (str, which) => {
    const match = String(str || "").match(/(\d+)\s*[×x]\s*(\d+)/i);
    if (!match) return "";
    return which === "height" ? match[2] : match[1];
  });

  // JSON-safe string escaping for inline JSON-LD blocks (Nunjucks has no
  // built-in tojson/dump filter).
  eleventyConfig.addFilter("jsonify", (val) => JSON.stringify(val));

  // "https://example.com" -> "example.com", for mentioning the site's
  // own domain in body copy (e.g. the privacy policy) without the
  // scheme reading awkwardly.
  eleventyConfig.addFilter("bareDomain", (url) => String(url || "").replace(/^https?:\/\//, ""));

  // One trailing-slash form for every canonical/og:url/sitemap URL:
  // "/articles/index.html" -> "/articles/", "/category/x" -> "/category/x/".
  // Files with an extension (sitemap.xml, robots.txt) are left alone.
  eleventyConfig.addFilter("canonicalPath", (url) => {
    let path = String(url || "/").replace(/index\.html$/, "");
    const lastSegment = path.split("/").pop();
    if (!path.endsWith("/") && !/\.[a-z0-9]+$/i.test(lastSegment)) path += "/";
    return path;
  });

  // BreadcrumbList JSON-LD from [{ name, url }] items. Item URLs become
  // absolute on the production domain. "<" is escaped so a title can't
  // close the surrounding <script> tag.
  eleventyConfig.addFilter("breadcrumbSchema", (items, siteUrl) => {
    const schema = {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: (items || []).map((item, i) => ({
        "@type": "ListItem",
        position: i + 1,
        name: item.name,
        item: siteUrl + item.url,
      })),
    };
    return JSON.stringify(schema).replace(/</g, "\\u003c");
  });

  // Guides (articles) tagged for one wallpaper format — "desktop" or
  // "mobile" — so category and wallpaper pages can link to them.
  eleventyConfig.addFilter("byWallpaperFormat", (list, format) =>
    (list || []).filter((item) => item.data.wallpaperFormat === format)
  );

  // Same wallpaper/mobile collection minus the current page, for "Related
  // wallpapers" — avoids relying on for-loop counters, which Nunjucks
  // doesn't reliably persist across iterations.
  eleventyConfig.addFilter("excludeSlug", (list, slug) =>
    (list || []).filter((item) => item.data.slug !== slug)
  );

  // Wallpapers matching one category/subcategory pair — used by
  // category.njk. Plain JS filtering instead of Nunjucks' inline
  // `{% for x in y if ... %}`, which doesn't reliably evaluate
  // multi-condition expressions.
  eleventyConfig.addFilter("byCategory", (list, category, subcategory) =>
    (list || []).filter(
      (item) => item.data.category === category && item.data.subcategory === subcategory
    )
  );

  // ============ Collections ============
  // Wallpapers are split by category (desktop/mobile) and by trending
  // status up front, since Nunjucks has no selectattr filter — this keeps
  // every template a plain {% for %} loop instead of inline filtering logic.

  const byNewestFirst = (a, b) => b.date - a.date;
  const isPublished = (item) => !(item.data.draft === true || item.data.status === "draft");

  eleventyConfig.addCollection("desktopWallpapers", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "desktop")
      .sort(byNewestFirst)
  );

  eleventyConfig.addCollection("mobileWallpapers", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "mobile")
      .sort(byNewestFirst)
  );

  eleventyConfig.addCollection("trendingDesktop", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "desktop" && item.data.trending)
      .sort(byNewestFirst)
  );

  eleventyConfig.addCollection("trendingMobile", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "mobile" && item.data.trending)
      .sort(byNewestFirst)
  );

  eleventyConfig.addCollection("allWallpapers", (api) =>
    api.getFilteredByGlob("src/wallpapers/*.md").filter(isPublished).sort(byNewestFirst)
  );

  const LATEST_DROPS_COUNT = 12;

  eleventyConfig.addCollection("latestDropsDesktop", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "desktop")
      .sort(byNewestFirst)
      .slice(0, LATEST_DROPS_COUNT)
  );

  eleventyConfig.addCollection("latestDropsMobile", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "mobile")
      .sort(byNewestFirst)
      .slice(0, LATEST_DROPS_COUNT)
  );

  eleventyConfig.addCollection("allArticles", (api) =>
    api.getFilteredByGlob("src/articles/*.md").sort(byNewestFirst)
  );

  // Homepage hero — the newest featured desktop wallpapers. Desktop only,
  // because a landscape image is the one that fills a full-width banner
  // without cropping the subject out.
  eleventyConfig.addCollection("heroWallpapers", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter((item) => isPublished(item) && item.data.category === "desktop" && item.data.featured && item.data.displayImage)
      .sort(byNewestFirst)
      .slice(0, 5)
  );

  // Every category that has at least one wallpaper, most populated first.
  // Each carries its newest wallpaper as the cover image. The homepage shows
  // the top 8; /categories/ shows all of them.
  eleventyConfig.addCollection("occupiedCategoryCards", (api) => {
    let categoriesData = { desktop: [], mobile: [] };
    try {
      categoriesData = JSON.parse(
        fs.readFileSync(path.join(__dirname, "src", "_data", "categories.json"), "utf8")
      );
    } catch {
      categoriesData = require("./src/_data/categories.json");
    }
    const groups = new Map();
    for (const w of api.getFilteredByGlob("src/wallpapers/*.md").filter(isPublished).sort(byNewestFirst)) {
      const key = `${w.data.category}/${w.data.subcategory}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(w);
    }
    const cards = [];
    for (const [key, list] of groups) {
      const [type, slug] = key.split("/");
      const cat = (categoriesData[type] || []).find((c) => c.slug === slug);
      if (!cat) continue;
      cards.push({
        type,
        slug,
        name: cat.name,
        url: `/category/${type}/${slug}/`,
        count: list.length,
        cover: list[0].data.cardImage || null,
        coverColor: list[0].data.imageMeta ? list[0].data.imageMeta.dominantColor : null,
      });
    }
    return cards.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  // Every wallpaper, in the exact shape the /favorites/ page, the header's
  // "Surprise me" shuffle, and the detail page's Prev/Next controls all
  // need — see src/wallpapers-index.njk (recomputed fresh on every build,
  // same as searchIndex below). tags is included so Prev/Next can match
  // the same chip filter a visitor had active on a category page.
  eleventyConfig.addCollection("wallpaperIndex", (api) =>
    api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter(isPublished)
      .sort(byNewestFirst)
      .map((item) => {
        const v = item.data.variants;
        const label = v ? v.effectiveLabel : (item.data.imageMeta ? item.data.imageMeta.label : "");
        const resolution = v ? v.effectiveDimensions : (item.data.imageMeta ? item.data.imageMeta.dimensions : "");
        return {
          slug: item.fileSlug,
          title: item.data.title,
          category: item.data.category,
          subcategory: item.data.subcategory,
          tags: (item.data.tags || []).map((t) => String(t).trim().toLowerCase()),
          dominantColor: item.data.imageMeta ? item.data.imageMeta.dominantColor : null,
          url: item.url,
          image: item.data.imageAvailable ? (item.data.image || null) : null,
          imageAlt: item.data.imageAlt || "",
          thumbnail: item.data.cardImage || null,
          gradientClass: item.data.gradientClass || null,
          resolution,
          label,
          has4k: Boolean(v && v.uhd && v.uhd.available),
          isAiUpscaled: Boolean(v && v.hasAiUpscale),
          date: item.date ? new Date(item.date).toISOString().split("T")[0] : "",
        };
      })
  );

  // Flat, plain-object index consumed by /search-index.json — the data
  // behind the site's real client-side search (title/category/tags for
  // wallpapers, title/category/excerpt for articles).
  eleventyConfig.addCollection("searchIndex", (api) => {
    const wallpapers = api
      .getFilteredByGlob("src/wallpapers/*.md")
      .filter(isPublished)
      .sort(byNewestFirst)
      .map((item) => {
        const v = item.data.variants;
        const label = v ? v.effectiveLabel : (item.data.imageMeta ? item.data.imageMeta.label : "");
        const resolution = v ? v.effectiveDimensions : (item.data.imageMeta ? item.data.imageMeta.dimensions : "");
        return {
          type: "wallpaper",
          slug: item.fileSlug,
          title: item.data.title,
          category: item.data.category,
          subcategory: item.data.subcategory,
          tags: item.data.tags || [],
          url: item.url,
          image: item.data.imageAvailable ? (item.data.image || null) : null,
          imageAlt: item.data.imageAlt || "",
          thumbnail: item.data.cardImage || null,
          gradientClass: item.data.gradientClass || null,
          resolution,
          label,
          has4k: Boolean(v && v.uhd && v.uhd.available),
          isAiUpscaled: Boolean(v && v.hasAiUpscale),
        };
      });

    const articles = api
      .getFilteredByGlob("src/articles/*.md")
      .sort(byNewestFirst)
      .map((item) => ({
        type: "article",
        title: item.data.title,
        category: item.data.category,
        // Stripped of markdown syntax here at the source — this feeds the
        // client-side search-result card in script.js, which just escapes
        // HTML entities and doesn't render/strip markdown on its own.
        excerpt: plainText(item.data.excerpt || "", 300),
        tags: [],
        url: item.url,
        image: item.data.featuredImage || null,
        imageAlt: item.data.imageAlt || "",
        gradientClass: item.data.gradientClass || null,
      }));

    return wallpapers.concat(articles);
  });

  return {
    dir: {
      input: "src",
      output: "_site",
      includes: "_includes",
      data: "_data",
    },
    markdownTemplateEngine: "njk",
    htmlTemplateEngine: "njk",
    templateFormats: ["njk", "md", "html"],
  };
};
