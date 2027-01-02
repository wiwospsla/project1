// SQLite-backed memory recall store (Opus #19 two-stage root fix).
// Stage 1: persistent normalized table `memory_entries_v1` + FTS5 trigram index `memory_entries_fts`
//          with incremental transactional sync on writes, async chunked startup backfill (no 6000 cap),
//          and fast top-k SQL queries without reassembling KV shards or cloning large arrays.
// Stage 2: optional background vector store `memory_vectors_v1`; request path never runs ONNX and
//          marks degraded:true + reason when vectors are not ready while always returning lexical hits.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isShardHeader, joinShards, shardKeyFor } from '../core/kv_shard.mjs';
import { canViewEntry, lifeWorld, mergeTimelineEntries } from '../core/life.mjs';
import { RRF_K } from '../core/memory_index.mjs';
import { createRpWorldState } from '../core/rp_engine.mjs';
import { createEmptyStudioState } from '../core/unified_studio_store.mjs';
import { EMBED_DIM, embedText } from '../core/vector_embed.mjs';
import {
  DEFAULT_MODEL_DIR,
  DEFAULT_VENDOR_DIR,
  LOCAL_EMBED_MODEL,
  createLocalEmbedder,
  isLocalEmbedderAvailable,
} from './local_embedder_node.mjs';

export const MEMORY_ENTRIES_TABLE = 'memory_entries_v1';
export const MEMORY_FTS_TABLE = 'memory_entries_fts';
export const MEMORY_VECTORS_TABLE = 'memory_vectors_v1';
export const MEMORY_META_TABLE = 'memory_index_meta_v1';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BACKFILL_WORKER_PATH = resolve(MODULE_DIR, 'memory_backfill_worker.mjs');

const MAX_LIMIT = 200;
const FALLBACK_LIKE_SCAN_LIMIT = 500;
const FALLBACK_LIKE_TIMEOUT_MS = 2000;
const BACKFILL_CHUNK_SIZE = 50;
const BACKFILL_TIME_BUDGET_MS = 4;
const DEFAULT_TOKENIZER = 'trigram';
const VECTOR_TOP_K_CAP = 50;
const VECTOR_SIMILARITY_FLOOR = 0.2;
const VECTOR_SCAN_CAP = 2000;
const DEFAULT_VECTOR_QUERY_BUDGET_MS = 25;
const DEFAULT_VECTOR_DAEMON_INTERVAL_MS = 3000;
const DEFAULT_VECTOR_DAEMON_BATCH_SIZE = 8;
const DEFAULT_VECTOR_DAEMON_MAX_BATCHES = 1;
const DEFAULT_VECTOR_DAEMON_BACKOFF_MS = 10000;
const DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS = 1500;
const DEFAULT_QUERY_VEC_CACHE_MAX = 64;
const DEFAULT_QUERY_VEC_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_QUERY_EMBED_IDLE_MS = 2000;
const DEFAULT_QUERY_EMBED_COOLDOWN_MS = 5000;
export const QUERY_EMBED_DISABLED_REASON = 'vector_query_embed_disabled';
export const VECTOR_DAEMON_DISABLED_REASON = 'vector_daemon_disabled';

function isEnvFlagEnabled(name) {
  return String(process?.env?.[name] || '').trim() === '1';
}

export function isQueryEmbedEnabled(optValue) {
  if (typeof optValue === 'boolean') return optValue;
  return isEnvFlagEnabled('P1_MEMORY_QUERY_EMBED');
}

export function isVectorDaemonEnabled(optValue) {
  if (typeof optValue === 'boolean') return optValue;
  return isEnvFlagEnabled('P1_MEMORY_VECTOR_DAEMON');
}

const tokenizerCache = new WeakMap();
const backfillStateByDb = new WeakMap();
const preparedCache = new WeakMap();
const likeWorkerCache = new WeakMap();
const lastSyncStatsByDb = new WeakMap();
const actorSyncCursorsByDb = new WeakMap();
const syncCumulativeStatsByDb = new WeakMap();
const vectorDaemonByDb = new WeakMap();
const queryVecCacheByDb = new WeakMap();
const queryEmbedInFlightByDb = new WeakMap();
const queryEmbedMetaByDb = new WeakMap();
let globalQueryEmbedInFlightCount = 0;
let globalQueryEmbedLastStartedAt = 0;
let lastRequestActivityAt = 0;

function readPositiveEnvMs(name, fallback) {
  const raw = process?.env?.[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resolveQueryEmbedIdleMs(value) {
  if (value !== undefined && value !== null && value !== '') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return readPositiveEnvMs('QUERY_EMBED_IDLE_MS', DEFAULT_QUERY_EMBED_IDLE_MS);
}

function resolveQueryEmbedCooldownMs(value) {
  if (value !== undefined && value !== null && value !== '') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return readPositiveEnvMs('QUERY_EMBED_COOLDOWN_MS', DEFAULT_QUERY_EMBED_COOLDOWN_MS);
}

export function getGlobalQueryEmbedState() {
  return {
    inFlight: globalQueryEmbedInFlightCount,
    lastStartedAt: globalQueryEmbedLastStartedAt,
  };
}

export function resetGlobalQueryEmbedState() {
  globalQueryEmbedInFlightCount = 0;
  globalQueryEmbedLastStartedAt = 0;
}

export function markRequestActivity(now = Date.now()) {
  const ts = Number(now);
  if (Number.isFinite(ts) && ts > lastRequestActivityAt) lastRequestActivityAt = ts;
  else if (!Number.isFinite(ts)) lastRequestActivityAt = Date.now();
  return lastRequestActivityAt;
}

export function getLastRequestActivityAt() {
  return lastRequestActivityAt;
}

export function resetRequestActivityAt(value = 0) {
  const ts = Number(value);
  lastRequestActivityAt = Number.isFinite(ts) ? ts : 0;
  return lastRequestActivityAt;
}

function getBackfillState(db) {
  let state = backfillStateByDb.get(db);
  if (!state) {
    state = {
      status: 'idle', // 'idle' | 'running' | 'done' | 'error'
      indexedTotal: 0,
      lastBackfillMs: 0,
      lastError: '',
      tokenizer: DEFAULT_TOKENIZER,
      startedAt: 0,
      finishedAt: 0,
      promise: null,
      dbPath: '',
      cancelFn: null,
    };
    backfillStateByDb.set(db, state);
  }
  return state;
}

function resolveDbFilePath(db, explicitDbPath = '') {
  const candidate = String(explicitDbPath || '').trim();
  if (candidate) return candidate;
  const state = getBackfillState(db);
  if (state.dbPath) return state.dbPath;
  try {
    const rows = db.prepare('PRAGMA database_list;').all();
    const main = rows.find((r) => r && r.name === 'main');
    const file = String(main?.file || '').trim();
    if (file) {
      state.dbPath = file;
      return file;
    }
  } catch { /* ignore */ }
  return '';
}

export function buildMemoryHaystack(row) {
  return [
    row?.text || '',
    row?.caption || '',
    row?.speaker || '',
    row?.scene || '',
    row?.branch || '',
    row?.witness || '',
    row?.kind || '',
    row?.tags_text || '',
  ].join(' ').trim().toLowerCase();
}

function normalizeVisibility(entry) {
  if (entry?.private === true) return 'private';
  const raw = String(entry?.visibility || '').trim().toLowerCase();
  if (raw === 'private' || raw === 'secret') return 'private';
  if (raw === 'witness' || raw === 'witness_only') return 'witness';
  return 'public';
}

function normalizeEntryId(entry, actorId = '', kind = '', text = '', caption = '') {
  const raw = entry?.id ?? entry?.entryId ?? entry?.entry_id;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    return String(raw).trim().slice(0, 256);
  }
  const safeActor = String(actorId || entry?.actorId || entry?.actor_id || '').trim();
  const safeKind = String(kind || entry?.kind || 'life').trim();
  const safeText = String(text || entry?.text || '').trim();
  const safeCaption = String(caption || entry?.caption || entry?.title || '').trim();
  const digest = createHash('sha1')
    .update(`${safeActor}|${safeKind}|${safeText}|${safeCaption}`)
    .digest('hex')
    .slice(0, 24);
  return `mem_h_${digest}`;
}

export function normalizeMemoryEntryRow(actorId, entry, seq = 0, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || '').trim();
  if (!text) return null;
  const safeActorId = String(actorId || entry.actorId || entry.actor_id || '').trim();
  if (!safeActorId) return null;
  const kind = String(entry.kind || 'life').trim();
  const caption = String(entry.caption || entry.title || '').trim();
  const entryId = normalizeEntryId(entry, safeActorId, kind, text, caption);
  const speaker = String(entry.speaker || entry.actorName || '').trim();
  const scene = String(entry.sceneName || entry.scene || '').trim();
  const branch = String(entry.branch || '').trim();
  const witness = String(entry.witness || '').trim();
  const tagsText = Array.isArray(entry.tags)
    ? entry.tags.map((t) => String(t || '').trim()).filter(Boolean).join(' ')
    : String(entry.tagsText || entry.tags_text || '').trim();
  const visibility = normalizeVisibility(entry);
  const tickRaw = Number(entry.lifeTick ?? entry.worldTick ?? entry.tick);
  const tick = Number.isFinite(tickRaw) ? Math.trunc(tickRaw) : 0;
  const safeSeq = Number.isSafeInteger(seq) ? seq : 0;
  const row = {
    actor_id: safeActorId,
    entry_id: entryId,
    kind,
    text,
    caption,
    speaker,
    scene,
    branch,
    witness,
    tags_text: tagsText,
    visibility,
    tick,
    seq: safeSeq,
    updated_at: Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now(),
  };
  row.haystack = buildMemoryHaystack(row);
  return row;
}

export function rowToMemoryEntry(row) {
  if (!row) return null;
  const tags = row.tags_text
    ? String(row.tags_text).split(/\s+/).filter(Boolean)
    : [];
  const isPrivate = row.visibility === 'private';
  return {
    id: row.entry_id,
    actorId: row.actor_id,
    kind: row.kind || 'life',
    text: row.text || '',
    ...(row.caption ? { caption: row.caption } : {}),
    ...(row.speaker ? { speaker: row.speaker } : {}),
    ...(row.scene ? { sceneName: row.scene } : {}),
    branch: row.branch || '',
    witness: row.witness || '',
    tags,
    visibility: row.visibility || 'public',
    ...(isPrivate ? { private: true } : {}),
    tick: Number(row.tick) || 0,
    lifeTick: Number(row.tick) || 0,
  };
}

function detectFtsTokenizer(db) {
  if (tokenizerCache.has(db)) return tokenizerCache.get(db);
  let chosen = 'unicode61';
  try {
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS _p1_fts_probe USING fts5(h, tokenize=\'trigram\');');
    db.exec('DROP TABLE IF EXISTS _p1_fts_probe;');
    chosen = 'trigram';
  } catch {
    try { db.exec('DROP TABLE IF EXISTS _p1_fts_probe;'); } catch { /* ignore */ }
    chosen = 'unicode61';
  }
  tokenizerCache.set(db, chosen);
  return chosen;
}

const schemaInitialized = new WeakSet();
const SCHEMA_VERSION_KEY = 'schema_version';
const SCHEMA_VERSION_VALUE = '3';

