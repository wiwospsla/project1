// Non-blocking concurrency regression test for worker-offloaded memory recall.
// Verifies: (1) 6 concurrent /api/health calls stay 200 and < 500ms while /api/oc/memory-recall
// indexes & scores 4000 entries, (2) timeout terminates worker and returns fast degraded fallback
// with degraded:true and readable reason, (3) actor/content-hash LRU index cache skips rebuilds
// on repeated queries and evicts oldest beyond cap, (4) main-thread gallery_routes never builds
// MiniSearch/Orama indexes directly. Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { handleMemoryRecall } from '../src/ui/routes/gallery_routes.mjs';
import { createActorCard } from '../src/core/entity_cards.mjs';
import { shardValue } from '../src/core/kv_shard.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createMemoryIndex, queryMemoryIndex } from '../src/core/memory_index.mjs';
import {
  DEFAULT_MEMORY_RECALL_MAX_ENTRIES,
  DEFAULT_MEMORY_RECALL_TIMEOUT_MS,
  DEFAULT_REBUILD_BACKOFF_MS,
  createMemoryRecallWorker,
  resetMemoryRecallWorker,
} from '../src/infrastructure/memory_recall_node.mjs';
import { isLocalEmbedderAvailable } from '../src/infrastructure/local_embedder_node.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const ENTRY_COUNT = 6000;
const BIG_KV_PADDING_BYTES = 2 * 1024 * 1024;

function calcPercentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function makeTempDirs(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    configPath: join(dir, 'app_config.json'),
    dataPath: join(dir, 'user_data.json'),
    dbPath: join(dir, 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    noModelDir: join(dir, 'no_model'),
    cacheDir: join(dir, 'embed_cache'),
  };
}

function buildLargeTimeline(count, tag = 'bench') {
  return Array.from({ length: count }, (_, i) => ({
    id: `${tag}_e${i}`,
    tick: i,
    lifeTick: i,
    worldTick: i,
    text: `第${i}条记忆：风花节 晨曦酒庄 葡萄园 约定重逢 ${i % 7 === 0 ? '秘密信件' : '巡逻记录'}`,
    kind: i % 5 === 0 ? 'private_note' : 'life',
    branch: 'windblume',
    witness: 'self',
    visibility: i % 3 === 0 ? 'private' : 'public',
    private: i % 3 === 0,
    tags: [`tag${i % 10}`, tag],
  }));
}

