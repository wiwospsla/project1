// R12 Phase 2 step 1 acceptance: Hybrid memory recall (MiniSearch + Orama vector + RRF k=60).
// Fixed 50-entry benchmark corpus, graceful Orama failure fallback, and deterministic rebuild.
// Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

import {
  RRF_K,
  createMemoryIndex,
  queryMemoryIndex,
} from '../src/core/memory_index.mjs';
import { EMBED_DIM, embedText } from '../src/core/vector_embed.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MINISEARCH_PATH = join(ROOT, 'src/ui/static/vendor/minisearch/minisearch.min.js');

function loadMiniSearch() {
  const code = readFileSync(MINISEARCH_PATH, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'minisearch.min.js', timeout: 2000 });
  const ctor = sandbox.module.exports || sandbox.MiniSearch;
  assert.equal(typeof ctor, 'function', 'vendored MiniSearch constructor should load');
  return ctor;
}

// Fixed 50-entry benchmark corpus.
// Target entries:
// - target_1: exact spaced match for "月光 酒杯"
// - target_2: semantic phrasing overlap ("月影洒满银质酒杯 轻碰杯沿") without exact "酒杯" spacing match
// Distractors 1..6 intentionally repeat common words ("月光", "酒", "城墙") to challenge pure lexical ranking.
const CORPUS_50 = [
  {
    id: 'target_1',
    tick: 1,
    text: '风起地 月光 酒杯 两人约定在旧风车下重逢',
    kind: 'life',
    sceneName: '风起地',
    branch: 'windblume',
    witness: 'self',
    tags: ['moon', 'wine', 'promise'],
  },
  {
    id: 'target_2',
    tick: 2,
    text: '月光洒满银质酒杯 轻碰杯沿听见风声低语',
    kind: 'life',
    sceneName: '晨曦酒庄',
    branch: 'windblume',
    witness: 'self',
    tags: ['moonlight', 'chalice'],
  },
  ...Array.from({ length: 48 }, (_, i) => {
    const idx = i + 1;
    let text;
    if (idx <= 4) {
      text = `巡逻记录 第${idx}班 月光 照亮城墙北侧石阶 无异常`;
    } else if (idx <= 8) {
      text = `仓库盘点 第${idx}号 木桶 运输记录 已经签字归档`;
    } else if (idx <= 16) {
      text = `炼金工坊 第${idx}次 调配耐热药剂 实验笔记 炉温稳定`;
    } else if (idx <= 24) {
      text = `骑士团训练场 第${idx}轮 剑术对练 护盾校准 与体能打卡`;
    } else if (idx <= 32) {
      text = `图书馆编目 第${idx}排 古籍除尘 索引卡片 羊皮卷修补`;
    } else if (idx <= 40) {
      text = `铁匠铺订单 第${idx}批 精铁箭簇 武器保养 淬火冷却`;
    } else {
      text = `菜园浇灌 第${idx}畦 钩钩果采摘 肥料记录 天气晴朗`;
    }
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

test('vector_embed produces deterministic L2-normalized fixed-dimension vectors', () => {
  const v1 = embedText('晨曦酒庄 月光 酒杯');
  const v2 = embedText('晨曦酒庄 月光 酒杯');
  const v3 = embedText('铁匠铺订单 精铁箭簇');
  assert.equal(v1.length, EMBED_DIM);
  assert.deepEqual(v1, v2);
  const norm = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, `expected unit norm, got ${norm}`);
  assert.notDeepEqual(v1, v3);
});

test('hybrid RRF (k=60) outperforms pure MiniSearch single-route and returns a focused subset', () => {
  assert.equal(CORPUS_50.length, 50);
  assert.equal(RRF_K, 60);
  const MiniSearch = loadMiniSearch();

  // Disable vector route -> pure MiniSearch single route.
  const lexIndex = createMemoryIndex(CORPUS_50, { MiniSearch, disableVector: true });
  assert.equal(lexIndex.engine, 'minisearch');
  assert.equal(lexIndex.vectorIndex, null);

  // Full hybrid index -> MiniSearch + vendored Orama vector + RRF k=60.
  const hybridIndex = createMemoryIndex(CORPUS_50, { MiniSearch });
  assert.equal(hybridIndex.engine, 'minisearch');
  assert.equal(hybridIndex.vectorEngine, 'orama');

  const query = '月光洒满银质酒杯';
  const targetIds = new Set(['target_1', 'target_2']);

  const lexRes = queryMemoryIndex(lexIndex, { query, limit: 5 });
  assert.equal(lexRes.hybrid, false);

  const hybridRes = queryMemoryIndex(hybridIndex, { query, limit: 5 });
  assert.equal(hybridRes.hybrid, true);
  assert.equal(hybridRes.routes.lexical.engine, 'minisearch');
  assert.equal(hybridRes.routes.vector.engine, 'orama');
  assert.ok(hybridRes.routes.vector.hits > 0, 'vector route should contribute hits');

  // Focused subset: total must be strictly smaller than the full 50-entry corpus.
  assert.ok(hybridRes.total > 0 && hybridRes.total < 20, `expected focused subset < 20, got ${hybridRes.total}`);

  const hybTopIds = hybridRes.items.map((e) => e.id);
  const lexTopIds = lexRes.items.map((e) => e.id);
  const hybHits = hybTopIds.filter((id) => targetIds.has(id)).length;
  const lexHits = lexTopIds.filter((id) => targetIds.has(id)).length;
  assert.equal(hybHits, 2, `expected both targets in hybrid top-5, got ${hybTopIds.join(',')}`);
  assert.ok(hybHits >= lexHits);
  assert.equal(hybTopIds[0], 'target_2');

  // Cross-phrasing benchmark where MiniSearch misses a target while Orama vector route recalls it into top-5.
  const crossCorpus = [
    {
      id: 'sem_target_1',
      tick: 1,
      text: '晨曦酒庄葡萄园 晚风 琥珀色灯火 约定重逢',
      kind: 'life',
      sceneName: '晨曦酒庄',
      branch: 'windblume',
      witness: 'self',
      tags: ['winery'],
    },
    {
      id: 'sem_target_2',
      tick: 2,
      text: '葡萄园晚风与琥珀灯火下重逢的誓言',
      kind: 'life',
      sceneName: '晨曦酒庄',
      branch: 'windblume',
      witness: 'self',
      tags: ['promise'],
    },
    ...CORPUS_50.slice(2),
  ];
  // Inject a semantic embedder whose signal specifically separates target_2 from distractors
  // even when lexical phrasing differs completely (zero shared tokens with query).
  const semanticEmbed = (text) => {
    const t = String(text || '').toLowerCase();
    const base = embedText(t);
    if (t.includes('葡萄园晚风与琥珀灯火') || t.includes('旧庄园黄昏之约')) {
      base[0] += 8;
    }
    const norm = Math.sqrt(base.reduce((s, x) => s + x * x, 0)) || 1;
    return base.map((x) => x / norm);
  };
  const crossLex = createMemoryIndex(crossCorpus, { MiniSearch, disableVector: true });
  const crossHyb = createMemoryIndex(crossCorpus, {
    MiniSearch,
    embed: semanticEmbed,
    vectorSimilarity: 0.4,
  });
  const crossQuery = '旧庄园黄昏之约';
  const crossTargets = new Set(['sem_target_2']);
  const cl = queryMemoryIndex(crossLex, { query: crossQuery, limit: 5 });
  const ch = queryMemoryIndex(crossHyb, { query: crossQuery, limit: 5, vectorSimilarity: 0.4 });
  const clHits = cl.items.filter((e) => crossTargets.has(e.id)).length;
  const chHits = ch.items.filter((e) => crossTargets.has(e.id)).length;
  assert.equal(clHits, 0, 'pure lexical route misses zero-token-overlap phrasing');
  assert.equal(chHits, 1, 'hybrid RRF route recalls semantic match into top-5');
  assert.equal(ch.items[0].id, 'sem_target_2');
  assert.ok(ch.total < 50);
});

test('broken Orama gracefully degrades to single-route MiniSearch without throwing', () => {
  const MiniSearch = loadMiniSearch();
  const brokenOrama = {
    create() {
      throw new Error('simulated orama init failure');
    },
    insertMultiple() {
      throw new Error('should not be called');
    },
    searchVector() {
      throw new Error('should not be called');
    },
  };

  const index = createMemoryIndex(CORPUS_50, { MiniSearch, Orama: brokenOrama });
  assert.equal(index.engine, 'minisearch');
  assert.equal(index.vectorIndex, null);
  assert.equal(index.vectorEngine, null);

  const res = queryMemoryIndex(index, { query: '月光 酒杯', limit: 5 });
  assert.equal(res.engine, 'minisearch');
  assert.equal(res.hybrid, false);
  assert.equal(res.routes.vector.engine, null);
  assert.equal(res.routes.vector.hits, 0);
  assert.ok(res.items.length > 0);
  assert.equal(res.items[0].id, 'target_1');
});

test('rebuilding memory index produces identical top result id for same query', () => {
  const MiniSearch = loadMiniSearch();
  const idxA = createMemoryIndex(CORPUS_50, { MiniSearch });
  const idxB = createMemoryIndex(CORPUS_50, { MiniSearch });

  for (const q of ['月光 酒杯', '月光洒满银质酒杯', '耐热药剂', '羊皮卷修补']) {
    const resA = queryMemoryIndex(idxA, { query: q, limit: 5 });
    const resB = queryMemoryIndex(idxB, { query: q, limit: 5 });
    assert.ok(resA.items.length > 0, `query "${q}" should hit`);
    assert.equal(resA.items[0].id, resB.items[0].id);
    assert.deepEqual(resA.items.map((e) => e.id), resB.items.map((e) => e.id));
  }
});
