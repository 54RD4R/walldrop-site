// Dedicated Web Worker for browser-based Real-ESRGAN ONNX super-resolution.
// Uses ONNX Runtime Web (/vendor/ort/ort.all.min.js) with WebGPU acceleration
// and automatic WebAssembly fallback. Never blocks the Admin Studio UI thread.

/* global importScripts, ort, OffscreenCanvas */
importScripts("/vendor/ort/ort.all.min.js");

const MODEL_CACHE_NAME = "walldrop-realesrgan-models-v1";
const TILE_PAD = 16;

let activeSession = null;
let activeSessionKey = "";
let cancelled = false;

self.onmessage = async (event) => {
  const msg = event.data || {};
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  if (msg.type === "detect") {
    const info = await detectCapabilities();
    self.postMessage({ type: "capabilities", ...info });
    return;
  }
  if (msg.type === "upscale") {
    cancelled = false;
    try {
      await runUpscaleJob(msg);
    } catch (err) {
      if (cancelled || (err && err.code === "CANCELLED")) {
        self.postMessage({ type: "cancelled", jobId: msg.jobId });
      } else {
        self.postMessage({
          type: "error",
          jobId: msg.jobId,
          code: (err && err.code) || "WORKER_ERROR",
          message: (err && err.message) || "Real-ESRGAN inference failed.",
          canFallbackWasm: Boolean(err && err.canFallbackWasm),
        });
      }
    }
  }
};

async function detectCapabilities() {
  let webgpu = false;
  let adapterInfo = "";
  try {
    if (typeof navigator !== "undefined" && navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        webgpu = true;
        adapterInfo = (adapter.info && (adapter.info.description || adapter.info.architecture)) || "WebGPU Adapter";
      }
    }
  } catch {
    webgpu = false;
  }
  const wasm = typeof WebAssembly === "object";
  return { webgpu, wasm, adapterInfo };
}

function postProgress(jobId, payload) {
  self.postMessage({ type: "progress", jobId, ...payload });
}

async function fetchModelBuffer(jobId, modelId, authHeaders) {
  const url = `/api/admin/models/${encodeURIComponent(modelId)}`;
  postProgress(jobId, { stage: "model", percent: 3, message: `Checking local cache for ${modelId}...` });

  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        const buf = await cached.arrayBuffer();
        if (buf && buf.byteLength > 100000) {
          return buf;
        }
      }
    } catch {
      // CacheStorage unavailable in private contexts; continue to fetch
    }
  }

  postProgress(jobId, { stage: "model", percent: 6, message: `Downloading ${modelId} ONNX weights...` });
  const res = await fetch(url, { headers: authHeaders || {} });
  if (!res.ok) {
    let errText = `Model download failed (${res.status})`;
    try {
      const j = await res.json();
      if (j && j.error) errText = j.error;
    } catch {
      // ignore non-json error
    }
    const err = new Error(errText);
    err.code = "MODEL_FETCH_FAILED";
    throw err;
  }

  const buf = await res.arrayBuffer();
  if (typeof caches !== "undefined") {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      await cache.put(
        url,
        new Response(buf.slice(0), {
          headers: { "Content-Type": "application/octet-stream" },
        })
      );
    } catch {
      // ignore quota/private cache errors
    }
  }
  return buf;
}

