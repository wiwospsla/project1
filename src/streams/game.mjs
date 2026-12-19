import { hasOwn, getOwn, isPlainObject } from '../core/adt.mjs';
import { isDominated, debtOf, resentmentOf } from './protocol.mjs';

export const SHOWDOWN_DEBT = 6000;
export const APPEAL_BLOCK_RESENTMENT = 7000;
export const GUARD_COUNTER_AT = 2;
export const PATTERN_KINDS = Object.freeze(['SECRET_AID', 'PUBLIC_AUDIT', 'PRESSURE_LEVERAGE']);

const ROUTE_INSTITUTIONAL = 'INSTITUTIONAL_COMPLIANCE';
const ROUTE_UNDERGROUND = 'UNDERGROUND_FAVOR';
// baseCost: abstract cost units; unit: fixed-point weight of one cost unit; s/t/r: survival, trust, risk (fixed-point).
const TABLE = {
  PUBLIC_AUDIT: { route: ROUTE_INSTITUTIONAL, baseCost: 1, claim: false, unit: 300, s: 1500, t: -500, r: 800 },
  PEACEFUL_APPEAL: { route: ROUTE_INSTITUTIONAL, baseCost: 2, claim: true, unit: 300, s: 1000, t: 800, r: 1200 },
  SECRET_AID: { route: ROUTE_UNDERGROUND, baseCost: 2, claim: false, unit: 1000, s: 3000, t: 1500, r: 2500 },
  PRESSURE_LEVERAGE: { route: ROUTE_UNDERGROUND, baseCost: 2, claim: true, unit: 300, s: 2000, t: -1500, r: 3000 },
  SHOWDOWN: { route: ROUTE_UNDERGROUND, baseCost: 4, claim: true, unit: 300, s: 3500, t: -2000, r: 4000 },
  WAIT: { route: 'NEUTRAL', baseCost: 0, claim: false, unit: 300, s: 0, t: 0, r: 300 },
};
export const ACTION_KINDS = Object.freeze(Object.keys(TABLE));

export const createGameState = () => ({ beliefs: {}, history: [] });

const resourcesOf = (o) => (o.lod === 'COLD_COMPRESSED' ? o.boundaryProxy.resources : o.resources);

const knownAt = (world, originId, factId) => {
  const table = getOwn(world.knowledge, originId, {});
  return hasOwn(table, factId) && table[factId] <= world.worldTick;
};

// K_i: only facts whose knowledge tick has been reached on the actor's own clock.
export const knownFactIds = (world, actorId) =>
  Object.keys(getOwn(world.knowledge, actorId, {})).filter((f) => hasOwn(world.facts, f) && knownAt(world, actorId, f)).sort();

// Information gap: a fact the actor knows that some other origin has not yet received.
export const infoGapFacts = (world, actorId) =>
  knownFactIds(world, actorId).filter((f) => Object.keys(world.origins).some((o) => o !== actorId && !knownAt(world, o, f)));

// NPC counter pressure per pattern kind: the highest guard level among NPCs whose latest repeat is that kind.
export const patternGuards = (gameState) => {
  const out = {};
  for (const npc of Object.keys(gameState.beliefs).sort()) {
    const b = gameState.beliefs[npc];
    if (b.repeatKind !== null) out[b.repeatKind] = Math.max(getOwn(out, b.repeatKind, 0), b.guardLevel);
  }
  return out;
};

