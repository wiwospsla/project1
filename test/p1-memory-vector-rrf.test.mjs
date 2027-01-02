// R14 Phase 3 Stage 2 acceptance: vector stage + RRF (k=60) + PK migration + background daemon.
// Verifies: (1) pending vector stage returns FTS hits with degraded:true without calling embedder,
// (2) ready vector stage fuses lexical + vector via RRF k=60 and outperforms single-route on a
// fixed benchmark, (3) timeout/throw embedder degrades cleanly to FTS hits with budget/timeout
// reason and total>0, (4) memory_vectors_v1 PK migration is idempotent and keeps same entry_id
// across distinct kinds, (5) persistent background daemon gracefully falls back when ONNX weights
// are absent without breaking FTS or blocking the event loop. Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_QUERY_EMBED_COOLDOWN_MS,
  DEFAULT_QUERY_EMBED_IDLE_MS,
  DEFAULT_QUERY_VEC_CACHE_MAX,
  DEFAULT_QUERY_VEC_CACHE_TTL_MS,
  DEFAULT_VECTOR_DAEMON_BATCH_SIZE,
  DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS,
  DEFAULT_VECTOR_DAEMON_INTERVAL_MS,
  MEMORY_ENTRIES_TABLE,
  MEMORY_VECTORS_TABLE,
  QUERY_EMBED_DISABLED_REASON,
  VECTOR_DAEMON_DISABLED_REASON,
  clearQueryVectorCache,
  ensureMemoryStoreSchema,
  getBackgroundVectorDaemonStatus,
  getGlobalQueryEmbedState,
  getQueryVectorCacheStats,
  isQueryEmbedEnabled,
  isVectorDaemonEnabled,
  markRequestActivity,
  queryMemoryStore,
  resetGlobalQueryEmbedState,
  resetRequestActivityAt,
  runBackgroundVectorBatch,
  scheduleMemoryBackfill,
  setQueryVectorCacheEntry,
  startBackgroundVectorDaemon,
  stopBackgroundVectorDaemon,
  syncActorMemoryEntries,
} from '../src/infrastructure/memory_store_sqlite.mjs';
import { RRF_K } from '../src/core/memory_index.mjs';
import { EMBED_DIM, embedText } from '../src/core/vector_embed.mjs';

function makeTempDb(prefix = 'p1-vec-rrf-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'rp_store.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS rp_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  return { dir, dbPath, db };
}

function getPkColumns(db, tableName) {
  return db.prepare(`PRAGMA table_info(${tableName});`).all()
    .filter((c) => Number(c?.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((c) => String(c.name || ''));
}

function makeSemanticFakeEmbedder(dim = 16, model = 'fake_semantic_v1') {
  const normalize = (arr) => {
    const norm = Math.sqrt(arr.reduce((s, x) => s + x * x, 0)) || 1;
    return arr.map((x) => x / norm);
  };
  const encode = (text) => {
    const t = String(text || '').toLowerCase();
    const v = new Array(dim).fill(0);
    // Axis 0: moonlight/silver chalice semantic concept
    if (t.includes('月光') || t.includes('银杯') || t.includes('酒杯')) v[0] += 0.9;
    if (t.includes('重逢') || t.includes('约定') || t.includes('誓言')) v[1] += 0.9;
    // Axis 2: winery/evening breeze
    if (t.includes('晨曦酒庄') || t.includes('葡萄园') || t.includes('晚风')) v[2] += 0.85;
    // Axis 3: pure synonym cluster with zero lexical overlap against FTS query
    if (t.includes('旧风车') || t.includes('黄昏密约') || t.includes('旧日黄昏之约') || t.includes('银质圣杯')) {
      v[0] += 1.0;
    }
    if (t.includes('黄昏密约') || t.includes('旧日黄昏之约') || t.includes('旧风车')) v[1] += 0.95;
    // Distractor axes
    if (t.includes('铁匠铺') || t.includes('箭簇')) v[4] += 1.0;
    if (t.includes('炼金工坊') || t.includes('药剂')) v[5] += 1.0;
    if (t.includes('巡逻') || t.includes('城墙')) v[6] += 1.0;
    if (t.includes('图书馆') || t.includes('古籍')) v[7] += 1.0;
    if (v.every((x) => x === 0)) v[8] = 1.0;
    return normalize(v);
  };
  return {
    model,
    dim,
    encode,
    async embedMany(texts) {
      return texts.map((t) => encode(t));
    },
    dispose() {},
  };
}

function seedBenchCorpus(db) {
  ensureMemoryStoreSchema(db);
  const entries = [
    // Exact lexical match, weaker semantic phrasing
    {
      id: 'bench_lex_only',
      tick: 1,
      text: '晨曦酒庄 仓库清点 晨曦酒庄 木桶登记 晨曦酒庄 无特别事件',
      kind: 'life',
      visibility: 'public',
      tags: ['winery'],
    },
    // Matches both lexical query and semantic vector strongly -> should win RRF top-1
    {
      id: 'bench_both',
      tick: 2,
      text: '晨曦酒庄 月光银杯下约定重逢 晚风吹过葡萄园',
      kind: 'life',
      visibility: 'public',
      tags: ['winery', 'promise'],
    },
    // Zero lexical overlap with "晨曦酒庄", strong semantic match -> only vector route finds it
    {
      id: 'bench_sem_only',
      tick: 3,
      text: '旧风车旁立下的黄昏密约 银质圣杯闪烁微光',
      kind: 'life',
      visibility: 'public',
      tags: ['promise'],
    },
    // Noise distractors
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `bench_noise_${i}`,
      tick: 10 + i,
      text: i % 3 === 0
        ? `铁匠铺订单 第${i}批 精铁箭簇 淬火冷却`
        : (i % 3 === 1
          ? `炼金工坊 第${i}次 调配耐热药剂 炉温稳定`
          : `图书馆编目 第${i}排 古籍除尘 羊皮卷修补`),
      kind: 'life',
      visibility: 'public',
      tags: ['routine'],
    })),
  ];
  syncActorMemoryEntries(db, 'diluc', entries, { replace: true, wrapTx: true });
  return entries;
}

