// Main-thread controller for Worker-offloaded memory recall indexing and scoring.
// Mirrors the local_embedder_node.mjs worker_threads pattern: lazy single worker,
// request-id correlation, unref/dispose, configurable timeout termination & fast degraded fallback.
// Keeps MiniSearch + Orama index building and scoring strictly off the main Node.js event loop.

import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { canViewEntry } from '../core/life.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MEMORY_RECALL_WORKER_PATH = resolve(MODULE_DIR, 'memory_recall_worker.mjs');
export const DEFAULT_MEMORY_RECALL_TIMEOUT_MS = 15000;
export const DEFAULT_MEMORY_RECALL_CACHE_LIMIT = 8;
export const DEFAULT_MEMORY_RECALL_MAX_ENTRIES = 6000;
export const DEFAULT_REBUILD_BACKOFF_MS = 250;
export const FALLBACK_LEXICAL_SCAN_CAP = 500;

let cachedController = null;

function parsePositiveInt(raw, fallback, max = Infinity) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

export function resolveMemoryRecallTimeoutMs(timeoutMs) {
  if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) return Math.min(timeoutMs, 60000);
  return parsePositiveInt(process.env.P1_MEMORY_RECALL_TIMEOUT_MS, DEFAULT_MEMORY_RECALL_TIMEOUT_MS, 60000);
}

export function resolveMemoryRecallCacheLimit(cacheLimit) {
  if (Number.isSafeInteger(cacheLimit) && cacheLimit > 0) return Math.min(cacheLimit, 64);
  return parsePositiveInt(process.env.P1_MEMORY_RECALL_CACHE_LIMIT, DEFAULT_MEMORY_RECALL_CACHE_LIMIT, 64);
}

export function resolveMemoryRecallMaxEntries(maxEntries) {
  if (Number.isSafeInteger(maxEntries) && maxEntries > 0) return Math.min(maxEntries, 50000);
  return parsePositiveInt(process.env.P1_MEMORY_RECALL_MAX_ENTRIES, DEFAULT_MEMORY_RECALL_MAX_ENTRIES, 50000);
}

function makeTypedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/**
 * Computes a fast deterministic content fingerprint for a list of memory entries.
 * Used as part of the worker-side index cache key (actorId + viewer + preset + contentHash).
 */
export function computeMemoryEntriesHash(entries, preset = '') {
  const h = createHash('sha256');
  h.update(String(preset || ''));
  h.update('\n');
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e) continue;
    h.update(String(e.id || ''));
    h.update('|');
    h.update(String(e.text || ''));
    h.update('|');
    h.update(String(e.kind || ''));
    h.update('|');
    h.update(String(e.sceneName || ''));
    h.update('|');
    h.update(String(e.branch || ''));
    h.update('|');
    h.update(String(e.witness || ''));
    h.update('|');
    h.update(String(e.visibility || ''));
    h.update('|');
    h.update(e.private ? '1' : '0');
    h.update('|');
    h.update(Array.isArray(e.tags) ? e.tags.join(',') : '');
    h.update('\n');
  }
  return h.digest('hex');
}

function buildEntryHaystack(e) {
  const tags = Array.isArray(e?.tags) ? e.tags.join(' ') : '';
  return `${e?.text || ''} ${e?.kind || ''} ${e?.sceneName || ''} ${e?.branch || ''} ${e?.witness || ''} ${tags}`
    .toLowerCase();
}

/**
 * Ultra-light degraded fallback executed only if the recall worker times out or crashes.
 * Scans at most FALLBACK_LEXICAL_SCAN_CAP newest visible entries with plain substring matching
 * so the HTTP request always returns promptly without blocking the event loop.
 */
