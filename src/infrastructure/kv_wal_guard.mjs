// Infrastructure helper for KV raw-value short-circuit caching, shard row diffing,
// and post-backfill WAL TRUNCATE checkpoint retries.
// Does not add KV keys, change external interfaces, or perform schema writes —
// pure derived state and dependency-injected scheduling only.

export const KV_UNCACHED_KEYS = Object.freeze(new Set(['rp_undo_revision']));

/**
 * Determine whether a KV key participates in the raw-value short-circuit cache.
 * Keys like `rp_undo_revision` are never cached or short-circuited.
 */
export function isKvCacheable(key) {
  return !KV_UNCACHED_KEYS.has(String(key));
}

/**
 * Create an in-memory raw-value cache for KV short-circuiting.
 */
export function createKvRawCache() {
  const cache = new Map();
  return {
    get(key) {
      return cache.get(String(key));
    },
    set(key, entry) {
      const safeKey = String(key);
      if (!isKvCacheable(safeKey)) return false;
      cache.set(safeKey, entry);
      return true;
    },
    invalidate(key) {
      if (key === undefined) {
        cache.clear();
        return;
      }
      cache.delete(String(key));
    },
    has(key) {
      return cache.has(String(key));
    },
    get size() {
      return cache.size;
    },
  };
}

/**
 * Pure helper to execute getKv with cache updates and transparent shard joining.
 */
export function readKvWithCache({
  key, fallback, selectKv, isShardHeader, shardKeyFor, joinShards, cache, onWarn,
}) {
  const safeKey = String(key);
  const row = selectKv.get(key);
  if (!row) { cache.invalidate(safeKey); return fallback; }
  const parsed = JSON.parse(row.value);
  if (!isShardHeader(parsed)) {
    const rb = Buffer.byteLength(row.value, 'utf8');
    cache.set(safeKey, { raw: row.value, sharded: false, shardCount: 0, bytes: rb, maxRowBytes: rb });
    return parsed;
  }
  const chunks = [];
  let maxRowBytes = Buffer.byteLength(row.value, 'utf8');
  for (let i = 0; i < parsed.count; i += 1) {
    const part = selectKv.get(shardKeyFor(key, i));
    if (!part) {
      cache.invalidate(safeKey);
      onWarn?.(`[KV_SHARD_CORRUPT] key=${safeKey} missing=${i}`);
      return fallback;
    }
    const pb = Buffer.byteLength(part.value, 'utf8');
    if (pb > maxRowBytes) maxRowBytes = pb;
    chunks.push(part.value);
  }
  const joined = joinShards(parsed, chunks);
  if (!joined.ok) {
    cache.invalidate(safeKey);
    onWarn?.(`[KV_SHARD_CORRUPT] key=${safeKey} code=${joined.code}`);
    return fallback;
  }
  cache.set(safeKey, {
    raw: joined.rawJson, sharded: true, shardCount: parsed.count, bytes: parsed.bytes, maxRowBytes,
  });
  return JSON.parse(joined.rawJson);
}

/**
 * Pure helper to write a KV value with raw-value short-circuiting and shard row diffing.
 * Returns `{ bytes, isSharded, shardCount, maxRowBytes, wrote }`.
 */
export function writeKvWithGuard({
  key, raw, selectKv, selectKvShardRows, upsertKv, deleteKv,
  shardKeyPrefix, shardValue, thresholdBytes, chunkBytes, cache,
}) {
  const safeKey = String(key);
  const bytes = raw === undefined ? 0 : Buffer.byteLength(raw, 'utf8');
  const cacheable = isKvCacheable(safeKey) && raw !== undefined;
  const cached = cacheable ? cache.get(safeKey) : undefined;
  if (cached && cached.raw === raw) {
    return {
      bytes,
      isSharded: cached.sharded,
      shardCount: cached.shardCount,
      maxRowBytes: cached.maxRowBytes,
      wrote: false,
    };
  }
  const prefix = shardKeyPrefix(safeKey);
  const plan = raw === undefined
    ? { sharded: false, rows: [{ key: safeKey, value: raw }], header: null }
    : shardValue(raw, { key: safeKey, thresholdBytes, chunkBytes });
  const isSharded = plan.sharded;
  const shardCount = isSharded ? plan.header.count : 0;
  const rangeEnd = `${prefix.slice(0, -1)};`;
  const existingShardRows = new Map(
    selectKvShardRows.all(prefix, rangeEnd).map((r) => [r.key, r.value]),
  );
  const diff = diffKvShardRows(plan, selectKv.get(safeKey)?.value, existingShardRows);
  for (const w of diff.writes) upsertKv.run(w.key, w.value);
  for (const oldKey of diff.deletes) deleteKv.run(oldKey);
  if (cacheable) {
    cache.set(safeKey, { raw, sharded: isSharded, shardCount, bytes, maxRowBytes: diff.maxRowBytes });
  } else {
    cache.invalidate(safeKey);
  }
  return {
    bytes,
    isSharded,
    shardCount,
    maxRowBytes: diff.maxRowBytes,
    wrote: diff.writes.length > 0 || diff.deletes.length > 0,
  };
}

/**
 * Pure diff between planned KV/shard rows and existing SQLite row values.
 * Returns `{ writes, deletes, maxRowBytes }`.
 */
export function diffKvShardRows(plan, existingHeaderValue, existingShardRows) {
  const rows = Array.isArray(plan?.rows) ? plan.rows : [];
  const isSharded = Boolean(plan?.sharded);
  const newShardKeys = new Set(isSharded ? rows.slice(1).map((r) => r.key) : []);
  const shardMap = existingShardRows instanceof Map
    ? existingShardRows
    : new Map(Object.entries(existingShardRows || {}));
  const writes = [];
  const deletes = [];
  let maxRowBytes = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const prevVal = i === 0 ? existingHeaderValue : shardMap.get(r.key);
    if (prevVal !== r.value) {
      writes.push({ key: r.key, value: r.value });
    }
    const rb = r.value === undefined ? 0 : Buffer.byteLength(r.value, 'utf8');
    if (rb > maxRowBytes) maxRowBytes = rb;
  }

  for (const oldKey of shardMap.keys()) {
    if (!newShardKeys.has(oldKey)) {
      deletes.push(oldKey);
    }
  }

  return { writes, deletes, maxRowBytes };
}

/**
 * Factory for the post-backfill WAL TRUNCATE checkpoint scheduler.
 * Runs immediately with reason `post_backfill` and retries up to `maxRetries`
 * times with exponential backoff (default 200ms, 400ms) while busy or over
 * threshold. Timers are `.unref()`'d and cleanly cancelled via `clear()`.
 */
export function createPostBackfillCheckpointScheduler({
  runCheckpoint,
  needsRetry,
  isStopped = () => false,
  isMemory = () => false,
  onResult = () => {},
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  maxRetries = 2,
  baseDelayMs = 200,
} = {}) {
  let timer = null;
  let retries = 0;

  function clear() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  }

  function schedule() {
    if (isStopped() || isMemory()) return;
    clear();
    retries = 0;
    const attempt = (reason) => {
      if (isStopped()) return;
      const res = runCheckpoint(reason);
      if (res) onResult(res);
      if (needsRetry(res) && retries < maxRetries) {
        const delayMs = baseDelayMs * (2 ** retries++);
        timer = setTimeoutFn(() => {
          timer = null;
          attempt(`post_backfill_retry_${retries}`);
        }, delayMs);
        timer?.unref?.();
      }
    };
    attempt('post_backfill');
  }

  return { schedule, clear };
}
