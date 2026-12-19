import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { stateHash } from '../src/core/kernel.mjs';
import {
  createReliefScenario, applyReliefCommand, getAvailableCommands, makeCommand, makeFreeTextCommand, evaluateEnding, logicMinutes,
} from '../src/scenarios/relief_30m.mjs';

const act = (s, id) => {
  const r = applyReliefCommand(s, makeCommand(s, id));
  assert.equal(r.tag, 'OK', `${id}: ${r.code}`);
  return r.value.scenarioState;
};
const run = (ids, s = createReliefScenario()) => ids.reduce(act, s);
const rep = (id, n) => Array.from({ length: n }, () => id);

test('initial world: registered origins, council folded cold with a tick-4 promise', () => {
  const s = createReliefScenario();
  const o = s.worldState.origins;
  assert.deepEqual(Object.keys(o).sort(), ['aran', 'chen', 'council', 'face_norm', 'lin', 'mayor', 'relief_inst']);
  assert.equal(o.council.lod, 'COLD_COMPRESSED');
  assert.equal(o.council.boundaryProxy.obligations[0].dueTick, 4);
  assert.deepEqual(o.relief_inst.resources, { budget: 6000, fairness: 5000 });
  assert.equal(s.stock, 8);
  assert.ok(getAvailableCommands(s).length >= 3);
});

test('three main endings are reachable from the same initial state', () => {
  const collapse = run(rep('SECRET_AID', 8));
  assert.equal(collapse.ending, 'ENDING_COLLAPSE_EXPOSED');
  assert.equal(collapse.stock, 0);
  const underground = run([...rep('SECRET_AID', 3), ...rep('PUBLIC_AUDIT', 9)]);
  assert.equal(underground.ending, 'ENDING_UNDERGROUND_SOLIDARITY');
  assert.ok(underground.auditTriggered);
  const institution = run(rep('PUBLIC_AUDIT', 12));
  assert.equal(institution.ending, 'ENDING_INSTITUTION_SURVIVED');
  const fragile = run(rep('NEGOTIATE', 12));
  assert.equal(fragile.ending, 'ENDING_FRAGILE_BALANCE');
  assert.equal(institution.decisions, 12);
  assert.equal(logicMinutes(institution), 30);
  assert.equal(evaluateEnding(createReliefScenario()), null);
});

test('joint burst path: audit + frozen grant + resentment, then debt >= 7000 collapses', () => {
  const s = run([...rep('SECRET_AID', 3), ...rep('COMPROMISE', 4), ...rep('DELAY', 5)]);
  assert.equal(s.auditTriggered, true);
  assert.equal(s.grantFrozen, true);
  assert.equal(s.jointBurst, 1);
  assert.ok(s.debt >= 7000);
  assert.equal(s.ending, 'ENDING_COLLAPSE_EXPOSED');
});

test('anti forced convergence: early negotiation legitimizes the books and blocks the act-5 audit', () => {
  const s = run(['SECRET_AID', 'NEGOTIATE', 'SECRET_AID', 'SECRET_AID', ...rep('DELAY', 8)]);
  assert.equal(s.legitimized, true);
  assert.ok(s.debt >= 3000, 'debt is high enough that the audit would fire without legitimization');
  assert.equal(s.auditTriggered, false);
  assert.equal(s.jointBurst, 0);
  assert.equal(s.worldState.origins.face_norm.resources.oweCount, 1, 'only the first, pre-legitimization aid counted');
  const guilty = run(['SECRET_AID', 'SECRET_AID', ...rep('DELAY', 8)]);
  assert.equal(guilty.auditTriggered, true);
});