function seedLargeMemoryDb(dbPath, actorId, timeline, { paddingBytes = BIG_KV_PADDING_BYTES } = {}) {
  const oc = {
    ...createActorCard({ id: actorId, name: '高负载记忆角色', archetype: '测试' }),
    independent: true,
    linkedOcId: null,
    life: { branch: 'windblume', scheduleTasks: [], timeline, log: [] },
  };
  const st = {
    ...createEmptyStudioState(),
    actors: { [actorId]: oc },
    __benchPadding: paddingBytes > 0 ? 'x'.repeat(paddingBytes) : '',
  };
  const rp = createRpWorldState();
  const db = new DatabaseSync(dbPath);
  try {
    const upsert = db.prepare(
      'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('rp_mainline_state', JSON.stringify(rp));
    const sharded = shardValue(JSON.stringify(st), { key: 'unified_studio_state' });
    for (const row of sharded.rows) {
      upsert.run(row.key, row.value);
    }
    return { sharded: sharded.sharded, shardCount: Math.max(0, sharded.rows.length - 1) };
  } finally {
    db.close();
  }
}

test('memory-recall nonblocking: gallery_routes uses SQLite FTS5 two-stage path without createMemoryIndex/queryMemoryIndex', () => {
  const gallerySrc = readFileSync(join(ROOT, 'src/ui/routes/gallery_routes.mjs'), 'utf8');
  assert.ok(!gallerySrc.includes('createMemoryIndex('), 'gallery_routes must not build indexes on main thread');
  assert.ok(!gallerySrc.includes('queryMemoryIndex('), 'gallery_routes must not score indexes on main thread');
  assert.ok(!gallerySrc.includes('createMemoryIndex'), 'gallery_routes must not import createMemoryIndex');
  assert.ok(!gallerySrc.includes('queryMemoryIndex'), 'gallery_routes must not import queryMemoryIndex');
  assert.ok(!gallerySrc.includes('minisearch.min.js'), 'gallery_routes must not load MiniSearch on main thread');
  assert.ok(gallerySrc.includes('queryMemoryStore('), 'gallery_routes must use SQLite FTS5 queryMemoryStore');

  const nodeSrc = readFileSync(join(ROOT, 'src/infrastructure/memory_recall_node.mjs'), 'utf8');
  assert.ok(nodeSrc.includes("from 'node:worker_threads'"), 'controller must use worker_threads');
  assert.equal(DEFAULT_MEMORY_RECALL_TIMEOUT_MS, 15000);
  assert.equal(DEFAULT_MEMORY_RECALL_MAX_ENTRIES, 6000);
  assert.ok(DEFAULT_REBUILD_BACKOFF_MS > 0, 'rebuild backoff must be positive');
});

test('memory-recall nonblocking: 6 concurrent /api/health stay 200 and < 500ms with 6000 entries & sharded 2MB KV', async () => {
  const dirs = makeTempDirs('p1-mem-nb-');
  const prevModel = process.env.P1_LOCAL_MODEL_DIR;
  const prevCache = process.env.P1_LOCAL_EMBED_CACHE_DIR;
  const prevTimeout = process.env.P1_MEMORY_RECALL_TIMEOUT_MS;
  process.env.P1_LOCAL_MODEL_DIR = dirs.noModelDir;
  process.env.P1_LOCAL_EMBED_CACHE_DIR = dirs.cacheDir;
  // 并发压测下避免 CPU 争抢误触发假降级；finally 中还原，不污染其它测试或超时降级断言。
  process.env.P1_MEMORY_RECALL_TIMEOUT_MS = '20000';
  resetMemoryRecallWorker();

  const server = createMondstadtRpgServer({
    configPath: dirs.configPath,
    dataPath: dirs.dataPath,
    dbPath: dirs.dbPath,
    assetsDir: dirs.assetsDir,
  });

  try {
    const { port } = await server.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const seeded = seedLargeMemoryDb(dirs.dbPath, 'oc_mem_bench', buildLargeTimeline(ENTRY_COUNT));
    assert.equal(seeded.sharded, true, 'unified_studio_state must be sharded in SQLite');
    assert.ok(seeded.shardCount >= 8, `expected multiple KV shards, got ${seeded.shardCount}`);

    // Seed before cold query; run explicit rebuildMemoryIndex to ensure all 6000 entries are in SQLite FTS5.
    const rebuildInfo = await server.rebuildMemoryIndex();
    assert.equal(rebuildInfo.ok, true, 'rebuildMemoryIndex must succeed');
    assert.equal(rebuildInfo.indexedTotal, ENTRY_COUNT, `indexedTotal must cover all ${ENTRY_COUNT} entries`);

    // Warm up one trivial health check so server socket/route initialization is complete.
    const warm = await fetch(`${base}/api/health`);
    assert.equal(warm.status, 200);

    const recallUrl = `${base}/api/oc/memory-recall?actorId=oc_mem_bench`
      + `&q=${encodeURIComponent('晨曦酒庄 约定重逢')}&viewer=self&limit=20&offset=0`;
    const recallStart = Date.now();
    const recallPromise = fetch(recallUrl).then(async (res) => ({
      status: res.status,
      ms: Date.now() - recallStart,
      body: await res.json(),
    }));

    const healthPromises = Array.from({ length: 6 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, i * 25));
      const t0 = Date.now();
      const res = await fetch(`${base}/api/health`);
      await res.json();
      return { status: res.status, ms: Date.now() - t0 };
    });

    const [recall, ...healths] = await Promise.all([recallPromise, ...healthPromises]);
    const healthTimes = healths.map((h) => h.ms);
    const maxHealthMs = Math.max(...healthTimes);
    const p95HealthMs = calcPercentile(healthTimes, 95);
    const slowHealths = healths.map((h, i) => ({ i, ms: h.ms })).filter((h) => h.ms >= 500);

    console.log(
      `[memory-recall-nb] entries=${ENTRY_COUNT} shards=${seeded.shardCount} samples=${healthTimes.length}`
      + ` healthMs=[${healthTimes.join(',')}] p95HealthMs=${p95HealthMs} maxHealthMs=${maxHealthMs}`
      + ` recallMs=${recall.ms} total=${recall.body?.total}`
      + ` items=${recall.body?.items?.length ?? 0} engine=${recall.body?.engine} stage=${recall.body?.stage}`
      + ` hybrid=${recall.body?.hybrid} indexedTotal=${recall.body?.indexedTotal}`
      + ` embedProvider=${recall.body?.embedProvider?.id} degraded=${recall.body?.degraded}`
      + ` reason=${recall.body?.reason}`,
    );
    if (slowHealths.length > 0) {
      console.log(
        `[memory-recall-nb] slow /api/health samples (>=500ms): ${slowHealths.map((h) => `#${h.i}=${h.ms}ms`).join(', ')}`,
      );
    }

    assert.equal(recall.status, 200);
    assert.equal(recall.body.ok, true);
    assert.equal(recall.body.engine, 'sqlite_fts5');
    assert.equal(recall.body.stage, 'fts');
    assert.equal(recall.body.indexedTotal, ENTRY_COUNT);
    assert.equal(recall.body.total, ENTRY_COUNT);
    assert.equal(recall.body.items.length, 20);
    assert.equal(recall.body.degraded, true);
    assert.ok(recall.body.reason && recall.body.reason.length > 0, 'reason must be non-empty when vector stage pending');
    assert.ok(recall.body.embedProvider && typeof recall.body.embedProvider.id === 'string', 'embedProvider must be present');
    assert.equal(recall.body.hasMore, true);
    assert.equal(recall.body.nextOffset, 20);
    assert.ok(recall.ms < 10000, `memory-recall took too long: ${recall.ms}ms`);

    for (let i = 0; i < healths.length; i += 1) {
      assert.equal(healths[i].status, 200, `/api/health[${i}] status must be 200`);
    }
    assert.ok(
      maxHealthMs < 500,
      `/api/health max blocked: ${maxHealthMs}ms >= 500ms (samples=${healthTimes.length}, p95=${p95HealthMs}ms)`,
    );
    assert.ok(
      p95HealthMs < 500,
      `/api/health p95 blocked: ${p95HealthMs}ms >= 500ms (samples=${healthTimes.length}, max=${maxHealthMs}ms)`,
    );

    // Liveness assertion: server must remain alive after concurrent pressure.
    const postHealth = await fetch(`${base}/api/health`);
    assert.equal(postHealth.status, 200, 'server must stay alive with 200 /api/health after concurrent recall');
  } finally {
    resetMemoryRecallWorker();
    await server.stop();
    if (prevModel === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevModel;
    if (prevCache === undefined) delete process.env.P1_LOCAL_EMBED_CACHE_DIR;
    else process.env.P1_LOCAL_EMBED_CACHE_DIR = prevCache;
    if (prevTimeout === undefined) delete process.env.P1_MEMORY_RECALL_TIMEOUT_MS;
    else process.env.P1_MEMORY_RECALL_TIMEOUT_MS = prevTimeout;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('memory-recall nonblocking: timeout terminates worker and returns degraded fallback', async () => {
  const prevTimeout = process.env.P1_MEMORY_RECALL_TIMEOUT_MS;
  process.env.P1_MEMORY_RECALL_TIMEOUT_MS = '60';
  let terminated = 0;
  let created = 0;
  const hangingFactory = () => {
    created += 1;
    const ee = new EventEmitter();
    ee.unref = () => {};
    ee.terminate = () => {
      terminated += 1;
      ee.emit('exit', 1);
      return Promise.resolve(1);
    };
    ee.postMessage = () => {
      // Intentionally never reply to simulate a stalled worker.
    };
    return ee;
  };
  const slowWorker = createMemoryRecallWorker({ workerFactory: hangingFactory });

  try {
    let status = 0;
    let body = null;
    const t0 = Date.now();
    await handleMemoryRecall({
      method: 'GET',
      request: { url: `/api/oc/memory-recall?actorId=a1&q=${encodeURIComponent('约定重逢')}&viewer=other` },
      response: {},
      ctx: {
        memoryRecallWorker: slowWorker,
        getKv(key) {
          if (key === 'rp_mainline_state') return { preset: 'windblume' };
          if (key === 'unified_studio_state') {
            return {
              actors: {
                a1: {
                  id: 'a1',
                  name: '超时角色',
                  life: {
                    branch: 'windblume',
                    scheduleTasks: [],
                    timeline: [
                      { id: 'pub_1', tick: 1, text: '公共记忆 约定重逢', kind: 'life', visibility: 'public' },
                      { id: 'priv_1', tick: 2, text: '私密记忆 约定重逢', kind: 'private_note', visibility: 'private', private: true },
                    ],
                    log: [],
                  },
                },
              },
            };
          }
          return null;
        },
        sendJson(_res, s, d) {
          status = s;
          body = d;
        },
      },
    });
    const elapsed = Date.now() - t0;
    console.log(
      `[memory-recall-timeout] elapsed=${elapsed}ms status=${status} degraded=${body?.degraded}`
      + ` reason=${body?.reason} engine=${body?.engine} total=${body?.total}`
      + ` created=${created} terminated=${terminated}`,
    );

    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.degraded, true);
    assert.equal(body.reason, 'memory_recall_timeout');
    assert.equal(body.hybrid, false);
    assert.equal(body.embedProvider.degraded, true);
    assert.equal(body.embedProvider.reason, 'memory_recall_timeout');
    assert.equal(body.items.some((e) => e.id === 'pub_1'), true);
    assert.equal(body.items.some((e) => e.id === 'priv_1'), false, 'degraded fallback must preserve visibility filter');
    assert.ok(terminated >= 1, 'timed-out worker must be terminated');
    assert.ok(elapsed < 1000, `timeout degraded path should return promptly, got ${elapsed}ms`);
  } finally {
    slowWorker.dispose();
    if (prevTimeout === undefined) delete process.env.P1_MEMORY_RECALL_TIMEOUT_MS;
    else process.env.P1_MEMORY_RECALL_TIMEOUT_MS = prevTimeout;
  }
});

test('memory-recall nonblocking: worker caches indexes across repeated queries and evicts LRU', async () => {
  const dirs = makeTempDirs('p1-mem-cache-');
  const prevModel = process.env.P1_LOCAL_MODEL_DIR;
  process.env.P1_LOCAL_MODEL_DIR = dirs.noModelDir;
  const worker = createMemoryRecallWorker({ cacheLimit: 2 });

  try {
    const timeline = buildLargeTimeline(600, 'c1');
    const common = {
      actorKey: 'actor_1',
      entries: timeline,
      preset: 'windblume',
      viewer: 'self',
      q: '晨曦酒庄 约定重逢',
      limit: 20,
      disableLocalEmbed: true,
    };

    const t1 = Date.now();
    const first = await worker.recall(common);
    const firstMs = Date.now() - t1;

    const t2 = Date.now();
    const second = await worker.recall(common);
    const secondMs = Date.now() - t2;

    console.log(
      `[memory-recall-cache] firstMs=${firstMs} secondMs=${secondMs}`
      + ` firstHit=${first.cache.cacheHit} secondHit=${second.cache.cacheHit}`
      + ` lexBuilds=${second.cache.lexicalBuilds} lexHits=${second.cache.lexicalHits}`
      + ` vecBuilds=${second.cache.vectorBuilds} vecHits=${second.cache.vectorHits}`,
    );

    assert.equal(first.cache.cacheHit, false);
    assert.equal(first.cache.lexicalBuilds, 1);
    assert.equal(first.cache.vectorBuilds, 1);

    assert.equal(second.cache.cacheHit, true);
    assert.equal(second.cache.lexicalBuilds, 1, 'repeated query must not rebuild lexical index');
    assert.equal(second.cache.vectorBuilds, 1, 'repeated query must not rebuild vector index');
    assert.equal(second.cache.lexicalHits, 1);
    assert.equal(second.cache.vectorHits, 1);
    assert.equal(second.total, first.total);

    // Fill cache beyond cacheLimit=2 to verify bounded LRU eviction.
    await worker.recall({ ...common, actorKey: 'actor_2', entries: buildLargeTimeline(40, 'c2') });
    const third = await worker.recall({ ...common, actorKey: 'actor_3', entries: buildLargeTimeline(40, 'c3') });
    assert.ok(third.cache.lexicalCacheSize <= 2, 'lexical cache size must respect cacheLimit');
    assert.ok(third.cache.vectorCacheSize <= 2, 'vector cache size must respect cacheLimit');
    assert.ok(third.cache.evictions >= 2, 'LRU cache must evict oldest entries beyond limit');
  } finally {
    worker.dispose();
    if (prevModel === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevModel;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('memory-recall crash counterexample: sync & async LOCAL_EMBED_TIMEOUT degrade to 200 with lexical hits', async () => {
  const dirs = makeTempDirs('p1-mem-crash-');
  const prevModel = process.env.P1_LOCAL_MODEL_DIR;
  process.env.P1_LOCAL_MODEL_DIR = dirs.noModelDir;
  resetMemoryRecallWorker();

  function makeTimeoutError(msg = 'local_embed_budget_exhausted') {
    const err = new Error(msg);
    err.code = 'LOCAL_EMBED_TIMEOUT';
    return err;
  }

  // (1) Core layer: sync throwing embedder inside createMemoryIndex/buildVectorIndex & queryMemoryIndex
  const sampleEntries = [
    { id: 'c_1', tick: 1, text: '晨曦酒庄 秘密信件 约定重逢', kind: 'life', visibility: 'public' },
    { id: 'c_2', tick: 2, text: '蒙德城门 巡逻记录', kind: 'life', visibility: 'public' },
  ];
  const coreIdx = createMemoryIndex(sampleEntries, {
    embed: () => { throw makeTimeoutError(); },
  });
  assert.equal(coreIdx.vectorIndex, null, 'buildVectorIndex must return null on embed throw');
  assert.ok(String(coreIdx.vectorError || '').includes('LOCAL_EMBED_TIMEOUT'), 'index must record vectorError');
  const coreRes = queryMemoryIndex(coreIdx, { query: '晨曦酒庄', viewer: 'self' });
  assert.equal(coreRes.degraded, true);
  assert.equal(coreRes.hybrid, false);
  assert.ok(coreRes.items.some((e) => e.id === 'c_1'), 'lexical route must still recall matching entry');

  // (1b) Core layer: queryMemoryIndex vector search throw must also degrade safely
  const searchThrowIdx = createMemoryIndex(sampleEntries, {
    embed: (val) => {
      if (val === '晨曦酒庄') throw makeTimeoutError('search_budget_exhausted');
      return new Array(coreIdx.docs.length ? 384 : 1).fill(0.1);
    },
  });
  const searchThrowRes = queryMemoryIndex(searchThrowIdx, { query: '晨曦酒庄', viewer: 'self' });
  assert.ok(searchThrowRes.items.some((e) => e.id === 'c_1'), 'lexical route must survive query vector throw');

  // (2) Route layer: sync & async LOCAL_EMBED_TIMEOUT injected into handleMemoryRecall
  const ctxBase = {
    forceLocalEmbedProbe: true,
    localModelDir: dirs.noModelDir,
    getKv(key) {
      if (key === 'rp_mainline_state') return { preset: 'windblume' };
      if (key === 'unified_studio_state') {
        return {
          actors: {
            oc_crash: {
              id: 'oc_crash',
              name: '崩溃反例角色',
              life: { branch: 'windblume', scheduleTasks: [], timeline: sampleEntries, log: [] },
            },
          },
        };
      }
      return null;
    },
  };

  try {
    for (const mode of ['sync', 'async']) {
      let status = 0;
      let body = null;
      const embedder = {
        embed() {
          if (mode === 'sync') throw makeTimeoutError('local_embed_budget_exhausted');
          return Promise.reject(makeTimeoutError('local_embed_budget_exhausted'));
        },
      };
      await handleMemoryRecall({
        method: 'GET',
        request: { url: `/api/oc/memory-recall?actorId=oc_crash&q=${encodeURIComponent('晨曦酒庄')}&viewer=self` },
        response: {},
        ctx: {
          ...ctxBase,
          localEmbedder: embedder,
          sendJson(_res, s, d) {
            status = s;
            body = d;
          },
        },
      });
      console.log(
        `[memory-recall-crash] mode=${mode} status=${status} degraded=${body?.degraded}`
        + ` reason=${body?.reason} items=${body?.items?.length ?? 0} total=${body?.total}`,
      );
      assert.equal(status, 200, `${mode} LOCAL_EMBED_TIMEOUT must return HTTP 200`);
      assert.equal(body?.ok, true);
      assert.equal(body?.degraded, true);
      assert.ok(body?.reason && body.reason.length > 0, `${mode} must return readable reason`);
      assert.equal(body?.hybrid, false);
      assert.ok((body?.items?.length ?? 0) >= 1, `${mode} must still return lexical matches`);
      assert.equal(body.items.some((e) => e.id === 'c_1'), true);
    }

    // (3) Route outer try/catch: unexpected worker.recall rejection must return HTTP 200 degraded fallback
    let status = 0;
    let body = null;
    await handleMemoryRecall({
      method: 'GET',
      request: { url: `/api/oc/memory-recall?actorId=oc_crash&q=${encodeURIComponent('晨曦酒庄')}&viewer=self` },
      response: {},
      ctx: {
        ...ctxBase,
        memoryRecallWorker: {
          recall: async () => { throw makeTimeoutError('worker_exploded_sk-test-secret-1234567890'); },
        },
        sendJson(_res, s, d) {
          status = s;
          body = d;
        },
      },
    });
    console.log(
      `[memory-recall-crash] mode=route_catch status=${status} degraded=${body?.degraded}`
      + ` reason=${body?.reason} items=${body?.items?.length ?? 0}`,
    );
    assert.equal(status, 200);
    assert.equal(body?.degraded, true);
    assert.ok(body?.reason && !body.reason.includes('sk-test-secret-1234567890'), 'secrets must be redacted');
    assert.ok((body?.items?.length ?? 0) >= 1, 'outer catch fallback must preserve lexical items');
  } finally {
    resetMemoryRecallWorker();
    if (prevModel === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevModel;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('memory-recall nonblocking: timeout enters rebuild backoff instead of immediate respawn', async () => {
  let created = 0;
  let terminated = 0;
  const hangingFactory = () => {
    created += 1;
    const ee = new EventEmitter();
    ee.unref = () => {};
    ee.terminate = () => {
      terminated += 1;
      ee.emit('exit', 1);
      return Promise.resolve(1);
    };
    ee.postMessage = () => {};
    return ee;
  };
  const worker = createMemoryRecallWorker({
    workerFactory: hangingFactory,
    timeoutMs: 50,
    rebuildBackoffMs: 250,
  });
  try {
    const entries = [
      { id: 'b_1', tick: 1, text: '晨曦酒庄 约定重逢', kind: 'life', visibility: 'public' },
    ];
    const r1 = await worker.recall({ actorKey: 'a1', entries, q: '晨曦酒庄', viewer: 'self' });
    assert.equal(r1.degraded, true);
    assert.equal(r1.reason, 'memory_recall_timeout');
    assert.equal(created, 1);
    assert.equal(terminated, 1);

    // Immediately subsequent recall must degrade fast via backoff without spawning a second worker.
    const t0 = Date.now();
    const r2 = await worker.recall({ actorKey: 'a1', entries, q: '晨曦酒庄', viewer: 'self' });
    const r2Ms = Date.now() - t0;
    assert.equal(r2.degraded, true);
    assert.equal(r2.reason, 'memory_recall_rebuild_backoff');
    assert.equal(created, 1, 'must not immediately respawn worker during backoff');
    assert.ok(r2.total >= 1, 'backoff degraded fallback must still return lexical substring hits');
    assert.ok(r2Ms < 100, `backoff fallback must be fast, got ${r2Ms}ms`);
    assert.equal(worker.getStats().backoffRejects, 1);

    // After backoff expires, next recall is allowed to spawn a new worker.
    await new Promise((r) => setTimeout(r, 270));
    const r3 = await worker.recall({ actorKey: 'a1', entries, q: '晨曦酒庄', viewer: 'self' });
    assert.equal(r3.degraded, true);
    assert.equal(created, 2, 'worker should recreate after backoff window expires');
  } finally {
    worker.dispose();
  }
});

test('memory-recall nonblocking: 9000+ entries indexed completely, 20 old samples hit, 6 health max < 500ms', async () => {
  const dirs = makeTempDirs('p1-mem-9k-');
  const prevCache = process.env.P1_LOCAL_EMBED_CACHE_DIR;
  const prevMax = process.env.P1_MEMORY_RECALL_MAX_ENTRIES;
  const prevPrewarm = process.env.P1_MEMORY_RECALL_PREWARM;
  process.env.P1_LOCAL_EMBED_CACHE_DIR = dirs.cacheDir;
  process.env.P1_MEMORY_RECALL_MAX_ENTRIES = '6000';
  process.env.P1_MEMORY_RECALL_PREWARM = '1';
  resetMemoryRecallWorker();

  const server = createMondstadtRpgServer({
    configPath: dirs.configPath,
    dataPath: dirs.dataPath,
    dbPath: dirs.dbPath,
    assetsDir: dirs.assetsDir,
  });

  try {
    const entryCount = 9200;
    const timeline = Array.from({ length: entryCount }, (_, i) => ({
      id: `k9_e${i}`,
      tick: i,
      lifeTick: i,
      worldTick: i,
      text: `第${i}条档案 独标${String(i).padStart(5, '0')}号 风花节 晨曦酒庄 葡萄园 约定重逢`,
      kind: i % 5 === 0 ? 'private_note' : 'life',
      branch: 'windblume',
      witness: 'self',
      visibility: i % 3 === 0 ? 'private' : 'public',
      private: i % 3 === 0,
      tags: [`tag${i % 10}`, 'k9'],
    }));
    const seeded = seedLargeMemoryDb(dirs.dbPath, 'oc_mem_9k', timeline);
    assert.equal(seeded.sharded, true, '9k state must be sharded in SQLite');

    const { port } = await server.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;

    // Wait for startup non-blocking chunked backfill (must cover ALL 9200 entries, never cap at 6000).
    await new Promise((r) => setTimeout(r, 60));
    const warmInfo = await server.waitForRecallWarmup();
    console.log(
      `[memory-recall-9k-warmup] warmInfo=${JSON.stringify({
        ok: warmInfo?.ok,
        indexedTotal: warmInfo?.indexedTotal,
        tokenizer: warmInfo?.tokenizer,
        elapsedMs: warmInfo?.elapsedMs,
      })}`,
    );
    assert.equal(warmInfo?.ok, true, 'startup backfill must succeed');
    assert.ok(
      (warmInfo?.indexedTotal ?? 0) >= 9000,
      `indexedTotal must be >= 9000 (no 6000 truncation), got ${warmInfo?.indexedTotal}`,
    );
    assert.equal(warmInfo?.indexedTotal, entryCount, `indexedTotal must equal all ${entryCount} entries`);

    const recallUrl = `${base}/api/oc/memory-recall?actorId=oc_mem_9k`
      + `&q=${encodeURIComponent('晨曦酒庄 约定重逢')}&viewer=self&limit=20&offset=0`;
    const t0 = Date.now();
    const recallPromise = fetch(recallUrl).then(async (res) => ({
      status: res.status,
      ms: Date.now() - t0,
      body: await res.json(),
    }));
    const healthPromises = Array.from({ length: 6 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, i * 25));
      const ht0 = Date.now();
      const res = await fetch(`${base}/api/health`);
      await res.json();
      return { status: res.status, ms: Date.now() - ht0 };
    });

    const [recall, ...healths] = await Promise.all([recallPromise, ...healthPromises]);
    const healthTimes = healths.map((h) => h.ms);
    const maxHealthMs = Math.max(...healthTimes);
    const p95HealthMs = calcPercentile(healthTimes, 95);
    const slowHealths = healths.map((h, i) => ({ i, ms: h.ms })).filter((h) => h.ms >= 500);

    console.log(
      `[memory-recall-9k] entries=${entryCount} samples=${healthTimes.length}`
      + ` healthMs=[${healthTimes.join(',')}] p95HealthMs=${p95HealthMs} maxHealthMs=${maxHealthMs}`
      + ` recallStatus=${recall.status} recallMs=${recall.ms} total=${recall.body?.total}`
      + ` indexedTotal=${recall.body?.indexedTotal} stage=${recall.body?.stage}`
      + ` vectorStage=${recall.body?.vectorStage} engine=${recall.body?.engine}`
      + ` hybrid=${recall.body?.hybrid} degraded=${recall.body?.degraded}`
      + ` reason=${recall.body?.reason}`,
    );
    if (slowHealths.length > 0) {
      console.log(
        `[memory-recall-9k] slow /api/health samples (>=500ms): ${slowHealths.map((h) => `#${h.i}=${h.ms}ms`).join(', ')}`,
      );
    }

    assert.equal(recall.status, 200);
    assert.equal(recall.body.ok, true);
    assert.ok(recall.body.total > 0, `recall must return total > 0, got ${recall.body.total}`);
    assert.ok(recall.body.items.length > 0, 'recall must return non-empty items');
    assert.equal(recall.body.indexedTotal, entryCount, 'indexedTotal must cover all 9200 entries');
    assert.equal(recall.body.degraded, true, 'degraded must be true when vector stage is pending');
    assert.ok(recall.body.reason && recall.body.reason.length > 0, 'reason must be non-empty when degraded');
    assert.equal(recall.body.hybrid, false, 'request path must not run sync ONNX');

    // Deterministic 20 old-entry sample check (all from oldest 0..2999 range, strictly < 6000 cap).
    const sampleIndices = Array.from({ length: 20 }, (_, k) => k * 147 + 13);
    let sampleHits = 0;
    for (const idx of sampleIndices) {
      const marker = `独标${String(idx).padStart(5, '0')}号`;
      const sr = await fetch(
        `${base}/api/oc/memory-recall?actorId=oc_mem_9k&q=${encodeURIComponent(marker)}&viewer=self&limit=5`,
      );
      assert.equal(sr.status, 200);
      const sb = await sr.json();
      assert.ok(sb.total > 0 && sb.items.some((e) => e.id === `k9_e${idx}`), `old entry ${marker} must be recalled`);
      sampleHits += 1;
    }
    console.log(`[memory-recall-9k-samples] hit=${sampleHits}/${sampleIndices.length}`);
    assert.equal(sampleHits, 20, 'all 20 old-entry samples must hit');

    for (let i = 0; i < healths.length; i += 1) {
      assert.equal(healths[i].status, 200, `/api/health[${i}] status must be 200`);
    }
    assert.ok(
      maxHealthMs < 500,
      `/api/health max blocked: ${maxHealthMs}ms >= 500ms (samples=${healthTimes.length}, p95=${p95HealthMs}ms)`,
    );
    assert.ok(
      p95HealthMs < 500,
      `/api/health p95 blocked: ${p95HealthMs}ms >= 500ms (samples=${healthTimes.length}, max=${maxHealthMs}ms)`,
    );

    const postHealth = await fetch(`${base}/api/health`);
    assert.equal(postHealth.status, 200, 'server must remain alive after 9k recall');
  } finally {
    resetMemoryRecallWorker();
    await server.stop();
    if (prevCache === undefined) delete process.env.P1_LOCAL_EMBED_CACHE_DIR;
    else process.env.P1_LOCAL_EMBED_CACHE_DIR = prevCache;
    if (prevMax === undefined) delete process.env.P1_MEMORY_RECALL_MAX_ENTRIES;
    else process.env.P1_MEMORY_RECALL_MAX_ENTRIES = prevMax;
    if (prevPrewarm === undefined) delete process.env.P1_MEMORY_RECALL_PREWARM;
    else process.env.P1_MEMORY_RECALL_PREWARM = prevPrewarm;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('memory-recall cold-start stress: immediate recall + 8 health checks during 9200-row backfill', async () => {
  const dirs = makeTempDirs('p1-mem-cold-');
  const prevModel = process.env.P1_LOCAL_MODEL_DIR;
  const prevCache = process.env.P1_LOCAL_EMBED_CACHE_DIR;
  process.env.P1_LOCAL_MODEL_DIR = dirs.noModelDir;
  process.env.P1_LOCAL_EMBED_CACHE_DIR = dirs.cacheDir;
  resetMemoryRecallWorker();

  const entryCount = 9200;
  const timeline = Array.from({ length: entryCount }, (_, i) => ({
    id: `cs_e${i}`,
    tick: i,
    lifeTick: i,
    worldTick: i,
    text: `第${i}条冷启记忆 独标${String(i).padStart(5, '0')}号 风花节 晨曦酒庄 葡萄园 约定重逢`,
    kind: i % 5 === 0 ? 'private_note' : 'life',
    branch: 'windblume',
    witness: 'self',
    visibility: i % 3 === 0 ? 'private' : 'public',
    private: i % 3 === 0,
    tags: [`tag${i % 10}`, 'cold'],
  }));

  // First create schema via server init, stop it, then populate 9200 rows into rp_kv
  // while leaving memory_entries_v1 empty so startup triggers a real full cold backfill.
  const initServer = createMondstadtRpgServer({
    configPath: dirs.configPath,
    dataPath: dirs.dataPath,
    dbPath: dirs.dbPath,
    assetsDir: dirs.assetsDir,
  });
  await initServer.stop();

  const seeded = seedLargeMemoryDb(dirs.dbPath, 'oc_mem_cold', timeline);
  assert.equal(seeded.sharded, true, '9.2k cold-start state must be sharded in SQLite');

  const server = createMondstadtRpgServer({
    configPath: dirs.configPath,
    dataPath: dirs.dataPath,
    dbPath: dirs.dbPath,
    assetsDir: dirs.assetsDir,
  });

  try {
    const { port } = await server.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const recallUrl = `${base}/api/oc/memory-recall?actorId=oc_mem_cold`
      + `&q=${encodeURIComponent('晨曦酒庄 约定重逢')}&viewer=self&limit=20&offset=0`;

    // Immediately fire 1 recall + 8 consecutive /api/health calls without waiting for backfill.
    const r1Start = Date.now();
    const firstRecallPromise = fetch(recallUrl).then(async (res) => ({
      status: res.status,
      ms: Date.now() - r1Start,
      body: await res.json(),
    }));

    const healthPromise = (async () => {
      const results = [];
      for (let i = 0; i < 8; i += 1) {
        const ht0 = Date.now();
        const res = await fetch(`${base}/api/health`);
        await res.json();
        results.push({ status: res.status, ms: Date.now() - ht0 });
      }
      return results;
    })();

    const [firstRecall, healths] = await Promise.all([firstRecallPromise, healthPromise]);
    const healthTimes = healths.map((h) => h.ms);
    const maxHealthMs = Math.max(...healthTimes);

    console.log(
      `[memory-recall-cold-start] entries=${entryCount} shards=${seeded.shardCount}`
      + ` healthMs=[${healthTimes.join(',')}] maxHealthMs=${maxHealthMs}`
      + ` firstRecallStatus=${firstRecall.status} firstRecallMs=${firstRecall.ms}`
      + ` total=${firstRecall.body?.total} indexedTotal=${firstRecall.body?.indexedTotal}`
      + ` stage=${firstRecall.body?.stage} degraded=${firstRecall.body?.degraded}`
      + ` reason=${firstRecall.body?.reason}`,
    );

    for (let i = 0; i < healths.length; i += 1) {
      assert.equal(healths[i].status, 200, `/api/health[${i}] status must be 200`);
      assert.ok(healths[i].ms < 500, `/api/health[${i}] took ${healths[i].ms}ms >= 500ms`);
    }

    assert.equal(firstRecall.status, 200);
    assert.equal(firstRecall.body.ok, true);
    assert.ok(firstRecall.ms < 3000, `cold-start recall must be < 3000ms, got ${firstRecall.ms}ms`);
    assert.ok((firstRecall.body?.total ?? -1) >= 0, 'total must be >= 0');
    if (firstRecall.body.total === 0) {
      assert.equal(firstRecall.body.degraded, true, 'total=0 during backfill must set degraded:true');
      assert.ok(firstRecall.body.reason && firstRecall.body.reason.length > 0, 'reason must be readable');
    }

    // Wait for background backfill to finish, then verify full index & recall hits.
    const warmInfo = await server.waitForRecallWarmup();
    const r2Start = Date.now();
    const secondRes = await fetch(recallUrl);
    const secondRecall = {
      status: secondRes.status,
      ms: Date.now() - r2Start,
      body: await secondRes.json(),
    };
    console.log(
      `[memory-recall-cold-post] warmOk=${warmInfo?.ok} warmMode=${warmInfo?.mode}`
      + ` warmIndexed=${warmInfo?.indexedTotal} warmElapsedMs=${warmInfo?.elapsedMs}`
      + ` secondRecallStatus=${secondRecall.status} secondRecallMs=${secondRecall.ms}`
      + ` total=${secondRecall.body?.total} indexedTotal=${secondRecall.body?.indexedTotal}`
      + ` stage=${secondRecall.body?.stage} degraded=${secondRecall.body?.degraded}`
      + ` reason=${secondRecall.body?.reason}`,
    );

    assert.equal(secondRecall.status, 200);
    assert.equal(secondRecall.body.ok, true);
    assert.ok(secondRecall.body.total > 0, `post-backfill recall must return total > 0, got ${secondRecall.body.total}`);
    assert.ok(
      (secondRecall.body.indexedTotal ?? 0) >= entryCount,
      `indexedTotal must be >= ${entryCount}, got ${secondRecall.body.indexedTotal}`,
    );
    assert.ok(secondRecall.ms < 3000, `post-backfill recall must be < 3000ms, got ${secondRecall.ms}ms`);
  } finally {
    resetMemoryRecallWorker();
    await server.stop();
    if (prevModel === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevModel;
    if (prevCache === undefined) delete process.env.P1_LOCAL_EMBED_CACHE_DIR;
    else process.env.P1_LOCAL_EMBED_CACHE_DIR = prevCache;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});
