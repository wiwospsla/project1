import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { maybeAutoCheckpoint } from '../src/infrastructure/sqlite_ops.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'p1_wal_gov_'));
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('r7 wal governance: health exposes walBytes & walOverLimit, alerts without secrets, checkpoint shrinks WAL', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const savedKey = process.env.P1_LLM_API_KEY;
  const savedBase = process.env.P1_LLM_BASE_URL;
  const secret = 'sk-' + 'WAL-SECRET-NEVER-LOG-987654';
  process.env.P1_LLM_API_KEY = secret;
  process.env.P1_LLM_BASE_URL = 'http://127.0.0.1:1';
  const warnings = [];
  let intervalCallback = null;
  let clearedToken = null;
  const fakeToken = { unref() {} };

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      limitBytes: 16 * 1024,
      thresholdBytes: 1024 * 1024,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 60_000,
      onWarn: (msg) => warnings.push(String(msg)),
      setIntervalFn: (fn) => {
        intervalCallback = fn;
        return fakeToken;
      },
      clearIntervalFn: (tok) => {
        clearedToken = tok;
      },
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(typeof intervalCallback, 'function');

    // Write enough data via real routes so the WAL grows past the configured 16KB limit.
    const bigText = '风花节记录'.repeat(2400);
    for (let i = 0; i < 6; i += 1) {
      const r = await postJson(`${base}/api/festival/daily/event`, {
        t: i,
        kind: 'note',
        label: `wal_${i}`,
        detail: bigText,
      });
      assert.equal(r.status, 200);
    }

    const beforeRes = await fetch(`${base}/api/health`);
    const beforeText = await beforeRes.text();
    assert.equal(beforeRes.status, 200);
    assert.ok(!beforeText.includes(secret));
    const before = JSON.parse(beforeText);

    // Existing /api/health fields must remain intact.
    assert.equal(before.ok, true);
    assert.equal(typeof before.version, 'string');
    assert.equal(typeof before.uptimeSec, 'number');
    assert.equal(before.nodeVersion, process.version);
    assert.equal(before.pid, process.pid);
    assert.equal(before.db.path, dbPath);
    assert.equal(before.db.integrity, 'ok');
    assert.equal(typeof before.db.tables, 'number');
    assert.equal(before.db.walAutocheckpoint, 200);
    assert.equal(typeof before.db.autoCheckpointRan, 'boolean');
    assert.equal(before.llm.configured, true);
    assert.equal(typeof before.routes.safeMode, 'boolean');
    assert.equal(typeof before.backupsCount, 'number');

    // New WAL governance fields.
    assert.equal(typeof before.db.walBytes, 'number');
    assert.ok(before.db.walBytes > 16 * 1024, `expected walBytes > 16KB, got ${before.db.walBytes}`);
    assert.equal(before.db.walOverLimit, true);
    assert.ok(warnings.length >= 1, 'expected WAL alert warning log');
    assert.ok(warnings.every((w) => !w.includes(secret)), 'warning must not leak API key');
    assert.match(warnings[0], /WAL_ALERT/);

    // Trigger checkpoint via ops endpoint and verify WAL shrinks (or truncates to 0).
    const cp = await postJson(`${base}/api/ops/checkpoint`, {});
    assert.equal(cp.status, 200);
    assert.equal(cp.json.ok, true);

    const after = await (await fetch(`${base}/api/health`)).json();
    assert.equal(typeof after.db.walBytes, 'number');
    assert.ok(
      after.db.walBytes < before.db.walBytes || after.db.walBytes === 0,
      `expected WAL to shrink after checkpoint: before=${before.db.walBytes} after=${after.db.walBytes}`,
    );
    assert.equal(after.db.walOverLimit, false);
  } finally {
    await server.stop();
    assert.equal(clearedToken, fakeToken, 'server.stop() must clear WAL checkpoint interval');
    if (savedKey === undefined) delete process.env.P1_LLM_API_KEY; else process.env.P1_LLM_API_KEY = savedKey;
    if (savedBase === undefined) delete process.env.P1_LLM_BASE_URL; else process.env.P1_LLM_BASE_URL = savedBase;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('r7 wal governance: periodic interval callback runs TRUNCATE checkpoint when above threshold', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  let intervalCallback = null;
  let cleared = false;
  let unrefCalled = false;
  const fakeToken = { unref() { unrefCalled = true; } };

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      limitBytes: 1024 * 1024,
      thresholdBytes: 4096,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 30_000,
      onWarn: () => {},
      setIntervalFn: (fn) => {
        intervalCallback = fn;
        return fakeToken;
      },
      clearIntervalFn: (tok) => {
        if (tok === fakeToken) cleared = true;
      },
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(unrefCalled, true);
    assert.equal(typeof intervalCallback, 'function');

    const bigText = '蒙德广场日志'.repeat(1600);
    for (let i = 0; i < 4; i += 1) {
      const r = await postJson(`${base}/api/festival/daily/event`, {
        t: i,
        kind: 'note',
        label: `periodic_${i}`,
        detail: bigText,
      });
      assert.equal(r.status, 200);
    }

    const beforeBytes = statSync(`${dbPath}-wal`).size;
    assert.ok(beforeBytes > 4096, `expected WAL > 4096 before periodic checkpoint, got ${beforeBytes}`);

    intervalCallback();

    const afterHealth = await (await fetch(`${base}/api/health`)).json();
    assert.ok(
      afterHealth.db.walBytes < beforeBytes || afterHealth.db.walBytes === 0,
      `expected periodic checkpoint to shrink WAL: before=${beforeBytes} after=${afterHealth.db.walBytes}`,
    );
    assert.equal(afterHealth.db.walOverLimit, false);
  } finally {
    await server.stop();
    assert.equal(cleared, true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('r7 wal governance: startup retry backs off on busy and stops once WAL shrinks', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const timers = [];
  const clearedTimeouts = [];
  const calls = [];
  const fakeInterval = { unref() {} };
  let attempt = 0;

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      limitBytes: 16 * 1024,
      thresholdBytes: 4096,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 60_000,
      startupRetryMax: 5,
      startupRetryBaseMs: 250,
      onWarn: () => {},
      setIntervalFn: () => fakeInterval,
      clearIntervalFn: () => {},
      setTimeoutFn: (fn, delay) => {
        const tok = { id: timers.length + 1, delay, fn, unrefCalled: false, unref() { this.unrefCalled = true; } };
        timers.push(tok);
        return tok;
      },
      clearTimeoutFn: (tok) => {
        clearedTimeouts.push(tok);
      },
      autoCheckpointFn: (db, path, opts) => {
        attempt += 1;
        calls.push({ attempt, mode: opts.mode });
        if (attempt <= 2) {
          return {
            ok: false,
            ran: true,
            walBytesBefore: 65536,
            walBytesAfter: 65536,
            checkpoint: { ok: false, busy: 1, log: 10, checkpointed: 0, error: 'BUSY' },
          };
        }
        return maybeAutoCheckpoint(db, path, { thresholdBytes: 0, mode: opts.mode });
      },
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(attempt, 1, 'startup checkpoint should run immediately');
    assert.equal(calls[0].mode, 'TRUNCATE');
    assert.equal(timers.length, 1, 'first busy result should schedule retry #1');
    assert.equal(timers[0].delay, 250);
    assert.equal(timers[0].unrefCalled, true);

    timers[0].fn();
    assert.equal(attempt, 2);
    assert.equal(timers.length, 2, 'second busy result should schedule retry #2');
    assert.equal(timers[1].delay, 500, 'retry delay should increase');
    assert.equal(timers[1].unrefCalled, true);

    timers[1].fn();
    assert.equal(attempt, 3);
    assert.equal(timers.length, 2, 'success should stop further retries');

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.db.autoCheckpointRan, true);
    assert.equal(health.db.walBytes, 0);
    assert.equal(health.db.walOverLimit, false);
  } finally {
    await server.stop();
    assert.equal(clearedTimeouts.length, 0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('r7 wal governance: pending retry timer is cleared on server.stop and bounded by max', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const timers = [];
  const clearedTimeouts = [];
  let attempts = 0;

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      limitBytes: 16 * 1024,
      thresholdBytes: 4096,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 60_000,
      startupRetryMax: 2,
      startupRetryBaseMs: 100,
      onWarn: () => {},
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
      setTimeoutFn: (fn, delay) => {
        const tok = { delay, fn, unrefCalled: false, unref() { this.unrefCalled = true; } };
        timers.push(tok);
        return tok;
      },
      clearTimeoutFn: (tok) => {
        clearedTimeouts.push(tok);
      },
      autoCheckpointFn: () => {
        attempts += 1;
        return {
          ok: false,
          ran: true,
          walBytesBefore: 32768,
          walBytesAfter: 32768,
          checkpoint: { ok: false, busy: 1, log: 4, checkpointed: 0, error: 'BUSY' },
        };
      },
    },
  });
  await server.start(0);
  try {
    assert.equal(attempts, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].unrefCalled, true);

    await server.stop();
    assert.deepEqual(clearedTimeouts, [timers[0]], 'server.stop() must clear pending retry timer');

    // Firing the stale timer callback after stop must not run checkpoint again.
    timers[0].fn();
    assert.equal(attempts, 1);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify retry cap stops scheduling after startupRetryMax retries.
  const dir2 = makeTempDir();
  const timers2 = [];
  let attempts2 = 0;
  const server2 = createMondstadtRpgServer({
    configPath: join(dir2, 'config.json'),
    dataPath: join(dir2, 'user.json'),
    dbPath: join(dir2, 'rp.sqlite'),
    assetsDir: join(dir2, 'assets'),
    walOptions: {
      limitBytes: 16 * 1024,
      thresholdBytes: 4096,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 60_000,
      startupRetryMax: 2,
      startupRetryBaseMs: 50,
      onWarn: () => {},
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
      setTimeoutFn: (fn, delay) => {
        const tok = { delay, fn, unref() {} };
        timers2.push(tok);
        return tok;
      },
      clearTimeoutFn: () => {},
      autoCheckpointFn: () => {
        attempts2 += 1;
        return {
          ok: false,
          ran: true,
          walBytesBefore: 32768,
          walBytesAfter: 32768,
          checkpoint: { ok: false, busy: 1, log: 4, checkpointed: 0, error: 'BUSY' },
        };
      },
    },
  });
  try {
    timers2[0].fn();
    timers2[1].fn();
    assert.equal(attempts2, 3, '1 startup + 2 retries');
    assert.equal(timers2.length, 2, 'must not schedule past startupRetryMax');
  } finally {
    await server2.stop();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('r7 wal governance: /api/health fallback tries TRUNCATE when over limit and survives errors', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  let cpCalls = 0;
  let shouldThrow = true;

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      limitBytes: 16 * 1024,
      thresholdBytes: 4096,
      checkpointEveryWrites: 10_000,
      checkpointIntervalMs: 60_000,
      startupRetryMax: 0,
      healthRetryCooldownMs: 0,
      onWarn: () => {},
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
      autoCheckpointFn: (_db, _path, opts) => {
        cpCalls += 1;
        assert.equal(opts.mode, 'TRUNCATE');
        if (shouldThrow) throw new Error('LOCKED');
        return {
          ok: true,
          ran: true,
          walBytesBefore: 32768,
          walBytesAfter: 0,
          checkpoint: { ok: true, busy: 0, log: 5, checkpointed: 5, error: null },
        };
      },
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const bigText = '健康检查兜底'.repeat(2400);
    for (let i = 0; i < 6; i += 1) {
      const r = await postJson(`${base}/api/festival/daily/event`, {
        t: i,
        kind: 'note',
        label: `hf_${i}`,
        detail: bigText,
      });
      assert.equal(r.status, 200);
    }

    const callsBefore = cpCalls;
    const res1 = await fetch(`${base}/api/health`);
    assert.equal(res1.status, 200);
    const h1 = await res1.json();
    assert.equal(h1.ok, true);
    assert.equal(h1.db.walOverLimit, true);
    assert.equal(typeof h1.db.walBytes, 'number');
    assert.equal(typeof h1.db.autoCheckpointRan, 'boolean');
    assert.equal(cpCalls, callsBefore + 1, 'health should trigger fallback checkpoint');

    shouldThrow = false;
    const res2 = await fetch(`${base}/api/health`);
    assert.equal(res2.status, 200);
    assert.equal(cpCalls, callsBefore + 2);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