export function buildDegradedMemoryRecallResult(entries, queryOpts = {}, reason = 'memory_recall_timeout') {
  const viewer = String(queryOpts.viewer || 'self');
  const branch = String(queryOpts.branch || '');
  const witness = String(queryOpts.witness || '');
  const kind = String(queryOpts.kind || '');
  const excludeKinds = Array.isArray(queryOpts.excludeKinds)
    ? new Set(queryOpts.excludeKinds.map((k) => String(k || '')).filter(Boolean))
    : null;
  const qRaw = String(queryOpts.q || queryOpts.query || '').trim();
  const qLower = qRaw.toLowerCase();
  const order = queryOpts.order === 'asc' ? 'asc' : 'desc';
  const limit = parsePositiveInt(queryOpts.limit, 50, 500);
  const rawOffset = Number(queryOpts.offset);
  const rawPage = Number(queryOpts.page);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0
    ? rawOffset
    : (Number.isSafeInteger(rawPage) && rawPage > 0 ? (rawPage - 1) * limit : 0);

  const list = Array.isArray(entries) ? entries : [];
  const startIdx = Math.max(0, list.length - FALLBACK_LEXICAL_SCAN_CAP);
  const matched = [];
  for (let i = startIdx; i < list.length; i += 1) {
    const e = list[i];
    if (!e || !e.text || !canViewEntry(e, viewer)) continue;
    if (branch && e.branch !== branch) continue;
    if (witness && e.witness !== witness) continue;
    if (kind && e.kind !== kind) continue;
    if (excludeKinds && excludeKinds.has(String(e.kind || ''))) continue;
    if (qLower && !buildEntryHaystack(e).includes(qLower)) continue;
    matched.push(e);
  }
  if (order === 'desc') matched.reverse();

  const total = matched.length;
  const items = matched.slice(offset, offset + limit);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  const safeReason = String(reason || 'memory_recall_timeout').slice(0, 120);

  return {
    engine: 'fallback',
    hybrid: false,
    routes: {
      lexical: { engine: 'fallback', hits: qLower ? total : 0 },
      vector: { engine: null, hits: 0 },
    },
    items,
    total,
    offset,
    limit,
    page,
    totalPages,
    hasMore: nextOffset !== null,
    nextOffset,
    embedProvider: {
      id: 'local_hash',
      version: '1.0.0',
      degraded: true,
      reason: safeReason,
    },
    embedCandidates: 0,
    embedBudgetMs: parsePositiveInt(queryOpts.embedBudgetMs, 3000, 60000),
    degraded: true,
    reason: safeReason,
  };
}

/**
 * Creates a Worker-backed memory recall controller with timeout termination,
 * automatic worker recreation after termination/crash, and optional test hooks.
 */
