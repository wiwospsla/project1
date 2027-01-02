// Non-blocking regression test for R14 Phase 3 worker-offloaded local ONNX embedder.
// Verifies: (1) /api/health stays fast (<500ms) while /api/oc/memory-recall runs concurrently,
// (2) timeout fallback degrades to local_hash with readable reason without hanging,
// (3) disk/memory content-hash cache avoids re-invoking the Worker on repeated queries,
// (4) main-thread embedder module does not load onnxruntime-web directly.
// Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { handleMemoryRecall } from '../src/ui/routes/gallery_routes.mjs';
import {
  DEFAULT_MODEL_DIR,
  DEFAULT_VENDOR_DIR,
  LOCAL_EMBED_DIM,
  createLocalEmbedder,
  isLocalEmbedderAvailable,
  resetLocalEmbedderCache,
} from '../src/infrastructure/local_embedder_node.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function calcPercentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function makeTempServerDirs(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    configPath: join(dir, 'app_config.json'),
    dataPath: join(dir, 'user_data.json'),
    dbPath: join(dir, 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    cacheDir: join(dir, 'embed_cache'),
  };
}

function makeFakeWorkerFactory({ delayMs = 0, fail = false } = {}) {
  const stats = { created: 0, messages: 0, terminated: 0 };
  const workerFactory = () => {
    stats.created += 1;
    const ee = new EventEmitter();
    ee.unref = () => {};
    ee.terminate = () => {
      stats.terminated += 1;
      ee.emit('exit', 1);
      return Promise.resolve(1);
    };
    ee.postMessage = (msg) => {
      stats.messages += 1;
      const timer = setTimeout(() => {
        if (fail) {
          ee.emit('message', { id: msg.id, error: { code: 'FAKE_ERR', message: 'boom' } });
          return;
        }
        const vectors = (msg.texts || []).map((_, idx) => {
          const vec = new Array(LOCAL_EMBED_DIM).fill(0);
          vec[idx % LOCAL_EMBED_DIM] = 1;
          return vec;
        });
        ee.emit('message', { id: msg.id, vectors, dim: LOCAL_EMBED_DIM });
      }, delayMs);
      timer.unref?.();
    };
    return ee;
  };
  return { workerFactory, stats };
}

test('nonblocking: local_embedder_node never imports onnxruntime on main thread', () => {
  const src = readFileSync(join(ROOT, 'src/infrastructure/local_embedder_node.mjs'), 'utf8');
  assert.ok(!src.includes('InferenceSession'), 'main-thread module must not call InferenceSession');
  assert.ok(!src.includes('ort.wasm.bundle'), 'main-thread module must not import ort wasm bundle');
  assert.ok(src.includes("from 'node:worker_threads'"), 'main-thread module must use worker_threads');
});

