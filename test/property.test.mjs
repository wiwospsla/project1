import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepFreeze, sha256 } from '../src/core/adt.mjs';
import { createOrigin, foldToCold, unfoldFromCold, originHash } from '../src/core/origin_body.mjs';
import { createInitialState, step, stateHash } from '../src/core/kernel.mjs';
import { projectFourViews } from '../src/core/views.mjs';

const lcg = (seed) => {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
};

const reg = (id, i, extra = {}) => ({ eventId: 'r' + i, type: 'REGISTER_ORIGIN', spec: { id, kind: 'FACTION', ...extra } });
const setup = () => {
  let s = createInitialState({ worldId: 'p' });
  const due = [{ id: 'o', dueTick: 9, targetId: 'A' }];
  [reg('A', 1, { resources: { gold: 7 } }), reg('B', 2), reg('C', 3, { obligations: due })].forEach((e) => {
    s = step(s, e)[0];
  });
  return s;
};

test('property: resources never go negative under random mutations', () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    const rnd = lcg(seed);
    let s = setup();
    for (let i = 0; i < 60; i += 1) {
      const ev = { eventId: `m${seed}-${i}`, type: 'MUTATE_RESOURCE', originId: 'AB'[rnd(2)], key: 'gold', delta: rnd(41) - 20 };
      const [n, eff] = step(s, ev);
      if (eff[0].type === 'REJECTED') assert.equal(n, s);
      s = n;
      for (const id of Object.keys(s.origins)) {
        for (const v of Object.values(s.origins[id].resources)) assert.ok(Number.isSafeInteger(v) && v >= 0);
      }
    }
  }
});

test('property: replaying any applied event keeps seq and stateHash', () => {
  let s = setup();
  const evs = [
    { eventId: 'q1', type: 'MUTATE_RESOURCE', originId: 'A', key: 'gold', delta: 3 },
    { eventId: 'q2', type: 'ADVANCE_TICK', delta: 2 },
    { eventId: 'q3', type: 'FOLD_ORIGIN', originId: 'B' },
  ];
  for (const e of evs) {
    s = step(s, e)[0];
    const [again, eff] = step(s, e);
    assert.equal(again.seq, s.seq);
    assert.equal(stateHash(again), stateHash(s));
    assert.equal(eff[0].type, 'SKIPPED');
  }
});

test('property: worldTick is monotone and step never mutates frozen input', () => {
  const rnd = lcg(99);
  let s = deepFreeze(setup());
  let last = s.worldTick;
  for (let i = 0; i < 50; i += 1) {
    const ev = { eventId: 't' + i, type: 'ADVANCE_TICK', delta: rnd(5) };
    s = deepFreeze(step(s, ev)[0]);
    assert.ok(s.worldTick >= last);
    last = s.worldTick;
  }
});

test('property: hot-cold round trip preserves semantics and stateHash for 3 origins', () => {
  const specs = [
    { id: 'A', kind: 'CHARACTER', resources: { food: 3 }, philosophyLenses: ['stoic', 'daoist'], tensions: [['stoic', 'daoist']] },
    { id: 'B', kind: 'INSTITUTION', obligations: [{ id: 'x', dueTick: 4, targetId: 'A', payload: { k: [1, 2] } }] },
    { id: 'C', kind: 'NARRATOR', umwelt: { perceivedIds: ['A'], knowledgeCutoff: 12 }, localClock: { rate: 3, localTick: 2 } },
  ];
  for (const sp of specs) {
    const hot = createOrigin(sp).value;
    const cold = foldToCold(hot);
    assert.equal(cold.tag, 'OK');
    assert.equal(cold.value.lod, 'COLD_COMPRESSED');
    assert.equal(cold.value.boundaryProxy.stateHash, originHash(hot));
    const back = unfoldFromCold(cold.value);
    assert.equal(back.tag, 'OK');
    assert.deepEqual(back.value, hot);
    assert.equal(originHash(back.value), originHash(hot));
    const forged = { ...cold.value, boundaryProxy: { ...cold.value.boundaryProxy, stateHash: sha256('forged') } };
    assert.equal(unfoldFromCold(forged).tag, 'ERR');
  }
});

test('property: delayed facts never appear in game view before knownAtTick', () => {
  let s = setup();
  const visibleTo = [{ originId: 'A', delay: 3 }];
  const fact = { factId: 'f1', subject: 'B', predicate: 'betrays', value: 'A', status: 'hypothesis', visibleTo };
  s = step(s, { eventId: 'f', type: 'RECORD_FACT', fact })[0];
  for (let t = 0; t < 6; t += 1) {
    const known = projectFourViews(s, { perspectiveId: 'A' }).game.knownFacts;
    assert.equal(known.length, s.worldTick >= 3 ? 1 : 0, 'tick ' + s.worldTick);
    assert.equal(projectFourViews(s, { perspectiveId: 'B' }).game.knownFacts.length, 0);
    assert.ok(!JSON.stringify(projectFourViews(s, { perspectiveId: 'A' }).game).includes(s.worldTick >= 3 ? 'zzz' : 'betrays'));
    s = step(s, { eventId: 'a' + t, type: 'ADVANCE_TICK', delta: 1 })[0];
  }
});

test('property: author view hides facts recorded after the discourse cursor', () => {
  let s = setup();
  s = step(s, { eventId: 'adv', type: 'ADVANCE_TICK', delta: 4 })[0];
  const fact = { factId: 'f2', subject: 'A', predicate: 'sees', value: 1, status: 'explicit', visibleTo: [] };
  s = step(s, { eventId: 'fx', type: 'RECORD_FACT', fact })[0];
  assert.equal(projectFourViews(s, { discourseCursor: 2 }).author.facts.length, 0);
  assert.equal(projectFourViews(s, { discourseCursor: 4 }).author.facts.length, 1);
  assert.equal(projectFourViews(s, { discourseCursor: 999 }).author.horizon, 4);
});
