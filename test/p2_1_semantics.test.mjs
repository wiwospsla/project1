import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReliefScenario } from '../src/scenarios/relief_30m.mjs';
import { createThreeStreamState } from '../src/streams/arbiter.mjs';
import { createProposal, runArbitration, detectConflicts, hasReadWriteConflict } from '../src/streams/protocol.mjs';
import { computeLegalActions } from '../src/streams/game.mjs';
import { evaluateTextTrigger, applyFiveDimRewards } from '../src/streams/text_trigger.mjs';
import {
  parseTextToLogic, deriveMinimalParams, judgeExceptionReport, defaultContinues, rewardSpecs, REWARD_5D,
  buildGameLifeProposals, buildSimLifeProposals,
} from '../src/ir/life_triggers.mjs';

const GOLDEN = '她每天替哥哥留饭。除非哥哥亲口说不回来，否则再晚也等。';
const NO_DIRECT = '她每天替哥哥留饭。除非哥哥说不回来，否则再晚也等。';
const INVERTED = '她每天替哥哥留饭。再晚也等，除非哥哥亲口说不回来。';
const EQUIV_NEG = '她每天替哥哥留饭。只要哥哥没亲口说不回来，就一直等。';
const NON_EQUIV = '她每天替哥哥留饭。只要哥哥亲口说不回来，就一直等。';
const OUT = '今天天气真好，我想吃苹果。';

const parsed = (t) => {
  const r = parseTextToLogic(t);
  assert.equal(r.tag, 'OK', t);
  return r.value;
};
const world = () => createReliefScenario().worldState;
const rule = (t) => parsed(t).logic.exceptionRule;
const shape = (r) => ({ polarity: r.polarity, effect: r.effect, trig: r.trigger });

test('golden: third-party hearsay is rumor and the wait continues; own mouth ends it', () => {
  const p = parsed(GOLDEN);
  assert.equal(p.epistemic.requiresDirectFirsthand, true);
  assert.equal(p.temporal.period, 'DAILY');
  assert.equal(p.temporal.window, 'OPEN_WAIT');
  assert.deepEqual(p.unknowns, ['motivation', 'returnTick', 'resourceLeft']);
  const hearsay = { teller: '邻居', channel: 'THIRD_PARTY' };
  assert.deepEqual(judgeExceptionReport(p, hearsay), { status: 'rumor/unverified', terminatesDefault: false });
  assert.equal(defaultContinues(p, hearsay), true);
  const trusted = { teller: '哥哥', channel: 'TRUSTED' };
  assert.equal(judgeExceptionReport(p, trusted).terminatesDefault, false);
  const own = { teller: '哥哥', channel: 'FIRSTHAND' };
  assert.deepEqual(judgeExceptionReport(p, own), { status: 'confirmed', terminatesDefault: true });
  assert.equal(defaultContinues(p, own), false);
  assert.equal(defaultContinues(p, null), true);
});

test('without the direct-firsthand phrase a credible report ends it, silence keeps waiting', () => {
  const p = parsed(NO_DIRECT);
  assert.equal(p.epistemic.requiresDirectFirsthand, false);
  assert.equal(judgeExceptionReport(p, { teller: '邻居', channel: 'TRUSTED' }).terminatesDefault, true);
  assert.equal(defaultContinues(p, { teller: '邻居', channel: 'TRUSTED' }), false);
  assert.equal(judgeExceptionReport(p, { teller: '邻居', channel: 'THIRD_PARTY' }).terminatesDefault, false);
  assert.equal(defaultContinues(p, null), true);
  assert.equal(defaultContinues(p, { teller: '邻居', channel: 'THIRD_PARTY' }), true);
});

test('normal, inverted and equivalent-negation orders share one exception rule; non-equivalent differs', () => {
  const a = shape(rule(GOLDEN));
  assert.deepEqual(shape(rule(INVERTED)), a);
  assert.deepEqual(shape(rule(EQUIV_NEG)), a);
  assert.equal(a.polarity, 'UNLESS');
  const n = rule(NON_EQUIV);
  assert.equal(n.polarity, 'ONLY_IF');
  assert.notEqual(n.polarity, rule(GOLDEN).polarity);
  const p = parsed(NON_EQUIV);
  const own = { teller: '哥哥', channel: 'FIRSTHAND' };
  assert.equal(defaultContinues(p, own), true);
  assert.equal(defaultContinues(p, null), false);
});

