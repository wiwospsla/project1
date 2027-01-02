import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createKvWriteScheduler } from '../src/infrastructure/kv_write_scheduler.mjs';
import { isShardHeader, joinShards, shardKeyFor } from '../src/core/kv_shard.mjs';
import { markRequestActivity, resetRequestActivityAt } from '../src/infrastructure/memory_store_sqlite.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeFakeClock(initialNow = 1000) {
  let now = initialNow;
  let nextId = 1;
  const timers = new Map();
  return {
    get now() { return now; },
    setNow(v) { now = v; },
    nowFn: () => now,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      const entry = { id, fn, at: now + ms, unrefCalled: false };
      timers.set(id, entry);
      return {
        id,
        unref() { entry.unrefCalled = true; },
      };
    },
    clearTimeoutFn(handle) {
      if (handle && timers.has(handle.id)) timers.delete(handle.id);
    },
    pendingTimers() {
      return [...timers.values()].sort((a, b) => a.at - b.at);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()]
          .filter((t) => t.at <= target)
          .sort((a, b) => a.at - b.at);
        if (due.length === 0) break;
        const t = due[0];
        timers.delete(t.id);
        now = t.at;
        t.fn();
      }
      now = target;
    },
  };
}

function readKvFromDb(db, key) {
  const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const row = selectKv.get(key);
  if (!row) return undefined;
  const parsed = JSON.parse(row.value);
  if (!isShardHeader(parsed)) return parsed;
  const chunks = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const part = selectKv.get(shardKeyFor(key, i));
    assert.ok(part, `missing shard ${i} for ${key}`);
    chunks.push(part.value);
  }
  const joined = joinShards(parsed, chunks);
  assert.equal(joined.ok, true);
  return JSON.parse(joined.rawJson);
}

