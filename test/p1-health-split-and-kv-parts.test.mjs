import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { lifeAction, lifeWorld } from '../src/core/life.mjs';
import {
  shardKeyPrefix,
  shardValue,
  KV_SHARD_THRESHOLD_BYTES,
  KV_SHARD_CHUNK_BYTES,
} from '../src/core/kv_shard.mjs';
import { createHealthService } from '../src/infrastructure/health_service.mjs';
import {
  createKvPartsStore,
  isPartsEligibleKey,
  KV_PARTS_TABLE,
  readKvPartsFingerprint,
  readKvPartsStandalone,
} from '../src/infrastructure/kv_parts_store.mjs';
import { createKvRawCache, writeKvWithGuard } from '../src/infrastructure/kv_wal_guard.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { DEFAULT_LIFE_IDLE_WINDOW_MS } from '../src/ui/routes/life_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeTempDir(prefix = 'p1_split_') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function make7x5000State() {
  const st = createEmptyStudioState();
  const baseActor = st.actors[st.activeActorId] || Object.values(st.actors)[0];
  const ids = ['jean', 'amber', 'kaeya', 'lisa', 'diluc', 'venti', 'barbara'];
  const pad = '蒙德广场风花节日常记录与环境观察细节扩展字段。'.repeat(3);
  const actors = {};
  for (const id of ids) {
    const memories = [];
    for (let i = 0; i < 5000; i += 1) {
      memories.push({ id: `${id}_${i}`, tick: i, kind: 'event', text: `第${i}条${pad}` });
    }
    actors[id] = { ...structuredClone(baseActor), id, name: id, life: { log: 'ok' }, memories };
  }
  return { ...st, activeActorId: 'jean', actors, studioRev: 1 };
}

test('hot health performs zero SQLite calls (prepare/exec spy)', async () => {
  let prepareCount = 0;
  let execCount = 0;
  let qcRefreshCalls = 0;
  let walSize = 4096;
  let backups = [{ name: 'a.sqlite' }];
  const fakeIntegrity = {
    getCached: () => ({ integrity: 'ok', tables: 12, checkedAt: 1000 }),
    refresh: () => { qcRefreshCalls += 1; },
  };
  const svc = createHealthService({
    dbPath: '/tmp/fake_zero_sql.sqlite',
    backupDir: '/tmp/fake_backups',
    walLimitBytes: 1024 * 1024,
    walHealthCooldownMs: 0,
    appVersion: '0.1.0-test',
    integrityQc: fakeIntegrity,
    kvOversizedMap: new Map(),
    statSyncFn: () => ({ size: walSize }),
    listBackupsFn: () => backups,
    walRefreshIntervalMs: 0,
  });

  // Spy on real DatabaseSync.prototype methods during hot health call.
  const origPrepare = DatabaseSync.prototype.prepare;
  const origExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.prepare = function patchedPrepare(...args) {
    prepareCount += 1;
    return origPrepare.apply(this, args);
  };
  DatabaseSync.prototype.exec = function patchedExec(...args) {
    execCount += 1;
    return origExec.apply(this, args);
  };

  try {
    svc.start();
    const h1 = svc.getHotHealth();
    assert.equal(h1.ok, true);
    assert.equal(h1.db.integrity, 'ok');
    assert.equal(h1.db.tables, 12);
    assert.equal(h1.db.walBytes, 4096);
    assert.equal(h1.backupsCount, 1);
    assert.equal(prepareCount, 0, 'hot health must never call db.prepare');
    assert.equal(execCount, 0, 'hot health must never call db.exec');
    assert.equal(qcRefreshCalls, 0, 'hot health must never trigger integrity refresh');

    // Deep health with triggerIntegrity: true refreshes snapshot and triggers integrity check.
    walSize = 8192;
    backups = [{ name: 'a.sqlite' }, { name: 'b.sqlite' }];
    const d1 = svc.runDeepHealth({ triggerIntegrity: true });
    assert.equal(d1.db.walBytes, 8192);
    assert.equal(d1.backupsCount, 2);
    assert.equal(qcRefreshCalls, 1);
    assert.equal(prepareCount, 0);
    assert.equal(execCount, 0);
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
    DatabaseSync.prototype.exec = origExec;
    svc.stop();
  }
});

