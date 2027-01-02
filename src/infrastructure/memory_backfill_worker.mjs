// Background worker_threads reader for cold-start memory store backfill.
// Opens the SQLite database read-only in a worker thread, reassembles KV shards,
// parses JSON, normalizes timeline & OC graph memory rows, and streams small batches
// back to the main thread so the HTTP event loop stays responsive during startup.

import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { isShardHeader, joinShards, shardKeyFor } from '../core/kv_shard.mjs';
import { lifeWorld, mergeTimelineEntries } from '../core/life.mjs';
import { createRpWorldState } from '../core/rp_engine.mjs';
import { createEmptyStudioState } from '../core/unified_studio_store.mjs';

const DEFAULT_BATCH_SIZE = 50;

function normalizeVisibility(entry) {
  if (entry?.private === true) return 'private';
  const raw = String(entry?.visibility || '').trim().toLowerCase();
  if (raw === 'private' || raw === 'secret') return 'private';
  if (raw === 'witness' || raw === 'witness_only') return 'witness';
  return 'public';
}

function normalizeEntryId(entry, idx = 0) {
  const raw = entry?.id ?? entry?.entryId ?? entry?.entry_id;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    return String(raw).trim().slice(0, 256);
  }
  const tick = Number.isFinite(Number(entry?.lifeTick ?? entry?.tick ?? entry?.worldTick))
    ? Math.trunc(Number(entry?.lifeTick ?? entry?.tick ?? entry?.worldTick))
    : 0;
  return `mem_${tick}_${idx}`;
}

function buildMemoryHaystack(row) {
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

function normalizeMemoryEntryRow(actorId, entry, seq = 0, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || '').trim();
  if (!text) return null;
  const safeActorId = String(actorId || entry.actorId || entry.actor_id || '').trim();
  if (!safeActorId) return null;
  const entryId = normalizeEntryId(entry, seq);
  const kind = String(entry.kind || 'life').trim();
  const caption = String(entry.caption || entry.title || '').trim();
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

function runWorker() {
  const dbPath = String(workerData?.dbPath || '').trim();
  const rawBatchSize = Number(workerData?.batchSize);
  const batchSize = Number.isSafeInteger(rawBatchSize) && rawBatchSize > 0
    ? Math.min(200, rawBatchSize)
    : DEFAULT_BATCH_SIZE;

  if (!dbPath || dbPath === ':memory:') {
    parentPort.postMessage({ type: 'error', error: 'invalid_db_path' });
    return;
  }

  let db = null;
  let cancelled = false;
  let batch = [];
  let totalRows = 0;
  let batchIndex = 0;
  let waitingAck = false;
  let pendingIterator = null;

  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'cancel') {
      cancelled = true;
      closeDb();
      parentPort.postMessage({ type: 'done', totalRows, cancelled: true });
      return;
    }
    if (msg.type === 'ack' && waitingAck) {
      waitingAck = false;
      pumpNextBatch();
    }
  });

  function closeDb() {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
  }

  function* rowGenerator() {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 3000;'); } catch { /* read-only pragma best effort */ }

    const rp = readKvFromDb(db, 'rp_mainline_state') || createRpWorldState();
    const preset = rp.preset || 'windblume';
    const st = readKvFromDb(db, 'unified_studio_state') || createEmptyStudioState();
    const ocGraph = readKvFromDb(db, 'oc_mind_graph_state');
    const world = lifeWorld(st, rp);
    const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
    const now = Date.now();

    for (let i = 0; i < actors.length; i += 1) {
      if (cancelled) return;
      const card = actors[i];
      const merged = mergeTimelineEntries(card, preset);
      for (let j = 0; j < merged.length; j += 1) {
        if (cancelled) return;
        const row = normalizeMemoryEntryRow(card.id, merged[j], j, now);
        if (row) yield row;
      }
    }

    if (ocGraph && Array.isArray(ocGraph.nodes)) {
      for (let i = 0; i < ocGraph.nodes.length; i += 1) {
        if (cancelled) return;
        const node = ocGraph.nodes[i];
        if (!node || !node.id) continue;
        const actorId = String(node.linkedActorId || node.actorId || node.id).trim();
        if (!actorId) continue;
        if (Array.isArray(node.memories)) {
          for (let j = 0; j < node.memories.length; j += 1) {
            if (cancelled) return;
            const m = node.memories[j];
            const entry = typeof m === 'string'
              ? { id: `ocm_${node.id}_${j}`, text: m, kind: 'oc_memory', visibility: 'public', tick: j }
              : { ...m, id: m?.id || `ocm_${node.id}_${j}`, kind: m?.kind || 'oc_memory' };
            const row = normalizeMemoryEntryRow(actorId, entry, j, now);
            if (row) yield row;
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
          if (row) yield row;
        }
      }
    }
  }

  function pumpNextBatch() {
    if (cancelled) return;
    try {
      batch = [];
      while (batch.length < batchSize) {
        const next = pendingIterator.next();
        if (next.done) break;
        batch.push(next.value);
      }
      if (batch.length > 0) {
        totalRows += batch.length;
        const currentIndex = batchIndex;
        batchIndex += 1;
        waitingAck = true;
        parentPort.postMessage({ type: 'batch', batchIndex: currentIndex, rows: batch });
        return;
      }
      closeDb();
      parentPort.postMessage({ type: 'done', totalRows, cancelled: false });
    } catch (err) {
      closeDb();
      parentPort.postMessage({
        type: 'error',
        error: String(err?.message || err || 'backfill_worker_error').slice(0, 160),
      });
    }
  }

  try {
    pendingIterator = rowGenerator();
    pumpNextBatch();
  } catch (err) {
    closeDb();
    parentPort.postMessage({
      type: 'error',
      error: String(err?.message || err || 'backfill_worker_init_error').slice(0, 160),
    });
  }
}

runWorker();
