// Node.js offline runtime loader for the bge-small-zh-v1.5 ONNX embedder.
// Offloads all onnxruntime-web WASM loading and inference to a worker_threads Worker
// so the main Node.js event loop stays responsive under concurrent HTTP traffic.
// Provides batch chunking, timeout termination/recreation, and SHA-256 disk caching.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  checkVendorFiles,
} from '../core/local_embedder.mjs';

export { LOCAL_EMBED_DIM, LOCAL_EMBED_MODEL };

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_VENDOR_DIR = resolve(MODULE_DIR, '../core/vendor/local_embedder');
export const DEFAULT_MODEL_DIR = resolve(MODULE_DIR, '../../data/models/bge-small-zh-v1.5');
export const DEFAULT_CACHE_DIR = resolve(MODULE_DIR, '../../data/cache/local_embed');
export const DEFAULT_WORKER_PATH = resolve(MODULE_DIR, 'local_embedder_worker.mjs');
export const LEGACY_VENDOR_MODEL_DIR = resolve(DEFAULT_VENDOR_DIR, 'bge-small-zh-v1.5');

export const DEFAULT_MAX_BATCH = 32;
export const DEFAULT_TIMEOUT_MS = 8000;

let cachedInstance = null;
let cachedKey = '';

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function resolveLocalModelDir(modelDir, vendorDir = DEFAULT_VENDOR_DIR) {
  if (modelDir) return resolve(modelDir);
  const envDir = (process.env.P1_LOCAL_MODEL_DIR || '').trim();
  if (envDir) return resolve(envDir);
  if (existsSync(DEFAULT_MODEL_DIR)) return DEFAULT_MODEL_DIR;
  const legacyDir = resolve(vendorDir, 'bge-small-zh-v1.5');
  if (existsSync(legacyDir)) return legacyDir;
  return DEFAULT_MODEL_DIR;
}

export function resolveLocalEmbedCacheDir(cacheDir) {
  if (cacheDir === false) return '';
  if (typeof cacheDir === 'string' && cacheDir.trim()) return resolve(cacheDir.trim());
  const envDir = (process.env.P1_LOCAL_EMBED_CACHE_DIR || '').trim();
  if (envDir) return resolve(envDir);
  return DEFAULT_CACHE_DIR;
}

export function resolveMaxBatch(maxBatch) {
  if (Number.isSafeInteger(maxBatch) && maxBatch > 0) return maxBatch;
  return parsePositiveInt(process.env.P1_LOCAL_EMBED_MAX_BATCH, DEFAULT_MAX_BATCH);
}

export function resolveTimeoutMs(timeoutMs) {
  if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return parsePositiveInt(process.env.P1_LOCAL_EMBED_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
}

export function computeEmbedCacheKey(modelId, text) {
  return createHash('sha256').update(`${modelId}|${String(text ?? '')}`).digest('hex');
}

function readDiskCache(cacheDir, key) {
  if (!cacheDir) return null;
  const filePath = join(cacheDir, `${key}.json`);
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (Array.isArray(raw) && raw.length === LOCAL_EMBED_DIM) return raw;
    if (Array.isArray(raw?.vector) && raw.vector.length === LOCAL_EMBED_DIM) return raw.vector;
  } catch {
    return null;
  }
  return null;
}

function writeDiskCache(cacheDir, key, vector) {
  if (!cacheDir || !Array.isArray(vector) || vector.length !== LOCAL_EMBED_DIM) return;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const filePath = join(cacheDir, `${key}.json`);
    writeFileSync(filePath, JSON.stringify(vector), 'utf8');
  } catch {
    // Cache writes are best-effort and must never break embedding calls.
  }
}

function makeTypedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * Synchronously checks whether every required local runtime and model file exists on disk.
 * Performs no network IO and does not load WASM or ONNX weights.
 */
export function isLocalEmbedderAvailable(vendorDir = DEFAULT_VENDOR_DIR, modelDir) {
  const resolvedVendor = resolve(vendorDir || DEFAULT_VENDOR_DIR);
  const resolvedModel = resolveLocalModelDir(modelDir, resolvedVendor);
  return checkVendorFiles((p) => existsSync(p), resolvedVendor, resolvedModel);
}

/**
 * Creates a Worker-backed local embedder controller.
 * Supports optional hooks (workerFactory / workerPath / onWorkerCall / cacheDir / timeoutMs / maxBatch)
 * for deterministic testing while keeping production calls strictly off the main thread.
 */
