// R14 Phase 3 acceptance: real offline local embedding (bge-small-zh-v1.5 + ort-web wasm).
// Verifies: (1) offline inference & RRF recall, (2) hybrid > single-route on 50-entry benchmark,
// (3) load failure auto-fallback to local_hash with degraded=true (incl. route), (4) no weights in .p1pack.
// Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

import {
  resolveModelProviders,
  embedWithProvider,
  embedWithProviderAsync,
} from '../src/core/model_providers.mjs';
import {
  DEFAULT_MODEL_DIR,
  DEFAULT_VENDOR_DIR,
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  createLocalEmbedder,
  isLocalEmbedderAvailable,
  resolveLocalModelDir,
} from '../src/infrastructure/local_embedder_node.mjs';
import { createMemoryIndex, queryMemoryIndex } from '../src/core/memory_index.mjs';
import {
  PACK_KIND_PUBLIC_WORK,
  validatePackEntryPath,
  packToZip,
  unpackZip,
} from '../src/core/backup_pack.mjs';
import { handleMemoryRecall } from '../src/ui/routes/gallery_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MINISEARCH_PATH = join(ROOT, 'src/ui/static/vendor/minisearch/minisearch.min.js');
const FFLATE_PATH = join(ROOT, 'src/ui/static/vendor/fflate/fflate.min.js');

function loadMiniSearch() {
  const code = readFileSync(MINISEARCH_PATH, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'minisearch.min.js', timeout: 2000 });
  return typeof sandbox.module.exports === 'function' ? sandbox.module.exports : sandbox.MiniSearch;
}

function loadFflate() {
  const code = readFileSync(FFLATE_PATH, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'fflate.min.js', timeout: 2000 });
  const mod = sandbox.module.exports && Object.keys(sandbox.module.exports).length
    ? sandbox.module.exports
    : sandbox.fflate;
  assert.equal(typeof mod?.zipSync, 'function', 'vendored fflate should expose zipSync');
  return mod;
}

const CORPUS_50 = [
  {
    id: 'target_1',
    tick: 1,
    text: '晨曦酒庄葡萄园 晚风 琥珀色灯火 约定重逢',
    kind: 'life',
    sceneName: '晨曦酒庄',
    branch: 'windblume',
    witness: 'self',
    tags: ['winery'],
  },
  {
    id: 'target_2',
    tick: 2,
    text: '葡萄园晚风与琥珀灯火下重逢的誓言',
    kind: 'life',
    sceneName: '晨曦酒庄',
    branch: 'windblume',
    witness: 'self',
    tags: ['promise'],
  },
  ...Array.from({ length: 48 }, (_, i) => {
    const idx = i + 1;
    let text;
    if (idx <= 4) text = `巡逻记录 第${idx}班 月光 照亮城墙北侧石阶 无异常`;
    else if (idx <= 8) text = `仓库盘点 第${idx}号 木桶 运输记录 已经签字归档`;
    else if (idx <= 16) text = `炼金工坊 第${idx}次 调配耐热药剂 实验笔记 炉温稳定`;
    else if (idx <= 24) text = `骑士团训练场 第${idx}轮 剑术对练 护盾校准 与体能打卡`;
    else if (idx <= 32) text = `图书馆编目 第${idx}排 古籍除尘 索引卡片 羊皮卷修补`;
    else if (idx <= 40) text = `铁匠铺订单 第${idx}批 精铁箭簇 武器保养 淬火冷却`;
    else text = `菜园浇灌 第${idx}畦 钩钩果采摘 肥料记录 天气晴朗`;
    return {
      id: `filler_${idx}`,
      tick: 10 + idx,
      text,
      kind: 'life',
      sceneName: idx % 2 === 0 ? '蒙德城' : '西风骑士团',
      branch: 'windblume',
      witness: 'self',
      tags: ['routine', `group_${idx % 4}`],
    };
  }),
];