test('cold council wakes at tick 4, syncs an authorization fact, keeps secrets, institutions persist as integers', () => {
  const s = run([...rep('SECRET_AID', 2), ...rep('PUBLIC_AUDIT', 6)]);
  const w = s.worldState;
  assert.equal(w.worldTick, 4);
  assert.equal(w.origins.council.lod, 'HOT_CONE');
  assert.equal(w.origins.council.obligations[0].fired, true);
  const known = w.knowledge.council;
  const authIds = Object.keys(known).filter((f) => w.facts[f].predicate === 'grant_authorization');
  assert.equal(authIds.length, 1);
  assert.ok(known[authIds[0]] <= w.worldTick);
  const secrets = Object.keys(w.facts).filter((f) => w.facts[f].predicate === 'secret_aid');
  assert.equal(secrets.length, 2);
  for (const f of secrets) assert.ok(!(f in known), 'council must not learn the secret aid');
  assert.ok(Object.keys(w.knowledge.chen).some((f) => w.facts[f].predicate === 'secret_aid'), 'chen keeps the ledger');
  assert.ok(Object.keys(w.knowledge.lin).length > 0);
  const m = run(['COMPROMISE']);
  assert.ok(Object.keys(m.worldState.knowledge.mayor).length === 1);
  assert.equal(m.worldState.origins.relief_inst.resources.budget, 4000);
  const r = run(['REFUSE', 'SECRET_AID']);
  assert.equal(r.worldState.origins.face_norm.resources.faceScore, 4500);
  assert.equal(r.worldState.origins.face_norm.resources.oweCount, 1);
  for (const id of ['relief_inst', 'face_norm']) {
    assert.ok(Object.values(w.origins[id].resources).every(Number.isSafeInteger));
  }
});

test('commands: duplicate is SKIP, stale baseSeq is ERR, free text parses or leaves the clock untouched', () => {
  const s0 = createReliefScenario();
  const cmd = makeCommand(s0, 'DELAY');
  const s1 = applyReliefCommand(s0, cmd).value.scenarioState;
  assert.equal(applyReliefCommand(s1, cmd).tag, 'SKIP');
  const stale = makeCommand(s1, 'DELAY');
  assert.deepEqual(applyReliefCommand(s1, { ...stale, baseSeq: stale.baseSeq - 1 }).code, 'STALE_BASE_SEQ');
  const before = stateHash(s1.worldState);
  const lost = applyReliefCommand(s1, makeFreeTextCommand(s1, '随便聊聊天气'));
  assert.equal(lost.tag, 'OK');
  assert.equal(lost.value.unparsed, true);
  assert.ok(lost.value.options.length >= 3);
  assert.equal(lost.value.scenarioState.decisions, s1.decisions);
  assert.equal(stateHash(lost.value.scenarioState.worldState), before);
  const parsed = applyReliefCommand(s1, makeFreeTextCommand(s1, '我想秘密拨一点粮'));
  assert.equal(parsed.value.action, 'SECRET_AID');
  assert.equal(parsed.value.scenarioState.stock, 7);
  assert.equal(applyReliefCommand(s1, { ...cmd, commandId: 'zz', kind: 'NOPE' }).code, 'BAD_COMMAND');
  assert.equal(s1.decisions, 1, 'input state is not mutated');
  const empty = run(rep('SECRET_AID', 8));
  assert.equal(applyReliefCommand(empty, makeCommand({ ...empty, decisions: 99 }, 'DELAY')).code, 'GAME_OVER');
});

const cycleStep = (s, i) => {
  const fresh = s.ending !== null ? createReliefScenario() : s;
  const id = ['SECRET_AID', 'PUBLIC_AUDIT', 'DELAY', 'NEGOTIATE', 'REFUSE', 'COMPROMISE'][i % 6];
  const r = applyReliefCommand(fresh, makeCommand(fresh, id));
  return r.tag === 'OK' ? r.value.scenarioState : fresh;
};

test('performance red lines: P95 <= 16ms over 200 steps and RSS growth <= 32MiB between step 50 and 350', () => {
  let s = createReliefScenario();
  for (let i = 0; i < 20; i += 1) s = cycleStep(s, i);
  const times = [];
  for (let i = 0; i < 200; i += 1) {
    const t0 = performance.now();
    s = cycleStep(s, i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[189] <= 16, `p95 ${times[189]}ms`);
  let rss50 = 0;
  let rss350 = 0;
  s = createReliefScenario();
  for (let i = 1; i <= 350; i += 1) {
    s = cycleStep(s, i);
    if (i === 50) rss50 = process.memoryUsage().rss;
    if (i === 350) rss350 = process.memoryUsage().rss;
  }
  assert.ok(rss350 - rss50 <= 32 * 1024 * 1024, `rss growth ${rss350 - rss50}`);
});
