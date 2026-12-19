import { isPlainObject, sha256, deepClone, deepFreeze } from '../core/adt.mjs';
import { runArbitration } from './protocol.mjs';
import { computeLegalActions } from './game.mjs';
import {
  parseTextToLogic, deriveMinimalParams, buildAuthorLifeProposals, buildGameLifeProposals, buildSimLifeProposals, REWARD_5D, rewardSpecs,
} from '../ir/life_triggers.mjs';

export { deepClone, deepFreeze };

const DEFAULT_ACTOR = 'aran';
const on = (ablation, key) => !isPlainObject(ablation) || ablation[key] !== false;
const kindsOf = (actions) => actions.map((a) => a.kind);

// Maps the five reward dimensions onto the next hand: added actions, cost changes, unlocked permissions.
// Pure: returns a new list and a delta description; baseActions is never touched.
export const applyFiveDimRewards = (baseActions, rewards5d, blocked = []) => {
  const base = Array.isArray(baseActions) ? baseActions : [];
  const rewards = isPlainObject(rewards5d) ? rewards5d : {};
  let actions = base.map((a) => ({ ...a }));
  const delta = [];
  for (const dim of REWARD_5D) {
    const r = rewards[dim];
    if (!isPlainObject(r)) continue;
    for (const a of r.addActions || []) {
      if (actions.some((x) => x.kind === a.kind)) continue;
      actions = [...actions, { ...a }];
      delta.push({ dim, kind: a.kind, change: 'ADDED' });
    }
    for (const kind of Object.keys(r.costDelta || {}).sort()) {
      const d = r.costDelta[kind];
      const hit = actions.find((x) => x.kind === kind);
      if (!hit || d === 0) continue;
      actions = actions.map((x) => (x.kind === kind ? { ...x, cost: Math.max(0, x.cost + d) } : x));
      delta.push({ dim, kind, change: 'COST', from: hit.cost, to: Math.max(0, hit.cost + d) });
    }
    for (const kind of r.unlocks || []) {
      if (actions.some((x) => x.kind === kind) || !blocked.some((b) => b.kind === kind)) continue;
      actions = [...actions, { kind, route: 'UNLOCKED', baseCost: 1, cost: 1 }];
      delta.push({ dim, kind, change: 'UNLOCKED' });
    }
  }
  return { actions, deltaActions: delta };
};

const subsetOf = (all, dim) => ({ [dim]: all[dim] });

// Two comparable routes on a frozen deep copy: keep the default, or verify / use the absence window.
const previewRoutes = (worldState, streamState, actorId) => {
  const snap = deepFreeze(deepClone({ worldState, streamState }));
  const legal = computeLegalActions(snap.worldState, snap.streamState.author, snap.streamState.game, actorId);
  const all = rewardSpecs();
  const keep = { id: 'KEEP_DEFAULT', actions: kindsOf(legal.legal), deltaActions: [] };
  const verify = applyFiveDimRewards(legal.legal, all, legal.blocked);
  const perDim = {};
  for (const dim of REWARD_5D) perDim[dim] = applyFiveDimRewards(legal.legal, subsetOf(all, dim), legal.blocked).deltaActions;
  return {
    routes: [keep, { id: 'VERIFY_OR_USE_ABSENCE', actions: kindsOf(verify.actions), deltaActions: verify.deltaActions }],
    deltaActions: verify.deltaActions,
    perDim,
  };
};

const missedDaysOf = (events) => events.filter((e) => isPlainObject(e) && e.type === 'NO_SHOW').length;

// Text -> six-layer parse -> minimal params -> A/G/S proposals -> unique arbitration preview -> isolated preview.
// SKIP and ERR are returned unchanged and never trigger a stream.
export const evaluateTextTrigger = (input) => {
  const { text, worldState, streamState, incomingEvents = [], externalOverlay = {}, ablation = {}, actorId = DEFAULT_ACTOR } = input || {};
  const parsedR = parseTextToLogic(text);
  if (parsedR.tag !== 'OK') return parsedR;
  const paramsR = deriveMinimalParams(parsedR.value, externalOverlay);
  if (paramsR.tag !== 'OK') return paramsR;
  const params = paramsR.value;
  const ctx = {
    seq: worldState && Number.isSafeInteger(worldState.seq) ? worldState.seq : 0,
    tick: worldState && Number.isSafeInteger(worldState.worldTick) ? worldState.worldTick : 0,
    missedDays: missedDaysOf(Array.isArray(incomingEvents) ? incomingEvents : []),
  };
  const proposals = [
    ...(on(ablation, 'author') ? buildAuthorLifeProposals(params, ctx) : []),
    ...(on(ablation, 'game') ? buildGameLifeProposals(params, ctx) : []),
    ...(on(ablation, 'sim') ? buildSimLifeProposals(params, ctx) : []),
  ];
  const arb = runArbitration(proposals);
  if (arb.tag !== 'OK') return arb;
  const hasState = isPlainObject(worldState) && isPlainObject(streamState) && isPlainObject(worldState.origins);
  const before = hasState ? sha256({ worldState, streamState }) : null;
  const preview = hasState ? previewRoutes(worldState, streamState, actorId) : { routes: [], deltaActions: [], perDim: {} };
  const after = hasState ? sha256({ worldState, streamState }) : null;
  return {
    tag: 'OK',
    value: {
      parsed: parsedR.value,
      params,
      ctx,
      proposals,
      arbitration: arb.value,
      routes: preview.routes,
      deltaActions: preview.deltaActions,
      perDimension: preview.perDim,
      isolation: { before, after, intact: before === after },
    },
  };
};