function hasLegacyTablePk(db, tableName) {
  try {
    const info = db.prepare(`PRAGMA table_info(${tableName});`).all();
    if (!info || info.length === 0) return false;
    const pkCols = info
      .filter((col) => Number(col?.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((col) => String(col.name || ''));
    return !(
      pkCols.length === 3
      && pkCols[0] === 'actor_id'
      && pkCols[1] === 'kind'
      && pkCols[2] === 'entry_id'
    );
  } catch {
    return false;
  }
}

function hasLegacyPrimaryKey(db) {
  return hasLegacyTablePk(db, MEMORY_ENTRIES_TABLE);
}

function hasLegacyVectorPrimaryKey(db) {
  return hasLegacyTablePk(db, MEMORY_VECTORS_TABLE);
}

function createMemoryEntriesSchema(db, tokenizer) {
  // Only touches derived index tables (memory_entries_v1, memory_entries_fts, memory_index_meta_v1,
  // memory_vectors_v1). Never touches rp_kv or any other user-save table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MEMORY_ENTRIES_TABLE} (
      actor_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'life',
      entry_id TEXT NOT NULL,
      text TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      speaker TEXT NOT NULL DEFAULT '',
      scene TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      witness TEXT NOT NULL DEFAULT '',
      tags_text TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'public',
      tick INTEGER NOT NULL DEFAULT 0,
      seq INTEGER NOT NULL DEFAULT 0,
      haystack TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (actor_id, kind, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mem_entries_actor_tick ON ${MEMORY_ENTRIES_TABLE}(actor_id, tick DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_mem_entries_tick ON ${MEMORY_ENTRIES_TABLE}(tick DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_mem_entries_vis_branch ON ${MEMORY_ENTRIES_TABLE}(visibility, branch, witness, kind);
    CREATE TABLE IF NOT EXISTS ${MEMORY_META_TABLE} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${MEMORY_VECTORS_TABLE} (
      actor_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'life',
      entry_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      model TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (actor_id, kind, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mem_vectors_actor_updated ON ${MEMORY_VECTORS_TABLE}(actor_id, updated_at DESC);
  `);

  const ftsExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(MEMORY_FTS_TABLE);
  if (!ftsExists) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ${MEMORY_FTS_TABLE} USING fts5(
        haystack,
        content='${MEMORY_ENTRIES_TABLE}',
        content_rowid='rowid',
        tokenize='${tokenizer}'
      );
      CREATE TRIGGER IF NOT EXISTS trg_mem_entries_ai AFTER INSERT ON ${MEMORY_ENTRIES_TABLE} BEGIN
        INSERT INTO ${MEMORY_FTS_TABLE}(rowid, haystack) VALUES (new.rowid, new.haystack);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_mem_entries_ad AFTER DELETE ON ${MEMORY_ENTRIES_TABLE} BEGIN
        INSERT INTO ${MEMORY_FTS_TABLE}(${MEMORY_FTS_TABLE}, rowid, haystack) VALUES ('delete', old.rowid, old.haystack);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_mem_entries_au AFTER UPDATE ON ${MEMORY_ENTRIES_TABLE} BEGIN
        INSERT INTO ${MEMORY_FTS_TABLE}(${MEMORY_FTS_TABLE}, rowid, haystack) VALUES ('delete', old.rowid, old.haystack);
        INSERT INTO ${MEMORY_FTS_TABLE}(rowid, haystack) VALUES (new.rowid, new.haystack);
      END;
    `);
  }
}

export function ensureMemoryStoreSchema(db) {
  if (!db) return { tokenizer: 'unicode61' };
  if (schemaInitialized.has(db)) {
    return { tokenizer: tokenizerCache.get(db) || DEFAULT_TOKENIZER };
  }

  const tokenizer = detectFtsTokenizer(db);
  const needsMigration = hasLegacyPrimaryKey(db);
  const needsVectorMigration = hasLegacyVectorPrimaryKey(db);

  if (needsMigration) {
    // One-time idempotent migration: drop ONLY derived index tables and recreate with
    // PRIMARY KEY (actor_id, kind, entry_id). rp_kv is untouched.
    db.exec(`
      DROP TRIGGER IF EXISTS trg_mem_entries_ai;
      DROP TRIGGER IF EXISTS trg_mem_entries_ad;
      DROP TRIGGER IF EXISTS trg_mem_entries_au;
      DROP TABLE IF EXISTS ${MEMORY_FTS_TABLE};
      DROP TABLE IF EXISTS ${MEMORY_ENTRIES_TABLE};
      DROP TABLE IF EXISTS ${MEMORY_META_TABLE};
    `);
    preparedCache.delete(db);
    resetMemorySyncCursors(db);
  }

  if (needsVectorMigration) {
    // One-time idempotent migration for derived vector table only: rebuild with
    // PRIMARY KEY (actor_id, kind, entry_id). Never touches rp_kv.
    db.exec(`DROP TABLE IF EXISTS ${MEMORY_VECTORS_TABLE};`);
    preparedCache.delete(db);
  }

  createMemoryEntriesSchema(db, tokenizer);

  const state = getBackfillState(db);
  state.tokenizer = tokenizer;
  try {
    db.prepare(`INSERT INTO ${MEMORY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run('tokenizer', tokenizer);
    db.prepare(`INSERT INTO ${MEMORY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(SCHEMA_VERSION_KEY, SCHEMA_VERSION_VALUE);
    if (needsMigration) {
      db.prepare(`INSERT INTO ${MEMORY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run('backfill_status', 'idle');
      state.status = 'idle';
    }
  } catch { /* ignore meta errors */ }

  schemaInitialized.add(db);
  return { tokenizer };
}

function getPrepared(db) {
  let stmts = preparedCache.get(db);
  if (!stmts) {
    stmts = {
      upsertEntry: db.prepare(`
        INSERT INTO ${MEMORY_ENTRIES_TABLE} (
          actor_id, kind, entry_id, text, caption, speaker, scene,
          branch, witness, tags_text, visibility, tick, seq, haystack, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(actor_id, kind, entry_id) DO UPDATE SET
          text = excluded.text,
          caption = excluded.caption,
          speaker = excluded.speaker,
          scene = excluded.scene,
          branch = excluded.branch,
          witness = excluded.witness,
          tags_text = excluded.tags_text,
          visibility = excluded.visibility,
          tick = excluded.tick,
          seq = excluded.seq,
          haystack = excluded.haystack,
          updated_at = excluded.updated_at
        WHERE ${MEMORY_ENTRIES_TABLE}.text IS NOT excluded.text
           OR ${MEMORY_ENTRIES_TABLE}.caption IS NOT excluded.caption
           OR ${MEMORY_ENTRIES_TABLE}.speaker IS NOT excluded.speaker
           OR ${MEMORY_ENTRIES_TABLE}.scene IS NOT excluded.scene
           OR ${MEMORY_ENTRIES_TABLE}.branch IS NOT excluded.branch
           OR ${MEMORY_ENTRIES_TABLE}.witness IS NOT excluded.witness
           OR ${MEMORY_ENTRIES_TABLE}.tags_text IS NOT excluded.tags_text
           OR ${MEMORY_ENTRIES_TABLE}.visibility IS NOT excluded.visibility
           OR ${MEMORY_ENTRIES_TABLE}.tick IS NOT excluded.tick
           OR ${MEMORY_ENTRIES_TABLE}.seq IS NOT excluded.seq
           OR ${MEMORY_ENTRIES_TABLE}.haystack IS NOT excluded.haystack
      `),
      upsertVector: db.prepare(`
        INSERT INTO ${MEMORY_VECTORS_TABLE} (actor_id, kind, entry_id, dim, vector, model, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(actor_id, kind, entry_id) DO UPDATE SET
          dim = excluded.dim,
          vector = excluded.vector,
          model = excluded.model,
          updated_at = excluded.updated_at
      `),
      selectMissingVectors: db.prepare(`
        SELECT m.actor_id, m.kind, m.entry_id, m.text, m.haystack
        FROM ${MEMORY_ENTRIES_TABLE} m
        LEFT JOIN ${MEMORY_VECTORS_TABLE} v
          ON v.actor_id = m.actor_id AND v.kind = m.kind AND v.entry_id = m.entry_id
        WHERE v.entry_id IS NULL
        ORDER BY m.tick DESC, m.seq DESC
        LIMIT ?
      `),
      deleteActorEntries: db.prepare(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ?`),
      deleteEntryByKey: db.prepare(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ? AND kind = ? AND entry_id = ?`),
      selectAllKeys: db.prepare(`SELECT actor_id, kind, entry_id FROM ${MEMORY_ENTRIES_TABLE}`),
      countAll: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`),
      countFtsUnfiltered: db.prepare(
        `SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE} WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
      ),
      selectFtsTopKDesc: db.prepare([
        `SELECT m.* FROM (`,
        `SELECT f.rowid, f._bm25 FROM (`,
        `SELECT rowid, bm25(${MEMORY_FTS_TABLE}) AS _bm25`,
        `FROM ${MEMORY_FTS_TABLE}`,
        `WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
        `) f`,
        `JOIN ${MEMORY_ENTRIES_TABLE} m2 ON m2.rowid = f.rowid`,
        `ORDER BY f._bm25, m2.tick DESC, m2.seq DESC`,
        `LIMIT ? OFFSET ?`,
        `) topk`,
        `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = topk.rowid`,
        `ORDER BY topk._bm25, m.tick DESC, m.seq DESC`,
      ].join(' ')),
      selectFtsTopKAsc: db.prepare([
        `SELECT m.* FROM (`,
        `SELECT f.rowid, f._bm25 FROM (`,
        `SELECT rowid, bm25(${MEMORY_FTS_TABLE}) AS _bm25`,
        `FROM ${MEMORY_FTS_TABLE}`,
        `WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
        `) f`,
        `JOIN ${MEMORY_ENTRIES_TABLE} m2 ON m2.rowid = f.rowid`,
        `ORDER BY f._bm25, m2.tick ASC, m2.seq ASC`,
        `LIMIT ? OFFSET ?`,
        `) topk`,
        `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = topk.rowid`,
        `ORDER BY topk._bm25, m.tick ASC, m.seq ASC`,
      ].join(' ')),
      countActor: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ?`),
      countVectors: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_VECTORS_TABLE}`),
      countMissingVectors: db.prepare(`
        SELECT count(*) AS n
        FROM ${MEMORY_ENTRIES_TABLE} m
        LEFT JOIN ${MEMORY_VECTORS_TABLE} v
          ON v.actor_id = m.actor_id AND v.kind = m.kind AND v.entry_id = m.entry_id
        WHERE v.entry_id IS NULL
      `),
      upsertMeta: db.prepare(`
        INSERT INTO ${MEMORY_META_TABLE} (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `),
      getMeta: db.prepare(`SELECT value FROM ${MEMORY_META_TABLE} WHERE key = ?`),
    };
    preparedCache.set(db, stmts);
  }
  return stmts;
}

export function getIndexedMemoryTotal(db) {
  if (!db) return 0;
  try {
    ensureMemoryStoreSchema(db);
    const row = getPrepared(db).countAll.get();
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}

export function getMemoryBackfillInfo(db) {
  const state = getBackfillState(db);
  const indexedTotal = getIndexedMemoryTotal(db);
  state.indexedTotal = indexedTotal;
  return {
    status: state.status,
    indexedTotal,
    tokenizer: state.tokenizer || DEFAULT_TOKENIZER,
    lastBackfillMs: state.lastBackfillMs || 0,
    lastError: state.lastError || '',
  };
}

function rowKeyOf(actorId, kind, entryId) {
  return `${actorId}\u0000${kind}\u0000${entryId}`;
}

function dedupeMemoryRows(rows) {
  const map = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const key = rowKeyOf(row.actor_id, row.kind, row.entry_id);
    map.set(key, row);
  }
  return map;
}

function upsertRowWithStmt(stmt, row) {
  const result = stmt.run(
    row.actor_id,
    row.kind,
    row.entry_id,
    row.text,
    row.caption,
    row.speaker,
    row.scene,
    row.branch,
    row.witness,
    row.tags_text,
    row.visibility,
    row.tick,
    row.seq,
    row.haystack,
    row.updated_at,
  );
  return Number(result?.changes) || 0;
}

function getActorSyncCursorMap(db) {
  let map = actorSyncCursorsByDb.get(db);
  if (!map) {
    map = new Map();
    actorSyncCursorsByDb.set(db, map);
  }
  return map;
}

function getCumulativeSyncStats(db) {
  let stats = syncCumulativeStatsByDb.get(db);
  if (!stats) {
    stats = {
      calls: 0,
      attempted: 0,
      changed: 0,
      skippedActors: 0,
      incrementalActors: 0,
      fullSyncActors: 0,
      resets: 0,
      lastScope: '',
      lastAt: 0,
    };
    syncCumulativeStatsByDb.set(db, stats);
  }
  return stats;
}

/**
 * Invalidate per-actor incremental sync cursors for `db` (or a single `actorId` when given).
 * Call after schema migration, full index rebuild, or actor deletion.
 */
export function resetMemorySyncCursors(db, actorId = '') {
  if (!db) return 0;
  const map = actorSyncCursorsByDb.get(db);
  const stats = getCumulativeSyncStats(db);
  stats.resets += 1;
  if (!map) return 0;
  if (actorId) {
    const safeId = String(actorId).trim();
    const deleted = map.delete(safeId) ? 1 : 0;
    return deleted;
  }
  const cleared = map.size;
  map.clear();
  return cleared;
}

/**
 * Observe per-db sync cursor state and counters for diagnostics and testing.
 */
export function getMemorySyncStats(db) {
  if (!db) {
    return {
      cursors: 0,
      actorCursors: {},
      calls: 0,
      attempted: 0,
      changed: 0,
      skippedActors: 0,
      incrementalActors: 0,
      fullSyncActors: 0,
      resets: 0,
      last: { attempted: 0, changed: 0, skippedActors: 0, incrementalActors: 0, fullSyncActors: 0, scope: '', at: 0 },
    };
  }
  const map = actorSyncCursorsByDb.get(db);
  const actorCursors = {};
  if (map) {
    for (const [aid, cur] of map.entries()) {
      actorCursors[aid] = { len: cur.len, lastEntryId: cur.lastEntryId };
    }
  }
  const stats = getCumulativeSyncStats(db);
  return {
    cursors: map ? map.size : 0,
    actorCursors,
    calls: stats.calls,
    attempted: stats.attempted,
    changed: stats.changed,
    skippedActors: stats.skippedActors,
    incrementalActors: stats.incrementalActors,
    fullSyncActors: stats.fullSyncActors,
    resets: stats.resets,
    last: getLastMemorySyncStats(db),
  };
}

/**
 * Compute lightweight entry id matching normalizeMemoryEntryRow without full row allocation.
 */
function entryCursorId(actorId, entry) {
  if (!entry || typeof entry !== 'object') return '';
  const text = String(entry.text || '').trim();
  if (!text) return '';
  const kind = String(entry.kind || 'life').trim();
  const caption = String(entry.caption || entry.title || '').trim();
  return normalizeEntryId(entry, actorId, kind, text, caption);
}

/**
 * Fast tail-check signature for an actor's source arrays (avoids calling full
 * mergeTimelineEntries when timeline/archive/log lengths and tail ids match).
 */
function computeActorSourceTail(card) {
  const archive = Array.isArray(card?.life?.timelineArchive) ? card.life.timelineArchive : [];
  const explicit = Array.isArray(card?.life?.timeline) ? card.life.timeline : [];
  const legacyLog = Array.isArray(card?.life?.log) ? card.life.log : [];
  const aLast = archive.length ? archive[archive.length - 1] : null;
  const eLast = explicit.length ? explicit[explicit.length - 1] : null;
  const lLast = legacyLog.length ? legacyLog[legacyLog.length - 1] : null;
  return {
    aLen: archive.length,
    aId: aLast ? String(aLast.id || aLast.text || '') : '',
    eLen: explicit.length,
    eId: eLast ? String(eLast.id || eLast.text || '') : '',
    lLen: legacyLog.length,
    lId: lLast ? String(lLast.id || lLast.text || '') : '',
    archive,
    explicit,
    legacyLog,
  };
}

function sameSourceTail(prev, next) {
  if (!prev || !next) return false;
  return prev.aLen === next.aLen
    && prev.aId === next.aId
    && prev.eLen === next.eLen
    && prev.eId === next.eId
    && prev.lLen === next.lLen
    && prev.lId === next.lId;
}

/**
 * Returns the stats from the most recent sync call on `db` without altering
 * numeric return contracts of syncActorMemoryEntries / syncStudioStateMemories / syncOcGraphMemories.
 */
export function getLastMemorySyncStats(db) {
  if (!db) {
    return {
      attempted: 0, changed: 0, skippedActors: 0, incrementalActors: 0, fullSyncActors: 0, scope: '', at: 0,
    };
  }
  return lastSyncStatsByDb.get(db) || {
    attempted: 0, changed: 0, skippedActors: 0, incrementalActors: 0, fullSyncActors: 0, scope: '', at: 0,
  };
}

/**
 * Incrementally upsert memory rows for a single actor inside the caller's transaction
 * (or wraps in its own transaction when wrapTx=true). Triggers keep FTS5 synchronized.
 */
export function syncActorMemoryEntries(db, actorId, entries, { replace = false, wrapTx = false, startIndex = 0 } = {}) {
  if (!db || !actorId) return 0;
  ensureMemoryStoreSchema(db);
  const stmts = getPrepared(db);
  const safeActorId = String(actorId).trim();
  const list = Array.isArray(entries) ? entries : [];
  const start = Math.max(0, Math.min(list.length, Math.trunc(Number(startIndex) || 0)));
  const now = Date.now();
  let written = 0;
  let changed = 0;

  const run = () => {
    if (replace) {
      stmts.deleteActorEntries.run(safeActorId);
      resetMemorySyncCursors(db, safeActorId);
    }
    for (let i = start; i < list.length; i += 1) {
      const row = normalizeMemoryEntryRow(safeActorId, list[i], i, now);
      if (!row) continue;
      changed += upsertRowWithStmt(stmts.upsertEntry, row);
      written += 1;
    }
  };

  if (wrapTx) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      run();
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  } else {
    run();
  }
  lastSyncStatsByDb.set(db, {
    attempted: written,
    changed,
    skippedActors: 0,
    incrementalActors: start > 0 ? 1 : 0,
    fullSyncActors: start === 0 ? 1 : 0,
    scope: 'actor',
    at: now,
  });
  return written;
}

/**
 * Incremental hook called when `unified_studio_state` is written inside an active transaction.
 * Maintains a per-db, per-actor cursor `{ len, lastEntryId, sourceTail }` so:
 * - unchanged actor (same length & last id) -> 0 SQL statements;
 * - append-only actor (length grew & cursor entry id still matches) -> upsert from `len - 1`
 *   (1 overlapping check row) to end;
 * - shortened or mismatched timeline -> full sync fallback for that actor.
 */
export function syncStudioStateMemories(db, nextState, { preset = 'windblume', prevState = null } = {}) {
  if (!db || !nextState || typeof nextState !== 'object') return 0;
  ensureMemoryStoreSchema(db);
  const actors = nextState.actors && typeof nextState.actors === 'object' ? nextState.actors : {};
  const prevActors = prevState?.actors && typeof prevState.actors === 'object' ? prevState.actors : null;
  const cursorMap = getActorSyncCursorMap(db);
  const cum = getCumulativeSyncStats(db);
  let totalWritten = 0;
  let totalChanged = 0;
  let skippedActors = 0;
  let incrementalActors = 0;
  let fullSyncActors = 0;
  const actorList = Object.values(actors);
  const stmts = getPrepared(db);
  const now = Date.now();

  for (let i = 0; i < actorList.length; i += 1) {
    const card = actorList[i];
    if (!card || !card.id) continue;
    const actorId = String(card.id).trim();
    if (!actorId) continue;

    if (prevActors && prevActors[card.id] === card) {
      skippedActors += 1;
      continue;
    }
    const prevCard = prevActors ? prevActors[card.id] : null;
    const prevTimeline = prevCard?.life?.timeline;
    const nextTimeline = card?.life?.timeline;
    if (prevCard && Array.isArray(prevTimeline) && Array.isArray(nextTimeline)
      && prevTimeline.length === nextTimeline.length
      && prevTimeline.length > 0
      && prevTimeline[prevTimeline.length - 1]?.id === nextTimeline[nextTimeline.length - 1]?.id
      && prevCard?.life?.log?.length === card?.life?.log?.length) {
      skippedActors += 1;
      continue;
    }

    const cursor = cursorMap.get(actorId);
    const srcTail = computeActorSourceTail(card);
    // Fast path: if source arrays have identical lengths/tail ids AND preset matches,
    // skip calling mergeTimelineEntries (saves O(N) dedupe on unchanged actors).
    if (cursor && cursor.preset === preset && sameSourceTail(cursor.srcTail, srcTail)) {
      skippedActors += 1;
      continue;
    }

    // Fast path for pure append-only growth on explicit timeline array when archive & log
    // are empty (or unchanged) and cursor tracks the exact same source length/tail id.
    let handledFastAppend = false;
    if (cursor && cursor.preset === preset && cursor.srcTail && cursor.len > 0) {
      const pSrc = cursor.srcTail;
      const onlyExplicitGrew = srcTail.aLen === 0 && pSrc.aLen === 0
        && srcTail.lLen === 0 && pSrc.lLen === 0
        && srcTail.eLen > pSrc.eLen
        && pSrc.eLen === cursor.len
        && pSrc.eLen > 0
        && String(srcTail.explicit[pSrc.eLen - 1]?.id || srcTail.explicit[pSrc.eLen - 1]?.text || '') === pSrc.eId;
      if (onlyExplicitGrew) {
        const prevIdx = pSrc.eLen - 1;
        const anchorId = entryCursorId(actorId, srcTail.explicit[prevIdx]);
        if (anchorId && anchorId === cursor.lastEntryId) {
          let fastOk = true;
          const tailRows = [];
          const baseSeq = cursor.len - 1;
          for (let j = prevIdx; j < srcTail.eLen; j += 1) {
            const raw = srcTail.explicit[j];
            const row = normalizeMemoryEntryRow(actorId, raw, baseSeq + (j - prevIdx), now);
            if (!row) { fastOk = false; break; }
            tailRows.push(row);
          }
          if (fastOk && tailRows.length > 0) {
            for (let j = 0; j < tailRows.length; j += 1) {
              totalChanged += upsertRowWithStmt(stmts.upsertEntry, tailRows[j]);
              totalWritten += 1;
            }
            const newLastId = tailRows[tailRows.length - 1].entry_id;
            cursorMap.set(actorId, {
              len: srcTail.eLen,
              lastEntryId: newLastId,
              preset,
              srcTail: {
                aLen: srcTail.aLen,
                aId: srcTail.aId,
                eLen: srcTail.eLen,
                eId: srcTail.eId,
                lLen: srcTail.lLen,
                lId: srcTail.lId,
              },
            });
            incrementalActors += 1;
            handledFastAppend = true;
          }
        }
      }
    }
    if (handledFastAppend) continue;

    const merged = mergeTimelineEntries(card, preset);
    if (!merged.length) {
      if (cursor && cursor.len > 0) {
        // Timeline emptied/shrunk: clear stale actor rows and reset cursor.
        stmts.deleteActorEntries.run(actorId);
        resetMemorySyncCursors(db, actorId);
        fullSyncActors += 1;
      } else {
        skippedActors += 1;
      }
      continue;
    }

    const lastIdx = merged.length - 1;
    const lastId = entryCursorId(actorId, merged[lastIdx]);
    const compactTail = {
      aLen: srcTail.aLen,
      aId: srcTail.aId,
      eLen: srcTail.eLen,
      eId: srcTail.eId,
      lLen: srcTail.lLen,
      lId: srcTail.lId,
    };

    if (cursor && cursor.preset === preset) {
      if (merged.length === cursor.len && lastId === cursor.lastEntryId) {
        cursorMap.set(actorId, { len: merged.length, lastEntryId: lastId, preset, srcTail: compactTail });
        skippedActors += 1;
        continue;
      }
      if (merged.length > cursor.len && cursor.len > 0) {
        const anchorId = entryCursorId(actorId, merged[cursor.len - 1]);
        if (anchorId === cursor.lastEntryId) {
          const startIdx = cursor.len - 1;
          totalWritten += syncActorMemoryEntries(db, actorId, merged, { replace: false, wrapTx: false, startIndex: startIdx });
          totalChanged += getLastMemorySyncStats(db).changed;
          cursorMap.set(actorId, { len: merged.length, lastEntryId: lastId, preset, srcTail: compactTail });
          incrementalActors += 1;
          continue;
        }
      }
    }

    // No cursor, length shrunk, preset changed, or anchor/lastEntryId mismatch -> full sync fallback.
    // Replace only when we had a cursor and length shrunk or anchor mismatched so stale rows are purged.
    const mustReplace = Boolean(cursor && cursor.len > 0);
    totalWritten += syncActorMemoryEntries(db, actorId, merged, { replace: mustReplace, wrapTx: false, startIndex: 0 });
    totalChanged += getLastMemorySyncStats(db).changed;
    cursorMap.set(actorId, { len: merged.length, lastEntryId: lastId, preset, srcTail: compactTail });
    fullSyncActors += 1;
  }

  cum.calls += 1;
  cum.attempted += totalWritten;
  cum.changed += totalChanged;
  cum.skippedActors += skippedActors;
  cum.incrementalActors += incrementalActors;
  cum.fullSyncActors += fullSyncActors;
  cum.lastScope = 'studio';
  cum.lastAt = Date.now();
  lastSyncStatsByDb.set(db, {
    attempted: totalWritten,
    changed: totalChanged,
    skippedActors,
    incrementalActors,
    fullSyncActors,
    scope: 'studio',
    at: cum.lastAt,
  });
  return totalWritten;
}

/**
 * Incremental hook called when `oc_mind_graph_state` is written.
 * Indexes OC node memories/notes/captions if present so both sources are unified in SQLite.
 */
export function syncOcGraphMemories(db, graph, { wrapTx = false } = {}) {
  if (!db || !graph || !Array.isArray(graph.nodes)) return 0;
  ensureMemoryStoreSchema(db);
  const stmts = getPrepared(db);
  const now = Date.now();
  const rows = [];
  for (let i = 0; i < graph.nodes.length; i += 1) {
    const node = graph.nodes[i];
    if (!node || !node.id) continue;
    const actorId = String(node.linkedActorId || node.actorId || node.id).trim();
    if (!actorId) continue;
    if (Array.isArray(node.memories)) {
      for (let j = 0; j < node.memories.length; j += 1) {
        const m = node.memories[j];
        const entry = typeof m === 'string'
          ? { id: `ocm_${node.id}_${j}`, text: m, kind: 'oc_memory', visibility: 'public', tick: j }
          : { ...m, id: m?.id || `ocm_${node.id}_${j}`, kind: m?.kind || 'oc_memory' };
        const row = normalizeMemoryEntryRow(actorId, entry, j, now);
        if (row) rows.push(row);
      }
    }
    if (typeof node.note === 'string' && node.note.trim()) {
      const row = normalizeMemoryEntryRow(actorId, {
        id: `ocn_${node.id}`,
        text: node.note.trim(),
        caption: String(node.label || node.name || ''),
        kind: 'oc_note',
        visibility: node.private ? 'private' : 'public',
        tick: 0,
      }, 0, now);
      if (row) rows.push(row);
    }
  }
  if (!rows.length) {
    lastSyncStatsByDb.set(db, { attempted: 0, changed: 0, scope: 'oc_graph', at: now });
    return 0;
  }
  let changed = 0;
  const run = () => {
    for (let i = 0; i < rows.length; i += 1) {
      changed += upsertRowWithStmt(stmts.upsertEntry, rows[i]);
    }
  };
  if (wrapTx) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      run();
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  } else {
    run();
  }
  lastSyncStatsByDb.set(db, { attempted: rows.length, changed, scope: 'oc_graph', at: now });
  return rows.length;
}

function readKvFromDb(db, key) {
  const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const row = selectKv.get(key);
  if (!row || typeof row.value !== 'string') return null;
  const parsed = JSON.parse(row.value);
  if (!isShardHeader(parsed)) return parsed;
  const chunks = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const part = selectKv.get(shardKeyFor(key, i));
    if (!part || typeof part.value !== 'string') {
      throw Object.assign(new Error(`KV shard missing: ${key}#shard:${i}`), { code: 'KV_SHARD_CORRUPT' });
    }
    chunks.push(part.value);
  }
  const joined = joinShards(parsed, chunks);
  if (!joined.ok) {
    throw Object.assign(new Error(`KV shard corrupt: ${key} (${joined.code})`), { code: joined.code || 'KV_SHARD_CORRUPT' });
  }
  return JSON.parse(joined.rawJson);
}

function collectAllMemoryRowsFromKv(db) {
  const rp = readKvFromDb(db, 'rp_mainline_state') || createRpWorldState();
  const preset = rp.preset || 'windblume';
  const st = readKvFromDb(db, 'unified_studio_state') || createEmptyStudioState();
  const ocGraph = readKvFromDb(db, 'oc_mind_graph_state');
  const world = lifeWorld(st, rp);
  const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
  const now = Date.now();
  const allRows = [];

  for (let i = 0; i < actors.length; i += 1) {
    const card = actors[i];
    const merged = mergeTimelineEntries(card, preset);
    for (let j = 0; j < merged.length; j += 1) {
      const row = normalizeMemoryEntryRow(card.id, merged[j], j, now);
      if (row) allRows.push(row);
    }
  }

  if (ocGraph && Array.isArray(ocGraph.nodes)) {
    for (let i = 0; i < ocGraph.nodes.length; i += 1) {
      const node = ocGraph.nodes[i];
      if (!node || !node.id) continue;
      const actorId = String(node.linkedActorId || node.actorId || node.id).trim();
      if (!actorId) continue;
      if (Array.isArray(node.memories)) {
        for (let j = 0; j < node.memories.length; j += 1) {
          const m = node.memories[j];
          const entry = typeof m === 'string'
            ? { id: `ocm_${node.id}_${j}`, text: m, kind: 'oc_memory', visibility: 'public', tick: j }
            : { ...m, id: m?.id || `ocm_${node.id}_${j}`, kind: m?.kind || 'oc_memory' };
          const row = normalizeMemoryEntryRow(actorId, entry, j, now);
          if (row) allRows.push(row);
        }
      }
      if (typeof node.note === 'string' && node.note.trim()) {
        const row = normalizeMemoryEntryRow(actorId, {
          id: `ocn_${node.id}`,
          text: node.note.trim(),
          caption: String(node.label || node.name || ''),
          kind: 'oc_note',
          visibility: node.private ? 'private' : 'public',
          tick: 0,
        }, 0, now);
        if (row) allRows.push(row);
      }
    }
  }

  return { rows: allRows, preset };
}

function yieldEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function rebuildFtsContent(db) {
  db.exec(`INSERT INTO ${MEMORY_FTS_TABLE}(${MEMORY_FTS_TABLE}) VALUES('rebuild');`);
}

function pruneStaleIndexRows(db, stmts, authoritativeKeySet) {
  const existing = stmts.selectAllKeys.all();
  let deleted = 0;
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (let i = 0; i < existing.length; i += 1) {
      const r = existing[i];
      if (!r) continue;
      const key = rowKeyOf(r.actor_id, r.kind, r.entry_id);
      if (!authoritativeKeySet.has(key)) {
        stmts.deleteEntryByKey.run(r.actor_id, r.kind, r.entry_id);
        deleted += 1;
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
  return deleted;
}

/**
 * Full authoritative index rebuild (idempotent, testable, NOT for HTTP request path).
 * Reads authoritative rows from collectAllMemoryRowsFromKv(db), dedupes by (actor_id, kind, entry_id),
 * deletes stale index rows outside the authoritative set, upserts all authoritative rows, and
 * forces external-content FTS5 rebuild so content table and FTS table match row-for-row.
 * Only touches derived index tables; never modifies rp_kv or any other user table.
 */
export function rebuildMemoryIndexFull(db, { dbPath = '' } = {}) {
  if (!db) {
    return {
      ok: false,
      authoritativeTotal: 0,
      indexedTotal: 0,
      inserted: 0,
      changed: 0,
      deleted: 0,
      stale: 0,
      elapsedMs: 0,
    };
  }
  const t0 = Date.now();
  ensureMemoryStoreSchema(db);
  if (dbPath && String(dbPath).trim()) {
    getBackfillState(db).dbPath = String(dbPath).trim();
  }
  const stmts = getPrepared(db);
  const collected = collectAllMemoryRowsFromKv(db);
  const dedupedMap = dedupeMemoryRows(collected.rows);
  const authoritativeRows = Array.from(dedupedMap.values());
  const authoritativeTotal = authoritativeRows.length;

  const existingKeys = stmts.selectAllKeys.all();
  const staleRows = [];
  const existingKeySet = new Set();
  for (let i = 0; i < existingKeys.length; i += 1) {
    const r = existingKeys[i];
    if (!r) continue;
    const key = rowKeyOf(r.actor_id, r.kind, r.entry_id);
    existingKeySet.add(key);
    if (!dedupedMap.has(key)) {
      staleRows.push(r);
    }
  }
  const stale = staleRows.length;

  let inserted = 0;
  let changed = 0;
  let deleted = 0;

  db.exec('BEGIN IMMEDIATE;');
  try {
    for (let i = 0; i < staleRows.length; i += 1) {
      const r = staleRows[i];
      stmts.deleteEntryByKey.run(r.actor_id, r.kind, r.entry_id);
      deleted += 1;
    }
    for (let i = 0; i < authoritativeRows.length; i += 1) {
      const row = authoritativeRows[i];
      const key = rowKeyOf(row.actor_id, row.kind, row.entry_id);
      if (!existingKeySet.has(key)) inserted += 1;
      changed += upsertRowWithStmt(stmts.upsertEntry, row);
    }
    rebuildFtsContent(db);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }

  const indexedTotal = Number(stmts.countAll.get()?.n) || 0;
  resetMemorySyncCursors(db);
  const elapsedMs = Date.now() - t0;
  const state = getBackfillState(db);
  state.status = 'done';
  state.indexedTotal = indexedTotal;
  state.lastBackfillMs = elapsedMs;
  state.finishedAt = Date.now();
  try {
    stmts.upsertMeta.run('indexed_total', String(indexedTotal));
    stmts.upsertMeta.run('last_backfill_ms', String(elapsedMs));
    stmts.upsertMeta.run('backfill_status', 'done');
  } catch { /* ignore meta errors */ }

  return {
    ok: indexedTotal === authoritativeTotal,
    authoritativeTotal,
    indexedTotal,
    inserted,
    changed,
    deleted,
    stale,
    elapsedMs,
  };
}

function writeRowsWithinBudget(db, stmts, rows, startIdx, maxRows, timeBudgetMs) {
  const endLimit = Math.min(rows.length, startIdx + maxRows);
  const t0 = performance.now();
  let written = 0;
  let changed = 0;
  let idx = startIdx;
  db.exec('BEGIN IMMEDIATE;');
  try {
    while (idx < endLimit) {
      changed += upsertRowWithStmt(stmts.upsertEntry, rows[idx]);
      idx += 1;
      written += 1;
      if (idx < endLimit && (performance.now() - t0) >= timeBudgetMs) break;
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
  return { nextIdx: idx, written, changed };
}

function runWorkerBackfill(db, dbPath, {
  chunkSize = BACKFILL_CHUNK_SIZE,
  timeBudgetMs = BACKFILL_TIME_BUDGET_MS,
  clearExisting = false,
  state,
  stmts,
  t0,
  isCancelled,
} = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const size = Math.max(1, Math.min(50, Math.trunc(Number(chunkSize) || BACKFILL_CHUNK_SIZE)));
    const budget = Math.max(1, Math.min(4, Number(timeBudgetMs) || BACKFILL_TIME_BUDGET_MS));
    let worker = null;
    let settled = false;
    let cleared = !clearExisting;
    let writing = false;
    let cancelTimer = null;
    let cancelRequested = false;
    const seenAuthoritativeKeys = new Set();

    const finalize = (fn, val) => {
      if (settled) return;
      settled = true;
      state.cancelFn = null;
      if (cancelTimer) { clearTimeout(cancelTimer); cancelTimer = null; }
      const w = worker;
      worker = null;
      if (w) {
        w.removeAllListeners('message');
        w.removeAllListeners('error');
        w.removeAllListeners('exit');
        w.terminate().catch(() => {}).finally(() => fn(val));
        return;
      }
      fn(val);
    };

    const requestCancel = () => {
      if (cancelRequested || settled) return;
      cancelRequested = true;
      try {
        worker?.postMessage({ type: 'cancel' });
      } catch { /* ignore */ }
      cancelTimer = setTimeout(() => {
        finalize(resolveRun, {
          ok: false,
          cancelled: true,
          indexedTotal: getIndexedMemoryTotal(db),
          elapsedMs: Date.now() - t0,
          reason: 'cancelled',
        });
      }, 250);
      if (typeof cancelTimer.unref === 'function') cancelTimer.unref();
    };

    state.cancelFn = requestCancel;

    try {
      worker = new Worker(DEFAULT_BACKFILL_WORKER_PATH, {
        workerData: { dbPath, batchSize: size },
      });
      if (typeof worker.unref === 'function') worker.unref();
    } catch (err) {
      finalize(rejectRun, err);
      return;
    }

    worker.on('message', async (msg) => {
      if (settled || !msg || typeof msg !== 'object') return;
      if (msg.type === 'error') {
        finalize(rejectRun, new Error(msg.error || 'backfill_worker_error'));
        return;
      }
      if (msg.type === 'done') {
        if (msg.cancelled || cancelRequested || (typeof isCancelled === 'function' && isCancelled())) {
          finalize(resolveRun, {
            ok: false,
            cancelled: true,
            indexedTotal: getIndexedMemoryTotal(db),
            elapsedMs: Date.now() - t0,
            reason: 'cancelled',
          });
          return;
        }
        try {
          const deleted = pruneStaleIndexRows(db, stmts, seenAuthoritativeKeys);
          rebuildFtsContent(db);
          const authoritativeTotal = seenAuthoritativeKeys.size;
          const indexedTotal = Number(stmts.countAll.get()?.n) || 0;
          const elapsedMs = Date.now() - t0;
          state.status = 'done';
          state.indexedTotal = indexedTotal;
          state.lastBackfillMs = elapsedMs;
          state.finishedAt = Date.now();
          stmts.upsertMeta.run('indexed_total', String(indexedTotal));
          stmts.upsertMeta.run('last_backfill_ms', String(elapsedMs));
          stmts.upsertMeta.run('backfill_status', 'done');
          finalize(resolveRun, {
            ok: indexedTotal === authoritativeTotal,
            authoritativeTotal,
            indexedTotal,
            deleted,
            stale: deleted,
            elapsedMs,
            tokenizer: state.tokenizer,
            mode: 'worker',
          });
        } catch (err) {
          finalize(rejectRun, err);
        }
        return;
      }
      if (msg.type === 'batch') {
        if (cancelRequested || (typeof isCancelled === 'function' && isCancelled())) {
          requestCancel();
          return;
        }
        if (writing) return;
        writing = true;
        try {
          if (!cleared) {
            db.exec('BEGIN IMMEDIATE;');
            try {
              db.exec(`DELETE FROM ${MEMORY_ENTRIES_TABLE};`);
              db.exec('COMMIT;');
            } catch (err) {
              try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
              throw err;
            }
            cleared = true;
          }
          const rows = Array.isArray(msg.rows) ? msg.rows : [];
          for (let i = 0; i < rows.length; i += 1) {
            const r = rows[i];
            if (r) seenAuthoritativeKeys.add(rowKeyOf(r.actor_id, r.kind, r.entry_id));
          }
          let idx = 0;
          while (idx < rows.length) {
            if (cancelRequested || (typeof isCancelled === 'function' && isCancelled())) {
              requestCancel();
              return;
            }
            const step = writeRowsWithinBudget(db, stmts, rows, idx, size, budget);
            idx = step.nextIdx;
            await yieldEventLoop();
          }
          if (!settled && !cancelRequested && worker) {
            worker.postMessage({ type: 'ack' });
          }
        } catch (err) {
          finalize(rejectRun, err);
        } finally {
          writing = false;
        }
      }
    });

    worker.on('error', (err) => {
      finalize(rejectRun, err);
    });

    worker.on('exit', (code) => {
      if (settled) return;
      if (cancelRequested || (typeof isCancelled === 'function' && isCancelled())) {
        finalize(resolveRun, {
          ok: false,
          cancelled: true,
          indexedTotal: getIndexedMemoryTotal(db),
          elapsedMs: Date.now() - t0,
          reason: 'cancelled',
        });
        return;
      }
      if (code !== 0) {
        finalize(rejectRun, new Error(`backfill_worker_exit_${code}`));
        return;
      }
      finalize(rejectRun, new Error('backfill_worker_unexpected_exit'));
    });
  });
}

/**
 * Full rebuild (non-blocking).
 * Prefers a read-only worker_threads reader for file-backed DBs so KV shard reassembly,
 * JSON.parse, and normalization never touch the main event loop.
 * Writes are committed in small batches (<= 50 rows and <= 4ms budget) yielding via setTimeout(0).
 * Covers ALL entries (no 6000 cap). Safe to call on startup and explicitly from tests/maintenance.
 */
export async function rebuildMemoryStoreAsync(db, {
  chunkSize = BACKFILL_CHUNK_SIZE,
  timeBudgetMs = BACKFILL_TIME_BUDGET_MS,
  clearExisting = false,
  sourceRows = null,
  dbPath = '',
  useWorker = true,
  isCancelled = null,
} = {}) {
  if (!db) return { ok: false, indexedTotal: 0, elapsedMs: 0, reason: 'no_db' };
  ensureMemoryStoreSchema(db);
  const state = getBackfillState(db);
  if (state.promise) return state.promise;

  const t0 = Date.now();
  state.status = 'running';
  state.startedAt = t0;
  state.lastError = '';

  const stmts = getPrepared(db);
  const size = Math.max(1, Math.min(50, Math.trunc(Number(chunkSize) || BACKFILL_CHUNK_SIZE)));
  const budget = Math.max(1, Math.min(4, Number(timeBudgetMs) || BACKFILL_TIME_BUDGET_MS));
  const resolvedPath = useWorker && !Array.isArray(sourceRows) ? resolveDbFilePath(db, dbPath) : '';

  const runPromise = (async () => {
    try {
      if (resolvedPath && resolvedPath !== ':memory:') {
        try {
          return await runWorkerBackfill(db, resolvedPath, {
            chunkSize: size,
            timeBudgetMs: budget,
            clearExisting,
            state,
            stmts,
            t0,
            isCancelled,
          });
        } catch (workerErr) {
          if (typeof isCancelled === 'function' && isCancelled()) {
            return { ok: false, cancelled: true, indexedTotal: getIndexedMemoryTotal(db), elapsedMs: Date.now() - t0, reason: 'cancelled' };
          }
          state.lastError = String(workerErr?.message || workerErr || 'worker_fallback').slice(0, 120);
        }
      }

      const collected = Array.isArray(sourceRows)
        ? { rows: sourceRows }
        : collectAllMemoryRowsFromKv(db);
      const dedupedMap = dedupeMemoryRows(collected.rows);
      const rows = Array.from(dedupedMap.values());
      const authoritativeTotal = rows.length;

      if (clearExisting) {
        db.exec('BEGIN IMMEDIATE;');
        try {
          db.exec(`DELETE FROM ${MEMORY_ENTRIES_TABLE};`);
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
          throw err;
        }
      }

      let idx = 0;
      while (idx < rows.length) {
        if (typeof isCancelled === 'function' && isCancelled()) {
          return { ok: false, cancelled: true, indexedTotal: getIndexedMemoryTotal(db), elapsedMs: Date.now() - t0, reason: 'cancelled' };
        }
        const step = writeRowsWithinBudget(db, stmts, rows, idx, size, budget);
        idx = step.nextIdx;
        if (idx < rows.length) await yieldEventLoop();
      }

      const deleted = pruneStaleIndexRows(db, stmts, dedupedMap);
      rebuildFtsContent(db);

      const indexedTotal = Number(stmts.countAll.get()?.n) || 0;
      const elapsedMs = Date.now() - t0;
      state.status = 'done';
      state.indexedTotal = indexedTotal;
      state.lastBackfillMs = elapsedMs;
      state.finishedAt = Date.now();
      stmts.upsertMeta.run('indexed_total', String(indexedTotal));
      stmts.upsertMeta.run('last_backfill_ms', String(elapsedMs));
      stmts.upsertMeta.run('backfill_status', 'done');
      return {
        ok: indexedTotal === authoritativeTotal,
        authoritativeTotal,
        indexedTotal,
        deleted,
        stale: deleted,
        elapsedMs,
        tokenizer: state.tokenizer,
        mode: 'chunked',
      };
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      state.status = 'error';
      state.lastError = String(err?.message || err || 'backfill_error').slice(0, 160);
      state.lastBackfillMs = elapsedMs;
      state.finishedAt = Date.now();
      return { ok: false, indexedTotal: getIndexedMemoryTotal(db), elapsedMs, reason: state.lastError };
    } finally {
      state.cancelFn = null;
      state.promise = null;
    }
  })();

  state.promise = runPromise;
  return runPromise;
}

/**
 * Splits a user query into safe quoted FTS5 phrases/tokens.
 * Trigram requires >= 3 characters per token for MATCH hits; shorter tokens use LIKE fallback.
 */
export function buildFtsMatchTerms(query, tokenizer = 'trigram') {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return { matchExpr: '', shortTokens: [], tokens: [] };
  const tokens = raw.split(/\s+/).map((t) => t.replace(/"/g, '').trim()).filter(Boolean);
  if (!tokens.length) return { matchExpr: '', shortTokens: [], tokens: [] };
  if (tokenizer === 'trigram') {
    const trigramTokens = tokens.filter((t) => Array.from(t).length >= 3);
    const shortTokens = tokens.filter((t) => Array.from(t).length < 3);
    const matchExpr = trigramTokens.map((t) => `"${t}"`).join(' OR ');
    return { matchExpr, shortTokens, tokens };
  }
  const matchExpr = tokens.map((t) => `"${t}"`).join(' OR ');
  return { matchExpr, shortTokens: [], tokens };
}

function buildFilterSql({ actorId = '', viewer = 'self', branch = '', witness = '', kind = '', excludeKinds = null }, alias = 'm') {
  const clauses = [];
  const params = [];
  if (actorId) {
    clauses.push(`${alias}.actor_id = ?`);
    params.push(String(actorId));
  }
  const safeViewer = String(viewer || 'self');
  if (safeViewer !== 'self') {
    clauses.push(`${alias}.visibility != 'private'`);
    if (safeViewer !== 'gm' && safeViewer !== 'omniscient') {
      clauses.push(`(${alias}.visibility != 'witness' OR ${alias}.witness = ? OR ${alias}.witness = 'public')`);
      params.push(safeViewer);
    }
  }
  if (branch) {
    clauses.push(`${alias}.branch = ?`);
    params.push(String(branch));
  }
  if (witness) {
    clauses.push(`${alias}.witness = ?`);
    params.push(String(witness));
  }
  if (kind) {
    clauses.push(`${alias}.kind = ?`);
    params.push(String(kind));
  }
  if (Array.isArray(excludeKinds) && excludeKinds.length > 0) {
    const clean = excludeKinds.map((k) => String(k || '').trim()).filter(Boolean);
    if (clean.length > 0) {
      clauses.push(`${alias}.kind NOT IN (${clean.map(() => '?').join(', ')})`);
      params.push(...clean);
    }
  }
  return {
    sql: clauses.length ? clauses.join(' AND ') : '1=1',
    params,
  };
}

function normalizeLimit(raw, fallback = 50) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : fallback;
}

function normalizeOffset(rawOffset, rawPage, limit) {
  const offset = Number(rawOffset);
  if (Number.isSafeInteger(offset) && offset >= 0) return offset;
  const page = Number(rawPage);
  if (Number.isSafeInteger(page) && page > 0) return (page - 1) * limit;
  return 0;
}

function countVectors(db) {
  try {
    const row = getPrepared(db).countVectors.get();
    return Number(row?.n) || 0;
  } catch {
    return 0;
  }
}

function getQueryVecCache(db) {
  let cache = queryVecCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    queryVecCacheByDb.set(db, cache);
  }
  return cache;
}

function getQueryEmbedInFlight(db) {
  let set = queryEmbedInFlightByDb.get(db);
  if (!set) {
    set = new Set();
    queryEmbedInFlightByDb.set(db, set);
  }
  return set;
}

function getQueryEmbedMeta(db) {
  let meta = queryEmbedMetaByDb.get(db);
  if (!meta) {
    meta = {
      scheduled: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      lastSkipReason: '',
      lastError: '',
      degraded: false,
      lastScheduledAt: 0,
    };
    queryEmbedMetaByDb.set(db, meta);
  }
  return meta;
}

function normalizeQueryCacheText(q) {
  return String(q || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function makeQueryVecCacheKey(modelName, q) {
  return `${String(modelName || '').trim()}|${normalizeQueryCacheText(q)}`;
}

function readQueryVecCacheEntry(db, key, nowMs, ttlMs) {
  const cache = getQueryVecCache(db);
  if (!cache.has(key)) return null;
  const entry = cache.get(key);
  const ts = Number(entry?.ts) || 0;
  const safeTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_QUERY_VEC_CACHE_TTL_MS;
  if (!entry || !entry.vec || (nowMs - ts) >= safeTtl) {
    cache.delete(key);
    return null;
  }
  // LRU refresh: delete and re-insert to move to most-recently-used tail.
  cache.delete(key);
  cache.set(key, entry);
  return entry.vec;
}

function writeQueryVecCacheEntry(db, key, vec, nowMs, maxEntries) {
  if (!db || !key || (!Array.isArray(vec) && !(vec instanceof Float32Array)) || vec.length === 0) return false;
  const cache = getQueryVecCache(db);
  const safeMax = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_QUERY_VEC_CACHE_MAX;
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { vec, ts: Number.isFinite(nowMs) ? nowMs : Date.now() });
  while (cache.size > safeMax) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  return true;
}

export function setQueryVectorCacheEntry(db, q, vec, {
  model = '',
  now = Date.now(),
  maxEntries = DEFAULT_QUERY_VEC_CACHE_MAX,
} = {}) {
  if (!db) return false;
  const active = model ? String(model).trim() : (getActiveVectorModel(db).model || LOCAL_EMBED_MODEL);
  const norm = normalizeQueryCacheText(q);
  if (!norm) return false;
  const key = makeQueryVecCacheKey(active, q);
  return writeQueryVecCacheEntry(db, key, vec, Number(now), maxEntries);
}

export function getQueryVectorCacheStats(db) {
  if (!db) {
    return {
      entries: 0,
      inFlight: 0,
      globalInFlight: globalQueryEmbedInFlightCount,
      scheduled: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      lastSkipReason: '',
      degraded: false,
      lastError: '',
    };
  }
  const cache = getQueryVecCache(db);
  const inFlight = getQueryEmbedInFlight(db);
  const meta = getQueryEmbedMeta(db);
  return {
    entries: cache.size,
    inFlight: inFlight.size,
    globalInFlight: globalQueryEmbedInFlightCount,
    scheduled: meta.scheduled,
    completed: meta.completed,
    failed: meta.failed,
    skipped: meta.skipped,
    lastSkipReason: meta.lastSkipReason,
    degraded: meta.degraded,
    lastError: meta.lastError,
  };
}

export function clearQueryVectorCache(db) {
  if (!db) return;
  queryVecCacheByDb.delete(db);
  const inFlight = queryEmbedInFlightByDb.get(db);
  if (inFlight && inFlight.size > 0) {
    globalQueryEmbedInFlightCount = Math.max(0, globalQueryEmbedInFlightCount - inFlight.size);
  }
  queryEmbedInFlightByDb.delete(db);
  queryEmbedMetaByDb.delete(db);
}

// Keep a single shared background query embedder per cache target so repeated
// cold queries reuse the same worker_threads ONNX instance instead of respawning.
const sharedBgEmbedderByKey = new Map();

async function acquireSharedBgEmbedder(vendorDir, modelDir, cacheDir) {
  const key = `${vendorDir || ''}|${modelDir || ''}|${cacheDir || ''}`;
  if (sharedBgEmbedderByKey.has(key)) return sharedBgEmbedderByKey.get(key);
  const avail = isLocalEmbedderAvailable(vendorDir, modelDir);
  if (!avail.available) {
    const err = new Error(avail.reason || 'local_embedder_unavailable');
    err.code = 'LOCAL_EMBED_UNAVAILABLE';
    throw err;
  }
  const inst = await createLocalEmbedder({ vendorDir, modelDir, cacheDir });
  sharedBgEmbedderByKey.set(key, inst);
  return inst;
}

function scheduleBackgroundQueryEmbed(db, q, {
  modelName,
  cacheKey,
  expectedDim,
  nowFn,
  lastActivityFn = getLastRequestActivityAt,
  idleMs = resolveQueryEmbedIdleMs(),
  cooldownMs = resolveQueryEmbedCooldownMs(),
  maxEntries,
  vendorDir = DEFAULT_VENDOR_DIR,
  modelDir = DEFAULT_MODEL_DIR,
  cacheDir,
  bgEmbedder = null,
  onScheduled = null,
  onComplete = null,
} = {}) {
  if (!db || !q || !cacheKey) return { scheduled: false, reason: 'invalid_args' };
  const inFlight = getQueryEmbedInFlight(db);
  const meta = getQueryEmbedMeta(db);
  const readNow = typeof nowFn === 'function' ? nowFn : Date.now;
  const readLastActivity = typeof lastActivityFn === 'function' ? lastActivityFn : getLastRequestActivityAt;
  const nowMs = Number(readNow()) || 0;
  const lastActMs = Number(readLastActivity()) || 0;
  const safeIdleMs = Math.max(0, Number.isFinite(Number(idleMs)) ? Number(idleMs) : DEFAULT_QUERY_EMBED_IDLE_MS);
  const safeCooldownMs = Math.max(
    0,
    Number.isFinite(Number(cooldownMs)) ? Number(cooldownMs) : DEFAULT_QUERY_EMBED_COOLDOWN_MS,
  );

  // Strict global single-flight gate: at most 1 background query embed across all DBs/keys.
  if (globalQueryEmbedInFlightCount >= 1 || inFlight.has(cacheKey)) {
    meta.skipped += 1;
    meta.lastSkipReason = 'global_in_flight';
    return { scheduled: false, reason: 'global_in_flight' };
  }
  // Strict idle gate: only start when no request activity occurred within idleMs.
  if (safeIdleMs > 0 && lastActMs > 0 && (nowMs - lastActMs) < safeIdleMs) {
    meta.skipped += 1;
    meta.lastSkipReason = 'request_active';
    return { scheduled: false, reason: 'request_active' };
  }
  // Strict global cooldown gate: avoid repeated launches after a recent start.
  if (safeCooldownMs > 0 && globalQueryEmbedLastStartedAt > 0
    && (nowMs - globalQueryEmbedLastStartedAt) < safeCooldownMs) {
    meta.skipped += 1;
    meta.lastSkipReason = 'cooldown';
    return { scheduled: false, reason: 'cooldown' };
  }

  inFlight.add(cacheKey);
  globalQueryEmbedInFlightCount += 1;
  globalQueryEmbedLastStartedAt = nowMs;
  meta.scheduled += 1;
  meta.lastScheduledAt = nowMs;
  if (typeof onScheduled === 'function') {
    try { onScheduled({ key: cacheKey, query: q, model: modelName }); } catch { /* ignore */ }
  }

  let settled = false;
  const finishInFlight = () => {
    if (settled) return;
    settled = true;
    inFlight.delete(cacheKey);
    globalQueryEmbedInFlightCount = Math.max(0, globalQueryEmbedInFlightCount - 1);
  };

  const timer = setTimeout(async () => {
    let settledOk = false;
    try {
      const activeEmbedder = bgEmbedder
        || await acquireSharedBgEmbedder(vendorDir, modelDir, cacheDir);
      const vecs = typeof activeEmbedder.embedMany === 'function'
        ? await activeEmbedder.embedMany([q], { maxBatch: 1, timeoutMs: 8000 })
        : [await activeEmbedder.embed(q, { timeoutMs: 8000 })];
      const vec = Array.isArray(vecs) ? vecs[0] : null;
      const validVec = (Array.isArray(vec) || vec instanceof Float32Array)
        && vec.length > 0
        && (!expectedDim || vec.length === expectedDim)
        && hasNonZeroVector(vec);
      if (!validVec) {
        meta.failed += 1;
        meta.degraded = true;
        meta.lastError = 'vector_query_bg_invalid_vector';
        if (typeof onComplete === 'function') {
          try { onComplete({ ok: false, key: cacheKey, query: q, error: meta.lastError }); } catch { /* ignore */ }
        }
        return;
      }
      const ts = Number(readNow()) || Date.now();
      writeQueryVecCacheEntry(db, cacheKey, vec, ts, maxEntries);
      meta.completed += 1;
      meta.degraded = false;
      meta.lastError = '';
      settledOk = true;
      if (typeof onComplete === 'function') {
        try { onComplete({ ok: true, key: cacheKey, query: q, model: modelName }); } catch { /* ignore */ }
      }
    } catch (err) {
      meta.failed += 1;
      meta.degraded = true;
      meta.lastError = String(err?.message || err || 'vector_query_bg_embed_failed').slice(0, 120);
      if (!bgEmbedder && err?.code === 'LOCAL_EMBED_DISPOSED') {
        const key = `${vendorDir || ''}|${modelDir || ''}|${cacheDir || ''}`;
        sharedBgEmbedderByKey.delete(key);
      }
      if (typeof onComplete === 'function') {
        try { onComplete({ ok: false, key: cacheKey, query: q, error: meta.lastError }); } catch { /* ignore */ }
      }
    } finally {
      finishInFlight();
    }
    return settledOk;
  }, 0);
  if (typeof timer.unref === 'function') timer.unref();
  return { scheduled: true, reason: '' };
}

function decodeVectorBlob(blob, expectedDim) {
  if (!blob) return null;
  const bytes = blob instanceof Uint8Array
    ? blob
    : new Uint8Array(blob.buffer || blob, blob.byteOffset || 0, blob.byteLength || blob.length || 0);
  const floatCount = Math.floor(bytes.byteLength / 4);
  if (expectedDim > 0 && floatCount !== expectedDim) return null;
  if (floatCount <= 0) return null;
  const copy = new Uint8Array(floatCount * 4);
  copy.set(bytes.subarray(0, floatCount * 4));
  return new Float32Array(copy.buffer);
}

function dotCosineFloat32(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function hasNonZeroVector(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return false;
  for (let i = 0; i < vec.length; i += 1) {
    if (Number(vec[i]) !== 0) return true;
  }
  return false;
}

function isTimeoutError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const name = String(err.name || '');
  const msg = String(err.message || err || '');
  return (
    code === 'LOCAL_EMBED_TIMEOUT'
    || code === 'ABORT_ERR'
    || name === 'AbortError'
    || name === 'TimeoutError'
    || /timeout|budget|abort/i.test(msg)
  );
}

function getActiveVectorModel(db) {
  try {
    const row = db.prepare(`SELECT model, dim FROM ${MEMORY_VECTORS_TABLE} LIMIT 1`).get();
    if (!row) return { model: '', dim: 0 };
    return { model: String(row.model || ''), dim: Number(row.dim) || 0 };
  } catch {
    return { model: '', dim: 0 };
  }
}

function runVectorTopKScan(db, queryVec, {
  whereSql = '1=1',
  whereParams = [],
  similarityFloor = VECTOR_SIMILARITY_FLOOR,
  topK = VECTOR_TOP_K_CAP,
  scanCap = VECTOR_SCAN_CAP,
  deadlineMs = Infinity,
  expectedModel = '',
} = {}) {
  const dim = queryVec.length;
  const modelClause = expectedModel ? ' AND v.model = ?' : '';
  const modelParams = expectedModel ? [expectedModel] : [];
  const sql = [
    `SELECT m.*, v.dim AS vec_dim, v.vector AS vec_blob, v.model AS vec_model`,
    `FROM ${MEMORY_VECTORS_TABLE} v`,
    `JOIN ${MEMORY_ENTRIES_TABLE} m`,
    `  ON m.actor_id = v.actor_id AND m.kind = v.kind AND m.entry_id = v.entry_id`,
    `WHERE v.dim = ?${modelClause} AND ${whereSql}`,
    `ORDER BY m.tick DESC, m.seq DESC`,
    `LIMIT ?`,
  ].join(' ');
  const candidates = db.prepare(sql).all(dim, ...modelParams, ...whereParams, scanCap);
  const scored = [];
  for (let i = 0; i < candidates.length; i += 1) {
    if ((i & 31) === 0 && performance.now() > deadlineMs) {
      return { ok: false, hits: [], timedOut: true, reason: 'vector_query_budget_exceeded' };
    }
    const row = candidates[i];
    const vec = decodeVectorBlob(row.vec_blob, dim);
    if (!vec) continue;
    const score = dotCosineFloat32(queryVec, vec);
    if (score >= similarityFloor) {
      scored.push({ key: rowKeyOf(row.actor_id, row.kind, row.entry_id), row, score });
    }
  }
  scored.sort((a, b) => (b.score - a.score) || ((Number(b.row.tick) || 0) - (Number(a.row.tick) || 0)));
  const hits = scored.slice(0, topK);
  return { ok: true, hits, timedOut: false, reason: '' };
}

function fuseLexicalAndVectorRrf(lexicalRows, vectorHits, { rrfK = RRF_K } = {}) {
  // Reuses the exact RRF formula (1 / (k + rank + 1), k=60) from src/core/memory_index.mjs.
  const k = Number.isFinite(rrfK) && rrfK > 0 ? rrfK : RRF_K;
  const fused = new Map();
  const rowByKey = new Map();
  const orderByKey = new Map();

  for (let i = 0; i < lexicalRows.length; i += 1) {
    const row = lexicalRows[i];
    if (!row) continue;
    const key = rowKeyOf(row.actor_id, row.kind, row.entry_id);
    if (!rowByKey.has(key)) {
      rowByKey.set(key, row);
      orderByKey.set(key, Number(row.tick) || 0);
    }
    fused.set(key, (fused.get(key) || 0) + 1 / (k + i + 1));
  }

  for (let i = 0; i < vectorHits.length; i += 1) {
    const hit = vectorHits[i];
    if (!hit || !hit.row) continue;
    const key = hit.key || rowKeyOf(hit.row.actor_id, hit.row.kind, hit.row.entry_id);
    if (!rowByKey.has(key)) {
      rowByKey.set(key, hit.row);
      orderByKey.set(key, Number(hit.row.tick) || 0);
    }
    fused.set(key, (fused.get(key) || 0) + 1 / (k + i + 1));
  }

  const ranked = [];
  for (const [key, score] of fused.entries()) {
    const row = rowByKey.get(key);
    if (row) ranked.push({ row, score, tick: orderByKey.get(key) || 0 });
  }
  ranked.sort((a, b) => (b.score - a.score) || (b.tick - a.tick));
  return ranked.map((r) => r.row);
}

function resolveSyncQueryVector(db, q, {
  vecCount,
  queryEmbedder,
  embedBudgetMs,
  deadlineMs,
  activeModel,
  nowFn = Date.now,
  lastActivityFn = getLastRequestActivityAt,
  queryEmbedIdleMs = resolveQueryEmbedIdleMs(),
  queryEmbedCooldownMs = resolveQueryEmbedCooldownMs(),
  cacheMax = DEFAULT_QUERY_VEC_CACHE_MAX,
  cacheTtlMs = DEFAULT_QUERY_VEC_CACHE_TTL_MS,
  scheduleBgEmbed = true,
  bgEmbedder = null,
  onQueryEmbedScheduled = null,
  onQueryEmbedComplete = null,
  vendorDir = DEFAULT_VENDOR_DIR,
  modelDir = DEFAULT_MODEL_DIR,
  cacheDir,
}) {
  if (vecCount <= 0 || !q) {
    return {
      ok: false,
      vec: null,
      reason: 'vector_stage_not_ready',
      providerId: 'deferred',
      cacheHit: false,
    };
  }
  // Never spawn ONNX or perform async embedding on the synchronous request path.
  if (typeof queryEmbedder === 'function') {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && embedBudgetMs > 0
      ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, embedBudgetMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const remaining = Math.max(0, Math.floor(deadlineMs - performance.now()));
      if (remaining <= 0) {
        return {
          ok: false, vec: null, reason: 'vector_query_budget_exceeded',
          providerId: 'injected', cacheHit: false,
        };
      }
      const res = queryEmbedder(q, {
        budgetMs: remaining,
        timeoutMs: remaining,
        signal: controller?.signal,
      });
      if (res && typeof res.then === 'function') {
        res.catch(() => {});
        return {
          ok: false, vec: null, reason: 'vector_query_budget_exceeded',
          providerId: 'injected', cacheHit: false,
        };
      }
      if (performance.now() > deadlineMs) {
        return {
          ok: false, vec: null, reason: 'vector_query_budget_exceeded',
          providerId: 'injected', cacheHit: false,
        };
      }
      if (!Array.isArray(res) && !(res instanceof Float32Array)) {
        return {
          ok: false, vec: null, reason: 'vector_query_invalid_vector',
          providerId: 'injected', cacheHit: false,
        };
      }
      return { ok: true, vec: res, reason: '', providerId: 'injected', cacheHit: false };
    } catch (err) {
      const reason = isTimeoutError(err) ? 'vector_query_budget_exceeded' : 'vector_query_embed_failed';
      return { ok: false, vec: null, reason, providerId: 'injected', cacheHit: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const modelName = activeModel.model || LOCAL_EMBED_MODEL;
  const cacheKey = makeQueryVecCacheKey(modelName, q);
  const cached = readQueryVecCacheEntry(db, cacheKey, nowMs, cacheTtlMs);
  if (cached) {
    return {
      ok: true,
      vec: cached,
      reason: '',
      providerId: 'background_vector_cache',
      cacheHit: true,
    };
  }
  if (activeModel.model === 'local_hash' && activeModel.dim === EMBED_DIM) {
    const vec = embedText(q);
    return { ok: true, vec, reason: '', providerId: 'local_hash', cacheHit: false };
  }
  const hasActiveBg = typeof bgEmbedder === 'object' && bgEmbedder !== null;
  let skipped = false;
  let skipReason = '';
  if (scheduleBgEmbed && normalizeQueryCacheText(q)) {
    const res = scheduleBackgroundQueryEmbed(db, q, {
      modelName,
      cacheKey,
      expectedDim: activeModel.dim,
      nowFn,
      lastActivityFn,
      idleMs: queryEmbedIdleMs,
      cooldownMs: queryEmbedCooldownMs,
      maxEntries: cacheMax,
      vendorDir,
      modelDir,
      cacheDir,
      bgEmbedder: hasActiveBg ? bgEmbedder : null,
      onScheduled: onQueryEmbedScheduled,
      onComplete: onQueryEmbedComplete,
    });
    if (!res.scheduled) {
      skipped = true;
      skipReason = res.reason || '';
    }
  }
  return {
    ok: false,
    vec: null,
    reason: 'vector_query_embed_unavailable',
    providerId: 'background_vector_cache',
    cacheHit: false,
    skipped,
    skipReason,
  };
}

/**
 * Runs a bounded LIKE fallback query inside a background worker_threads worker
 * (reusing memory_backfill_worker.mjs with mode='like_fallback') so full-table LIKE
 * scans never execute synchronously on the HTTP request thread.
 */
export function runLikeFallbackWorker(dbPath, {
  tokens = [],
  filters = {},
  limit = 50,
  offset = 0,
  order = 'desc',
  scanLimit = FALLBACK_LIKE_SCAN_LIMIT,
  timeoutMs = FALLBACK_LIKE_TIMEOUT_MS,
  signal = null,
} = {}) {
  const safePath = String(dbPath || '').trim();
  const safeTokens = Array.isArray(tokens)
    ? tokens.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  const cap = Number.isSafeInteger(Number(scanLimit)) && Number(scanLimit) > 0
    ? Number(scanLimit)
    : FALLBACK_LIKE_SCAN_LIMIT;
  const timeout = Number.isSafeInteger(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : FALLBACK_LIKE_TIMEOUT_MS;

  if (!safePath || safePath === ':memory:' || !safeTokens.length) {
    return Promise.resolve({
      ok: false,
      rows: [],
      total: 0,
      scannedCap: cap,
      timedOut: false,
      cancelled: false,
      reason: !safeTokens.length ? 'no_tokens' : 'no_db_path',
    });
  }

  return new Promise((resolveRun) => {
    let worker = null;
    let settled = false;
    let timer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
      const w = worker;
      worker = null;
      if (w) {
        w.removeAllListeners('message');
        w.removeAllListeners('error');
        w.removeAllListeners('exit');
        w.terminate().catch(() => {}).finally(() => resolveRun(payload));
        return;
      }
      resolveRun(payload);
    };

    const onAbort = () => {
      try { worker?.postMessage({ type: 'cancel' }); } catch { /* ignore */ }
      finish({ ok: false, rows: [], total: 0, scannedCap: cap, timedOut: false, cancelled: true, reason: 'cancelled' });
    };

    if (signal?.aborted) {
      finish({ ok: false, rows: [], total: 0, scannedCap: cap, timedOut: false, cancelled: true, reason: 'cancelled' });
      return;
    }

    try {
      worker = new Worker(DEFAULT_BACKFILL_WORKER_PATH, {
        workerData: {
          mode: 'like_fallback',
          dbPath: safePath,
          tokens: safeTokens,
          filters,
          limit,
          offset,
          order,
          scanLimit: cap,
          timeoutMs: timeout,
        },
      });
      if (typeof worker.unref === 'function') worker.unref();
    } catch (err) {
      finish({
        ok: false,
        rows: [],
        total: 0,
        scannedCap: cap,
        timedOut: false,
        cancelled: false,
        reason: String(err?.message || err || 'like_worker_spawn_failed').slice(0, 120),
      });
      return;
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      try { worker?.postMessage({ type: 'cancel' }); } catch { /* ignore */ }
      finish({ ok: false, rows: [], total: 0, scannedCap: cap, timedOut: true, cancelled: true, reason: 'like_worker_timeout' });
    }, timeout + 250);
    if (typeof timer.unref === 'function') timer.unref();

    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'like_result') {
        finish({
          ok: !msg.timedOut && !msg.cancelled,
          rows: Array.isArray(msg.rows) ? msg.rows : [],
          total: Number(msg.total) || 0,
          scannedCap: Number(msg.scannedCap) || cap,
          timedOut: Boolean(msg.timedOut),
          cancelled: Boolean(msg.cancelled),
          reason: msg.timedOut ? 'like_worker_timeout' : (msg.cancelled ? 'cancelled' : ''),
        });
        return;
      }
      if (msg.type === 'error') {
        finish({
          ok: false,
          rows: [],
          total: 0,
          scannedCap: cap,
          timedOut: false,
          cancelled: false,
          reason: String(msg.error || 'like_worker_error').slice(0, 120),
        });
      }
    });

    worker.on('error', (err) => {
      finish({
        ok: false,
        rows: [],
        total: 0,
        scannedCap: cap,
        timedOut: false,
        cancelled: false,
        reason: String(err?.message || err || 'like_worker_error').slice(0, 120),
      });
    });

    worker.on('exit', (code) => {
      if (settled) return;
      finish({
        ok: false,
        rows: [],
        total: 0,
        scannedCap: cap,
        timedOut: false,
        cancelled: code !== 0,
        reason: code === 0 ? 'like_worker_unexpected_exit' : `like_worker_exit_${code}`,
      });
    });
  });
}

function scheduleLikeFallbackWorker(db, dbPath, opts) {
  if (!dbPath || dbPath === ':memory:') return;
  let active = likeWorkerCache.get(db);
  if (active?.controller) {
    try { active.controller.abort(); } catch { /* ignore */ }
  }
  const controller = new AbortController();
  const entry = { controller, timer: null };
  likeWorkerCache.set(db, entry);
  const timer = setTimeout(() => {
    entry.timer = null;
    runLikeFallbackWorker(dbPath, { ...opts, signal: controller.signal })
      .catch(() => null)
      .finally(() => {
        if (likeWorkerCache.get(db) === entry) {
          likeWorkerCache.delete(db);
        }
      });
  }, 0);
  entry.timer = timer;
  if (typeof timer.unref === 'function') timer.unref();
}

/**
 * Stage-1+2 synchronous top-k query directly against SQLite FTS5, optionally fused with
 * top-k vector recall via RRF (k=60) when vectors are ready and within budget.
 * Never reassembles KV shards, never reads unified_studio_state, never spawns ONNX on
 * the request thread, and never executes synchronous LIKE table scans on the request thread.
 */
export function queryMemoryStore(db, opts = {}) {
  const t0 = Date.now();
  const perfStart = performance.now();
  ensureMemoryStoreSchema(db);
  const state = getBackfillState(db);
  const tokenizer = state.tokenizer || DEFAULT_TOKENIZER;
  const stmts = getPrepared(db);

  const actorId = String(opts.actorId || '').trim();
  const viewer = String(opts.viewer || 'self').trim() || 'self';
  const q = String(opts.q || opts.query || '').trim();
  const branch = String(opts.branch || '').trim();
  const witness = String(opts.witness || '').trim();
  const kind = String(opts.kind || '').trim();
  const excludeKinds = Array.isArray(opts.excludeKinds) ? opts.excludeKinds : undefined;
  const order = opts.order === 'asc' ? 'asc' : 'desc';
  const limit = normalizeLimit(opts.limit, 50);
  const offset = normalizeOffset(opts.offset, opts.page, limit);
  const orderDir = order === 'asc' ? 'ASC' : 'DESC';
  const embedBudgetMs = Number.isFinite(Number(opts.embedBudgetMs)) && Number(opts.embedBudgetMs) > 0
    ? Math.min(2000, Number(opts.embedBudgetMs))
    : DEFAULT_VECTOR_QUERY_BUDGET_MS;
  const deadlineMs = perfStart + embedBudgetMs;
  const similarityFloor = typeof opts.vectorSimilarity === 'number' && Number.isFinite(opts.vectorSimilarity)
    ? opts.vectorSimilarity
    : VECTOR_SIMILARITY_FLOOR;
  const vectorTopK = Number.isSafeInteger(Number(opts.vectorTopK)) && Number(opts.vectorTopK) > 0
    ? Math.min(200, Number(opts.vectorTopK))
    : Math.max(limit + offset, VECTOR_TOP_K_CAP);
  const queryEmbedEnabled = isQueryEmbedEnabled(opts.queryEmbedEnabled);
  const vectorEnabled = queryEmbedEnabled && opts.hybrid !== false && opts.disableVector !== true;
  const queryEmbedder = typeof opts.queryEmbedder === 'function'
    ? opts.queryEmbedder
    : (typeof opts.embed === 'function' ? opts.embed : null);
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
  const lastActivityFn = typeof opts.lastActivityFn === 'function'
    ? opts.lastActivityFn
    : getLastRequestActivityAt;
  const queryEmbedIdleMs = resolveQueryEmbedIdleMs(opts.queryEmbedIdleMs);
  const queryEmbedCooldownMs = resolveQueryEmbedCooldownMs(opts.queryEmbedCooldownMs);
  const cacheMax = Number.isSafeInteger(Number(opts.queryVecCacheMax)) && Number(opts.queryVecCacheMax) > 0
    ? Number(opts.queryVecCacheMax)
    : DEFAULT_QUERY_VEC_CACHE_MAX;
  const cacheTtlMs = Number.isFinite(Number(opts.queryVecCacheTtlMs)) && Number(opts.queryVecCacheTtlMs) > 0
    ? Number(opts.queryVecCacheTtlMs)
    : DEFAULT_QUERY_VEC_CACHE_TTL_MS;
  const scheduleBgEmbed = queryEmbedEnabled && opts.scheduleBgQueryEmbed !== false;
  const bgEmbedder = opts.bgQueryEmbedder || null;
  const onQueryEmbedScheduled = typeof opts.onQueryEmbedScheduled === 'function'
    ? opts.onQueryEmbedScheduled
    : null;
  const onQueryEmbedComplete = typeof opts.onQueryEmbedComplete === 'function'
    ? opts.onQueryEmbedComplete
    : null;

  // Snapshot activity BEFORE marking the current request so idle-gated background
  // scheduling sees the true quiet period since the previous request.
  const prevLastActivityAt = Number(lastActivityFn()) || 0;
  const queryLastActivityFn = () => prevLastActivityAt;

  if (opts.markActivity !== false) {
    markRequestActivity(nowFn());
  }

  const indexedTotal = Number(stmts.countAll.get()?.n) || 0;
  const vecCount = countVectors(db);

  const { sql: whereSql, params: whereParams } = buildFilterSql({
    actorId, viewer, branch, witness, kind, excludeKinds,
  }, 'm');

  // Cold-start lookup MUST remain non-blocking and fast: never synchronously reassemble
  // KV shards or seed 250 rows on the HTTP request path. Query whatever is already indexed;
  // when the table is empty or backfill is still running, return immediately with
  // degraded:true + reason:'fts_backfill_in_progress' and ensure async backfill is scheduled.
  let rows = [];
  let lexicalRows = [];
  let lexicalTotal = 0;
  let total = 0;
  let stage = 'fts';
  let engine = 'sqlite_fts5';
  let sqlUsed = '';
  let queryTokens = [];
  let shortTokens = [];
  let matchExpr = '';
  let queryReason = '';
  let queryDegraded = false;
  let hybrid = false;
  let vectorHits = [];
  let vectorReason = '';
  let vectorDegraded = false;
  const isDisabledVector = !queryEmbedEnabled && vecCount > 0
    && opts.hybrid !== false && opts.disableVector !== true;
  const vectorProviderIdInitial = isDisabledVector
    ? 'disabled'
    : (vecCount > 0 ? 'background_vector_cache' : 'deferred');
  let vectorProviderId = vectorProviderIdInitial;
  let vectorCacheHit = false;
  if (isDisabledVector && !q) {
    vectorDegraded = true;
    vectorReason = QUERY_EMBED_DISABLED_REASON;
  }

  // Guard against stale 'done' status after an external out-of-band KV write (e.g. direct
  // sqlite test seeding after server.start() completed backfill on an empty DB).
  const needsBackfill = indexedTotal === 0;
  if (needsBackfill && !state.promise) {
    setTimeout(() => {
      rebuildMemoryStoreAsync(db).catch(() => null);
    }, 0).unref?.();
  }
  const effectiveIndexedTotal = indexedTotal;
  const fetchLimit = vectorEnabled && vecCount > 0 && q
    ? Math.max(limit + offset, VECTOR_TOP_K_CAP)
    : limit;
  const fetchOffset = vectorEnabled && vecCount > 0 && q ? 0 : offset;

  if (!q) {
    sqlUsed = `SELECT m.* FROM ${MEMORY_ENTRIES_TABLE} m WHERE ${whereSql} ORDER BY m.tick ${orderDir}, m.seq ${orderDir} LIMIT ? OFFSET ?`;
    total = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE} m WHERE ${whereSql}`).get(...whereParams)?.n) || 0;
    rows = db.prepare(sqlUsed).all(...whereParams, limit, offset);
  } else if (indexedTotal === 0) {
    // Table is completely empty during cold-start backfill; skip FTS queries.
    stage = 'backfill_pending';
    engine = 'sqlite_fts5';
    total = 0;
    rows = [];
  } else {
    const parsed = buildFtsMatchTerms(q, tokenizer);
    queryTokens = parsed.tokens;
    shortTokens = parsed.shortTokens;
    matchExpr = parsed.matchExpr;
    if (matchExpr) {
      try {
        const isUnfiltered = whereSql === '1=1';
        lexicalTotal = Number(
          (isUnfiltered
            ? stmts.countFtsUnfiltered.get(matchExpr)
            : db.prepare([
              `SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`,
              `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
              `WHERE ${MEMORY_FTS_TABLE} MATCH ? AND ${whereSql}`,
            ].join(' ')).get(matchExpr, ...whereParams))?.n,
        ) || 0;
        total = lexicalTotal;
        if (lexicalTotal > 0) {
          if (isUnfiltered) {
            // Unfiltered fast path: rank (rowid, _bm25, tick, seq) into top-k first
            // before materializing full `m.*` rows, preserving exact bm25 + tick/seq order.
            sqlUsed = [
              `SELECT m.* FROM (`,
              `SELECT f.rowid, f._bm25 FROM (`,
              `SELECT rowid, bm25(${MEMORY_FTS_TABLE}) AS _bm25`,
              `FROM ${MEMORY_FTS_TABLE}`,
              `WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
              `) f`,
              `JOIN ${MEMORY_ENTRIES_TABLE} m2 ON m2.rowid = f.rowid`,
              `ORDER BY f._bm25, m2.tick ${orderDir}, m2.seq ${orderDir}`,
              `LIMIT ? OFFSET ?`,
              `) topk`,
              `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = topk.rowid`,
              `ORDER BY topk._bm25, m.tick ${orderDir}, m.seq ${orderDir}`,
            ].join(' ');
            const topStmt = orderDir === 'ASC' ? stmts.selectFtsTopKAsc : stmts.selectFtsTopKDesc;
            lexicalRows = topStmt.all(matchExpr, fetchLimit, fetchOffset);
          } else {
            sqlUsed = [
              `SELECT m.* FROM ${MEMORY_FTS_TABLE}`,
              `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
              `WHERE ${MEMORY_FTS_TABLE} MATCH ? AND ${whereSql}`,
              `ORDER BY bm25(${MEMORY_FTS_TABLE}), m.tick ${orderDir}, m.seq ${orderDir}`,
              'LIMIT ? OFFSET ?',
            ].join(' ');
            lexicalRows = db.prepare(sqlUsed).all(matchExpr, ...whereParams, fetchLimit, fetchOffset);
          }
          rows = fetchOffset === 0 ? lexicalRows.slice(offset, offset + limit) : lexicalRows;
        } else {
          stage = 'fts';
          engine = 'sqlite_fts5';
          queryReason = 'fts_no_hit';
        }
      } catch {
        lexicalTotal = 0;
        total = 0;
        lexicalRows = [];
        rows = [];
        stage = 'fts';
        engine = 'sqlite_fts5';
        queryReason = 'fts_no_hit';
      }
    } else if (shortTokens.length > 0) {
      // Short-only query (<3 chars under trigram): NEVER run synchronous table scan on request thread.
      stage = 'fts';
      engine = 'sqlite_fts5';
      lexicalTotal = 0;
      total = 0;
      lexicalRows = [];
      rows = [];
      queryDegraded = true;
      queryReason = 'short_token_requires_worker';
      const resolvedPath = resolveDbFilePath(db, opts.dbPath || '');
      scheduleLikeFallbackWorker(db, resolvedPath, {
        tokens: shortTokens,
        filters: { actorId, viewer, branch, witness, kind, excludeKinds },
        limit,
        offset,
        order,
        scanLimit: FALLBACK_LIKE_SCAN_LIMIT,
        timeoutMs: FALLBACK_LIKE_TIMEOUT_MS,
      });
    }

    // Optional Stage-2 RRF fusion when query embedding is enabled and vectors are present.
    if (isDisabledVector) {
      vectorDegraded = true;
      vectorReason = QUERY_EMBED_DISABLED_REASON;
    } else if (vectorEnabled && vecCount > 0) {
      const activeModel = getActiveVectorModel(db);
      const qVecRes = resolveSyncQueryVector(db, q, {
        vecCount,
        queryEmbedder,
        embedBudgetMs,
        deadlineMs,
        activeModel,
        nowFn,
        lastActivityFn: queryLastActivityFn,
        queryEmbedIdleMs,
        queryEmbedCooldownMs,
        cacheMax,
        cacheTtlMs,
        scheduleBgEmbed,
        bgEmbedder,
        onQueryEmbedScheduled,
        onQueryEmbedComplete,
        vendorDir: opts.vendorDir || DEFAULT_VENDOR_DIR,
        modelDir: opts.modelDir || DEFAULT_MODEL_DIR,
        cacheDir: opts.cacheDir,
      });
      vectorCacheHit = Boolean(qVecRes.cacheHit);
      vectorProviderId = qVecRes.providerId || vectorProviderId;
      if (qVecRes.ok && hasNonZeroVector(qVecRes.vec)) {
        try {
          const scan = runVectorTopKScan(db, qVecRes.vec, {
            whereSql,
            whereParams,
            similarityFloor,
            topK: vectorTopK,
            scanCap: VECTOR_SCAN_CAP,
            deadlineMs,
            expectedModel: activeModel.model,
          });
          if (scan.ok) {
            vectorHits = scan.hits;
            if (vectorHits.length > 0) {
              const fusedRows = fuseLexicalAndVectorRrf(lexicalRows, vectorHits, {
                rrfK: Number.isFinite(Number(opts.rrfK)) && Number(opts.rrfK) > 0 ? Number(opts.rrfK) : RRF_K,
              });
              const lexSeen = new Set(lexicalRows.map((r) => rowKeyOf(r.actor_id, r.kind, r.entry_id)));
              let vectorOnlyCount = 0;
              for (let i = 0; i < vectorHits.length; i += 1) {
                if (!lexSeen.has(vectorHits[i].key)) vectorOnlyCount += 1;
              }
              total = Math.max(fusedRows.length, lexicalTotal + vectorOnlyCount);
              rows = fusedRows.slice(offset, offset + limit);
              hybrid = true;
              stage = 'hybrid_rrf';
              queryReason = '';
              queryDegraded = false;
            }
          } else {
            vectorDegraded = true;
            vectorReason = scan.reason || 'vector_query_budget_exceeded';
          }
        } catch {
          vectorDegraded = true;
          vectorReason = 'vector_query_failed';
        }
      } else if (!qVecRes.ok) {
        vectorDegraded = true;
        vectorReason = qVecRes.reason || 'vector_query_embed_unavailable';
      }
    }
  }

  // Final visibility double-check (SQL already enforces privacy; guard against unexpected legacy tags).
  const items = [];
  for (let i = 0; i < rows.length; i += 1) {
    const entry = rowToMemoryEntry(rows[i]);
    if (entry && canViewEntry(entry, viewer)) items.push(entry);
  }

  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  // Fast path: when rows exist, read/query synchronously. When the table is empty
  // and backfill has not completed, return immediately without blocking on KV shards.
  const backfillInProgress = state.status === 'running'
    || (indexedTotal === 0 && state.status !== 'done');
  const vectorStage = vecCount > 0 ? 'ready' : 'pending';
  const degraded = vectorStage !== 'ready' || backfillInProgress || queryDegraded || vectorDegraded;
  const reason = backfillInProgress
    ? 'fts_backfill_in_progress'
    : (vectorReason || queryReason || (vectorStage !== 'ready' ? 'vector_stage_not_ready' : ''));

  return {
    engine,
    stage,
    tokenizer,
    indexedTotal: effectiveIndexedTotal,
    vectorStage,
    vectorCount: vecCount,
    backfillStatus: state.status,
    queryMs: Date.now() - t0,
    hybrid,
    tokens: queryTokens,
    shortTokens,
    matchExpr,
    routes: {
      lexical: { engine, hits: q ? lexicalTotal : 0 },
      vector: { engine: vectorStage === 'ready' ? 'sqlite_vector' : null, hits: vectorHits.length },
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
      id: vectorProviderId,
      version: '1.0.0',
      degraded,
      ...(reason ? { reason } : {}),
    },
    embedCandidates: hybrid ? vectorHits.length : 0,
    embedBudgetMs,
    vectorCache: {
      hit: vectorCacheHit,
      entries: getQueryVecCache(db).size,
      inFlight: getQueryEmbedInFlight(db).size,
      globalInFlight: globalQueryEmbedInFlightCount,
      skipped: getQueryEmbedMeta(db).skipped,
      lastSkipReason: getQueryEmbedMeta(db).lastSkipReason,
    },
    degraded,
    reason,
    ...(opts.includeDebugSql ? { debugSql: sqlUsed } : {}),
  };
}

/**
 * Convenience helper to backfill from a file-backed DB path without holding main thread.
 */
export function scheduleMemoryBackfill(db, {
  delayMs = 20,
  dbPath = '',
  onComplete = null,
  startVectorDaemon = undefined,
  vectorDaemonOpts = null,
} = {}) {
  if (!db) return { cancel() {}, wait: () => Promise.resolve(null) };
  ensureMemoryStoreSchema(db);
  const state = getBackfillState(db);
  if (dbPath && String(dbPath).trim()) {
    state.dbPath = String(dbPath).trim();
  }
  const daemonOptEnabled = typeof vectorDaemonOpts?.enabled === 'boolean'
    ? vectorDaemonOpts.enabled
    : undefined;
  const shouldStartVectorDaemon = startVectorDaemon === false
    ? false
    : (typeof startVectorDaemon === 'boolean'
      ? (daemonOptEnabled !== undefined ? (startVectorDaemon && daemonOptEnabled) : startVectorDaemon)
      : isVectorDaemonEnabled(daemonOptEnabled));
  let timer = null;
  let cancelled = false;
  let promise = null;
  const isCancelled = () => cancelled;
  timer = setTimeout(() => {
    timer = null;
    if (cancelled) return;
    promise = rebuildMemoryStoreAsync(db, { dbPath: state.dbPath, isCancelled })
      .then((res) => {
        if (!cancelled && shouldStartVectorDaemon && res?.ok) {
          startBackgroundVectorDaemon(db, {
            intervalMs: DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
            ...(vectorDaemonOpts || {}),
            enabled: true,
          });
        }
        if (typeof onComplete === 'function') onComplete(res);
        return res;
      })
      .catch(() => null);
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    cancel() {
      cancelled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      stopBackgroundVectorDaemon(db);
      if (typeof state.cancelFn === 'function') {
        try { state.cancelFn(); } catch { /* ignore */ }
      }
    },
    wait: () => promise || getBackfillState(db).promise || Promise.resolve(null),
  };
}

/**
 * Optional read-only opener for tests/diagnostics verifying row counts on disk.
 */
export function inspectMemoryStoreCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const entries = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`).get()?.n) || 0;
    const vectors = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_VECTORS_TABLE}`).get()?.n) || 0;
    return { entries, vectors };
  } finally {
    db.close();
  }
}

