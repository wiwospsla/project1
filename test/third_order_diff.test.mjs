import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, step } from '../src/core/kernel.mjs';
import { createThreeStreamState, stepThreeStreams } from '../src/streams/arbiter.mjs';
import { computeThirdOrderDiff, BURST_DIFFUSION } from '../src/streams/simulation.mjs';

const BASE = [
  { type: 'REGISTER_ORIGIN', spec: { id: 'aran', kind: 'CHARACTER', resources: { food: 20, trust: 5000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'lin', kind: 'CHARACTER', resources: { food: 2, trust: 50000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'council', kind: 'INSTITUTION', resources: { food: 5, trust: 4000 } } },
];

const fact = (factId, predicate) => ({
  type: 'RECORD_FACT',
  fact: { factId, subject: 'council', predicate, value: 1, status: 'explicit', visibleTo: [{ originId: 'council', delay: 0 }] },
});
// Interventions change real world state only; the simulation must derive the burst on its own.
const INTERVENTIONS = {
  A: { type: 'MUTATE_RESOURCE', originId: 'council', key: 'food', delta: -4 },
  B: fact('ext-inquiry', 'audit_inquiry_active'),
  C: fact('ext-leak', 'secret_leak_arrived'),
};
const CELLS = ['none', 'A', 'B', 'C', 'AB', 'AC', 'BC', 'ABC'];

const run = (cell, enableThirdOrder) => {
  let w = createInitialState();
  const evs = [...BASE, ...[...cell.replace('none', '')].map((k) => INTERVENTIONS[k])];
  evs.forEach((e, i) => {
    w = step(w, { ...e, eventId: `i-${i}` })[0];
  });
  let s = createThreeStreamState({ enableThirdOrder });
  for (let i = 0; i < 2; i += 1) {
    const r = stepThreeStreams(w, s, { kind: 'WAIT', actorId: 'aran' });
    assert.equal(r.adt.tag, 'OK');
    w = r.worldState;
    s = r.streamState;
  }
  return s.sim;
};

test('16 full trajectories: third-order hyperedge gives I_ABC = burst increment, ablation gives 0', () => {
  const on = {};
  const off = {};
  const bursts = {};
  for (const c of CELLS) {
    const a = run(c, true);
    on[c] = a.cumulativeDiffusion;
    bursts[c] = a.burstCount;
    off[c] = run(c, false).cumulativeDiffusion;
  }
  assert.equal(Object.keys(on).length + Object.keys(off).length, 16);
  assert.notEqual(computeThirdOrderDiff(on), 0);
  assert.equal(computeThirdOrderDiff(on), BURST_DIFFUSION * bursts.ABC);
  assert.equal(computeThirdOrderDiff(off), 0);
  for (const c of CELLS.filter((x) => x !== 'ABC')) assert.equal(bursts[c], 0, c);
  assert.equal(bursts.ABC, 1);
});

test('computeThirdOrderDiff is the exact finite difference', () => {
  const o = { none: 1, A: 2, B: 3, C: 4, AB: 5, AC: 6, BC: 7, ABC: 20 };
  assert.equal(computeThirdOrderDiff(o), 20 - 5 - 6 - 7 + 2 + 3 + 4 - 1);
  assert.ok(Number.isNaN(computeThirdOrderDiff({ none: 1 })));
});
