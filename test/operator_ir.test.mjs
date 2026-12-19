import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, step } from '../src/core/kernel.mjs';
import {
  OPCODES, OBJECTS, DISCIPLINES, REGISTRY, unfoldOperator, inferOperators, falsifyHypothesis,
} from '../src/ir/operator_ir.mjs';

const world = () => {
  let w = createInitialState();
  const specs = [
    { id: 'a', kind: 'CHARACTER', resources: { food: 5 } },
    { id: 'b', kind: 'CHARACTER', resources: { food: 1 } },
  ];
  specs.forEach((spec, i) => {
    w = step(w, { type: 'REGISTER_ORIGIN', eventId: 'r' + i, spec })[0];
  });
  return w;
};

test('five whitelisted operators map to legal kernel events', () => {
  assert.deepEqual([...OPCODES], ['MUTATE_RESOURCE', 'RECORD_FACT', 'FOLD_ORIGIN', 'ADVANCE_TICK', 'ADD_HYPEREDGE']);
  const w = world();
  const fact = { factId: 'f1', subject: 'a', predicate: 'p', value: 1, status: 'explicit', visibleTo: [{ originId: 'a', delay: 0 }] };
  const ops = [
    { opcode: 'MUTATE_RESOURCE', eventId: 'o1', originId: 'a', key: 'food', delta: -1 },
    { opcode: 'RECORD_FACT', eventId: 'o2', fact },
    { opcode: 'FOLD_ORIGIN', eventId: 'o3', originId: 'b' },
    { opcode: 'ADVANCE_TICK', eventId: 'o4', delta: 2 },
    { opcode: 'ADD_HYPEREDGE', eventId: 'o5', edge: { id: 'e1', members: ['a', 'b'], kind: 'PACT' } },
  ];
  for (const op of ops) {
    const r = unfoldOperator(w, op);
    assert.equal(r.tag, 'OK', op.opcode);
    assert.equal(r.value.compiledEvent.type, op.opcode);
    assert.equal(r.value.nextState.seq, w.seq + 1);
  }
  assert.equal(unfoldOperator(w, { opcode: 'EVIL', eventId: 'x' }).code, 'OPCODE_NOT_WHITELISTED');
  assert.equal(unfoldOperator(w, { opcode: 'ADVANCE_TICK', eventId: '' }).code, 'EVENT_ID_REQUIRED');
  const bad = unfoldOperator(w, { opcode: 'MUTATE_RESOURCE', eventId: 'o9', originId: 'b', key: 'food', delta: -5 });
  assert.equal(bad.tag, 'ERR');
  assert.equal(bad.code, 'NEGATIVE_RESOURCE');
});

// Mixed-evidence log that gives every discipline at least one surviving candidate.
const LOG = [
  { id: 'o1', decision: 'ACT', resourceDelta: -1, relationDelta: 1000, principle: 'BREAK', factId: 'f1', subjects: ['lin', 'chen'],
    belief: { topic: 'care', stance: 'ASSERT' }, requires: null, level: 0, triggered: false },
  { id: 'o2', decision: 'ACT', resourceDelta: -1, relationDelta: -500, principle: 'OBEY', factId: 'f2', subjects: ['lin'],
    belief: { topic: 'care', stance: 'RETRACT' }, requires: 'o1', level: 1500, triggered: false },
  { id: 'o3', decision: 'DELAY', resourceDelta: 0, relationDelta: 0, principle: 'NONE', factId: null, subjects: ['chen'],
    belief: null, requires: null, level: 3000, triggered: true },
  { id: 'o4', decision: 'ACT', resourceDelta: -1, relationDelta: 500, principle: 'OBEY', factId: 'f4', subjects: ['lin'],
    belief: null, requires: 'o2', level: 3500, triggered: true },
];

