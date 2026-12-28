import test from 'node:test';
import assert from 'node:assert/strict';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import { createEmptyCube } from '../src/core/cube_architecture.mjs';
import { lifeAction } from '../src/core/life.mjs';
import { applyInfluence, previewInfluence, normalizeInfluence, INFLUENCE_TEMPLATES } from '../src/core/world_influence.mjs';

const value = (card, key) => card.dynamics.stocks[`${card.id}.${key}`].value;
const template = id => structuredClone(INFLUENCE_TEMPLATES.find(row => row.id === id));
function world(...influences) {
  const actor = id => createActorCard({ id, name: '阿夕', beliefs: { knows: ['仓库曾关闭'] } });
  const dock = createSceneCard({ id: 'dock', name: '港', occupants: ['a', 'b'], overrides: { supplies: 15 } });
  const pier = createSceneCard({ id: 'pier', name: '港', occupants: ['c'] });
  return { tick: 4, slot: 'night', preset: 'local', actors: { a: actor('a'), b: actor('b'), c: actor('c') },
    scenes: { dock, pier }, switches: {}, cube: { ...createEmptyCube(), influences } };
}

test('old, disabled, empty and malformed configurations leave the input untouched', () => {
  const old = world();
  delete old.cube.influences;
  assert.equal(applyInfluence(old), old);
  assert.deepEqual(previewInfluence({ tick: 3 }), []);
  const rule = template('curfew');
  for (const patch of [{ slots: 'night' }, { sceneId: 'dock' }, { when: { wrong: 1 } }, { effects: [] },
    { effects: [{ target: 'actor', key: 'fatigue', delta: Infinity }] }, { when: { sceneStock: { key: 'supplies' } } }]) {
    assert.equal(normalizeInfluence({ ...rule, ...patch }), null);
  }
  for (const patch of [{ enabled: false }, { actorIds: [] }, { fromTick: 5 }, { toTick: 3 }, { preset: 'other' }]) {
    const s = world({ ...rule, ...patch });
    assert.equal(applyInfluence(s), s);
  }
  const s = world(rule);
  s.cube.influenceEnabled = false;
  assert.equal(applyInfluence(s), s);
  const copy = normalizeInfluence(rule);
  copy.effects.pop();
  assert.equal(rule.effects.length, 3);
});

test('preview equals real changes, without mutation, double application, name matches or clock steps', () => {
  const s = structuredClone(world(template('shortage')));
  const before = structuredClone(s);
  const preview = previewInfluence(s);
  assert.equal(preview.length, 3);
  const result = applyInfluence(s);
  assert.deepEqual(result.cube.influenceLog, preview);
  assert.deepEqual(s, before);
  assert.equal(result.tick, s.tick);
  assert.equal(result.cube.tick, s.cube.tick);
  assert.equal(value(result.actors.a, 'safety'), 55);
  assert.equal(value(result.actors.b, 'safety'), 55);
  assert.equal(value(result.scenes.dock, 'rumor'), 19);
  assert.equal(result.actors.c, s.actors.c);
  assert.equal(result.scenes.pier, s.scenes.pier);
  assert.equal(applyInfluence(result), result);
  assert.deepEqual(previewInfluence(result), []);
});

test('curfew selects exact identities and slots, preserves player orders, affects next life step', () => {
  const s = world({ ...template('curfew'), actorIds: ['a', 'b'], sceneIds: ['dock'], fromTick: 4, toTick: 4 });
  assert.deepEqual(previewInfluence({ ...s, slot: 'morning' }), []);
  assert.deepEqual(previewInfluence({ ...s, slot: undefined }), []);
  s.actors.b.life = { plan: 'train' };
  const next = applyInfluence(s);
  assert.equal(value(next.scenes.dock, 'alertLevel'), 62);
  assert.equal(next.actors.a.life.plan, 'rest');
  assert.equal(next.actors.b.life.plan, 'train');
  const step = lifeAction(next, { op: 'step' });
  assert.equal(step.state.actors.a.life.activity, '休息');
  assert.equal(step.state.actors.b.life.activity, '练习');
  assert.equal(step.state.cube.influenceLog.length, 4);
});