export function createMemoryRecallWorker({
  workerPath = DEFAULT_MEMORY_RECALL_WORKER_PATH,
  workerFactory = null,
  timeoutMs = undefined,
  cacheLimit = undefined,
  maxEntries = undefined,
  rebuildBackoffMs = DEFAULT_REBUILD_BACKOFF_MS,
  onWorkerCall = null,
} = {}) {
  let worker = null;
  let nextReqId = 1;
  let disposed = false;
  let workerCalls = 0;
  let timeouts = 0;
  let terminations = 0;
  let backoffUntilMs = 0;
  let backoffRejects = 0;
  let warmupPromise = null;
  const pending = new Map();

  const effectiveBackoffMs = Number.isFinite(rebuildBackoffMs) && rebuildBackoffMs >= 0
    ? Math.floor(rebuildBackoffMs)
    : DEFAULT_REBUILD_BACKOFF_MS;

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

  function settlePending(id, kind, value, w) {
    const entry = pending.get(id);
    if (!entry || entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (pending.size === 0 && typeof w?.unref === 'function') w.unref();
    if (kind === 'resolve') entry.resolve(value);
    else entry.reject(value);
    return true;
  }

  let terminationPromise = null;

  function terminateWorker({ applyBackoff = false } = {}) {
    const w = worker;
    worker = null;
    if (applyBackoff && effectiveBackoffMs > 0) {
      backoffUntilMs = Date.now() + effectiveBackoffMs;
    }
    if (!w) return terminationPromise;
    terminations += 1;
    try {
      w.removeAllListeners?.();
    } catch {
      // ignore cleanup errors
    }
    try {
      const res = w.terminate?.();
      if (res && typeof res.then === 'function') {
        const safe = res.then(() => undefined, () => undefined);
        terminationPromise = safe;
        return safe;
      }
    } catch {
      // ignore termination errors
    }
    return terminationPromise;
  }

  function ensureWorker() {
    if (disposed) {
      throw makeTypedError('MEMORY_RECALL_DISPOSED', 'memory_recall_disposed');
    }
    if (worker) return worker;
    if (backoffUntilMs > 0 && Date.now() < backoffUntilMs) {
      backoffRejects += 1;
      throw makeTypedError('MEMORY_RECALL_REBUILD_BACKOFF', 'memory_recall_rebuild_backoff');
    }
    const w = typeof workerFactory === 'function'
      ? workerFactory({ workerPath })
      : new Worker(workerPath);
    if (typeof w.unref === 'function') w.unref();

    w.on('message', (msg) => {
      if (msg?.error) {
        settlePending(
          msg?.id,
          'reject',
          makeTypedError(msg.error.code || 'MEMORY_RECALL_ERROR', msg.error.message || 'memory_recall_error'),
          w,
        );
        return;
      }
      if (!msg?.result || typeof msg.result !== 'object') {
        settlePending(
          msg?.id,
          'reject',
          makeTypedError('MEMORY_RECALL_INVALID_RESPONSE', 'memory_recall_missing_result'),
          w,
        );
        return;
      }
      settlePending(msg?.id, 'resolve', msg.result, w);
    });

    w.on('messageerror', (err) => {
      if (worker === w) {
        worker = null;
        if (effectiveBackoffMs > 0) backoffUntilMs = Date.now() + effectiveBackoffMs;
      }
      rejectAllPending(makeTypedError(err?.code || 'MEMORY_RECALL_MESSAGE_ERROR', err?.message || String(err)));
      try {
        const res = w.terminate?.();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {
        // ignore termination errors
      }
    });

    w.on('error', (err) => {
      if (worker === w) {
        worker = null;
        if (effectiveBackoffMs > 0) backoffUntilMs = Date.now() + effectiveBackoffMs;
      }
      rejectAllPending(makeTypedError(err?.code || 'MEMORY_RECALL_WORKER_ERROR', err?.message || String(err)));
    });

    w.on('exit', (code) => {
      if (worker === w) {
        worker = null;
        if (pending.size > 0 && effectiveBackoffMs > 0) {
          backoffUntilMs = Date.now() + effectiveBackoffMs;
        }
      }
      if (pending.size > 0) {
        rejectAllPending(makeTypedError('MEMORY_RECALL_WORKER_EXIT', `memory_recall_worker_exited:${code}`));
      }
    });

    worker = w;
    return w;
  }

  function dispatch(payload, effectiveTimeoutMs) {
    return new Promise((resolveReq, rejectReq) => {
      let w;
      try {
        w = ensureWorker();
      } catch (err) {
        rejectReq(err);
        return;
      }
      const id = nextReqId;
      nextReqId += 1;
      workerCalls += 1;
      if (typeof onWorkerCall === 'function') {
        onWorkerCall({ id, op: payload.op || 'recall', totalCalls: workerCalls });
      }

      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        timeouts += 1;
        const err = makeTypedError('MEMORY_RECALL_TIMEOUT', 'memory_recall_timeout');
        settlePending(id, 'reject', err, w);
        // Apply rebuild backoff so immediately subsequent requests degrade fast
        // instead of thrashing worker spawn/terminate/GC on the main thread.
        terminateWorker({ applyBackoff: true });
        rejectAllPending(err);
      }, effectiveTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer, settled: false });
      try {
        w.postMessage({ ...payload, id });
      } catch (err) {
        settlePending(
          id,
          'reject',
          makeTypedError(err?.code || 'MEMORY_RECALL_POST_FAILED', err?.message || String(err)),
          w,
        );
      }
    });
  }

  async function recall(payload, callOpts = {}) {
    const effectiveTimeoutMs = resolveMemoryRecallTimeoutMs(callOpts.timeoutMs ?? timeoutMs);
    const effectiveCacheLimit = resolveMemoryRecallCacheLimit(callOpts.cacheLimit ?? cacheLimit);
    const effectiveMaxEntries = resolveMemoryRecallMaxEntries(callOpts.maxEntries ?? maxEntries ?? payload?.maxEntries);
    const entries = Array.isArray(payload?.entries) ? payload.entries : [];
    const deadlineMs = Date.now() + effectiveTimeoutMs;
    try {
      return await dispatch({
        ...payload,
        cacheLimit: effectiveCacheLimit,
        maxEntries: effectiveMaxEntries,
        deadlineMs,
      }, effectiveTimeoutMs);
    } catch (err) {
      if (err?.code === 'MEMORY_RECALL_ACTOR_NOT_FOUND') throw err;
      const isTimeout = err?.code === 'MEMORY_RECALL_TIMEOUT';
      const reason = isTimeout
        ? 'memory_recall_timeout'
        : String(err?.message || err?.code || 'memory_recall_error').slice(0, 120);
      return buildDegradedMemoryRecallResult(entries, payload, reason);
    }
  }

  function warmup(warmupOpts = {}) {
    if (disposed) return Promise.resolve({ ok: false, reason: 'memory_recall_disposed' });
    const effectiveTimeoutMs = resolveMemoryRecallTimeoutMs(warmupOpts.timeoutMs ?? 20000);
    const effectiveCacheLimit = resolveMemoryRecallCacheLimit(warmupOpts.cacheLimit ?? cacheLimit);
    const effectiveMaxEntries = resolveMemoryRecallMaxEntries(warmupOpts.maxEntries ?? maxEntries);
    const p = dispatch({
      op: 'warmup',
      dbPath: warmupOpts.dbPath || '',
      actorId: warmupOpts.actorId || '',
      viewer: warmupOpts.viewer || 'self',
      maxEntries: effectiveMaxEntries,
      cacheLimit: effectiveCacheLimit,
      localEmbedderDir: warmupOpts.localEmbedderDir || '',
      localModelDir: warmupOpts.localModelDir || '',
      localEmbedCacheDir: warmupOpts.localEmbedCacheDir,
      disableLocalEmbed: Boolean(warmupOpts.disableLocalEmbed),
    }, effectiveTimeoutMs)
      .catch((err) => ({ ok: false, warmed: false, reason: String(err?.message || err?.code || 'warmup_failed') }));
    warmupPromise = p;
    return p;
  }

  async function resetCache() {
    if (!worker) return { ok: true };
    try {
      return await dispatch({ op: 'reset_cache' }, 2000);
    } catch {
      return { ok: false };
    }
  }

  async function getWorkerStats() {
    if (!worker) return null;
    try {
      return await dispatch({ op: 'get_stats' }, 2000);
    } catch {
      return null;
    }
  }

  function dispose() {
    disposed = true;
    warmupPromise = null;
    rejectAllPending(makeTypedError('MEMORY_RECALL_DISPOSED', 'memory_recall_disposed'));
    return terminateWorker({ applyBackoff: false });
  }

  function getStats() {
    return {
      workerCalls,
      timeouts,
      terminations,
      backoffRejects,
      inBackoff: backoffUntilMs > 0 && Date.now() < backoffUntilMs,
      pendingCount: pending.size,
      hasWorker: Boolean(worker),
    };
  }

  return {
    recall,
    warmup,
    waitForWarmup: () => warmupPromise || Promise.resolve(null),
    resetCache,
    getWorkerStats,
    dispose,
    getStats,
  };
}

