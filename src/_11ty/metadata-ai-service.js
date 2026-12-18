// Server-side AI Wallpaper Metadata Generator powered by Google Gemini (@google/genai Interactions API).
//
// Security & architectural invariants:
// - Uses process.env.GEMINI_API_KEY exclusively on the server; never exposes keys to browser JS.
// - Never writes files to src/, _site/, or .cache/, and never creates GitHub commits.
// - Downscales an in-memory inspection copy with sharp so 4K/8K originals are analyzed cleanly
//   without large base64 payloads or altering the original upload.
// - Strictly validates category & subcategory against live src/_data/categories.json taxonomy.

const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const { GoogleGenAI } = require("@google/genai");
const { sanitizeSlug } = require("./admin-store.js");
const { GITHUB_MAX_FILE_BYTES, validateFileForGitHub } = require("./storage-service.js");

const ALLOWED_DECODED_FORMATS = new Set(["png", "jpeg", "webp", "avif"]);
const DEFAULT_GEMINI_MODEL = "gemini-4-hydrogen";
const CATEGORIES_JSON_PATH = path.join(process.cwd(), "src", "_data", "categories.json");

const GENERIC_TITLE_PATTERNS = [
  /^(beautiful|amazing|cool|awesome|stunning|best|nice|epic)\s+(4k|8k|hd|uhd|desktop|mobile|phone)?\s*(wallpaper|background)s?$/i,
  /^(4k|8k|hd|uhd)\s+(wallpaper|background)s?$/i,
  /^untitled(\s+wallpaper)?$/i,
];

class MetadataAiError extends Error {
  constructor(message, status = 500, code = "AI_METADATA_ERROR") {
    super(message);
    this.name = "MetadataAiError";
    this.status = status;
    this.code = code;
  }
}

function getConfiguredModel() {
  const raw = String(process.env.GEMINI_METADATA_MODEL || "").trim();
  return raw || DEFAULT_GEMINI_MODEL;
}

function getConfiguredApiKey() {
  return String(process.env.GEMINI_API_KEY || "").trim();
}

function getAiMetadataCapabilities() {
  return {
    available: Boolean(getConfiguredApiKey()),
    model: getConfiguredModel(),
  };
}

function createGeminiClient(apiKey) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function loadTaxonomy() {
  const raw = JSON.parse(fs.readFileSync(CATEGORIES_JSON_PATH, "utf8"));
  const normalizeList = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .map((item) => ({
        slug: String(item.slug || "").trim().toLowerCase(),
        name: String(item.name || "").trim(),
        description: String(item.description || "").trim(),
      }))
      .filter((item) => item.slug && item.name);

  return {
    desktop: normalizeList(raw.desktop),
    mobile: normalizeList(raw.mobile),
  };
}

async function prepareInspectionImage(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new MetadataAiError("Image file is required for AI analysis.", 400, "MISSING_IMAGE");
  }

  const sizeCheck = validateFileForGitHub("Uploaded wallpaper", imageBuffer);
  if (!sizeCheck.ok) {
    throw new MetadataAiError(sizeCheck.error, 413, "FILE_TOO_LARGE");
  }

  let meta;
  try {
    meta = await sharp(imageBuffer).metadata();
  } catch {
    throw new MetadataAiError("Uploaded file is not a readable image.", 400, "INVALID_IMAGE");
  }

  const format = String(meta && meta.format ? meta.format : "").toLowerCase();
  if (!ALLOWED_DECODED_FORMATS.has(format)) {
    throw new MetadataAiError(
      "Unsupported image format. Allowed decoded formats: PNG, JPG, WebP, AVIF.",
      400,
      "UNSUPPORTED_FORMAT"
    );
  }

  const rotated = Number(meta.orientation || 0) >= 5;
  const width = Number(rotated ? meta.height : meta.width) || 0;
  const height = Number(rotated ? meta.width : meta.height) || 0;
  if (!width || !height) {
    throw new MetadataAiError("Could not determine valid image dimensions.", 400, "INVALID_DIMENSIONS");
  }

  // Create a lightweight inspection-only copy in memory so 4K/8K files never bloat base64 calls.
  const inspectionBuffer = await sharp(imageBuffer)
    .rotate()
    .resize({
      width: 1280,
      height: 1280,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 84, effort: 2 })
    .toBuffer();

  return {
    width,
    height,
    orientation: height > width ? "portrait" : "landscape",
    detectedCategory: height > width ? "mobile" : "desktop",
    sourceFormat: format === "jpeg" ? "JPG" : format.toUpperCase(),
    inspectionMimeType: "image/webp",
    inspectionBase64: inspectionBuffer.toString("base64"),
  };
}

function buildTaxonomyLines(list) {
  return list.map((c) => `- "${c.slug}" (${c.name}): ${c.description}`).join("\n");
}

