import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { createActorCard } from '../src/core/entity_cards.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { canViewEntry, queryLifeTimeline } from '../src/core/life.mjs';
import { createMemoryIndex, queryMemoryIndex } from '../src/core/memory_index.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const MINISEARCH_PATH = join(ROOT, 'src/ui/static/vendor/minisearch/minisearch.min.js');

function loadMiniSearch() {
  const code = readFileSync(MINISEARCH_PATH, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'minisearch.min.js', timeout: 2000 });
  const ctor = sandbox.module.exports || sandbox.MiniSearch;
  assert.equal(typeof ctor, 'function', 'vendored MiniSearch should load as constructor');
  return ctor;
}

function build2000Entries() {
  const rareId = 'mem_1234';
  const entries = [];
  for (let i = 0; i < 2000; i += 1) {
    const isRare = i === 1234;
    const isPrivate = i === 500;
    const text = isRare
      ? '风花节 晨曦酒庄 独一无二琥珀星陨秘闻'
      : isPrivate
        ? '风花节 私密日记 不可外传的誓约 琥珀星陨'
        : `风花节 晨曦酒庄 日常巡逻与练琴记录 第${i}条`;
    entries.push({
      id: isRare ? rareId : `mem_${i}`,
      tick: i,
      lifeTick: i,
      worldTick: i,
      text,
      kind: isPrivate ? 'private_note' : 'life',
      sceneName: i % 2 === 0 ? '晨曦酒庄' : '风起地',
      branch: i % 3 === 0 ? 'alt_branch' : 'windblume',
      witness: isPrivate ? 'self' : (i % 5 === 0 ? 'amber' : 'self'),
      visibility: isPrivate ? 'private' : 'public',
      ...(isPrivate ? { private: true } : {}),
      tags: isRare ? ['rare', 'star'] : ['daily'],
    });
  }
  return { entries, rareId, privateId: 'mem_500' };
}

test('r6 memory recall: 2000 entries rank unique rare keyword first (MiniSearch & fallback)', () => {
  const MiniSearch = loadMiniSearch();
  const { entries, rareId } = build2000Entries();

  const miniIndex = createMemoryIndex(entries, { MiniSearch });
  assert.equal(miniIndex.engine, 'minisearch');
  const miniRes = queryMemoryIndex(miniIndex, { query: '风花节 独一无二琥珀星陨秘闻', limit: 10 });
  assert.ok(miniRes.total > 0);
  assert.equal(miniRes.items[0].id, rareId);

  const fbIndex = createMemoryIndex(entries);
  assert.equal(fbIndex.engine, 'fallback');
  const fbRes = queryMemoryIndex(fbIndex, { query: '风花节 独一无二琥珀星陨秘闻', limit: 10 });
  assert.ok(fbRes.total > 0);
  assert.equal(fbRes.items[0].id, rareId);
});

test('r6 memory recall: queryLifeTimeline hits are a subset of memory index hits', () => {
  const MiniSearch = loadMiniSearch();
  const { entries } = build2000Entries();
  const index = createMemoryIndex(entries, { MiniSearch });

  for (const query of ['风起地', '晨曦酒庄', '独一无二琥珀星陨秘闻', '第777条', 'daily']) {
    const legacy = queryLifeTimeline(entries, { query, viewer: 'self', limit: 500 });
    const legacyAllIds = new Set(
      queryLifeTimeline(entries, { query, viewer: 'self', limit: 500, offset: 0 }).items.map((e) => e.id),
    );
    for (let off = 500; off < legacy.total; off += 500) {
      for (const item of queryLifeTimeline(entries, { query, viewer: 'self', limit: 500, offset: off }).items) {
        legacyAllIds.add(item.id);
      }
    }

    const recalledIds = new Set();
    for (let off = 0; off < entries.length + 500; off += 500) {
      const page = queryMemoryIndex(index, { query, viewer: 'self', limit: 500, offset: off });
      for (const item of page.items) recalledIds.add(item.id);
      if (!page.hasMore) break;
    }

    for (const id of legacyAllIds) {
      assert.ok(recalledIds.has(id), `legacy hit ${id} missing from recall for query "${query}"`);
    }
  }
});

