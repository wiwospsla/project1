import { hasOwn, getOwn, deepClone, deepFreeze } from '../core/adt.mjs';
import { clamp10k, createProposal, debtOf, resentmentOf } from './protocol.mjs';

export { debtOf, resentmentOf };

export const DEBT_PROPOSAL_AT = 5000;
const REFUGEE = 'lin';
const INSTITUTION = 'council';
const REL_FIELDS = ['trust', 'interest', 'secret', 'owe', 'gratitude', 'resentment'];

export const createAuthorState = () => deepFreeze({ debts: {}, relations: {}, foreshadows: [], suspenseScore: 0 });

export const pairKey = (a, b) => [a, b].sort().join('|');
const blankRelation = () => ({ trust: 0, interest: 0, secret: 0, owe: 0, gratitude: 0, resentment: 0 });
const toInt = (v) => (Number.isSafeInteger(v) ? v : 0);


const bumpRelation = (relations, key, delta) => {
  const cur = { ...blankRelation(), ...getOwn(relations, key, {}) };
  const next = { ...cur };
  for (const f of REL_FIELDS) if (hasOwn(delta, f)) next[f] = clamp10k(cur[f] + delta[f]);
  return { ...relations, [key]: next };
};

// S -> A frozen equations: D' = D + undercurrent + 1500*burst, R' = R + 1000*burst, burst opens the foreshadow window.
export const applySimToAuthor = (authorState, input = {}) => {
  const { undercurrentArrived = 0, jointBurst = 0, burstFactId = null, actorId = 'aran', peerId = REFUGEE } = input;
  const burst = jointBurst === 1 ? 1 : 0;
  const debts = { ...authorState.debts, [actorId]: clamp10k(debtOf(authorState, actorId) + toInt(undercurrentArrived) + 1500 * burst) };
  const key = pairKey(actorId, peerId);
  const rel = { ...blankRelation(), ...getOwn(authorState.relations, key, {}) };
  const relations = { ...authorState.relations, [key]: { ...rel, resentment: clamp10k(rel.resentment + 1000 * burst) } };
  const foreshadows = authorState.foreshadows.map((f) =>
    burst === 1 && burstFactId !== null && f.causeFactId === burstFactId && !f.revealed ? { ...f, windowOpen: true } : { ...f });
  return { ...authorState, debts, relations, foreshadows };
};

// A3 Suspenser: fewer feasible solutions visible to the reader means higher suspense.
export const computeSuspense = (visibleFeasibleCount) => {
  const n = Number.isSafeInteger(visibleFeasibleCount) && visibleFeasibleCount > 0 ? visibleFeasibleCount : 0;
  const score = clamp10k(10000 - 2000 * n);
  const advice = score >= 8000 ? 'DELAY_DISCLOSURE' : score <= 4000 ? 'DISCLOSE_HINT' : 'HOLD';
  return { score, advice };
};

// What each player action does to the author's heart-stream (debt, relation to refugee / institution).
const ACTION_EFFECTS = {
  SECRET_AID: { debt: 500, lin: { gratitude: 1500, trust: 800, secret: 1000, owe: 500 }, council: { secret: 1000 } },
  PUBLIC_AUDIT: { debt: 300, lin: { resentment: 800 }, council: { trust: 400 } },
  PEACEFUL_APPEAL: { debt: -200, lin: { trust: 200 }, council: { interest: 500, trust: 300 } },
  PRESSURE_LEVERAGE: { debt: 700, lin: { resentment: 1500, owe: 700 }, council: {} },
  SHOWDOWN: { debt: -3000, lin: { resentment: 1000 }, council: { resentment: 2000 } },
  WAIT: { debt: 0, lin: {}, council: {} },
};