function buildSystemInstruction(taxonomy) {
  return [
    "You are the lead curator and SEO editor for WallDrop4K, a curated 4K desktop and mobile wallpaper library.",
    "Analyze ONLY the visual content of the provided image (colors, subject, lighting, art style, composition, mood).",
    "Do NOT rely on any filename. Do NOT invent artist names, characters, franchises, locations, cameras, or brands unless unmistakably depicted.",
    "",
    "EXISTING TAXONOMY (STRICT — NEVER INVENT SLUGS):",
    "Desktop subcategories:",
    buildTaxonomyLines(taxonomy.desktop),
    "",
    "Mobile subcategories:",
    buildTaxonomyLines(taxonomy.mobile),
    "",
    "CATEGORY INTELLIGENCE RULES:",
    "1. Use category 'desktop' for landscape/square images and 'mobile' for portrait images unless the composition clearly dictates otherwise.",
    "2. Choose subcategory strictly from the slugs listed above for the chosen category.",
    "3. Prefer descriptive thematic subcategories (e.g. anime, nature, abstract, minimal, dark, space, cars, city, gaming, amoled) over resolution/device fallback slugs (4k, ultra-hd, 8k, iphone, samsung, android) whenever a thematic match fits.",
    "4. Distinguish visual mood from core subject: e.g., an illustrated anime character in a neon street belongs under 'anime', pure geometric gradients belong under 'abstract', minimalist uncluttered frames belong under 'minimal', predominantly pitch-black OLED art belongs under 'amoled' (mobile) or 'dark'.",
    "5. If the image does NOT clearly fit any thematic subcategory in the chosen list (for example: sports photography, food, real-world celebrity portrait, isolated product/watch/weapon, macro object not covered by taxonomy), set categoryConfidence to 'low', pick the closest safe existing slug as subcategory, and name a concise suggestedCategory plus confidenceReason.",
    "6. Otherwise set categoryConfidence to 'high' (clear match) or 'medium' (reasonable match) and keep suggestedCategory empty.",
    "",
    "EDITORIAL QUALITY RULES:",
    "- title: Distinctive, evocative, natural 2-6 words (Title Case). NEVER output generic slop like 'Beautiful 4K Wallpaper', 'Amazing Background', or 'Cool Desktop Wallpaper'.",
    "- slug: Lowercase hyphenated URL slug matching the title.",
    "- tags: 4 to 7 relevant, specific search terms (1-3 words each, no hashtags).",
    "- imageAlt: Concise, accurate accessibility description of what is actually visible (max 150 chars, no keyword stuffing).",
    "- body: 2-4 crisp, natural sentences in plain Markdown describing lighting, palette, composition, and ideal screen setup.",
    "- seoTitle: Concise page title <= 60 chars without keyword stuffing.",
    "- seoDescription: Natural search snippet 110-155 chars without keyword stuffing.",
    "- featuredRecommended / trendingRecommended: Honest editorial curation flags (true only for standout hero/trending quality visuals, plus brief 1-sentence reason).",
  ].join("\n");
}

function buildResponseSchema(taxonomy) {
  const allSubcategorySlugs = Array.from(
    new Set([
      ...taxonomy.desktop.map((c) => c.slug),
      ...taxonomy.mobile.map((c) => c.slug),
    ])
  );

  return {
    type: "object",
    properties: {
      title: { type: "string", description: "Distinctive natural 2-6 word wallpaper title." },
      slug: { type: "string", description: "Lowercase hyphenated URL slug." },
      category: {
        type: "string",
        enum: ["desktop", "mobile"],
        description: "Primary wallpaper format based on aspect ratio and framing.",
      },
      subcategory: {
        type: "string",
        enum: allSubcategorySlugs,
        description: "Existing subcategory slug chosen strictly from taxonomy.",
      },
      categoryConfidence: {
        type: "string",
        enum: ["high", "medium", "low"],
        description: "Confidence that the existing taxonomy fits the subject.",
      },
      suggestedCategory: {
        type: "string",
        description: "Optional new category name suggestion ONLY when categoryConfidence is low; otherwise empty string.",
      },
      confidenceReason: {
        type: "string",
        description: "Brief explanation of why this category fits or why confidence is low.",
      },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "4 to 7 useful search tags.",
      },
      imageAlt: { type: "string", description: "Accurate descriptive alt text for accessibility." },
      body: { type: "string", description: "Natural informative wallpaper description in plain Markdown." },
      seoTitle: { type: "string", description: "Concise SEO title <= 60 chars." },
      seoDescription: { type: "string", description: "Concise meta description <= 160 chars." },
      featuredRecommended: {
        type: "boolean",
        description: "Advisory recommendation on whether this image stands out for Hero featuring.",
      },
      trendingRecommended: {
        type: "boolean",
        description: "Advisory recommendation on whether this image fits Trending Now.",
      },
      recommendationReason: {
        type: "string",
        description: "One-sentence rationale for featured/trending recommendation.",
      },
    },
    required: [
      "title",
      "slug",
      "category",
      "subcategory",
      "categoryConfidence",
      "suggestedCategory",
      "confidenceReason",
      "tags",
      "imageAlt",
      "body",
      "seoTitle",
      "seoDescription",
      "featuredRecommended",
      "trendingRecommended",
      "recommendationReason",
    ],
  };
}

