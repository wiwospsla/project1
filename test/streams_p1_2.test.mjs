import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInitialState, step } from '../src/core/kernel.mjs';
import { createThreeStreamState, stepThreeStreams } from '../src/streams/arbiter.mjs';
import { createAuthorState, applySimToAuthor, computeSuspense, pairKey } from '../src/streams/author.mjs';
import { createGameState, computeLegalActions, evaluateReflexiveShift, selectReflexiveAction } from '../src/streams/game.mjs';
import { createSimState, applyGameToSim } from '../src/streams/simulation.mjs';
import { CONTRACT_PRIORITY } from '../src/streams/protocol.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const BASE = [
  { type: 'REGISTER_ORIGIN', spec: { id: 'aran', kind: 'CHARACTER', resources: { food: 20, trust: 5000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'lin', kind: 'CHARACTER', resources: { food: 2, trust: 50000 } } },
  { type: 'REGISTER_ORIGIN', spec: { id: 'council', kind: 'INSTITUTION', resources: { food: 5, trust: 4000 } } },
];

const makeWorld = (extra = []) => {
  let w = createInitialState();
  [...BASE, ...extra].forEach((e, i) => {
    w = step(w, { ...e, eventId: `w-${i}` })[0];
  });
  return w;
};

const withAuthor = (debt, resentment) => ({
  ...createAuthorState(),
  debts: { aran: debt },
  relations: { [pairKey('aran', 'lin')]: { trust: 0, interest: 0, secret: 0, owe: 0, gratitude: 9000, resentment } },
});

const legalOf = (world, author) => computeLegalActions(world, author, createGameState(), 'aran');
const kindsOf = (r) => r.legal.map((a) => a.kind);
const blockedOf = (r, kind) => r.blocked.find((b) => b.kind === kind);

test('A->G ablation: D>=6000 unlocks SHOWDOWN, below it stays blocked', () => {
  const w = makeWorld();
  assert.ok(!kindsOf(legalOf(w, withAuthor(5999, 0))).includes('SHOWDOWN'));
  assert.equal(blockedOf(legalOf(w, withAuthor(5999, 0)), 'SHOWDOWN').blockedReason, 'DEBT_TOO_LOW');
  assert.ok(kindsOf(legalOf(w, withAuthor(6000, 0))).includes('SHOWDOWN'));
  assert.ok(kindsOf(legalOf(w, withAuthor(10000, 0))).includes('SHOWDOWN'));
});

test('A->G ablation: R>=7000 bans PEACEFUL_APPEAL and gratitude can coexist with resentment', () => {
  const w = makeWorld();
  assert.ok(kindsOf(legalOf(w, withAuthor(0, 6999))).includes('PEACEFUL_APPEAL'));
  const high = legalOf(w, withAuthor(0, 7000));
  assert.ok(!kindsOf(high).includes('PEACEFUL_APPEAL'));
  assert.equal(blockedOf(high, 'PEACEFUL_APPEAL').blockedReason, 'RESENTMENT_TOO_HIGH');
  assert.equal(withAuthor(0, 7000).relations['aran|lin'].gratitude, 9000);
});

test('A->G ablation: claimCost = baseCost + floor(R/1000)', () => {
  const w = makeWorld();
  const costOf = (r) => legalOf(w, withAuthor(0, r)).legal.find((a) => a.kind === 'PEACEFUL_APPEAL');
  const c0 = costOf(0);
  assert.equal(c0.claimCost, c0.baseCost);
  assert.equal(costOf(3999).claimCost, c0.baseCost + 3);
  assert.equal(costOf(4000).claimCost, c0.baseCost + 4);
  assert.equal(costOf(6999).claimCost, c0.baseCost + 6);
});

test('A->G knowledge clock: facts unknown to the actor are not readable', () => {
  const fact = { type: 'RECORD_FACT', fact: { factId: 'f-late', subject: 'lin', predicate: 'hidden', value: 1, status: 'explicit',
    visibleTo: [{ originId: 'council', delay: 5 }] } };
  const w = makeWorld([fact]);
  assert.ok(!legalOf(w, createAuthorState()).knownFactIds.includes('f-late'));
});

