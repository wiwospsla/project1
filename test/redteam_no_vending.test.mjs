import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialState, step } from '../src/core/kernel.mjs';
import { createThreeStreamState, stepThreeStreams } from '../src/streams/arbiter.mjs';
import { computeLegalActions, evaluateActionFrontier, GUARD_COUNTER_AT } from '../src/streams/game.mjs';

// aran also holds one fact nobody else has seen, so the information gap that PRESSURE_LEVERAGE needs always exists.
const SEED = [
  { type: 'REGISTER_ORIGIN', spec: { id: 'aran', kind: 'CHARACTER', resources: { food: 60, trust: 5000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'lin', kind: 'CHARACTER', resources: { food: 2, trust: 50000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'council', kind: 'INSTITUTION', resources: { food: 9, trust: 4000 } } },
  {
    type: 'RECORD_FACT',
    fact: {
      factId: 'ledger',
      subject: 'council',
      predicate: 'ledger_gap',
      value: 1,
      status: 'explicit',
      visibleTo: [{ originId: 'aran', delay: 0 }],
    },
  },
];

const initial = (debt = 0) => {
  let w = createInitialState();
  SEED.forEach((e, i) => {
    w = step(w, { ...e, eventId: `seed-${i}` })[0];
  });
  const s = createThreeStreamState();
  return { world: w, stream: { ...s, author: { ...s.author, debts: { aran: debt } } } };
};

const ALWAYS = (kind) => () => kind;
const CONDITIONAL = (world, stream) => (stream.author.debts.aran >= 4000 ? 'PRESSURE_LEVERAGE' : 'PUBLIC_AUDIT');

const STRATEGIES = [
  { name: 'always SECRET_AID', pick: ALWAYS('SECRET_AID'), debt: 0 },
  { name: 'always PUBLIC_AUDIT', pick: ALWAYS('PUBLIC_AUDIT'), debt: 0 },
  { name: 'always PRESSURE_LEVERAGE', pick: ALWAYS('PRESSURE_LEVERAGE'), debt: 0 },
  { name: 'conditional D>=4000 ? PRESSURE : AUDIT', pick: CONDITIONAL, debt: 3800 },
];

const STEPS = 12;

const play = (strategy) => {
  let { world, stream } = initial(strategy.debt);
  const trace = [];
  for (let i = 0; i < STEPS; i += 1) {
    const kind = strategy.pick(world, stream);
    const legal = computeLegalActions(world, stream.author, stream.game, 'aran');
    const ev = evaluateActionFrontier(legal.legal, legal.actorState);
    const mine = ev.entries.find((e) => e.kind === kind);
    const r = stepThreeStreams(world, stream, { kind, actorId: 'aran' });
    assert.equal(r.adt.tag, 'OK', `${strategy.name} step ${i}: ${r.adt.code}`);
    trace.push({
      kind,
      dominatedBy: mine ? mine.dominatedBy : [],
      legalKinds: legal.legal.map((a) => a.kind),
      beliefs: r.streamState.game.beliefs,
    });
    world = r.worldState;
    stream = r.streamState;
  }
  return { trace, world, stream };
};

const guard = (entry, npc) => (entry.beliefs[npc] ? entry.beliefs[npc].guardLevel : 0);

for (const strategy of STRATEGIES) {
  test(`red team: "${strategy.name}" is Pareto-dominated by another feasible action in some real situation`, () => {
    const { trace } = play(strategy);
    const exposed = trace.filter((t) => t.dominatedBy.length > 0 && t.dominatedBy.every((k) => t.legalKinds.includes(k)));
    assert.ok(exposed.length > 0, 'no situation where the script loses to an alternative');
    for (const t of exposed) assert.ok(!t.dominatedBy.includes(t.kind));
    const firstExposed = trace.indexOf(exposed[0]);
    const guards = trace.map((t) => Math.max(0, ...Object.keys(t.beliefs).map((n) => guard(t, n))));
    assert.ok(guards[firstExposed - 1] >= GUARD_COUNTER_AT, 'exposure must follow NPC counter-guard');
  });
}

test('red team: guardLevel rises one step per visible repeat and never falls', () => {
  for (const strategy of STRATEGIES.slice(0, 3)) {
    const { trace } = play(strategy);
    let prev = 0;
    for (const t of trace) {
      const g = Math.max(0, ...Object.keys(t.beliefs).map((n) => guard(t, n)));
      assert.ok(g >= prev && g - prev <= 1, `${strategy.name}: ${prev} -> ${g}`);
      prev = g;
    }
    assert.ok(prev >= GUARD_COUNTER_AT, strategy.name);
  }
});

test('red team: NPCs only counter what sits inside their own K_i', () => {
  const audit = play(STRATEGIES[1]).trace.at(-1);
  assert.ok(guard(audit, 'council') >= GUARD_COUNTER_AT);
  assert.equal(guard(audit, 'lin'), 0);
  assert.equal(audit.beliefs.lin.observed, 0);

  const pressure = play(STRATEGIES[2]).trace.at(-1);
  assert.ok(guard(pressure, 'lin') >= GUARD_COUNTER_AT);
  assert.equal(guard(pressure, 'council'), 0);
  assert.equal(pressure.beliefs.council.observed, 0);

  // Aid reaches council with a 2 tick delay and the world clock never moves while aid repeats.
  const aid = play(STRATEGIES[0]).trace.at(-1);
  assert.ok(guard(aid, 'lin') >= GUARD_COUNTER_AT);
  assert.equal(aid.beliefs.council.observed, 0);
});

test('red team: the conditional script really uses both branches', () => {
  const kinds = new Set(play(STRATEGIES[3]).trace.map((t) => t.kind));
  assert.ok(kinds.has('PUBLIC_AUDIT') && kinds.has('PRESSURE_LEVERAGE'));
});

test('red team: counter-pressure is specific to the repeated pattern, a fresh route is not penalised', () => {
  const { world, stream } = play(STRATEGIES[1]);
  const legal = computeLegalActions(world, stream.author, stream.game, 'aran');
  const ev = evaluateActionFrontier(legal.legal, legal.actorState);
  const audit = ev.entries.find((e) => e.kind === 'PUBLIC_AUDIT');
  const aid = ev.entries.find((e) => e.kind === 'SECRET_AID');
  assert.ok(audit.dominatedBy.length > 0);
  assert.equal(aid.vector[0], 3000);
  assert.ok(ev.frontier.length >= 2, 'frontier keeps several mutually non-dominated options');
});
