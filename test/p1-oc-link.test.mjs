import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction as act } from '../src/core/unified_studio_store.mjs';
import { createDefaultOcGraph } from '../src/core/oc_mind_engine.mjs';
import { buildCanonicalActorProjection } from '../src/core/canonical_projection.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { syncRpTurnIntoStudio } from '../src/core/studio_rp_bridge.mjs';
import { recordHistoryStep, stepUndo } from '../src/core/sharded_history.mjs';

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const graph = createDefaultOcGraph('windblume');
test('a stale inspector cannot edit after unlink, undo or redo, but a refreshed form can save', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-link-'));
  const app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const api = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, body && { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  const link = ocId => api('studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId });
  const save = (expectedRev, defense) => api('oc-sim/edit', { op: 'update_node', nodeId: 'jean', linkedActorId: 'oc_1',
    expectedRev, defense, propagate: false });
  const read = async () => (await api('oc-sim/state')).graph.nodes.find(n => n.id === 'jean').defense;
  const first = await link('jean');
  const original = await read();
  const off = await link(null);
  assert.equal((await save(first.studioRev, '旧表单')).status, 409);
  assert.equal((await save(off.studioRev, '解除后')).code, 'STALE_OC_BINDING');
  assert.equal(await read(), original);
  const restored = await api('studio/action', { op: 'studio_undo' });
  assert.ok(restored.studioRev > off.studioRev);
  assert.equal((await save(first.studioRev, '撤销后旧表单')).status, 409);
  assert.equal(await read(), original);
  assert.equal((await save(restored.studioRev, '先核对证词')).status, 200);
  assert.equal(await read(), '先核对证词');
  const redone = await api('studio/action', { op: 'studio_redo' });
  assert.ok(redone.studioRev > restored.studioRev);
  assert.equal((await save(restored.studioRev, '重做后旧表单')).status, 409);
  assert.equal(await read(), '先核对证词');
});
const bind = (s, actorId, ocId) => act(s, { op: 'link_actor_oc', actorId, ocId }, graph);
const project = s => buildCanonicalActorProjection({ studioActors: s.actors, ocGraph: graph }).actors;
test('manual links follow the actor into RP and undo independently of OC profile data', () => {
  const initial = createEmptyStudioState();
  const snapshot = structuredClone(graph);
  const linked = bind(initial, 'oc_1', 'jean').state;
  assert.equal(project(linked)[0].linkedOcId, 'jean');
  const rpState = createRpWorldState({ companion: '琴', scene: 'sc_1' });
  const turn = syncRpTurnIntoStudio(linked, { rpState, playerAction: '追问' });
  assert.notDeepEqual(turn.state.actors.oc_1.dynamics, linked.actors.oc_1.dynamics);
  const off = bind(linked, 'oc_1', null).state;
  assert.equal(project(off)[0].linkedOcId, null);
  const undone = stepUndo(recordHistoryStep(null, linked, off).history, off).state;
  assert.equal(project(undone)[0].linkedOcId, 'jean');
  assert.deepEqual(graph, snapshot);
});
test('occupied, nonexistent and non-person nodes are rejected', () => {
  const s = bind(createEmptyStudioState(), 'oc_1', 'jean').state;
  const more = act(s, { op: 'create_actor', name: '新来者' }).state;
  assert.equal(bind(more, 'oc_2', 'jean').code, 'OC_ALREADY_LINKED');
  assert.equal(bind(more, 'oc_2', 'missing').code, 'UNKNOWN_OC');
  assert.equal(bind(more, 'oc_2', graph.nodes.find(n => n.kind !== 'oc').id).code, 'UNKNOWN_OC');
  for (const id of ['jean', 'oc_jean']) assert.equal(act(s, { op: 'create_actor', id }).code, 'OC_ALREADY_LINKED');
});