test('/api/health/deep endpoint returns deep snapshot and triggers refresh on query flag', async () => {
  const dir = makeTempDir('p1_deep_');
  const dbPath = join(dir, 'rp.sqlite');
  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const hot = await (await fetch(`${base}/api/health`)).json();
    assert.equal(hot.ok, true);
    assert.equal(hot.db.integrity, 'ok');
    assert.equal(typeof hot.db.checkedAt, 'number');

    const deepRes = await fetch(`${base}/api/health/deep?refresh=1`);
    assert.equal(deepRes.status, 200);
    const deep = await deepRes.json();
    assert.equal(deep.ok, true);
    assert.equal(deep.db.integrity, 'ok');
    assert.equal(deep.db.path, dbPath);
    assert.equal(typeof deep.db.walBytes, 'number');
    assert.equal(typeof deep.db.walOverLimit, 'boolean');
    assert.equal(typeof deep.backupsCount, 'number');
    assert.equal(typeof deep.db.checkedAt, 'number');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rp_kv_parts: read/write equivalence, legacy fallback, migration, and partial write diff', () => {
  const dir = makeTempDir('p1_parts_');
  const dbPath = join(dir, 'parts.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE rp_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
    const selectKvShardKeys = db.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?');
    const selectKvShardRows = db.prepare('SELECT key, value FROM rp_kv WHERE key >= ? AND key < ?');
    const deleteKv = db.prepare('DELETE FROM rp_kv WHERE key = ?');
    const upsertKv = db.prepare(
      'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );

    assert.equal(isPartsEligibleKey('unified_studio_state'), true);
    assert.equal(isPartsEligibleKey('rp_quicksave_1'), true);
    assert.equal(isPartsEligibleKey('rp_frame_9'), true);
    assert.equal(isPartsEligibleKey('life_clock'), false);

    const store = createKvPartsStore(db);

    // 1. Legacy single-row fallback read before migration.
    const st0 = createEmptyStudioState();
    st0.actors = {
      jean: { id: 'jean', name: '琴', memories: [{ id: 'm1', text: '风' }] },
      amber: { id: 'amber', name: '安柏', memories: [{ id: 'm2', text: '火' }] },
    };
    st0.studioRev = 3;
    upsertKv.run('unified_studio_state', JSON.stringify(st0));
    const readLegacy = store.read('unified_studio_state', null, { selectKv });
    assert.deepEqual(readLegacy, st0);

    // 2. Write migrates into rp_kv_parts and clears legacy rp_kv rows.
    const w1 = store.write('unified_studio_state', st0, {
      selectKv,
      selectKvShardKeys,
      selectKvShardRows,
      deleteKv,
    });
    assert.equal(w1.handled, true);
    assert.equal(w1.migrated, true);
    assert.equal(w1.wrote, true);
    assert.equal(selectKv.get('unified_studio_state'), undefined);
    const partRows = db.prepare(`SELECT part FROM ${KV_PARTS_TABLE} WHERE key = ?`).all('unified_studio_state');
    assert.ok(partRows.some((r) => r.part === 'actors.jean'));
    assert.ok(partRows.some((r) => r.part === 'actors.amber'));
    assert.ok(partRows.some((r) => r.part === 'meta'));

    // 3. Round-trip read equivalence + standalone worker read/fingerprint helpers.
    const readAfter = store.read('unified_studio_state', null, { selectKv });
    assert.deepEqual(readAfter, st0);
    const standalone = readKvPartsStandalone(db, 'unified_studio_state');
    assert.equal(standalone.hit, true);
    assert.deepEqual(standalone.value, st0);
    const fp1 = readKvPartsFingerprint(db, 'unified_studio_state');
    assert.ok(typeof fp1 === 'string' && fp1.startsWith('parts:'));

    // 4. Incremental write touches ONLY changed actor + changed field (amber untouched).
    const st1 = {
      ...st0,
      studioRev: 4,
      actors: {
        ...st0.actors,
        jean: { ...st0.actors.jean, memories: [...st0.actors.jean.memories, { id: 'm3', text: '雨' }] },
      },
    };
    const w2 = store.write('unified_studio_state', st1, {
      selectKv,
      selectKvShardKeys,
      selectKvShardRows,
      deleteKv,
    });
    assert.equal(w2.migrated, false);
    assert.equal(w2.upserts, 2, `expected only actors.jean + field.studioRev upserts, got ${w2.upserts}`);
    assert.equal(w2.deletes, 0);
    assert.deepEqual(store.read('unified_studio_state', null, { selectKv }), st1);

    // 5. Re-writing identical object reference performs 0 upserts.
    const w3 = store.write('unified_studio_state', st1, {
      selectKv,
      selectKvShardKeys,
      selectKvShardRows,
      deleteKv,
    });
    assert.equal(w3.upserts, 0);
    assert.equal(w3.wrote, false);

    // 6. Removing an actor deletes its part row cleanly.
    const st2 = {
      ...st1,
      studioRev: 5,
      actors: { jean: st1.actors.jean },
    };
    const w4 = store.write('unified_studio_state', st2, {
      selectKv,
      selectKvShardKeys,
      selectKvShardRows,
      deleteKv,
    });
    assert.equal(w4.deletes, 1);
    assert.deepEqual(store.read('unified_studio_state', null, { selectKv }), st2);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main-thread write benchmark: 7x5000 (~10MB) kv_parts life-tick write < 100ms (min-of-N)', (t) => {
  const dir = makeTempDir('p1_bench_');
  const db = new DatabaseSync(join(dir, 'bench.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE rp_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
    const selectKvShardRows = db.prepare('SELECT key, value FROM rp_kv WHERE key >= ? AND key < ?');
    const selectKvShardKeys = db.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?');
    const deleteKv = db.prepare('DELETE FROM rp_kv WHERE key = ?');
    const upsertKv = db.prepare(
      'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );

    const s0 = make7x5000State();
    const raw0 = JSON.stringify(s0);
    const payloadBytes = Buffer.byteLength(raw0, 'utf8');
    assert.ok(payloadBytes > 8 * 1024 * 1024, `expected ~10MB state, got ${payloadBytes}`);

    // Baseline: full JSON.stringify + shard write.
    const cache = createKvRawCache();
    writeKvWithGuard({
      key: 'unified_studio_state',
      raw: raw0,
      selectKv,
      selectKvShardRows,
      selectKvShardKeys,
      upsertKv,
      deleteKv,
      shardKeyPrefix,
      shardValue,
      thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
      chunkBytes: KV_SHARD_CHUNK_BYTES,
      cache,
    });
    const oldSamples = [];
    for (let i = 1; i <= 5; i += 1) {
      const next = {
        ...s0,
        studioRev: s0.studioRev + i,
        actors: {
          ...s0.actors,
          jean: {
            ...s0.actors.jean,
            memories: [...s0.actors.jean.memories, { id: `tick_${i}`, tick: 5000 + i, kind: 'event', text: `t${i}` }],
          },
        },
      };
      const t0 = performance.now();
      const raw = JSON.stringify(next);
      writeKvWithGuard({
        key: 'unified_studio_state',
        raw,
        selectKv,
        selectKvShardRows,
        selectKvShardKeys,
        upsertKv,
        deleteKv,
        shardKeyPrefix,
        shardValue,
        thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
        chunkBytes: KV_SHARD_CHUNK_BYTES,
        cache,
      });
      oldSamples.push(Number((performance.now() - t0).toFixed(2)));
    }

    // New path: rp_kv_parts incremental single-actor life-tick write.
    const parts = createKvPartsStore(db);
    parts.write('unified_studio_state', s0, { selectKv, selectKvShardKeys, selectKvShardRows, deleteKv });
    const newActorSamples = [];
    for (let i = 1; i <= 5; i += 1) {
      const next = {
        ...s0,
        studioRev: s0.studioRev + i,
        actors: {
          ...s0.actors,
          jean: {
            ...s0.actors.jean,
            memories: [...s0.actors.jean.memories, { id: `tick_${i}`, tick: 5000 + i, kind: 'event', text: `t${i}` }],
          },
        },
      };
      const t0 = performance.now();
      parts.write('unified_studio_state', next, { selectKv, selectKvShardKeys, selectKvShardRows, deleteKv });
      newActorSamples.push(Number((performance.now() - t0).toFixed(2)));
    }

    // Real lifeAction({ op: 'step' }) write cost on ~10MB state.
    const rp = createRpWorldState();
    let cur = lifeWorld(s0, rp);
    parts.write('unified_studio_state', cur, { selectKv, selectKvShardKeys, selectKvShardRows, deleteKv });
    const lifeStepSamples = [];
    for (let i = 1; i <= 5; i += 1) {
      const stepRes = lifeAction(cur, { op: 'step' }, { rp });
      assert.equal(stepRes.ok, true);
      const t0 = performance.now();
      parts.write('unified_studio_state', stepRes.state, { selectKv, selectKvShardKeys, selectKvShardRows, deleteKv });
      lifeStepSamples.push(Number((performance.now() - t0).toFixed(2)));
      cur = stepRes.state;
    }

    const oldMin = Math.min(...oldSamples);
    const newActorMin = Math.min(...newActorSamples);
    const lifeStepMin = Math.min(...lifeStepSamples);
    t.diagnostic(
      `bytes=${payloadBytes} oldMin=${oldMin}ms oldSamples=${JSON.stringify(oldSamples)} ` +
      `newActorMin=${newActorMin}ms newActorSamples=${JSON.stringify(newActorSamples)} ` +
      `lifeStepMin=${lifeStepMin}ms lifeStepSamples=${JSON.stringify(lifeStepSamples)}`,
    );
    assert.ok(newActorMin < 100, `expected 1-actor kv_parts min < 100ms, got ${newActorMin}ms`);
    assert.ok(lifeStepMin < 100, `expected real lifeAction step min < 100ms, got ${lifeStepMin}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('life idle gate defaults to disabled (0) and gate invariants hold', () => {
  assert.equal(DEFAULT_LIFE_IDLE_WINDOW_MS, 0);
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies || {}, {});
  const serverLines = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(/\r?\n/);
  if (serverLines.at(-1) === '') serverLines.pop();
  assert.ok(serverLines.length <= 1180, `server lines ${serverLines.length} > 1180`);
  for (const rel of [
    'src/infrastructure/health_service.mjs',
    'src/infrastructure/kv_parts_store.mjs',
    'test/p1-health-split-and-kv-parts.test.mjs',
  ]) {
    const lines = readFileSync(resolve(ROOT, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      assert.ok(lines[i].length <= 140, `${rel}:${i + 1} len ${lines[i].length} > 140`);
    }
  }
});