async function getOrCreateSession(jobId, modelId, preferredBackend, authHeaders) {
  ort.env.wasm.wasmPaths = "/vendor/ort/";
  ort.env.wasm.numThreads = 1;

  const caps = await detectCapabilities();
  let backend = preferredBackend === "wasm" ? "wasm" : caps.webgpu ? "webgpu" : "wasm";
  if (preferredBackend === "webgpu" && !caps.webgpu) {
    const err = new Error("WebGPU is not supported in this browser. Switch to WASM CPU fallback to continue.");
    err.code = "WEBGPU_UNAVAILABLE";
    err.canFallbackWasm = true;
    throw err;
  }

  const key = `${modelId}:${backend}`;
  if (activeSession && activeSessionKey === key) {
    return { session: activeSession, backend };
  }

  if (activeSession) {
    try {
      await activeSession.release();
    } catch {
      // ignore release failures
    }
    activeSession = null;
    activeSessionKey = "";
  }

  const modelBuffer = await fetchModelBuffer(jobId, modelId, authHeaders);
  if (cancelled) {
    const err = new Error("Cancelled");
    err.code = "CANCELLED";
    throw err;
  }

  postProgress(jobId, {
    stage: "init",
    percent: 10,
    backend,
    message: `Initializing Real-ESRGAN (${backend === "webgpu" ? "WebGPU" : "WASM CPU"})...`,
  });

  try {
    activeSession = await ort.InferenceSession.create(modelBuffer, {
      executionProviders: [backend],
      graphOptimizationLevel: "all",
    });
    activeSessionKey = key;
    return { session: activeSession, backend };
  } catch (err) {
    if (backend === "webgpu" && preferredBackend === "auto") {
      postProgress(jobId, {
        stage: "init",
        percent: 10,
        backend: "wasm",
        message: "WebGPU initialization failed; switching to WASM CPU fallback...",
      });
      backend = "wasm";
      activeSession = await ort.InferenceSession.create(modelBuffer, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
      activeSessionKey = `${modelId}:wasm`;
      return { session: activeSession, backend };
    }
    const e = new Error(`Could not initialize ${backend.toUpperCase()} session: ${err.message}`);
    e.code = backend === "webgpu" ? "WEBGPU_INIT_FAILED" : "WASM_INIT_FAILED";
    e.canFallbackWasm = backend === "webgpu";
    throw e;
  }
}

function rgbTileToTensor(rgba, imgW, inX0, inY0, inW, inH) {
  const planeSize = inW * inH;
  const data = new Float32Array(3 * planeSize);
  for (let y = 0; y < inH; y++) {
    const srcRow = (inY0 + y) * imgW;
    const dstRow = y * inW;
    for (let x = 0; x < inW; x++) {
      const sIdx = (srcRow + inX0 + x) * 4;
      const dIdx = dstRow + x;
      data[dIdx] = rgba[sIdx] / 255.0;
      data[planeSize + dIdx] = rgba[sIdx + 1] / 255.0;
      data[2 * planeSize + dIdx] = rgba[sIdx + 2] / 255.0;
    }
  }
  return new ort.Tensor("float32", data, [1, 3, inH, inW]);
}

function copyCoreTileToRgba(outData, inW, inH, cropX0, cropY0, coreW, coreH, destRgba, destStrideW, destX0, destY0) {
  const outTileW = inW * 4;
  const outPlane = outTileW * (inH * 4);
  for (let y = 0; y < coreH; y++) {
    const srcRow = (cropY0 + y) * outTileW;
    const dstRow = (destY0 + y) * destStrideW;
    for (let x = 0; x < coreW; x++) {
      const sIdx = srcRow + cropX0 + x;
      const dIdx = (dstRow + destX0 + x) * 4;
      const r = outData[sIdx] * 255.0;
      const g = outData[outPlane + sIdx] * 255.0;
      const b = outData[2 * outPlane + sIdx] * 255.0;
      destRgba[dIdx] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
      destRgba[dIdx + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
      destRgba[dIdx + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      destRgba[dIdx + 3] = 255;
    }
  }
}

function buildCoreTileImageData(outData, inW, inH, cropX0, cropY0, coreW, coreH) {
  const buf = new Uint8ClampedArray(coreW * coreH * 4);
  copyCoreTileToRgba(outData, inW, inH, cropX0, cropY0, coreW, coreH, buf, coreW, 0, 0);
  return new ImageData(buf, coreW, coreH);
}

async function runTiledInference({ jobId, session, backend, rgba, width, height, tileSize }) {
  const scale = 4;
  const srcLong = Math.max(width, height);
  const directFull4x = srcLong <= 1280;
  const outScale = directFull4x ? scale : Math.min(scale, 4096 / srcLong);
  const outW = directFull4x ? width * scale : Math.round(width * outScale);
  const outH = directFull4x ? height * scale : Math.round(height * outScale);

  const cols = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const totalTiles = cols * rows;

  const canUseOffscreen = typeof OffscreenCanvas !== "undefined";
  let offscreen = null;
  let offCtx = null;
  let tileScratch = null;
  let tileScratchCtx = null;
  let rawOutBuffer = null;

  if (canUseOffscreen) {
    offscreen = new OffscreenCanvas(outW, outH);
    offCtx = offscreen.getContext("2d", { alpha: false });
    offCtx.imageSmoothingEnabled = true;
    offCtx.imageSmoothingQuality = "high";
    tileScratch = new OffscreenCanvas(1, 1);
    tileScratchCtx = tileScratch.getContext("2d");
  } else {
    rawOutBuffer = new Uint8ClampedArray(outW * outH * 4);
  }

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  let tileNum = 0;

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (cancelled) {
        const err = new Error("Cancelled");
        err.code = "CANCELLED";
        throw err;
      }

      tileNum += 1;
      const x0 = col * tileSize;
      const y0 = row * tileSize;
      const x1 = Math.min(x0 + tileSize, width);
      const y1 = Math.min(y0 + tileSize, height);

      const inX0 = Math.max(0, x0 - TILE_PAD);
      const inY0 = Math.max(0, y0 - TILE_PAD);
      const inX1 = Math.min(width, x1 + TILE_PAD);
      const inY1 = Math.min(height, y1 + TILE_PAD);
      const inW = inX1 - inX0;
      const inH = inY1 - inY0;

      const inputTensor = rgbTileToTensor(rgba, width, inX0, inY0, inW, inH);
      let results;
      try {
        results = await session.run({ [inputName]: inputTensor });
      } finally {
        inputTensor.dispose();
      }

      const outTensor = results[outputName];
      try {
        const outData = outTensor.data;
        const cropX0 = (x0 - inX0) * scale;
        const cropY0 = (y0 - inY0) * scale;
        const coreW = (x1 - x0) * scale;
        const coreH = (y1 - y0) * scale;

        if (canUseOffscreen) {
          const tileImg = buildCoreTileImageData(outData, inW, inH, cropX0, cropY0, coreW, coreH);
          if (tileScratch.width !== coreW || tileScratch.height !== coreH) {
            tileScratch.width = coreW;
            tileScratch.height = coreH;
          }
          tileScratchCtx.putImageData(tileImg, 0, 0);

          if (directFull4x) {
            offCtx.drawImage(tileScratch, x0 * scale, y0 * scale);
          } else {
            const dx0 = Math.round(x0 * outScale);
            const dy0 = Math.round(y0 * outScale);
            const dx1 = Math.round(x1 * outScale);
            const dy1 = Math.round(y1 * outScale);
            offCtx.drawImage(tileScratch, 0, 0, coreW, coreH, dx0, dy0, dx1 - dx0, dy1 - dy0);
          }
        } else if (directFull4x) {
          copyCoreTileToRgba(outData, inW, inH, cropX0, cropY0, coreW, coreH, rawOutBuffer, outW, x0 * scale, y0 * scale);
        } else {
          // Nearest-grid scaled fallback when OffscreenCanvas is absent
          const dx0 = Math.round(x0 * outScale);
          const dy0 = Math.round(y0 * outScale);
          const dx1 = Math.round(x1 * outScale);
          const dy1 = Math.round(y1 * outScale);
          const dw = Math.max(1, dx1 - dx0);
          const dh = Math.max(1, dy1 - dy0);
          const outTileW = inW * scale;
          const outPlane = outTileW * (inH * scale);
          for (let dy = 0; dy < dh; dy++) {
            const sy = cropY0 + Math.min(coreH - 1, Math.floor((dy * coreH) / dh));
            for (let dx = 0; dx < dw; dx++) {
              const sx = cropX0 + Math.min(coreW - 1, Math.floor((dx * coreW) / dw));
              const sIdx = sy * outTileW + sx;
              const dIdx = ((dy0 + dy) * outW + (dx0 + dx)) * 4;
              const r = outData[sIdx] * 255.0;
              const g = outData[outPlane + sIdx] * 255.0;
              const b = outData[2 * outPlane + sIdx] * 255.0;
              rawOutBuffer[dIdx] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
              rawOutBuffer[dIdx + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
              rawOutBuffer[dIdx + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
              rawOutBuffer[dIdx + 3] = 255;
            }
          }
        }
      } finally {
        outTensor.dispose();
      }

      const pct = 12 + Math.round((tileNum / totalTiles) * 82);
      postProgress(jobId, {
        stage: "infer",
        percent: pct,
        tileIndex: tileNum,
        totalTiles,
        backend,
        message: `Real-ESRGAN (${backend === "webgpu" ? "WebGPU" : "WASM"}) · Tile ${tileNum} / ${totalTiles}`,
      });
    }
  }

  postProgress(jobId, {
    stage: "encode",
    percent: 96,
    backend,
    message: "Encoding high-quality WebP 4K master...",
  });

  if (canUseOffscreen && typeof offscreen.convertToBlob === "function") {
    const blob = await offscreen.convertToBlob({ type: "image/webp", quality: 0.96 });
    return {
      backend,
      width: outW,
      height: outH,
      blob,
    };
  }

  const finalRgba = canUseOffscreen ? offCtx.getImageData(0, 0, outW, outH).data : rawOutBuffer;
  return {
    backend,
    width: outW,
    height: outH,
    rgbaBuffer: finalRgba.buffer,
  };
}

async function runUpscaleJob(msg) {
  const { jobId, modelId, preferredBackend = "auto", authHeaders, width, height, rgbaBuffer, tileSizeOverride } = msg;
  const rgba = new Uint8ClampedArray(rgbaBuffer);

  const { session, backend } = await getOrCreateSession(jobId, modelId, preferredBackend, authHeaders);

  const initialTile =
    Number(tileSizeOverride) ||
    (backend === "webgpu" ? (modelId === "realesrgan-x4plus" ? 128 : 192) : modelId === "realesrgan-x4plus" ? 64 : 128);

  const attempts = [initialTile];
  if (initialTile > 96) attempts.push(96);
  if (initialTile > 64) attempts.push(64);

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const tile = attempts[i];
    try {
      const result = await runTiledInference({
        jobId,
        session,
        backend,
        rgba,
        width,
        height,
        tileSize: tile,
      });
      if (result.rgbaBuffer) {
        self.postMessage({ type: "complete", jobId, modelId, ...result }, [result.rgbaBuffer]);
      } else {
        self.postMessage({ type: "complete", jobId, modelId, ...result });
      }
      return;
    } catch (err) {
      if (cancelled || (err && err.code === "CANCELLED")) throw err;
      lastErr = err;
      if (i < attempts.length - 1) {
        postProgress(jobId, {
          stage: "retry",
          percent: 12,
          backend,
          message: `Tile memory limit hit at ${tile}px; reducing tile size to ${attempts[i + 1]}px...`,
        });
      }
    }
  }

  const finalErr = new Error(
    (lastErr && lastErr.message) || "Insufficient browser GPU/memory resources for this image."
  );
  finalErr.code = backend === "webgpu" ? "WEBGPU_OOM" : "WASM_OOM";
  finalErr.canFallbackWasm = backend === "webgpu";
  throw finalErr;
}
