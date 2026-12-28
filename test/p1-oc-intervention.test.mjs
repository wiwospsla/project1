import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { createActorCard } from '../src/core/entity_cards.mjs';

function act(state, op, body = {}) {
  const r = applyStudioAction(state, { op, ...body });
  assert.equal(r.ok, true, r.code);
  return r.state;
}
const message = '旧约已毁';
const contact = { actorId: 'visitor', recipientId: 'oc_1', sceneId: 'sc_1' };
function fixture() {
  const s = createEmptyStudioState();
  s.actors.oc_1 = createActorCard({ id: 'oc_1', name: '守约人', memories: [
    { keywords: ['旧约'], event: '曾因守约受伤', arousalShift: 65, intensity: 100 }] });
  s.actors.watcher = createActorCard({ id: 'watcher', name: '旁观者' });
  s.scenes.sc_1.occupants.push('watcher');
  const base = act(s, 'launch_gamelet', { type: 'wits_duel' });
  const added = act(base, 'create_actor', { id: 'visitor', name: '信使' });
  const informed = act(added, 'add_belief_slot', { actorId: 'visitor', text: message });
  const present = act(informed, 'place_actor', contact);
  return { base, added, informed, present };
}

test('a visitor changes a specific decision only after private disclosure to the participant', () => {
  const { base, present } = fixture();
  const met = act(present, 'actor_contact', contact);
  const told = act(present, 'actor_contact', { ...contact, message });
  const reply = s => act(s, 'step_gamelet', { playerMove: 'press' }).activeGamelet.lastExchange.rivalMove;
  assert.equal(reply(base), reply(present));
  assert.equal(reply(met), reply(base));
  assert.notEqual(reply(told), reply(base));
  assert.equal(met.actors.oc_1.relations.visitor.familiarity, 1);
  assert.deepEqual(told.actors.oc_1.beliefs.suspects, [message]);
  assert.deepEqual(told.actors.oc_1.beliefs.knows, []);
  assert.equal(told.actors.oc_1.heard[0].sourceId, 'visitor');
  assert.deepEqual(told.actors.watcher, base.actors.watcher);
  assert.deepEqual(told.scenes.sc_1.traces, []);
  const repeat = act(told, 'actor_contact', { ...contact, message });
  assert.deepEqual(repeat.actors.oc_1.dynamics, told.actors.oc_1.dynamics);
  assert.equal(repeat.actors.oc_1.heard.length, 1);
});

test('vibe edit and AU reload preserve report provenance, exits and next decision', () => {
  const { present } = fixture();
  present.scenes.sc_1.exits = [{ toSceneId: 'harbor', costTicks: 3 }];
  const told = act(present, 'actor_contact', { ...contact, message });
  const changed = act(told, 'apply_vibe', { actorId: 'oc_1', sceneId: 'sc_1', text: '雨夜茶室安静陪坐慢慢治愈' });
  assert.notEqual(changed.actors.oc_1.dynamics.stocks['oc_1.safety'].value, told.actors.oc_1.dynamics.stocks['oc_1.safety'].value);
  assert.deepEqual(changed.actors.oc_1.heard, told.actors.oc_1.heard);
  assert.deepEqual(changed.scenes.sc_1.exits, told.scenes.sc_1.exits);
  const saved = JSON.parse(JSON.stringify(act(changed, 'save_au_branch', { id: 'after' })));
  const played = act(saved, 'step_gamelet', { playerMove: 'press' });
  const restored = act(played, 'load_au_branch', { id: 'after' });
  assert.deepEqual(restored.actors, changed.actors);
  assert.deepEqual(restored.actors.watcher, present.actors.watcher);
  assert.deepEqual(act(restored, 'step_gamelet', { playerMove: 'press' }).activeGamelet, played.activeGamelet);
});

test('remote, fabricated and duplicate identities do not mutate existing cards', () => {
  const { base, added, informed } = fixture();
  const remote = applyStudioAction(informed, { op: 'actor_contact', ...contact, message });
  assert.equal(remote.code, 'NOT_TOGETHER');
  const unknown = act(added, 'place_actor', contact);
  assert.equal(applyStudioAction(unknown, { op: 'actor_contact', ...contact, message }).code, 'SOURCE_UNINFORMED');
  assert.equal(applyStudioAction(base, { op: 'create_actor', id: 'oc_1' }).code, 'ACTOR_ID_IN_USE');
  assert.deepEqual(unknown.actors.oc_1, base.actors.oc_1);
});
