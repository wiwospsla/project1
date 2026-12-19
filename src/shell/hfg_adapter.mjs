import { ok, err, sha256, getOwn, hasOwn, isPlainObject, isNat } from '../core/adt.mjs';
import { OPCODES, unfoldOperator } from '../ir/operator_ir.mjs';
import { ACTION_IDS, applyReliefCommand, applyReliefOperator, scenarioHash } from '../scenarios/relief_30m.mjs';

const MINTING_KEYS = ['food', 'budget'];

export const routeTier = ({ hasLlm, remainingBudget, cmd, scenarioState }) => {
  if (!hasLlm || remainingBudget <= 0 || cmd.kind === 'DELAY' || cmd.kind === 'REFUSE') return 'L0';
  if (scenarioState.jointBurst === 1 || scenarioState.debt >= 6000 || (remainingBudget === 1 && cmd.kind === 'NEGOTIATE')) return 'L3';
  if (scenarioState.auditTriggered || scenarioState.resentment >= 5000 || scenarioState.debt >= 5000) return 'L2';
  if (cmd.kind === 'FREE_TEXT') return 'L1';
  return 'L0';
};

// Only static material enters the key: never the dynamic K_i or worldTick, so the LLM prefix cache stays valid.
export const computePrefixCacheKey = (staticRules, staticSeeds, outputSchema) => sha256({ staticRules, staticSeeds, outputSchema });

const knownTo = (world, actorId, factId) => {
  const table = getOwn(world.knowledge, actorId, {});
  return hasOwn(world.facts, factId) && hasOwn(table, factId) && table[factId] <= world.worldTick;
};

// Deterministic critics. Returns ok(candidate) or err(code, detail).
export const validateCandidateProposal = (worldState, scenarioState, candidate, actorId) => {
  if (!isPlainObject(candidate)) return err('BAD_CANDIDATE', null);
  if (hasOwn(candidate, 'mapTo')) {
    return ACTION_IDS.includes(candidate.mapTo) ? ok(candidate) : err('BAD_MAP_TARGET', candidate.mapTo);
  }
  if (!OPCODES.includes(candidate.opcode)) return err('OPCODE_NOT_WHITELISTED', candidate.opcode);
  if (candidate.opcode === 'MUTATE_RESOURCE' && MINTING_KEYS.includes(candidate.key) && !(candidate.delta <= 0)) {
    return err('FORBIDDEN_RESOURCE_MINT', candidate.key);
  }
  const cites = Array.isArray(candidate.citesFactIds) ? candidate.citesFactIds : [];
  for (const f of cites) if (!knownTo(worldState, actorId, f)) return err('COGNITIVE_LEAK', f);
  const dry = unfoldOperator(worldState, candidate);
  if (dry.tag !== 'OK') return err('ILLEGAL_TRANSITION', dry.code);
  return ok(candidate);
};

const asList = (r) => (Array.isArray(r) ? r : isPlainObject(r) && Array.isArray(r.candidates) ? r.candidates : []);

const stripCites = (c) => Object.fromEntries(Object.keys(c).filter((k) => k !== 'citesFactIds').map((k) => [k, c[k]]));

export const replayRecorded = (initialScenarioState, recordedLog) => {
  let s = initialScenarioState;
  const hashes = [];
  for (let i = 0; i < recordedLog.length; i += 1) {
    const e = recordedLog[i];
    const r = e.type === 'OP' ? applyReliefOperator(s, e.op) : applyReliefCommand(s, e.cmd);
    if (r.tag !== 'OK') return err('REPLAY_REJECTED', { index: i, code: r.code || r.reason });
    s = r.value.scenarioState;
    const h = scenarioHash(s);
    hashes.push(h);
    if (h !== e.stateHash) return err('REPLAY_MISMATCH', { index: i });
  }
  return ok({ scenarioState: s, hashes });
};

export const createHfgSession = ({ llm = null, maxApiCalls = 6 } = {}) => {
  let used = 0;
  const recordedLog = [];
  const hasLlm = typeof llm === 'function';

  const callLlm = async (tier, cmd, s) => {
    used += 1;
    try {
      return asList(await llm({ tier, cmd, view: { debt: s.debt, resentment: s.resentment, tick: s.worldState.worldTick } }));
    } catch (e) {
      return [];
    }
  };

  const judge = (s, cands, cmd) => {
    const accepted = [];
    const rejected = [];
    for (const c of cands) {
      const stray = isPlainObject(c) && hasOwn(c, 'mapTo') && cmd.kind !== 'FREE_TEXT';
      const v = stray ? err('MAP_NOT_ALLOWED', c.mapTo) : validateCandidateProposal(s.worldState, s, c, 'aran');
      if (v.tag === 'OK') accepted.push(c);
      else rejected.push({ candidate: c, code: v.code, detail: v.detail });
    }
    return { accepted, rejected };
  };

  const finish = (s, cmd, op, meta) => {
    let cur = s;
    const events = [];
    const log = [];
    if (op !== null) {
      const r = applyReliefOperator(cur, op);
      if (r.tag !== 'OK') return err(r.code, r.detail);
      cur = r.value.scenarioState;
      events.push(...r.value.events);
      log.push({ type: 'OP', op, stateHash: scenarioHash(cur) });
    }
    const c = { ...cmd, baseSeq: cur.worldState.seq };
    const r2 = applyReliefCommand(cur, c);
    if (r2.tag !== 'OK') return r2;
    events.push(...r2.value.events);
    if (!r2.value.unparsed) log.push({ type: 'CMD', cmd: c, stateHash: scenarioHash(r2.value.scenarioState) });
    recordedLog.push(...log);
    return ok({ ...r2.value, events, ...meta });
  };

  const step = async (scenarioState, cmd) => {
    const remaining = maxApiCalls - used;
    const tier = routeTier({ hasLlm, remainingBudget: remaining, cmd, scenarioState });
    if (tier === 'L0') {
      const degraded = !hasLlm || remaining <= 0;
      const meta = { tier, mode: degraded ? 'OFFLINE_L0' : 'L0', degraded, fallbackUsed: false, rejectedCandidates: [] };
      return finish(scenarioState, cmd, null, meta);
    }
    if (isNat(cmd.baseSeq) && cmd.baseSeq !== scenarioState.worldState.seq) return err('STALE_BASE_SEQ', scenarioState.worldState.seq);
    let rejectedAll = [];
    let pick = null;
    for (let round = 0; round < 2 && pick === null && maxApiCalls - used > 0; round += 1) {
      const j = judge(scenarioState, await callLlm(tier, cmd, scenarioState), cmd);
      rejectedAll = [...rejectedAll, ...j.rejected];
      pick = j.accepted.length > 0 ? j.accepted[0] : null;
    }
    if (pick === null) {
      return finish(scenarioState, cmd, null, { tier, mode: 'L0', degraded: false, fallbackUsed: true, rejectedCandidates: rejectedAll });
    }
    const meta = { tier, mode: 'ONLINE', degraded: false, fallbackUsed: false, rejectedCandidates: rejectedAll };
    if (hasOwn(pick, 'mapTo')) return finish(scenarioState, { ...cmd, actionId: pick.mapTo }, null, meta);
    return finish(scenarioState, cmd, stripCites(pick), meta);
  };

  return {
    step,
    getRecordedLog: () => recordedLog.slice(),
    getUsedCalls: () => used,
    getRemainingBudget: () => maxApiCalls - used,
    replayRecorded,
  };
};