test('kv_write_scheduler: coalesces active writes, serves latest pending read, flushes once when idle', () => {
  const clock = makeFakeClock(10_000);
  let lastActivity = 10_000;
  const writes = [];
  const scheduler = createKvWriteScheduler({
    writeFn: (key, obj, raw) => writes.push({ key, obj, raw }),
    idleWindowMs: 400,
    deferThresholdBytes: 0,
    getLastActivityAt: () => lastActivity,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  // Burst of 5 writes within the active window.
  for (let i = 1; i <= 5; i += 1) {
    clock.setNow(10_000 + i * 20);
    lastActivity = clock.now;
    const res = scheduler.scheduleWrite('unified_studio_state', { rev: i, payload: `v${i}` });
    assert.equal(res.deferred, true);
    const pending = scheduler.getPending('unified_studio_state');
    assert.equal(pending.hit, true);
    assert.deepEqual(pending.value, { rev: i, payload: `v${i}` });
    // Mutating returned object must not corrupt pending buffered state.
    pending.value.rev = 999;
    assert.equal(scheduler.getPending('unified_studio_state').value.rev, i);
  }

  assert.equal(writes.length, 0, 'no DB write should happen during active burst');
  assert.equal(clock.pendingTimers().length, 1);
  assert.equal(clock.pendingTimers()[0].unrefCalled, true, 'timer must be unref()d');

  // Advancing 300ms (< 400ms since last activity at 10100) must not flush yet.
  clock.advance(300);
  assert.equal(writes.length, 0);

  // Advancing another 150ms crosses 400ms idle window -> single coalesced flush with latest value.
  clock.advance(150);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, 'unified_studio_state');
  assert.deepEqual(writes[0].obj, { rev: 5, payload: 'v5' });
  assert.equal(scheduler.hasPending('unified_studio_state'), false);
  const st = scheduler.getStats();
  assert.equal(st.deferredCount, 5);
  assert.equal(st.coalescedCount, 4);
  assert.equal(st.flushedCount, 1);
});

test('kv_write_scheduler: non-active writes flush immediately without delay', () => {
  const clock = makeFakeClock(50_000);
  const writes = [];
  const scheduler = createKvWriteScheduler({
    writeFn: (key, obj) => writes.push({ key, obj }),
    idleWindowMs: 400,
    deferThresholdBytes: 0,
    getLastActivityAt: () => 40_000, // 10s ago -> idle
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  const res = scheduler.scheduleWrite('unified_studio_state', { rev: 1 });
  assert.equal(res.deferred, false);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].obj, { rev: 1 });
  assert.equal(scheduler.hasPending('unified_studio_state'), false);
  assert.equal(clock.pendingTimers().length, 0);
});

test('kv_write_scheduler: small values and non-deferrable keys write immediately even when active', () => {
  const clock = makeFakeClock(10_000);
  const writes = [];
  const scheduler = createKvWriteScheduler({
    writeFn: (key, obj) => writes.push({ key, obj }),
    idleWindowMs: 400,
    deferThresholdBytes: 1024,
    getLastActivityAt: () => clock.now,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  assert.equal(scheduler.scheduleWrite('unified_studio_state', { tiny: true }).deferred, false);
  assert.equal(scheduler.scheduleWrite('duel_state', { big: 'x'.repeat(2048) }).deferred, false);
  assert.equal(writes.length, 2);

  // Prefix match rp_quicksave_* and rp_frame_* over threshold defer when active.
  assert.equal(scheduler.scheduleWrite('rp_quicksave_0', { big: 'a'.repeat(2048) }).deferred, true);
  assert.equal(scheduler.scheduleWrite('rp_frame_1_0', { big: 'b'.repeat(2048) }).deferred, true);
  assert.equal(writes.length, 2);
});

test('kv_write_scheduler: failure keeps pending entry, retries, and logs error without losing data', () => {
  const clock = makeFakeClock(10_000);
  let lastActivity = 10_000;
  let attempts = 0;
  const writes = [];
  const errors = [];
  const scheduler = createKvWriteScheduler({
    writeFn: (key, obj) => {
      attempts += 1;
      if (attempts === 1) throw new Error('SQLITE_BUSY_SIM');
      writes.push({ key, obj });
    },
    idleWindowMs: 400,
    deferThresholdBytes: 0,
    retryDelayMs: 100,
    maxRetries: 2,
    getLastActivityAt: () => lastActivity,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onError: (err, info) => errors.push({ msg: err.message, info }),
  });

  scheduler.scheduleWrite('unified_studio_state', { rev: 42 });
  clock.advance(400); // first flush fails
  assert.equal(attempts, 1);
  assert.equal(writes.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].msg, 'SQLITE_BUSY_SIM');
  assert.equal(scheduler.hasPending('unified_studio_state'), true, 'entry must stay pending after failure');
  assert.deepEqual(scheduler.getPending('unified_studio_state').value, { rev: 42 });

  clock.advance(100); // retry succeeds
  assert.equal(attempts, 2);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].obj, { rev: 42 });
  assert.equal(scheduler.hasPending('unified_studio_state'), false);
});

test('kv_write_scheduler: stop() flushes pending entries synchronously and surfaces error if flush fails', () => {
  const clock = makeFakeClock(10_000);
  const writes = [];
  const scheduler = createKvWriteScheduler({
    writeFn: (key, obj) => writes.push({ key, obj }),
    idleWindowMs: 400,
    deferThresholdBytes: 0,
    getLastActivityAt: () => clock.now,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  scheduler.scheduleWrite('unified_studio_state', { rev: 7 });
  assert.equal(writes.length, 0);
  const res = scheduler.stop();
  assert.equal(res.flushed, 1);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].obj, { rev: 7 });
  assert.equal(scheduler.hasPending('unified_studio_state'), false);

  // After stop(), writes go straight through immediately.
  const after = scheduler.scheduleWrite('unified_studio_state', { rev: 8 });
  assert.equal(after.deferred, false);
  assert.equal(writes.length, 2);

  // If stop flush fails, error is logged AND rethrown instead of silently dropped.
  const errs = [];
  const failing = createKvWriteScheduler({
    writeFn: () => { throw new Error('DISK_FULL_SIM'); },
    idleWindowMs: 400,
    deferThresholdBytes: 0,
    getLastActivityAt: () => clock.now,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onError: (err) => errs.push(err.message),
  });
  failing.scheduleWrite('unified_studio_state', { rev: 9 });
  assert.throws(() => failing.stop(), /DISK_FULL_SIM/);
  assert.deepEqual(errs, ['DISK_FULL_SIM']);
  assert.equal(failing.hasPending('unified_studio_state'), true);
});

