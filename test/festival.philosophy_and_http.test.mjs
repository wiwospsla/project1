// P1 Windblume Festival Stage 2 RED test:
// 1. Per-actor natural-language logic/philosophy input parser -> deterministic params -> auto-evolution (no combat/HP!).
// 2. HTTP /api/festival/* + SQLite WAL persistence across server restarts.
// 3. Privacy isolation on HTTP API (viewerId='actor_b' cannot read player's private invitation).
// 4. Reskin & 5-dim text mapping via HTTP never alters festival worldHash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFestivalState,
  parseActorPhilosophyInput,
  configureFestivalActor,
  stepFestivalAutonomousTick,
  computeFestivalHash,
} from '../src/core/festival_kernel.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('FEST-PHIL-1 natural language logic/philosophy parses into deterministic actor weights & drives different choices', () => {
  const s0 = createFestivalState({ seed: 42 });

  // Actor A: duty/promise-first philosophy -> honors promise, avoids breaking commitments
  const pDuty = parseActorPhilosophyInput('守信优先，宁可放弃私利也要先履行约定，重视秩序与他者见证');
  assert.equal(pDuty.ok, true);
  assert.ok(pDuty.profile.philosophy.order > 50, 'duty text raises order');
  assert.ok(pDuty.profile.philosophy.altruism > 50, 'altruism text raises altruism');
  assert.equal(Array.isArray(pDuty.matchedRules) && pDuty.matchedRules.length >= 2, true);

  // Actor B: freedom/expression-first philosophy -> pursues poetry/expression, accepts risk of rescheduling
  const pFree = parseActorPhilosophyInput('自由表达优先，不拘泥旧约，追求风与诗歌的新灵感，敢于改约');
  assert.equal(pFree.ok, true);
  assert.ok(pFree.profile.philosophy.autonomy > 50, 'freedom text raises autonomy');

  // Unrecognized/empty text fails closed honestly (UNKNOWN_PHILOSOPHY_INPUT, never fabricates rules!)
  const pEmpty = parseActorPhilosophyInput('   ');
  assert.equal(pEmpty.ok, false);
  assert.equal(pEmpty.code, 'EMPTY_PHILOSOPHY_INPUT');

  const configured = configureFestivalActor(
    configureFestivalActor(s0, { actorId: 'venti', philosophyText: '自由表达优先，追求诗歌灵感，敢于改约' }).state,
    { actorId: 'jean', philosophyText: '守信优先，重视秩序与承诺，绝不轻易爽约' },
  ).state;
  assert.ok(configured.actors.venti.philosophy.autonomy > configured.actors.jean.philosophy.autonomy);
  assert.ok(configured.actors.jean.philosophy.order > configured.actors.venti.philosophy.order);

  // Autonomous tick produces real, deterministic, divergent festival actions driven by philosophy
  const t1 = stepFestivalAutonomousTick(configured, { actorId: 'venti' });
  const t2 = stepFestivalAutonomousTick(configured, { actorId: 'jean' });
  assert.equal(t1.ok, true);
  assert.equal(t2.ok, true);
  assert.notEqual(t1.autonomousDecision.actionType, t2.autonomousDecision.actionType,
    'distinct philosophies must drive distinct autonomous festival actions');
  assert.equal(Object.isFrozen(t1.settlement), true);
  assert.notEqual(computeFestivalHash(t1.state), computeFestivalHash(configured));
});

test('FEST-HTTP-WAL HTTP /api/festival/* persists in SQLite WAL across restart, enforces privacy & hash invariance', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-fest-http-'));
  const configPath = path.join(tmp, 'config', 'app_config.json');
  const dataPath = path.join(tmp, 'data', 'user_data.json');
  const dbPath = path.join(tmp, 'data', 'rp_store.sqlite');
  const assetsDir = path.join(tmp, 'assets');

  const srv1 = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
  let hashAfterAccept = '';
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Accept dusk bard invite
    const a1 = await (await fetch(`${base}/api/festival/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'h-1', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' }),
    })).json();
    assert.equal(a1.ok, true);
    hashAfterAccept = a1.settlement.worldHash;

    // Double-booking rejected with HTTP 400
    const bad = await fetch(`${base}/api/festival/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'h-2', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_florist' }),
    });
    assert.equal(bad.status, 400);
    const badJson = await bad.json();
    assert.equal(badJson.code, 'SLOT_ALREADY_COMMITTED');

    // Privacy isolation on GET /api/festival/state?viewerId=actor_b
    const bState = await (await fetch(`${base}/api/festival/state?viewerId=actor_b`)).json();
    assert.equal(bState.ok, true);
    assert.equal(bState.view.visibleInvites.some((i) => i.id === 'inv_dusk_secret_letter'), false);

    // Changing 5-dim text mapping never changes festival worldHash
    await fetch(`${base}/api/text-mapping`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pov: 'first_person', causalLayer: 'full', detailLevel: 'rich', memoryWindow: 4, focusFilter: 'promise' }),
    });
    const pState = await (await fetch(`${base}/api/festival/state?viewerId=player`)).json();
    assert.equal(pState.view.worldHash, hashAfterAccept, 'text mapping never alters festival worldHash');

    // Configure actor philosophy & run autonomous tick
    const cfgRes = await (await fetch(`${base}/api/festival/actor`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actorId: 'venti', philosophyText: '自由表达优先，追求诗歌灵感，敢于改约' }),
    })).json();
    assert.equal(cfgRes.ok, true);
    assert.ok(cfgRes.actor.philosophy.autonomy > 50);

    const autoRes = await (await fetch(`${base}/api/festival/auto-tick`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actorId: 'venti' }),
    })).json();
    assert.equal(autoRes.ok, true);
    assert.ok(autoRes.autonomousDecision?.actionType);
  } finally {
    await srv1.stop();
  }

  // Restart server -> festival state & actor philosophy persisted in SQLite WAL
  const srv2 = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
  try {
    const { port } = await srv2.start(0);
    const snap = await (await fetch(`http://127.0.0.1:${port}/api/festival/state?viewerId=player`)).json();
    assert.equal(snap.ok, true);
    assert.equal(snap.view.visibleCommitments.dusk.inviteId, 'inv_dusk_bard');
    assert.ok(snap.actors.venti.philosophy.autonomy > 50);
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