function createHashFallbackEmbedder() {
  return {
    model: 'local_hash',
    dim: EMBED_DIM,
    async embedMany(texts) {
      const list = Array.isArray(texts) ? texts : [];
      return list.map((t) => embedText(String(t || '')));
    },
    dispose() {},
  };
}

/**
 * Small, interruptible background vectorization worker driver.
 * Reuses local_embedder_node.mjs worker_threads controller; failures never affect FTS stage.
 * When ONNX weights are absent and fallbackToHash=true, gracefully falls back to local_hash.
 */
export async function runBackgroundVectorBatch(db, {
  batchSize = 16,
  maxBatches = 1,
  vendorDir = DEFAULT_VENDOR_DIR,
  modelDir = DEFAULT_MODEL_DIR,
  cacheDir,
  signal = null,
  embedder = null,
  fallbackToHash = false,
  timeBudgetMs = 200,
} = {}) {
  if (!db) return { ok: false, written: 0, reason: 'no_db' };
  ensureMemoryStoreSchema(db);
  const ownsEmbedder = !embedder;
  let activeEmbedder = embedder;
  let degraded = false;
  let fallbackReason = '';
  if (!activeEmbedder) {
    const avail = isLocalEmbedderAvailable(vendorDir, modelDir);
    if (!avail.available) {
      if (fallbackToHash) {
        activeEmbedder = createHashFallbackEmbedder();
        degraded = true;
        fallbackReason = avail.reason || 'local_embedder_unavailable';
      } else {
        return { ok: false, written: 0, degraded: true, reason: avail.reason || 'local_embedder_unavailable' };
      }
    } else {
      try {
        activeEmbedder = await createLocalEmbedder({ vendorDir, modelDir, cacheDir });
      } catch (err) {
        const errReason = String(err?.message || err || 'embedder_init_failed').slice(0, 120);
        if (fallbackToHash) {
          activeEmbedder = createHashFallbackEmbedder();
          degraded = true;
          fallbackReason = errReason;
        } else {
          return { ok: false, written: 0, degraded: true, reason: errReason };
        }
      }
    }
  }
  const stmts = getPrepared(db);
  const size = Math.max(1, Math.min(32, Math.trunc(Number(batchSize) || 16)));
  const rounds = Math.max(1, Math.min(16, Math.trunc(Number(maxBatches) || 1)));
  const budget = Math.max(1, Number(timeBudgetMs) || 200);
  const t0 = performance.now();
  let written = 0;
  try {
    for (let r = 0; r < rounds; r += 1) {
      if (signal?.aborted) break;
      if (r > 0 && (performance.now() - t0) >= budget) break;
      const missing = stmts.selectMissingVectors.all(size);
      if (!missing.length) break;
      const texts = missing.map((row) => String(row.text || row.haystack || '').slice(0, 512));
      const vectors = await activeEmbedder.embedMany(texts, { maxBatch: size, timeoutMs: 8000 });
      if (signal?.aborted) break;
      const now = Date.now();
      const modelName = String(activeEmbedder.model || LOCAL_EMBED_MODEL);
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (let i = 0; i < missing.length; i += 1) {
          const vec = vectors[i];
          if (!Array.isArray(vec) || !vec.length) continue;
          const f32 = Float32Array.from(vec);
          const blob = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
          stmts.upsertVector.run(
            missing[i].actor_id,
            missing[i].kind || 'life',
            missing[i].entry_id,
            f32.length,
            blob,
            modelName,
            now,
          );
          written += 1;
        }
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
        throw err;
      }
      await yieldEventLoop();
    }
    const vectorCount = countVectors(db);
    const remaining = Number(stmts.countMissingVectors.get()?.n) || 0;
    return {
      ok: true,
      written,
      vectorCount,
      remaining,
      model: String(activeEmbedder.model || LOCAL_EMBED_MODEL),
      degraded,
      ...(fallbackReason ? { reason: fallbackReason } : {}),
    };
  } catch (err) {
    return { ok: false, written, degraded: true, reason: String(err?.message || err || 'vector_batch_failed').slice(0, 120) };
  } finally {
    if (ownsEmbedder && activeEmbedder?.dispose) {
      try { activeEmbedder.dispose(); } catch { /* ignore */ }
    }
  }
}