test('r6 memory recall: viewer=other excludes private entries via canViewEntry', () => {
  const MiniSearch = loadMiniSearch();
  const { entries, privateId } = build2000Entries();
  const index = createMemoryIndex(entries, { MiniSearch });

  const privateEntry = entries.find((e) => e.id === privateId);
  assert.equal(canViewEntry(privateEntry, 'self'), true);
  assert.equal(canViewEntry(privateEntry, 'other'), false);

  const selfRes = queryMemoryIndex(index, { query: '私密日记', viewer: 'self', limit: 20 });
  assert.ok(selfRes.items.some((e) => e.id === privateId));

  const otherRes = queryMemoryIndex(index, { query: '私密日记', viewer: 'other', limit: 20 });
  assert.equal(otherRes.items.some((e) => e.id === privateId), false);
});

test('r6 memory recall: core module respects zero-IO/clock/random/globalThis hygiene', () => {
  const src = readFileSync(join(ROOT, 'src/core/memory_index.mjs'), 'utf8');
  assert.equal(/node:fs|node:sqlite|Date\.now|Math\.random|globalThis/.test(src), false);
  const rawSplit = new RegExp('\\.split\\(\\s*([\'"`])\\\\n\\1\\s*\\)');
  assert.equal(rawSplit.test(src), false);
  const lines = src.split(new RegExp('\\r?\\n'));
  lines.forEach((line, i) => {
    assert.ok(line.length <= 140, `memory_index.mjs:${i + 1} exceeds 140 cols (${line.length})`);
  });
});

test('r6 memory recall: live server GET /api/oc/memory-recall returns 200 with items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r6-mem-'));
  const dbPath = join(dir, 'test.sqlite');
  const configPath = join(dir, 'app_config.json');
  const dataPath = join(dir, 'user_data.json');
  const assetsDir = join(dir, 'assets');
  const app = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });

  try {
    const { port } = await app.start(0);
    const base = `http://127.0.0.1:${port}`;

    const oc = {
      ...createActorCard({ id: 'oc_recall_test', name: '琳', archetype: '吟游诗人' }),
      independent: true,
      linkedOcId: null,
      life: {
        branch: 'windblume',
        scheduleTasks: [],
        timeline: [
          {
            id: 'pub_1',
            tick: 1,
            lifeTick: 1,
            worldTick: 1,
            text: '风花节 广场演唱了清晨之歌',
            kind: 'life',
            branch: 'windblume',
            witness: 'self',
            visibility: 'public',
            tags: ['song'],
          },
          {
            id: 'priv_1',
            tick: 2,
            lifeTick: 2,
            worldTick: 2,
            text: '私密手记 清晨之歌的真正收信人',
            kind: 'private_note',
            branch: 'windblume',
            witness: 'self',
            visibility: 'private',
            private: true,
            tags: ['secret'],
          },
        ],
        log: [],
      },
    };
    const st = { ...createEmptyStudioState(), actors: { [oc.id]: oc } };
    const rp = createRpWorldState();
    const db = new DatabaseSync(dbPath);
    try {
      const upsert = db.prepare(
        'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      );
      upsert.run('rp_mainline_state', JSON.stringify(rp));
      upsert.run('unified_studio_state', JSON.stringify(st));
    } finally {
      db.close();
    }

    // Seed was written directly to sqlite after app.start(); wait for startup/triggered backfill.
    await app.waitForRecallWarmup();
    await app.rebuildMemoryIndex();

    const pubRes = await fetch(
      `${base}/api/oc/memory-recall?actorId=${oc.id}&q=${encodeURIComponent('清晨之歌')}&viewer=other`,
    );
    assert.equal(pubRes.status, 200);
    const pubJson = await pubRes.json();
    assert.equal(pubJson.ok, true);
    assert.equal(pubJson.engine, 'sqlite_fts5');
    assert.ok(Array.isArray(pubJson.items) && pubJson.items.length > 0);
    assert.equal(pubJson.items.some((e) => e.id === 'pub_1'), true);
    assert.equal(pubJson.items.some((e) => e.id === 'priv_1'), false);

    const selfRes = await fetch(
      `${base}/api/oc/memory-recall?actorId=${oc.id}&q=${encodeURIComponent('真正收信人')}&viewer=self`,
    );
    assert.equal(selfRes.status, 200);
    const selfJson = await selfRes.json();
    assert.equal(selfJson.ok, true);
    assert.equal(selfJson.items.some((e) => e.id === 'priv_1'), true);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
