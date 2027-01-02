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
  MEMORY_ENTRIES_TABLE,
  MEMORY_VECTORS_TABLE,
  ensureMemoryStoreSchema,
  getBackgroundVectorDaemonStatus,
  queryMemoryStore,
  runBackgroundVectorBatch,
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

    // Hybrid RRF route
    const hybridRes = queryMemoryStore(db, {
      actorId: 'diluc',
      q: query,
      viewer: 'self',
      limit: 5,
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
    seedBenchCorpus(db);

    const daemon = startBackgroundVectorDaemon(db, {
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

    // Query side can reuse local_hash vectors without injecting any embedder and without blocking.
    const res = queryMemoryStore(db, {
      actorId: 'diluc',
      q: '晨曦酒庄',
      viewer: 'self',
      limit: 5,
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