export function getSharedMemoryRecallWorker() {
  if (!cachedController) {
    cachedController = createMemoryRecallWorker();
  }
  return cachedController;
}

export function resetMemoryRecallWorker() {
  if (cachedController) {
    try {
      cachedController.dispose();
    } catch {
      // ignore dispose errors during cleanup
    }
  }
  cachedController = null;
}

/**
 * Creates a small lifecycle handle that schedules a non-blocking background warmup
 * for the shared memory recall worker after server listen and cleans it up on stop.
 */
export function createMemoryRecallWarmupHandle(dbPath, { delayMs = 50, enabledByDefault = true } = {}) {
  let timer = null;
  let promise = null;
  let started = false;
  return {
    schedule() {
      const env = process.env.P1_MEMORY_RECALL_PREWARM;
      const shouldRun = env === '1' || (env !== '0' && enabledByDefault);
      if (!shouldRun || !dbPath || dbPath === ':memory:') return;
      timer = setTimeout(() => {
        timer = null;
        try {
          started = true;
          promise = getSharedMemoryRecallWorker().warmup({ dbPath }).catch(() => null);
        } catch {
          started = false;
          promise = null;
        }
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    wait: () => promise || Promise.resolve(null),
    cleanup() {
      if (timer) { clearTimeout(timer); timer = null; }
      const hadStarted = started;
      const pendingWarmup = promise;
      started = false;
      promise = null;
      if (!hadStarted) return null;
      const ctrl = cachedController;
      cachedController = null;
      let term = null;
      try { term = ctrl?.dispose?.() || null; } catch { /* ignore */ }
      if (term) {
        return Promise.race([term, new Promise((r) => { const t = setTimeout(r, 800); t.unref?.(); })]);
      }
      return pendingWarmup
        ? Promise.race([pendingWarmup, new Promise((r) => { const t = setTimeout(r, 200); t.unref?.(); })])
        : Promise.resolve(null);
    },
  };
}
