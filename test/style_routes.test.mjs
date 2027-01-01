import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = resolve(TEST_DIR, '..', 'src', 'ui', 'mondstadt_rpg_server.mjs');
const AUTHOR_AUTH = { observer: 'author' };

const SUBTLE_PACK = [
  {
    packId: 'builtin.narrative.subtle',
    packVersion: '1.0.0',
    enabled: true,
    params: {
      restraint: 80,
      action_ratio: 65,
      keep_silence: true,
      detail_focus: '人物动作',
    },
  },
];

const DIRECT_PACK = [
  {
    packId: 'builtin.narrative.direct',
    packVersion: '1.0.0',
    enabled: true,
    params: {
      clarity: 85,
      dialogue_density: '对白密集',
      explicit_intent: true,
      pacing: '紧凑',
    },
  },
];

function readKvSnapshot(db) {
  return db.prepare('SELECT key, value FROM rp_kv ORDER BY key').all().map((row) => ({
    key: row.key,
    value: row.value,
  }));
}

function getKvRaw(db, key) {
  const row = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : undefined;
}

function setKvRaw(db, key, value) {
  db.prepare(`
    INSERT INTO rp_kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, JSON.stringify(value));
}

async function withStyleServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-style-routes-'));
  const dbPath = join(dir, 'data', 'db.sqlite');
  const app = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app.json'),
    dataPath: join(dir, 'data', 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
  });
  let db = null;
  try {
    const { port } = await app.start(0, '127.0.0.1');
    db = new DatabaseSync(dbPath);
    const base = `http://127.0.0.1:${port}`;
    await fn({ base, db });
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error during test teardown.
      }
    }
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function postJson(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('W1-1 POST /api/style/apply keeps rp_undo_revision unchanged', async () => {
  await withStyleServer(async ({ base, db }) => {
    const sentinel = { rev: 7, marker: 'keep-undo-checkpoint' };
    setKvRaw(db, 'rp_undo_revision', sentinel);
    const before = getKvRaw(db, 'rp_undo_revision');
    assert.deepEqual(before, sentinel);

    const { status, data } = await postJson(base, '/api/style/apply', {
      projectId: 'default',
      scopeId: 'project:default',
      expectedRev: 0,
      packs: SUBTLE_PACK,
      reason: 'w1-undo-guard',
      authorization: AUTHOR_AUTH,
    });

    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.persisted, true);
    assert.equal(data.rev, 1);

    const after = getKvRaw(db, 'rp_undo_revision');
    assert.deepEqual(after, before);
  });
});

test('W1-2 repeated POST /api/style/apply with same expectedRev: first 200, second 409 STYLE_REV_CONFLICT', async () => {
  await withStyleServer(async ({ base, db }) => {
    const first = await postJson(base, '/api/style/apply', {
      projectId: 'default',
      scopeId: 'project:default',
      expectedRev: 0,
      packs: SUBTLE_PACK,
      reason: 'w1-cas-first',
      authorization: AUTHOR_AUTH,
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.ok, true);
    assert.equal(first.data.rev, 1);

    const second = await postJson(base, '/api/style/apply', {
      projectId: 'default',
      scopeId: 'project:default',
      expectedRev: 0,
      packs: DIRECT_PACK,
      reason: 'w1-cas-conflict',
      authorization: AUTHOR_AUTH,
    });
    assert.equal(second.status, 409);
    assert.equal(second.data.ok, false);
    assert.equal(second.data.code, 'STYLE_REV_CONFLICT');
    assert.equal(second.data.expectedRev, 0);
    assert.equal(second.data.actualRev, 1);

    const stored = getKvRaw(db, first.data.storageKey);
    assert.equal(stored.rev, 1);
    assert.equal(stored.packs[0].packId, 'builtin.narrative.subtle');
  });
});

test('W1-3 POST /api/style/apply without author authorization returns 403 and leaves KV unchanged', async () => {
  await withStyleServer(async ({ base, db }) => {
    const beforeKv = readKvSnapshot(db);

    const { status, data } = await postJson(base, '/api/style/apply', {
      projectId: 'default',
      scopeId: 'project:default',
      expectedRev: 0,
      packs: SUBTLE_PACK,
      reason: 'w1-no-auth',
    });

    const afterKv = readKvSnapshot(db);
    const kvChanged = JSON.stringify(afterKv) !== JSON.stringify(beforeKv);
    assert.equal(
      status,
      403,
      `expected 403 without author authorization, got ${status} (code=${data?.code}, kvChanged=${kvChanged})`,
    );
    assert.equal(data.ok, false);
    assert.deepEqual(afterKv, beforeKv);
  });
});

test('W1-4 read-only GET /api/style/packs and POST /api/style/plan perform zero KV writes', async () => {
  await withStyleServer(async ({ base, db }) => {
    const initialKv = readKvSnapshot(db);

    const packsRes = await fetch(`${base}/api/style/packs`);
    assert.equal(packsRes.status, 200);
    const packsData = await packsRes.json();
    assert.equal(packsData.ok, true);
    assert.ok(Array.isArray(packsData.packs) && packsData.packs.length > 0);
    assert.deepEqual(readKvSnapshot(db), initialKv);

    const plan = await postJson(base, '/api/style/plan', {
      projectId: 'default',
      scopeId: 'project:default',
      expectedRev: 0,
      packs: SUBTLE_PACK,
      reason: 'w1-readonly-plan',
    });
    assert.equal(plan.status, 200);
    assert.equal(plan.data.ok, true);
    assert.equal(plan.data.persisted, false);
    assert.equal(plan.data.dryRun, true);
    assert.deepEqual(readKvSnapshot(db), initialKv);
  });
});

test('W1-5 rpDomains in mondstadt_rpg_server.mjs excludes style_selection_v1', () => {
  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const match = serverSrc.match(/const\s+rpDomains\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  assert.ok(match, 'rpDomains Set definition must exist in mondstadt_rpg_server.mjs');
  const rpDomainsBody = match[1];
  assert.ok(
    !rpDomainsBody.includes('style_selection_v1'),
    'rpDomains must not contain style_selection_v1',
  );
});
