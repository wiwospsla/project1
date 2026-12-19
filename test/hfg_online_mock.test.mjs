import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unfoldOperator } from '../src/ir/operator_ir.mjs';
import { createReliefScenario, makeCommand, makeFreeTextCommand, scenarioHash } from '../src/scenarios/relief_30m.mjs';
import {
  routeTier, computePrefixCacheKey, validateCandidateProposal, createHfgSession, replayRecorded,
} from '../src/shell/hfg_adapter.mjs';

const base = () => createReliefScenario();
const withScores = (patch) => ({ ...base(), ...patch });
const kinds = (k) => ({ kind: k });

test('routeTier: all four tiers hit, in strict first-match order', () => {
  const s = base();
  assert.equal(routeTier({ hasLlm: false, remainingBudget: 6, cmd: kinds('FREE_TEXT'), scenarioState: s }), 'L0');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 0, cmd: kinds('FREE_TEXT'), scenarioState: s }), 'L0');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('DELAY'), scenarioState: withScores({ debt: 9000 }) }), 'L0');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('REFUSE'), scenarioState: withScores({ jointBurst: 1 }) }), 'L0');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('ACTION'), scenarioState: withScores({ jointBurst: 1 }) }), 'L3');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('ACTION'), scenarioState: withScores({ debt: 6000 }) }), 'L3');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 1, cmd: kinds('NEGOTIATE'), scenarioState: s }), 'L3');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('ACTION'), scenarioState: withScores({ debt: 5000 }) }), 'L2');
  const act = kinds('ACTION');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: act, scenarioState: withScores({ resentment: 5000 }) }), 'L2');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: act, scenarioState: withScores({ auditTriggered: true }) }), 'L2');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('FREE_TEXT'), scenarioState: s }), 'L1');
  assert.equal(routeTier({ hasLlm: true, remainingBudget: 5, cmd: kinds('ACTION'), scenarioState: s }), 'L0');
});

test('prefixCacheKey depends only on static material, never on worldTick or K_i', () => {
  const rules = { fixedPoint: 10000, acts: 6 };
  const seeds = { aran: 'steward', lin: 'sister' };
  const schema = { type: 'object', required: ['opcode'] };
  const k1 = computePrefixCacheKey(rules, seeds, schema);
  assert.match(k1, /^[0-9a-f]{64}$/);
  const later = [base(), withScores({ decisions: 7 })];
  for (const s of later) assert.equal(computePrefixCacheKey(rules, seeds, schema), k1, String(s.decisions));
  assert.notEqual(computePrefixCacheKey({ ...rules, acts: 7 }, seeds, schema), k1);
  assert.equal(computePrefixCacheKey({ acts: 6, fixedPoint: 10000 }, seeds, schema), k1, 'key order is canonical');
});

const secretFact = (id, who, delay) => ({
  opcode: 'RECORD_FACT',
  eventId: 'e-' + id,
  fact: {
    factId: id,
    subject: 'mayor',
    predicate: 'secret',
    value: 1,
    status: 'explicit',
    visibleTo: who.map((originId) => ({ originId, delay })),
  },
});

const MINT = { opcode: 'MUTATE_RESOURCE', eventId: 'llm-mint', originId: 'aran', key: 'food', delta: 5 };

test('critics reject minting, unknown opcodes, and cognitive leaks of secret or future facts', () => {
  let s = base();
  s = { ...s, worldState: unfoldOperator(s.worldState, secretFact('hidden', ['mayor'], 0)).value.nextState };
  s = { ...s, worldState: unfoldOperator(s.worldState, secretFact('future', ['aran'], 3)).value.nextState };
  const w = s.worldState;
  const check = (c) => validateCandidateProposal(w, s, c, 'aran');
  assert.equal(check(MINT).code, 'FORBIDDEN_RESOURCE_MINT');
  assert.equal(check({ ...MINT, key: 'budget', originId: 'relief_inst' }).code, 'FORBIDDEN_RESOURCE_MINT');
  assert.equal(check({ opcode: 'DROP_TABLE', eventId: 'x' }).code, 'OPCODE_NOT_WHITELISTED');
  const note = { opcode: 'ADVANCE_TICK', eventId: 'llm-n', delta: 1 };
  assert.equal(check({ ...note, citesFactIds: ['hidden'] }).code, 'COGNITIVE_LEAK');
  assert.equal(check({ ...note, citesFactIds: ['future'] }).code, 'COGNITIVE_LEAK');
  assert.equal(check({ ...note, citesFactIds: ['no-such-fact'] }).code, 'COGNITIVE_LEAK');
  const over = { opcode: 'MUTATE_RESOURCE', eventId: 'llm-over', originId: 'aran', key: 'food', delta: -99 };
  assert.equal(check(over).code, 'ILLEGAL_TRANSITION');
  assert.equal(check({ opcode: 'MUTATE_RESOURCE', eventId: 'llm-ok', originId: 'aran', key: 'food', delta: -1 }).tag, 'OK');
});