test('G->S ablation: SECRET_AID deducts food now and lands P += 2*x*100 after exactly 2 ticks', () => {
  const w0 = makeWorld();
  const s0 = createThreeStreamState();
  const r1 = stepThreeStreams(w0, s0, { kind: 'SECRET_AID', actorId: 'aran' });
  assert.equal(r1.adt.tag, 'OK');
  assert.equal(r1.worldState.origins.aran.resources.food, 18);
  assert.equal(r1.streamState.sim.pressure, 0);
  assert.equal(r1.streamState.sim.pendingDelays.length, 1);
  assert.equal(r1.streamState.sim.pendingDelays[0].arriveTick, w0.worldTick + 2);
  const r2 = stepThreeStreams(r1.worldState, r1.streamState, { kind: 'WAIT', actorId: 'aran' });
  assert.equal(r2.adt.tag, 'OK');
  assert.equal(r2.streamState.sim.pressure, 400);
  assert.equal(r2.streamState.sim.pendingDelays.length, 0);
  const none = stepThreeStreams(w0, s0, { kind: 'WAIT', actorId: 'aran' });
  const none2 = stepThreeStreams(none.worldState, none.streamState, { kind: 'WAIT', actorId: 'aran' });
  assert.equal(none2.streamState.sim.pressure, 0);
});

test('G->S pure: applyGameToSim does not mutate its inputs and non-aid actions schedule nothing', () => {
  const w = makeWorld();
  const sim = createSimState();
  const before = JSON.stringify(sim);
  const a = applyGameToSim(w, sim, { kind: 'SECRET_AID', actorId: 'aran', x: 2, factId: 'secret-1' });
  assert.equal(JSON.stringify(sim), before);
  assert.equal(a.simState.pendingDelays[0].deltaPressure, 400);
  assert.equal(applyGameToSim(w, sim, { kind: 'PUBLIC_AUDIT', actorId: 'aran' }).simState.pendingDelays.length, 0);
});

test('S->A ablation: D, R and the foreshadow window follow the frozen equations', () => {
  const author = { ...createAuthorState(), foreshadows: [{ id: 'fs', causeFactId: 'x1', hint: 'h', revealed: false, windowOpen: false }] };
  const idle = applySimToAuthor(author, { undercurrentArrived: 0, jointBurst: 0, burstFactId: 'x1' });
  assert.equal(idle.debts.aran, 0);
  assert.equal(idle.foreshadows[0].windowOpen, false);
  const under = applySimToAuthor(author, { undercurrentArrived: 400 });
  assert.equal(under.debts.aran, 400);
  const burst = applySimToAuthor(author, { undercurrentArrived: 400, jointBurst: 1, burstFactId: 'x1' });
  assert.equal(burst.debts.aran, 400 + 1500);
  assert.equal(burst.relations['aran|lin'].resentment, 1000);
  assert.equal(burst.foreshadows[0].windowOpen, true);
  const wrong = applySimToAuthor(author, { jointBurst: 1, burstFactId: 'other' });
  assert.equal(wrong.foreshadows[0].windowOpen, false);
  const capped = applySimToAuthor({ ...author, debts: { aran: 9900 } }, { undercurrentArrived: 500, jointBurst: 1 });
  assert.equal(capped.debts.aran, 10000);
});

test('A3 suspense: fewer visible feasible solutions give higher suspense', () => {
  assert.ok(computeSuspense(1).score > computeSuspense(3).score);
  assert.ok(computeSuspense(3).score > computeSuspense(5).score);
  assert.ok(Number.isInteger(computeSuspense(2).score));
});

test('G4 ablation: identical outside conditions, secondOrderActive true vs false choose different actions', () => {
  const origin = { reflexiveSelf: { secondOrderDesires: ['be_someone_who_shares'] } };
  const on = evaluateReflexiveShift(origin, 6000, true);
  const off = evaluateReflexiveShift(origin, 6000, false);
  assert.equal(on.mode, 'AWAKENING');
  assert.equal(off.mode, 'DISTORTION');
  assert.equal(on.reversedSelfPreservation, true);
  const legal = legalOf(makeWorld(), withAuthor(0, 0)).legal;
  const pickOn = selectReflexiveAction(legal, on);
  const pickOff = selectReflexiveAction(legal, off);
  assert.notEqual(pickOn, pickOff);
  assert.equal(evaluateReflexiveShift(origin, 4999, true).mode, 'STABLE');
  assert.equal(evaluateReflexiveShift({ reflexiveSelf: { secondOrderDesires: [] } }, 9000, true).mode, 'STABLE');
});

