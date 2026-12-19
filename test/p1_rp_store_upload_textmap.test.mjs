// P1 Stage test: verifies 5-dim text mapping changes projection text without changing stateHash,
// SQLite WAL layered storage (config/data/assets), and local asset upload + slot binding API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDuelState,
  ENEMY_INTENTS,
  PLAYER_ACTIONS,
  stepDuelTurn,
  projectDuelTheater,
} from '../src/core/duel_layer_b.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('TM-5D changing all 5 text mapping dims updates projection output while stateHash stays identical', () => {
  const s0 = createDuelState({ seed: 42, enemyIntent: ENEMY_INTENTS.CHARGE, playerFocus: 2 });
  const r = stepDuelTurn(s0, { action: PLAYER_ACTIONS.INTERRUPT, wager: 1 });
  assert.equal(r.ok, true);

  const terse = projectDuelTheater(r.settlement, {
    textMapping: { pov: 'first_person', causalLayer: 'hidden', detailLevel: 'terse', memoryWindow: 1, focusFilter: 'damage' },
  });
  const rich = projectDuelTheater(r.settlement, {
    textMapping: { pov: 'tactical', causalLayer: 'full', detailLevel: 'rich', memoryWindow: 5, focusFilter: 'intent' },
  });
  const res = projectDuelTheater(r.settlement, {
    textMapping: { pov: 'observer', causalLayer: 'summary', detailLevel: 'normal', memoryWindow: 3, focusFilter: 'resource' },
  });

  assert.equal(terse.stateHash, r.settlement.stateHash);
  assert.equal(rich.stateHash, r.settlement.stateHash);
  assert.equal(res.stateHash, r.settlement.stateHash);
  assert.notEqual(terse.line, rich.line, 'text mapping must change projected line');
  assert.equal(terse.causalTrace, null, 'causalLayer=hidden hides causalTrace');
  assert.ok(rich.causalTrace !== null, 'causalLayer=full exposes causalTrace');
  assert.notEqual(res.line, terse.line, 'focusFilter changes projected text');
});

test('RP-STORE-UPLOAD SQLite WAL layered storage, duel API, asset upload & slot binding, and restart persistence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-rp-store-'));
  const configPath = path.join(tmp, 'config', 'app_config.json');
  const dataPath = path.join(tmp, 'data', 'user_data.json');
  const dbPath = path.join(tmp, 'data', 'rp_store.sqlite');
  const assetsDir = path.join(tmp, 'assets');
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

  const srv1 = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // 1. Upload local asset into assets/ and bind it to background slot
    const up = await (await fetch(`${base}/api/assets/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slot: 'bg', filename: 'tavern_test.png', mime: 'image/png', dataBase64: pngBase64 }),
    })).json();
    assert.equal(up.ok, true, 'asset upload must succeed');
    assert.ok(up.assetId && up.url.startsWith('/assets/'));
    const assetFetch = await fetch(`${base}${up.url}`);
    assert.equal(assetFetch.status, 200);

    // 2. Reject invalid upload MIME or path traversal
    const badMime = await fetch(`${base}/api/assets/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slot: 'bg', filename: 'evil.html', mime: 'text/html',
        dataBase64: Buffer.from('<script>').toString('base64'),
      }),
    });
    assert.equal(badMime.status, 400);

    // 3. Duel turn via HTTP updates SQLite WAL & returns frozen settlement + theater projection
    const duel1 = await (await fetch(`${base}/api/duel/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'GUARD', wager: 0 }),
    })).json();
    assert.equal(duel1.ok, true);
    assert.equal(duel1.duel.turn, 1);
    assert.ok(duel1.settlement.stateHash);

    // 4. Update 5-dim text mapping without changing duel stateHash
    const cfg = await (await fetch(`${base}/api/text-mapping`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pov: 'first_person', causalLayer: 'full', detailLevel: 'rich', memoryWindow: 4, focusFilter: 'damage' }),
    })).json();
    assert.equal(cfg.ok, true);
    const snap1 = await (await fetch(`${base}/snapshot`)).json();
    assert.equal(snap1.duel.stateHash, duel1.settlement.stateHash, 'text mapping never alters duel stateHash');
    assert.equal(snap1.assets.slots.bg.assetId, up.assetId);
    assert.equal(fs.existsSync(dbPath), true, 'SQLite DB file must exist');
  } finally {
    await srv1.stop();
  }

  // 5. Restart server on same config/data/assets -> state, textMapping, and asset binding persist!
  const srv2 = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
  try {
    const { port } = await srv2.start(0);
    const snap2 = await (await fetch(`http://127.0.0.1:${port}/snapshot`)).json();
    assert.equal(snap2.duel.turn, 1, 'duel turn persisted across SQLite WAL restart');
    assert.equal(snap2.textMapping.pov, 'first_person', 'textMapping persisted across restart');
    assert.ok(snap2.assets.slots.bg?.assetId, 'asset slot binding persisted across restart');
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
