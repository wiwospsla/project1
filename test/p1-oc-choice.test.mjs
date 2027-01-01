import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction as act } from '../src/core/unified_studio_store.mjs';
import { createDefaultOcGraph, applyOcGraphEdit } from '../src/core/oc_mind_engine.mjs';

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const graph = createDefaultOcGraph('windblume');

test('HTTP: same opening, two risk settings, undo and replay after load', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-choice-'));
  const app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, data.code);
    return data;
  };
  const get = async (route) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`);
    const data = await res.json();
    assert.ok(res.ok, data.code);
    return data;
  };
  let seq = 0;
  const op = async (opName, body = {}) => {
    if (['launch_gamelet', 'step_gamelet', 'resume_gamelet'].includes(opName)) {
      const s = await get('studio/state');
      return post('studio/action', {
        op: opName,
        projectId: s.projectId,
        epoch: s.epoch,
        expectedRev: s.studioRev,
        commandId: `choice-${++seq}`,
        ...(opName === 'step_gamelet' ? { instanceId: s.activeGamelet?.instanceId ?? null } : {}),
        ...body,
      });
    }
    return post('studio/action', { op: opName, ...body });
  };
  await op('link_actor_oc', { actorId: 'oc_1', ocId: 'jean' });
  const start = await op('launch_gamelet', { type: 'wits_duel' });
  const edit = (snap, selfProtect) => post('oc-sim/edit', { op: 'update_node', nodeId: 'jean', linkedActorId: 'oc_1',
    expectedRev: snap.studioRev, expectedOcRev: snap.ocRev, values: { selfProtect }, propagate: false });
  const press = () => op('step_gamelet', { playerMove: 'press' });
  await edit(start, 10);
  await post('rp/save-slot', { slot: 1 });
  const low = await press();
  const rewind = await op('studio_undo');
  assert.deepEqual(rewind.activeGamelet, start.activeGamelet);
  assert.deepEqual(rewind.actors, start.actors);
  await edit(rewind, 95);
  const high = await press();
  for (const s of [low, high]) console.log(s.activeGamelet.log.at(-1), s.lastResult.costVector);
  assert.notEqual(low.activeGamelet.lastExchange.rivalMove, high.activeGamelet.lastExchange.rivalMove);
  assert.notDeepEqual(low.actors, high.actors);
  await post('rp/load-slot', { slot: 1 });
  const replay = await press();
  assert.deepEqual(replay.activeGamelet, low.activeGamelet);
  assert.deepEqual(replay.actors, low.actors);
});
const variant = (selfProtect, nodeId = 'jean') => applyOcGraphEdit(graph, {
  op: 'update_node', nodeId, propagate: false, values: { selfProtect },
}).graph;
const linked = act(createEmptyStudioState(), { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'jean' }, graph).state;
const base = act(linked, { op: 'launch_gamelet', type: 'wits_duel' }).state;
const play = (s, oc, playerMove = 'press') => act(s, { op: 'step_gamelet', playerMove }, oc).state;

test('only the bound OC risk preference changes its own strategy, outcome and forecast', () => {
  const low = play(base, variant(10));
  const high = play(base, variant(95));
  assert.notEqual(low.activeGamelet.lastExchange.rivalMove, high.activeGamelet.lastExchange.rivalMove);
  assert.notDeepEqual(low.lastResult.costVector, high.lastResult.costVector);
  assert.notDeepEqual(low.actors.oc_1.dynamics, high.actors.oc_1.dynamics);
  assert.deepEqual(play(base, variant(10, 'venti')), play(base, variant(95, 'venti')));
  const next = play(high, variant(95), 'guard').activeGamelet;
  const forecast = high.activeGamelet.lastExchange.comparison.find(row => row.move === 'press').followUps;
  assert.equal(forecast.find(row => row.playerMove === 'guard').reply, next.lastExchange.rivalMove);
  assert.equal(base.activeGamelet.round, 0);
});
