import { hasOwn, getOwn, isNat } from '../core/adt.mjs';
import { clamp10k } from './protocol.mjs';

export const BURST_DIFFUSION = 3000;
export const DELAY_TICKS = 2;
const PRESSURE_PER_X = 200; // 2 * x * 100: pressure rises by 2x hundredths when the delayed secret arrives.

export const createSimState = ({ enableThirdOrder = true, socialNode = 'council' } = {}) => ({
  pressure: 0,
  cumulativeDiffusion: 0,
  pendingDelays: [],
  enableThirdOrder: enableThirdOrder === true,
  burstCount: 0,
  burstKeys: [],
  reserve: 3,
  socialNode,
});

const resourcesOf = (o) => (o.lod === 'COLD_COMPRESSED' ? o.boundaryProxy.resources : o.resources);

const factsKnownBy = (world, nodeId, predicate) => {
  const table = getOwn(world.knowledge, nodeId, {});
  return Object.keys(table)
    .filter((f) => table[f] <= world.worldTick && hasOwn(world.facts, f) && world.facts[f].predicate === predicate)
    .sort();
};

const byArrival = (a, b) => a.arriveTick - b.arriveTick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Additive and at-most-second-order diffusion per step. No third-order term lives here.
const additiveDiffusion = (c1, c2, c3) => 100 * c1 + 200 * c2 + 300 * c3 + 150 * (c1 && c2 ? 1 : 0);

// G -> S frozen equations. The kernel already deducted Q' = Q - x through the game's events; this schedules the
// 2-tick light-cone delay, lands arrivals (P' = clamp10k(P + 2*x*100)) and derives the joint burst from world state only.
export const applyGameToSim = (worldState, simState, action = {}) => {
  const node = simState.socialNode;
  let pending = simState.pendingDelays.map((d) => ({ ...d }));
  if (action.kind === 'SECRET_AID') {
    const x = isNat(action.x) ? action.x : 2;
    const factId = typeof action.factId === 'string' ? action.factId : `secret-${worldState.seq}`;
    const id = 'delay-' + factId;
    if (!pending.some((d) => d.id === id)) {
      const sourceAction = { kind: 'SECRET_AID', actorId: action.actorId || null, x, factId };
      const arriveTick = worldState.worldTick + DELAY_TICKS;
      pending.push({ id, arriveTick, kind: 'SECRET_LEAK', deltaPressure: PRESSURE_PER_X * x, sourceAction });
    }
  }
  const arrived = pending.filter((d) => d.arriveTick <= worldState.worldTick).sort(byArrival);
  pending = pending.filter((d) => d.arriveTick > worldState.worldTick);
  const undercurrentArrived = arrived.reduce((sum, d) => sum + d.deltaPressure, 0);
  const worldEvents = arrived.map((d) => ({
    eventId: 'sim-leak-' + d.sourceAction.factId,
    type: 'RECORD_FACT',
    fact: {
      factId: 'leak-' + d.sourceAction.factId,
      subject: d.sourceAction.actorId || 'unknown',
      predicate: 'secret_leak_arrived',
      value: d.sourceAction.x,
      status: 'explicit',
      visibleTo: [{ originId: node, delay: 0 }],
    },
  }));
  const nodeOrigin = hasOwn(worldState.origins, node) ? worldState.origins[node] : null;
  const c1 = nodeOrigin !== null && getOwn(resourcesOf(nodeOrigin), 'food', 0) <= 2;
  const c2 = factsKnownBy(worldState, node, 'audit_inquiry_active').length > 0;
  const leakIds = [...factsKnownBy(worldState, node, 'secret_leak_arrived'), ...worldEvents.map((e) => e.fact.factId)].sort();
  const c3 = leakIds.length > 0;
  const used = new Set(simState.burstKeys);
  const burstFactId = leakIds.find((id) => !used.has(node + ':' + id)) ?? null;
  const key = `${node}:${burstFactId}`;
  const jointBurst = simState.enableThirdOrder && c1 && c2 && burstFactId !== null ? 1 : 0;
  const diffusion = additiveDiffusion(c1 ? 1 : 0, c2 ? 1 : 0, c3 ? 1 : 0) + BURST_DIFFUSION * jointBurst;
  const next = {
    ...simState,
    pressure: clamp10k(simState.pressure + undercurrentArrived),
    cumulativeDiffusion: simState.cumulativeDiffusion + diffusion,
    pendingDelays: pending,
    burstCount: simState.burstCount + jointBurst,
    burstKeys: jointBurst === 1 ? [...simState.burstKeys, key] : [...simState.burstKeys],
    reserve: Math.max(0, simState.reserve - jointBurst),
  };
  const effects = [
    ...arrived.map((d) => ({ type: 'UNDERCURRENT_ARRIVED', delayId: d.id, deltaPressure: d.deltaPressure })),
    ...(jointBurst === 1 ? [{ type: 'JOINT_BURST', node, burstFactId, diffusion: BURST_DIFFUSION }] : []),
  ];
  return { simState: next, worldEvents, undercurrentArrived, jointBurst, burstFactId: jointBurst === 1 ? burstFactId : null, effects };
};

// Exact third-order finite difference: ABC - AB - AC - BC + A + B + C - none. Invalid input yields NaN.
export const computeThirdOrderDiff = (outcomes) => {
  const keys = ['none', 'A', 'B', 'C', 'AB', 'AC', 'BC', 'ABC'];
  if (outcomes === null || typeof outcomes !== 'object' || !keys.every((k) => Number.isSafeInteger(outcomes[k]))) return NaN;
  const o = outcomes;
  return o.ABC - o.AB - o.AC - o.BC + o.A + o.B + o.C - o.none;
};
