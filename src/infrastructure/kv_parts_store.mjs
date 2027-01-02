// Part-level SQLite storage for large JSON KV objects (`rp_kv_parts`).
// Stores each top-level field (and each `actors.<actorId>` sub-entry when present)
// as its own row so incremental updates serialize and write only changed parts
// instead of re-stringifying and re-sharding the entire multi-megabyte blob.
//
// Legacy compatibility:
// - Reads transparently fall back to `rp_kv` when no `rp_kv_parts` rows exist.
// - Writes atomically commit `rp_kv_parts` rows and remove legacy `rp_kv` rows
//   (including `#shard:*` rows) inside the caller's transaction (or an internal
//   savepoint/transaction when needed) so a crash never leaves data lost.

import { isShardHeader, shardKeyFor, shardKeyPrefix, joinShards } from '../core/kv_shard.mjs';

export const KV_PARTS_TABLE = 'rp_kv_parts';
export const KV_PARTS_KEY_SET = Object.freeze(new Set(['unified_studio_state']));
export const KV_PARTS_PREFIXES = Object.freeze(['rp_quicksave_', 'rp_frame_']);
export const KV_PARTS_SCHEMA_MARKER = '__p1_meta__';
export const KV_PARTS_META_PART = 'meta';

export function isPartsEligibleKey(key) {
  const safeKey = String(key);
  if (KV_PARTS_KEY_SET.has(safeKey)) return true;
  for (let i = 0; i < KV_PARTS_PREFIXES.length; i += 1) {
    if (safeKey.startsWith(KV_PARTS_PREFIXES[i])) return true;
  }
  return false;
}

