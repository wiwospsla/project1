// RED test for P1 /api/director/* HTTP + SQLite WAL persistence:
// Bridges emergence bubbles -> pending Storylet offers (accept/decline/defer)
// + Stag Hunt cooperative float-building minigame + negation-safe proposition chain (Z9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('DIR-HTTP-WAL /api/director/* syncs bubbles, runs Stag Hunt with belief persistence, and rejects negation as promise', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-dir-http-'));
  const cfg = {
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  };

  let trustAfterBroken = 0;
  const srv1 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Advance emergence so bubbles exist, then sync them into director pendingOffers
    await fetch(`${base}/api/emergence/step`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticks: 10 }),
    });
    const synced = await (await fetch(`${base}/api/director/sync`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(synced.ok, true);
    assert.ok(Object.keys(synced.director.pendingOffers).length >= 1, 'bubbles must compile into pending offers');

    const offerRes = await (await fetch(`${base}/api/director/offer`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(offerRes.ok, true);
    assert.ok(offerRes.offer?.eventId);

    // Defer offer keeps it queued
    const deferRes = await (await fetch(`${base}/api/director/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ eventId: offerRes.offer.eventId, choice: 'defer' }),
    })).json();
    assert.equal(deferRes.ok, true);
    assert.equal(deferRes.director.pendingOffers[offerRes.offer.eventId].status, 'queued');

    // Z9: Negation sentence MUST NOT auto-confirm promise
    const propRes = await (await fetch(`${base}/api/director/proposition`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawText: '我没答应合作', facts: { promised: false, present: true, materialsReady: true } }),
    })).json();
    assert.equal(propRes.ok, true);
    assert.equal(propRes.candidate.polarity, 'negated');
    assert.equal(propRes.candidate.confirmed, false);
    assert.equal(propRes.evaluation.canBuildFloat, false);

    // Play a Stag Hunt cooperative float-building round with solo betrayal -> trust drops < 0.5
    const shRes = await (await fetch(`${base}/api/director/stag-hunt`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerAction: 'cooperate', partnerAction: 'solo', outcome: 'promise_broken' }),
    })).json();
    assert.equal(shRes.ok, true);
    assert.deepEqual(shRes.round, { playerPayoff: 0, partnerPayoff: 2 });
    assert.ok(shRes.trustBelief < 0.5);
    trustAfterBroken = shRes.trustBelief;
  } finally {
    await srv1.stop();
  }

  // Restart server -> trust belief & pending offers persisted in SQLite WAL!
  const srv2 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv2.start(0);
    const st = await (await fetch(`http://127.0.0.1:${port}/api/director/state`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.trustBelief, trustAfterBroken, 'trustBelief must survive server restart');
    assert.ok(Object.keys(st.director.pendingOffers).length >= 1, 'pendingOffers must survive restart');
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