test('1. pending vector stage returns FTS hits fast, degraded:true, without calling embedder', () => {
  const { dir, db } = makeTempDb('p1-vec-pending-');
  try {
    seedBenchCorpus(db);
    let embedCalls = 0;
    const spyEmbedder = () => {
      embedCalls += 1;
      return new Array(16).fill(0.1);
    };

    const res = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄',
      viewer: 'self',
      limit: 10,
      queryEmbedder: spyEmbedder,
    });

    assert.equal(res.engine, 'sqlite_fts5');
    assert.equal(res.vectorStage, 'pending');
    assert.equal(res.vectorCount, 0);
    assert.equal(res.hybrid, false);
    assert.equal(res.degraded, true);
    assert.equal(res.reason, 'vector_stage_not_ready');
    assert.ok(res.total > 0, `expected FTS total > 0, got ${res.total}`);
    assert.ok(res.routes.lexical.hits > 0);
    assert.equal(res.routes.vector.hits, 0);
    assert.ok(res.queryMs < 500, `expected queryMs < 500ms, got ${res.queryMs}`);
    assert.equal(embedCalls, 0, 'pending vector stage must not invoke query embedder');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. ready vector stage fuses lexical + vector with RRF (k=60) and outperforms single route', async () => {
  assert.equal(RRF_K, 60);
  const { dir, db } = makeTempDb('p1-vec-hybrid-');
  try {
    seedBenchCorpus(db);
    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');

    const batchRes = await runBackgroundVectorBatch(db, {
      batchSize: 16,
      maxBatches: 4,
      embedder: fakeEmbedder,
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.written, 15);
    assert.equal(batchRes.vectorCount, 15);

    const query = '晨曦酒庄 月光银杯 约定重逢';

    // Pure lexical route baseline (vector disabled)
    const lexOnly = queryMemoryStore(db, {
      actorId: 'diluc',
      q: query,
      viewer: 'self',
      limit: 5,
      disableVector: true,
    });
    assert.equal(lexOnly.hybrid, false);
    assert.equal(lexOnly.routes.vector.hits, 0);

    // Hybrid RRF route (explicit opt-in)
    const hybridRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: query,
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      queryEmbedder: (q) => fakeEmbedder.encode(q),
      vectorSimilarity: 0.4,
    });

    assert.equal(hybridRes.vectorStage, 'ready');
    assert.equal(hybridRes.hybrid, true);
    assert.equal(hybridRes.stage, 'hybrid_rrf');
    assert.equal(hybridRes.degraded, false);
    assert.equal(hybridRes.reason, '');
    assert.ok(hybridRes.routes.lexical.hits > 0);
    assert.ok(hybridRes.routes.vector.hits > 0);
    assert.equal(hybridRes.items[0].id, 'bench_both', 'combined two-route entry should rank top-1');

    // Cross-phrasing zero-overlap benchmark: pure lexical misses bench_sem_only, hybrid finds it.
    const crossLex = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '黄昏密约',
      viewer: 'self',
      limit: 5,
      disableVector: true,
    });
    const crossHybrid = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '黄昏密约',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      queryEmbedder: (q) => fakeEmbedder.encode(q),
      vectorSimilarity: 0.4,
    });
    assert.ok(crossHybrid.items.some((e) => e.id === 'bench_sem_only'));
    assert.ok(crossHybrid.routes.vector.hits > 0);
    assert.equal(crossHybrid.hybrid, true);
    assert.ok(crossHybrid.total >= crossLex.total);

    // Zero lexical hit + strong semantic hit benchmark
    const zeroLexQ = '旧日黄昏之约';
    const zLex = queryMemoryStore(db, {
      actorId: 'diluc',
      q: zeroLexQ,
      viewer: 'self',
      limit: 5,
      disableVector: true,
    });
    const zHyb = queryMemoryStore(db, {
      actorId: 'diluc',
      q: zeroLexQ,
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      queryEmbedder: (q) => fakeEmbedder.encode(q),
      vectorSimilarity: 0.4,
    });
    assert.equal(zLex.total, 0);
    assert.ok(zHyb.total > 0);
    assert.equal(zHyb.hybrid, true);
    assert.equal(zHyb.items[0].id, 'bench_sem_only');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. timeout/throwing/async query embedder degrades to FTS hits with budget/timeout reason', async () => {
  const { dir, db } = makeTempDb('p1-vec-budget-');
  try {
    seedBenchCorpus(db);
    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');
    await runBackgroundVectorBatch(db, { batchSize: 16, maxBatches: 4, embedder: fakeEmbedder });

    const cases = [
      {
        name: 'timeout_error',
        fn: () => {
          const err = new Error('query_embed_timeout');
          err.code = 'LOCAL_EMBED_TIMEOUT';
          throw err;
        },
        expectBudgetOrTimeout: true,
      },
      {
        name: 'async_promise_rejected_for_sync_budget',
        fn: () => new Promise(() => {}),
        expectBudgetOrTimeout: true,
      },
      {
        name: 'generic_throw',
        fn: () => {
          throw new Error('embed_exploded');
        },
        expectBudgetOrTimeout: false,
      },
    ];

    for (const c of cases) {
      const res = queryMemoryStore(db, {
        actorId: 'diluc',
        q: '晨曦酒庄',
        viewer: 'self',
        limit: 10,
        embedBudgetMs: 15,
        queryEmbedEnabled: true,
        queryEmbedder: c.fn,
      });
      assert.equal(res.hybrid, false, `${c.name}: must fall back from hybrid`);
      assert.equal(res.degraded, true, `${c.name}: must mark degraded:true`);
      assert.ok(res.total > 0, `${c.name}: must preserve FTS hits (total > 0)`);
      assert.ok(res.items.length > 0, `${c.name}: must return lexical items`);
      assert.ok(res.queryMs < 500, `${c.name}: must not block, got ${res.queryMs}ms`);
      assert.ok(res.reason && res.reason.length > 0, `${c.name}: must expose non-empty reason`);
      if (c.expectBudgetOrTimeout) {
        assert.match(res.reason, /budget|timeout/i, `${c.name}: reason must mention budget/timeout`);
      }
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. memory_vectors_v1 PK migration is idempotent and coexists for same entry_id with different kind', async () => {
  const { dir, dbPath, db: db1 } = makeTempDb('p1-vec-pk-mig-');
  try {
    // Legacy table shape: PRIMARY KEY (actor_id, entry_id)
    db1.exec(`
      INSERT INTO rp_kv (key, value) VALUES ('keep_me', '{"ok":true}');
      CREATE TABLE ${MEMORY_VECTORS_TABLE} (
        actor_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        model TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (actor_id, entry_id)
      );
    `);
    assert.deepEqual(getPkColumns(db1, MEMORY_VECTORS_TABLE), ['actor_id', 'entry_id']);

    // First migration
    ensureMemoryStoreSchema(db1);
    assert.deepEqual(getPkColumns(db1, MEMORY_VECTORS_TABLE), ['actor_id', 'kind', 'entry_id']);
    assert.deepEqual(getPkColumns(db1, MEMORY_ENTRIES_TABLE), ['actor_id', 'kind', 'entry_id']);
    // rp_kv must be untouched
    assert.equal(db1.prepare('SELECT value FROM rp_kv WHERE key = ?').get('keep_me')?.value, '{"ok":true}');

    // Insert same actor_id + same entry_id with two distinct kinds
    syncActorMemoryEntries(db1, 'venti', [
      { id: 'dup_id', kind: 'life', text: '风花节广场演奏风琴', tick: 1 },
      { id: 'dup_id', kind: 'oc_memory', text: '暗处观察旅行者背影', tick: 2 },
    ], { replace: true, wrapTx: true });

    const fake = makeSemanticFakeEmbedder(16, 'fake_pk_v1');
    const batch = await runBackgroundVectorBatch(db1, { batchSize: 10, maxBatches: 2, embedder: fake });
    assert.equal(batch.ok, true);
    assert.equal(batch.written, 2);

    const vecRows = db1.prepare(
      `SELECT actor_id, kind, entry_id FROM ${MEMORY_VECTORS_TABLE} WHERE actor_id = 'venti' AND entry_id = 'dup_id' ORDER BY kind`,
    ).all();
    assert.equal(vecRows.length, 2, 'two vector rows with same entry_id and different kind must coexist');
    assert.deepEqual(vecRows.map((r) => r.kind), ['life', 'oc_memory']);
  } finally {
    db1.close();
  }

  // Reopen and re-run ensureMemoryStoreSchema -> must be idempotent and preserve both vector rows
  const db2 = new DatabaseSync(dbPath);
  try {
    ensureMemoryStoreSchema(db2);
    assert.deepEqual(getPkColumns(db2, MEMORY_VECTORS_TABLE), ['actor_id', 'kind', 'entry_id']);
    const vecCount = Number(db2.prepare(`SELECT count(*) AS n FROM ${MEMORY_VECTORS_TABLE}`).get()?.n) || 0;
    assert.equal(vecCount, 2, 'idempotent reopen must preserve existing 3-column PK vector rows');
    assert.equal(db2.prepare('SELECT value FROM rp_kv WHERE key = ?').get('keep_me')?.value, '{"ok":true}');
  } finally {
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5. background vector daemon gracefully falls back to local_hash when ONNX weights are missing', async () => {
  const { dir, db } = makeTempDb('p1-vec-daemon-');
  const missingModelDir = join(dir, 'nonexistent_model');
  try {
    resetRequestActivityAt(0);
    seedBenchCorpus(db);

    const daemon = startBackgroundVectorDaemon(db, {
      enabled: true,
      intervalMs: 120,
      backoffMs: 500,
      batchSize: 8,
      maxBatches: 2,
      modelDir: missingModelDir,
      fallbackToHash: true,
    });
    const tickRes = await daemon.runOnce();
    const statusBeforeStop = getBackgroundVectorDaemonStatus(db);
    stopBackgroundVectorDaemon(db);
    const statusAfterStop = getBackgroundVectorDaemonStatus(db);

    assert.equal(tickRes.ok, true);
    assert.equal(tickRes.model, 'local_hash');
    assert.equal(tickRes.degraded, true);
    assert.ok(tickRes.written > 0);
    assert.equal(statusBeforeStop.model, 'local_hash');
    assert.equal(statusBeforeStop.degraded, true);
    assert.equal(statusAfterStop.status, 'stopped');

    // Query side can reuse local_hash vectors without injecting any embedder and without blocking (opt-in).
    const res = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
    });
    assert.equal(res.vectorStage, 'ready');
    assert.ok(res.total > 0);
    assert.equal(res.embedProvider.id, 'local_hash');
    assert.equal(embedText('晨曦酒庄').length, EMBED_DIM);
    assert.ok(res.queryMs < 500);
  } finally {
    stopBackgroundVectorDaemon(db);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('6. daemon request-aware idle throttle skips ticks while active, resumes when idle, stops cleanly', async () => {
  const { dir, db } = makeTempDb('p1-vec-throttle-');
  try {
    seedBenchCorpus(db);
    assert.equal(DEFAULT_VECTOR_DAEMON_INTERVAL_MS, 3000);
    assert.equal(DEFAULT_VECTOR_DAEMON_BATCH_SIZE, 8);
    assert.equal(DEFAULT_VECTOR_DAEMON_IDLE_WINDOW_MS, 1500);

    let fakeNow = 10000;
    let lastAct = 9500;
    let batchCalls = 0;
    let skippedEvents = 0;
    const fakeBatch = async () => {
      batchCalls += 1;
      return { ok: true, written: 4, remaining: 11, model: 'fake_semantic_v1', degraded: false };
    };

    const daemon = startBackgroundVectorDaemon(db, {
      enabled: true,
      intervalMs: 3000,
      backoffMs: 10000,
      batchSize: 8,
      requestIdleWindowMs: 1500,
      nowFn: () => fakeNow,
      lastActivityFn: () => lastAct,
      runBatchFn: fakeBatch,
      onSkip: () => { skippedEvents += 1; },
    });

    // Only 500ms idle (< 1500ms window): tick must skip and write zero vectors.
    const skipRes = await daemon.runOnce();
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.written, 0);
    assert.equal(skipRes.reason, 'request_active_throttle');
    assert.equal(batchCalls, 0);
    assert.equal(skippedEvents, 1);
    assert.equal(getBackgroundVectorDaemonStatus(db).skippedTicks, 1);
    assert.equal(getBackgroundVectorDaemonStatus(db).vectorCount, 0);

    // Advance fake clock past idle window (2000ms idle >= 1500ms): tick runs.
    fakeNow = 11500;
    const runRes = await daemon.runOnce();
    assert.equal(runRes.ok, true);
    assert.equal(Boolean(runRes.skipped), false);
    assert.equal(runRes.written, 4);
    assert.equal(batchCalls, 1);

    // Mark fresh activity and verify daemon skips again without invoking batch.
    lastAct = 11400;
    fakeNow = 12000;
    const skipAgain = await daemon.runOnce();
    assert.equal(skipAgain.skipped, true);
    assert.equal(batchCalls, 1);
    assert.equal(skippedEvents, 2);

    // Stop daemon and verify no further ticks run even when idle.
    stopBackgroundVectorDaemon(db);
    fakeNow = 20000;
    const afterStop = await daemon.runOnce();
    assert.equal(afterStop, null);
    assert.equal(batchCalls, 1);
    assert.equal(getBackgroundVectorDaemonStatus(db).status, 'stopped');

    // Verify module-level activity clock helper tracks monotonically.
    resetRequestActivityAt(0);
    assert.equal(markRequestActivity(5000), 5000);
    assert.equal(markRequestActivity(4000), 5000);
    assert.equal(markRequestActivity(7500), 7500);
  } finally {
    stopBackgroundVectorDaemon(db);
    resetRequestActivityAt(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7. LRU query vector cache serves hybrid RRF on hit, schedules async bg embed on miss, honors TTL & errors', async () => {
  const { dir, db } = makeTempDb('p1-vec-qcache-');
  try {
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    seedBenchCorpus(db);
    clearQueryVectorCache(db);
    assert.equal(DEFAULT_QUERY_VEC_CACHE_MAX, 64);
    assert.equal(DEFAULT_QUERY_VEC_CACHE_TTL_MS, 10 * 60 * 1000);
    assert.equal(DEFAULT_QUERY_EMBED_IDLE_MS, 2000);
    assert.equal(DEFAULT_QUERY_EMBED_COOLDOWN_MS, 5000);

    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');
    await runBackgroundVectorBatch(db, {
      batchSize: 16,
      maxBatches: 4,
      embedder: fakeEmbedder,
    });

    let fakeNow = 100000;
    const scheduled = [];
    let bgCalls = 0;
    let resolveBg = null;
    const bgDone = new Promise((r) => { resolveBg = r; });

    const bgEmbedder = {
      model: 'fake_semantic_v1',
      dim: 16,
      async embedMany(texts) {
        bgCalls += 1;
        return texts.map((t) => fakeEmbedder.encode(t));
      },
    };

    // (1) Cold cache miss while idle (no prior activity): returns FTS, degraded:true, schedules bg embed once.
    const cold = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯 约定重逢',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      queryVecCacheTtlMs: 1000,
      vectorSimilarity: 0.4,
      bgQueryEmbedder: bgEmbedder,
      onQueryEmbedScheduled: (info) => scheduled.push(info),
      onQueryEmbedComplete: (info) => resolveBg(info),
    });
    assert.equal(cold.hybrid, false);
    assert.equal(cold.degraded, true);
    assert.equal(cold.reason, 'vector_query_embed_unavailable');
    assert.ok(cold.total > 0, `expected FTS total > 0 on cold miss, got ${cold.total}`);
    assert.ok(cold.queryMs < 500, `expected cold queryMs < 500ms, got ${cold.queryMs}`);
    assert.equal(cold.vectorCache.hit, false);
    assert.equal(scheduled.length, 1, 'cold miss must schedule one background embed job');
    assert.equal(bgCalls, 0, 'request path must not execute bg embed synchronously');

    // Await background embed completion -> cache populated automatically.
    const bgRes = await bgDone;
    assert.equal(bgRes.ok, true);
    assert.equal(bgCalls, 1);
    assert.equal(getQueryVectorCacheStats(db).entries, 1);

    // (2) Warm cache hit (with different casing/whitespace normalization): hybrid:true + vector hits > 0.
    const warm = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '  晨曦酒庄   月光银杯 约定重逢  ',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow + 200,
      queryVecCacheTtlMs: 1000,
      vectorSimilarity: 0.4,
      bgQueryEmbedder: bgEmbedder,
    });
    assert.equal(warm.hybrid, true);
    assert.equal(warm.stage, 'hybrid_rrf');
    assert.equal(warm.degraded, false);
    assert.equal(warm.vectorCache.hit, true);
    assert.ok(warm.routes.vector.hits > 0);
    assert.equal(warm.items[0].id, 'bench_both');
    assert.equal(bgCalls, 1, 'cache hit must not re-schedule background embed');

    // (3) TTL expired: advance clock past both idle (2000ms) and cooldown (5000ms), then re-schedule.
    let resolveExpired = null;
    const expiredDone = new Promise((r) => { resolveExpired = r; });
    const expired = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯 约定重逢',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow + 6000,
      queryVecCacheTtlMs: 1000,
      vectorSimilarity: 0.4,
      bgQueryEmbedder: bgEmbedder,
      onQueryEmbedComplete: (info) => resolveExpired(info),
    });
    assert.equal(expired.hybrid, false);
    assert.equal(expired.degraded, true);
    assert.equal(expired.vectorCache.hit, false);
    assert.ok(expired.total > 0);
    await expiredDone;
    assert.equal(bgCalls, 2);

    // (4) Background embed throws (after idle + cooldown): request still succeeds with FTS hits & degraded meta.
    let resolveFail = null;
    const failDone = new Promise((r) => { resolveFail = r; });
    const throwingBg = {
      model: 'fake_semantic_v1',
      dim: 16,
      async embedMany() {
        throw new Error('bg_onnx_boom');
      },
    };
    const failReq = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 仓库清点',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow + 12000,
      bgQueryEmbedder: throwingBg,
      onQueryEmbedComplete: (info) => resolveFail(info),
    });
    assert.equal(failReq.hybrid, false);
    assert.equal(failReq.degraded, true);
    assert.ok(failReq.total > 0);
    const failOutcome = await failDone;
    assert.equal(failOutcome.ok, false);
    const statsAfterFail = getQueryVectorCacheStats(db);
    assert.ok(statsAfterFail.failed >= 1);
    assert.equal(statsAfterFail.degraded, true);
    assert.match(statsAfterFail.lastError, /bg_onnx_boom/);

    // (5) Explicit LRU eviction with maxEntries=2 and pre-seeded cache entry.
    clearQueryVectorCache(db);
    setQueryVectorCacheEntry(db, 'q1', fakeEmbedder.encode('晨曦酒庄'), { model: 'fake_semantic_v1', now: fakeNow, maxEntries: 2 });
    setQueryVectorCacheEntry(db, 'q2', fakeEmbedder.encode('铁匠铺'), { model: 'fake_semantic_v1', now: fakeNow, maxEntries: 2 });
    setQueryVectorCacheEntry(db, 'q3', fakeEmbedder.encode('图书馆'), { model: 'fake_semantic_v1', now: fakeNow, maxEntries: 2 });
    assert.equal(getQueryVectorCacheStats(db).entries, 2);
    const evicted = queryMemoryStore(db, {
      actorId: 'diluc',
      q: 'q1',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      scheduleBgQueryEmbed: false,
    });
    assert.equal(evicted.vectorCache.hit, false);
  } finally {
    clearQueryVectorCache(db);
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8. background query embed enforces idle gate, cooldown, and global single-flight', async () => {
  const { dir, db } = makeTempDb('p1-vec-qgate-');
  try {
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    seedBenchCorpus(db);
    clearQueryVectorCache(db);

    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');
    await runBackgroundVectorBatch(db, { batchSize: 16, maxBatches: 4, embedder: fakeEmbedder });

    let fakeNow = 50000;
    let fakeLastAct = 49500; // 500ms ago (< 2000ms idle)
    let scheduledCount = 0;
    let releaseBg = null;
    let startedCount = 0;
    const controlledBg = {
      model: 'fake_semantic_v1',
      dim: 16,
      async embedMany(texts) {
        startedCount += 1;
        await new Promise((r) => { releaseBg = r; });
        return texts.map((t) => fakeEmbedder.encode(t));
      },
    };

    // (1) Active request within 500ms -> must NOT schedule; global in-flight stays 0; skipped increments.
    const activeRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      lastActivityFn: () => fakeLastAct,
      queryEmbedIdleMs: 2000,
      queryEmbedCooldownMs: 5000,
      bgQueryEmbedder: controlledBg,
      onQueryEmbedScheduled: () => { scheduledCount += 1; },
      markActivity: false,
    });
    assert.equal(activeRes.hybrid, false);
    assert.equal(activeRes.degraded, true);
    assert.equal(activeRes.reason, 'vector_query_embed_unavailable');
    assert.ok(activeRes.total > 0);
    assert.equal(scheduledCount, 0);
    assert.equal(getGlobalQueryEmbedState().inFlight, 0);
    assert.equal(activeRes.vectorCache.skipped, 1);
    assert.equal(activeRes.vectorCache.lastSkipReason, 'request_active');

    // (2) Idle 3000ms -> allowed to schedule; global in-flight becomes 1.
    fakeNow = 52500; // 3000ms after fakeLastAct (49500)
    const idleRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      lastActivityFn: () => fakeLastAct,
      queryEmbedIdleMs: 2000,
      queryEmbedCooldownMs: 5000,
      bgQueryEmbedder: controlledBg,
      onQueryEmbedScheduled: () => { scheduledCount += 1; },
      markActivity: false,
    });
    assert.equal(scheduledCount, 1);
    assert.equal(getGlobalQueryEmbedState().inFlight, 1);
    assert.equal(idleRes.vectorCache.globalInFlight, 1);

    // (4) A second distinct cold query while first is in-flight -> global single-flight keeps max 1.
    const concurrentRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 仓库清点',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      lastActivityFn: () => fakeLastAct,
      queryEmbedIdleMs: 2000,
      queryEmbedCooldownMs: 5000,
      bgQueryEmbedder: controlledBg,
      onQueryEmbedScheduled: () => { scheduledCount += 1; },
      markActivity: false,
    });
    assert.equal(scheduledCount, 1);
    assert.equal(getGlobalQueryEmbedState().inFlight, 1);
    assert.equal(concurrentRes.vectorCache.skipped, 2);
    assert.equal(concurrentRes.vectorCache.lastSkipReason, 'global_in_flight');

    // Allow the single background job to run and settle.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(startedCount, 1);
    assert.equal(getGlobalQueryEmbedState().inFlight, 1);
    releaseBg();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getGlobalQueryEmbedState().inFlight, 0);

    // (3) Cooldown period (2000ms after start < 5000ms cooldown) -> cold query must NOT schedule.
    fakeNow = 54500;
    const coolRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 木桶登记',
      viewer: 'self',
      limit: 5,
      queryEmbedEnabled: true,
      nowFn: () => fakeNow,
      lastActivityFn: () => fakeLastAct,
      queryEmbedIdleMs: 2000,
      queryEmbedCooldownMs: 5000,
      bgQueryEmbedder: controlledBg,
      onQueryEmbedScheduled: () => { scheduledCount += 1; },
      markActivity: false,
    });
    assert.equal(scheduledCount, 1);
    assert.equal(getGlobalQueryEmbedState().inFlight, 0);
    assert.equal(coolRes.vectorCache.skipped, 3);
    assert.equal(coolRes.vectorCache.lastSkipReason, 'cooldown');
  } finally {
    clearQueryVectorCache(db);
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9. loadtest regression: continuous request activity triggers zero background query embeds', async () => {
  const { dir, db } = makeTempDb('p1-vec-loadreg-');
  try {
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    seedBenchCorpus(db);
    clearQueryVectorCache(db);

    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');
    await runBackgroundVectorBatch(db, { batchSize: 16, maxBatches: 4, embedder: fakeEmbedder });

    let bgStarted = 0;
    let scheduledCount = 0;
    const spyBg = {
      model: 'fake_semantic_v1',
      dim: 16,
      async embedMany(texts) {
        bgStarted += 1;
        return texts.map((t) => fakeEmbedder.encode(t));
      },
    };

    markRequestActivity();
    const queries = [
      '晨曦酒庄 仓库清点',
      '晨曦酒庄 月光银杯',
      '晨曦酒庄 木桶登记',
    ];
    for (let i = 0; i < 20; i += 1) {
      markRequestActivity();
      const res = queryMemoryStore(db, {
        actorId: 'diluc',
        q: `${queries[i % queries.length]}`,
        viewer: 'self',
        limit: 5,
        queryEmbedEnabled: true,
        queryEmbedIdleMs: 2000,
        queryEmbedCooldownMs: 5000,
        bgQueryEmbedder: spyBg,
        onQueryEmbedScheduled: () => { scheduledCount += 1; },
      });
      assert.equal(res.hybrid, false, `iter ${i}: must not run hybrid on cold cache under load`);
      assert.equal(res.degraded, true, `iter ${i}: must mark degraded:true`);
      assert.ok(res.total > 0, `iter ${i}: must preserve FTS hits (total > 0)`);
      assert.ok(res.queryMs < 500, `iter ${i}: expected queryMs < 500ms, got ${res.queryMs}`);
      await new Promise((r) => setTimeout(r, 50));
    }

    assert.equal(scheduledCount, 0, 'zero background query embeds may be scheduled during active load');
    assert.equal(bgStarted, 0, 'zero background query embeds may start during active load');
    assert.equal(getGlobalQueryEmbedState().inFlight, 0);
    assert.equal(getQueryVectorCacheStats(db).skipped, 20);
  } finally {
    clearQueryVectorCache(db);
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. default-off query embed returns pure FTS with disabled reason and schedules zero workers', async () => {
  const { dir, db } = makeTempDb('p1-vec-default-off-');
  const prevQueryEnv = process.env.P1_MEMORY_QUERY_EMBED;
  delete process.env.P1_MEMORY_QUERY_EMBED;
  try {
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    seedBenchCorpus(db);
    clearQueryVectorCache(db);
    const fakeEmbedder = makeSemanticFakeEmbedder(16, 'fake_semantic_v1');
    await runBackgroundVectorBatch(db, { batchSize: 16, maxBatches: 4, embedder: fakeEmbedder });

    assert.equal(isQueryEmbedEnabled(), false);
    assert.equal(isQueryEmbedEnabled(true), true);
    assert.equal(isQueryEmbedEnabled(false), false);

    let scheduledCount = 0;
    let syncEmbedCalls = 0;
    const pureFts = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯 约定重逢',
      viewer: 'self',
      limit: 10,
      disableVector: true,
    });
    const defaultRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯 约定重逢',
      viewer: 'self',
      limit: 10,
      queryEmbedder: () => {
        syncEmbedCalls += 1;
        return fakeEmbedder.encode('晨曦酒庄 月光银杯 约定重逢');
      },
      onQueryEmbedScheduled: () => { scheduledCount += 1; },
    });

    assert.equal(defaultRes.vectorStage, 'ready');
    assert.equal(defaultRes.hybrid, false);
    assert.equal(defaultRes.degraded, true);
    assert.equal(defaultRes.reason, QUERY_EMBED_DISABLED_REASON);
    assert.equal(defaultRes.total, pureFts.total);
    assert.deepEqual(
      defaultRes.items.map((e) => e.id),
      pureFts.items.map((e) => e.id),
    );
    assert.equal(defaultRes.routes.vector.hits, 0);
    assert.equal(syncEmbedCalls, 0);
    assert.equal(scheduledCount, 0);
    assert.equal(getGlobalQueryEmbedState().inFlight, 0);
    assert.equal(getQueryVectorCacheStats(db).scheduled, 0);

    // Env flag P1_MEMORY_QUERY_EMBED=1 opts back in without passing queryEmbedEnabled option.
    process.env.P1_MEMORY_QUERY_EMBED = '1';
    assert.equal(isQueryEmbedEnabled(), true);
    const envOptIn = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄 月光银杯 约定重逢',
      viewer: 'self',
      limit: 5,
      queryEmbedder: (q) => fakeEmbedder.encode(q),
      vectorSimilarity: 0.4,
    });
    assert.equal(envOptIn.hybrid, true);
    assert.equal(envOptIn.degraded, false);
  } finally {
    if (prevQueryEnv === undefined) delete process.env.P1_MEMORY_QUERY_EMBED;
    else process.env.P1_MEMORY_QUERY_EMBED = prevQueryEnv;
    clearQueryVectorCache(db);
    resetGlobalQueryEmbedState();
    resetRequestActivityAt(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11. daemon and scheduleMemoryBackfill are disabled by default and honor explicit enabled:true', async () => {
  const { dir, dbPath, db } = makeTempDb('p1-vec-daemon-off-');
  const prevDaemonEnv = process.env.P1_MEMORY_VECTOR_DAEMON;
  delete process.env.P1_MEMORY_VECTOR_DAEMON;
  try {
    resetRequestActivityAt(0);
    seedBenchCorpus(db);
    assert.equal(isVectorDaemonEnabled(), false);

    let tickCount = 0;
    const disabledDaemon = startBackgroundVectorDaemon(db, {
      intervalMs: 3000,
      runBatchFn: async () => {
        tickCount += 1;
        return { ok: true, written: 1, remaining: 0, model: 'fake_v1', degraded: false };
      },
    });
    const runOnceRes = await disabledDaemon.runOnce();
    assert.equal(runOnceRes.ok, false);
    assert.equal(runOnceRes.skipped, true);
    assert.equal(runOnceRes.reason, VECTOR_DAEMON_DISABLED_REASON);
    assert.equal(getBackgroundVectorDaemonStatus(db).status, 'disabled');
    assert.equal(tickCount, 0);

    // Default scheduleMemoryBackfill must NOT start vector daemon.
    const bfDefault = scheduleMemoryBackfill(db, {
      delayMs: 5,
      dbPath,
      vectorDaemonOpts: {
        intervalMs: 3000,
        runBatchFn: async () => {
          tickCount += 1;
          return { ok: true, written: 1, remaining: 0, model: 'fake_v1', degraded: false };
        },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    await bfDefault.wait();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(tickCount, 0, 'default scheduleMemoryBackfill must not start daemon');
    assert.equal(getBackgroundVectorDaemonStatus(db).status, 'disabled');
    bfDefault.cancel();

    // Explicit enabled:true starts daemon and executes ticks.
    let explicitTicks = 0;
    const enabledDaemon = startBackgroundVectorDaemon(db, {
      enabled: true,
      intervalMs: 3000,
      runBatchFn: async () => {
        explicitTicks += 1;
        return { ok: true, written: 2, remaining: 0, model: 'fake_v1', degraded: false };
      },
    });
    const enabledRes = await enabledDaemon.runOnce();
    assert.equal(enabledRes.ok, true);
    assert.equal(explicitTicks, 1);
    enabledDaemon.stop();
  } finally {
    if (prevDaemonEnv === undefined) delete process.env.P1_MEMORY_VECTOR_DAEMON;
    else process.env.P1_MEMORY_VECTOR_DAEMON = prevDaemonEnv;
    stopBackgroundVectorDaemon(db);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