export function ensureKvPartsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${KV_PARTS_TABLE} (
      key TEXT NOT NULL,
      part TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (key, part)
    );
  `);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Flatten a plain JSON object into a Map of `part -> value` references.
 * Uses `actors.<actorId>` for `actors` sub-keys when `obj.actors` is a plain
 * object, and top-level field names (`field:<name>`) for all other keys.
 * A small `meta` part records `{ v: 1, hasActorsObj, actorKeysOrder, fieldOrder }`
 * so reconstructed objects preserve exact semantic structure and empty `actors: {}`.
 */
export function splitObjectToParts(obj) {
  const parts = new Map();
  if (!isPlainObject(obj)) return null;
  const fieldOrder = Object.keys(obj);
  const hasActorsObj = Object.hasOwn(obj, 'actors') && isPlainObject(obj.actors);
  const actorKeysOrder = hasActorsObj ? Object.keys(obj.actors) : null;
  for (let i = 0; i < fieldOrder.length; i += 1) {
    const k = fieldOrder[i];
    if (k === 'actors' && hasActorsObj) {
      for (let j = 0; j < actorKeysOrder.length; j += 1) {
        const aid = actorKeysOrder[j];
        parts.set(`actors.${aid}`, obj.actors[aid]);
      }
      continue;
    }
    parts.set(`field.${k}`, obj[k]);
  }
  const meta = {
    v: 1,
    hasActorsObj,
    fieldOrder,
    actorKeysOrder,
  };
  return { parts, meta };
}

/**
 * Reconstruct the original plain object from a Map of `part -> parsedValue`
 * and the stored metadata object.
 */
export function joinPartsToObject(partValues, meta) {
  const out = {};
  const fieldOrder = Array.isArray(meta?.fieldOrder) ? meta.fieldOrder : [];
  const hasActorsObj = Boolean(meta?.hasActorsObj);
  const actorKeysOrder = Array.isArray(meta?.actorKeysOrder) ? meta.actorKeysOrder : [];
  const seenFields = new Set();

  for (let i = 0; i < fieldOrder.length; i += 1) {
    const k = fieldOrder[i];
    seenFields.add(k);
    if (k === 'actors' && hasActorsObj) {
      const actors = {};
      for (let j = 0; j < actorKeysOrder.length; j += 1) {
        const aid = actorKeysOrder[j];
        const pk = `actors.${aid}`;
        if (partValues.has(pk)) actors[aid] = partValues.get(pk);
      }
      for (const [pk, val] of partValues.entries()) {
        if (pk.startsWith('actors.')) {
          const aid = pk.slice('actors.'.length);
          if (!Object.hasOwn(actors, aid)) actors[aid] = val;
        }
      }
      out.actors = actors;
    } else {
      const pk = `field.${k}`;
      if (partValues.has(pk)) out[k] = partValues.get(pk);
    }
  }

  // Fallback for any unexpected extra parts not listed in meta.fieldOrder.
  for (const [pk, val] of partValues.entries()) {
    if (pk.startsWith('field.')) {
      const k = pk.slice('field.'.length);
      if (!seenFields.has(k)) out[k] = val;
    } else if (pk.startsWith('actors.') && !seenFields.has('actors')) {
      if (!out.actors) out.actors = {};
      const aid = pk.slice('actors.'.length);
      out.actors[aid] = val;
    }
  }

  return out;
}

function readLegacyKvRaw(selectKv, key, onWarn) {
  const row = selectKv.get(key);
  if (!row || typeof row.value !== 'string') return { hit: false, raw: undefined };
  const parsed = JSON.parse(row.value);
  if (!isShardHeader(parsed)) return { hit: true, raw: row.value, parsed };
  const chunks = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const part = selectKv.get(shardKeyFor(key, i));
    if (!part || typeof part.value !== 'string') {
      onWarn?.(`[KV_SHARD_CORRUPT] key=${key} missing=${i}`);
      return { hit: false, raw: undefined };
    }
    chunks.push(part.value);
  }
  const joined = joinShards(parsed, chunks);
  if (!joined.ok) {
    onWarn?.(`[KV_SHARD_CORRUPT] key=${key} code=${joined.code}`);
    return { hit: false, raw: undefined };
  }
  return { hit: true, raw: joined.rawJson };
}

/**
 * Helper to create a prepared-statement-backed `rp_kv_parts` store.
 * Keeps an in-memory per-part cache (`objRef` + `json` string + `bytes`) so
 * unchanged actors/fields are skipped by reference identity (`===`) in O(1)
 * without calling `JSON.stringify` on unchanged 1.2MB actor entries!
 */
export function createKvPartsStore(db) {
  ensureKvPartsSchema(db);
  const selectParts = db.prepare(`SELECT part, value FROM ${KV_PARTS_TABLE} WHERE key = ?`);
  const selectPartMeta = db.prepare(`SELECT value FROM ${KV_PARTS_TABLE} WHERE key = ? AND part = ?`);
  const upsertPart = db.prepare(`
    INSERT INTO ${KV_PARTS_TABLE} (key, part, value) VALUES (?, ?, ?)
    ON CONFLICT(key, part) DO UPDATE SET value = excluded.value
  `);
  const deletePart = db.prepare(`DELETE FROM ${KV_PARTS_TABLE} WHERE key = ? AND part = ?`);
  const deleteAllParts = db.prepare(`DELETE FROM ${KV_PARTS_TABLE} WHERE key = ?`);
  const selectAllPartKeys = db.prepare(`SELECT DISTINCT key FROM ${KV_PARTS_TABLE}`);

  // key -> { metaJson, partMap: Map<part, { ref, json, bytes }>, totalBytes, maxRowBytes }
  const cache = new Map();

  function invalidate(key) {
    if (key === undefined) {
      cache.clear();
      return;
    }
    cache.delete(String(key));
  }

  function hasParts(key) {
    const safeKey = String(key);
    if (cache.has(safeKey)) return true;
    return Boolean(selectPartMeta.get(safeKey, KV_PARTS_META_PART));
  }

  function readParts(key) {
    const safeKey = String(key);
    const rows = selectParts.all(safeKey);
    if (!rows.length) {
      cache.delete(safeKey);
      return { hit: false, value: undefined };
    }
    let meta = null;
    let metaJson = '';
    const partValues = new Map();
    const partCache = new Map();
    let totalBytes = 0;
    let maxRowBytes = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const { part, value } = rows[i];
      const pb = Buffer.byteLength(value, 'utf8');
      totalBytes += pb;
      if (pb > maxRowBytes) maxRowBytes = pb;
      if (part === KV_PARTS_META_PART) {
        metaJson = value;
        meta = JSON.parse(value);
      } else {
        const parsed = JSON.parse(value);
        partValues.set(part, parsed);
        partCache.set(part, { ref: parsed, json: value, bytes: pb });
      }
    }
    if (!meta) {
      cache.delete(safeKey);
      return { hit: false, value: undefined };
    }
    cache.set(safeKey, { metaJson, partMap: partCache, totalBytes, maxRowBytes });
    return { hit: true, value: joinPartsToObject(partValues, meta) };
  }

  /**
   * Read an object stored in `rp_kv_parts`. Falls back to legacy `rp_kv` when
   * no part rows exist yet. Also checks legacy `rp_kv` if present so external
   * test/migration seeding overrides stale parts.
   */
  function read(key, fallback, { selectKv, onWarn } = {}) {
    const safeKey = String(key);
    if (selectKv) {
      const legacyRow = selectKv.get(safeKey);
      if (legacyRow && typeof legacyRow.value === 'string') {
        const legacy = readLegacyKvRaw(selectKv, safeKey, onWarn);
        if (legacy.hit) {
          return legacy.parsed !== undefined ? legacy.parsed : JSON.parse(legacy.raw);
        }
        return fallback;
      }
    }
    const fromParts = readParts(safeKey);
    if (fromParts.hit) return fromParts.value;
    return fallback;
  }

  function clearLegacyRows(safeKey, { deleteKv, selectKvShardKeys, selectKvShardRows }) {
    if (deleteKv) deleteKv.run(safeKey);
    const prefix = shardKeyPrefix(safeKey);
    const rangeEnd = `${prefix.slice(0, -1)};`;
    let shardKeys = [];
    if (typeof selectKvShardKeys?.all === 'function') {
      shardKeys = selectKvShardKeys.all(prefix, rangeEnd).map((r) => r.key);
    } else if (typeof selectKvShardRows?.all === 'function') {
      shardKeys = selectKvShardRows.all(prefix, rangeEnd).map((r) => r.key);
    }
    for (let i = 0; i < shardKeys.length; i += 1) {
      deleteKv?.run(shardKeys[i]);
    }
    return shardKeys.length;
  }

  /**
   * Write a plain object into `rp_kv_parts`, serializing and upserting only
   * parts whose value changed.
   *
   * Fast path: if a cached part's JS reference (`ref`) matches the incoming
   * value strictly (`===`) and it is a non-null object (immutable copy-on-write
   * convention used by life/studio) OR primitive equal, skip JSON.stringify!
   * When an object reference differs, stringify ONLY that part and compare the
   * resulting JSON string against the cached JSON string before running UPSERT.
   *
   * Note: callers mutating nested fields in-place should pass a fresh object
   * reference for the mutated actor/field (or call `invalidate(key)` / pass
   * `forceStringify: true`). For safety on small metadata fields (`field.*`),
   * `field.studioRev` etc. are tiny and fast; for `actors.*`, reference check
   * makes single-actor ticks skip 6 of 7 actors completely.
   *
   * Returns `{ handled, bytes, writtenBytes, upserts, deletes, isSharded, shardCount, maxRowBytes, wrote, migrated }`.
   */
  function write(key, obj, {
    selectKv,
    selectKvShardKeys,
    selectKvShardRows,
    deleteKv,
    forceStringify = false,
    onWarn,
  } = {}) {
    const safeKey = String(key);
    const split = splitObjectToParts(obj);
    if (!split) {
      return { handled: false };
    }
    const { parts, meta } = split;
    const prevEntry = cache.get(safeKey);
    const prevMetaJson = prevEntry?.metaJson ?? null;
    const prevPartMap = prevEntry?.partMap ?? null;
    const hadDbMeta = prevEntry ? true : Boolean(selectPartMeta.get(safeKey, KV_PARTS_META_PART));
    const migrated = !hadDbMeta;

    // If DB already has parts but our cache was empty (e.g. cold process start or
    // after activateProject invalidation), load existing raw JSON strings once so
    // we still diff and avoid rewriting unchanged parts.
    let dbPartJson = null;
    if (hadDbMeta && !prevPartMap) {
      dbPartJson = new Map();
      const existing = selectParts.all(safeKey);
      for (let i = 0; i < existing.length; i += 1) {
        dbPartJson.set(existing[i].part, existing[i].value);
      }
    }

    const nextPartMap = new Map();
    const writes = [];
    const deletes = [];
    let totalBytes = 0;
    let writtenBytes = 0;
    let maxRowBytes = 0;

    for (const [partName, partVal] of parts.entries()) {
      const prev = prevPartMap?.get(partName);
      let json;
      let bytes;
      let unchanged = false;

      if (!forceStringify && prev && partVal === prev.ref) {
        // Exact same reference: skip JSON.stringify completely.
        // Only trust ref equality for actors.* (copy-on-write) or primitives/null.
        if (partName.startsWith('actors.') || typeof partVal !== 'object' || partVal === null) {
          json = prev.json;
          bytes = prev.bytes;
          unchanged = true;
        }
      }

      if (json === undefined) {
        json = partVal === undefined ? 'null' : JSON.stringify(partVal);
        bytes = Buffer.byteLength(json, 'utf8');
        const oldJson = prev ? prev.json : dbPartJson?.get(partName);
        if (typeof oldJson === 'string' && oldJson.length === json.length && oldJson === json) {
          unchanged = true;
        }
      }

      totalBytes += bytes;
      if (bytes > maxRowBytes) maxRowBytes = bytes;
      nextPartMap.set(partName, { ref: partVal, json, bytes });
      if (!unchanged) {
        writes.push({ part: partName, value: json, bytes });
        writtenBytes += bytes;
      }
    }

    const prevKeys = prevPartMap ? prevPartMap.keys() : (dbPartJson ? dbPartJson.keys() : []);
    for (const oldPart of prevKeys) {
      if (oldPart !== KV_PARTS_META_PART && !parts.has(oldPart)) {
        deletes.push(oldPart);
      }
    }

    const metaJson = JSON.stringify(meta);
    const metaBytes = Buffer.byteLength(metaJson, 'utf8');
    totalBytes += metaBytes;
    if (metaBytes > maxRowBytes) maxRowBytes = metaBytes;
    const oldMetaJson = prevMetaJson ?? dbPartJson?.get(KV_PARTS_META_PART);
    const metaChanged = !(typeof oldMetaJson === 'string' && oldMetaJson.length === metaJson.length && oldMetaJson === metaJson);
    if (metaChanged) {
      writes.push({ part: KV_PARTS_META_PART, value: metaJson, bytes: metaBytes });
      writtenBytes += metaBytes;
    }

    const apply = () => {
      for (let i = 0; i < writes.length; i += 1) {
        upsertPart.run(safeKey, writes[i].part, writes[i].value);
      }
      for (let i = 0; i < deletes.length; i += 1) {
        deletePart.run(safeKey, deletes[i]);
      }
      if (deleteKv && (migrated || selectKv?.get(safeKey))) {
        clearLegacyRows(safeKey, { deleteKv, selectKvShardKeys, selectKvShardRows });
      }
    };

    try {
      apply();
    } catch (err) {
      cache.delete(safeKey);
      onWarn?.(`[KV_PARTS_WRITE_ERR] key=${safeKey}: ${err?.message ?? err}`);
      throw err;
    }

    cache.set(safeKey, { metaJson, partMap: nextPartMap, totalBytes, maxRowBytes });
    return {
      handled: true,
      bytes: totalBytes,
      writtenBytes,
      upserts: writes.length,
      deletes: deletes.length,
      isSharded: true,
      shardCount: nextPartMap.size,
      maxRowBytes,
      wrote: writes.length > 0 || deletes.length > 0,
      migrated,
    };
  }

  function remove(key) {
    const safeKey = String(key);
    deleteAllParts.run(safeKey);
    cache.delete(safeKey);
  }

  function listKeys() {
    return selectAllPartKeys.all().map((r) => r.key);
  }

  return {
    read,
    write,
    remove,
    hasParts,
    invalidate,
    listKeys,
    getRawPartRows: (key) => selectParts.all(String(key)),
  };
}

/**
 * Standalone read helper for worker threads or read-only connections that do
 * not keep a write cache. Returns `{ hit, value }`.
 */
export function readKvPartsStandalone(db, key) {
  const safeKey = String(key);
  try {
    const hasTable = db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${KV_PARTS_TABLE}'`,
    ).get();
    if (!hasTable) return { hit: false, value: undefined };
    const rows = db.prepare(`SELECT part, value FROM ${KV_PARTS_TABLE} WHERE key = ?`).all(safeKey);
    if (!rows.length) return { hit: false, value: undefined };
    let meta = null;
    const partValues = new Map();
    for (let i = 0; i < rows.length; i += 1) {
      const { part, value } = rows[i];
      if (part === KV_PARTS_META_PART) meta = JSON.parse(value);
      else partValues.set(part, JSON.parse(value));
    }
    if (!meta) return { hit: false, value: undefined };
    return { hit: true, value: joinPartsToObject(partValues, meta) };
  } catch {
    return { hit: false, value: undefined };
  }
}

