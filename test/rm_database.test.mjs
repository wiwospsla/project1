// test/rm_database.test.mjs - RPG Maker MZ-style Visual Database pure core + HTTP persistence tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WINDOW_SKINS, buildDatabaseFromRp, applyDatabasePatch } from '../src/core/rm_database.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('RMDB-1 builds & patches actors/maps/items/switches/variables/lorebook/skin immutably', () => {
  assert.equal(WINDOW_SKINS.length, 4);
  const db0 = buildDatabaseFromRp({
    rpState: {
      companion: 'Technoblade', scene: 'snow_cabin',
      inventory: ['红斗篷'], switches: { retired: true }, variables: { trust: 70 },
      relationships: { techno: { name: 'Technoblade', trust: 70, mood: '冷静' } },
      lorebook: [{ id: 'l1', keys: ['辛迪加'], content: '自由互助' }],
    },
    locations: [{ id: 'snow_cabin', name: '北境雪屋', desc: '壁炉' }],
  });
  assert.equal(db0.schema, 'p1.rm_database.v1');
  assert.equal(db0.skin, 'gilded');
  const s1 = applyDatabasePatch({ companion: 'Technoblade', scene: 'snow_cabin' }, {
    section: 'actors', items: [{ id: 'philza', name: 'Philza', trust: 88, mood: '沉稳' }],
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.rpState.relationships.philza.trust, 88);
  const s2 = applyDatabasePatch(s1.rpState, { section: 'skin', skin: 'parchment' });
  assert.equal(s2.skin, 'parchment');
  assert.equal(applyDatabasePatch({}, { section: 'unknown' }).ok, false);
});

test('RMDB-2 GET /api/database and POST /api/database/save persist visual edits live', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-rmdb-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const d0 = await (await fetch(`${base}/api/database`)).json();
    assert.equal(d0.ok, true);
    assert.ok(d0.database.actors.length >= 1);

    const saved = await (await fetch(`${base}/api/database/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ section: 'items', items: [{ name: '附魔土豆' }, { name: '猪灵王冠' }] }),
    })).json();
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.state.inventory, ['附魔土豆', '猪灵王冠']);

    const sk = await (await fetch(`${base}/api/database/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ section: 'skin', skin: 'jade' }),
    })).json();
    assert.equal(sk.ok, true);
    assert.equal(sk.database.skin, 'jade');

    const d1 = await (await fetch(`${base}/api/database`)).json();
    assert.equal(d1.database.skin, 'jade');
    assert.ok(d1.database.items.some((it) => it.name === '附魔土豆'));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
