// RED test: ensures P1 Windblume 66RPG CSS actually styles all festival HTML sections
// with zero dead duel/combat selectors, AND verifies director witnessThreshold config API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('FEST-CSS Windblume stylesheet covers festival theater classes and removes dead duel selectors', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'static', 'mondstadt_rpg.css'), 'utf8');
  for (const sel of [
    '.festival-stage',
    '.festival-strip',
    '.festival-command-bar',
    '.invite-list',
    '.invite-card',
    '.poem-bar',
    '.director-panel',
    '.director-header',
  ]) {
    assert.ok(css.includes(sel), `mondstadt_rpg.css must style ${sel}`);
  }
  assert.equal(/#duel-command-bar|\.wager-|#btn-strike|#btn-guard|#btn-interrupt/i.test(css), false,
    'dead duel/combat CSS selectors must be removed');
  assert.equal(/https?:\/\//i.test(css), false, 'no external URLs in CSS');
  assert.equal(/range/i.test(css), false, 'no range slider styles in CSS');
  for (const [i, line] of css.split(/\r?\n/).entries()) {
    assert.ok([...line].length <= 140, `mondstadt_rpg.css:${i + 1} exceeds 140 chars`);
  }
});

test('FEST-CONFIG director can tune witnessThreshold via /api/festival/config and persist across restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-fest-cfg-'));
  const cfg = {
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  };
  const srv1 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Invalid witnessThreshold (< 1 or non-integer) fails closed
    const bad = await fetch(`${base}/api/festival/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ witnessThreshold: 0 }),
    });
    assert.equal(bad.status, 400);

    // Valid update sets threshold to 1 -> single witness freezes event ACCEPTED_BY_WIND
    const okCfg = await (await fetch(`${base}/api/festival/config`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ witnessThreshold: 1 }),
    })).json();
    assert.equal(okCfg.ok, true);
    assert.equal(okCfg.config.witnessThreshold, 1);

    const wit = await (await fetch(`${base}/api/festival/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'w-1', actorId: 'actor_b', type: 'WITNESS_EVENT', targetRef: 'inv_morning_poem' }),
    })).json();
    assert.equal(wit.ok, true);
    assert.ok(wit.settlement.addedFacts.some((f) => f.kind === 'WITNESS_FROZEN' && f.status === 'ACCEPTED_BY_WIND'),
      'witnessThreshold=1 must freeze on first witness');
  } finally {
    await srv1.stop();
  }

  // Restart -> witnessThreshold=1 persisted
  const srv2 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv2.start(0);
    const snap = await (await fetch(`http://127.0.0.1:${port}/api/festival/state?viewerId=player`)).json();
    assert.equal(snap.ok, true);
    assert.equal(snap.config?.witnessThreshold, 1);
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