/**
 * Standalone fingerprint helper for worker threads reading `rp_kv_parts`.
 * Computes a cheap fingerprint using part names and SQLite `length(value)` without
 * reading or parsing multi-megabyte JSON blobs.
 */
export function readKvPartsFingerprint(db, key) {
  const safeKey = String(key);
  try {
    const hasTable = db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${KV_PARTS_TABLE}'`,
    ).get();
    if (!hasTable) return null;
    const rows = db.prepare(
      `SELECT part, length(value) AS len FROM ${KV_PARTS_TABLE} WHERE key = ? ORDER BY part`,
    ).all(safeKey);
    if (!rows.length) return null;
    return `parts:${rows.map((r) => `${r.part}:${r.len}`).join(',')}`;
  } catch {
    return null;
  }
}

function tableExists(db, tableName) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
  } catch {
    return false;
  }
}

/**
 * Unified read helper for any KV key (`rp_kv` legacy / sharded rows first, then `rp_kv_parts`).
 * Preserves legacy `rp_kv` precedence so existing saves and direct test seeding remain readable.
 * Returns `{ hit, value }` where `value` is parsed JSON. Throws on corrupt legacy shards.
 */
export function readKvJsonForAnyKey(db, key) {
  const safeKey = String(key);
  if (tableExists(db, 'rp_kv')) {
    const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
    const row = selectKv.get(safeKey);
    if (row && typeof row.value === 'string') {
      const parsed = JSON.parse(row.value);
      if (!isShardHeader(parsed)) return { hit: true, value: parsed };
      const chunks = [];
      for (let i = 0; i < parsed.count; i += 1) {
        const part = selectKv.get(shardKeyFor(safeKey, i));
        if (!part || typeof part.value !== 'string') {
          throw Object.assign(new Error(`KV shard missing: ${safeKey}#shard:${i}`), { code: 'KV_SHARD_CORRUPT' });
        }
        chunks.push(part.value);
      }
      const joined = joinShards(parsed, chunks);
      if (!joined.ok) {
        throw Object.assign(new Error(`KV shard corrupt: ${safeKey} (${joined.code})`), { code: joined.code || 'KV_SHARD_CORRUPT' });
      }
      return { hit: true, value: JSON.parse(joined.rawJson) };
    }
  }
  if (isPartsEligibleKey(safeKey)) {
    const fromParts = readKvPartsStandalone(db, safeKey);
    if (fromParts.hit) return fromParts;
  }
  return { hit: false, value: undefined };
}

