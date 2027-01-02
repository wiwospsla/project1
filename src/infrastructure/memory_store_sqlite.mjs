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
import { createRpWorldState } from '../core/rp_engine.mjs';
import { createEmptyStudioState } from '../core/unified_studio_store.mjs';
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

const tokenizerCache = new WeakMap();
const backfillStateByDb = new WeakMap();
const preparedCache = new WeakMap();
const likeWorkerCache = new WeakMap();
const lastSyncStatsByDb = new WeakMap();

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
const SCHEMA_VERSION_VALUE = '2';

function hasLegacyPrimaryKey(db) {
  try {
    const info = db.prepare(`PRAGMA table_info(${MEMORY_ENTRIES_TABLE});`).all();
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

function createMemoryEntriesSchema(db, tokenizer) {
  // Only touches derived index tables (memory_entries_v1, memory_entries_fts, memory_index_meta_v1).
  // Never touches rp_kv or any other user-save table.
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
    -- NOTE: memory_vectors_v1 primary key intentionally stays (actor_id, entry_id) in this round
    -- to avoid expanding scope beyond the lexical/dedupe fix.
    CREATE TABLE IF NOT EXISTS ${MEMORY_VECTORS_TABLE} (
      actor_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      model TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (actor_id, entry_id)
    );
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

  if (needsMigration) {
    // One-time idempotent migration: drop ONLY derived index tables and recreate with
    // PRIMARY KEY (actor_id, kind, entry_id). rp_kv and memory_vectors_v1 are untouched.
    db.exec(`
      DROP TRIGGER IF EXISTS trg_mem_entries_ai;
      DROP TRIGGER IF EXISTS trg_mem_entries_ad;
      DROP TRIGGER IF EXISTS trg_mem_entries_au;
      DROP TABLE IF EXISTS ${MEMORY_FTS_TABLE};
      DROP TABLE IF EXISTS ${MEMORY_ENTRIES_TABLE};
      DROP TABLE IF EXISTS ${MEMORY_META_TABLE};
    `);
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
        INSERT INTO ${MEMORY_VECTORS_TABLE} (actor_id, entry_id, dim, vector, model, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(actor_id, entry_id) DO UPDATE SET
          dim = excluded.dim,
          vector = excluded.vector,
          model = excluded.model,
          updated_at = excluded.updated_at
      `),
      selectMissingVectors: db.prepare(`
        SELECT m.actor_id, m.entry_id, m.text, m.haystack
        FROM ${MEMORY_ENTRIES_TABLE} m
        LEFT JOIN ${MEMORY_VECTORS_TABLE} v
          ON v.actor_id = m.actor_id AND v.entry_id = m.entry_id
        WHERE v.entry_id IS NULL
        ORDER BY m.tick DESC, m.seq DESC
        LIMIT ?
      `),
      deleteActorEntries: db.prepare(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ?`),
      deleteEntryByKey: db.prepare(`DELETE FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ? AND kind = ? AND entry_id = ?`),
      selectAllKeys: db.prepare(`SELECT actor_id, kind, entry_id FROM ${MEMORY_ENTRIES_TABLE}`),
      countAll: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`),
      countActor: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ?`),
      countVectors: db.prepare(`SELECT count(*) AS n FROM ${MEMORY_VECTORS_TABLE}`),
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

/**
 * Returns the stats from the most recent sync call on `db` without altering
 * numeric return contracts of syncActorMemoryEntries / syncStudioStateMemories / syncOcGraphMemories.
 */
export function getLastMemorySyncStats(db) {
  if (!db) return { attempted: 0, changed: 0, scope: '', at: 0 };
  return lastSyncStatsByDb.get(db) || { attempted: 0, changed: 0, scope: '', at: 0 };
}

/**
 * Incrementally upsert memory rows for a single actor inside the caller's transaction
 * (or wraps in its own transaction when wrapTx=true). Triggers keep FTS5 synchronized.
 */
export function syncActorMemoryEntries(db, actorId, entries, { replace = false, wrapTx = false } = {}) {
  if (!db || !actorId) return 0;
  ensureMemoryStoreSchema(db);
  const stmts = getPrepared(db);
  const safeActorId = String(actorId).trim();
  const list = Array.isArray(entries) ? entries : [];
  const now = Date.now();
  let written = 0;
  let changed = 0;

  const run = () => {
    if (replace) {
      stmts.deleteActorEntries.run(safeActorId);
    }
    for (let i = 0; i < list.length; i += 1) {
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
  lastSyncStatsByDb.set(db, { attempted: written, changed, scope: 'actor', at: now });
  return written;
}

/**
 * Incremental hook called when `unified_studio_state` is written inside an active transaction.
 * Extracts timeline entries from actors (only writes changed/new rows when previous state provided).
 */
export function syncStudioStateMemories(db, nextState, { preset = 'windblume', prevState = null } = {}) {
  if (!db || !nextState || typeof nextState !== 'object') return 0;
  const actors = nextState.actors && typeof nextState.actors === 'object' ? nextState.actors : {};
  const prevActors = prevState?.actors && typeof prevState.actors === 'object' ? prevState.actors : null;
  let totalWritten = 0;
  let totalChanged = 0;
  const actorList = Object.values(actors);
  for (let i = 0; i < actorList.length; i += 1) {
    const card = actorList[i];
    if (!card || !card.id) continue;
    if (prevActors && prevActors[card.id] === card) continue;
    const prevCard = prevActors ? prevActors[card.id] : null;
    const prevTimeline = prevCard?.life?.timeline;
    const nextTimeline = card?.life?.timeline;
    if (prevCard && Array.isArray(prevTimeline) && Array.isArray(nextTimeline)
      && prevTimeline.length === nextTimeline.length
      && prevTimeline.length > 0
      && prevTimeline[prevTimeline.length - 1]?.id === nextTimeline[nextTimeline.length - 1]?.id
      && prevCard?.life?.log?.length === card?.life?.log?.length) {
      continue;
    }
    const merged = mergeTimelineEntries(card, preset);
    if (!merged.length) continue;
    totalWritten += syncActorMemoryEntries(db, card.id, merged, { replace: false, wrapTx: false });
    totalChanged += getLastMemorySyncStats(db).changed;
  }
  lastSyncStatsByDb.set(db, { attempted: totalWritten, changed: totalChanged, scope: 'studio', at: Date.now() });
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
 * Stage-1 synchronous top-k query directly against SQLite FTS5.
 * Never reassembles KV shards, never reads unified_studio_state, never clones large arrays,
 * and never executes synchronous LIKE table scans on the request thread.
 */
export function queryMemoryStore(db, opts = {}) {
  const t0 = Date.now();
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
  let total = 0;
  let stage = 'fts';
  let engine = 'sqlite_fts5';
  let sqlUsed = '';
  let queryTokens = [];
  let shortTokens = [];
  let matchExpr = '';
  let queryReason = '';
  let queryDegraded = false;

  // Guard against stale 'done' status after an external out-of-band KV write (e.g. direct
  // sqlite test seeding after server.start() completed backfill on an empty DB).
  const needsBackfill = indexedTotal === 0;
  if (needsBackfill && !state.promise) {
    setTimeout(() => {
      rebuildMemoryStoreAsync(db).catch(() => null);
    }, 0).unref?.();
  }
  const effectiveIndexedTotal = indexedTotal;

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
        const countSql = [
          `SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`,
          `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
          `WHERE ${MEMORY_FTS_TABLE} MATCH ? AND ${whereSql}`,
        ].join(' ');
        total = Number(db.prepare(countSql).get(matchExpr, ...whereParams)?.n) || 0;
        if (total > 0) {
          sqlUsed = [
            `SELECT m.* FROM ${MEMORY_FTS_TABLE}`,
            `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
            `WHERE ${MEMORY_FTS_TABLE} MATCH ? AND ${whereSql}`,
            `ORDER BY bm25(${MEMORY_FTS_TABLE}), m.tick ${orderDir}, m.seq ${orderDir}`,
            'LIMIT ? OFFSET ?',
          ].join(' ');
          rows = db.prepare(sqlUsed).all(matchExpr, ...whereParams, limit, offset);
        } else {
          stage = 'fts';
          engine = 'sqlite_fts5';
          queryReason = 'fts_no_hit';
        }
      } catch {
        total = 0;
        rows = [];
        stage = 'fts';
        engine = 'sqlite_fts5';
        queryReason = 'fts_no_hit';
      }
    } else if (shortTokens.length > 0) {
      // Short-only query (<3 chars under trigram): NEVER run synchronous table scan on request thread.
      stage = 'fts';
      engine = 'sqlite_fts5';
      total = 0;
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
  const degraded = vectorStage !== 'ready' || backfillInProgress || queryDegraded;
  const reason = backfillInProgress
    ? 'fts_backfill_in_progress'
    : (queryReason || (vectorStage !== 'ready' ? 'vector_stage_not_ready' : ''));

  return {
    engine,
    stage,
    tokenizer,
    indexedTotal: effectiveIndexedTotal,
    vectorStage,
    vectorCount: vecCount,
    backfillStatus: state.status,
    queryMs: Date.now() - t0,
    hybrid: false,
    tokens: queryTokens,
    shortTokens,
    matchExpr,
    routes: {
      lexical: { engine, hits: q ? total : 0 },
      vector: { engine: vectorStage === 'ready' ? 'sqlite_vector' : null, hits: 0 },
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
      id: vectorStage === 'ready' ? 'background_vector_cache' : 'deferred',
      version: '1.0.0',
      degraded,
      ...(reason ? { reason } : {}),
    },
    embedCandidates: 0,
    embedBudgetMs: 0,
    degraded,
    reason,
    ...(opts.includeDebugSql ? { debugSql: sqlUsed } : {}),
  };
}

/**
 * Convenience helper to backfill from a file-backed DB path without holding main thread.
 */
export function scheduleMemoryBackfill(db, { delayMs = 20, dbPath = '', onComplete = null } = {}) {
  if (!db) return { cancel() {}, wait: () => Promise.resolve(null) };
  ensureMemoryStoreSchema(db);
  const state = getBackfillState(db);
  if (dbPath && String(dbPath).trim()) {
    state.dbPath = String(dbPath).trim();
  }
  let timer = null;
  let cancelled = false;
  let promise = null;
  const isCancelled = () => cancelled;
  timer = setTimeout(() => {
    timer = null;
    if (cancelled) return;
    promise = rebuildMemoryStoreAsync(db, { dbPath: state.dbPath, isCancelled })
      .then((res) => {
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

/**
 * Small, interruptible background vectorization worker driver.
 * Reuses local_embedder_node.mjs worker_threads controller; failures never affect FTS stage.
 */
export async function runBackgroundVectorBatch(db, {
  batchSize = 16,
  maxBatches = 1,
  vendorDir = DEFAULT_VENDOR_DIR,
  modelDir = DEFAULT_MODEL_DIR,
  cacheDir,
  signal = null,
  embedder = null,
} = {}) {
  if (!db) return { ok: false, written: 0, reason: 'no_db' };
  ensureMemoryStoreSchema(db);
  const ownsEmbedder = !embedder;
  let activeEmbedder = embedder;
  if (!activeEmbedder) {
    const avail = isLocalEmbedderAvailable(vendorDir, modelDir);
    if (!avail.available) {
      return { ok: false, written: 0, reason: avail.reason || 'local_embedder_unavailable' };
    }
    try {
      activeEmbedder = await createLocalEmbedder({ vendorDir, modelDir, cacheDir });
    } catch (err) {
      return { ok: false, written: 0, reason: String(err?.message || err || 'embedder_init_failed').slice(0, 120) };
    }
  }
  const stmts = getPrepared(db);
  const size = Math.max(1, Math.min(32, Math.trunc(Number(batchSize) || 16)));
  const rounds = Math.max(1, Math.min(16, Math.trunc(Number(maxBatches) || 1)));
  let written = 0;
  try {
    for (let r = 0; r < rounds; r += 1) {
      if (signal?.aborted) break;
      const missing = stmts.selectMissingVectors.all(size);
      if (!missing.length) break;
      const texts = missing.map((row) => String(row.text || row.haystack || '').slice(0, 512));
      const vectors = await activeEmbedder.embedMany(texts, { maxBatch: size, timeoutMs: 8000 });
      if (signal?.aborted) break;
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (let i = 0; i < missing.length; i += 1) {
          const vec = vectors[i];
          if (!Array.isArray(vec) || !vec.length) continue;
          const f32 = Float32Array.from(vec);
          const blob = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
          stmts.upsertVector.run(
            missing[i].actor_id,
            missing[i].entry_id,
            f32.length,
            blob,
            String(activeEmbedder.model || LOCAL_EMBED_MODEL),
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
    return { ok: true, written, vectorCount: countVectors(db) };
  } catch (err) {
    return { ok: false, written, reason: String(err?.message || err || 'vector_batch_failed').slice(0, 120) };
  } finally {
    if (ownsEmbedder && activeEmbedder?.dispose) {
      try { activeEmbedder.dispose(); } catch { /* ignore */ }
    }
  }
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

export { FALLBACK_LIKE_SCAN_LIMIT };