test('swapping people and daily actions extracts the right referents and verbs', () => {
  const cases = [
    ['阿岚每天替妹妹留门。', '阿岚', '妹妹', '留门'],
    ['妻子每天给丈夫留灯。', '妻子', '丈夫', '留灯'],
    ['她每天替林妹妹点灯。', '她', '林妹妹', '点灯'],
    ['阿岚每天为哥哥送粮。', '阿岚', '哥哥', '送粮'],
  ];
  for (const [t, who, other, verb] of cases) {
    const p = parsed(t);
    assert.equal(p.referents.find((r) => r.role === 'subject').text, who, t);
    assert.equal(p.referents.find((r) => r.role === 'other').text, other, t);
    assert.equal(p.predicates[0].verb, verb, t);
    for (const r of p.referents) assert.equal(t.slice(r.span.start, r.span.end), r.text);
    const m = deriveMinimalParams(p);
    assert.equal(m.value.key, `${who}>${other}>${verb}`);
  }
});

test('unknown never overwrites a known value; contradictions give PARAM_CONFLICT', () => {
  const p = parsed('阿岚每天替妹妹留门，因为怕她饿。');
  assert.equal(p.knownSlots.motivation, '怕她饿');
  assert.deepEqual(p.unknowns, ['returnTick', 'resourceLeft']);
  const merged = deriveMinimalParams(p, { motivation: 'unknown', returnTick: 6, action: null, subject: '' });
  assert.equal(merged.tag, 'OK');
  assert.equal(merged.value.known.motivation, '怕她饿');
  assert.equal(merged.value.known.subject, '阿岚');
  assert.equal(merged.value.known.returnTick, 6);
  assert.deepEqual(merged.value.unknowns, ['resourceLeft']);
  const same = deriveMinimalParams(p, { motivation: '怕她饿' });
  assert.equal(same.tag, 'OK');
  const bad = deriveMinimalParams(p, { motivation: '为了钱' });
  assert.equal(bad.tag, 'ERR');
  assert.equal(bad.code, 'PARAM_CONFLICT');
  assert.equal(bad.detail.slot, 'motivation');
  assert.equal(deriveMinimalParams(p, { subject: '妻子' }).code, 'PARAM_CONFLICT');
  const ev = evaluateTextTrigger({
    text: GOLDEN, worldState: world(), streamState: createThreeStreamState(), externalOverlay: { other: '姐姐' },
  });
  assert.equal(ev.code, 'PARAM_CONFLICT');
  assert.equal(ev.value, undefined);
});

test('invalid input is ERR and out-of-domain is SKIP with clarify questions and zero triggers', () => {
  for (const bad of ['', '   ', null, undefined, 42, {}]) {
    const r = parseTextToLogic(bad);
    assert.equal(r.tag, 'ERR');
    assert.equal(r.code, 'INVALID_INPUT');
  }
  const r = parseTextToLogic(OUT);
  assert.equal(r.tag, 'SKIP');
  assert.equal(r.reason, 'OUT_OF_DOMAIN');
  assert.ok(Array.isArray(r.detail.clarifyQuestions) && r.detail.clarifyQuestions.length >= 1);
  const w = world();
  const s = createThreeStreamState();
  const ev = evaluateTextTrigger({ text: OUT, worldState: w, streamState: s });
  assert.equal(ev.tag, 'SKIP');
  assert.ok(ev.clarifyQuestions.length >= 1);
  assert.equal(ev.value, undefined);
  assert.equal(ev.proposals, undefined);
  assert.equal(evaluateTextTrigger({ text: '', worldState: w, streamState: s }).tag, 'ERR');
});