export const observeAction = (authorState, { kind, actorId = 'aran', leakFactId = null }) => {
  const fx = getOwn(ACTION_EFFECTS, kind, ACTION_EFFECTS.WAIT);
  let relations = bumpRelation(authorState.relations, pairKey(actorId, REFUGEE), fx.lin);
  relations = bumpRelation(relations, pairKey(actorId, INSTITUTION), fx.council);
  if (kind === 'PUBLIC_AUDIT') relations = bumpRelation(relations, pairKey(actorId, REFUGEE), { trust: -500 });
  const debts = { ...authorState.debts, [actorId]: clamp10k(debtOf(authorState, actorId) + fx.debt) };
  let foreshadows = authorState.foreshadows.map((f) => ({ ...f }));
  if (kind === 'SECRET_AID' && leakFactId !== null && !foreshadows.some((f) => f.causeFactId === leakFactId)) {
    const hint = '秘密拨款的后果迟早会沿着光锥传到远方';
    foreshadows = [...foreshadows, { id: 'fs-' + leakFactId, causeFactId: leakFactId, hint, revealed: false, windowOpen: false }];
  }
  return { ...authorState, debts, relations, foreshadows };
};

const make = (spec) => {
  const r = createProposal(spec);
  return r.tag === 'OK' ? [r.value] : [];
};

const base = (worldState, id, trigger, key) => ({
  id,
  stream: 'author',
  triggerId: trigger,
  baseSeq: worldState.seq,
  readSet: [trigger],
  idempotencyKey: key,
  evidenceIds: [],
});

// A1 debt proposals, A2 relation hooks, A4 Prevoyant payoff (only with a recorded evidence chain).
export const proposeAuthor = (worldState, authorState) => {
  const out = [];
  for (const id of Object.keys(authorState.debts).sort()) {
    const d = debtOf(authorState, id);
    if (d < DEBT_PROPOSAL_AT) continue;
    out.push(...make({
      ...base(worldState, `A-debt-${id}-${worldState.seq}`, 'debt:' + id, `author:debt:${id}:${worldState.seq}`),
      contract: 'CONCURRENT_PROPOSAL',
      writeSet: ['spotlight'],
      effects: [{ type: 'EMOTION_DEBT_DUE', originId: id, debt: d }],
      valueVector: [d, 2000, -1000, -500],
    }));
  }
  for (const key of Object.keys(authorState.relations).sort()) {
    const r = authorState.relations[key];
    if (r.gratitude < 5000 || r.resentment < 5000) continue;
    out.push(...make({
      ...base(worldState, `A-hook-${key}-${worldState.seq}`, 'relation:' + key, `author:hook:${key}:${worldState.seq}`),
      contract: 'CONCURRENT_PROPOSAL',
      writeSet: ['spotlight'],
      effects: [{ type: 'RELATION_HOOK', pairKey: key, gratitude: r.gratitude, resentment: r.resentment }],
      valueVector: [4000, 3000, -1500, -1000],
    }));
  }
  for (const f of authorState.foreshadows) {
    if (!f.windowOpen || f.revealed || !hasOwn(worldState.facts, f.causeFactId)) continue;
    const recordedAtTick = worldState.facts[f.causeFactId].recordedAtTick;
    out.push(...make({
      ...base(worldState, `A-reveal-${f.id}-${worldState.seq}`, 'foreshadow:' + f.id, `author:reveal:${f.id}`),
      contract: 'DUE_OBLIGATION',
      writeSet: ['spotlight', 'foreshadow:' + f.id],
      effects: [{ type: 'REVEAL_FORESHADOW', foreshadowId: f.id, flashback: { causeFactId: f.causeFactId, recordedAtTick } }],
      valueVector: [6000, 5000, -500, -200],
      evidenceIds: [f.causeFactId],
    }));
  }
  return out;
};

export const applyAuthorEffects = (authorState, effects) => {
  let next = deepClone(authorState);
  for (const e of Array.isArray(effects) ? effects : []) {
    if (e.type === 'REVEAL_FORESHADOW') {
      const mark = (f) => (f.id === e.foreshadowId ? { ...f, revealed: true, windowOpen: false } : f);
      next = { ...next, foreshadows: next.foreshadows.map(mark) };
    } else if (e.type === 'EMOTION_DEBT_DUE') {
      next = { ...next, debts: { ...next.debts, [e.originId]: clamp10k(debtOf(next, e.originId) - 1000) } };
    }
  }
  return next;
};
