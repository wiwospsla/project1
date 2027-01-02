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
 * Create an in-memory raw-value and per-shard value cache for KV short-circuiting.
 * `getShardHashes`/`setShardHashes` remain the public map accessors, storing the
 * exact last-committed string per shard key so diffing uses O(1) length check +
 * direct string equality instead of hashing every shard.
 */
export function createKvRawCache() {
  const cache = new Map();
  const shardValues = new Map();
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
    getShardHashes(key) {
      const safeKey = String(key);
      if (!isKvCacheable(safeKey)) return undefined;
      return shardValues.get(safeKey);
    },
    setShardHashes(key, valueMap) {
      const safeKey = String(key);
      if (!isKvCacheable(safeKey)) return false;
      shardValues.set(safeKey, valueMap);
      return true;
    },
    invalidate(key) {
      if (key === undefined) {
        cache.clear();
        shardValues.clear();
        return;
      }
      const safeKey = String(key);
      cache.delete(safeKey);
      shardValues.delete(safeKey);
    },
    has(key) {
      return cache.has(String(key));
    },
    get size() {
      return cache.size;
    },
  };
}

function shardValueEquals(prevVal, nextVal) {
  if (typeof prevVal !== 'string' || typeof nextVal !== 'string') {
    return prevVal === nextVal;
  }
  return prevVal.length === nextVal.length && prevVal === nextVal;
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
    cache.setShardHashes?.(safeKey, new Map([[safeKey, row.value]]));
    return parsed;
  }
  const chunks = [];
  const nextShardValues = new Map([[safeKey, row.value]]);
  let maxRowBytes = Buffer.byteLength(row.value, 'utf8');
  for (let i = 0; i < parsed.count; i += 1) {
    const sk = shardKeyFor(key, i);
    const part = selectKv.get(sk);
    if (!part) {
      cache.invalidate(safeKey);
      onWarn?.(`[KV_SHARD_CORRUPT] key=${safeKey} missing=${i}`);
      return fallback;
    }
    const pb = Buffer.byteLength(part.value, 'utf8');
    if (pb > maxRowBytes) maxRowBytes = pb;
    chunks.push(part.value);
    nextShardValues.set(sk, part.value);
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
  cache.setShardHashes?.(safeKey, nextShardValues);
  return JSON.parse(joined.rawJson);
}

function shardRangeEnd(prefix) {
  return `${prefix.slice(0, -1)};`;
}

function collectShardKeys(prefix, { selectKvShardKeys, selectKvShardRows }) {
  const rangeEnd = shardRangeEnd(prefix);
  if (typeof selectKvShardKeys?.all === 'function') {
    return selectKvShardKeys.all(prefix, rangeEnd).map((r) => r.key);
  }
  if (typeof selectKvShardRows?.all === 'function') {
    return selectKvShardRows.all(prefix, rangeEnd).map((r) => r.key);
  }
  return [];
}

/**
 * Pure helper to write a KV value with raw-value short-circuiting and per-shard
 * length + direct string comparison. When a key already has cached shard values:
 * - rows whose length and exact string match the cache are neither read nor written;
 * - rows that differ or are missing are read individually from SQLite and
 *   compared byte-for-byte before writing (keeping exact row comparison authoritative);
 * - stale cached shard keys no longer in the plan are deleted;
 * - a lightweight covering-index key scan (`selectKvShardKeys`) reconciles and deletes
 *   any orphan `<key>#shard:*` rows not in the plan (or falls back to `selectKvShardRows`
 *   when writing unsharded values or when cachedValues holds only the main key).
 * First write (no cached shard values) falls back to the full baseline reread path.
 * Returns `{ bytes, isSharded, shardCount, maxRowBytes, wrote }`.
 */
export function writeKvWithGuard({
  key, raw, selectKv, selectKvShardRows, selectKvShardKeys, upsertKv, deleteKv,
  shardKeyPrefix, shardValue, thresholdBytes, chunkBytes, cache,
}) {
  const safeKey = String(key);
  const bytes = raw === undefined ? 0 : Buffer.byteLength(raw, 'utf8');
  const cacheable = isKvCacheable(safeKey) && raw !== undefined;
  const cached = cacheable ? cache.get(safeKey) : undefined;
  if (cached && shardValueEquals(cached.raw, raw)) {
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
  const cachedValues = cacheable ? cache.getShardHashes?.(safeKey) : undefined;

  let diff;
  let nextValues = null;
  if (cacheable && cachedValues instanceof Map && cachedValues.size > 0) {
    const writes = [];
    const deletes = [];
    const deleteSet = new Set();
    const plannedKeys = new Set();
    let maxRowBytes = 0;
    nextValues = new Map();

    for (let i = 0; i < plan.rows.length; i += 1) {
      const r = plan.rows[i];
      plannedKeys.add(r.key);
      const rb = r.value === undefined ? 0 : Buffer.byteLength(r.value, 'utf8');
      if (rb > maxRowBytes) maxRowBytes = rb;
      nextValues.set(r.key, r.value);
      if (cachedValues.has(r.key) && shardValueEquals(cachedValues.get(r.key), r.value)) {
        // Length + exact string match last committed row value: skip SELECT and UPSERT.
        continue;
      }
      // Mismatch or new row: read this single row from DB as authoritative check.
      const prevVal = selectKv.get(r.key)?.value;
      if (!shardValueEquals(prevVal, r.value)) {
        writes.push({ key: r.key, value: r.value });
      }
    }

    for (const oldKey of cachedValues.keys()) {
      if (oldKey !== safeKey && !plannedKeys.has(oldKey)) {
        deleteSet.add(oldKey);
        deletes.push(oldKey);
      }
    }

    // Always reconcile against actual DB shard keys when a key-only scan
    // (`selectKvShardKeys`) is supplied; otherwise scan when the write is
    // unsharded or the cache only holds the main key (external overwrite).
    const cachedHasShards = cachedValues.size > 1
      || [...cachedValues.keys()].some((k) => k !== safeKey);
    const canKeyOnlyScan = typeof selectKvShardKeys?.all === 'function';
    if (!isSharded || !cachedHasShards || canKeyOnlyScan) {
      const existingKeys = collectShardKeys(prefix, { selectKvShardKeys, selectKvShardRows });
      for (let i = 0; i < existingKeys.length; i += 1) {
        const oldKey = existingKeys[i];
        if (!plannedKeys.has(oldKey) && !deleteSet.has(oldKey)) {
          deleteSet.add(oldKey);
          deletes.push(oldKey);
        }
      }
    }

    diff = { writes, deletes, maxRowBytes };
  } else {
    const rangeEnd = shardRangeEnd(prefix);
    const existingShardRows = new Map(
      selectKvShardRows.all(prefix, rangeEnd).map((r) => [r.key, r.value]),
    );
    diff = diffKvShardRows(plan, selectKv.get(safeKey)?.value, existingShardRows);
    if (cacheable) {
      nextValues = new Map();
      for (let i = 0; i < plan.rows.length; i += 1) {
        const r = plan.rows[i];
        nextValues.set(r.key, r.value);
      }
    }
  }

  for (const w of diff.writes) upsertKv.run(w.key, w.value);
  for (const oldKey of diff.deletes) deleteKv.run(oldKey);
  if (cacheable) {
    cache.set(safeKey, { raw, sharded: isSharded, shardCount, bytes, maxRowBytes: diff.maxRowBytes });
    if (nextValues) cache.setShardHashes?.(safeKey, nextValues);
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