test('nonblocking: concurrent /api/health stays < 500ms during /api/oc/memory-recall', async () => {
  const dirs = makeTempServerDirs('p1-embed-nb-');
  const prevModel = process.env.P1_LOCAL_MODEL_DIR;
  const prevCache = process.env.P1_LOCAL_EMBED_CACHE_DIR;
  const prevBudget = process.env.P1_MEMORY_EMBED_BUDGET_MS;
  const prevTimeout = process.env.P1_LOCAL_EMBED_TIMEOUT_MS;
  process.env.P1_LOCAL_MODEL_DIR = DEFAULT_MODEL_DIR;
  process.env.P1_LOCAL_EMBED_CACHE_DIR = dirs.cacheDir;
  process.env.P1_MEMORY_EMBED_BUDGET_MS = '3000';
  process.env.P1_LOCAL_EMBED_TIMEOUT_MS = '8000';
  resetLocalEmbedderCache();

  const server = createMondstadtRpgServer({
    configPath: dirs.configPath,
    dataPath: dirs.dataPath,
    dbPath: dirs.dbPath,
    assetsDir: dirs.assetsDir,
  });
  try {
    const { port } = await server.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    const hasModel = existsSync(join(DEFAULT_MODEL_DIR, 'model_quantized.onnx'))
      && isLocalEmbedderAvailable(DEFAULT_VENDOR_DIR, DEFAULT_MODEL_DIR).available;

    const healthLatencies = [];
    const recallUrl = `${base}/api/oc/memory-recall?q=${encodeURIComponent('晨曦酒庄 葡萄园 约定重逢')}`;
    const recallStart = Date.now();
    const recallPromise = fetch(recallUrl).then(async (res) => ({
      status: res.status,
      ms: Date.now() - recallStart,
      body: await res.json(),
    }));

    const healthPromises = Array.from({ length: 5 }, async (_, i) => {
      await new Promise((r) => setTimeout(r, i * 25));
      const t0 = Date.now();
      const res = await fetch(`${base}/api/health`);
      const ms = Date.now() - t0;
      healthLatencies.push(ms);
      return { status: res.status, ms };
    });

    const [recall, ...healths] = await Promise.all([recallPromise, ...healthPromises]);
    const healthTimes = healths.map((h) => h.ms);
    const maxHealthMs = Math.max(...healthTimes);
    const p95HealthMs = calcPercentile(healthTimes, 95);
    const slowHealths = healths.map((h, i) => ({ i, ms: h.ms })).filter((h) => h.ms >= 500);
    console.log(
      `[nonblocking] hasModel=${hasModel} samples=${healthTimes.length} healthMs=[${healthTimes.join(',')}]`
      + ` p95HealthMs=${p95HealthMs} maxHealthMs=${maxHealthMs} recallMs=${recall.ms}`
      + ` provider=${recall.body?.embedProvider?.id}`
      + ` degraded=${recall.body?.embedProvider?.degraded} reason=${recall.body?.embedProvider?.reason || ''}`
    );
    if (slowHealths.length > 0) {
      console.log(
        `[nonblocking] slow /api/health samples (>=500ms): ${slowHealths.map((h) => `#${h.i}=${h.ms}ms`).join(', ')}`
      );
    }

    assert.equal(recall.status, 200);
    assert.equal(recall.body.ok, true);
    assert.ok(recall.ms < 20000, `memory-recall took too long: ${recall.ms}ms`);
    for (let i = 0; i < healths.length; i += 1) {
      assert.equal(healths[i].status, 200, `/api/health[${i}] status must be 200`);
    }
    assert.ok(
      p95HealthMs < 500,
      `/api/health p95 blocked: ${p95HealthMs}ms >= 500ms (samples=${healthTimes.length}, max=${maxHealthMs}ms)`,
    );
    if (!hasModel) {
      assert.equal(recall.body.embedProvider.id, 'local_hash');
      assert.equal(recall.body.embedProvider.degraded, true);
    }
  } finally {
    resetLocalEmbedderCache();
    await server.stop();
    if (prevModel === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevModel;
    if (prevCache === undefined) delete process.env.P1_LOCAL_EMBED_CACHE_DIR;
    else process.env.P1_LOCAL_EMBED_CACHE_DIR = prevCache;
    if (prevBudget === undefined) delete process.env.P1_MEMORY_EMBED_BUDGET_MS;
    else process.env.P1_MEMORY_EMBED_BUDGET_MS = prevBudget;
    if (prevTimeout === undefined) delete process.env.P1_LOCAL_EMBED_TIMEOUT_MS;
    else process.env.P1_LOCAL_EMBED_TIMEOUT_MS = prevTimeout;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('nonblocking: timeout triggers worker terminate and degrades to local_hash with reason', async () => {
  const avail = isLocalEmbedderAvailable(DEFAULT_VENDOR_DIR, DEFAULT_MODEL_DIR);
  if (!avail.available) return;
  const dirs = makeTempServerDirs('p1-embed-to-');
  const prevTimeout = process.env.P1_LOCAL_EMBED_TIMEOUT_MS;
  process.env.P1_LOCAL_EMBED_TIMEOUT_MS = '1';
  const fake = makeFakeWorkerFactory({ delayMs: 250 });
  const slowEmbedder = await createLocalEmbedder({
    vendorDir: DEFAULT_VENDOR_DIR,
    modelDir: DEFAULT_MODEL_DIR,
    cacheDir: dirs.cacheDir,
    workerFactory: fake.workerFactory,
    timeoutMs: 1,
  });

  try {
    let status = 0;
    let body = null;
    const t0 = Date.now();
    await handleMemoryRecall({
      method: 'GET',
      request: { url: '/api/oc/memory-recall?q=%E8%B6%85%E6%97%B6%E5%9B%9E%E9%80%80%E6%B5%8B%E8%AF%95' },
      response: {},
      ctx: {
        localEmbedderDir: DEFAULT_VENDOR_DIR,
        localModelDir: DEFAULT_MODEL_DIR,
        localEmbedCacheDir: dirs.cacheDir,
        localEmbedder: slowEmbedder,
        memoryEmbedBudgetMs: 50,
        getKv(key) {
          if (key === 'rp_mainline_state') return { preset: 'windblume' };
          if (key === 'unified_studio_state') {
            return {
              actors: {
                a1: {
                  id: 'a1',
                  name: '测试角色',
                  timeline: [{ id: 'e1', tick: 1, text: '超时回退测试 晨曦酒庄', kind: 'life', witness: 'self' }],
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
      `[timeout] elapsed=${elapsed}ms status=${status} provider=${body?.embedProvider?.id}`
      + ` degraded=${body?.embedProvider?.degraded} reason=${body?.embedProvider?.reason}`
      + ` terminated=${fake.stats.terminated}`
    );
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.ok(elapsed < 20000, `timeout recall hung: ${elapsed}ms`);
    assert.equal(body.embedProvider.id, 'local_hash');
    assert.equal(body.embedProvider.degraded, true);
    assert.ok(body.embedProvider.reason && body.embedProvider.reason.length > 0);
    assert.ok(fake.stats.terminated >= 1, 'timed-out worker must be terminated');
  } finally {
    slowEmbedder.dispose();
    if (prevTimeout === undefined) delete process.env.P1_LOCAL_EMBED_TIMEOUT_MS;
    else process.env.P1_LOCAL_EMBED_TIMEOUT_MS = prevTimeout;
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});

test('nonblocking: content-hash cache skips Worker on repeated queries and batches respect maxBatch', async () => {
  const avail = isLocalEmbedderAvailable(DEFAULT_VENDOR_DIR, DEFAULT_MODEL_DIR);
  if (!avail.available) return;
  const dirs = makeTempServerDirs('p1-embed-cache-');
  const fake = makeFakeWorkerFactory({ delayMs: 5 });
  let workerCallEvents = 0;
  const embedder = await createLocalEmbedder({
    vendorDir: DEFAULT_VENDOR_DIR,
    modelDir: DEFAULT_MODEL_DIR,
    cacheDir: dirs.cacheDir,
    workerFactory: fake.workerFactory,
    maxBatch: 2,
    timeoutMs: 2000,
    onWorkerCall: () => {
      workerCallEvents += 1;
    },
  });

  try {
    const texts = ['蒙德城晨曦酒庄', '葡萄园晚风轻拂', '骑士团巡逻记录', '铁匠铺淬火冷却', '炼金工坊实验笔记'];
    const first = await embedder.embedMany(texts);
    assert.equal(first.length, 5);
    assert.equal(workerCallEvents, 3, '5 items with maxBatch=2 must split into 3 worker batches');
    const callsAfterFirst = embedder.getStats().workerCalls;

    const second = await embedder.embedMany(texts);
    assert.deepEqual(second, first);
    assert.equal(embedder.getStats().workerCalls, callsAfterFirst, 'memory cache hit must not call worker');

    // Fresh embedder sharing only the disk cache must also avoid invoking the worker.
    const fake2 = makeFakeWorkerFactory({ delayMs: 5 });
    const embedder2 = await createLocalEmbedder({
      vendorDir: DEFAULT_VENDOR_DIR,
      modelDir: DEFAULT_MODEL_DIR,
      cacheDir: dirs.cacheDir,
      workerFactory: fake2.workerFactory,
      maxBatch: 2,
      timeoutMs: 2000,
    });
    try {
      const third = await embedder2.embedMany(texts);
      assert.deepEqual(third, first);
      assert.equal(embedder2.getStats().workerCalls, 0, 'disk cache hit must not call worker');
      assert.equal(fake2.stats.messages, 0);
      console.log(`[cache] batches=${workerCallEvents} memHits=${embedder.getStats().cacheHits}`
        + ` diskHits=${embedder2.getStats().cacheHits} diskWorkerCalls=${embedder2.getStats().workerCalls}`);
    } finally {
      embedder2.dispose();
    }
  } finally {
    embedder.dispose();
    rmSync(dirs.dir, { recursive: true, force: true });
  }
});
