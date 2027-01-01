import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'p1_kv_budget_'));
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('r8 kv size budget: oversized KV populates db.kvOversized and warns without value content', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const warnings = [];
  const secretValue = 'SECRET_PAYLOAD_DO_NOT_LEAK_7749_' + '风花'.repeat(400);
  const expectedKey = 'festival_state';

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      kvWarnBytes: 1024,
      onWarn: (msg) => warnings.push(String(msg)),
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = await postJson(`${base}/api/festival/txt-draft/confirm`, {
      proposal: {
        inviteId: 'inv_kv_budget_1',
        title: 'kv_budget_test',
        slot: 'morning',
        rumor: 'rumor_safe',
        quote: secretValue,
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.ok(!healthText.includes(secretValue), '/api/health must not leak KV value');
    assert.ok(!healthText.includes('SECRET_PAYLOAD_DO_NOT_LEAK_7749'), '/api/health must not leak secret marker');
    const health = JSON.parse(healthText);

    // Existing /api/health fields must remain intact.
    assert.equal(health.ok, true);
    assert.equal(typeof health.version, 'string');
    assert.equal(typeof health.uptimeSec, 'number');
    assert.equal(health.nodeVersion, process.version);
    assert.equal(health.pid, process.pid);
    assert.equal(health.db.path, dbPath);
    assert.equal(health.db.integrity, 'ok');
    assert.equal(typeof health.db.walBytes, 'number');
    assert.equal(typeof health.db.walOverLimit, 'boolean');
    assert.equal(typeof health.db.tables, 'number');
    assert.equal(health.db.walAutocheckpoint, 200);
    assert.equal(typeof health.db.autoCheckpointRan, 'boolean');
    assert.equal(typeof health.llm.configured, 'boolean');
    assert.equal(typeof health.routes.safeMode, 'boolean');
    assert.equal(typeof health.backupsCount, 'number');

    // New kvOversized field.
    assert.ok(Array.isArray(health.db.kvOversized));
    assert.ok(health.db.kvOversized.length <= 5);
    const entry = health.db.kvOversized.find((item) => item.key === expectedKey);
    assert.ok(entry, `expected ${expectedKey} in kvOversized, got ${JSON.stringify(health.db.kvOversized)}`);
    assert.ok(entry.bytes > Buffer.byteLength(secretValue, 'utf8'));
    assert.ok(entry.bytes > 1024);

    // Verify exact serialized byte count against SQLite row.
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = checkDb.prepare('SELECT value FROM rp_kv WHERE key = ?').get(expectedKey);
      assert.ok(row && typeof row.value === 'string');
      assert.equal(entry.bytes, Buffer.byteLength(row.value, 'utf8'));
    } finally {
      checkDb.close();
    }

    // Warning must fire and contain no value content.
    const kvWarnings = warnings.filter((w) => w.includes('[KV_SIZE_ALERT]'));
    assert.ok(kvWarnings.length >= 1, 'expected [KV_SIZE_ALERT] warning');
    assert.ok(kvWarnings.every((w) => w.includes(`key=${expectedKey}`)));
    assert.ok(kvWarnings.every((w) => !w.includes('SECRET_PAYLOAD_DO_NOT_LEAK_7749')));
    assert.ok(kvWarnings.every((w) => !w.includes('风花')));
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('r8 kv size budget: small KV does not trigger alert or appear in kvOversized', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const warnings = [];

  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      kvWarnBytes: 1024 * 1024,
      onWarn: (msg) => warnings.push(String(msg)),
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
    },
  });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = await postJson(`${base}/api/festival/txt-draft/confirm`, {
      proposal: {
        inviteId: 'inv_small_1',
        title: 'small_test',
        slot: 'morning',
        rumor: 'small_rumor',
        quote: 'small_ok',
      },
    });
    assert.equal(r.status, 200);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.deepEqual(health.db.kvOversized, []);
    assert.equal(warnings.filter((w) => w.includes('[KV_SIZE_ALERT]')).length, 0);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