const playRoute = (kind) => {
  let w = makeWorld();
  let s = createThreeStreamState();
  for (let i = 0; i < 3; i += 1) {
    const r = stepThreeStreams(w, s, { kind, actorId: 'aran' });
    assert.equal(r.adt.tag, 'OK', kind);
    w = r.worldState;
    s = r.streamState;
  }
  const settle = stepThreeStreams(w, s, { kind: 'WAIT', actorId: 'aran' });
  return { world: settle.worldState, stream: settle.streamState };
};

test('two survival routes diverge in world, relation and debt trajectories', () => {
  const inst = playRoute('PUBLIC_AUDIT');
  const under = playRoute('SECRET_AID');
  assert.notEqual(inst.world.origins.aran.resources.food, under.world.origins.aran.resources.food);
  assert.notEqual(inst.world.origins.lin.resources.food, under.world.origins.lin.resources.food);
  assert.notEqual(inst.stream.author.debts.aran, under.stream.author.debts.aran);
  const relI = inst.stream.author.relations['aran|lin'];
  const relU = under.stream.author.relations['aran|lin'];
  assert.ok(relU.gratitude > relI.gratitude);
  assert.ok(relI.resentment > relU.resentment);
  assert.equal(inst.stream.sim.pressure, 0);
  assert.ok(under.stream.sim.pressure > 0);
});

test('contract priority table is frozen and ordered', () => {
  assert.ok(Object.isFrozen(CONTRACT_PRIORITY));
  assert.ok(CONTRACT_PRIORITY.INVARIANT > CONTRACT_PRIORITY.DUE_OBLIGATION);
  assert.ok(CONTRACT_PRIORITY.DUE_OBLIGATION > CONTRACT_PRIORITY.CONCURRENT_PROPOSAL);
});

const listMjs = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === 'node_modules' ? [] : listMjs(p);
    return d.name.endsWith('.mjs') ? [p] : [];
  });

const importsOf = (text) => [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
const rel = (p) => p.slice(ROOT.length + 1).replaceAll('\\', '/');
const FORBIDDEN_SPLIT = ".split('" + String.fromCharCode(92) + "n')";

test('static scan: DAG, line width, newline split and zero external dependency', () => {
  const files = [...listMjs(join(ROOT, 'src')), ...listMjs(join(ROOT, 'test'))];
  assert.ok(files.length >= 10);
  const mainThree = ['author.mjs', 'game.mjs', 'simulation.mjs'];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const name = rel(file);
    text.split(/\r?\n/).forEach((line, i) => assert.ok([...line].length <= 140, `${name}:${i + 1} exceeds 140 chars`));
    assert.ok(!text.includes(FORBIDDEN_SPLIT), `${name} uses a bare newline split`);
    const deps = importsOf(text);
    for (const d of deps) assert.ok(d.startsWith('.') || d.startsWith('node:'), `${name} imports external ${d}`);
    if (name.startsWith('src/core/')) assert.ok(!deps.some((d) => d.includes('streams')), `${name} imports streams`);
    if (mainThree.some((m) => name === 'src/streams/' + m)) {
      assert.ok(!deps.some((d) => /arbiter|cli|shell/.test(d)), `${name} imports arbiter/cli/shell`);
      assert.ok(!deps.some((d) => mainThree.some((m) => d === './' + m)), `${name} imports a sibling stream`);
    }
    if (name.startsWith('src/streams/') && !name.endsWith('arbiter.mjs')) assert.ok(!deps.some((d) => /cli/.test(d)), name);
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
});

test('streams are pure: no clock, randomness, globalThis or IO', () => {
  const banned = [/Date\.now/, /Math\.random/, /globalThis/, /node:fs/, /node:child_process/, /process\./];
  for (const file of listMjs(join(ROOT, 'src', 'streams'))) {
    const text = readFileSync(file, 'utf8');
    for (const re of banned) assert.ok(!re.test(text), `${rel(file)} matches ${re}`);
  }
});