test('five dimensions each yield a real next-hand delta, independently', () => {
  const w = world();
  const s = createThreeStreamState();
  const ev = evaluateTextTrigger({ text: GOLDEN, worldState: w, streamState: s });
  assert.equal(ev.tag, 'OK');
  assert.deepEqual(REWARD_5D, ['material', 'relation', 'info', 'capability', 'institution']);
  assert.equal(ev.value.routes.length, 2);
  assert.ok(ev.value.deltaActions.length > 0);
  const legal = computeLegalActions(w, s.author, s.game, 'aran');
  const base = legal.legal.map((a) => a.kind);
  for (const dim of REWARD_5D) {
    assert.ok(ev.value.perDimension[dim].length > 0, dim);
    const one = applyFiveDimRewards(legal.legal, { [dim]: rewardSpecs()[dim] }, legal.blocked);
    assert.ok(one.deltaActions.length > 0, dim);
    assert.ok(one.deltaActions.every((d) => d.dim === dim), dim);
    assert.notDeepEqual(one.actions, legal.legal, dim);
    assert.deepEqual(legal.legal.map((a) => a.kind), base);
  }
  const added = (dim) => applyFiveDimRewards(legal.legal, { [dim]: rewardSpecs()[dim] }, legal.blocked).deltaActions;
  assert.ok(added('material').some((d) => d.change === 'COST' && d.to < d.from));
  assert.ok(added('info').some((d) => d.change === 'UNLOCKED'));
  assert.equal(applyFiveDimRewards([], {}, []).deltaActions.length, 0);
});

const prop = (id, readSet, writeSet, extra = {}) =>
  createProposal({
    id, stream: 'game', triggerId: 't:' + id, baseSeq: 1, contract: 'CONCURRENT_PROPOSAL', readSet, writeSet,
    effects: [{ type: 'X' }], valueVector: [1, 1], idempotencyKey: 'k:' + id, evidenceIds: ['e'], ...extra,
  }).value;

test('protocol detects read-write conflicts in both directions and arbitration honors them', () => {
  const w1 = prop('a', ['world'], ['x']);
  const r1 = prop('b', ['x'], ['y']);
  const free = prop('c', ['world'], ['z']);
  assert.equal(hasReadWriteConflict(w1, r1), true);
  assert.equal(hasReadWriteConflict(r1, w1), true);
  assert.equal(hasReadWriteConflict(w1, free), false);
  const d = detectConflicts([r1, w1, free, prop('d', [], ['x'])]);
  assert.deepEqual(d.readWrite, [['a', 'b'], ['b', 'd']]);
  assert.deepEqual(d.writeWrite, [['a', 'd']]);
  const hi = prop('hi', ['world'], ['x'], { contract: 'INVARIANT' });
  const lo = prop('lo', ['x'], ['q']);
  const on = runArbitration([hi, lo]).value;
  assert.deepEqual(on.accepted.map((p) => p.id), ['hi']);
  assert.deepEqual(on.rejected, [{ id: 'lo', reason: 'READ_WRITE_CONFLICT', by: 'hi' }]);
  const off = runArbitration([hi, lo], { checkReadWrite: false }).value;
  assert.deepEqual(off.accepted.map((p) => p.id).sort(), ['hi', 'lo']);
});

test('G4 and S4 share one idempotency key: replays settle exactly once', () => {
  const w = world();
  const s = createThreeStreamState();
  const params = evaluateTextTrigger({ text: GOLDEN, worldState: w, streamState: s }).value.params;
  const at = (tick) => ({ seq: 9, tick, missedDays: 0 });
  const g = [...buildGameLifeProposals(params, at(0)), ...buildGameLifeProposals(params, at(1))];
  const sm = [...buildSimLifeProposals(params, at(0)), ...buildSimLifeProposals(params, at(1))];
  for (const [tag, list] of [['G4', g], ['S4', sm]]) {
    const same = list.filter((p) => p.triggerId.startsWith(tag + ':'));
    assert.equal(same.length, 2, tag);
    assert.equal(same[0].idempotencyKey, same[1].idempotencyKey, tag);
    assert.notEqual(same[0].id, same[1].id, tag);
    const r = runArbitration(list).value;
    assert.equal(r.duplicates.length, 1, tag);
    assert.equal(r.accepted.filter((p) => p.triggerId.startsWith(tag + ':')).length, 1, tag);
    const keys = r.accepted.map((p) => p.idempotencyKey);
    assert.equal(new Set(keys).size, keys.length, tag);
  }
  const all = evaluateTextTrigger({ text: GOLDEN, worldState: w, streamState: s }).value;
  assert.equal(all.arbitration.duplicates.length, 0);
});
