// Unified Admin Studio controller (/manage/)
(function initAdminStudio() {
  const workspaceEl = document.getElementById("admin-workspace");
  const listEl = document.getElementById("admin-list");
  if (!workspaceEl || !listEl) return;

  let categoriesData = window.__WALLDROP_CATEGORIES__ || { desktop: [], mobile: [] };

  // Credentials live strictly in memory (never written to localStorage/sessionStorage).
  let adminSessionToken = "";
  let githubSessionToken = "";
  let capabilities = { upscaleAvailable: false, adminAuthRequired: false };

  // Global status & auth controls
  const aiBadge = document.getElementById("ai-status-badge");
  const aiDesc = document.getElementById("ai-status-desc");
  const storageDesc = document.getElementById("storage-status-desc");
  const aiModelSelect = document.getElementById("ai-model-select");
  const aiBackendSelect = document.getElementById("ai-backend-select");
  const aiJobPanel = document.getElementById("ai-job-panel");
  const aiJobTitle = document.getElementById("ai-job-title");
  const aiJobStatus = document.getElementById("ai-job-status");
  const aiJobFill = document.getElementById("ai-job-fill");
  const aiCancelBtn = document.getElementById("ai-cancel-btn");
  const aiRetryBtn = document.getElementById("ai-retry-btn");
  const aiRetryWasmBtn = document.getElementById("ai-retry-wasm-btn");
  const aiDismissBtn = document.getElementById("ai-dismiss-btn");
  const ghBadge = document.getElementById("gh-status-badge");
  const ghDesc = document.getElementById("gh-status-desc");
  const ghRepoInput = document.getElementById("gh-repo-input");
  const ghTokenInput = document.getElementById("gh-token-input");
  const ghConnectBtn = document.getElementById("gh-connect-btn");
  const adminSecretCard = document.getElementById("admin-secret-card");
  const adminAuthTitle = document.getElementById("admin-auth-title");
  const adminAuthDesc = document.getElementById("admin-auth-desc");
  const adminLoginForm = document.getElementById("admin-login-form");
  const adminSecretInput = document.getElementById("admin-secret-input");
  const adminSecretBtn = document.getElementById("admin-secret-btn");
  const adminAuthBadge = document.getElementById("admin-auth-badge");
  const adminNewBtn = document.getElementById("admin-new-btn");
  const adminBulkBtn = document.getElementById("admin-bulk-btn");
  const toastEl = document.getElementById("admin-toast");

  const GITHUB_WARN_BYTES = 25 * 1024 * 1024;
  const GITHUB_MAX_BYTES = 50 * 1024 * 1024;

  let browserGpuReady = false;
  let realesrganWorker = null;
  let activeAiJob = null;
  let lastFailedJob = null;
  let batchCancelled = false;

  // Tabs
  const tabButtons = Array.from(document.querySelectorAll("[data-admin-tab]"));
  const tabPanels = Array.from(document.querySelectorAll("[data-tab-panel]"));

  // Wallpaper editor controls
  const editorPanel = document.getElementById("admin-editor-panel");
  const editorHeading = document.getElementById("editor-heading");
  const form = document.getElementById("admin-wallpaper-form");
  const modeInput = document.getElementById("edit-mode");
  const origSlugInput = document.getElementById("edit-slug-orig");
  const wpDropzone = document.getElementById("wp-dropzone");
  const wpPreviewWrap = document.getElementById("wp-dropzone-preview");
  const wpPreviewImg = document.getElementById("wp-preview-img");
  const wpDropTitle = document.getElementById("wp-drop-title");
  const wpDropMeta = document.getElementById("wp-drop-meta");
  const fFile = document.getElementById("f-image-file");
  const fCurrentImage = document.getElementById("f-current-image");
  const fTitle = document.getElementById("f-title");
  const fSlug = document.getElementById("f-slug");
  const fCategory = document.getElementById("f-category");
  const fSubcategory = document.getElementById("f-subcategory");
  const fStatus = document.getElementById("f-status");
  const fTags = document.getElementById("f-tags");
  const fAlt = document.getElementById("f-alt");
  const fBody = document.getElementById("f-body");
  const fSeoTitle = document.getElementById("f-seo-title");
  const fSeoDesc = document.getElementById("f-seo-desc");
  const fSeoOgFile = document.getElementById("f-seo-og-file");
  const fSeoOgPath = document.getElementById("f-seo-og-path");
  const fFeatured = document.getElementById("f-featured");
  const fTrending = document.getElementById("f-trending");
  const fAutoUpscale = document.getElementById("f-auto-upscale");
  const fSyncGithub = document.getElementById("f-sync-github");
  const variantsBox = document.getElementById("editor-variants-box");
  const variantsGrid = document.getElementById("editor-variants-grid");
  const editorUpscaleBtn = document.getElementById("editor-upscale-btn");
  const editorRefreshBtn = document.getElementById("editor-refresh-variants-btn");
  const editorSaveBtn = document.getElementById("editor-save-btn");
  const aiMetaBox = document.getElementById("ai-meta-box");
  const aiMetaBadge = document.getElementById("ai-meta-badge");
  const aiMetaSubtitle = document.getElementById("ai-meta-subtitle");
  const aiGenerateMetaBtn = document.getElementById("ai-generate-meta-btn");
  const aiMetaStatus = document.getElementById("ai-meta-status");
  const aiMetaConfidence = document.getElementById("ai-meta-confidence");
  const aiMetaFlags = document.getElementById("ai-meta-flags");
  const aiMetaFlagsText = document.getElementById("ai-meta-flags-text");
  const aiApplyFlagsBtn = document.getElementById("ai-apply-flags-btn");
  let lastAiFlagSuggestion = null;

  // Bulk upload controls
  const bulkPanel = document.getElementById("admin-bulk-panel");
  const bulkCloseBtn = document.getElementById("bulk-close-btn");
  const bulkForm = document.getElementById("admin-bulk-form");
  const bulkDropzone = document.getElementById("bulk-dropzone");
  const bulkFilesInput = document.getElementById("bulk-files-input");
  const bulkQueueList = document.getElementById("bulk-queue-list");
  const bulkCategory = document.getElementById("bulk-category");
  const bulkSubcategory = document.getElementById("bulk-subcategory");
  const bulkStatus = document.getElementById("bulk-status");
  const bulkTags = document.getElementById("bulk-tags");
  const bulkFeatured = document.getElementById("bulk-featured");
  const bulkTrending = document.getElementById("bulk-trending");
  const bulkSyncGithub = document.getElementById("bulk-sync-github");
  const bulkSubmitBtn = document.getElementById("bulk-submit-btn");
  const bulkProgress = document.getElementById("bulk-upload-progress");
  const bulkProgressText = document.getElementById("bulk-progress-text");
  const bulkProgressFill = document.getElementById("bulk-progress-fill");
  let bulkQueue = [];

  // Wallpaper filter & batch controls
  const searchInput = document.getElementById("admin-search");
  const filterChips = Array.from(document.querySelectorAll("[data-admin-filter]"));
  const batchBar = document.getElementById("admin-batch-bar");
  const batchSelectAll = document.getElementById("batch-select-all");
  const batchCountLabel = document.getElementById("batch-count-label");
  const batchSelectSub4kBtn = document.getElementById("batch-select-sub4k-btn");
  const batchUpscaleBtn = document.getElementById("batch-upscale-btn");
  const batchRefreshBtn = document.getElementById("batch-refresh-btn");
  const batchFeaturedBtn = document.getElementById("batch-featured-btn");
  const batchTrendingBtn = document.getElementById("batch-trending-btn");
  const batchPublishBtn = document.getElementById("batch-publish-btn");
  const batchDraftBtn = document.getElementById("batch-draft-btn");
  const batchSyncBtn = document.getElementById("batch-sync-btn");
  const batchClearBtn = document.getElementById("batch-clear-btn");
  const batchProgress = document.getElementById("batch-progress");
  const batchProgressText = document.getElementById("batch-progress-text");
  const batchProgressFill = document.getElementById("batch-progress-fill");

  // Articles controls
  const articlesListEl = document.getElementById("articles-list");
  const articleNewBtn = document.getElementById("article-new-btn");
  const articleEditorPanel = document.getElementById("article-editor-panel");
  const articleEditorHeading = document.getElementById("article-editor-heading");
  const articleCloseBtn = document.getElementById("article-close-btn");
  const articleForm = document.getElementById("admin-article-form");
  const artMode = document.getElementById("art-mode");
  const artOrigFileSlug = document.getElementById("art-orig-fileslug");
  const artDropzone = document.getElementById("art-dropzone");
  const artPreviewWrap = document.getElementById("art-dropzone-preview");
  const artPreviewImg = document.getElementById("art-preview-img");
  const artDropTitle = document.getElementById("art-drop-title");
  const artDropMeta = document.getElementById("art-drop-meta");
  const artFile = document.getElementById("art-image-file");
  const artCurrentImage = document.getElementById("art-current-image");
  const artTitle = document.getElementById("art-title");
  const artSlug = document.getElementById("art-slug");
  const artCategory = document.getElementById("art-category");
  const artFormat = document.getElementById("art-format");
  const artAuthor = document.getElementById("art-author");
  const artReadtime = document.getElementById("art-readtime");
  const artAlt = document.getElementById("art-alt");
  const artExcerpt = document.getElementById("art-excerpt");
  const artBody = document.getElementById("art-body");
  const artSeoTitle = document.getElementById("art-seo-title");
  const artSeoDesc = document.getElementById("art-seo-desc");
  const artSeoOgFile = document.getElementById("art-seo-og-file");
  const artSeoOgPath = document.getElementById("art-seo-og-path");
  const artSyncGithub = document.getElementById("art-sync-github");
  const artSaveBtn = document.getElementById("art-save-btn");

  // Settings & Categories controls
  const settingsForm = document.getElementById("admin-settings-form");
  const setSaveBtn = document.getElementById("set-save-btn");
  const setTitle = document.getElementById("set-title");
  const setTagline = document.getElementById("set-tagline");
  const setDesc = document.getElementById("set-desc");
  const setEmail = document.getElementById("set-email");
  const setOperator = document.getElementById("set-operator");
  const setJurisdiction = document.getElementById("set-jurisdiction");
  const setTwitter = document.getElementById("set-twitter");
  const setInstagram = document.getElementById("set-instagram");
  const setPinterest = document.getElementById("set-pinterest");
  const setNewsletter = document.getElementById("set-newsletter");
  const setSyncGithub = document.getElementById("set-sync-github");
  const catListDesktop = document.getElementById("cat-list-desktop");
  const catListMobile = document.getElementById("cat-list-mobile");

  // Assets & Health controls
  const assetsRefreshBtn = document.getElementById("assets-refresh-btn");
  const assetsRebuildCacheBtn = document.getElementById("assets-rebuild-cache-btn");
  const missingAssetsList = document.getElementById("missing-assets-list");
  const orphanAssetsList = document.getElementById("orphan-assets-list");
  const orphanSyncGithub = document.getElementById("orphan-sync-github");
  const missingBadge = document.getElementById("missing-badge");

  // Pinterest Import controls (Stage 1)
  const pinConnectBtn = document.getElementById("pin-connect-btn");
  const pinDisconnectBtn = document.getElementById("pin-disconnect-btn");
  const pinSyncBtn = document.getElementById("pin-sync-btn");
  const pinStatusBadge = document.getElementById("pin-status-badge");
  const pinAccountDesc = document.getElementById("pin-account-desc");
  const pinTokenMeta = document.getElementById("pin-token-meta");
  const pinCallbackUriEl = document.getElementById("pin-callback-uri");
  const pinBoardBadge = document.getElementById("pin-board-badge");
  const pinBoardSelect = document.getElementById("pin-board-select");
  const pinRefreshBoardsBtn = document.getElementById("pin-refresh-boards-btn");
  const pinLoadMoreBoardsBtn = document.getElementById("pin-load-more-boards-btn");
  const pinScheduleEnabled = document.getElementById("pin-schedule-enabled");
  const pinScheduleInterval = document.getElementById("pin-schedule-interval");
  const pinSaveConfigBtn = document.getElementById("pin-save-config-btn");
  const pinScheduleNote = document.getElementById("pin-schedule-note");
  let pinterestBoardsCache = [];
  let pinterestBoardsBookmark = null;
  let pinterestPopupRef = null;
  let pinterestPopupPoll = null;

  // App state
  let allItems = [];
  let allArticles = [];
  let activeTab = "wallpapers";
  let activeFilter = "all";
  let pendingDeleteSlug = null;
  let pendingDeleteArticle = null;
  let pendingDeleteOrphan = null;
  const selectedSlugs = new Set();
  let isBatchRunning = false;

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function showToast(msg, isError = false) {
    toastEl.textContent = msg;
    toastEl.className = "admin-toast" + (isError ? " is-error" : " is-success");
    toastEl.hidden = false;
    clearTimeout(toastEl._timer);
    toastEl._timer = setTimeout(() => {
      toastEl.hidden = true;
    }, 6000);
  }

  function formatBytes(bytes) {
    const mb = 1024 * 1024;
    if (bytes >= mb) return (bytes / mb).toFixed(1) + " MB";
    return Math.round(bytes / 1024) + " KB";
  }

  function authHeaders() {
    const h = {};
    if (adminSessionToken) h["Authorization"] = "Bearer " + adminSessionToken;
    if (githubSessionToken) h["X-GitHub-Token"] = githubSessionToken;
    if (ghRepoInput.value.trim()) h["X-GitHub-Repo"] = ghRepoInput.value.trim();
    return h;
  }

  function unlockWorkspaceUI() {
    workspaceEl.hidden = false;
    adminNewBtn.hidden = false;
    if (adminBulkBtn) adminBulkBtn.hidden = false;
    if (adminSecretCard) adminSecretCard.hidden = true;
    if (adminAuthBadge) {
      adminAuthBadge.textContent = "Unlocked";
      adminAuthBadge.className = "admin-badge is-ok";
    }
  }

  function lockWorkspaceUI() {
    workspaceEl.hidden = true;
    adminNewBtn.hidden = true;
    if (adminBulkBtn) adminBulkBtn.hidden = true;
    if (adminSecretCard) adminSecretCard.hidden = false;
    if (adminAuthBadge) {
      adminAuthBadge.textContent = capabilities.adminNeedsSetup ? "Setup Required" : "Locked";
      adminAuthBadge.className = "admin-badge is-warn";
    }
  }

  function switchTab(tab) {
    activeTab = tab;
    tabButtons.forEach((btn) => {
      const active = btn.dataset.adminTab === tab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    tabPanels.forEach((panel) => {
      panel.hidden = panel.dataset.tabPanel !== tab;
    });
    if (tab === "pinterest") loadPinterestStatus();
    if (tab === "articles" && !allArticles.length) loadArticles();
    if (tab === "settings") loadSettings();
    if (tab === "assets") loadAssetHealth();
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.adminTab));
  });

  // ==========================================================
  // Drag-and-Drop Image Inspector (Wallpapers & Articles)
  // ==========================================================
  function bindDropzone({ dropzoneEl, inputEl, previewWrap, previewImg, titleEl, metaEl, onInspected }) {
    function inspectFile(file) {
      if (!file || !/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.type)) {
        showToast("Please select a PNG, JPG, WebP, or AVIF image.", true);
        return;
      }
      if (file.size > GITHUB_MAX_BYTES) {
        showToast(`${file.name} (${formatBytes(file.size)}) exceeds the 50 MB GitHub file limit.`, true);
      }
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        const longSide = Math.max(w, h);
        const ratio = w >= h ? "Landscape" : "Portrait";
        const tierNote = longSide >= 3840 ? "Native 4K+ Ready" : longSide >= 2560 ? "QHD 2K Ready (AI Upscalable)" : "Sub-2K (AI Upscale Recommended)";
        const sizeNote =
          file.size > GITHUB_MAX_BYTES
            ? " · EXCEEDS 50 MB GITHUB LIMIT"
            : file.size > GITHUB_WARN_BYTES
            ? " · Large file (>25 MB)"
            : "";
        previewImg.src = objectUrl;
        previewWrap.hidden = false;
        titleEl.textContent = file.name;
        metaEl.textContent = `${w} × ${h} · ${ratio} · ${formatBytes(file.size)} · ${tierNote}${sizeNote}`;
        if (onInspected) onInspected({ file, width: w, height: h, ratio });
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        showToast("Could not decode the selected image.", true);
      };
      img.src = objectUrl;
    }

    dropzoneEl.addEventListener("click", (e) => {
      if (e.target !== inputEl) inputEl.click();
    });
    dropzoneEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        inputEl.click();
      }
    });
    inputEl.addEventListener("change", () => {
      if (inputEl.files && inputEl.files[0]) inspectFile(inputEl.files[0]);
    });
    dropzoneEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzoneEl.classList.add("is-dragover");
    });
    dropzoneEl.addEventListener("dragleave", () => {
      dropzoneEl.classList.remove("is-dragover");
    });
    dropzoneEl.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzoneEl.classList.remove("is-dragover");
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      const dt = new DataTransfer();
      dt.items.add(file);
      inputEl.files = dt.files;
      inspectFile(file);
    });
  }

  bindDropzone({
    dropzoneEl: wpDropzone,
    inputEl: fFile,
    previewWrap: wpPreviewWrap,
    previewImg: wpPreviewImg,
    titleEl: wpDropTitle,
    metaEl: wpDropMeta,
    onInspected: ({ file, width, height }) => {
      resetAiMetaFeedback();
      if (modeInput.value === "create") {
        const nextCat = height > width ? "mobile" : "desktop";
        fCategory.value = nextCat;
        populateSubcategories(nextCat, nextCat === "mobile" ? "iphone" : Math.max(width, height) >= 3840 ? "4k" : "ultra-hd");
        if (!fTitle.value.trim()) {
          const clean = file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
          fTitle.value = clean;
          fSlug.value = clean.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
          if (!fAlt.value.trim()) fAlt.value = clean + " wallpaper";
        }
      }
    },
  });

  bindDropzone({
    dropzoneEl: artDropzone,
    inputEl: artFile,
    previewWrap: artPreviewWrap,
    previewImg: artPreviewImg,
    titleEl: artDropTitle,
    metaEl: artDropMeta,
  });

  // ==========================================================
  // Subcategories & Capabilities & Auth
  // ==========================================================
  function populateSubcategories(cat, selected) {
    const list = categoriesData[cat] || [];
    fSubcategory.innerHTML = list.map((c) => `<option value="${escapeHtml(c.slug)}">${escapeHtml(c.name)}</option>`).join("");
    if (selected && list.some((c) => c.slug === selected)) {
      fSubcategory.value = selected;
    }
  }

  function populateBulkSubcategories() {
    if (!bulkSubcategory) return;
    const mode = bulkCategory ? bulkCategory.value : "auto";
    const list =
      mode === "desktop"
        ? categoriesData.desktop || []
        : mode === "mobile"
        ? categoriesData.mobile || []
        : [...(categoriesData.desktop || []), ...(categoriesData.mobile || [])];
    const seen = new Set();
    const opts = ['<option value="">Auto by resolution / format</option>'];
    for (const c of list) {
      if (seen.has(c.slug)) continue;
      seen.add(c.slug);
      opts.push(`<option value="${escapeHtml(c.slug)}">${escapeHtml(c.name)}</option>`);
    }
    bulkSubcategory.innerHTML = opts.join("");
  }

  if (bulkCategory) bulkCategory.addEventListener("change", populateBulkSubcategories);

  fCategory.addEventListener("change", () => populateSubcategories(fCategory.value));
  fTitle.addEventListener("input", () => {
    if (modeInput.value === "create") {
      fSlug.value = fTitle.value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    }
  });
  artTitle.addEventListener("input", () => {
    if (artMode.value === "create") {
      artSlug.value = artTitle.value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    }
  });

  function getEsrganWorker() {
    if (!realesrganWorker) {
      realesrganWorker = new Worker("/realesrgan-worker.js");
    }
    return realesrganWorker;
  }

  function detectBrowserHardware() {
    return new Promise((resolve) => {
      try {
        const w = getEsrganWorker();
        const timer = setTimeout(() => resolve({ webgpu: false, wasm: typeof WebAssembly === "object" }), 2500);
        const onMsg = (e) => {
          if (e.data && e.data.type === "capabilities") {
            clearTimeout(timer);
            w.removeEventListener("message", onMsg);
            resolve(e.data);
          }
        };
        w.addEventListener("message", onMsg);
        w.postMessage({ type: "detect" });
      } catch {
        resolve({ webgpu: false, wasm: typeof WebAssembly === "object" });
      }
    });
  }

  function syncAuthGateCopy() {
    if (!adminAuthTitle || !adminAuthDesc || !adminSecretInput || !adminSecretBtn) return;
    if (capabilities.adminNeedsSetup) {
      adminAuthTitle.textContent = "Set Up Admin Passcode";
      adminAuthDesc.textContent =
        "Choose a passcode (4+ characters) to secure Admin Studio for this workspace, or sign in with your GitHub PAT above. Set ADMIN_SECRET in production to override.";
      adminSecretInput.placeholder = "Create admin passcode (min 4 chars)";
      adminSecretInput.autocomplete = "new-password";
      adminSecretBtn.textContent = "Set Passcode & Unlock";
      if (adminAuthBadge) adminAuthBadge.textContent = "Setup Required";
    } else {
      adminAuthTitle.textContent = "Admin Authentication Required";
      adminAuthDesc.textContent =
        "Enter your server admin secret to unlock content management, bulk uploads, and GitHub sync. Session credentials stay in memory only.";
      adminSecretInput.placeholder = "Enter ADMIN_SECRET or passcode";
      adminSecretInput.autocomplete = "current-password";
      adminSecretBtn.textContent = "Unlock Admin Studio";
      if (adminAuthBadge && workspaceEl.hidden) adminAuthBadge.textContent = "Locked";
    }
  }

  async function loadCapabilities() {
    try {
      const [res, hw] = await Promise.all([fetch("/api/capabilities"), detectBrowserHardware()]);
      if (!res.ok) throw new Error("Backend API unavailable");
      capabilities = await res.json();
      if (capabilities.githubRepo) ghRepoInput.value = capabilities.githubRepo;
      browserGpuReady = Boolean(hw && hw.webgpu);

      if (browserGpuReady) {
        aiBadge.textContent = "WebGPU Ready · Real-ESRGAN";
        aiBadge.className = "admin-badge is-ok";
        aiDesc.textContent = `Running free locally in your browser (${hw.adapterInfo || "WebGPU"}) with ONNX Runtime Web.`;
      } else if (hw && hw.wasm) {
        aiBadge.textContent = "WASM Fallback · Real-ESRGAN";
        aiBadge.className = "admin-badge is-warn";
        aiDesc.textContent = "WebGPU is unavailable in this browser. Real-ESRGAN runs locally on CPU via WebAssembly fallback.";
      } else {
        aiBadge.textContent = "Browser Unsupported";
        aiBadge.className = "admin-badge is-error";
        aiDesc.textContent = "This browser lacks WebGPU and WebAssembly support required for Real-ESRGAN.";
      }

      if (storageDesc && capabilities.storage) {
        storageDesc.textContent = capabilities.storage.recommendation;
      }

      if (capabilities.githubServerTokenConfigured) {
        ghBadge.textContent = "Server token active";
        ghBadge.className = "admin-badge is-ok";
        ghDesc.textContent = `Connected via server secret to ${capabilities.githubRepo} (${capabilities.githubBranch}).`;
      }
      if (aiMetaBadge && aiMetaSubtitle) {
        if (capabilities.aiMetadataAvailable) {
          aiMetaBadge.textContent = "Gemini Ready";
          aiMetaBadge.className = "admin-badge is-ok";
          aiMetaSubtitle.textContent = `Visual analysis enabled (${capabilities.aiMetadataModel || "gemini-4-hydrogen"}). Populates fields for review without auto-saving.`;
        } else {
          aiMetaBadge.textContent = "API Key Needed";
          aiMetaBadge.className = "admin-badge is-warn";
          aiMetaSubtitle.textContent = "Set GEMINI_API_KEY in Railway backend environment variables to enable AI metadata generation.";
        }
      }
      syncAuthGateCopy();
    } catch {
      aiBadge.textContent = "Static Mode";
      aiBadge.className = "admin-badge is-warn";
      aiDesc.textContent = "Backend API not detected. Run with node server.js to manage content and AI upscaling.";
    }
  }

  if (adminLoginForm) {
    adminLoginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const secret = adminSecretInput ? adminSecretInput.value.trim() : "";
      if (!secret) return;
      const isSetup = Boolean(capabilities.adminNeedsSetup);
      adminSecretBtn.disabled = true;
      adminSecretBtn.textContent = isSetup ? "Setting Up..." : "Unlocking...";
      try {
        const res = await fetch(isSetup ? "/api/admin/claim" : "/api/admin/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok || !data.token) throw new Error(data.error || "Invalid admin secret.");
        capabilities.adminNeedsSetup = false;
        adminSessionToken = data.token;
        adminSecretInput.value = "";
        syncAuthGateCopy();
        unlockWorkspaceUI();
        showToast(isSetup ? "Admin passcode configured and unlocked." : "Admin Studio unlocked.");
        await loadAllInitialData();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        adminSecretBtn.disabled = false;
        syncAuthGateCopy();
      }
    });
  }

  ghConnectBtn.addEventListener("click", async () => {
    const token = ghTokenInput.value.trim();
    const repo = ghRepoInput.value.trim();
    if (!token && !adminSessionToken) {
      showToast("Enter a GitHub personal access token with repo push permission.", true);
      return;
    }
    ghConnectBtn.disabled = true;
    ghConnectBtn.textContent = "Verifying...";
    try {
      const res = await fetch("/api/admin/github/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ token, repo }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Verification failed");
      if (token) githubSessionToken = token;
      if (data.adminToken) adminSessionToken = data.adminToken;
      ghBadge.textContent = "Connected · " + data.repo;
      ghBadge.className = "admin-badge is-ok";
      ghDesc.textContent = `Verified push access to ${data.repo} (${data.branch}) · ${(Number(data.sizeKb || 0) / 1024).toFixed(1)} MB repo.`;
      if (fSyncGithub) fSyncGithub.checked = true;
      if (bulkSyncGithub) bulkSyncGithub.checked = true;
      unlockWorkspaceUI();
      showToast("Connected to GitHub repository " + data.repo);
      await loadAllInitialData();
    } catch (err) {
      ghBadge.textContent = "Auth Error";
      ghBadge.className = "admin-badge is-warn";
      showToast(err.message, true);
    } finally {
      ghConnectBtn.disabled = false;
      ghConnectBtn.textContent = "Connect";
    }
  });

  // ==========================================================
  // Wallpapers CRUD, SEO & Variants
  // ==========================================================
  function renderVariantsGrid(item) {
    if (!item || !item.variants) {
      variantsBox.hidden = true;
      return;
    }
    variantsBox.hidden = false;
    const v = item.variants;
    const rows = [
      { title: "Original Source", data: v.original, tier: "original" },
      { title: "Screen Optimised (Default)", data: v.screen, tier: "screen" },
      { title: "QHD / 2K", data: v.qhd, tier: "2k" },
      { title: "Ultra HD / 4K", data: v.uhd, tier: "4k" },
    ];
    variantsGrid.innerHTML = rows
      .map((r) => {
        const d = r.data;
        if (!d || !d.available) {
          return `<div class="admin-variant-tile is-missing">
            <strong>${escapeHtml(r.title)}</strong>
            <span>${escapeHtml((d && d.badge) || "Unavailable")}</span>
            <small class="admin-tabular">Target: ${escapeHtml((d && d.dimensions) || "—")}</small>
          </div>`;
        }
        return `<div class="admin-variant-tile">
          <strong>${escapeHtml(r.title)}</strong>
          <span class="admin-tabular">${escapeHtml(d.dimensions)} &middot; ${escapeHtml(d.format)} &middot; ${escapeHtml(d.fileSize)}</span>
          <a href="/download/${escapeHtml(item.slug)}/${r.tier}" class="admin-dl-test">Download file</a>
        </div>`;
      })
      .join("");

    editorUpscaleBtn.disabled = Boolean(v.uhd && v.uhd.source === "native");
    editorUpscaleBtn.textContent =
      v.uhd && v.uhd.source === "native"
        ? "Already Native 4K+"
        : v.uhd && v.uhd.source === "ai-upscaled"
        ? "Re-run Real-ESRGAN 4K"
        : "AI Upscale to 4K";
  }

  function resetDropzone(previewWrap, previewImg, titleEl, metaEl, defaultTitle, defaultMeta) {
    previewWrap.hidden = true;
    previewImg.src = "";
    titleEl.textContent = defaultTitle;
    metaEl.textContent = defaultMeta;
  }

  function resetAiMetaFeedback() {
    lastAiFlagSuggestion = null;
    if (aiMetaStatus) {
      aiMetaStatus.hidden = true;
      aiMetaStatus.textContent = "";
      aiMetaStatus.className = "admin-ai-meta-status";
    }
    if (aiMetaConfidence) {
      aiMetaConfidence.hidden = true;
      aiMetaConfidence.textContent = "";
    }
    if (aiMetaFlags) {
      aiMetaFlags.hidden = true;
    }
    if (aiMetaFlagsText) {
      aiMetaFlagsText.textContent = "";
    }
    if (aiGenerateMetaBtn) {
      aiGenerateMetaBtn.disabled = false;
      aiGenerateMetaBtn.textContent = "Generate All Details with AI";
    }
  }

  function showAiMetaStatus(message, tone = "info") {
    if (!aiMetaStatus) return;
    aiMetaStatus.hidden = false;
    aiMetaStatus.textContent = message;
    aiMetaStatus.className = `admin-ai-meta-status is-${tone}`;
  }

  function applyAiGeneratedMetadata(meta) {
    if (!meta || typeof meta !== "object") return;
    const isEdit = modeInput.value === "edit";

    if (meta.title) fTitle.value = meta.title;
    if (!isEdit && meta.slug) {
      fSlug.value = meta.slug;
    }

    const nextCategory = meta.category === "mobile" ? "mobile" : "desktop";
    fCategory.value = nextCategory;
    populateSubcategories(nextCategory, meta.subcategory);

    if (Array.isArray(meta.tags)) {
      fTags.value = meta.tags.join(", ");
    }
    if (meta.imageAlt) fAlt.value = meta.imageAlt;
    if (meta.body) fBody.value = meta.body;
    if (meta.seoTitle !== undefined) fSeoTitle.value = meta.seoTitle;
    if (meta.seoDescription !== undefined) fSeoDesc.value = meta.seoDescription;

    if (aiMetaConfidence) {
      if (meta.categoryConfidence === "low") {
        const parts = [
          `Low-confidence category fit: assigned closest existing "${meta.subcategory}" (${nextCategory}).`,
        ];
        if (meta.suggestedCategory) {
          parts.push(`Suggested future category: "${meta.suggestedCategory}" (not created automatically).`);
        }
        if (meta.confidenceReason) {
          parts.push(meta.confidenceReason);
        }
        aiMetaConfidence.textContent = parts.join(" ");
        aiMetaConfidence.hidden = false;
      } else {
        aiMetaConfidence.hidden = true;
        aiMetaConfidence.textContent = "";
      }
    }

    lastAiFlagSuggestion = {
      featured: Boolean(meta.featuredRecommended),
      trending: Boolean(meta.trendingRecommended),
    };

    if (aiMetaFlags && aiMetaFlagsText) {
      const recLabels = [];
      if (meta.featuredRecommended) recLabels.push("Featured in Hero");
      if (meta.trendingRecommended) recLabels.push("Trending Now");

      if (recLabels.length > 0) {
        const reason = meta.recommendationReason ? ` — ${meta.recommendationReason}` : "";
        aiMetaFlagsText.textContent = `AI editorial suggestion: consider enabling ${recLabels.join(" + ")}${reason}. Left unchecked until you confirm.`;
        aiMetaFlags.hidden = false;
      } else {
        aiMetaFlagsText.textContent = meta.recommendationReason
          ? `AI editorial suggestion: standard catalog entry (${meta.recommendationReason}).`
          : "AI editorial suggestion: standard catalog entry (Featured & Trending left unchecked).";
        aiMetaFlags.hidden = false;
      }
      if (aiApplyFlagsBtn) {
        aiApplyFlagsBtn.hidden = recLabels.length === 0;
      }
    }
  }

  if (aiApplyFlagsBtn) {
    aiApplyFlagsBtn.addEventListener("click", () => {
      if (!lastAiFlagSuggestion) return;
      if (lastAiFlagSuggestion.featured) fFeatured.checked = true;
      if (lastAiFlagSuggestion.trending) fTrending.checked = true;
      showToast("Applied AI Featured/Trending suggestions. Review and click Save when ready.");
    });
  }

  if (aiGenerateMetaBtn) {
    aiGenerateMetaBtn.addEventListener("click", async () => {
      const selectedFile = fFile.files && fFile.files[0];
      const existingSlug = modeInput.value === "edit" ? origSlugInput.value.trim() : "";

      if (!selectedFile && !existingSlug) {
        showAiMetaStatus("Select or drop a wallpaper image first before generating metadata.", "error");
        showToast("Select a wallpaper image first.", true);
        return;
      }
      if (selectedFile && selectedFile.size > GITHUB_MAX_BYTES) {
        showAiMetaStatus("Selected wallpaper exceeds the 50 MB upload limit.", "error");
        showToast("Selected wallpaper exceeds the 50 MB file limit.", true);
        return;
      }

      const fd = new FormData();
      if (selectedFile) {
        fd.append("imageFile", selectedFile);
      } else if (existingSlug) {
        fd.append("slug", existingSlug);
      }

      aiGenerateMetaBtn.disabled = true;
      aiGenerateMetaBtn.textContent = "Analyzing Image...";
      if (aiMetaBadge) {
        aiMetaBadge.textContent = "Analyzing...";
        aiMetaBadge.className = "admin-badge is-warn";
      }
      if (aiMetaConfidence) aiMetaConfidence.hidden = true;
      if (aiMetaFlags) aiMetaFlags.hidden = true;
      showAiMetaStatus("Inspecting visual composition, palette, subject, and WallDrop4K taxonomy with Gemini AI...", "loading");

      try {
        const res = await fetch("/api/admin/wallpapers/analyze-metadata", {
          method: "POST",
          headers: authHeaders(),
          body: fd,
        });
        const data = await res.json();
        if (!res.ok || !data.ok || !data.metadata) {
          throw new Error(data.error || "AI metadata generation failed.");
        }
        applyAiGeneratedMetadata(data.metadata);
        if (aiMetaBadge) {
          aiMetaBadge.textContent = data.metadata.categoryConfidence === "low" ? "Generated · Review Category" : "Generated";
          aiMetaBadge.className = data.metadata.categoryConfidence === "low" ? "admin-badge is-warn" : "admin-badge is-ok";
        }
        showAiMetaStatus(
          `Metadata generated using ${data.model || "Gemini"}. Review all fields carefully before clicking Save & Build Variants.`,
          "success"
        );
        showToast("AI metadata generated. Review fields and save when ready.");
      } catch (err) {
        if (aiMetaBadge) {
          aiMetaBadge.textContent = "Error";
          aiMetaBadge.className = "admin-badge is-error";
        }
        showAiMetaStatus(err.message || "AI metadata generation failed.", "error");
        showToast(err.message || "AI metadata generation failed.", true);
      } finally {
        aiGenerateMetaBtn.disabled = false;
        aiGenerateMetaBtn.textContent = "Generate All Details with AI";
      }
    });
  }

  function openCreateEditor() {
    if (bulkPanel) bulkPanel.hidden = true;
    modeInput.value = "create";
    origSlugInput.value = "";
    editorHeading.textContent = "Upload New Wallpaper";
    fTitle.value = "";
    fSlug.value = "";
    fSlug.disabled = false;
    fCategory.value = "desktop";
    populateSubcategories("desktop", "4k");
    if (fStatus) fStatus.value = "draft";
    fFile.value = "";
    fSeoOgFile.value = "";
    resetAiMetaFeedback();
    if (aiMetaBadge && capabilities) {
      aiMetaBadge.textContent = capabilities.aiMetadataAvailable ? "Gemini Ready" : "API Key Needed";
      aiMetaBadge.className = capabilities.aiMetadataAvailable ? "admin-badge is-ok" : "admin-badge is-warn";
    }
    resetDropzone(
      wpPreviewWrap,
      wpPreviewImg,
      wpDropTitle,
      wpDropMeta,
      "Drop full-resolution wallpaper here, or click to select",
      "Supports PNG, JPG, WebP, or AVIF up to 50 MB (warns >25 MB). Originals are preserved untouched."
    );
    fCurrentImage.textContent = "";
    fTags.value = "";
    fAlt.value = "";
    fBody.value = "";
    fSeoTitle.value = "";
    fSeoDesc.value = "";
    fSeoOgPath.value = "";
    fFeatured.checked = false;
    fTrending.checked = false;
    variantsBox.hidden = true;
    editorPanel.hidden = false;
    editorPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openEditEditor(item) {
    if (bulkPanel) bulkPanel.hidden = true;
    modeInput.value = "edit";
    origSlugInput.value = item.slug;
    editorHeading.textContent = "Edit: " + item.title;
    fTitle.value = item.title;
    fSlug.value = item.slug;
    fSlug.disabled = true;
    fCategory.value = item.category;
    populateSubcategories(item.category, item.subcategory);
    if (fStatus) fStatus.value = item.status || (item.draft ? "draft" : "published");
    fFile.value = "";
    fSeoOgFile.value = "";
    resetAiMetaFeedback();
    if (aiMetaBadge && capabilities) {
      aiMetaBadge.textContent = capabilities.aiMetadataAvailable ? "Gemini Ready" : "API Key Needed";
      aiMetaBadge.className = capabilities.aiMetadataAvailable ? "admin-badge is-ok" : "admin-badge is-warn";
    }
    if (item.imageExists && item.image) {
      wpPreviewImg.src = item.image;
      wpPreviewWrap.hidden = false;
      wpDropTitle.textContent = "Replace source image (drag & drop or click)";
      wpDropMeta.textContent = item.meta
        ? `${item.meta.dimensions} · ${item.meta.format} · ${item.meta.fileSize}`
        : item.image;
    } else {
      resetDropzone(
        wpPreviewWrap,
        wpPreviewImg,
        wpDropTitle,
        wpDropMeta,
        "Missing source file — drop a replacement image here",
        item.image ? `Expected: ${item.image}` : "No image uploaded yet."
      );
    }
    fCurrentImage.textContent = item.image ? `Current path: ${item.image}` : "No image path set.";
    fTags.value = (item.tags || []).join(", ");
    fAlt.value = item.imageAlt || "";
    fBody.value = item.body || "";
    fSeoTitle.value = (item.seo && item.seo.title) || "";
    fSeoDesc.value = (item.seo && item.seo.description) || "";
    fSeoOgPath.value = (item.seo && item.seo.ogImage) || "";
    fFeatured.checked = Boolean(item.featured);
    fTrending.checked = Boolean(item.trending);
    renderVariantsGrid(item);
    editorPanel.hidden = false;
    editorPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  adminNewBtn.addEventListener("click", () => {
    switchTab("wallpapers");
    openCreateEditor();
  });
  if (adminBulkBtn) {
    adminBulkBtn.addEventListener("click", () => {
      switchTab("wallpapers");
      editorPanel.hidden = true;
      populateBulkSubcategories();
      bulkPanel.hidden = false;
      bulkPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
  if (bulkCloseBtn) {
    bulkCloseBtn.addEventListener("click", () => {
      bulkPanel.hidden = true;
    });
  }
  document.getElementById("editor-close-btn").addEventListener("click", () => {
    editorPanel.hidden = true;
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (fFile.files[0] && fFile.files[0].size > GITHUB_MAX_BYTES) {
      showToast("Selected wallpaper exceeds the 50 MB GitHub file limit.", true);
      return;
    }
    const isEdit = modeInput.value === "edit";
    const slug = isEdit ? origSlugInput.value : fSlug.value.trim();

    const fd = new FormData();
    fd.append("title", fTitle.value.trim());
    fd.append("slug", slug);
    fd.append("category", fCategory.value);
    fd.append("subcategory", fSubcategory.value);
    fd.append("status", fStatus ? fStatus.value : "published");
    fd.append("tags", fTags.value);
    fd.append("imageAlt", fAlt.value.trim());
    fd.append("body", fBody.value);
    fd.append("seoTitle", fSeoTitle.value.trim());
    fd.append("seoDescription", fSeoDesc.value.trim());
    fd.append("seoOgImage", fSeoOgPath.value.trim());
    fd.append("featured", String(fFeatured.checked));
    fd.append("trending", String(fTrending.checked));
    fd.append("syncGithub", String(fSyncGithub.checked));
    fd.append("githubRepo", ghRepoInput.value.trim());
    if (fFile.files[0]) fd.append("imageFile", fFile.files[0]);
    if (fSeoOgFile.files[0]) fd.append("ogImageFile", fSeoOgFile.files[0]);

    editorSaveBtn.disabled = true;
    editorSaveBtn.textContent = "Saving & Building...";
    try {
      const url = isEdit ? `/api/admin/wallpapers/${encodeURIComponent(slug)}` : "/api/admin/wallpapers";
      const res = await fetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: authHeaders(),
        body: fd,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Save failed");
      const shouldAutoUpscale =
        fAutoUpscale &&
        fAutoUpscale.checked &&
        data.item &&
        data.item.imageExists &&
        data.item.variants &&
        data.item.variants.uhd &&
        data.item.variants.uhd.needsUpscale;

      const dedupNote = data.deduplicatedFrom ? ` (reused identical image ${data.deduplicatedFrom})` : "";
      const ghNote =
        data.githubSynced && data.githubSynced.committed
          ? ` · GitHub commit ${String(data.githubSynced.commitSha || "").slice(0, 7)}`
          : data.githubSynced && data.githubSynced.skippedReason
          ? " · GitHub up to date"
          : "";

      showToast(
        shouldAutoUpscale
          ? `Saved "${data.item.title}"${dedupNote}${ghNote}. Starting browser Real-ESRGAN 4K upscaling...`
          : isEdit
          ? `Updated "${data.item.title}"${dedupNote}${ghNote}.`
          : `${data.item.draft ? "Saved draft" : "Published"} "${data.item.title}"${dedupNote}${ghNote}`
      );
      await loadWallpapers();
      openEditEditor(data.item);

      if (shouldAutoUpscale) {
        await runUpscale(data.item.slug, editorUpscaleBtn, { skipBuild: false });
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      editorSaveBtn.disabled = false;
      editorSaveBtn.textContent = "Save & Build Variants";
    }
  });

  function showAiJobState({ title, status, percent = 0, running = false, isError = false, canFallbackWasm = false, canRetry = false }) {
    aiJobPanel.hidden = false;
    aiJobPanel.classList.toggle("is-error", Boolean(isError));
    aiJobTitle.textContent = title || "Real-ESRGAN AI Upscaler";
    aiJobStatus.textContent = status || "";
    aiJobFill.style.width = Math.max(0, Math.min(100, percent)) + "%";
    aiCancelBtn.hidden = !running;
    aiRetryBtn.hidden = running || !canRetry;
    aiRetryWasmBtn.hidden = running || !canFallbackWasm;
    aiDismissBtn.hidden = running;
  }

  async function decodeImageToRgba(imageWebPath) {
    const res = await fetch(imageWebPath);
    if (!res.ok) throw new Error(`Could not load source image (${res.status}).`);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { width: canvas.width, height: canvas.height, rgbaBuffer: imgData.data.buffer };
  }

  async function encodeRgbaToWebpBlob(rgbaBuffer, width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const imgData = new ImageData(new Uint8ClampedArray(rgbaBuffer), width, height);
    ctx.putImageData(imgData, 0, 0);
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode upscaled image in browser."));
      }, "image/webp", 0.96);
    });
  }

  function runWorkerJob({ slug, modelId, preferredBackend, width, height, rgbaBuffer }) {
    return new Promise((resolve, reject) => {
      const worker = getEsrganWorker();
      const jobId = `${slug}-${Date.now()}`;
      activeAiJob = { jobId, slug, worker };

      const cleanup = () => {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        if (activeAiJob && activeAiJob.jobId === jobId) activeAiJob = null;
      };

      const onError = (err) => {
        cleanup();
        reject(Object.assign(new Error(err.message || "Real-ESRGAN worker crashed."), { code: "WORKER_CRASH" }));
      };

      const onMessage = async (event) => {
        const msg = event.data || {};
        if (msg.jobId !== jobId) return;
        if (msg.type === "progress") {
          showAiJobState({
            title: `AI Upscaling: ${slug}`,
            status: msg.message,
            percent: msg.percent,
            running: true,
          });
          return;
        }
        if (msg.type === "cancelled") {
          cleanup();
          reject(Object.assign(new Error("AI upscaling cancelled."), { code: "CANCELLED" }));
          return;
        }
        if (msg.type === "error") {
          cleanup();
          reject(Object.assign(new Error(msg.message), { code: msg.code, canFallbackWasm: Boolean(msg.canFallbackWasm) }));
          return;
        }
        if (msg.type === "complete") {
          cleanup();
          try {
            const blob = msg.blob || (await encodeRgbaToWebpBlob(msg.rgbaBuffer, msg.width, msg.height));
            resolve({ blob, width: msg.width, height: msg.height, backend: msg.backend });
          } catch (encErr) {
            reject(encErr);
          }
        }
      };

      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.postMessage(
        {
          type: "upscale",
          jobId,
          modelId,
          preferredBackend,
          authHeaders: authHeaders(),
          width,
          height,
          rgbaBuffer,
        },
        [rgbaBuffer]
      );
    });
  }

  if (aiCancelBtn) {
    aiCancelBtn.addEventListener("click", () => {
      batchCancelled = true;
      if (activeAiJob && activeAiJob.worker) {
        activeAiJob.worker.postMessage({ type: "cancel" });
        aiJobStatus.textContent = "Cancelling after current tile...";
      }
    });
  }

  if (aiDismissBtn) {
    aiDismissBtn.addEventListener("click", () => {
      aiJobPanel.hidden = true;
    });
  }

  if (aiRetryBtn) {
    aiRetryBtn.addEventListener("click", () => {
      if (lastFailedJob) {
        runUpscale(lastFailedJob.slug, null, { skipBuild: false, backendOverride: lastFailedJob.backendOverride });
      }
    });
  }

  if (aiRetryWasmBtn) {
    aiRetryWasmBtn.addEventListener("click", () => {
      if (lastFailedJob) {
        if (aiBackendSelect) aiBackendSelect.value = "wasm";
        runUpscale(lastFailedJob.slug, null, { skipBuild: false, backendOverride: "wasm" });
      }
    });
  }

  async function runUpscale(slug, triggerBtn, { skipBuild = false, backendOverride = null } = {}) {
    if (activeAiJob) {
      showToast("Another Real-ESRGAN upscaling job is already running.", true);
      return { ok: false, error: "Busy" };
    }

    const item = allItems.find((i) => i.slug === slug);
    if (!item || !item.imageExists || !item.image) {
      showToast(`Source image missing for ${slug}.`, true);
      return { ok: false, error: "Source image missing" };
    }

    const modelId = (aiModelSelect && aiModelSelect.value) || "realesr-general-x4v3";
    const preferredBackend = backendOverride || (aiBackendSelect && aiBackendSelect.value) || "auto";

    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "Upscaling...";
    }

    try {
      showAiJobState({
        title: `AI Upscaling: ${item.title || slug}`,
        status: "Reading original pixels in browser...",
        percent: 2,
        running: true,
      });

      const decoded = await decodeImageToRgba(item.image);
      const out = await runWorkerJob({
        slug,
        modelId,
        preferredBackend,
        width: decoded.width,
        height: decoded.height,
        rgbaBuffer: decoded.rgbaBuffer,
      });

      showAiJobState({
        title: `Uploading 4K Master: ${item.title || slug}`,
        status: `Uploading ${out.width} × ${out.height} WebP master & generating Screen / 2K / 4K tiers...`,
        percent: 98,
        running: false,
      });

      const fd = new FormData();
      fd.append("upscaledFile", out.blob, `${slug}-4k.webp`);
      fd.append("modelId", modelId);
      fd.append("backend", out.backend);
      fd.append("skipBuild", String(skipBuild));
      fd.append("syncGithub", String(Boolean(fSyncGithub && fSyncGithub.checked)));
      fd.append("githubRepo", ghRepoInput.value.trim());

      const res = await fetch(`/api/admin/wallpapers/${encodeURIComponent(slug)}/upscaled-master`, {
        method: "POST",
        headers: authHeaders(),
        body: fd,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to save upscaled master");

      lastFailedJob = null;
      showAiJobState({
        title: `Completed: ${item.title || slug}`,
        status: `Saved ${data.variants.uhd.dimensions} (${data.variants.uhd.fileSize} · ${out.backend.toUpperCase()}). All 3 tiers ready.`,
        percent: 100,
        running: false,
      });

      if (!skipBuild) {
        showToast(`Real-ESRGAN 4K master saved (${out.backend.toUpperCase()}) and all 3 variants rebuilt.`);
        await loadWallpapers();
        const updated = allItems.find((i) => i.slug === slug);
        if (updated && !editorPanel.hidden && origSlugInput.value === slug) {
          openEditEditor(updated);
        }
      }
      return { ok: true, data };
    } catch (err) {
      const isCancelled = err && err.code === "CANCELLED";
      lastFailedJob = { slug, backendOverride: preferredBackend };
      showAiJobState({
        title: isCancelled ? `Cancelled: ${item.title || slug}` : `Upscale Failed: ${item.title || slug}`,
        status: err.message,
        percent: 0,
        running: false,
        isError: !isCancelled,
        canFallbackWasm: Boolean(err && err.canFallbackWasm),
        canRetry: true,
      });
      if (!skipBuild) showToast(err.message, !isCancelled);
      return { ok: false, error: err.message, cancelled: isCancelled };
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = "AI Upscale 4K";
      }
    }
  }

  editorUpscaleBtn.addEventListener("click", () => {
    if (origSlugInput.value) runUpscale(origSlugInput.value, editorUpscaleBtn);
  });

  editorRefreshBtn.addEventListener("click", async () => {
    const slug = origSlugInput.value;
    if (!slug) return;
    editorRefreshBtn.disabled = true;
    try {
      const res = await fetch(`/api/admin/variants/${encodeURIComponent(slug)}`, {
        method: "POST",
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Refresh failed");
      showToast(`Refreshed 3-tier variants for ${slug}.`);
      await loadWallpapers();
      openEditEditor(data.item);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      editorRefreshBtn.disabled = false;
    }
  });

  // ==========================================================
  // Bulk Upload Queue & GitHub Atomic Batch
  // ==========================================================
  function renderBulkQueue() {
    if (!bulkQueueList) return;
    if (!bulkQueue.length) {
      bulkQueueList.hidden = true;
      bulkQueueList.innerHTML = "";
      return;
    }
    bulkQueueList.hidden = false;
    bulkQueueList.innerHTML = bulkQueue
      .map((entry, idx) => {
        const badge = entry.tooLarge
          ? '<span class="admin-badge is-error">Exceeds 50 MB limit</span>'
          : entry.warnLarge
          ? '<span class="admin-badge is-warn">Large (&gt;25 MB)</span>'
          : `<span class="admin-badge is-ok">${entry.height > entry.width ? "Mobile" : "Desktop"}</span>`;
        return `<div class="admin-bulk-item${entry.tooLarge ? " is-error" : ""}">
          <div class="admin-row-thumb"><img src="${escapeHtml(entry.previewUrl)}" alt=""></div>
          <div class="admin-bulk-meta">
            <strong>${escapeHtml(entry.file.name)}</strong>
            ${badge}
            <span class="admin-row-meta admin-tabular">${entry.width} × ${entry.height} · ${formatBytes(entry.file.size)}</span>
          </div>
          <button type="button" class="btn admin-btn-ghost" data-bulk-remove="${idx}">Remove</button>
        </div>`;
      })
      .join("");
  }

  function addFilesToBulkQueue(fileList) {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;
    for (const file of incoming) {
      if (!/^image\/(jpeg|jpg|png|webp|avif)$/i.test(file.type)) {
        showToast(`Skipped ${file.name}: unsupported image type.`, true);
        continue;
      }
      if (bulkQueue.length >= 30) {
        showToast("Bulk queue holds up to 30 images per batch.", true);
        break;
      }
      const previewUrl = URL.createObjectURL(file);
      const entry = {
        file,
        previewUrl,
        width: 0,
        height: 0,
        warnLarge: file.size > GITHUB_WARN_BYTES && file.size <= GITHUB_MAX_BYTES,
        tooLarge: file.size > GITHUB_MAX_BYTES,
      };
      const idx = bulkQueue.push(entry) - 1;
      const img = new Image();
      img.onload = () => {
        if (bulkQueue[idx]) {
          bulkQueue[idx].width = img.naturalWidth;
          bulkQueue[idx].height = img.naturalHeight;
          renderBulkQueue();
        }
      };
      img.src = previewUrl;
    }
    renderBulkQueue();
  }

  if (bulkDropzone && bulkFilesInput) {
    bulkDropzone.addEventListener("click", (e) => {
      if (e.target !== bulkFilesInput) bulkFilesInput.click();
    });
    bulkDropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        bulkFilesInput.click();
      }
    });
    bulkFilesInput.addEventListener("change", () => {
      addFilesToBulkQueue(bulkFilesInput.files);
      bulkFilesInput.value = "";
    });
    bulkDropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      bulkDropzone.classList.add("is-dragover");
    });
    bulkDropzone.addEventListener("dragleave", () => bulkDropzone.classList.remove("is-dragover"));
    bulkDropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      bulkDropzone.classList.remove("is-dragover");
      addFilesToBulkQueue(e.dataTransfer && e.dataTransfer.files);
    });
  }

  if (bulkQueueList) {
    bulkQueueList.addEventListener("click", (e) => {
      const rm = e.target.closest("[data-bulk-remove]");
      if (!rm) return;
      const idx = Number(rm.dataset.bulkRemove);
      const removed = bulkQueue.splice(idx, 1)[0];
      if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      renderBulkQueue();
    });
  }

  if (bulkForm) {
    bulkForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const valid = bulkQueue.filter((q) => !q.tooLarge);
      const blocked = bulkQueue.filter((q) => q.tooLarge);
      if (!valid.length) {
        showToast(
          blocked.length
            ? "All queued files exceed the 50 MB GitHub file limit. Remove oversized files first."
            : "Add at least one image to upload.",
          true
        );
        return;
      }

      const fd = new FormData();
      valid.forEach((entry) => fd.append("images", entry.file));
      fd.append("category", bulkCategory ? bulkCategory.value : "auto");
      fd.append("subcategory", bulkSubcategory ? bulkSubcategory.value : "");
      fd.append("status", bulkStatus ? bulkStatus.value : "published");
      fd.append("tags", bulkTags ? bulkTags.value : "");
      fd.append("featured", String(Boolean(bulkFeatured && bulkFeatured.checked)));
      fd.append("trending", String(Boolean(bulkTrending && bulkTrending.checked)));
      fd.append("syncGithub", String(Boolean(bulkSyncGithub && bulkSyncGithub.checked)));
      fd.append("githubRepo", ghRepoInput.value.trim());

      bulkSubmitBtn.disabled = true;
      bulkSubmitBtn.textContent = "Uploading Bulk Batch...";
      bulkProgress.hidden = false;
      bulkProgressText.textContent = `Processing ${valid.length} wallpaper(s), generating previews & variants...`;
      bulkProgressFill.style.width = "45%";
      try {
        const res = await fetch("/api/admin/wallpapers/bulk", {
          method: "POST",
          headers: authHeaders(),
          body: fd,
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Bulk upload failed");
        bulkProgressFill.style.width = "100%";
        const commitNote =
          data.githubSynced && data.githubSynced.committed
            ? ` · GitHub commit ${String(data.githubSynced.commitSha || "").slice(0, 7)}`
            : "";
        showToast(
          `Uploaded ${data.createdCount} wallpaper(s)${data.failedCount ? `, ${data.failedCount} failed` : ""}${commitNote}.`,
          data.failedCount > 0
        );
        bulkQueue.forEach((q) => q.previewUrl && URL.revokeObjectURL(q.previewUrl));
        bulkQueue = [];
        renderBulkQueue();
        await loadWallpapers();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        bulkSubmitBtn.disabled = false;
        bulkSubmitBtn.textContent = "Upload & Build Bulk Batch";
        setTimeout(() => {
          bulkProgress.hidden = true;
          bulkProgressFill.style.width = "0%";
        }, 700);
      }
    });
  }

  // ==========================================================
  // Batch Selection & Sequential Queue
  // ==========================================================
  function getFilteredWallpapers() {
    const query = (searchInput.value || "").trim().toLowerCase();
    return allItems.filter((item) => {
      if (activeFilter === "desktop" && item.category !== "desktop") return false;
      if (activeFilter === "mobile" && item.category !== "mobile") return false;
      if (activeFilter === "draft" && !item.draft) return false;
      if (activeFilter === "missing" && item.imageExists) return false;
      if (activeFilter === "ai-upscaled" && !(item.variants && item.variants.hasAiUpscale)) return false;
      if (activeFilter === "needs-upscale" && !(item.variants && item.variants.uhd && item.variants.uhd.needsUpscale)) return false;
      if (query) {
        const hay = [item.title, item.slug, item.category, item.subcategory, item.status, ...(item.tags || [])].join(" ").toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  function syncBatchBar() {
    const count = selectedSlugs.size;
    batchBar.hidden = count === 0 && !isBatchRunning;
    batchCountLabel.textContent = `${count} selected`;
    const visible = getFilteredWallpapers();
    batchSelectAll.checked = visible.length > 0 && visible.every((i) => selectedSlugs.has(i.slug));
  }

  batchSelectAll.addEventListener("change", () => {
    const visible = getFilteredWallpapers();
    if (batchSelectAll.checked) {
      visible.forEach((i) => selectedSlugs.add(i.slug));
    } else {
      visible.forEach((i) => selectedSlugs.delete(i.slug));
    }
    renderList();
  });

  batchClearBtn.addEventListener("click", () => {
    selectedSlugs.clear();
    renderList();
  });

  batchSelectSub4kBtn.addEventListener("click", () => {
    selectedSlugs.clear();
    allItems.forEach((i) => {
      if (i.imageExists && i.variants && i.variants.uhd && i.variants.uhd.needsUpscale) {
        selectedSlugs.add(i.slug);
      }
    });
    if (!selectedSlugs.size) {
      showToast("All available wallpapers already have 4K+ masters.");
      return;
    }
    renderList();
  });

  async function runBatchAction(action, extra = {}) {
    const slugs = Array.from(selectedSlugs);
    if (!slugs.length || isBatchRunning) return;
    isBatchRunning = true;
    batchProgress.hidden = false;
    batchProgressText.textContent = `Running ${action} on ${slugs.length} item(s)...`;
    batchProgressFill.style.width = "35%";
    try {
      const res = await fetch("/api/admin/wallpapers/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          action,
          slugs,
          repo: ghRepoInput.value.trim(),
          token: githubSessionToken,
          ...extra,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Batch action failed");
      batchProgressFill.style.width = "100%";
      const ghNote =
        data.githubSynced && data.githubSynced.committed
          ? ` · GitHub commit ${String(data.githubSynced.commitSha || "").slice(0, 7)}`
          : "";
      showToast(`Completed ${action} for ${data.processed} wallpaper(s)${ghNote}.`);
      await loadWallpapers();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      isBatchRunning = false;
      setTimeout(() => {
        batchProgress.hidden = true;
        batchProgressFill.style.width = "0%";
      }, 600);
    }
  }

  batchUpscaleBtn.addEventListener("click", async () => {
    const candidates = Array.from(selectedSlugs).filter((slug) => {
      const item = allItems.find((i) => i.slug === slug);
      return item && item.imageExists && item.variants && item.variants.uhd && item.variants.uhd.needsUpscale;
    });
    if (!candidates.length) {
      showToast("None of the selected wallpapers require AI upscaling.");
      return;
    }
    if (isBatchRunning || activeAiJob) return;

    isBatchRunning = true;
    batchCancelled = false;
    batchProgress.hidden = false;
    let done = 0;
    let succeeded = 0;
    let failed = 0;

    for (const slug of candidates) {
      if (batchCancelled) break;
      done += 1;
      batchProgressText.textContent = `Real-ESRGAN ${done} of ${candidates.length}: ${slug}...`;
      batchProgressFill.style.width = Math.round(((done - 0.5) / candidates.length) * 100) + "%";
      const r = await runUpscale(slug, null, { skipBuild: true });
      if (r.cancelled) break;
      if (r.ok) succeeded += 1;
      else failed += 1;
    }

    if (succeeded > 0) {
      batchProgressText.textContent = "Rebuilding Eleventy site & variants...";
      batchProgressFill.style.width = "95%";
      await fetch("/api/admin/rebuild", { method: "POST", headers: authHeaders() });
      await loadWallpapers();
    }

    batchProgressFill.style.width = "100%";
    isBatchRunning = false;
    showToast(
      batchCancelled
        ? `Batch stopped after ${succeeded} completed.`
        : `Batch Real-ESRGAN finished: ${succeeded} succeeded${failed ? `, ${failed} failed` : ""}.`,
      failed > 0
    );
    setTimeout(() => {
      batchProgress.hidden = true;
      batchProgressFill.style.width = "0%";
    }, 800);
  });

  batchRefreshBtn.addEventListener("click", () => runBatchAction("refresh-variants"));
  batchFeaturedBtn.addEventListener("click", () => runBatchAction("set-featured", { value: true }));
  batchTrendingBtn.addEventListener("click", () => runBatchAction("set-trending", { value: true }));
  if (batchPublishBtn) batchPublishBtn.addEventListener("click", () => runBatchAction("set-published"));
  if (batchDraftBtn) batchDraftBtn.addEventListener("click", () => runBatchAction("set-draft"));
  batchSyncBtn.addEventListener("click", () => runBatchAction("github-sync"));

  function renderList() {
    const filtered = getFilteredWallpapers();
    syncBatchBar();

    if (!filtered.length) {
      listEl.innerHTML = '<p class="page-desc">No wallpapers match the selected filter.</p>';
      return;
    }

    const ghReady = Boolean(githubSessionToken || capabilities.githubServerTokenConfigured);

    listEl.innerHTML = filtered
      .map((item) => {
        const v = item.variants;
        const draftBadge = item.draft ? '<span class="admin-badge is-warn">Draft</span>' : "";
        const statusBadge = !item.imageExists
          ? '<span class="admin-badge is-error">Missing File</span>'
          : v && v.hasAiUpscale
          ? '<span class="admin-badge is-ok">AI 4K Cached</span>'
          : v && v.uhd && v.uhd.available
          ? `<span class="admin-badge is-ok">${escapeHtml(v.uhd.badge)}</span>`
          : '<span class="admin-badge is-warn">Needs AI 4K</span>';

        const metaText = item.meta
          ? `${item.meta.dimensions} · ${item.meta.format} · ${item.meta.fileSize}`
          : item.image || "No image";

        const confirmRow =
          pendingDeleteSlug === item.slug
            ? `<button type="button" class="btn admin-btn-danger" data-confirm-delete="${escapeHtml(item.slug)}">Confirm Delete</button>
               <button type="button" class="btn admin-btn-ghost" data-cancel-delete="${escapeHtml(item.slug)}">Cancel</button>`
            : `<button type="button" class="btn admin-btn-ghost" data-delete-slug="${escapeHtml(item.slug)}">Delete</button>`;

        const canUpscale = item.imageExists && v && v.uhd && v.uhd.needsUpscale;
        const checked = selectedSlugs.has(item.slug) ? " checked" : "";

        return `<article class="admin-row">
          <input type="checkbox" class="admin-row-check" data-select-slug="${escapeHtml(item.slug)}" aria-label="Select ${escapeHtml(item.title)}"${checked}>
          <div class="admin-row-thumb">
            ${item.imageExists ? `<img src="${escapeHtml(item.image)}" alt="" loading="lazy">` : '<div class="grad-1"></div>'}
          </div>
          <div class="admin-row-info">
            <div class="admin-row-title-line">
              <a href="${escapeHtml(item.url)}" class="admin-row-title" target="_blank">${escapeHtml(item.title)}</a>
              ${draftBadge}
              ${statusBadge}
            </div>
            <p class="admin-row-meta admin-tabular">${escapeHtml(item.category)} / ${escapeHtml(item.subcategory)} &middot; ${escapeHtml(metaText)}${item.seo && (item.seo.title || item.seo.description) ? " &middot; SEO custom" : ""}</p>
          </div>
          <div class="admin-row-actions">
            <button type="button" class="btn admin-btn-ghost" data-edit-slug="${escapeHtml(item.slug)}">Edit</button>
            ${
              canUpscale
                ? `<button type="button" class="btn btn-primary" data-upscale-slug="${escapeHtml(item.slug)}">AI Upscale 4K</button>`
                : ""
            }
            ${
              !item.imageExists && ghReady
                ? `<button type="button" class="btn admin-btn-ghost" data-gh-pull="${escapeHtml(item.slug)}">Pull GitHub</button>`
                : ""
            }
            ${
              ghReady
                ? `<button type="button" class="btn admin-btn-ghost" data-gh-sync="${escapeHtml(item.slug)}">Push GitHub</button>`
                : ""
            }
            ${confirmRow}
          </div>
        </article>`;
      })
      .join("");
  }

  listEl.addEventListener("change", (e) => {
    const chk = e.target.closest("[data-select-slug]");
    if (!chk) return;
    if (chk.checked) selectedSlugs.add(chk.dataset.selectSlug);
    else selectedSlugs.delete(chk.dataset.selectSlug);
    syncBatchBar();
  });

  listEl.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-edit-slug]");
    if (editBtn) {
      const item = allItems.find((i) => i.slug === editBtn.dataset.editSlug);
      if (item) openEditEditor(item);
      return;
    }

    const upBtn = e.target.closest("[data-upscale-slug]");
    if (upBtn) {
      runUpscale(upBtn.dataset.upscaleSlug, upBtn);
      return;
    }

    const pullBtn = e.target.closest("[data-gh-pull]");
    if (pullBtn) {
      const slug = pullBtn.dataset.ghPull;
      pullBtn.disabled = true;
      pullBtn.textContent = "Pulling...";
      try {
        const res = await fetch(`/api/admin/github/pull/${encodeURIComponent(slug)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders() },
          body: JSON.stringify({ token: githubSessionToken, repo: ghRepoInput.value.trim() }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "GitHub pull failed");
        showToast(`Retrieved ${slug} from ${data.repo}.`);
        await loadWallpapers();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        pullBtn.disabled = false;
        pullBtn.textContent = "Pull GitHub";
      }
      return;
    }

    const syncBtn = e.target.closest("[data-gh-sync]");
    if (syncBtn) {
      const slug = syncBtn.dataset.ghSync;
      syncBtn.disabled = true;
      syncBtn.textContent = "Pushing...";
      try {
        const res = await fetch(`/api/admin/github/sync/${encodeURIComponent(slug)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders() },
          body: JSON.stringify({ token: githubSessionToken, repo: ghRepoInput.value.trim() }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "GitHub push failed");
        const note = data.synced && data.synced.skippedReason ? " (already up to date)" : "";
        showToast(`Pushed ${slug} to ${data.repo}${note}.`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        syncBtn.disabled = false;
        syncBtn.textContent = "Push GitHub";
      }
      return;
    }

    const delBtn = e.target.closest("[data-delete-slug]");
    if (delBtn) {
      pendingDeleteSlug = delBtn.dataset.deleteSlug;
      renderList();
      return;
    }

    const cancelDel = e.target.closest("[data-cancel-delete]");
    if (cancelDel) {
      pendingDeleteSlug = null;
      renderList();
      return;
    }

    const confirmDel = e.target.closest("[data-confirm-delete]");
    if (confirmDel) {
      const slug = confirmDel.dataset.confirmDelete;
      const syncGh = Boolean(githubSessionToken || capabilities.githubServerTokenConfigured);
      const repo = ghRepoInput.value.trim();
      try {
        const res = await fetch(
          `/api/admin/wallpapers/${encodeURIComponent(slug)}?syncGithub=${syncGh}&githubRepo=${encodeURIComponent(repo)}`,
          {
            method: "DELETE",
            headers: authHeaders(),
          }
        );
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Delete failed");
        pendingDeleteSlug = null;
        selectedSlugs.delete(slug);
        showToast(`Deleted "${slug}" and cleaned generated assets.`);
        await loadWallpapers();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  filterChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      activeFilter = chip.dataset.adminFilter;
      filterChips.forEach((c) => c.classList.toggle("is-active", c === chip));
      renderList();
    });
  });

  searchInput.addEventListener("input", renderList);

  async function loadWallpapers() {
    try {
      const res = await fetch("/api/admin/wallpapers", { headers: authHeaders() });
      const data = await res.json();
      if (res.status === 401) {
        lockWorkspaceUI();
        return false;
      }
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to load wallpapers");
      unlockWorkspaceUI();
      allItems = data.items || [];
      renderList();
      return true;
    } catch (err) {
      listEl.innerHTML = `<p class="page-desc">${escapeHtml(err.message)}</p>`;
      return false;
    }
  }

  // ==========================================================
  // Articles & Guides CRUD
  // ==========================================================
  function openCreateArticle() {
    artMode.value = "create";
    artOrigFileSlug.value = "";
    articleEditorHeading.textContent = "New Article";
    artTitle.value = "";
    artSlug.value = "";
    artSlug.disabled = false;
    artCategory.value = "Guides";
    artFormat.value = "";
    artAuthor.value = "Saad Jutt";
    artReadtime.value = "5 min read";
    artAlt.value = "";
    artExcerpt.value = "";
    artBody.value = "";
    artSeoTitle.value = "";
    artSeoDesc.value = "";
    artSeoOgPath.value = "";
    artFile.value = "";
    artSeoOgFile.value = "";
    artCurrentImage.textContent = "";
    resetDropzone(
      artPreviewWrap,
      artPreviewImg,
      artDropTitle,
      artDropMeta,
      "Drop featured article image (optional), or click to select",
      "Used for the guide header, card thumbnail, and social card fallback."
    );
    articleEditorPanel.hidden = false;
    articleEditorPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openEditArticle(item) {
    artMode.value = "edit";
    artOrigFileSlug.value = item.fileSlug;
    articleEditorHeading.textContent = "Edit Article: " + item.title;
    artTitle.value = item.title;
    artSlug.value = item.slug;
    artSlug.disabled = true;
    artCategory.value = item.category || "Guides";
    artFormat.value = item.wallpaperFormat || "";
    artAuthor.value = item.author || "Saad Jutt";
    artReadtime.value = item.readTime || "5 min read";
    artAlt.value = item.imageAlt || "";
    artExcerpt.value = item.excerpt || "";
    artBody.value = item.body || "";
    artSeoTitle.value = (item.seo && item.seo.title) || "";
    artSeoDesc.value = (item.seo && item.seo.description) || "";
    artSeoOgPath.value = (item.seo && item.seo.ogImage) || "";
    artFile.value = "";
    artSeoOgFile.value = "";
    artCurrentImage.textContent = item.image ? `Current path: ${item.image}` : "";
    if (item.imageExists && item.image) {
      artPreviewImg.src = item.image;
      artPreviewWrap.hidden = false;
      artDropTitle.textContent = "Replace featured image (drag & drop or click)";
      artDropMeta.textContent = item.image;
    } else {
      resetDropzone(
        artPreviewWrap,
        artPreviewImg,
        artDropTitle,
        artDropMeta,
        "Drop featured article image (optional), or click to select",
        "Used for the guide header, card thumbnail, and social card fallback."
      );
    }
    articleEditorPanel.hidden = false;
    articleEditorPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  articleNewBtn.addEventListener("click", openCreateArticle);
  articleCloseBtn.addEventListener("click", () => {
    articleEditorPanel.hidden = true;
  });

  articleForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const isEdit = artMode.value === "edit";
    const fileSlug = isEdit ? artOrigFileSlug.value : artSlug.value.trim();
    const fd = new FormData();
    fd.append("title", artTitle.value.trim());
    fd.append("slug", artSlug.value.trim());
    fd.append("category", artCategory.value);
    fd.append("wallpaperFormat", artFormat.value);
    fd.append("author", artAuthor.value.trim());
    fd.append("readTime", artReadtime.value.trim());
    fd.append("imageAlt", artAlt.value.trim());
    fd.append("excerpt", artExcerpt.value.trim());
    fd.append("body", artBody.value);
    fd.append("seoTitle", artSeoTitle.value.trim());
    fd.append("seoDescription", artSeoDesc.value.trim());
    fd.append("seoOgImage", artSeoOgPath.value.trim());
    fd.append("syncGithub", String(artSyncGithub.checked));
    fd.append("githubRepo", ghRepoInput.value.trim());
    if (artFile.files[0]) fd.append("imageFile", artFile.files[0]);
    if (artSeoOgFile.files[0]) fd.append("ogImageFile", artSeoOgFile.files[0]);

    artSaveBtn.disabled = true;
    artSaveBtn.textContent = "Saving Article...";
    try {
      const url = isEdit ? `/api/admin/articles/${encodeURIComponent(fileSlug)}` : "/api/admin/articles";
      const res = await fetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: authHeaders(),
        body: fd,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Article save failed");
      showToast(isEdit ? `Updated article "${data.item.title}".` : `Published article "${data.item.title}".`);
      await loadArticles();
      openEditArticle(data.item);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      artSaveBtn.disabled = false;
      artSaveBtn.textContent = "Save & Publish Article";
    }
  });

  function renderArticlesList() {
    if (!allArticles.length) {
      articlesListEl.innerHTML = '<p class="page-desc">No articles yet. Click "+ New Article" to write your first guide.</p>';
      return;
    }
    articlesListEl.innerHTML = allArticles
      .map((a) => {
        const confirmRow =
          pendingDeleteArticle === a.fileSlug
            ? `<button type="button" class="btn admin-btn-danger" data-art-confirm-del="${escapeHtml(a.fileSlug)}">Confirm Delete</button>
               <button type="button" class="btn admin-btn-ghost" data-art-cancel-del="${escapeHtml(a.fileSlug)}">Cancel</button>`
            : `<button type="button" class="btn admin-btn-ghost" data-art-del="${escapeHtml(a.fileSlug)}">Delete</button>`;
        return `<article class="admin-row admin-row-article">
          <div class="admin-row-thumb">
            ${a.imageExists && a.image ? `<img src="${escapeHtml(a.image)}" alt="" loading="lazy">` : `<div class="${escapeHtml(a.gradientClass || "grad-5")}"></div>`}
          </div>
          <div class="admin-row-info">
            <div class="admin-row-title-line">
              <a href="${escapeHtml(a.url)}" class="admin-row-title" target="_blank">${escapeHtml(a.title)}</a>
              <span class="admin-badge">${escapeHtml(a.category)}</span>
            </div>
            <p class="admin-row-meta">${escapeHtml(a.wallpaperFormat || "general")} &middot; ${escapeHtml(a.readTime)} &middot; ${escapeHtml(a.author)}</p>
          </div>
          <div class="admin-row-actions">
            <button type="button" class="btn admin-btn-ghost" data-art-edit="${escapeHtml(a.fileSlug)}">Edit</button>
            ${confirmRow}
          </div>
        </article>`;
      })
      .join("");
  }

  articlesListEl.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-art-edit]");
    if (editBtn) {
      const item = allArticles.find((a) => a.fileSlug === editBtn.dataset.artEdit);
      if (item) openEditArticle(item);
      return;
    }
    const delBtn = e.target.closest("[data-art-del]");
    if (delBtn) {
      pendingDeleteArticle = delBtn.dataset.artDel;
      renderArticlesList();
      return;
    }
    const cancelBtn = e.target.closest("[data-art-cancel-del]");
    if (cancelBtn) {
      pendingDeleteArticle = null;
      renderArticlesList();
      return;
    }
    const confirmBtn = e.target.closest("[data-art-confirm-del]");
    if (confirmBtn) {
      const fs = confirmBtn.dataset.artConfirmDel;
      try {
        const res = await fetch(`/api/admin/articles/${encodeURIComponent(fs)}`, {
          method: "DELETE",
          headers: authHeaders(),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Delete failed");
        pendingDeleteArticle = null;
        showToast(`Deleted article "${fs}".`);
        await loadArticles();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  async function loadArticles() {
    try {
      const res = await fetch("/api/admin/articles", { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to load articles");
      allArticles = data.items || [];
      renderArticlesList();
    } catch (err) {
      articlesListEl.innerHTML = `<p class="page-desc">${escapeHtml(err.message)}</p>`;
    }
  }

  // ==========================================================
  // Site Settings & Categories
  // ==========================================================
  function renderCategoryRows(type, list) {
    const target = type === "desktop" ? catListDesktop : catListMobile;
    target.innerHTML = (list || [])
      .map(
        (c, idx) => `<div class="admin-cat-row" data-cat-type="${type}" data-cat-idx="${idx}">
          <input type="text" class="admin-input" data-cat-field="name" value="${escapeHtml(c.name)}" placeholder="Name">
          <input type="text" class="admin-input" data-cat-field="slug" value="${escapeHtml(c.slug)}" placeholder="slug">
          <input type="text" class="admin-input admin-cat-desc" data-cat-field="description" value="${escapeHtml(c.description)}" placeholder="Category description">
          <select class="admin-input admin-cat-grad" data-cat-field="gradient">
            ${["grad-1", "grad-2", "grad-3", "grad-4", "grad-5", "grad-6", "grad-7", "grad-8"]
              .map((g) => `<option value="${g}"${c.gradient === g ? " selected" : ""}>${g}</option>`)
              .join("")}
          </select>
          <button type="button" class="btn admin-btn-ghost" data-remove-cat="${type}:${idx}" aria-label="Remove category">&times;</button>
        </div>`
      )
      .join("");
  }

  function readCategoryRows(type) {
    const target = type === "desktop" ? catListDesktop : catListMobile;
    return Array.from(target.querySelectorAll(".admin-cat-row")).map((row) => ({
      name: row.querySelector('[data-cat-field="name"]').value.trim(),
      slug: row.querySelector('[data-cat-field="slug"]').value.trim(),
      description: row.querySelector('[data-cat-field="description"]').value.trim(),
      gradient: row.querySelector('[data-cat-field="gradient"]').value,
    }));
  }

  document.querySelectorAll("[data-add-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const type = btn.dataset.addCat;
      const list = readCategoryRows(type);
      list.push({ name: "New Category", slug: "new-category", description: "", gradient: "grad-1" });
      renderCategoryRows(type, list);
    });
  });

  document.getElementById("tab-settings").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-remove-cat]");
    if (!rm) return;
    const [type, idxStr] = rm.dataset.removeCat.split(":");
    const list = readCategoryRows(type);
    list.splice(Number(idxStr), 1);
    renderCategoryRows(type, list);
  });

  async function loadSettings() {
    try {
      const res = await fetch("/api/admin/settings", { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to load settings");
      setTitle.value = (data.settings && data.settings.title) || "";
      setTagline.value = (data.settings && data.settings.tagline) || "";
      setDesc.value = (data.settings && data.settings.description) || "";
      setEmail.value = (data.settings && data.settings.contactEmail) || "";
      setTwitter.value = (data.settings && data.settings.social && data.settings.social.twitter) || "";
      setInstagram.value = (data.settings && data.settings.social && data.settings.social.instagram) || "";
      setPinterest.value = (data.settings && data.settings.social && data.settings.social.pinterest) || "";
      setOperator.value = (data.site && data.site.operator) || "";
      setJurisdiction.value = (data.site && data.site.jurisdiction) || "";
      setNewsletter.checked = Boolean(data.features && data.features.newsletterEnabled);
      categoriesData = data.categories || categoriesData;
      renderCategoryRows("desktop", categoriesData.desktop);
      renderCategoryRows("mobile", categoriesData.mobile);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  settingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    setSaveBtn.disabled = true;
    setSaveBtn.textContent = "Saving & Rebuilding...";
    try {
      const payload = {
        settings: {
          title: setTitle.value.trim(),
          tagline: setTagline.value.trim(),
          description: setDesc.value.trim(),
          contactEmail: setEmail.value.trim(),
          social: {
            twitter: setTwitter.value.trim(),
            instagram: setInstagram.value.trim(),
            pinterest: setPinterest.value.trim(),
          },
        },
        site: {
          operator: setOperator.value.trim(),
          jurisdiction: setJurisdiction.value.trim(),
        },
        features: {
          newsletterEnabled: setNewsletter.checked,
        },
        categories: {
          desktop: readCategoryRows("desktop"),
          mobile: readCategoryRows("mobile"),
        },
        syncGithub: setSyncGithub.checked,
        githubRepo: ghRepoInput.value.trim(),
      };
      const res = await fetch("/api/admin/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Settings save failed");
      categoriesData = data.categories || categoriesData;
      populateSubcategories(fCategory.value, fSubcategory.value);
      populateBulkSubcategories();
      showToast("Saved settings & categories and rebuilt site.");
    } catch (err) {
      showToast(err.message, true);
    } finally {
      setSaveBtn.disabled = false;
      setSaveBtn.textContent = "Save & Rebuild Site";
    }
  });

  // ==========================================================
  // Assets & Health Diagnostics
  // ==========================================================
  let currentAssetAudit = null;

  function renderAssetHealth(audit) {
    currentAssetAudit = audit;
    const t = audit.totals || {};
    document.getElementById("kpi-total-assets").textContent = `${t.totalAssets || 0} (${t.totalAssetSize || "0 KB"})`;
    document.getElementById("kpi-missing-count").textContent = String(t.missingCount || 0);
    document.getElementById("kpi-orphan-count").textContent = String(t.orphanedCount || 0);
    document.getElementById("kpi-cache-size").textContent = `${t.cacheFiles || 0} files · ${t.cacheSize || "0 KB"}`;

    missingBadge.textContent = t.missingCount ? `${t.missingCount} broken` : "All healthy";
    missingBadge.className = "admin-badge " + (t.missingCount ? "is-error" : "is-ok");

    if (!audit.missingSources.length) {
      missingAssetsList.innerHTML = '<p class="page-desc">All wallpapers and articles have valid image files on disk.</p>';
    } else {
      missingAssetsList.innerHTML = audit.missingSources
        .map(
          (m) => `<article class="admin-row admin-row-asset">
            <div class="admin-row-thumb"><div class="grad-1"></div></div>
            <div class="admin-row-info">
              <div class="admin-row-title-line">
                <span class="admin-row-title">${escapeHtml(m.title)}</span>
                <span class="admin-badge is-error">${escapeHtml(m.type)}</span>
              </div>
              <p class="admin-row-meta">Missing: ${escapeHtml(m.expectedPath || "(none set)")}</p>
            </div>
            <div class="admin-row-actions">
              <button type="button" class="btn btn-primary" data-repair-type="${escapeHtml(m.type)}" data-repair-slug="${escapeHtml(m.slug)}">Upload &amp; Repair</button>
            </div>
          </article>`
        )
        .join("");
    }

    if (!audit.orphanedAssets.length) {
      orphanAssetsList.innerHTML = '<p class="page-desc">Zero unreferenced asset files found.</p>';
    } else {
      orphanAssetsList.innerHTML = audit.orphanedAssets
        .map((o) => {
          const key = `${o.scope}:${o.filename}`;
          const confirmRow =
            pendingDeleteOrphan === key
              ? `<button type="button" class="btn admin-btn-danger" data-orphan-confirm="${escapeHtml(key)}">Confirm Delete</button>
                 <button type="button" class="btn admin-btn-ghost" data-orphan-cancel="1">Cancel</button>`
              : `<button type="button" class="btn admin-btn-ghost" data-orphan-del="${escapeHtml(key)}">Delete File</button>`;
          return `<article class="admin-row admin-row-asset">
            <div class="admin-row-thumb"><img src="${escapeHtml(o.webPath)}" alt="" loading="lazy"></div>
            <div class="admin-row-info">
              <div class="admin-row-title-line">
                <span class="admin-row-title">${escapeHtml(o.filename)}</span>
                <span class="admin-badge is-warn">${escapeHtml(o.scope)}</span>
              </div>
              <p class="admin-row-meta admin-tabular">${escapeHtml(o.dimensions)} &middot; ${escapeHtml(o.fileSize)} &middot; ${escapeHtml(o.webPath)}</p>
            </div>
            <div class="admin-row-actions">${confirmRow}</div>
          </article>`;
        })
        .join("");
    }
  }

  missingAssetsList.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-repair-slug]");
    if (!btn) return;
    const type = btn.dataset.repairType;
    const slug = btn.dataset.repairSlug;
    if (type === "wallpaper") {
      switchTab("wallpapers");
      const item = allItems.find((i) => i.slug === slug);
      if (item) openEditEditor(item);
    } else {
      switchTab("articles");
      if (!allArticles.length) await loadArticles();
      const item = allArticles.find((a) => a.fileSlug === slug);
      if (item) openEditArticle(item);
    }
  });

  orphanAssetsList.addEventListener("click", async (e) => {
    const delBtn = e.target.closest("[data-orphan-del]");
    if (delBtn) {
      pendingDeleteOrphan = delBtn.dataset.orphanDel;
      if (currentAssetAudit) renderAssetHealth(currentAssetAudit);
      return;
    }
    const cancelBtn = e.target.closest("[data-orphan-cancel]");
    if (cancelBtn) {
      pendingDeleteOrphan = null;
      if (currentAssetAudit) renderAssetHealth(currentAssetAudit);
      return;
    }
    const confirmBtn = e.target.closest("[data-orphan-confirm]");
    if (confirmBtn) {
      const idx = confirmBtn.dataset.orphanConfirm.indexOf(":");
      const scope = confirmBtn.dataset.orphanConfirm.slice(0, idx);
      const filename = confirmBtn.dataset.orphanConfirm.slice(idx + 1);
      try {
        const res = await fetch("/api/admin/assets", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", ...authHeaders() },
          body: JSON.stringify({
            scope,
            filename,
            syncGithub: orphanSyncGithub.checked,
            githubRepo: ghRepoInput.value.trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Asset delete failed");
        pendingDeleteOrphan = null;
        showToast(`Removed unreferenced asset ${filename}.`);
        await loadAssetHealth();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  async function loadAssetHealth() {
    try {
      const res = await fetch("/api/admin/assets", { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Asset scan failed");
      renderAssetHealth(data);
    } catch (err) {
      missingAssetsList.innerHTML = `<p class="page-desc">${escapeHtml(err.message)}</p>`;
    }
  }

  assetsRefreshBtn.addEventListener("click", loadAssetHealth);
  assetsRebuildCacheBtn.addEventListener("click", async () => {
    assetsRebuildCacheBtn.disabled = true;
    assetsRebuildCacheBtn.textContent = "Rebuilding Cache...";
    try {
      const res = await fetch("/api/admin/cache/rebuild", { method: "POST", headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Cache rebuild failed");
      showToast("Rebuilt all 3-tier download variants.");
      await loadAssetHealth();
      await loadWallpapers();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      assetsRebuildCacheBtn.disabled = false;
      assetsRebuildCacheBtn.textContent = "Rebuild Variant Cache";
    }
  });

  // ==========================================================
  // Pinterest Import (Stage 1: OAuth, Status & Board Selection)
  // ==========================================================
  function renderPinterestStatus(st) {
    if (!pinStatusBadge) return;
    if (pinCallbackUriEl) {
      pinCallbackUriEl.textContent = `${window.location.origin}/api/admin/pinterest/callback`;
    }

    if (!st.configured) {
      pinStatusBadge.textContent = "Keys Required";
      pinStatusBadge.className = "admin-badge is-warn";
      pinAccountDesc.textContent =
        "Set PINTEREST_APP_ID and PINTEREST_APP_SECRET in server environment secrets, register the Callback URI above in your Pinterest Developer App, then click Connect Pinterest.";
    } else if (st.connected) {
      const handle = st.account && st.account.username ? `@${st.account.username}` : "Authenticated";
      const acctType = st.account && st.account.accountType ? ` (${st.account.accountType})` : "";
      pinStatusBadge.textContent = `Connected · ${handle}`;
      pinStatusBadge.className = "admin-badge is-ok";
      pinAccountDesc.textContent = `Connected to Pinterest account ${handle}${acctType} with scopes: ${(st.scopes || []).join(", ")}.`;
    } else {
      pinStatusBadge.textContent = "Not Connected";
      pinStatusBadge.className = "admin-badge";
      pinAccountDesc.textContent = "Click Connect Pinterest to authorize read-only board and Pin discovery.";
    }

    if (pinTokenMeta) {
      if (st.connected) {
        const expText = st.tokenExpiresAt ? new Date(st.tokenExpiresAt).toLocaleDateString() : "unknown";
        const refreshText = st.hasRefreshToken ? "auto-refresh enabled" : "no refresh token";
        pinTokenMeta.textContent = `Encrypted token stored server-side (${st.encryptionMode} key · expires ${expText} · ${refreshText}).`;
      } else {
        pinTokenMeta.textContent = "Credentials stay encrypted on the server and are never committed to GitHub.";
      }
    }

    if (pinDisconnectBtn) pinDisconnectBtn.hidden = !st.connected;
    if (pinConnectBtn) pinConnectBtn.textContent = st.connected ? "Reconnect Pinterest" : "Connect Pinterest";
    if (pinBoardSelect) pinBoardSelect.disabled = !st.connected;
    if (pinRefreshBoardsBtn) pinRefreshBoardsBtn.disabled = !st.connected;
    if (pinSaveConfigBtn) pinSaveConfigBtn.disabled = !st.connected;

    if (st.selectedBoard && st.selectedBoard.id) {
      pinBoardBadge.textContent = `${st.selectedBoard.name} (${st.selectedBoard.pinCount || 0} Pins)`;
      pinBoardBadge.className = "admin-badge is-ok";
    } else {
      pinBoardBadge.textContent = "None selected";
      pinBoardBadge.className = "admin-badge";
    }

    if (st.schedule) {
      if (pinScheduleEnabled) pinScheduleEnabled.checked = Boolean(st.schedule.enabled);
      if (pinScheduleInterval && st.schedule.intervalMinutes) {
        const val = String(st.schedule.intervalMinutes);
        if (Array.from(pinScheduleInterval.options).some((o) => o.value === val)) {
          pinScheduleInterval.value = val;
        }
      }
      if (pinScheduleNote) {
        pinScheduleNote.textContent = st.schedulingNote || "";
      }
      const lastSyncEl = document.getElementById("pin-kpi-lastsync");
      if (lastSyncEl) {
        lastSyncEl.textContent = st.schedule.lastSuccessAt
          ? new Date(st.schedule.lastSuccessAt).toLocaleString()
          : "Never";
      }
    }

    const stats = st.stats || {};
    const setKpi = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val ?? 0);
    };
    setKpi("pin-kpi-total", stats.totalDiscovered);
    setKpi("pin-kpi-pending", stats.pendingReview);
    setKpi("pin-kpi-imported", stats.alreadyImported);
    setKpi("pin-kpi-failed", stats.failed);
  }

  function renderBoardsDropdown(selectedBoardId) {
    if (!pinBoardSelect) return;
    if (!pinterestBoardsCache.length) {
      pinBoardSelect.innerHTML = '<option value="">No boards found (click Refresh Boards)</option>';
      return;
    }
    const opts = ['<option value="">— Select a Pinterest board —</option>'];
    for (const b of pinterestBoardsCache) {
      const sel = selectedBoardId && b.id === selectedBoardId ? " selected" : "";
      opts.push(
        `<option value="${escapeHtml(b.id)}"${sel}>${escapeHtml(b.name)} (${b.pinCount} Pins · ${escapeHtml(b.privacy)})</option>`
      );
    }
    pinBoardSelect.innerHTML = opts.join("");
  }

  async function loadPinterestBoards({ append = false, selectedBoardId = null } = {}) {
    if (!pinRefreshBoardsBtn) return;
    pinRefreshBoardsBtn.disabled = true;
    pinRefreshBoardsBtn.textContent = "Loading...";
    try {
      const qs = append && pinterestBoardsBookmark ? `?bookmark=${encodeURIComponent(pinterestBoardsBookmark)}` : "";
      const res = await fetch(`/api/admin/pinterest/boards${qs}`, { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to load boards");
      if (append) {
        pinterestBoardsCache = pinterestBoardsCache.concat(data.boards || []);
      } else {
        pinterestBoardsCache = data.boards || [];
      }
      pinterestBoardsBookmark = data.bookmark || null;
      if (pinLoadMoreBoardsBtn) pinLoadMoreBoardsBtn.hidden = !pinterestBoardsBookmark;
      renderBoardsDropdown(selectedBoardId || (pinBoardSelect && pinBoardSelect.value) || null);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      pinRefreshBoardsBtn.disabled = false;
      pinRefreshBoardsBtn.textContent = "Refresh Boards";
    }
  }

  async function loadPinterestStatus() {
    if (!pinStatusBadge) return;
    try {
      const res = await fetch("/api/admin/pinterest/status", { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Failed to load Pinterest status");
      renderPinterestStatus(data);
      if (data.connected) {
        if (!pinterestBoardsCache.length) {
          await loadPinterestBoards({ selectedBoardId: data.selectedBoard && data.selectedBoard.id });
        } else {
          renderBoardsDropdown(data.selectedBoard && data.selectedBoard.id);
        }
      } else {
        pinterestBoardsCache = [];
        pinterestBoardsBookmark = null;
        if (pinLoadMoreBoardsBtn) pinLoadMoreBoardsBtn.hidden = true;
        if (pinBoardSelect) pinBoardSelect.innerHTML = '<option value="">Connect Pinterest to load boards...</option>';
      }
    } catch (err) {
      pinStatusBadge.textContent = "Error";
      pinStatusBadge.className = "admin-badge is-error";
      pinAccountDesc.textContent = err.message;
    }
  }

  function clearPopupWatcher() {
    if (pinterestPopupPoll) {
      clearInterval(pinterestPopupPoll);
      pinterestPopupPoll = null;
    }
    pinterestPopupRef = null;
  }

  window.addEventListener("message", async (event) => {
    if (event.origin !== window.location.origin) return;
    if (!event.data || typeof event.data !== "object") return;
    if (event.data.type !== "OAUTH_AUTH_SUCCESS" && event.data.type !== "OAUTH_AUTH_ERROR") return;

    clearPopupWatcher();
    if (pinConnectBtn) {
      pinConnectBtn.disabled = false;
      pinConnectBtn.textContent = "Connect Pinterest";
    }
    if (event.data.type === "OAUTH_AUTH_SUCCESS") {
      showToast("Pinterest account connected cleanly.");
      pinterestBoardsCache = [];
      await loadPinterestStatus();
    } else {
      showToast(event.data.error || "Pinterest authentication failed.", true);
    }
  });

  if (pinConnectBtn) {
    pinConnectBtn.addEventListener("click", async () => {
      pinConnectBtn.disabled = true;
      pinConnectBtn.textContent = "Opening Pinterest...";
      try {
        const res = await fetch("/api/admin/pinterest/auth-url", {
          headers: authHeaders(),
          credentials: "include",
        });
        const data = await res.json();
        if (!res.ok || !data.ok || !data.url) {
          throw new Error(data.error || "Could not start Pinterest OAuth.");
        }
        const popup = window.open(data.url, "pinterest_oauth", "width=600,height=720");
        if (!popup) {
          throw new Error("Popup was blocked by your browser. Allow popups for this site and click Connect Pinterest again.");
        }
        pinterestPopupRef = popup;
        clearPopupWatcher();
        pinterestPopupRef = popup;
        pinterestPopupPoll = setInterval(async () => {
          if (!pinterestPopupRef || pinterestPopupRef.closed) {
            clearPopupWatcher();
            pinConnectBtn.disabled = false;
            await loadPinterestStatus();
          }
        }, 600);
      } catch (err) {
        pinConnectBtn.disabled = false;
        pinConnectBtn.textContent = "Connect Pinterest";
        showToast(err.message, true);
      }
    });
  }

  if (pinDisconnectBtn) {
    pinDisconnectBtn.addEventListener("click", async () => {
      pinDisconnectBtn.disabled = true;
      try {
        const res = await fetch("/api/admin/pinterest/disconnect", {
          method: "POST",
          headers: authHeaders(),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Disconnect failed");
        pinterestBoardsCache = [];
        renderPinterestStatus(data);
        showToast("Disconnected Pinterest account and cleared stored tokens.");
      } catch (err) {
        showToast(err.message, true);
      } finally {
        pinDisconnectBtn.disabled = false;
      }
    });
  }

  if (pinRefreshBoardsBtn) {
    pinRefreshBoardsBtn.addEventListener("click", () => loadPinterestBoards({ append: false }));
  }
  if (pinLoadMoreBoardsBtn) {
    pinLoadMoreBoardsBtn.addEventListener("click", () => loadPinterestBoards({ append: true }));
  }

  if (pinSaveConfigBtn) {
    pinSaveConfigBtn.addEventListener("click", async () => {
      const boardId = pinBoardSelect ? pinBoardSelect.value : "";
      const selectedBoardObj = pinterestBoardsCache.find((b) => b.id === boardId) || null;
      pinSaveConfigBtn.disabled = true;
      pinSaveConfigBtn.textContent = "Saving...";
      try {
        const res = await fetch("/api/admin/pinterest/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json", ...authHeaders() },
          body: JSON.stringify({
            board: selectedBoardObj
              ? {
                  id: selectedBoardObj.id,
                  name: selectedBoardObj.name,
                  privacy: selectedBoardObj.privacy,
                  pinCount: selectedBoardObj.pinCount,
                }
              : null,
            schedule: {
              enabled: Boolean(pinScheduleEnabled && pinScheduleEnabled.checked),
              intervalMinutes: Number((pinScheduleInterval && pinScheduleInterval.value) || 60),
            },
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Failed to save Pinterest settings");
        renderPinterestStatus(data);
        showToast(
          selectedBoardObj
            ? `Saved Pinterest board "${selectedBoardObj.name}" and schedule preferences.`
            : "Saved Pinterest schedule preferences."
        );
      } catch (err) {
        showToast(err.message, true);
      } finally {
        pinSaveConfigBtn.disabled = false;
        pinSaveConfigBtn.textContent = "Save Board & Schedule";
      }
    });
  }

  // ==========================================================
  // Boot Sequence
  // ==========================================================
  async function loadAllInitialData() {
    const ok = await loadWallpapers();
    if (!ok) return;
    const params = new URLSearchParams(window.location.search);
    const reqTab = params.get("tab");
    const reqSlug = params.get("slug");
    if (reqTab && ["wallpapers", "pinterest", "articles", "settings", "assets"].includes(reqTab)) {
      switchTab(reqTab);
    }
    if (reqSlug) {
      if (reqTab === "articles") {
        await loadArticles();
        const a = allArticles.find((i) => i.fileSlug === reqSlug || i.slug === reqSlug);
        if (a) openEditArticle(a);
      } else {
        const w = allItems.find((i) => i.slug === reqSlug);
        if (w) openEditEditor(w);
      }
    }
  }

  (async function boot() {
    populateSubcategories("desktop", "4k");
    populateBulkSubcategories();
    await loadCapabilities();
    if (capabilities.adminAuthRequired) {
      lockWorkspaceUI();
    } else {
      unlockWorkspaceUI();
      await loadAllInitialData();
    }
  })();
})();