function createWorkerEmbedder({
  vendorDir,
  modelDir,
  cacheDir,
  workerPath = DEFAULT_WORKER_PATH,
  workerFactory = null,
  maxBatch,
  timeoutMs,
  onWorkerCall = null,
}) {
  let worker = null;
  let nextReqId = 1;
  let disposed = false;
  let workerCalls = 0;
  let cacheHits = 0;
  const pending = new Map();
  const memCache = new Map();

  function rejectAllPending(err) {
    const entries = [...pending.entries()];
    pending.clear();
    for (const [, entry] of entries) {
      clearTimeout(entry.timer);
      if (entry.settled) continue;
      entry.settled = true;
      entry.reject(err);
    }
  }

  function settlePending(id, kind, value) {
    const entry = pending.get(id);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (kind === 'resolve') entry.resolve(value);
    else entry.reject(value);
    return true;
  }

  function terminateWorker() {
    const w = worker;
    worker = null;
    if (!w) return;
    try {
      w.removeAllListeners?.();
    } catch {
      // ignore listener cleanup errors
    }
    try {
      const res = w.terminate?.();
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch {
      // ignore termination errors
    }
  }

  function ensureWorker() {
    if (disposed) {
      throw makeTypedError('LOCAL_EMBED_DISPOSED', 'local_embedder_disposed');
    }
    if (worker) return worker;
    const w = typeof workerFactory === 'function'
      ? workerFactory({ vendorDir, modelDir, workerPath })
      : new Worker(workerPath, { workerData: { vendorDir, modelDir } });
    if (typeof w.unref === 'function') w.unref();

    w.on('message', (msg) => {
      if (msg?.error) {
        settlePending(
          msg?.id,
          'reject',
          makeTypedError(msg.error.code || 'LOCAL_EMBED_ERROR', msg.error.message || 'local_embed_error'),
        );
        return;
      }
      if (!Array.isArray(msg?.vectors)) {
        settlePending(
          msg?.id,
          'reject',
          makeTypedError('LOCAL_EMBED_INVALID_RESPONSE', 'local_embed_missing_vectors'),
        );
        return;
      }
      settlePending(msg?.id, 'resolve', msg.vectors);
    });

    w.on('messageerror', (err) => {
      if (worker === w) worker = null;
      rejectAllPending(makeTypedError(err?.code || 'LOCAL_EMBED_MESSAGE_ERROR', err?.message || String(err)));
      try {
        const res = w.terminate?.();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {
        // ignore termination errors
      }
    });

    w.on('error', (err) => {
      if (worker === w) worker = null;
      rejectAllPending(makeTypedError(err?.code || 'LOCAL_EMBED_WORKER_ERROR', err?.message || String(err)));
    });

    w.on('exit', (code) => {
      if (worker === w) worker = null;
      if (pending.size > 0) {
        rejectAllPending(makeTypedError('LOCAL_EMBED_WORKER_EXIT', `local_embed_worker_exited:${code}`));
      }
    });

    worker = w;
    return w;
  }

  function dispatchBatch(texts, effectiveTimeoutMs) {
    return new Promise((resolveBatch, rejectBatch) => {
      let w;
      try {
        w = ensureWorker();
      } catch (err) {
        rejectBatch(err);
        return;
      }
      const id = nextReqId;
      nextReqId += 1;
      workerCalls += 1;
      if (typeof onWorkerCall === 'function') onWorkerCall({ id, count: texts.length, totalCalls: workerCalls });

      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        const err = makeTypedError('LOCAL_EMBED_TIMEOUT', `local_embed_timeout_after_${effectiveTimeoutMs}ms`);
        settlePending(id, 'reject', err);
        terminateWorker();
        rejectAllPending(err);
      }, effectiveTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      pending.set(id, { resolve: resolveBatch, reject: rejectBatch, timer, settled: false });
      try {
        w.postMessage({ id, texts, vendorDir, modelDir });
      } catch (err) {
        settlePending(id, 'reject', makeTypedError(err?.code || 'LOCAL_EMBED_POST_FAILED', err?.message || String(err)));
      }
    });
  }

  async function embedMany(texts, callOpts = {}) {
    const list = Array.isArray(texts) ? texts : [texts];
    if (!list.length) return [];

    const effectiveMaxBatch = resolveMaxBatch(callOpts.maxBatch ?? maxBatch);
    const effectiveTimeoutMs = resolveTimeoutMs(callOpts.timeoutMs ?? timeoutMs);
    const deadlineMs = callOpts.deadlineMs;
    const out = new Array(list.length);
    const missIndices = [];
    const missTexts = [];
    const missKeys = [];

    for (let i = 0; i < list.length; i += 1) {
      const clean = String(list[i] ?? '').trim();
      if (!clean) {
        out[i] = new Array(LOCAL_EMBED_DIM).fill(0);
        continue;
      }
      const key = computeEmbedCacheKey(LOCAL_EMBED_MODEL, clean);
      if (memCache.has(key)) {
        out[i] = memCache.get(key);
        cacheHits += 1;
        continue;
      }
      const diskVec = readDiskCache(cacheDir, key);
      if (diskVec) {
        memCache.set(key, diskVec);
        out[i] = diskVec;
        cacheHits += 1;
        continue;
      }
      missIndices.push(i);
      missTexts.push(clean);
      missKeys.push(key);
    }

    if (!missTexts.length) return out;

    const status = isLocalEmbedderAvailable(vendorDir, modelDir);
    if (!status.available) {
      throw makeTypedError('LOCAL_EMBED_UNAVAILABLE', status.reason || 'local_embedder_unavailable');
    }

    for (let start = 0; start < missTexts.length; start += effectiveMaxBatch) {
      let chunkTimeout = effectiveTimeoutMs;
      if (Number.isFinite(deadlineMs)) {
        const remaining = Math.floor(deadlineMs - Date.now());
        if (remaining <= 0) {
          throw makeTypedError('LOCAL_EMBED_TIMEOUT', 'local_embed_budget_exhausted');
        }
        chunkTimeout = Math.min(chunkTimeout, remaining);
      }
      const sliceTexts = missTexts.slice(start, start + effectiveMaxBatch);
      const sliceKeys = missKeys.slice(start, start + effectiveMaxBatch);
      const sliceIdx = missIndices.slice(start, start + effectiveMaxBatch);
      const vectors = await dispatchBatch(sliceTexts, chunkTimeout);
      if (vectors.length !== sliceTexts.length) {
        throw makeTypedError('LOCAL_EMBED_INVALID_RESPONSE', 'local_embed_vector_count_mismatch');
      }
      for (let j = 0; j < vectors.length; j += 1) {
        const vec = vectors[j];
        if (!Array.isArray(vec) || vec.length !== LOCAL_EMBED_DIM) {
          throw makeTypedError('LOCAL_EMBED_DIM_MISMATCH', `local_embed_dim_mismatch:${vec?.length ?? 0}!=${LOCAL_EMBED_DIM}`);
        }
        memCache.set(sliceKeys[j], vec);
        writeDiskCache(cacheDir, sliceKeys[j], vec);
        out[sliceIdx[j]] = vec;
      }
    }

    return out;
  }

  async function embed(text, callOpts = {}) {
    const vectors = await embedMany([text], callOpts);
    return vectors[0];
  }

  function dispose() {
    disposed = true;
    rejectAllPending(makeTypedError('LOCAL_EMBED_DISPOSED', 'local_embedder_disposed'));
    terminateWorker();
  }

  function getStats() {
    return {
      workerCalls,
      cacheHits,
      memCacheSize: memCache.size,
      pendingCount: pending.size,
      hasWorker: Boolean(worker),
    };
  }

  return {
    dim: LOCAL_EMBED_DIM,
    model: LOCAL_EMBED_MODEL,
    cacheDir,
    embed,
    embedMany,
    dispose,
    getStats,
  };
}

/**
 * Lazily initializes and caches the Worker-backed offline ONNX embedder.
 * Does NOT load WASM or model weights on the main thread.
 */
export async function createLocalEmbedder(options = {}) {
  const vendorDir = resolve(options.vendorDir || DEFAULT_VENDOR_DIR);
  const modelDir = resolveLocalModelDir(options.modelDir, vendorDir);
  const cacheDir = resolveLocalEmbedCacheDir(options.cacheDir);
  const hasCustomOverrides = Boolean(
    options.vendorDir
    || options.modelDir
    || options.cacheDir !== undefined
    || options.workerFactory
    || options.workerPath
    || options.maxBatch !== undefined
    || options.timeoutMs !== undefined
    || options.onWorkerCall
    || options.cache === false
  );
  const key = `${vendorDir}|${modelDir}|${cacheDir}`;
  if (!hasCustomOverrides && cachedInstance && cachedKey === key) {
    return cachedInstance;
  }

  const status = isLocalEmbedderAvailable(vendorDir, modelDir);
  if (!status.available) {
    throw makeTypedError('LOCAL_EMBED_UNAVAILABLE', status.reason || 'local_embedder_unavailable');
  }

  const instance = createWorkerEmbedder({
    vendorDir,
    modelDir,
    cacheDir,
    workerPath: options.workerPath || DEFAULT_WORKER_PATH,
    workerFactory: options.workerFactory || null,
    maxBatch: options.maxBatch,
    timeoutMs: options.timeoutMs,
    onWorkerCall: options.onWorkerCall || null,
  });

  if (!hasCustomOverrides) {
    cachedInstance = instance;
    cachedKey = key;
  }
  return instance;
}

/**
 * Convenience helper to embed one or more texts using the cached Worker-backed local embedder.
 */
export async function embedLocal(texts, options = {}) {
  const embedder = await createLocalEmbedder(options);
  if (Array.isArray(texts)) return embedder.embedMany(texts, options);
  return embedder.embed(texts, options);
}

/**
 * Dispose and reset the in-process cached embedder instance (used in tests and shutdown).
 */
export function resetLocalEmbedderCache() {
  if (cachedInstance) {
    try {
      cachedInstance.dispose();
    } catch {
      // ignore dispose errors during cleanup
    }
  }
  cachedInstance = null;
  cachedKey = '';
}