test('r14 p3: offline local embedder emits 512-dim vectors with zero fetch and recalls via RRF', async () => {
  const prevEnv = process.env.P1_LOCAL_MODEL_DIR;
  delete process.env.P1_LOCAL_MODEL_DIR;
  const legacyModelDir = join(DEFAULT_VENDOR_DIR, 'bge-small-zh-v1.5');
  assert.equal(existsSync(join(legacyModelDir, 'model_quantized.onnx')), false, 'weights must not reside in src/');
  assert.equal(resolveLocalModelDir(), DEFAULT_MODEL_DIR, 'default model dir must resolve to data/models/bge-small-zh-v1.5');

  const envModelDir = DEFAULT_MODEL_DIR;
  process.env.P1_LOCAL_MODEL_DIR = envModelDir;
  try {
    const avail = isLocalEmbedderAvailable();
    if (!avail.available) {
      // CI / fresh checkout without local weights: verify graceful degradation contract instead of failing.
      const fallbackRegistry = resolveModelProviders({}, { probeTransformers: () => avail });
      assert.equal(fallbackRegistry.providers.local_transformers.available, false);
      const fb = embedWithProvider(fallbackRegistry, '旧庄园黄昏之约');
      assert.equal(fb.providerId, 'local_hash');
      assert.equal(fb.degraded, true);
      assert.ok(typeof fb.reason === 'string' && fb.reason.length > 0);
      return;
    }
    assert.equal(avail.model, LOCAL_EMBED_MODEL);
    assert.equal(avail.dim, LOCAL_EMBED_DIM);

    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async (url) => {
      fetchCalls += 1;
      throw new Error(`offline: blocked fetch to ${url}`);
    };
    try {
      const embedder = await createLocalEmbedder({ modelDir: envModelDir });
      const registry = resolveModelProviders({}, {
        probeTransformers: () => isLocalEmbedderAvailable(DEFAULT_VENDOR_DIR, envModelDir),
      });
      assert.equal(registry.providers.local_transformers.available, true);
      assert.equal(registry.providers.local_transformers.dim, LOCAL_EMBED_DIM);

      const embRes = await embedWithProviderAsync(registry, '旧庄园黄昏之约', { localEmbedder: embedder });
      assert.equal(embRes.ok, true);
      assert.equal(embRes.providerId, 'local_transformers');
      assert.equal(embRes.degraded, false);
      assert.equal(embRes.vector.length, LOCAL_EMBED_DIM);
      const norm = Math.sqrt(embRes.vector.reduce((s, x) => s + x * x, 0));
      assert.ok(Math.abs(norm - 1) < 1e-4, `expected unit norm, got ${norm}`);

      const MiniSearch = loadMiniSearch();
      const vecMap = new Map();
      const q = '旧庄园黄昏之约';
      vecMap.set(q.toLowerCase(), embRes.vector);
      for (const e of CORPUS_50) {
        const hay = `${e.text} ${e.kind} ${e.sceneName} ${e.branch} ${e.witness} ${(e.tags || []).join(' ')}`.toLowerCase();
        vecMap.set(hay, await embedder.embed(hay));
      }

      const lexIdx = createMemoryIndex(CORPUS_50, { MiniSearch, disableVector: true });
      const hybIdx = createMemoryIndex(CORPUS_50, {
        MiniSearch,
        embed: (v) => vecMap.get(v) || [],
        embedDim: LOCAL_EMBED_DIM,
        vectorSimilarity: 0.35,
        embedProvider: { id: embRes.providerId, version: embRes.providerVersion, degraded: false },
      });

      const lexRes = queryMemoryIndex(lexIdx, { query: q, limit: 5 });
      const hybRes = queryMemoryIndex(hybIdx, { query: q, limit: 5, vectorSimilarity: 0.35 });
      assert.equal(lexRes.hybrid, false);
      assert.equal(hybRes.hybrid, true);
      assert.equal(hybRes.routes.vector.engine, 'orama');
      assert.ok(hybRes.routes.vector.hits > 0, 'vector route must produce hits');
      assert.ok(hybRes.total > 0, 'hybrid recall must return results');

      const targets = new Set(['target_1', 'target_2']);
      const lexHits = lexRes.items.filter((it) => targets.has(it.id)).length;
      const hybHits = hybRes.items.filter((it) => targets.has(it.id)).length;
      assert.ok(hybHits > lexHits, `expected hybrid hits (${hybHits}) > lexical hits (${lexHits})`);
      assert.ok(hybHits >= 2, `expected both semantic targets in top-5, got ${hybRes.items.map((x) => x.id).join(',')}`);
      assert.equal(fetchCalls, 0, 'offline inference must trigger zero network calls');
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    if (prevEnv === undefined) delete process.env.P1_LOCAL_MODEL_DIR;
    else process.env.P1_LOCAL_MODEL_DIR = prevEnv;
  }
});

test('r14 p3: load/inference failure auto-falls back to local_hash with degraded=true across provider and route', async () => {
  const missingDir = join(ROOT, 'data/models/does_not_exist');
  const missingStatus = isLocalEmbedderAvailable(DEFAULT_VENDOR_DIR, missingDir);
  assert.equal(missingStatus.available, false);
  assert.match(missingStatus.reason, /missing_local_embedder_files/);

  const registry = resolveModelProviders({}, {
    probeTransformers: () => ({ available: true, version: '1.0.0', dim: LOCAL_EMBED_DIM }),
  });

  const brokenSync = embedWithProvider(registry, '测试降级', {
    localEmbedder: { embed() { throw new Error('onnx_wasm_init_failed'); } },
  });
  assert.equal(brokenSync.ok, true);
  assert.equal(brokenSync.providerId, 'local_hash');
  assert.equal(brokenSync.degraded, true);
  assert.match(brokenSync.reason, /onnx_wasm_init_failed/);

  const brokenAsync = await embedWithProviderAsync(registry, '测试异步降级', {
    localEmbedder: { async embed() { throw new Error('model_load_corrupt'); } },
  });
  assert.equal(brokenAsync.ok, true);
  assert.equal(brokenAsync.providerId, 'local_hash');
  assert.equal(brokenAsync.degraded, true);
  assert.match(brokenAsync.reason, /model_load_corrupt/);

  let capturedStatus = 0;
  let capturedBody = null;
  const ctx = {
    localModelDir: missingDir,
    getKv(key) {
      if (key === 'rp_mainline_state') return { preset: 'windblume' };
      if (key === 'unified_studio_state') {
        return {
          actors: {
            a1: {
              id: 'a1',
              name: '测试角色',
              timeline: CORPUS_50.slice(0, 4),
            },
          },
        };
      }
      return null;
    },
    sendJson(_res, status, data) {
      capturedStatus = status;
      capturedBody = data;
    },
  };
  await handleMemoryRecall({
    method: 'GET',
    request: { url: '/api/oc/memory-recall?q=%E6%97%A7%E5%BA%84%E5%9B%AD' },
    response: {},
    ctx,
  });
  assert.equal(capturedStatus, 200);
  assert.equal(capturedBody.ok, true);
  assert.equal(capturedBody.embedProvider.id, 'local_hash');
  assert.equal(capturedBody.embedProvider.degraded, true);
  assert.equal(typeof capturedBody.embedProvider.reason, 'string');
  assert.ok(capturedBody.embedProvider.reason.length > 0);
});

test('r14 p3: model weights, tokenizer files, and wasm runtime are excluded from .p1pack exports', () => {
  const fflate = loadFflate();
  const badVendorPath = 'src/core/vendor/local_embedder/ort/ort-wasm-simd-threaded.wasm';
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, badVendorPath).ok, false);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, 'data/models/bge-small-zh-v1.5/model_quantized.onnx').ok, false);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, 'entries/local_embedder/model_quantized.onnx').ok, false);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, 'entries/local_embedder/tokenizer.json').ok, false);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, 'entries/local_embedder/ort-wasm-simd-threaded.wasm').ok, false);

  const built = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    sourceSchema: 'p1.public_share.v1',
    createdAt: '2026-01-01T00:00:00.000Z',
    title: 'Offline Pack Check',
  }, [
    { path: 'entries/work.json', data: JSON.stringify({ title: 'Offline Pack Check', scenes: [] }) },
  ]);
  assert.equal(built.ok, true, `packToZip failed: ${built.code || ''} ${built.error || ''}`);
  const unpacked = unpackZip(fflate, built.bytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(unpacked.ok, true, `unpackZip failed: ${unpacked.code || ''} ${unpacked.error || ''}`);
  const entries = unpacked.entries.map((e) => e.path);
  assert.ok(entries.includes('entries/work.json'));
  for (const name of entries) {
    assert.ok(!name.includes('local_embedder'), `pack must not include local_embedder: ${name}`);
    assert.ok(!name.includes('data/models'), `pack must not include data/models: ${name}`);
    assert.ok(!name.endsWith('.onnx'), `pack must not include onnx weights: ${name}`);
    assert.ok(!name.endsWith('tokenizer.json'), `pack must not include tokenizer.json: ${name}`);
    assert.ok(!name.endsWith('.wasm'), `pack must not include wasm runtime: ${name}`);
  }
});