test('institution changes only affect later conditions, and activity must be current', () => {
  const s = world(template('ration'), template('ration-work'), template('watch'));
  s.actors.a.life = { lastTick: 3, activity: '留意周围' };
  const next = applyInfluence(s);
  assert.equal(next.switches.rationing, true);
  assert.equal(next.cube.influenceLog.length, 1);
  const later = applyInfluence({ ...next, tick: 5, actors: { ...next.actors, a: { ...s.actors.a,
    life: { lastTick: 5, activity: '留意周围', request: { status: 'pending' } } } } });
  assert.equal(later.actors.b.life.plan, 'work');
  assert.equal(later.actors.a.life.plan, undefined);
  assert.equal(value(later.scenes.dock, 'surveillance'), 30);
});

const fact = { id: 'deliver', actorId: 'a', subjectId: 'b', sceneId: 'dock', slot: 'night', tick: 4, preset: 'local' };
function witnessWorld() {
  const judgment = { target: 'judgment', key: '可靠', stance: 'support' };
  const s = world({ id: 'saw', actorIds: ['a'], when: { eventId: 'deliver', subjectId: 'b' },
    effects: [judgment, { target: 'subject', key: 'dignity', delta: 50 }] },
  { id: 'doubt', when: { eventId: 'breach' }, effects: [{ ...judgment, stance: 'counter' }] });
  s.cube.influenceEvents = [fact];
  return s;
}

test('evidence is scoped, counterevidence retains prior facts and never rewrites knowledge', () => {
  const s = witnessWorld();
  const next = applyInfluence(s);
  assert.equal(value(next.actors.b, 'dignity'), 100);
  assert.equal(value(next.actors.a, 'dignity'), 70);
  assert.equal(next.cube.influenceLog[1].delta, 30);
  const [first] = Object.values(next.cube.influenceJudgments);
  assert.equal(first.status, 'candidate');
  const counter = { ...fact, id: 'breach', tick: 5 };
  const later = { ...next, tick: 5, cube: { ...next.cube, influenceEvents: [fact, counter] } };
  const result = applyInfluence(later);
  const [judgment] = Object.values(result.cube.influenceJudgments);
  assert.equal(judgment.status, 'challenged');
  assert.deepEqual(judgment.evidence.map(row => row.eventId), ['deliver', 'breach']);
  assert.equal(first.evidence.length, 1);
  assert.deepEqual(result.cube.influenceEvents, [fact, counter]);
  assert.deepEqual(result.actors.a.beliefs.knows, ['仓库曾关闭']);
  for (const patch of [{ actorId: 'b' }, { subjectId: 'c' }, { slot: 'morning' }, { sceneId: 'pier' }]) {
    const other = { ...later, ...('slot' in patch ? patch : {}), cube: { ...later.cube, influenceEvents: [{ ...counter, ...patch }] } };
    assert.equal(applyInfluence(other), other);
  }
});

test('only the attributed card memory at this tick and scene supports an inference', () => {
  const s = world({ id: 'memory', when: { memoryId: 'm1', subjectId: 'b' },
    effects: [{ target: 'judgment', key: '可靠', stance: 'support' }] });
  s.actors.a = createActorCard({ id: 'a', memories: [
    { id: 'm1', event: '如约送货', tick: 4, linkedActorId: 'b', linkedSceneId: 'dock' },
  ] });
  const next = applyInfluence(s);
  const [entry] = Object.values(next.cube.influenceJudgments);
  assert.equal(entry.actorId, 'a');
  assert.equal(entry.evidence[0].memoryId, 'm1');
  assert.equal(next.actors.a.memories, s.actors.a.memories);
  assert.deepEqual(previewInfluence({ ...s, tick: 5 }), []);
  s.actors.a.memories[0].linkedSceneId = 'pier';
  assert.deepEqual(previewInfluence(s), []);
});

test('stale, ambiguous, remote or incorrectly attributed events do not transfer effects', () => {
  const s = witnessWorld();
  for (const patch of [{ sceneId: 'pier' }, { actorId: 'b' }, { subjectId: 'c' }, { tick: 3 }, { slot: 'dusk' }, { preset: 'x' }]) {
    s.cube.influenceEvents = [{ ...fact, ...patch }];
    assert.equal(applyInfluence(s), s);
  }
  s.cube.influenceEvents = [fact, fact];
  assert.equal(applyInfluence(s), s);
  s.cube.influenceEvents = [fact];
  s.scenes.pier.occupants.push('a');
  assert.equal(applyInfluence(s), s);
});
