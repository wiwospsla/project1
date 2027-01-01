import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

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
