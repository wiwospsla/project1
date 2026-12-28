import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { evalConditionNode } from '../src/core/world_vm.mjs';

const text = '山口封路';
const check = { reportSources: { actorId: 'oc_1', text, min: 2 } };
function act(s, op, body = {}) {
  const r = applyStudioAction(s, { op, ...body });
  assert.ok(r.ok, r.code);
  return r.state;
}
function meet(s, actorId, recipientId) {
  return act(s, 'actor_contact', { actorId, recipientId, sceneId: 'sc_1', message: text });
}
function setup() {
  let s = createEmptyStudioState();
  for (const id of ['a', 'b', 'relay']) {
    s = act(s, 'create_actor', { id });
    s = act(s, 'place_actor', { actorId: id, sceneId: 'sc_1' });
    if (id !== 'relay') s = act(s, 'add_belief_slot', { actorId: id, text });
  }
  s = act(s, 'cube_upsert_iceberg', { id: 'ice', emergence: 74, ratePerTick: 2 });
  return act(s, 'cube_upsert_bundle', { id: 'investigate', icebergRef: 'ice', triggerFacet: { condition: check },
    effectFacet: { commands: [{ op: 'set_switch', key: 'investigation', value: true }] } });
}
test('a relay and the original report count only once, independent testimony opens investigation', () => {
  const single = meet(meet(setup(), 'a', 'relay'), 'relay', 'oc_1');
  assert.equal(single.actors.oc_1.heard[0].originId, 'a');
  assert.equal(single.actors.oc_1.heard[0].sourceId, 'relay');
  const repeated = meet(single, 'a', 'oc_1');
  assert.deepEqual(repeated.actors.oc_1.heard, single.actors.oc_1.heard);
  const waiting = act(repeated, 'cube_step_iceberg');
  assert.ok(!waiting.switches.investigation);
  const corroborated = meet(JSON.parse(JSON.stringify(waiting)), 'b', 'oc_1');
  assert.ok(evalConditionNode(check, corroborated));
  assert.equal(evalConditionNode({ actorId: 'oc_1', actorKnows: text }, corroborated), false);
  assert.ok(act(corroborated, 'cube_step_iceberg').switches.investigation);
  assert.deepEqual(corroborated.actors.oc_1.dynamics, single.actors.oc_1.dynamics);
});
test('two readers of one notice supply only one source, including after forwarding', () => {
  let s = setup();
  for (const actorId of ['a', 'b']) s = act(s, 'add_belief_slot', { actorId, text, evidenceId: 'notice-1' });
  s = meet(meet(s, 'a', 'relay'), 'relay', 'oc_1');
  s = meet(JSON.parse(JSON.stringify(s)), 'b', 'oc_1');
  assert.deepEqual(s.actors.oc_1.heard.map(r => r.originId), ['doc:notice-1']);
  assert.equal(evalConditionNode(check, s), false);
  assert.ok(!act(s, 'cube_step_iceberg').switches.investigation);
  s = act(s, 'add_belief_slot', { actorId: 'b', text, evidenceId: 'patrol-report' });
  s = meet(s, 'b', 'oc_1');
  assert.equal(evalConditionNode(check, s), true);
  assert.deepEqual(s.actors.oc_1.beliefs.knows, []);
});

test('looped reports do not generate extra origins or private world traces', () => {
  const first = meet(meet(setup(), 'a', 'relay'), 'relay', 'oc_1');
  const next = meet(meet(first, 'oc_1', 'relay'), 'relay', 'a');
  assert.deepEqual(first.actors.relay.heard, next.actors.relay.heard);
  assert.equal(next.actors.a.heard, undefined);
  assert.deepEqual(next.scenes.sc_1.traces, []);
  assert.equal(evalConditionNode(check, next), false);
});
