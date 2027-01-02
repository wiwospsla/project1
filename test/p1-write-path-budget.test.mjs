import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import {
  KV_SHARD_CHUNK_BYTES,
  KV_SHARD_THRESHOLD_BYTES,
  isShardHeader,
  joinShards,
  shardKeyFor,
  shardKeyPrefix,
  shardValue,
} from '../src/core/kv_shard.mjs';
import { mergeTimelineEntries } from '../src/core/life.mjs';
import { createKvRawCache, readKvWithCache, writeKvWithGuard } from '../src/infrastructure/kv_wal_guard.mjs';
import {
  MEMORY_ENTRIES_TABLE,
  MEMORY_FTS_TABLE,
  ensureMemoryStoreSchema,
  getMemorySyncStats,
  resetMemorySyncCursors,
  syncKvWriteMemories,
} from '../src/infrastructure/memory_store_sqlite.mjs';

const ACTOR_COUNT = 7;
const ENTRIES_PER_ACTOR = 5000;
const PRESET = 'windblume';
const SAMPLE_COUNT = 5;
const BUDGET_MS = 300;

function measureWrite(fn) {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const result = fn();
  const wallMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  return { result, wallMs, cpuMs };
}

function fmtSamples(values) {
  return `[${values.map((v) => v.toFixed(1)).join(',')}]`;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function buildStudioState(actorCount = ACTOR_COUNT, entriesPerActor = ENTRIES_PER_ACTOR) {
  const actors = {};
  for (let a = 0; a < actorCount; a += 1) {
    const id = `actor_${a}`;
    const timeline = [];
    for (let i = 0; i < entriesPerActor; i += 1) {
      timeline.push({
        id: `${id}_e_${i}`,
        tick: i,
        lifeTick: i,
        worldTick: i,
        kind: 'life',
        text: `Actor ${a} observed windblume lane event number ${i} near the Mondstadt fountain.`,
        sceneName: 'Mondstadt Square',
        branch: 'main',
        witness: 'self',
        visibility: 'public',
        tags: ['daily', `a${a}`],
      });
    }
    actors[id] = {
      id,
      name: `Actor ${a}`,
      life: { timeline, log: [], timelineArchive: [] },
    };
  }
  return { preset: PRESET, actors };
}

function createHarnessDb(dir) {
  const dbPath = join(dir, 'budget.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS rp_kv (key TEXT PRIMARY KEY, value TEXT);
  `);
  ensureMemoryStoreSchema(db);
  const selectKvRaw = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const selectKvShardRows = db.prepare('SELECT key, value FROM rp_kv WHERE key >= ? AND key < ?');
  const upsertKvRaw = db.prepare(
    'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const deleteKvRaw = db.prepare('DELETE FROM rp_kv WHERE key = ?');
  const ioStats = { selects: 0, upserts: 0, deletes: 0 };
  const resetIoStats = () => {
    ioStats.selects = 0;
    ioStats.upserts = 0;
    ioStats.deletes = 0;
  };
  const selectKv = {
    get(k) {
      ioStats.selects += 1;
      return selectKvRaw.get(k);
    },
  };
  const upsertKv = {
    run(k, v) {
      ioStats.upserts += 1;
      return upsertKvRaw.run(k, v);
    },
  };
  const deleteKv = {
    run(k) {
      ioStats.deletes += 1;
      return deleteKvRaw.run(k);
    },
  };
  const cache = createKvRawCache();

  function setKv(key, obj) {
    resetIoStats();
    const raw = JSON.stringify(obj);
    db.exec('BEGIN IMMEDIATE;');
    let res;
    try {
      res = writeKvWithGuard({
        key,
        raw,
        selectKv,
        selectKvShardRows,
        upsertKv,
        deleteKv,
        shardKeyPrefix,
        shardValue,
        thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
        chunkBytes: KV_SHARD_CHUNK_BYTES,
        cache,
      });
      if (key === 'unified_studio_state') {
        syncKvWriteMemories(db, key, obj, { getPreset: () => PRESET });
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
    return { ...res, io: { ...ioStats } };
  }

  function getKv(key, fallback = null) {
    return readKvWithCache({
      key,
      fallback,
      selectKv: selectKvRaw,
      isShardHeader,
      shardKeyFor,
      joinShards,
      cache,
    });
  }

  return { db, dbPath, cache, setKv, getKv };
}

function countAuthoritativeRows(state, preset = PRESET) {
  const keys = new Set();
  for (const card of Object.values(state.actors || {})) {
    const merged = mergeTimelineEntries(card, preset);
    for (let i = 0; i < merged.length; i += 1) {
      const e = merged[i];
      if (!e || !String(e.text || '').trim()) continue;
      keys.add(`${card.id}\u0000${String(e.kind || 'life').trim()}\u0000${String(e.id || '').trim()}`);
    }
  }
  return keys.size;
}

test('p1 write path budget: 7x5000 baseline, incremental tick <300ms, noop <300ms, fallback sync exact', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-write-budget-'));
  const { db, setKv, getKv } = createHarnessDb(tmpDir);
  try {
    const state = buildStudioState(ACTOR_COUNT, ENTRIES_PER_ACTOR);

    // 1) Baseline first write (not capped at 300ms, warms KV shard hashes and actor sync cursors).
    const tBase0 = performance.now();
    const baseRes = setKv('unified_studio_state', state);
    const baselineMs = performance.now() - tBase0;
    const baseSync = getMemorySyncStats(db);

    assert.equal(baseRes.isSharded, true, 'expected unified_studio_state to be sharded');
    const authBase = countAuthoritativeRows(state);
    const entriesBase = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`).get()?.n) || 0;
    const ftsBase = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(entriesBase, authBase, 'baseline memory_entries_v1 must equal authoritative count');
    assert.equal(ftsBase, entriesBase, 'baseline memory_entries_fts must match content table');
    assert.equal(baseSync.last.fullSyncActors, ACTOR_COUNT);

    // 2) Warmup no-op write (excluded from assertions to absorb initial JIT/GC jitter).
    const warmup = measureWrite(() => setKv('unified_studio_state', state));
    const warmupSync = getMemorySyncStats(db);
    assert.equal(warmup.result.wrote, false);
    assert.equal(warmup.result.io.upserts, 0, 'warmup noop setKv must perform 0 upserts');
    assert.equal(warmup.result.io.selects, 0, 'warmup noop setKv must perform 0 selects');
    assert.equal(warmupSync.last.skippedActors, ACTOR_COUNT);
    assert.equal(warmupSync.last.attempted, 0);

    // 3) No-op repeat writes: measure SAMPLE_COUNT times, take min-of-N for wall-clock and CPU.
    const noopWallSamples = [];
    const noopCpuSamples = [];
    for (let s = 0; s < SAMPLE_COUNT; s += 1) {
      const m = measureWrite(() => setKv('unified_studio_state', state));
      const noopSync = getMemorySyncStats(db);
      assert.equal(m.result.wrote, false);
      assert.equal(m.result.io.upserts, 0, 'noop repeat setKv must perform 0 upserts');
      assert.equal(m.result.io.selects, 0, 'noop repeat setKv must perform 0 selects');
      assert.equal(noopSync.last.skippedActors, ACTOR_COUNT);
      assert.equal(noopSync.last.attempted, 0);
      noopWallSamples.push(m.wallMs);
      noopCpuSamples.push(m.cpuMs);
    }
    const noopMs = Math.min(...noopWallSamples);
    const noopCpuMs = Math.min(...noopCpuSamples);

    // 4) Incremental ticks: append 5 new entries to actor_6, SAMPLE_COUNT times.
    const targetActor = state.actors.actor_6;
    const incWallSamples = [];
    const incCpuSamples = [];
    const incUpsertSamples = [];
    const incSelectSamples = [];
    for (let s = 0; s < SAMPLE_COUNT; s += 1) {
      const startIdx = targetActor.life.timeline.length;
      for (let i = 0; i < 5; i += 1) {
        const idx = startIdx + i;
        targetActor.life.timeline.push({
          id: `actor_6_e_${idx}`,
          tick: idx,
          lifeTick: idx,
          worldTick: idx,
          kind: 'life',
          text: `Actor 6 incremental tick event number ${idx} at the harbor gate.`,
          sceneName: 'Harbor Gate',
          branch: 'main',
          witness: 'self',
          visibility: 'public',
          tags: ['tick'],
        });
      }

      const m = measureWrite(() => setKv('unified_studio_state', state));
      const incSync = getMemorySyncStats(db);
      assert.equal(m.result.wrote, true);
      assert.ok(
        m.result.io.upserts >= 1 && m.result.io.upserts <= 3,
        `incremental 5-entry setKv must only rewrite header + 1-2 changed shards, got ${m.result.io.upserts} upserts`,
      );
      assert.ok(
        m.result.io.selects >= 1 && m.result.io.selects <= 3,
        `incremental 5-entry setKv must only select header + 1-2 changed shards, got ${m.result.io.selects} selects`,
      );
      assert.equal(incSync.last.skippedActors, ACTOR_COUNT - 1);
      assert.equal(incSync.last.incrementalActors, 1);
      assert.equal(incSync.last.fullSyncActors, 0);
      // 5 new entries + 1 overlapping anchor entry = 6 upserts attempted.
      assert.equal(incSync.last.attempted, 6);
      incWallSamples.push(m.wallMs);
      incCpuSamples.push(m.cpuMs);
      incUpsertSamples.push(m.result.io.upserts);
      incSelectSamples.push(m.result.io.selects);
    }
    const incrementalMs = Math.min(...incWallSamples);
    const incrementalMedianMs = median(incWallSamples);
    const incrementalCpuMs = Math.min(...incCpuSamples);
    const noopMedianMs = median(noopWallSamples);

    const authInc = countAuthoritativeRows(state);
    const entriesInc = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`).get()?.n) || 0;
    const ftsInc = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(entriesInc, authInc, 'incremental memory_entries_v1 must equal authoritative count');
    assert.equal(ftsInc, entriesInc, 'incremental memory_entries_fts must match content table');

    // Report measured timings (both wall-clock min-of-N and CPU min-of-N are hard-gated at <300ms).
    console.log(
      `[WRITE_PATH_BUDGET] bytes=${baseRes.bytes} shards=${baseRes.shardCount} `
      + `n=${SAMPLE_COUNT} baselineMs=${baselineMs.toFixed(1)} warmupMs=${warmup.wallMs.toFixed(1)} `
      + `warmupCpuMs=${warmup.cpuMs.toFixed(1)} `
      + `incremental5CpuMs=${incrementalCpuMs.toFixed(1)} noopCpuMs=${noopCpuMs.toFixed(1)} `
      + `incremental5WallMinMs=${incrementalMs.toFixed(1)} `
      + `incremental5WallMedianMs=${incrementalMedianMs.toFixed(1)} `
      + `noopWallMinMs=${noopMs.toFixed(1)} noopWallMedianMs=${noopMedianMs.toFixed(1)} `
      + `incUpserts=[${incUpsertSamples.join(',')}] incSelects=[${incSelectSamples.join(',')}] `
      + `incWallSamples=${fmtSamples(incWallSamples)} incCpuSamples=${fmtSamples(incCpuSamples)} `
      + `noopWallSamples=${fmtSamples(noopWallSamples)} noopCpuSamples=${fmtSamples(noopCpuSamples)}`,
    );

    // Hard assertions: both wall-clock min-of-N and CPU min-of-N must stay below 300ms.
    assert.ok(
      incrementalMs < BUDGET_MS,
      `incremental 5-entry setKv min-${SAMPLE_COUNT} wall exceeded ${BUDGET_MS}ms: ${incrementalMs.toFixed(1)}ms`,
    );
    assert.ok(
      noopMs < BUDGET_MS,
      `noop repeat setKv min-${SAMPLE_COUNT} wall exceeded ${BUDGET_MS}ms: ${noopMs.toFixed(1)}ms`,
    );
    assert.ok(
      incrementalCpuMs < BUDGET_MS,
      `incremental 5-entry setKv min-${SAMPLE_COUNT} CPU exceeded ${BUDGET_MS}ms: ${incrementalCpuMs.toFixed(1)}ms`,
    );
    assert.ok(
      noopCpuMs < BUDGET_MS,
      `noop repeat setKv min-${SAMPLE_COUNT} CPU exceeded ${BUDGET_MS}ms: ${noopCpuMs.toFixed(1)}ms`,
    );

    // 5) Replace/shorten timeline on actor_2 -> must fall back to full sync and preserve exact counts.
    state.actors.actor_2.life.timeline = state.actors.actor_2.life.timeline.slice(0, 100);
    setKv('unified_studio_state', state);
    const shrinkSync = getMemorySyncStats(db);
    assert.equal(shrinkSync.last.fullSyncActors, 1);
    assert.equal(shrinkSync.last.skippedActors, ACTOR_COUNT - 1);

    const authShrink = countAuthoritativeRows(state);
    const entriesShrink = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`).get()?.n) || 0;
    const ftsShrink = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(entriesShrink, authShrink, 'after shrink fallback memory_entries_v1 must equal authoritative count');
    assert.equal(ftsShrink, entriesShrink, 'after shrink fallback memory_entries_fts must match content table');

    // 6) Reorder/replace tail id with same length on actor_3 -> must fall back to full sync.
    const a3tl = state.actors.actor_3.life.timeline;
    const lastEntry = a3tl[a3tl.length - 1];
    a3tl[a3tl.length - 1] = { ...lastEntry, id: 'actor_3_replaced_tail', text: 'Replaced tail memory entry.' };
    setKv('unified_studio_state', state);
    const replaceSync = getMemorySyncStats(db);
    assert.equal(replaceSync.last.fullSyncActors, 1);
    const authReplace = countAuthoritativeRows(state);
    const entriesReplace = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_ENTRIES_TABLE}`).get()?.n) || 0;
    const ftsReplace = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(entriesReplace, authReplace, 'after tail replacement memory_entries_v1 must match authoritative');
    assert.equal(ftsReplace, entriesReplace, 'after tail replacement memory_entries_fts must match content table');

    // 7) Verify cursor reset clears all cursors and readback matches latest actor_6 entry.
    assert.equal(resetMemorySyncCursors(db), ACTOR_COUNT);
    assert.equal(getMemorySyncStats(db).cursors, 0);
    const loaded = getKv('unified_studio_state', null);
    assert.equal(loaded.actors.actor_6.life.timeline.length, ENTRIES_PER_ACTOR + 5 * SAMPLE_COUNT);
    assert.equal(loaded.actors.actor_2.life.timeline.length, 100);
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
