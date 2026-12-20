// RED test: P1 Stage 2A - Flow -> Allocate -> Effect -> Trigger(actor bubble) -> Multi-stage Story Flow
// + RPG Maker-style switches/variables event page conditions + portrait expression state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFestivalState,
  applyFestivalAction,
  computeNarrativeDispatchChain,
} from '../src/core/festival_kernel.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('P1-S2A-CHAIN stream -> allocate -> effect -> trigger(actor bubbles) -> RPG Maker switches/vars & portrait expression', () => {
  let s = createFestivalState({ seed: 42 });
  // Accept bard dusk invite -> switches.promised_dusk_bard becomes true
  s = applyFestivalAction(s, { opId: 'n1', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' }).state;
  const c1 = computeNarrativeDispatchChain(s, { actorFilter: 'all' });
  assert.equal(c1.ok, true);
  assert.equal(c1.switches.has_dusk_promise, true);
  assert.equal(c1.switches.promise_broken, false);
  assert.ok(Array.isArray(c1.constellationNodes) && c1.constellationNodes.length >= 4);
  assert.ok(Array.isArray(c1.constellationEdges) && c1.constellationEdges.length >= 3);
  assert.equal(c1.activeExpression, 'happy');

  // Reschedule to florist -> causes BROKEN_PROMISE effect -> triggers substitute bubble & changes expression to 'sad'!
  s = applyFestivalAction(s, { opId: 'n2', actorId: 'player', type: 'RESCHEDULE_INVITE', inviteId: 'inv_dusk_florist' }).state;
  const c2 = computeNarrativeDispatchChain(s, { actorFilter: 'all' });
  assert.equal(c2.switches.promise_broken, true);
  assert.equal(c2.switches.substitute_needed, true);
  assert.ok(c2.triggeredBubbles.some((b) => b.effect === 'BROKEN_PROMISE' && b.actorId === 'venti'));
  assert.equal(c2.activeExpression, 'sad');
  // Every node in constellation carries flow -> allocation -> effect -> triggers metadata
  assert.ok(c2.constellationNodes.every((n) => n.id && Number.isFinite(n.x) && Number.isFinite(n.y) && n.stage));
});

test('P1-S2A-HTTP /api/festival/narrative-graph serves live constellation + portrait expression slots', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-s2a-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const g = await (await fetch(`${base}/api/festival/narrative-graph`)).json();
    assert.equal(g.ok, true);
    assert.ok(g.constellationNodes.length >= 4);
    assert.ok(g.switches && typeof g.switches.has_dusk_promise === 'boolean');
    assert.ok(['neutral', 'happy', 'think', 'sad', 'surprise'].includes(g.activeExpression));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
