import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepFreeze, sha256 } from '../src/core/adt.mjs';
import { createInitialState, step } from '../src/core/kernel.mjs';

const spec = (id, extra = {}) => ({ id, kind: 'CHARACTER', ...extra });
const EV = {
  regA: { eventId: 'e1', type: 'REGISTER_ORIGIN', spec: spec('A', { resources: { food: 10 } }) },
  regB: { eventId: 'e2', type: 'REGISTER_ORIGIN', spec: spec('B', { resources: { trust: 5000 } }) },
  regC: {
    eventId: 'e3',
    type: 'REGISTER_ORIGIN',
    spec: spec('C', { obligations: [{ id: 'c1', dueTick: 5, targetId: 'A', payload: { n: 1 } }] }),
  },
  edge: { eventId: 'e4', type: 'ADD_HYPEREDGE', edge: { id: 'h1', members: ['A', 'B'], kind: 'PROMISE', condition: null, effect: null } },
  fold: { eventId: 'e5', type: 'FOLD_ORIGIN', originId: 'C' },
  mut: { eventId: 'e6', type: 'MUTATE_RESOURCE', originId: 'A', key: 'food', delta: 5 },
  adv3: { eventId: 'e7', type: 'ADVANCE_TICK', delta: 3 },
  adv1: { eventId: 'e8', type: 'ADVANCE_TICK', delta: 1 },
  adv1b: { eventId: 'e9', type: 'ADVANCE_TICK', delta: 1 },
  adv1c: { eventId: 'e10', type: 'ADVANCE_TICK', delta: 1 },
};
const MAIN = [EV.regA, EV.regB, EV.regC, EV.edge, EV.fold, EV.mut, EV.adv3, EV.adv1, EV.adv1b, EV.adv1c];

const play = (stepFn, events) => {
  let s = deepFreeze(createInitialState({ worldId: 'w1' }));
  const out = [];
  for (const e of events) {
    const [n, eff] = stepFn(s, e);
    s = deepFreeze(n);
    out.push({ state: s, effects: eff });
  }
  return out;
};

// Golden acceptor: returns the list of failed expectations (empty list = PASS).
const acceptInner = (stepFn) => {
  const fails = [];
  const expect = (label, actual, expected) => {
    try {
      assert.deepStrictEqual(actual(), expected);
    } catch (e) {
      fails.push(label);
    }
  };
  const r = play(stepFn, MAIN);
  const at = (i) => r[i - 1];
  expect('seq after e3', () => at(3).state.seq, 3);
  expect('C nextWakeup', () => at(3).state.origins.C.localClock.nextWakeup, 5);
  expect('index', () => at(4).state.dependencyIndex, { A: ['h1'], B: ['h1'] });
  expect('dirty e4', () => at(4).state.dirtyIds, ['A', 'B']);
  expect('C cold', () => at(5).state.origins.C.lod, 'COLD_COMPRESSED');
  expect('C proxy wake', () => at(5).state.origins.C.boundaryProxy.nextWakeup, 5);
  expect('A food', () => at(6).state.origins.A.resources.food, 15);
  expect('dirty e6', () => at(6).state.dirtyIds, ['A', 'B']);
  expect('effects e6', () => at(6).effects[1], { type: 'RESOURCE_CHANGED', originId: 'A', key: 'food', from: 10, to: 15 });
  expect('e7 effects', () => at(7).effects, [
    { type: 'APPLIED', eventId: 'e7', seq: 7 },
    { type: 'TICK_ADVANCED', from: 0, to: 3 },
    { type: 'DIRTY_MARKED', ids: [] },
  ]);
  expect('dueTick-1 no wake', () => at(8).state.origins.C.lod, 'COLD_COMPRESSED');
  expect('tick 4', () => at(8).state.worldTick, 4);
  expect('e9 effects', () => at(9).effects, [
    { type: 'APPLIED', eventId: 'e9', seq: 9 },
    { type: 'ORIGIN_WOKEN', originId: 'C', atTick: 5 },
    { type: 'OBLIGATION_FIRED', originId: 'C', obligationId: 'c1', dueTick: 5, atTick: 5, targetId: 'A', payload: { n: 1 } },
    { type: 'TICK_ADVANCED', from: 4, to: 5 },
    { type: 'DIRTY_MARKED', ids: ['C'] },
  ]);
  const c = at(9).state.origins.C;
  expect('C hot', () => c.lod, 'HOT_CONE');
  expect('C fired', () => c.obligations[0].fired, true);
  expect('C clock', () => [c.localClock.localTick, c.localClock.nextWakeup], [5, null]);
  const fired = r.flatMap((x) => x.effects).filter((x) => x.type === 'OBLIGATION_FIRED').length;
  expect('fired exactly once', () => fired, 1);
  expect('no refire', () => at(10).effects.map((x) => x.type), ['APPLIED', 'TICK_ADVANCED', 'DIRTY_MARKED']);
  expect('tick 6', () => at(10).state.worldTick, 6);
  const jump = play(stepFn, [...MAIN.slice(0, 5), { eventId: 'j1', type: 'ADVANCE_TICK', delta: 100 }]);
  const je = () => jump[5].effects.find((x) => x.type === 'OBLIGATION_FIRED');
  expect('jump wakes exactly at dueTick', () => je().atTick, 5);
  return fails;
};