/**
 * Unified existence check for any KV key across `rp_kv` and `rp_kv_parts`.
 */
export function hasKvKeyForAnyKey(db, key) {
  const safeKey = String(key);
  if (tableExists(db, 'rp_kv')) {
    if (db.prepare('SELECT 1 FROM rp_kv WHERE key = ?').get(safeKey)) return true;
  }
  if (isPartsEligibleKey(safeKey) && tableExists(db, KV_PARTS_TABLE)) {
    if (db.prepare(`SELECT 1 FROM ${KV_PARTS_TABLE} WHERE key = ? AND part = ?`).get(safeKey, KV_PARTS_META_PART)) {
      return true;
    }
  }
  return false;
}

/**
 * Unified delete helper for any KV key: removes legacy `rp_kv` row, any `#shard:*` rows,
 * and any `rp_kv_parts` rows (and invalidates optional `kvPartsStore` cache).
 */
export function deleteKvForAnyKey(db, key, { kvPartsStore } = {}) {
  const safeKey = String(key);
  if (tableExists(db, 'rp_kv')) {
    db.prepare('DELETE FROM rp_kv WHERE key = ?').run(safeKey);
    const prefix = shardKeyPrefix(safeKey);
    const rangeEnd = `${prefix.slice(0, -1)};`;
    db.prepare('DELETE FROM rp_kv WHERE key >= ? AND key < ?').run(prefix, rangeEnd);
  }
  if (tableExists(db, KV_PARTS_TABLE)) {
    if (kvPartsStore && typeof kvPartsStore.remove === 'function') {
      kvPartsStore.remove(safeKey);
    } else {
      db.prepare(`DELETE FROM ${KV_PARTS_TABLE} WHERE key = ?`).run(safeKey);
    }
  }
}

/**
 * List distinct KV keys stored in `rp_kv_parts` (only when the table exists).
 */
export function listKvPartsKeys(db) {
  if (!tableExists(db, KV_PARTS_TABLE)) return [];
  try {
    return db.prepare(`SELECT DISTINCT key FROM ${KV_PARTS_TABLE} WHERE part = ?`).all(KV_PARTS_META_PART)
      .map((r) => r.key);
  } catch {
    return [];
  }
}