function getVectorDaemonState(db) {
  let state = vectorDaemonByDb.get(db);
  if (!state) {
    state = {
      status: 'idle', // 'idle' | 'running' | 'paused' | 'degraded' | 'stopped'
      timer: null,
      controller: null,
      inFlight: null,
      lastRunAt: 0,
      lastError: '',
      lastWritten: 0,
      totalWritten: 0,
      skippedTicks: 0,
      degraded: false,
      model: '',
      stopped: false,
    };
    vectorDaemonByDb.set(db, state);
  }
  return state;
}

export function getBackgroundVectorDaemonStatus(db) {
  if (!db) return { status: 'stopped', vectorCount: 0, degraded: true, reason: 'no_db' };
  const state = getVectorDaemonState(db);
  return {
    status: state.status,
    vectorCount: countVectors(db),
    lastRunAt: state.lastRunAt,
    lastWritten: state.lastWritten,
    totalWritten: state.totalWritten,
    skippedTicks: state.skippedTicks,
    model: state.model,
    degraded: state.degraded,
    reason: state.lastError || '',
  };
}

export function stopBackgroundVectorDaemon(db) {
  if (!db) return;
  const state = vectorDaemonByDb.get(db);
  if (!state) return;
  state.stopped = true;
  state.status = 'stopped';
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.controller) {
    try { state.controller.abort(); } catch { /* ignore */ }
    state.controller = null;
  }
}