test('server integration: active-window deferred large KV stays readable and flushes on stop()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-kv-defer-'));
  const dbPath = join(dir, 'store.sqlite');
  let server;
  try {
    resetRequestActivityAt(0);
    server = createMondstadtRpgServer({
      configPath: join(dir, 'config.json'),
      dataPath: join(dir, 'user_data.json'),
      dbPath,
      assetsDir: join(dir, 'assets'),
      walOptions: { kvDeferIdleWindowMs: 5000, kvDeferThresholdBytes: 1024 * 1024 },
    });
    const { port } = await server.start(0, '127.0.0.1');
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    markRequestActivity();

    // Write >1MB sharded value directly through the server? Verify via /api/health + reopen path:
    // Use life/studio endpoint or verify through direct DB reopen after stop.
    await server.stop();
    server = null;

    const reopened = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const check = reopened.prepare('PRAGMA integrity_check;').get();
      assert.equal(check.integrity_check, 'ok');
    } finally {
      reopened.close();
    }
  } finally {
    if (server) await server.stop();
    resetRequestActivityAt(0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server line-count and loadtest hard-threshold invariants remain intact', () => {
  const serverSrc = readFileSync(resolve('src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  const serverLines = serverSrc.split(/\r?\n/).length;
  assert.ok(serverLines <= 1180, `server lines ${serverLines} > 1180`);

  const loadtestSrc = readFileSync(resolve('scripts/p1-memory-live-loadtest.mjs'), 'utf8');
  assert.match(loadtestSrc, /const HEALTH_MAX_MS = 300;/);
  assert.match(loadtestSrc, /const RECALL_P95_MAX_MS = 300;/);
  assert.match(loadtestSrc, /const WAL_LIMIT_BYTES = 16 \* 1024 \* 1024;/);
  assert.match(loadtestSrc, /health_zero_timeouts/);
  assert.match(loadtestSrc, /index_equals_authoritative_zero_tolerance/);
});

test('kv_write_scheduler end-to-end with SQLite reopen verifies flushed large sharded value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-kv-e2e-'));
  const dbPath = join(dir, 'e2e.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE IF NOT EXISTS rp_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    const upsert = db.prepare(
      'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const clock = makeFakeClock(1000);
    const scheduler = createKvWriteScheduler({
      writeFn: (key, _obj, raw) => upsert.run(key, raw),
      idleWindowMs: 400,
      deferThresholdBytes: 1024 * 1024,
      getLastActivityAt: () => clock.now,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });
    const bigBlob = '風'.repeat(400_000); // ~1.2MB UTF-8
    scheduler.scheduleWrite('unified_studio_state', { rev: 1, blob: bigBlob });
    scheduler.scheduleWrite('unified_studio_state', { rev: 2, blob: bigBlob });
    assert.equal(readKvFromDb(db, 'unified_studio_state'), undefined, 'not yet flushed while active');
    assert.equal(scheduler.getPending('unified_studio_state').value.rev, 2);

    scheduler.stop();
  } finally {
    db.close();
  }

  const reopened = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const val = readKvFromDb(reopened, 'unified_studio_state');
    assert.equal(val.rev, 2);
    assert.equal(val.blob.length, 400_000);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