test('all candidates rejected: retry once, then explicit L0 fallback with fallbackUsed', async () => {
  const bad = [MINT, { opcode: 'ADVANCE_TICK', eventId: 'llm-leak', citesFactIds: ['ghost'] }];
  let calls = 0;
  const hfg = createHfgSession({ llm: () => (calls += 1, bad), maxApiCalls: 6 });
  const s = base();
  const r = await hfg.step(s, makeFreeTextCommand(s, '公开审计'));
  assert.equal(r.tag, 'OK');
  assert.equal(r.value.fallbackUsed, true);
  assert.equal(calls, 2, 'exactly one retry');
  assert.equal(hfg.getUsedCalls(), 2);
  assert.equal(r.value.rejectedCandidates.length, 4);
  assert.deepEqual([...new Set(r.value.rejectedCandidates.map((c) => c.code))].sort(), ['COGNITIVE_LEAK', 'FORBIDDEN_RESOURCE_MINT']);
  assert.equal(r.value.scenarioState.decisions, 1, 'the player command still ran through the deterministic L0 path');
  assert.equal(r.value.scenarioState.stock, 8, 'no minted stock');
  const tight = createHfgSession({ llm: () => bad, maxApiCalls: 1 });
  const r2 = await tight.step(s, makeFreeTextCommand(s, '公开审计'));
  assert.equal(r2.value.fallbackUsed, true);
  assert.equal(tight.getUsedCalls(), 1, 'budget is never exceeded');
});

test('adopted online operators change the world for good and replay without the LLM matches every stateHash', async () => {
  const note = {
    opcode: 'RECORD_FACT',
    eventId: 'llm-note-1',
    fact: {
      factId: 'llm-fact-1',
      subject: 'lin',
      predicate: 'rumor',
      value: 7,
      status: 'hypothesis',
      visibleTo: [{ originId: 'lin', delay: 0 }],
    },
    citesFactIds: [],
  };
  const llm = (req) => (req.tier === 'L1' ? [MINT, note] : []);
  const hfg = createHfgSession({ llm, maxApiCalls: 6 });
  let s = base();
  const init = s;
  const r = await hfg.step(s, makeFreeTextCommand(s, '公开审计'));
  assert.equal(r.tag, 'OK');
  assert.equal(r.value.mode, 'ONLINE');
  assert.equal(r.value.rejectedCandidates.length, 1);
  s = r.value.scenarioState;
  assert.ok('llm-fact-1' in s.worldState.facts, 'online operator is permanent in the world');
  for (const id of ['DELAY', 'SECRET_AID', 'DELAY']) {
    const x = await hfg.step(s, makeCommand(s, id));
    assert.equal(x.tag, 'OK', id);
    s = x.value.scenarioState;
  }
  const log = hfg.getRecordedLog();
  assert.deepEqual(log.map((e) => e.type), ['OP', 'CMD', 'CMD', 'CMD', 'CMD']);
  const rep = replayRecorded(init, log);
  assert.equal(rep.tag, 'OK');
  assert.deepEqual(rep.value.hashes, log.map((e) => e.stateHash));
  assert.equal(scenarioHash(rep.value.scenarioState), scenarioHash(s));
  const viaSession = hfg.replayRecorded(init, JSON.parse(JSON.stringify(log)));
  assert.equal(viaSession.tag, 'OK');
  const tampered = log.map((e, i) => (i === 2 ? { ...e, stateHash: 'deadbeef' } : e));
  assert.equal(replayRecorded(init, tampered).code, 'REPLAY_MISMATCH');
});

test('FREE_TEXT the offline parser cannot read is mapped online through a validated mapTo', async () => {
  const hfg = createHfgSession({ llm: () => [{ mapTo: 'PUBLIC_AUDIT' }], maxApiCalls: 3 });
  const s = base();
  const r = await hfg.step(s, makeFreeTextCommand(s, '把账本摊在桌面上'));
  assert.equal(r.value.action, 'PUBLIC_AUDIT');
  assert.equal(r.value.scenarioState.councilTrust, 6000);
});

test('without an LLM the session honestly reports OFFLINE_L0 and degraded', async () => {
  const hfg = createHfgSession();
  const s = base();
  const r = await hfg.step(s, makeFreeTextCommand(s, '公开审计'));
  assert.equal(r.value.mode, 'OFFLINE_L0');
  assert.equal(r.value.degraded, true);
  assert.equal(r.value.fallbackUsed, false);
  assert.equal(hfg.getUsedCalls(), 0);
  assert.equal(r.value.scenarioState.councilTrust, 6000);
});