/**
 * Persistent low-frequency background vectorization driver.
 * Never enters the HTTP request path. Runs small chunks with event-loop yield and backoff.
 * Gracefully degrades to local_hash or pauses with degraded=true when ONNX weights are missing.
 */
export function startBackgroundVectorDaemon(db, {
  enabled = undefined,
  intervalMs = DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
  backoffMs = DEFAULT_VECTOR_DAEMON_BACKOFF_MS,
  batchSize = DEFAULT_VECTOR_DAEMON_BATCH_SIZE,
  maxBatches = DEFAULT_VECTOR_DAEMON_MAX_BATCHES,
  requestIdleWindowMs = DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS,
  nowFn = Date.now,
  lastActivityFn = getLastRequestActivityAt,
  runBatchFn = null,
  vendorDir = DEFAULT_VENDOR_DIR,
  modelDir = DEFAULT_MODEL_DIR,
  cacheDir,
  embedder = null,
  fallbackToHash = true,
  timeBudgetMs = 200,
  onTick = null,
  onSkip = null,
} = {}) {
  if (!db) {
    return { stop() {}, status: () => getBackgroundVectorDaemonStatus(db), runOnce: () => Promise.resolve(null) };
  }
  ensureMemoryStoreSchema(db);
  if (!isVectorDaemonEnabled(enabled)) {
    const state = getVectorDaemonState(db);
    stopBackgroundVectorDaemon(db);
    state.status = 'disabled';
    state.lastError = VECTOR_DAEMON_DISABLED_REASON;
    return {
      stop: () => stopBackgroundVectorDaemon(db),
      status: () => getBackgroundVectorDaemonStatus(db),
      runOnce: () => Promise.resolve({
        ok: false, skipped: true, written: 0, reason: VECTOR_DAEMON_DISABLED_REASON,
      }),
    };
  }
  const state = getVectorDaemonState(db);
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.stopped = false;
  state.status = 'running';

  const safeInterval = Math.max(
    DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
    Number(intervalMs) || DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
  );
  const safeBackoff = Math.max(safeInterval, Number(backoffMs) || DEFAULT_VECTOR_DAEMON_BACKOFF_MS);
  const safeBatchSize = Math.max(
    1,
    Math.min(DEFAULT_VECTOR_DAEMON_BATCH_SIZE, Math.trunc(Number(batchSize) || DEFAULT_VECTOR_DAEMON_BATCH_SIZE)),
  );
  const safeMaxBatches = Math.max(
    1,
    Math.min(DEFAULT_VECTOR_DAEMON_MAX_BATCHES, Math.trunc(Number(maxBatches) || DEFAULT_VECTOR_DAEMON_MAX_BATCHES)),
  );
  const safeIdleWindow = Math.max(
    0,
    Number.isFinite(Number(requestIdleWindowMs))
      ? Number(requestIdleWindowMs)
      : DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS,
  );
  const effectiveIdleWindow = Math.max(DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS, safeIdleWindow);
  const readNow = typeof nowFn === 'function' ? nowFn : Date.now;
  const readLastActivity = typeof lastActivityFn === 'function' ? lastActivityFn : getLastRequestActivityAt;
  const execBatch = typeof runBatchFn === 'function' ? runBatchFn : runBackgroundVectorBatch;

  const scheduleNext = (delay) => {
    if (state.stopped) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      runTick().catch(() => null);
    }, delay);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  };

  const runTick = async () => {
    if (state.stopped) return null;
    if (state.inFlight) return state.inFlight;
    const nowMs = Number(readNow()) || 0;
    const lastActMs = Number(readLastActivity()) || 0;
    if (effectiveIdleWindow > 0 && lastActMs > 0 && (nowMs - lastActMs) < effectiveIdleWindow) {
      state.skippedTicks += 1;
      state.status = 'paused';
      const skipRes = {
        ok: true,
        skipped: true,
        written: 0,
        reason: 'request_active_throttle',
        idleMs: Math.max(0, nowMs - lastActMs),
      };
      if (typeof onSkip === 'function') {
        try { onSkip(skipRes); } catch { /* ignore */ }
      }
      if (!state.stopped) scheduleNext(safeInterval);
      return skipRes;
    }
    const controller = new AbortController();
    state.controller = controller;
    const work = execBatch(db, {
      batchSize: safeBatchSize,
      maxBatches: safeMaxBatches,
      vendorDir,
      modelDir,
      cacheDir,
      signal: controller.signal,
      embedder,
      fallbackToHash,
      timeBudgetMs,
    })
      .then((res) => {
        state.lastRunAt = Number(readNow()) || Date.now();
        state.lastWritten = Number(res?.written) || 0;
        state.totalWritten += state.lastWritten;
        state.model = String(res?.model || state.model || '');
        state.degraded = Boolean(!res?.ok || res?.degraded);
        state.lastError = String(res?.reason || '');
        if (!state.stopped) {
          state.status = !res?.ok ? 'degraded' : (res.degraded ? 'degraded' : 'running');
        }
        if (typeof onTick === 'function') {
          try { onTick(res); } catch { /* ignore */ }
        }
        if (!state.stopped) {
          const nextDelay = !res?.ok
            ? safeBackoff
            : ((res.remaining || 0) > 0 ? safeInterval : safeBackoff);
          scheduleNext(nextDelay);
        }
        return res;
      })
      .catch((err) => {
        state.lastRunAt = Number(readNow()) || Date.now();
        state.degraded = true;
        state.lastError = String(err?.message || err || 'vector_daemon_error').slice(0, 120);
        if (!state.stopped) {
          state.status = 'degraded';
          scheduleNext(safeBackoff);
        }
        return { ok: false, written: 0, degraded: true, reason: state.lastError };
      })
      .finally(() => {
        if (state.controller === controller) state.controller = null;
        if (state.inFlight === work) state.inFlight = null;
      });
    state.inFlight = work;
    return work;
  };

  scheduleNext(Math.min(50, safeInterval));

  return {
    stop: () => stopBackgroundVectorDaemon(db),
    status: () => getBackgroundVectorDaemonStatus(db),
    runOnce: () => runTick(),
  };
}

