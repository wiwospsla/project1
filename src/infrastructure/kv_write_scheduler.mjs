// Coalescing idle-flush write scheduler for large KV entries.
// Only changes *when* a large KV value is flushed to SQLite, never *what* is
// written or read: reads always return the latest pending snapshot immediately,
// active request bursts coalesce repeated writes into the latest value, quiet
// periods flush via an unref'd timer, and stop() flushes synchronously.

import { getLastRequestActivityAt } from './memory_store_sqlite.mjs';

export const DEFAULT_KV_DEFER_IDLE_WINDOW_MS = 400;
export const DEFAULT_KV_DEFER_THRESHOLD_BYTES = 1024 * 1024;
export const DEFAULT_KV_DEFER_RETRY_MS = 250;
export const DEFAULT_KV_DEFER_MAX_RETRIES = 3;

const DEFAULT_DEFER_KEY_PREFIXES = Object.freeze(['rp_quicksave_', 'rp_frame_']);
const DEFAULT_DEFER_EXACT_KEYS = Object.freeze(new Set(['unified_studio_state']));

function isPositiveFinite(value) {
  return Number.isFinite(value) && value >= 0;
}

function cloneJsonValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function defaultIsDeferrableKey(key) {
  const safeKey = String(key);
  if (DEFAULT_DEFER_EXACT_KEYS.has(safeKey)) return true;
  for (let i = 0; i < DEFAULT_DEFER_KEY_PREFIXES.length; i += 1) {
    if (safeKey.startsWith(DEFAULT_DEFER_KEY_PREFIXES[i])) return true;
  }
  return false;
}

/**
 * Create a coalescing write-behind scheduler for large KV entries.
 *
 * Options:
 * - `writeFn(key, obj, rawJson)`: synchronous persistence callback.
 * - `idleWindowMs`: quiet duration after the last request activity before flush (default 400ms).
 * - `deferThresholdBytes`: min serialized UTF-8 byte size to defer (default 1MB; 0 defers all matching keys).
 * - `retryDelayMs`: retry delay after a transient flush failure (default 250ms).
 * - `maxRetries`: max automatic retry attempts before stopping retries and logging error (default 3).
 * - `isDeferrableKey(key)`: key eligibility predicate.
 * - `getLastActivityAt()`: returns epoch ms of most recent HTTP request activity.
 * - `nowFn`, `setTimeoutFn`, `clearTimeoutFn`: injectable clock/timer hooks for tests.
 * - `onError(err, info)`: error reporter; defaults to `console.warn`.
 */
