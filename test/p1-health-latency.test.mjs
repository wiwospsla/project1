import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { runQuickCheckReadOnly } from '../src/infrastructure/sqlite_integrity_worker.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'p1_health_lat_'));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('health latency: initial /api/health reports db.integrity === ok for file and :memory: DBs', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const serverFile = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
  });
  const serverMem = createMondstadtRpgServer({
    configPath: join(dir, 'config_mem.json'),
    dataPath: join(dir, 'user_mem.json'),
    dbPath: ':memory:',
    assetsDir: join(dir, 'assets_mem'),
  });

  try {
    const fAddr = await serverFile.start(0);
    const mAddr = await serverMem.start(0);

    const fHealth = await (await fetch(`http://127.0.0.1:${fAddr.port}/api/health`)).json();
    assert.equal(fHealth.ok, true);
    assert.equal(fHealth.db.integrity, 'ok');
    assert.equal(typeof fHealth.db.tables, 'number');
    assert.ok(fHealth.db.tables > 0);
    assert.equal(fHealth.db.walAutocheckpoint, 200);

    const mHealth = await (await fetch(`http://127.0.0.1:${mAddr.port}/api/health`)).json();
    assert.equal(mHealth.ok, true);
    assert.equal(mHealth.db.integrity, 'ok');
    assert.equal(mHealth.db.walBytes, 0);
    assert.equal(mHealth.db.walOverLimit, false);

    // Direct read-only worker helper returns ok on the same file DB.
    const direct = runQuickCheckReadOnly(dbPath);
    assert.equal(direct.ok, true);
    assert.equal(direct.integrity, 'ok');
    assert.equal(typeof direct.tables, 'number');
    assert.ok(direct.tables > 0);
  } finally {
    await serverFile.stop();
    await serverMem.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health latency: 10 consecutive /api/health calls stay under 300ms during slow background check', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  let runnerCalls = 0;
  let resolveSlow = null;
  let clearedToken = null;
  let intervalCallback = null;
  let unrefCalled = false;
  const fakeToken = { unref() { unrefCalled = true; } };

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    healthCheckOptions: {
      intervalMs: 200,
      setIntervalFn: (fn) => {
        intervalCallback = fn;
        return fakeToken;
      },
      clearIntervalFn: (tok) => {
        clearedToken = tok;
      },
      runnerFn: async () => {
        runnerCalls += 1;
        await new Promise((resolve) => {
          resolveSlow = resolve;
          setTimeout(resolve, 600);
        });
        return { integrity: 'ok', tables: 99 };
      },
    },
  });

  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(unrefCalled, true, 'health check timer must be unref()');
    assert.equal(typeof intervalCallback, 'function');

    // Trigger an in-flight slow background integrity check.
    intervalCallback();

    const latencies = [];
    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now();
      const res = await fetch(`${base}/api/health`);
      const body = await res.json();
      const dt = performance.now() - t0;
      latencies.push(Math.round(dt * 100) / 100);
      assert.equal(res.status, 200);
      assert.equal(body.db.integrity, 'ok');
      assert.ok(dt < 300, `probe #${i + 1} took ${dt.toFixed(1)}ms (>= 300ms)`);
    }
    const maxMs = Math.max(...latencies);
    assert.ok(maxMs < 300, `expected max latency < 300ms, got ${maxMs}ms (${latencies.join(', ')})`);
    assert.equal(runnerCalls, 1, 'overlapping interval ticks must not pile up concurrent checks');
  } finally {
    if (typeof resolveSlow === 'function') resolveSlow();
    await server.stop();
    assert.equal(clearedToken, fakeToken, 'server.stop() must clear health check interval');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health latency: background refresh updates cached db.integrity and stop() clears timer/worker', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  let phase = 'ok';
  let runs = 0;
  let cleared = false;

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    healthCheckOptions: {
      intervalMs: 40,
      setIntervalFn: (fn, ms) => {
        const tok = setInterval(fn, ms);
        return tok;
      },
      clearIntervalFn: (tok) => {
        cleared = true;
        clearInterval(tok);
      },
      runnerFn: async () => {
        runs += 1;
        await sleep(15);
        return { integrity: phase === 'corrupt' ? 'row 1 missing from index' : 'ok', tables: 7 };
      },
    },
  });

  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const h0 = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h0.db.integrity, 'ok');

    phase = 'corrupt';
    const deadline = Date.now() + 2000;
    let updated = h0;
    while (Date.now() < deadline) {
      await sleep(30);
      updated = await (await fetch(`${base}/api/health`)).json();
      if (updated.db.integrity !== 'ok') break;
    }
    assert.equal(updated.db.integrity, 'row 1 missing from index');
    assert.equal(updated.ok, false);
    assert.ok(runs >= 1);

    await server.stop();
    assert.equal(cleared, true, 'stop() must clear periodic timer');
    const runsAfterStop = runs;
    await sleep(120);
    assert.equal(runs, runsAfterStop, 'no further background checks should run after stop()');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health latency: real worker_threads refresh completes and cleans up without hanging', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  let trigger = null;
  let cleared = false;
  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    healthCheckOptions: {
      intervalMs: 10_000,
      setIntervalFn: (fn) => { trigger = fn; return { unref() {} }; },
      clearIntervalFn: () => { cleared = true; },
    },
  });

  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(typeof trigger, 'function');
    trigger();
    const t0 = performance.now();
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    const dt = performance.now() - t0;
    assert.equal(res.status, 200);
    assert.equal(body.db.integrity, 'ok');
    assert.ok(dt < 300, `health during worker refresh took ${dt.toFixed(1)}ms`);
    await sleep(250);
    const after = await (await fetch(`${base}/api/health`)).json();
    assert.equal(after.db.integrity, 'ok');
  } finally {
    await server.stop();
    assert.equal(cleared, true);
    rmSync(dir, { recursive: true, force: true });
  }
});