// A -> G frozen equations: D>=6000 unlocks SHOWDOWN, R>=7000 bans PEACEFUL_APPEAL, claimCost = baseCost + floor(R/1000).
export const computeLegalActions = (worldState, authorState, gameState, actorId) => {
  const actor = hasOwn(worldState.origins, actorId) ? worldState.origins[actorId] : null;
  const food = actor === null ? 0 : getOwn(resourcesOf(actor), 'food', 0);
  const debt = debtOf(authorState, actorId);
  const resentment = resentmentOf(authorState, actorId);
  const known = knownFactIds(worldState, actorId);
  const actorState = { food, debt, resentment, patterns: patternGuards(gameState) };
  const legal = [];
  const blocked = [];
  if (actor === null) return { legal, blocked, actorState, knownFactIds: known };
  const gap = infoGapFacts(worldState, actorId);
  const reasons = {
    SECRET_AID: food >= 2 ? null : 'FOOD_TOO_LOW',
    PEACEFUL_APPEAL: resentment < APPEAL_BLOCK_RESENTMENT ? null : 'RESENTMENT_TOO_HIGH',
    PRESSURE_LEVERAGE: gap.length > 0 ? null : 'NO_INFO_GAP',
    SHOWDOWN: debt >= SHOWDOWN_DEBT ? null : 'DEBT_TOO_LOW',
  };
  for (const kind of ACTION_KINDS) {
    const reason = getOwn(reasons, kind, null);
    if (reason !== null) {
      blocked.push({ kind, blockedReason: reason });
      continue;
    }
    const spec = TABLE[kind];
    const claimCost = spec.claim ? spec.baseCost + Math.floor(resentment / 1000) : spec.baseCost;
    legal.push({ kind, route: spec.route, baseCost: spec.baseCost, claimCost, cost: claimCost });
  }
  return { legal, blocked, actorState, knownFactIds: known };
};

const vectorOf = (action, actorState) => {
  const spec = TABLE[action.kind];
  let { s, t, r } = spec;
  let c = action.cost * spec.unit;
  const g = getOwn(actorState.patterns, action.kind, 0);
  if (g >= GUARD_COUNTER_AT) {
    s = Math.trunc(s / 3);
    t -= 800 * (g - 1);
    c += 500 * (g - 1);
    r += 1000 * (g - 1);
  }
  return [s, t, -c, -r];
};

// G1 + G2: 4-d integer gains [survivalGain, trustGain, -resourceCost, -futureRisk]; keep every non-dominated action.
export const evaluateActionFrontier = (legalActions, actorState) => {
  const entries = legalActions.map((a) => ({ kind: a.kind, cost: a.cost, route: a.route, vector: vectorOf(a, actorState) }));
  const annotated = entries.map((e) => ({
    ...e,
    dominatedBy: entries.filter((o) => o !== e && isDominated(e.vector, o.vector)).map((o) => o.kind),
  }));
  return { entries: annotated, frontier: annotated.filter((e) => e.dominatedBy.length === 0) };
};

// G3: an NPC reads only the events visible inside its own K_i. Every repeated visible pattern raises guardLevel by 1.
export const updateNpcBeliefs = (gameState, visibleEventsForNpc) => {
  const beliefs = {};
  const byNpc = isPlainObject(visibleEventsForNpc) ? visibleEventsForNpc : {};
  for (const npc of Object.keys(byNpc).sort()) {
    const seen = byNpc[npc].filter((e) => PATTERN_KINDS.includes(e.kind)).sort((a, b) => a.seq - b.seq);
    let guardLevel = 0;
    let repeatKind = null;
    for (let i = 1; i < seen.length; i += 1) {
      if (seen[i].kind === seen[i - 1].kind) {
        guardLevel += 1;
        repeatKind = seen[i].kind;
      }
    }
    const dist = {};
    for (const k of PATTERN_KINDS) dist[k] = Math.floor((10000 * (seen.filter((e) => e.kind === k).length + 1)) / (seen.length + 3));
    beliefs[npc] = { dist, guardLevel, repeatKind, allianceDelay: guardLevel, observed: seen.length };
  }
  return { ...gameState, beliefs };
};

export const visibleEventsByNpc = (worldState, gameState, actorId) => {
  const out = {};
  for (const npc of Object.keys(worldState.origins).sort()) {
    if (npc === actorId) continue;
    out[npc] = gameState.history.filter((h) => h.factId !== null && knownAt(worldState, npc, h.factId));
  }
  return out;
};