export function createKvWriteScheduler({
  writeFn,
  idleWindowMs = DEFAULT_KV_DEFER_IDLE_WINDOW_MS,
  deferThresholdBytes = DEFAULT_KV_DEFER_THRESHOLD_BYTES,
  retryDelayMs = DEFAULT_KV_DEFER_RETRY_MS,
  maxRetries = DEFAULT_KV_DEFER_MAX_RETRIES,
  isDeferrableKey = defaultIsDeferrableKey,
  getLastActivityAt = getLastRequestActivityAt,
  nowFn = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onError = (err, info) => {
    console.warn(`[KV_WRITE_SCHEDULER_ERROR] key=${info?.key ?? ''} phase=${info?.phase ?? ''}: ${err?.message ?? err}`);
  },
} = {}) {
  if (typeof writeFn !== 'function') {
    throw new TypeError('createKvWriteScheduler requires a writeFn function');
  }
  const safeIdleMs = isPositiveFinite(idleWindowMs) ? Math.trunc(idleWindowMs) : DEFAULT_KV_DEFER_IDLE_WINDOW_MS;
  const safeThresholdBytes = isPositiveFinite(deferThresholdBytes)
    ? Math.trunc(deferThresholdBytes)
    : DEFAULT_KV_DEFER_THRESHOLD_BYTES;
  const safeRetryMs = isPositiveFinite(retryDelayMs) ? Math.trunc(retryDelayMs) : DEFAULT_KV_DEFER_RETRY_MS;
  const safeMaxRetries = isPositiveFinite(maxRetries) ? Math.trunc(maxRetries) : DEFAULT_KV_DEFER_MAX_RETRIES;

  const pending = new Map();
  let timer = null;
  let stopped = false;
  let flushing = false;
  let stats = {
    deferredCount: 0,
    coalescedCount: 0,
    immediateCount: 0,
    flushedCount: 0,
    retryCount: 0,
    errorCount: 0,
  };

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function isActiveWindow(now) {
    const last = Number(getLastActivityAt?.() ?? 0);
    if (!Number.isFinite(last) || last <= 0) return false;
    return now - last < safeIdleMs;
  }

  function remainingIdleMs(now) {
    const last = Number(getLastActivityAt?.() ?? 0);
    if (!Number.isFinite(last) || last <= 0) return 0;
    const elapsed = now - last;
    if (elapsed >= safeIdleMs) return 0;
    return Math.max(1, safeIdleMs - elapsed);
  }

  function scheduleTimer(delayMs) {
    clearTimer();
    if (stopped || pending.size === 0) return;
    timer = setTimeoutFn(() => {
      timer = null;
      onTimerFire();
    }, Math.max(1, Math.trunc(delayMs)));
    timer?.unref?.();
  }

  function persistEntry(key, entry, phase, rethrow = false) {
    try {
      const obj = entry.raw !== undefined ? JSON.parse(entry.raw) : entry.value;
      writeFn(key, obj, entry.raw);
      stats.flushedCount += 1;
      return { ok: true, error: null };
    } catch (error) {
      stats.errorCount += 1;
      onError?.(error, { key, phase, retries: entry.retries, bytes: entry.bytes });
      if (rethrow) throw error;
      return { ok: false, error };
    }
  }

  function onTimerFire() {
    if (stopped || pending.size === 0) return;
    const now = nowFn();
    if (isActiveWindow(now)) {
      scheduleTimer(remainingIdleMs(now));
      return;
    }
    flushInternal('idle', false);
  }

  function flushInternal(phase, rethrowOnError) {
    if (flushing || pending.size === 0) return { flushed: 0, remaining: pending.size, errors: [] };
    flushing = true;
    clearTimer();
    let flushed = 0;
    const errors = [];
    let shouldRetry = false;
    try {
      const keys = [...pending.keys()];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const entry = pending.get(key);
        if (!entry) continue;
        // Remove before write only when succeeding; keep entry intact on failure so data is never lost.
        const res = persistEntry(key, entry, phase, false);
        if (res.ok) {
          // Guard against re-entrant writes during writeFn updating the same key.
          if (pending.get(key) === entry) pending.delete(key);
          flushed += 1;
        } else {
          entry.retries += 1;
          errors.push({ key, error: res.error });
          if (!stopped && entry.retries <= safeMaxRetries) {
            stats.retryCount += 1;
            shouldRetry = true;
          }
        }
      }
    } finally {
      flushing = false;
    }
    if (!stopped && shouldRetry && pending.size > 0) {
      scheduleTimer(safeRetryMs);
    } else if (!stopped && pending.size > 0 && errors.length === 0) {
      scheduleTimer(Math.max(1, remainingIdleMs(nowFn()) || safeIdleMs));
    }
    if (rethrowOnError && errors.length > 0) {
      throw errors[0].error;
    }
    return { flushed, remaining: pending.size, errors };
  }

  /**
   * Attempt to write or defer a KV value.
   * Returns `{ deferred: boolean, bytes: number }`.
   */
  function scheduleWrite(key, obj, opts = {}) {
    const safeKey = String(key);
    const forceImmediate = Boolean(opts.immediate);
    const deferrable = !forceImmediate && !stopped && Boolean(isDeferrableKey(safeKey));
    const raw = obj === undefined ? undefined : JSON.stringify(obj);
    const bytes = raw === undefined ? 0 : Buffer.byteLength(raw, 'utf8');
    const now = nowFn();
    const shouldDefer = deferrable
      && safeIdleMs > 0
      && bytes >= safeThresholdBytes
      && isActiveWindow(now);

    if (!shouldDefer) {
      // Any immediate write supersedes a pending deferred write for the same key.
      pending.delete(safeKey);
      stats.immediateCount += 1;
      writeFn(safeKey, obj, raw);
      return { deferred: false, bytes };
    }

    if (pending.has(safeKey)) stats.coalescedCount += 1;
    pending.set(safeKey, {
      key: safeKey,
      raw,
      value: raw === undefined ? obj : undefined,
      bytes,
      enqueuedAt: now,
      retries: 0,
    });
    stats.deferredCount += 1;
    scheduleTimer(remainingIdleMs(now));
    return { deferred: true, bytes };
  }

  function hasPending(key) {
    return pending.has(String(key));
  }

  /**
   * Read the latest pending value for `key` if buffered.
   * Returns `{ hit: boolean, value: any }`.
   * Returns a fresh clone from `raw` so caller mutations cannot corrupt pending state.
   */
  function getPending(key) {
    const safeKey = String(key);
    if (!pending.has(safeKey)) return { hit: false, value: undefined };
    const entry = pending.get(safeKey);
    const value = entry.raw !== undefined ? JSON.parse(entry.raw) : cloneJsonValue(entry.value);
    return { hit: true, value };
  }

  function clearPending(key) {
    if (key === undefined) {
      pending.clear();
      clearTimer();
      return;
    }
    pending.delete(String(key));
    if (pending.size === 0) clearTimer();
  }

  function flush(phase = 'manual') {
    return flushInternal(phase, false);
  }

  function stop() {
    stopped = true;
    clearTimer();
    return flushInternal('stop', true);
  }

  function getStats() {
    return {
      ...stats,
      pendingCount: pending.size,
      pendingKeys: [...pending.keys()],
      idleWindowMs: safeIdleMs,
      deferThresholdBytes: safeThresholdBytes,
      stopped,
    };
  }

  return {
    scheduleWrite,
    hasPending,
    getPending,
    clearPending,
    flush,
    stop,
    getStats,
  };
}
