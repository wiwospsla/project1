// Tests for Opus #20 fixes #1 & #2:
// (A) (actor_id, kind, entry_id) composite PK migration, deterministic content-hash IDs,
//     full authoritative rebuild with stale-row pruning & FTS5 sync, rp_kv untouched.
// (B) Multi-term trigram FTS5 OR matching, short-token non-blocking degraded response,
//     worker LIKE fallback path, and source check ensuring no sync `haystack LIKE` in queryMemoryStore.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createActorCard } from '../src/core/entity_cards.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import {
  FALLBACK_LIKE_SCAN_LIMIT,
  MEMORY_ENTRIES_TABLE,
  MEMORY_FTS_TABLE,
  buildFtsMatchTerms,
  ensureMemoryStoreSchema,
  getIndexedMemoryTotal,
  getLastMemorySyncStats,
  normalizeMemoryEntryRow,
  queryMemoryStore,
  rebuildMemoryIndexFull,
  rebuildMemoryStoreAsync,
  runLikeFallbackWorker,
  syncActorMemoryEntries,
  syncOcGraphMemories,
  syncStudioStateMemories,
} from '../src/infrastructure/memory_store_sqlite.mjs';
import { normalizeEntryId as workerNormalizeEntryId } from '../src/infrastructure/memory_backfill_worker.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeTempDb(prefix = 'p1-fts-dedupe-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'test.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS rp_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return { dir, dbPath, db };
}

function hashRpKv(db) {
  const rows = db.prepare('SELECT key, value FROM rp_kv ORDER BY key ASC').all();
  const h = createHash('sha256');
  for (const r of rows) {
    h.update(String(r.key));
    h.update('\u0000');
    h.update(String(r.value));
    h.update('\n');
  }
  return h.digest('hex');
}