export function syncKvWriteMemories(db, key, obj, { getPreset, onWarn } = {}) {
  if (!db || !obj || typeof obj !== 'object') return 0;
  try {
    if (key === 'unified_studio_state') {
      const activePreset = (typeof getPreset === 'function' ? getPreset() : '') || obj.preset || 'windblume';
      return syncStudioStateMemories(db, obj, { preset: activePreset });
    }
    if (key === 'oc_mind_graph_state') {
      return syncOcGraphMemories(db, obj, { wrapTx: false });
    }
  } catch (err) {
    if (typeof onWarn === 'function') {
      onWarn(`[MEMORY_SYNC_WARN] key=${key} err=${String(err?.message || err).slice(0, 120)}`);
    }
  }
  return 0;
}

export {
  DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
  DEFAULT_VECTOR_DAEMON_BATCH_SIZE,
  DEFAULT_VECTOR_DAEMON_MAX_BATCHES,
  DEFAULT_VECTOR_DAEMON_BACKOFF_MS,
  DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS,
  DEFAULT_QUERY_VEC_CACHE_MAX,
  DEFAULT_QUERY_VEC_CACHE_TTL_MS,
  DEFAULT_QUERY_EMBED_IDLE_MS,
  DEFAULT_QUERY_EMBED_COOLDOWN_MS,
  FALLBACK_LIKE_SCAN_LIMIT,
};
