import { deepClone, deepFreeze, getOwn, hasOwn, isNat, isPlainObject } from './adt.mjs';
import { createInitialState, stateHash, obligationsOf } from './kernel.mjs';

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const resourcesOf = (o) => (o.lod === 'COLD_COMPRESSED' ? o.boundaryProxy.resources : o.resources);

const factRow = (f, extra) => ({
  factId: f.factId,
  subject: f.subject,
  predicate: f.predicate,
  value: f.value,
  status: f.status,
  ...extra,
});

const worldView = (s) => ({
  entities: Object.keys(s.origins).sort().map((id) => ({ id, kind: s.origins[id].kind, lod: s.origins[id].lod })),
  states: Object.keys(s.origins).sort().map((id) => ({ id, resources: resourcesOf(s.origins[id]) })),
  hyperedges: Object.keys(s.hyperedges).sort().map((id) => s.hyperedges[id]),
  facts: Object.keys(s.facts).sort().map((id) => factRow(s.facts[id], { recordedAtTick: s.facts[id].recordedAtTick })),
});

const hooksOf = (s) => {
  const hooks = [];
  for (const id of Object.keys(s.origins).sort()) {
    for (const ob of obligationsOf(s.origins[id])) {
      hooks.push({ originId: id, obligationId: ob.id, dueTick: ob.dueTick, fired: ob.fired, targetId: ob.targetId });
    }
  }
  return hooks;
};

const authorView = (s, cursor) => {
  const horizon = isNat(cursor) ? Math.min(cursor, s.worldTick) : s.worldTick;
  return {
    horizon,
    discourseCursor: horizon,
    beats: s.eventLog.filter((e) => e.tick <= horizon).map((e) => ({ seq: e.seq, eventId: e.eventId, type: e.type, tick: e.tick })),
    hooks: hooksOf(s),
    facts: Object.keys(s.facts)
      .sort()
      .filter((id) => s.facts[id].recordedAtTick <= horizon)
      .map((id) => factRow(s.facts[id], { recordedAtTick: s.facts[id].recordedAtTick })),
  };
};

const gameView = (s, pid) => {
  const known = typeof pid === 'string' && hasOwn(s.origins, pid);
  if (!known) return { perspectiveId: typeof pid === 'string' ? pid : null, known: false, knownFacts: [], resources: {}, obligations: [] };
  const table = getOwn(s.knowledge, pid, {});
  const knownFacts = Object.keys(table)
    .filter((fid) => table[fid] <= s.worldTick && hasOwn(s.facts, fid))
    .sort()
    .map((fid) => factRow(s.facts[fid], { knownAtTick: table[fid] }));
  const o = s.origins[pid];
  const obligations = obligationsOf(o).map((ob) => ({ id: ob.id, dueTick: ob.dueTick, fired: ob.fired, targetId: ob.targetId }));
  return { perspectiveId: pid, known: true, knownFacts, resources: resourcesOf(o), obligations };
};

const simView = (s) => {
  const ids = Object.keys(s.origins).sort();
  const wake = hooksOf(s).filter((h) => !h.fired);
  wake.sort((a, b) => a.dueTick - b.dueTick || byId({ id: a.originId + a.obligationId }, { id: b.originId + b.obligationId }));
  return {
    worldTick: s.worldTick,
    activeOrigins: ids.filter((id) => s.origins[id].lod !== 'COLD_COMPRESSED'),
    coldOrigins: ids.filter((id) => s.origins[id].lod === 'COLD_COMPRESSED'),
    wakeQueue: wake.map((h) => ({ originId: h.originId, obligationId: h.obligationId, dueTick: h.dueTick })),
    dirtyIds: s.dirtyIds,
    causalChain: s.eventLog.map((e) => ({ seq: e.seq, eventId: e.eventId, type: e.type, tick: e.tick })),
  };
};

export const projectFourViews = (state, opts = {}) => {
  const s = isPlainObject(state) && isPlainObject(state.origins) && Array.isArray(state.eventLog) ? state : createInitialState();
  const o = isPlainObject(opts) ? opts : {};
  const head = { schemaVersion: 1, worldId: s.worldId, seq: s.seq, worldTick: s.worldTick, stateHash: stateHash(s) };
  const pid = getOwn(o, 'perspectiveId', null);
  const cursor = getOwn(o, 'discourseCursor', null);
  const raw = {
    world: { ...head, ...worldView(s) },
    author: { ...head, ...authorView(s, cursor) },
    game: { ...head, ...gameView(s, pid) },
    sim: { ...head, ...simView(s) },
  };
  return deepFreeze(deepClone(raw));
};