function writeKv(db, key, value) {
  db.prepare(
    'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value));
}

function buildAuthoritativeFixture() {
  const timeline = [];
  // 1) Shared entry_id across different kinds ('life' vs 'task') for same actor.
  timeline.push({
    id: 'life_venti_594_595',
    tick: 594,
    lifeTick: 594,
    text: '在风花广场弹奏鲁特琴，回忆旧友的歌谣',
    kind: 'life',
    branch: 'windblume',
    visibility: 'public',
  });
  timeline.push({
    id: 'life_venti_594_595',
    tick: 595,
    lifeTick: 595,
    text: '安排风花广场巡演准备任务',
    kind: 'task',
    branch: 'windblume',
    visibility: 'public',
  });

  // 2) Entries without explicit id (must produce deterministic content-hash entry_id).
  timeline.push({
    tick: 600,
    lifeTick: 600,
    text: '无来源编号的晨间风花广场记录',
    kind: 'life',
    branch: 'windblume',
    visibility: 'public',
  });
  timeline.push({
    tick: 601,
    lifeTick: 601,
    text: '无来源编号的重复内容记录',
    kind: 'life',
    branch: 'windblume',
    visibility: 'public',
  });
  timeline.push({
    tick: 602,
    lifeTick: 602,
    text: '无来源编号的重复内容记录',
    kind: 'life',
    branch: 'windblume',
    visibility: 'public',
  });

  // 3) Bulk entries (~1000 total) including hits for '风花广场' and short-token-only '回忆'.
  for (let i = 0; i < 995; i += 1) {
    const text = i % 20 === 0
      ? `第${i}条记录：风花广场 傍晚散步 整理歌谱`
      : (i % 17 === 0
        ? `第${i}条记录：静坐片刻 零星回忆`
        : `第${i}条记录：蒙德城门 例行巡逻与天气记录`);
    timeline.push({
      id: `bulk_e_${i}`,
      tick: i,
      lifeTick: i,
      text,
      kind: i % 9 === 0 ? 'task' : 'life',
      branch: 'windblume',
      visibility: 'public',
    });
  }

  const venti = {
    ...createActorCard({ id: 'venti', name: '温迪', archetype: '吟游诗人' }),
    independent: true,
    linkedOcId: null,
    life: { branch: 'windblume', scheduleTasks: [], timeline, log: [] },
  };
  const rp = { ...createRpWorldState(), preset: 'windblume' };
  const st = { ...createEmptyStudioState(), actors: { venti } };
  const ocGraph = {
    nodes: [
      {
        id: 'oc_node_1',
        linkedActorId: 'venti',
        label: '笔记节点',
        memories: [
          {
            id: 'life_venti_594_595',
            text: '作为任务记录的共享编号条目',
            kind: 'task',
            visibility: 'public',
            tick: 595,
          },
          '风花广场的旧琴弦回忆',
        ],
        note: '这是节点备注，包含风花广场字样',
      },
    ],
  };
  return { rp, st, ocGraph, timeline };
}

test('fts dedupe: legacy PK migration, idempotent rebuild, same entry_id different kinds, and FTS row match', () => {
  const { dir, dbPath, db } = makeTempDb('p1-fts-mig-');
  try {
    // Seed legacy schema with old 2-column PRIMARY KEY (actor_id, entry_id) + stale rows.
    db.exec(`
      CREATE TABLE ${MEMORY_ENTRIES_TABLE} (
        actor_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'life',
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
        PRIMARY KEY (actor_id, entry_id)
      );
      INSERT INTO ${MEMORY_ENTRIES_TABLE} (actor_id, entry_id, kind, text, haystack)
      VALUES ('stale_actor', 'stale_1', 'life', '陈旧数据', '陈旧数据');
    `);

    const fixture = buildAuthoritativeFixture();
    writeKv(db, 'rp_mainline_state', fixture.rp);
    writeKv(db, 'unified_studio_state', fixture.st);
    writeKv(db, 'oc_mind_graph_state', fixture.ocGraph);

    const kvHashBefore = hashRpKv(db);

    // Ensure schema migrates PK to (actor_id, kind, entry_id).
    ensureMemoryStoreSchema(db);
    const pkCols = db.prepare(`PRAGMA table_info(${MEMORY_ENTRIES_TABLE});`).all()
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => c.name);
    assert.deepEqual(pkCols, ['actor_id', 'kind', 'entry_id']);

    // Inject a stale row into migrated table to verify rebuild prunes stale rows.
    db.prepare(
      `INSERT INTO ${MEMORY_ENTRIES_TABLE} (actor_id, kind, entry_id, text, haystack) VALUES (?, ?, ?, ?, ?)`,
    ).run('ghost_actor', 'life', 'ghost_entry', '待清理陈旧行', '待清理陈旧行');

    const res1 = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(res1.ok, true);
    assert.equal(res1.indexedTotal, res1.authoritativeTotal);
    assert.ok(res1.deleted >= 1, `expected stale row deletion, got deleted=${res1.deleted}`);
    assert.equal(res1.stale, res1.deleted);

    // Both life and task rows sharing entry_id='life_venti_594_595' must coexist.
    const sharedRows = db.prepare(
      `SELECT actor_id, kind, entry_id FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = ? AND entry_id = ? ORDER BY kind ASC`,
    ).all('venti', 'life_venti_594_595');
    assert.equal(sharedRows.length, 2);
    assert.deepEqual(sharedRows.map((r) => r.kind), ['life', 'task']);

    // FTS external content table row count must equal content table row count.
    const contentCount = getIndexedMemoryTotal(db);
    const ftsCount = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(ftsCount, contentCount);
    assert.equal(contentCount, res1.authoritativeTotal);

    // Second rebuild must be idempotent.
    const res2 = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(res2.ok, true);
    assert.equal(res2.authoritativeTotal, res1.authoritativeTotal);
    assert.equal(res2.indexedTotal, res1.indexedTotal);
    assert.equal(res2.inserted, 0);
    assert.equal(res2.deleted, 0);
    assert.equal(res2.stale, 0);

    // rp_kv must be completely untouched.
    const kvHashAfter = hashRpKv(db);
    assert.equal(kvHashAfter, kvHashBefore);

    // Deterministic content-hash ID must be order-independent and match worker copy.
    const rowA = normalizeMemoryEntryRow('venti', { text: '测试无ID内容', caption: '标题', kind: 'life', tick: 1 }, 0);
    const rowB = normalizeMemoryEntryRow('venti', { text: '测试无ID内容', caption: '标题', kind: 'life', tick: 99 }, 42);
    assert.equal(rowA.entry_id, rowB.entry_id);
    assert.match(rowA.entry_id, /^mem_h_[0-9a-f]{24}$/);
    const workerId = workerNormalizeEntryId({ text: '测试无ID内容', caption: '标题', kind: 'life' }, 'venti', 'life', '测试无ID内容', '标题');
    assert.equal(workerId, rowA.entry_id);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fts dedupe: deleting entries from KV and rebuilding prunes stale rows without touching other KV keys', () => {
  const { dir, dbPath, db } = makeTempDb('p1-fts-prune-');
  try {
    const fixture = buildAuthoritativeFixture();
    writeKv(db, 'rp_mainline_state', fixture.rp);
    writeKv(db, 'unified_studio_state', fixture.st);
    writeKv(db, 'oc_mind_graph_state', fixture.ocGraph);

    const before = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(before.ok, true);
    assert.equal(before.indexedTotal, before.authoritativeTotal);

    // Remove 15 entries from authoritative KV state.
    const shrunkTimeline = fixture.timeline.filter((e) => !String(e.id || '').startsWith('bulk_e_') || Number(e.id.slice(7)) >= 15);
    const nextSt = {
      ...fixture.st,
      actors: {
        venti: {
          ...fixture.st.actors.venti,
          life: { ...fixture.st.actors.venti.life, timeline: shrunkTimeline },
        },
      },
    };
    writeKv(db, 'unified_studio_state', nextSt);
    const kvHashAfterDelete = hashRpKv(db);

    const after = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(after.ok, true);
    assert.equal(after.deleted, 15);
    assert.equal(after.stale, 15);
    assert.equal(after.indexedTotal, before.indexedTotal - 15);
    assert.equal(after.indexedTotal, after.authoritativeTotal);
    assert.equal(hashRpKv(db), kvHashAfterDelete);

    const ftsCount = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(ftsCount, after.indexedTotal);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fts multi-term & short-token: mixed query hits via FTS5 OR; short-only query degrades without sync LIKE', async () => {
  const { dir, dbPath, db } = makeTempDb('p1-fts-multi-');
  try {
    const fixture = buildAuthoritativeFixture();
    writeKv(db, 'rp_mainline_state', fixture.rp);
    writeKv(db, 'unified_studio_state', fixture.st);
    writeKv(db, 'oc_mind_graph_state', fixture.ocGraph);

    const rebuilt = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(rebuilt.ok, true);

    // buildFtsMatchTerms must OR-join >=3-char tokens and preserve short tokens.
    const parsed = buildFtsMatchTerms('风花广场 回忆', 'trigram');
    assert.equal(parsed.matchExpr, '"风花广场"');
    assert.deepEqual(parsed.shortTokens, ['回忆']);
    assert.deepEqual(parsed.tokens, ['风花广场', '回忆']);

    const parsedMulti = buildFtsMatchTerms('风花广场 巡逻记录 回忆', 'trigram');
    assert.equal(parsedMulti.matchExpr, '"风花广场" OR "巡逻记录"');
    assert.deepEqual(parsedMulti.shortTokens, ['回忆']);

    // Mixed query: long term hits via FTS5, short term does not drag query to LIKE fallback.
    const mixed = queryMemoryStore(db, { q: '风花广场 回忆', viewer: 'self', limit: 20, dbPath });
    assert.equal(mixed.engine, 'sqlite_fts5');
    assert.equal(mixed.stage, 'fts');
    assert.ok(mixed.total > 0, `expected FTS hits > 0 for '风花广场 回忆', got ${mixed.total}`);
    assert.ok(mixed.queryMs < 500, `expected fast FTS queryMs < 500, got ${mixed.queryMs}`);
    assert.deepEqual(mixed.shortTokens, ['回忆']);
    assert.equal(mixed.matchExpr, '"风花广场"');

    // Long term with zero hits: returns fast FTS empty with reason='fts_no_hit'.
    const noHit = queryMemoryStore(db, { q: '风花节 回忆', viewer: 'self', limit: 20, dbPath });
    assert.equal(noHit.engine, 'sqlite_fts5');
    assert.equal(noHit.stage, 'fts');
    assert.equal(noHit.total, 0);
    assert.equal(noHit.reason, 'fts_no_hit');
    assert.ok(noHit.queryMs < 300, `expected fast FTS no-hit < 300ms, got ${noHit.queryMs}`);

    // Short-only query: NEVER executes synchronous table scan on request thread.
    const shortOnly = queryMemoryStore(db, { q: '回忆', viewer: 'self', limit: 20, dbPath });
    assert.notEqual(shortOnly.stage, 'like_fallback');
    assert.equal(shortOnly.engine, 'sqlite_fts5');
    assert.equal(shortOnly.total, 0);
    assert.equal(shortOnly.degraded, true);
    assert.equal(shortOnly.reason, 'short_token_requires_worker');
    assert.ok(shortOnly.queryMs < 300, `expected short-token response < 300ms, got ${shortOnly.queryMs}`);

    // Direct verification of the real worker LIKE fallback path (bounded + cancellable).
    assert.ok(FALLBACK_LIKE_SCAN_LIMIT > 0);
    const workerRes = await runLikeFallbackWorker(dbPath, {
      tokens: ['回忆'],
      filters: { viewer: 'self' },
      limit: 10,
      offset: 0,
      scanLimit: FALLBACK_LIKE_SCAN_LIMIT,
      timeoutMs: 2000,
    });
    assert.equal(workerRes.ok, true);
    assert.ok(workerRes.total > 0, `expected worker LIKE fallback to find '回忆', got ${workerRes.total}`);
    assert.ok(workerRes.rows.length > 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker backfill converges stale rows and duplicates to authoritative total', async () => {
  const { dir, dbPath, db } = makeTempDb('p1-fts-worker-bf-');
  try {
    const fixture = buildAuthoritativeFixture();
    writeKv(db, 'rp_mainline_state', fixture.rp);
    writeKv(db, 'unified_studio_state', fixture.st);
    writeKv(db, 'oc_mind_graph_state', fixture.ocGraph);

    ensureMemoryStoreSchema(db);
    db.prepare(
      `INSERT INTO ${MEMORY_ENTRIES_TABLE} (actor_id, kind, entry_id, text, haystack) VALUES (?, ?, ?, ?, ?)`,
    ).run('old_actor', 'life', 'old_stale', '旧数据', '旧数据');

    const bfRes = await rebuildMemoryStoreAsync(db, { dbPath, useWorker: true });
    assert.equal(bfRes.ok, true);
    assert.equal(bfRes.mode, 'worker');
    assert.equal(bfRes.indexedTotal, bfRes.authoritativeTotal);
    assert.ok(bfRes.deleted >= 1);

    const ftsCount = Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;
    assert.equal(ftsCount, bfRes.indexedTotal);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source guard: queryMemoryStore function body contains no synchronous haystack LIKE', () => {
  const src = readFileSync(join(ROOT, 'src/infrastructure/memory_store_sqlite.mjs'), 'utf8');
  const start = src.indexOf('export function queryMemoryStore(');
  assert.ok(start >= 0, 'queryMemoryStore must exist');
  const nextExport = src.indexOf('\nexport function ', start + 1);
  const body = nextExport > start ? src.slice(start, nextExport) : src.slice(start);
  assert.equal(/haystack\s+LIKE/i.test(body), false, 'queryMemoryStore must not execute haystack LIKE synchronously');
  assert.equal(/stage\s*=\s*['"]like_fallback['"]/.test(body), false, 'queryMemoryStore must not enter like_fallback synchronously');
});

test(
  'conditional upsert: 3 repeated syncs skip unchanged rows, preserve updated_at, avoid FTS UPDATE trigger, apply changes',
  () => {
  const { dir, dbPath, db } = makeTempDb('p1-fts-cond-upsert-');
  try {
    ensureMemoryStoreSchema(db);

    // Track real UPDATE trigger executions inside SQLite to directly prove trg_mem_entries_au
    // does not fire on identical content syncs (independent of timestamps or FTS internals).
    db.exec(`
      CREATE TABLE _test_au_hits (id INTEGER PRIMARY KEY AUTOINCREMENT, mark INTEGER NOT NULL DEFAULT 1);
      CREATE TRIGGER _test_trg_au_counter AFTER UPDATE ON ${MEMORY_ENTRIES_TABLE} BEGIN
        INSERT INTO _test_au_hits (mark) VALUES (1);
      END;
    `);
    const countAuHits = () => Number(db.prepare('SELECT count(*) AS n FROM _test_au_hits').get()?.n) || 0;
    const countFtsRows = () => Number(db.prepare(`SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`).get()?.n) || 0;

    const batchSize = 400;
    const entries = Array.from({ length: batchSize }, (_, i) => ({
      id: `cond_e_${i}`,
      tick: i,
      lifeTick: i,
      text: i === 10
        ? '风花广场 旧词锚点甲 晨间记录'
        : `第${i}条条件更新校验记忆：蒙德城日常巡逻记录`,
      caption: `标题${i}`,
      speaker: 'venti',
      sceneName: '风花广场',
      branch: 'windblume',
      witness: 'public',
      tags: ['cond', `t${i % 5}`],
      kind: i % 8 === 0 ? 'task' : 'life',
      visibility: 'public',
    }));

    // 1st sync: inserts all 400 rows.
    const w1 = syncActorMemoryEntries(db, 'venti', entries, { wrapTx: true });
    assert.equal(w1, batchSize);
    assert.deepEqual(
      { attempted: getLastMemorySyncStats(db).attempted, changed: getLastMemorySyncStats(db).changed },
      { attempted: batchSize, changed: batchSize },
    );
    const totalChangesAfter1 = Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0;
    const ftsAfter1 = countFtsRows();
    const auAfter1 = countAuHits();
    assert.equal(ftsAfter1, batchSize);
    assert.equal(auAfter1, 0);

    const snapshot1 = db.prepare(
      `SELECT actor_id, kind, entry_id, text, caption, speaker, scene, branch, witness,
              tags_text, visibility, tick, seq, haystack, updated_at
       FROM ${MEMORY_ENTRIES_TABLE} ORDER BY actor_id, kind, entry_id`,
    ).all();
    assert.equal(snapshot1.length, batchSize);

    // Wait briefly so Date.now() strictly advances — unconditional upsert would overwrite updated_at.
    const spinUntil = Date.now() + 15;
    while (Date.now() < spinUntil) { /* busy wait <= 15ms */ }

    // 2nd & 3rd syncs with identical content: zero changed rows, zero UPDATE trigger hits,
    // zero SQLite total_changes delta, identical updated_at on every row, unchanged FTS count.
    const w2 = syncActorMemoryEntries(db, 'venti', entries, { wrapTx: true });
    assert.equal(w2, batchSize);
    assert.equal(getLastMemorySyncStats(db).attempted, batchSize);
    assert.equal(getLastMemorySyncStats(db).changed, 0);
    const totalChangesAfter2 = Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0;
    assert.equal(totalChangesAfter2, totalChangesAfter1, '2nd identical sync must not mutate any SQLite row');
    assert.equal(countAuHits(), auAfter1, '2nd identical sync must not fire AFTER UPDATE triggers');
    assert.equal(countFtsRows(), ftsAfter1);

    const w3 = syncActorMemoryEntries(db, 'venti', entries, { wrapTx: true });
    assert.equal(w3, batchSize);
    assert.equal(getLastMemorySyncStats(db).attempted, batchSize);
    assert.equal(getLastMemorySyncStats(db).changed, 0);
    const totalChangesAfter3 = Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0;
    assert.equal(totalChangesAfter3, totalChangesAfter1, '3rd identical sync must not mutate any SQLite row');
    assert.equal(countAuHits(), auAfter1, '3rd identical sync must not fire AFTER UPDATE triggers');
    assert.equal(countFtsRows(), ftsAfter1);

    const snapshot3 = db.prepare(
      `SELECT actor_id, kind, entry_id, text, caption, speaker, scene, branch, witness,
              tags_text, visibility, tick, seq, haystack, updated_at
       FROM ${MEMORY_ENTRIES_TABLE} ORDER BY actor_id, kind, entry_id`,
    ).all();
    assert.deepEqual(snapshot3, snapshot1, 'all content columns and updated_at must stay identical after 2nd & 3rd sync');

    // Verify syncStudioStateMemories with prevState=null (the exact live-server call path!) also reports changed=0.
    const studioState = {
      ...createEmptyStudioState(),
      actors: {
        venti: {
          ...createActorCard({ id: 'venti', name: '温迪', archetype: '吟游诗人' }),
          independent: true,
          linkedOcId: null,
          life: { branch: 'windblume', scheduleTasks: [], timeline: entries, log: [] },
        },
      },
    };
    // Real mutation check on raw syncActorMemoryEntries FIRST (before syncStudioStateMemories
    // runs mergeTimelineEntries, which intentionally normalizes caption/speaker to '').
    const spinUntil2 = Date.now() + 15;
    while (Date.now() < spinUntil2) { /* busy wait <= 15ms */ }
    const mutatedBefore = db.prepare(
      `SELECT updated_at, text FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = 'venti' AND entry_id = 'cond_e_10'`,
    ).get();
    const mutatedEntries = entries.map((e) => (
      e.id === 'cond_e_10' ? { ...e, text: '风花广场 新词锚点乙 晚间更新' } : e
    ));
    mutatedEntries.push({
      id: 'cond_e_new',
      tick: 999,
      lifeTick: 999,
      text: '风花广场 新增记忆词丙',
      kind: 'life',
      branch: 'windblume',
      visibility: 'public',
    });

    const wMut = syncActorMemoryEntries(db, 'venti', mutatedEntries, { wrapTx: true });
    assert.equal(wMut, batchSize + 1);
    assert.equal(getLastMemorySyncStats(db).attempted, batchSize + 1);
    assert.equal(getLastMemorySyncStats(db).changed, 2, 'only the 1 updated row and 1 inserted row must change');
    assert.equal(countAuHits(), auAfter1 + 1, 'AFTER UPDATE trigger must fire exactly once for the modified row');

    const mutatedAfter = db.prepare(
      `SELECT updated_at, text FROM ${MEMORY_ENTRIES_TABLE} WHERE actor_id = 'venti' AND entry_id = 'cond_e_10'`,
    ).get();
    assert.equal(mutatedAfter.text, '风花广场 新词锚点乙 晚间更新');
    assert.ok(mutatedAfter.updated_at > mutatedBefore.updated_at, 'updated_at must advance on real content change');

    const oldHit = queryMemoryStore(db, { actorId: 'venti', q: '旧词锚点甲', viewer: 'self', dbPath });
    assert.equal(oldHit.total, 0, 'FTS must no longer match old replaced text');
    const newHit = queryMemoryStore(db, { actorId: 'venti', q: '新词锚点乙', viewer: 'self', dbPath });
    assert.equal(newHit.total, 1, 'FTS must match new updated text');
    assert.equal(newHit.items[0].id, 'cond_e_10');
    const addedHit = queryMemoryStore(db, { actorId: 'venti', q: '新增记忆词丙', viewer: 'self', dbPath });
    assert.equal(addedHit.total, 1, 'FTS must match newly inserted row');
    assert.equal(addedHit.items[0].id, 'cond_e_new');

    // Verify syncStudioStateMemories with prevState=null (the exact live-server call path!)
    // skips unchanged actors via the per-actor cursor with 0 SQL statements, 0 changed rows,
    // and 0 AFTER UPDATE trigger hits.
    const sFirst = syncStudioStateMemories(db, studioState, { preset: 'windblume', prevState: null });
    const sFirstChanged = getLastMemorySyncStats(db).changed;
    assert.ok(sFirst >= batchSize);
    assert.ok(sFirstChanged >= 0);
    const auBeforeStudioRepeat = countAuHits();
    const tcBeforeStudioRepeat = Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0;
    const sRepeat1 = syncStudioStateMemories(db, studioState, { preset: 'windblume', prevState: null });
    assert.equal(sRepeat1, 0);
    assert.equal(getLastMemorySyncStats(db).skippedActors, 1);
    assert.equal(getLastMemorySyncStats(db).changed, 0);
    assert.equal(countAuHits(), auBeforeStudioRepeat);
    assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0, tcBeforeStudioRepeat);
    const sRepeat2 = syncStudioStateMemories(db, studioState, { preset: 'windblume', prevState: null });
    assert.equal(sRepeat2, 0);
    assert.equal(getLastMemorySyncStats(db).skippedActors, 1);
    assert.equal(getLastMemorySyncStats(db).changed, 0);
    assert.equal(countAuHits(), auBeforeStudioRepeat);
    assert.equal(Number(db.prepare('SELECT total_changes() AS n').get()?.n) || 0, tcBeforeStudioRepeat);

    // Also verify syncOcGraphMemories tracks changed count and skips identical repeats.
    const ocGraph = {
      nodes: [{ id: 'oc_cond_1', linkedActorId: 'venti', label: '图节点', memories: ['节点记忆测试内容'], note: '节点备注内容' }],
    };
    const oc1 = syncOcGraphMemories(db, ocGraph, { wrapTx: true });
    assert.equal(oc1, 2);
    assert.equal(getLastMemorySyncStats(db).changed, 2);
    const oc2 = syncOcGraphMemories(db, ocGraph, { wrapTx: true });
    assert.equal(oc2, 2);
    assert.equal(getLastMemorySyncStats(db).changed, 0);

    // Regression: rebuildMemoryIndexFull remains idempotent and indexedTotal === authoritativeTotal.
    const fixture = buildAuthoritativeFixture();
    writeKv(db, 'rp_mainline_state', fixture.rp);
    writeKv(db, 'unified_studio_state', fixture.st);
    writeKv(db, 'oc_mind_graph_state', fixture.ocGraph);
    const rb1 = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(rb1.ok, true);
    assert.equal(rb1.indexedTotal, rb1.authoritativeTotal);
    assert.equal(getIndexedMemoryTotal(db), rb1.authoritativeTotal);
    const rb2 = rebuildMemoryIndexFull(db, { dbPath });
    assert.equal(rb2.ok, true);
    assert.equal(rb2.indexedTotal, rb2.authoritativeTotal);
    assert.equal(rb2.inserted, 0);
    assert.equal(rb2.changed, 0);
    assert.equal(rb2.deleted, 0);
    assert.equal(rb2.stale, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FTS unfiltered fast path matches legacy JOIN count and ranking order exactly', () => {
  const { dir, db } = makeTempDb('p1-fts-parity-');
  try {
    ensureMemoryStoreSchema(db);
    const actors = {};
    for (let a = 0; a < 4; a += 1) {
      const id = `actor_${a}`;
      const timeline = [];
      for (let i = 0; i < 60; i += 1) {
        const text = i % 2 === 0
          ? (i % 6 === 0
            ? '在风花广场散步并回忆风花广场的往事，风花广场很热闹'
            : '在风花广场散步并回忆起风花节的故事')
          : '在天使的馈赠休息并整理笔记';
        timeline.push({
          id: `${id}_e_${i}`,
          tick: i,
          lifeTick: i,
          worldTick: i,
          kind: 'life',
          text,
          sceneName: i % 2 === 0 ? '风花广场' : '天使的馈赠',
          branch: 'main',
          witness: 'self',
          visibility: 'public',
          tags: ['daily'],
        });
      }
      actors[id] = { id, name: `Actor ${a}`, life: { timeline, log: [], timelineArchive: [] } };
    }
    syncStudioStateMemories(db, { preset: 'windblume', actors });

    for (const q of ['风花广场', '风花广场 回忆', '天使的馈赠 休息']) {
      const parsed = buildFtsMatchTerms(q, 'trigram');
      assert.ok(parsed.matchExpr, `expected FTS matchExpr for ${q}`);
      const legacyTotal = Number(db.prepare([
        `SELECT count(*) AS n FROM ${MEMORY_FTS_TABLE}`,
        `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
        `WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
      ].join(' ')).get(parsed.matchExpr)?.n) || 0;

      for (const order of ['desc', 'asc']) {
        const orderDir = order === 'asc' ? 'ASC' : 'DESC';
        for (const [offset, limit] of [[0, 20], [15, 25]]) {
          const legacyRows = db.prepare([
            `SELECT m.entry_id FROM ${MEMORY_FTS_TABLE}`,
            `JOIN ${MEMORY_ENTRIES_TABLE} m ON m.rowid = ${MEMORY_FTS_TABLE}.rowid`,
            `WHERE ${MEMORY_FTS_TABLE} MATCH ?`,
            `ORDER BY bm25(${MEMORY_FTS_TABLE}), m.tick ${orderDir}, m.seq ${orderDir}`,
            'LIMIT ? OFFSET ?',
          ].join(' ')).all(parsed.matchExpr, limit, offset);
          const actual = queryMemoryStore(db, {
            q, limit, offset, order, hybrid: false, includeDebugSql: true,
          });
          assert.equal(actual.total, legacyTotal, `total mismatch for q=${q} order=${order}`);
          assert.deepEqual(
            actual.items.map((it) => it.id),
            legacyRows.map((r) => r.entry_id),
            `ranking mismatch for q=${q} order=${order} offset=${offset} limit=${limit}`,
          );
          assert.ok(
            !actual.debugSql.includes('ORDER BY _bm25, rowid'),
            'must not approximate tie-breaks with rowid ordering',
          );
        }
      }
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
