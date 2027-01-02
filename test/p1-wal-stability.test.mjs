import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { checkpointSqlite, maybeAutoCheckpoint } from '../src/infrastructure/sqlite_ops.mjs';
import {
  MEMORY_ENTRIES_TABLE,
  ensureMemoryStoreSchema,
  getLastMemorySyncStats,
  getLastRequestActivityAt,
  resetRequestActivityAt,
  syncActorMemoryEntries,
} from '../src/infrastructure/memory_store_sqlite.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'p1_wal_stab_'));
}

function readWalBytes(dbPath) {
  try {
    return statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

async function createTestServer(dir, dbPath, walOptions = {}) {
  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      onWarn: () => {},
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
      ...walOptions,
    },
  });
  const { port } = await server.start(0);
  return { server, base: `http://127.0.0.1:${port}` };
}

test('p1 wal stability: 20 identical 2MB writes keep WAL growth tiny and read back correctly', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const { server, base } = await createTestServer(dir, dbPath, {
    limitBytes: 16 * 1024 * 1024,
    thresholdBytes: 64 * 1024 * 1024,
    checkpointEveryWrites: 100_000,
    checkpointIntervalMs: 600_000,
  });
  try {
    const unit = '风花广场回忆片段_SAME_2MB_';
    const payloadStr = unit.repeat(Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(unit, 'utf8')));
    const payloadBytes = Buffer.byteLength(payloadStr, 'utf8');
    assert.ok(payloadBytes >= 2 * 1024 * 1024);

    // First write establishes the baseline ~2MB sharded KV entry.
    const first = await fetch(`${base}/api/festival/txt-draft/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proposal: {
          inviteId: 'inv_wal_stab_same',
          title: 'wal_stab_same',
          slot: 'morning',
          rumor: 'same_rumor',
          quote: payloadStr,
        },
      }),
    });
    assert.equal(first.status, 200);
    const walAfterFirst = readWalBytes(dbPath);

    // Repeat identical 2MB write 20 times (whole-value + per-shard diff short-circuits unchanged rows).
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${base}/api/festival/txt-draft/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposal: {
            inviteId: 'inv_wal_stab_same',
            title: 'wal_stab_same',
            slot: 'morning',
            rumor: 'same_rumor',
            quote: payloadStr,
          },
        }),
      });
      assert.equal(res.status, 200);
    }
    const walAfter20 = readWalBytes(dbPath);
    const walGrowth = Math.max(0, walAfter20 - walAfterFirst);

    assert.ok(
      walGrowth < payloadBytes * 3,
      `expected WAL growth < payload*3 (${payloadBytes * 3}), got growth=${walGrowth} (before=${walAfterFirst}, after=${walAfter20})`,
    );

    // Verify full round-trip readback from SQLite shards.
    const stateRes = await fetch(`${base}/api/festival/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    const inv = stateJson.view?.visibleInvites?.find?.((x) => x.id === 'inv_wal_stab_same');
    assert.ok(inv, 'expected saved invite to be readable');
    assert.equal(inv.truth, payloadStr);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('p1 wal stability: real value changes still persist and are read back after repeated identical writes', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const { server, base } = await createTestServer(dir, dbPath, {
    limitBytes: 16 * 1024 * 1024,
    thresholdBytes: 64 * 1024 * 1024,
    checkpointEveryWrites: 100_000,
    checkpointIntervalMs: 600_000,
  });
  try {
    const unit = '变更校验片段_DIFF_';
    const baseTail = unit.repeat(Math.ceil((700 * 1024) / Buffer.byteLength(unit, 'utf8')));
    const v1 = `VERSION_1_${baseTail}`;
    const v2 = `VERSION_2_${baseTail}`;

    const sendConfirm = async (quote) => {
      const res = await fetch(`${base}/api/festival/txt-draft/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proposal: {
            inviteId: 'inv_wal_stab_mut',
            title: 'wal_stab_mut',
            slot: 'morning',
            rumor: 'mut_rumor',
            quote,
          },
        }),
      });
      assert.equal(res.status, 200);
    };

    // Initial write + repeated identical write to warm the raw cache.
    await sendConfirm(v1);
    await sendConfirm(v1);
    // Real mutation must bypass short-circuit and persist to SQLite.
    await sendConfirm(v2);

    // Check fresh server restart reads v2 from disk (not stale v1).
    await server.stop();
    const restarted = await createTestServer(dir, dbPath, {
      limitBytes: 16 * 1024 * 1024,
      thresholdBytes: 64 * 1024 * 1024,
      checkpointEveryWrites: 100_000,
      checkpointIntervalMs: 600_000,
    });
    try {
      const stateRes = await fetch(`${restarted.base}/api/festival/state`);
      assert.equal(stateRes.status, 200);
      const stateJson = await stateRes.json();
      const inv = stateJson.view?.visibleInvites?.find?.((x) => x.id === 'inv_wal_stab_mut');
      assert.ok(inv, 'expected mutated invite after restart');
      assert.equal(inv.truth, v2);
    } finally {
      await restarted.server.stop();
    }
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('p1 wal stability: write storm checkpoint TRUNCATE brings WAL under threshold and small follow-up write stays small', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'storm.sqlite');
  const db = new DatabaseSync(dbPath);
  const thresholdBytes = 512 * 1024;
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA wal_autocheckpoint = 0;');
    db.exec('CREATE TABLE kv_storm (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
    const upsert = db.prepare('INSERT INTO kv_storm (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    const chunk = '风花风暴数据_'.repeat(4000);
    for (let i = 0; i < 40; i += 1) {
      upsert.run(`k_${i}`, `${i}_${chunk}`);
    }
    const walBefore = readWalBytes(dbPath);
    assert.ok(walBefore > thresholdBytes, `expected WAL > threshold before checkpoint: ${walBefore}`);

    const autoRes = maybeAutoCheckpoint(db, dbPath, { thresholdBytes, mode: 'TRUNCATE' });
    assert.equal(autoRes.ran, true);
    assert.equal(autoRes.ok, true);
    assert.ok(autoRes.walBytesAfter <= thresholdBytes, `expected walBytesAfter <= ${thresholdBytes}, got ${autoRes.walBytesAfter}`);

    const cpRes = checkpointSqlite(db, 'TRUNCATE');
    assert.equal(cpRes.ok, true);
    assert.equal(cpRes.busy, 0);

    // A single small change after TRUNCATE must not cause WAL to explode back up.
    upsert.run('k_small', 'tiny_update');
    const walAfterSmall = readWalBytes(dbPath);
    assert.ok(walAfterSmall <= thresholdBytes, `expected small follow-up WAL <= ${thresholdBytes}, got ${walAfterSmall}`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('p1 wal stability: /api/health contract stays intact', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const { server, base } = await createTestServer(dir, dbPath);
  try {
    resetRequestActivityAt(0);
    const before = getLastRequestActivityAt();
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.ok, true);
    assert.equal(typeof health.db.walBytes, 'number');
    assert.equal(typeof health.db.walOverLimit, 'boolean');
    assert.equal(health.db.walAutocheckpoint, 200);
    assert.equal(typeof health.db.autoCheckpointRan, 'boolean');
    assert.ok(getLastRequestActivityAt() > before, '/api/health must mark request activity for daemon throttling');
  } finally {
    resetRequestActivityAt(0);
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('p1 wal stability: repeating identical syncActorMemoryEntries 3x on ~500 entries causes near-zero WAL growth', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'mem_wal.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA wal_autocheckpoint = 0;');
    ensureMemoryStoreSchema(db);

    const entries = Array.from({ length: 500 }, (_, i) => ({
      id: `wal_mem_${i}`,
      tick: i,
      lifeTick: i,
      text: `第${i}条WAL稳定测试记忆：风花广场傍晚散步与晨间巡逻记录，用于校验条件更新避免无谓重写`,
      caption: `记忆标题_${i}`,
      speaker: 'venti',
      sceneName: '风花广场',
      branch: 'windblume',
      witness: 'public',
      tags: ['wal', `g${i % 10}`],
      kind: i % 5 === 0 ? 'task' : 'life',
      visibility: 'public',
    }));

    // Baseline WAL after schema initialization.
    const walBeforeFirst = readWalBytes(dbPath);

    // First sync writes all ~500 rows + FTS5 entries.
    const w1 = syncActorMemoryEntries(db, 'venti', entries, { wrapTx: true });
    assert.equal(w1, 500);
    assert.equal(getLastMemorySyncStats(db).changed, 500);
    const walAfterFirst = readWalBytes(dbPath);
    const firstDelta = walAfterFirst - walBeforeFirst;
    assert.ok(firstDelta > 0, `expected first sync to grow WAL, got before=${walBeforeFirst}, after=${walAfterFirst}`);

    const snapshotBefore = db.prepare(
      `SELECT actor_id, kind, entry_id, text, caption, speaker, scene, branch, witness,
              tags_text, visibility, tick, seq, haystack, updated_at
       FROM ${MEMORY_ENTRIES_TABLE} ORDER BY actor_id, kind, entry_id`,
    ).all();

    // Repeat identical sync 3 times with advancing timestamps.
    for (let r = 0; r < 3; r += 1) {
      const spinUntil = Date.now() + 5;
      while (Date.now() < spinUntil) { /* ensure Date.now() advances */ }
      const wr = syncActorMemoryEntries(db, 'venti', entries, { wrapTx: true });
      assert.equal(wr, 500);
      assert.equal(getLastMemorySyncStats(db).changed, 0, `repeat #${r + 1} must report 0 changed rows`);
    }

    const walAfterRepeats = readWalBytes(dbPath);
    const repeatGrowth = Math.max(0, walAfterRepeats - walAfterFirst);
    // Strict upper bound: 3 identical syncs combined must add far less than 10% of the first write's WAL delta
    // (expected: 0 bytes because conditional DO UPDATE ... WHERE suppresses all row writes and FTS triggers).
    assert.ok(
      repeatGrowth < firstDelta * 0.1,
      `expected repeat WAL growth < firstDelta*0.1 (${firstDelta * 0.1}), got repeatGrowth=${repeatGrowth}`
      + ` (firstDelta=${firstDelta}, before=${walBeforeFirst}, after1=${walAfterFirst}, after=${walAfterRepeats})`,
    );

    // Readback consistency (including updated_at unchanged).
    const snapshotAfter = db.prepare(
      `SELECT actor_id, kind, entry_id, text, caption, speaker, scene, branch, witness,
              tags_text, visibility, tick, seq, haystack, updated_at
       FROM ${MEMORY_ENTRIES_TABLE} ORDER BY actor_id, kind, entry_id`,
    ).all();
    assert.deepEqual(snapshotAfter, snapshotBefore);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