// G4: monthly-style second-order reflexive reconstruction. Self-preservation baseline is PUBLIC_AUDIT.
export const evaluateReflexiveShift = (origin, stress, secondOrderActive = true) => {
  const self = isPlainObject(origin) && isPlainObject(origin.reflexiveSelf) ? origin.reflexiveSelf : {};
  const desires = Array.isArray(self.secondOrderDesires) ? self.secondOrderDesires : [];
  const strained = Number.isSafeInteger(stress) && stress >= 5000 && desires.length > 0;
  if (!strained) return { mode: 'STABLE', preferredKind: 'PUBLIC_AUDIT', reversedSelfPreservation: false };
  if (secondOrderActive === true) return { mode: 'AWAKENING', preferredKind: 'SECRET_AID', reversedSelfPreservation: true };
  return { mode: 'DISTORTION', preferredKind: 'PRESSURE_LEVERAGE', reversedSelfPreservation: false };
};

export const selectReflexiveAction = (legalActions, shift) => {
  const kinds = legalActions.map((a) => a.kind);
  if (kinds.includes(shift.preferredKind)) return shift.preferredKind;
  return kinds.length > 0 ? kinds[0] : 'WAIT';
};

const ev = (seq, tag, body) => ({ eventId: `play-${seq}-${tag}`, ...body });
const mutate = (seq, tag, originId, key, delta) => ev(seq, tag, { type: 'MUTATE_RESOURCE', originId, key, delta });
const fact = (seq, tag, factId, subject, predicate, value, visibleTo) =>
  ev(seq, tag, { type: 'RECORD_FACT', fact: { factId, subject, predicate, value, status: 'explicit', visibleTo } });
const see = (originId, delay = 0) => ({ originId, delay });

// The only place that turns a game action into kernel events.
export const buildActionEvents = (kind, seq, actorId = 'aran', claimCost = 2) => {
  switch (kind) {
    case 'SECRET_AID':
      return {
        factId: `secret-${seq}`,
        events: [
          mutate(seq, 'a', actorId, 'food', -2),
          mutate(seq, 'b', 'lin', 'food', 2),
          fact(seq, 'c', `secret-${seq}`, actorId, 'secret_transfer', 2, [see(actorId), see('lin'), see('council', 2)]),
        ],
      };
    case 'PUBLIC_AUDIT':
      return {
        factId: `audit-${seq}`,
        events: [
          mutate(seq, 'a', 'lin', 'trust', -500),
          fact(seq, 'b', `audit-${seq}`, actorId, 'followed_policy', 1, [see(actorId), see('council')]),
          fact(seq, 'c', `inquiry-${seq}`, actorId, 'audit_inquiry_active', 1, [see(actorId), see('council')]),
        ],
      };
    case 'PEACEFUL_APPEAL':
      return {
        factId: `appeal-${seq}`,
        events: [fact(seq, 'a', `appeal-${seq}`, actorId, 'peaceful_appeal', claimCost, [see(actorId), see('council')])],
      };
    case 'PRESSURE_LEVERAGE':
      return {
        factId: `pressure-${seq}`,
        events: [
          mutate(seq, 'a', 'lin', 'trust', -800),
          fact(seq, 'b', `pressure-${seq}`, actorId, 'leverage_pressure', 1, [see(actorId), see('lin')]),
        ],
      };
    case 'SHOWDOWN':
      return {
        factId: `showdown-${seq}`,
        events: [
          mutate(seq, 'a', 'lin', 'trust', -1500),
          fact(seq, 'b', `showdown-${seq}`, actorId, 'showdown', 1, [see(actorId), see('lin'), see('council')]),
        ],
      };
    default:
      return { factId: null, events: [ev(seq, 'a', { type: 'ADVANCE_TICK', delta: 2 })] };
  }
};
