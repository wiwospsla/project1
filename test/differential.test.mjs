import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, step, recomputeFromScratch, stateHash } from '../src/core/kernel.mjs';

const lcg = (seed) => {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s % n;
  };
};

const IDS = ['A', 'B', 'C', 'D', 'E'];

const genEvents = (seed, count) => {
  const rnd = lcg(seed);
  const events = [];
  const pick = () => IDS[rnd(IDS.length)];
  for (let i = 0; i < count; i += 1) {
    const eventId = 'g' + i;
    const k = rnd(14);
    let ev;
    if (k <= 2) {
      const obligations = rnd(2) === 0 ? [{ id: 'ob' + i, dueTick: 1 + rnd(25), targetId: pick() }] : [];
      ev = { eventId, type: 'REGISTER_ORIGIN', spec: { id: pick(), kind: 'CHARACTER', resources: { gold: rnd(20) }, obligations } };
    } else if (k === 3) {
      const a = pick();
      const edge = { id: 'h' + rnd(4), members: [a, pick()], kind: 'PACT', condition: null, effect: null };
      ev = { eventId, type: 'ADD_HYPEREDGE', edge };
    } else if (k <= 5) {
      ev = { eventId, type: 'MUTATE_RESOURCE', originId: pick(), key: 'gold', delta: rnd(30) - 12 };
    } else if (k === 6) {
      ev = { eventId, type: 'FOLD_ORIGIN', originId: pick() };
    } else if (k <= 8) {
      ev = { eventId, type: 'ADVANCE_TICK', delta: rnd(6) };
    } else if (k <= 10) {
      const visibleTo = [{ originId: pick(), delay: rnd(4) }];
      const fact = { factId: 'f' + rnd(8), subject: pick(), predicate: 'is', value: rnd(5), status: 'explicit', visibleTo };
      ev = { eventId, type: 'RECORD_FACT', fact };
    } else if (k === 11 && events.length > 0) {
      ev = { ...events[rnd(events.length)] };
    } else if (k === 12) {
      ev = { eventId, type: 'BOGUS' };
    } else {
      ev = { eventId, type: 'MUTATE_RESOURCE', originId: pick(), key: 'gold', delta: -1000 };
    }
    events.push(ev);
  }
  return events;
};

const runAll = (events) => {
  let s = createInitialState({ worldId: 'diff' });
  for (const e of events) s = step(s, e)[0];
  return s;
};

test('differential: every incremental step equals the independent full recomputation (80 events)', () => {
  const initial = createInitialState({ worldId: 'diff' });
  const events = genEvents(20260101, 80);
  let s = initial;
  const kinds = new Set();
  for (let i = 0; i < events.length; i += 1) {
    const [n, eff] = step(s, events[i]);
    kinds.add(eff[0].type);
    s = n;
    assert.deepStrictEqual(s, recomputeFromScratch(initial, events.slice(0, i + 1)), 'diverged at step ' + i);
  }
  assert.ok(kinds.has('APPLIED') && kinds.has('REJECTED') && kinds.has('SKIPPED'), 'sequence must mix legal, illegal and duplicate events');
  assert.ok(s.seq > 10);
  assert.ok(Object.values(s.origins).some((o) => o.lod === 'COLD_COMPRESSED' || o.obligations.some((x) => x.fired)));
});

test('differential: other seeds also agree with full recomputation', () => {
  const initial = createInitialState({ worldId: 'diff' });
  for (const seed of [1, 7, 42, 1234]) {
    const events = genEvents(seed, 60);
    assert.deepStrictEqual(runAll(events), recomputeFromScratch(initial, events), 'seed ' + seed);
  }
});

test('differential: 100 repeated runs end with the same stateHash', () => {
  const events = genEvents(20260101, 80);
  const first = stateHash(runAll(events));
  assert.match(first, /^[0-9a-f]{64}$/);
  for (let i = 0; i < 100; i += 1) {
    assert.equal(stateHash(runAll(events)), first);
    assert.equal(stateHash(recomputeFromScratch(createInitialState({ worldId: 'diff' }), events)), first);
  }
});