test('4 objects x 3 disciplines: 12 cells, distinct algorithms, zero-support elimination, deterministic order', () => {
  let cells = 0;
  for (const obj of OBJECTS) {
    const r = inferOperators(obj, LOG);
    assert.equal(r.tag, 'OK');
    for (const d of DISCIPLINES) {
      const list = r.value.byDiscipline[d];
      assert.ok(list.length > 0, `${obj}/${d}`);
      assert.ok(list.every((c) => c.discipline === d && c.objectKind === obj && c.opcode === REGISTRY[obj][d]));
      assert.ok(list.every((c) => c.supportCount > 0 && c.evidenceIds.length === c.supportCount));
      for (let i = 1; i < list.length; i += 1) {
        const [p, q] = [list[i - 1], list[i]];
        const ordered = p.supportCount > q.supportCount ||
          (p.supportCount === q.supportCount && (p.counterCount < q.counterCount || (p.counterCount === q.counterCount && p.id < q.id)));
        assert.ok(ordered, `order ${p.id} ${q.id}`);
      }
      cells += 1;
    }
  }
  assert.equal(cells, 12);
  const r = inferOperators('PERSON', LOG).value.byDiscipline;
  const names = (d) => r[d].map((c) => c.name);
  assert.ok(names('PHILOSOPHY').includes('DEONTOLOGY') && names('PHILOSOPHY').includes('CONSEQUENTIALISM'));
  assert.ok(names('LOGIC').includes('NON_MONOTONIC') && names('LOGIC').includes('DEDUCTIVE'));
  assert.ok(names('LOGIC').includes('PARACONSISTENT'));
  assert.deepEqual(names('THINKING'), ['EVIDENCE_BASED', 'CROSS_SUBJECT', 'DELAYED_DECISION']);
  assert.ok(r.PHILOSOPHY.every((c) => c.rivals.length === r.PHILOSOPHY.length - 1));
  const deontic = r.PHILOSOPHY.find((c) => c.name === 'DEONTOLOGY');
  assert.deepEqual(deontic.evidenceIds, ['o2', 'o4']);
  assert.deepEqual(deontic.counterIds, ['o1']);
  assert.deepEqual(inferOperators('PERSON', LOG), inferOperators('PERSON', LOG));
  const none = inferOperators('PERSON', [LOG[2]]).value.byDiscipline;
  assert.ok(!none.PHILOSOPHY.some((c) => c.name === 'DEONTOLOGY'), 'zero-support candidates are eliminated');
  assert.equal(inferOperators('GOD', LOG).code, 'BAD_OBJECT_KIND');
  assert.equal(inferOperators('PERSON', null).code, 'BAD_OBSERVATION_LOG');
});

const fixture = () =>
  Array.from({ length: 10 }, (_, i) => ({
    id: 'e' + (i + 1),
    decision: 'ACT',
    resourceDelta: -1,
    relationDelta: 1000,
    principle: 'BREAK',
    factId: 'f' + i,
    subjects: ['lin'],
    belief: null,
    requires: null,
    level: i * 1000,
    triggered: i * 1000 >= 3000,
  }));

test('10-step fixture: infer on first 6, blind test last 4, two planted contradictions are falsified', () => {
  const all = fixture();
  const train = all.slice(0, 6);
  const held = all.slice(6);
  const cands = inferOperators('PERSON', train).value.candidates;
  const top = cands.find((c) => c.name === 'CONSEQUENTIALISM');
  assert.equal(top.expectedDeltaSign, -1);
  assert.equal(top.threshold, 3000);
  assert.deepEqual(falsifyHypothesis(top, held), { falsified: false, mismatches: [] });
  const flipped = falsifyHypothesis({ ...top, expectedDeltaSign: 1 }, held);
  assert.equal(flipped.falsified, true);
  assert.ok(flipped.mismatches.every((m) => m.reason === 'DELTA_SIGN'));
  const wrongThreshold = falsifyHypothesis({ ...top, threshold: 9000 }, held);
  assert.equal(wrongThreshold.falsified, true);
  assert.ok(wrongThreshold.mismatches.some((m) => m.reason === 'THRESHOLD'));
});