function cleanSingleLine(val, maxLen = 200) {
  return String(val || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanTitle(rawTitle, fallbackContext) {
  let t = cleanSingleLine(rawTitle, 90).replace(/^["']|["']$/g, "");
  if (!t || GENERIC_TITLE_PATTERNS.some((re) => re.test(t))) {
    t = fallbackContext || "Atmospheric Horizon Scene";
  }
  return t;
}

function cleanTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : String(rawTags || "")
        .split(",")
        .map((s) => s.trim());

  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const cleaned = cleanSingleLine(String(raw || "").replace(/^#+/, ""), 36);
    if (!cleaned || cleaned.length < 2) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 8) break;
  }
  return out;
}

function resolveTaxonomyMatch(rawCat, rawSubcat, rawConfidence, rawSuggested, rawReason, imageInfo, taxonomy) {
  const category =
    rawCat === "mobile" || rawCat === "desktop"
      ? rawCat
      : imageInfo.detectedCategory;

  const allowed = taxonomy[category] || [];
  const candidate = String(rawSubcat || "").trim().toLowerCase();

  let matched = allowed.find(
    (c) => c.slug === candidate || c.name.toLowerCase() === candidate
  );

  let categoryConfidence = ["high", "medium", "low"].includes(String(rawConfidence || "").toLowerCase())
    ? String(rawConfidence).toLowerCase()
    : "medium";
  let suggestedCategory = cleanSingleLine(rawSuggested, 60);
  let confidenceReason = cleanSingleLine(rawReason, 220);

  if (!matched) {
    const fallbackSlug =
      category === "mobile"
        ? "iphone"
        : Math.max(imageInfo.width, imageInfo.height) >= 3840
        ? "4k"
        : "ultra-hd";
    matched = allowed.find((c) => c.slug === fallbackSlug) || allowed[0];
    categoryConfidence = "low";
    if (!suggestedCategory && candidate) {
      suggestedCategory = cleanSingleLine(rawSubcat, 60);
    }
    if (!confidenceReason) {
      confidenceReason = "Image did not match a specific subcategory closely; using closest existing fallback.";
    }
  } else if (categoryConfidence !== "low") {
    suggestedCategory = "";
  }

  return {
    category,
    subcategory: matched ? matched.slug : category === "mobile" ? "iphone" : "4k",
    subcategoryName: matched ? matched.name : "",
    categoryConfidence,
    suggestedCategory,
    confidenceReason,
  };
}

function sanitizeAiOutput(rawJson, imageInfo, taxonomy) {
  const obj = rawJson && typeof rawJson === "object" ? rawJson : {};
  const taxonomyMatch = resolveTaxonomyMatch(
    obj.category,
    obj.subcategory,
    obj.categoryConfidence,
    obj.suggestedCategory,
    obj.confidenceReason,
    imageInfo,
    taxonomy
  );

  const fallbackLabel =
    taxonomyMatch.subcategoryName && !["4k", "ultra-hd", "8k", "iphone", "samsung", "android"].includes(taxonomyMatch.subcategory)
      ? `${taxonomyMatch.subcategoryName} ${imageInfo.orientation === "portrait" ? "Portrait" : "Scene"}`
      : `${imageInfo.orientation === "portrait" ? "Vertical" : "Widescreen"} Visual Study`;

  const title = cleanTitle(obj.title, fallbackLabel);
  const slug = sanitizeSlug(obj.slug || title) || sanitizeSlug(title) || `wallpaper-${Date.now().toString(36)}`;
  const tags = cleanTags(obj.tags);

  const imageAlt = cleanSingleLine(obj.imageAlt, 180) || `${title} artwork`;
  const body = String(obj.body || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, 1200) || imageAlt;

  let seoTitle = cleanSingleLine(obj.seoTitle, 70) || title;
  if (GENERIC_TITLE_PATTERNS.some((re) => re.test(seoTitle))) {
    seoTitle = title;
  }

  let seoDescription = cleanSingleLine(obj.seoDescription, 165);
  if (!seoDescription) {
    seoDescription = cleanSingleLine(body, 155) || imageAlt;
  }

  return {
    title,
    slug,
    format: imageInfo.orientation,
    category: taxonomyMatch.category,
    subcategory: taxonomyMatch.subcategory,
    subcategoryName: taxonomyMatch.subcategoryName,
    categoryConfidence: taxonomyMatch.categoryConfidence,
    suggestedCategory: taxonomyMatch.suggestedCategory,
    confidenceReason: taxonomyMatch.confidenceReason,
    tags,
    imageAlt,
    body,
    seoTitle,
    seoDescription,
    featuredRecommended: Boolean(obj.featuredRecommended),
    trendingRecommended: Boolean(obj.trendingRecommended),
    recommendationReason: cleanSingleLine(obj.recommendationReason, 220),
    imageMeta: {
      width: imageInfo.width,
      height: imageInfo.height,
      orientation: imageInfo.orientation,
      sourceFormat: imageInfo.sourceFormat,
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyGeminiError(err) {
  const status = Number(err && (err.status || err.code || (err.response && err.response.status))) || 500;
  const rawMsg = String((err && err.message) || "");

  if (/API_KEY_INVALID|PERMISSION_DENIED|API key not valid/i.test(rawMsg) || status === 401 || status === 403) {
    return new MetadataAiError(
      "Gemini API authentication failed. Verify GEMINI_API_KEY in server environment variables.",
      502,
      "GEMINI_AUTH_ERROR"
    );
  }
  if (/RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawMsg) || status === 429) {
    return new MetadataAiError(
      "Gemini API rate limit reached. Please wait a moment and try again.",
      429,
      "GEMINI_RATE_LIMIT"
    );
  }
  if (/NOT_FOUND/i.test(rawMsg) || status === 404) {
    return new MetadataAiError(
      `Configured Gemini model (${getConfiguredModel()}) was not found. Check GEMINI_METADATA_MODEL.`,
      502,
      "GEMINI_MODEL_NOT_FOUND"
    );
  }
  return new MetadataAiError(
    "AI metadata generation failed upstream. Please try again.",
    status >= 400 && status < 600 ? status : 502,
    "GEMINI_UPSTREAM_ERROR"
  );
}

async function analyzeWallpaperMetadata({ imageBuffer, clientOverride = null } = {}) {
  const apiKey = getConfiguredApiKey();
  if (!apiKey && !clientOverride) {
    throw new MetadataAiError(
      "GEMINI_API_KEY is not configured on the backend server. Add it in Railway environment variables to enable AI metadata generation.",
      503,
      "AI_NOT_CONFIGURED"
    );
  }

  const taxonomy = loadTaxonomy();
  const imageInfo = await prepareInspectionImage(imageBuffer);
  const model = getConfiguredModel();
  const ai = clientOverride || createGeminiClient(apiKey);

  const userPrompt = [
    `Inspect this wallpaper image (${imageInfo.width}x${imageInfo.height}, ${imageInfo.orientation}, source format ${imageInfo.sourceFormat}).`,
    `Because ${imageInfo.orientation === "portrait" ? "height > width" : "width >= height"}, primary format category is typically "${imageInfo.detectedCategory}".`,
    "Generate all required metadata fields strictly matching the JSON schema based ONLY on what you observe visually.",
  ].join(" ");

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const interactionPayload = {
        model,
        system_instruction: buildSystemInstruction(taxonomy),
        input: [
          {
            type: "image",
            mime_type: imageInfo.inspectionMimeType,
            data: imageInfo.inspectionBase64,
          },
          {
            type: "text",
            text: userPrompt,
          },
        ],
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: buildResponseSchema(taxonomy),
        },
        store: false,
      };
      if (/^gemini-4-(hydrogen|neon|argon|carbon)/.test(model)) {
        interactionPayload.generation_config = { thinking_level: "low" };
      }

      const interaction = await ai.interactions.create(interactionPayload);

      const rawText = String((interaction && interaction.output_text) || "").trim();
      if (!rawText) {
        throw new MetadataAiError("Gemini returned an empty metadata response.", 502, "EMPTY_AI_RESPONSE");
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new MetadataAiError("Gemini returned malformed JSON metadata.", 502, "INVALID_AI_JSON");
      }

      return {
        model,
        metadata: sanitizeAiOutput(parsed, imageInfo, taxonomy),
      };
    } catch (err) {
      if (err instanceof MetadataAiError) {
        lastErr = err;
        break;
      }
      const mapped = classifyGeminiError(err);
      lastErr = mapped;
      const retryable = mapped.status === 429 || mapped.status >= 500;
      if (retryable && attempt < 2) {
        await sleep(900);
        continue;
      }
      break;
    }
  }

  throw lastErr || new MetadataAiError("AI metadata generation failed.", 502);
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  GITHUB_MAX_FILE_BYTES,
  MetadataAiError,
  getConfiguredModel,
  getAiMetadataCapabilities,
  loadTaxonomy,
  prepareInspectionImage,
  sanitizeAiOutput,
  analyzeWallpaperMetadata,
};