const accept = (stepFn) => {
  try {
    return acceptInner(stepFn);
  } catch (e) {
    return ['crash'];
  }
};

test('golden: real kernel passes the hand-derived vectors', () => {
  assert.deepEqual(accept(step), []);
});

test('golden: invalid, unknown and malformed inputs leave the state untouched', () => {
  const base = play(step, MAIN.slice(0, 6)).at(-1).state;
  const h = sha256(base);
  const cases = [
    [{ eventId: 'x1', type: 'MUTATE_RESOURCE', originId: 'A', key: 'food', delta: -999 }, 'NEGATIVE_RESOURCE'],
    [{ eventId: 'x2', type: 'NOPE' }, 'UNKNOWN_EVENT_TYPE'],
    [{ eventId: 'x3', type: 'REGISTER_ORIGIN', spec: 'bad' }, 'ORIGIN_INVALID'],
    [{ eventId: 'x4', type: 'MUTATE_RESOURCE', originId: 'C', key: 'food', delta: 1 }, 'ORIGIN_COLD'],
    [{ eventId: 'x5', type: 'ADVANCE_TICK', delta: 0 }, 'BAD_DELTA'],
    [{ eventId: 'x6', type: 'ADD_HYPEREDGE', edge: { id: 'h2', members: ['A', 'Z'], kind: 'K' } }, 'EDGE_UNKNOWN_MEMBER'],
    [{ eventId: 'x7', type: 'RECORD_FACT', fact: { factId: 'f' } }, 'FACT_INVALID'],
    [{ eventId: 'x8', type: 'FOLD_ORIGIN', originId: 'C' }, 'ALREADY_COLD'],
    [{ eventId: 'x9', type: 'MUTATE_RESOURCE', originId: 'A', key: 'food', delta: 1.5 }, 'BAD_EVENT'],
    [{ type: 'ADVANCE_TICK', delta: 1 }, 'BAD_EVENT'],
    [null, 'BAD_EVENT'],
    ['junk', 'BAD_EVENT'],
  ];
  for (const [ev, code] of cases) {
    const [n, eff] = step(base, ev);
    assert.equal(n, base, code);
    assert.equal(eff[0].type, 'REJECTED');
    assert.equal(eff[0].code, code);
  }
  assert.equal(sha256(base), h);
  const [bad, eff] = step(null, MAIN[0]);
  assert.equal(bad, null);
  assert.equal(eff[0].code, 'BAD_STATE');
});

test('golden: duplicate eventId is skipped and the state is byte-identical', () => {
  const base = play(step, MAIN.slice(0, 6)).at(-1).state;
  const [n, eff] = step(base, EV.mut);
  assert.equal(n, base);
  assert.deepEqual(eff, [{ type: 'SKIPPED', reason: 'DUPLICATE_EVENT', eventId: 'e6' }]);
});

test('golden: mutant noopStep is killed', () => {
  const noopStep = (s) => [s, []];
  assert.ok(accept(noopStep).length > 0);
});

test('golden: mutant that forgets to wake cold origins is killed', () => {
  const noWake = (s, e) => {
    const [n, eff] = step(s, e);
    if (e.type !== 'ADVANCE_TICK') return [n, eff];
    return [{ ...n, origins: s.origins }, eff.filter((x) => x.type !== 'ORIGIN_WOKEN' && x.type !== 'OBLIGATION_FIRED')];
  };
  const fails = accept(noWake);
  assert.ok(fails.length > 0);
  assert.ok(fails.includes('fired exactly once'));
});

test('golden: mutant that fires the obligation twice is killed', () => {
  const twice = (s, e) => {
    const [n, eff] = step(s, e);
    const f = eff.find((x) => x.type === 'OBLIGATION_FIRED');
    return f ? [n, [...eff, f]] : [n, eff];
  };
  assert.ok(accept(twice).length > 0);
});
