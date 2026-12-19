import { ok, err, sha256, hasOwn, getOwn, isPlainObject, isNat, isData } from './adt.mjs';
import { createOrigin, foldToCold, unfoldFromCold, computeNextWakeup } from './origin_body.mjs';

export const FACT_STATUSES = ['explicit', 'inferred', 'hypothesis', 'unknown'];
const isId = (v) => typeof v === 'string' && v !== '';
const uniqSorted = (xs) => [...new Set(xs)].sort();

export const createInitialState = ({ worldId = 'world', ruleVersion = 1 } = {}) => ({
  worldId,
  ruleVersion,
  seq: 0,
  worldTick: 0,
  origins: {},
  hyperedges: {},
  facts: {},
  knowledge: {},
  processedEventIds: {},
  dirtyIds: [],
  dependencyIndex: {},
  eventLog: [],
});

export const stateHash = (state) => sha256(state);

const isState = (s) =>
  isPlainObject(s) &&
  ['origins', 'hyperedges', 'facts', 'knowledge', 'processedEventIds', 'dependencyIndex'].every((k) => isPlainObject(s[k])) &&
  Array.isArray(s.eventLog) &&
  Array.isArray(s.dirtyIds) &&
  isNat(s.seq) &&
  isNat(s.worldTick);

export const obligationsOf = (origin) => (origin.lod === 'COLD_COMPRESSED' ? origin.boundaryProxy.obligations : origin.obligations);

const eventIdOf = (event) => (isPlainObject(event) && isId(event.eventId) ? event.eventId : null);
const reject = (state, code, event) => [state, [{ type: 'REJECTED', code, eventId: eventIdOf(event) }]];

const result = (s, effects, touched, edge = null) => ok({ s, effects, touched, edge });

const findOrigin = (st, id) => (isId(id) && hasOwn(st.origins, id) ? ok(st.origins[id]) : err('ORIGIN_NOT_FOUND', id));

const onRegister = (st, ev) => {
  const o = createOrigin(ev.spec);
  if (o.tag !== 'OK') return err('ORIGIN_INVALID', o.code);
  const id = o.value.id;
  if (hasOwn(st.origins, id)) return err('ORIGIN_EXISTS', id);
  return result({ ...st, origins: { ...st.origins, [id]: o.value } }, [{ type: 'ORIGIN_REGISTERED', originId: id }], [id]);
};

const onAddEdge = (st, ev) => {
  const e = ev.edge;
  if (!isPlainObject(e)) return err('EDGE_INVALID', null);
  if (!isId(e.id) || !isId(e.kind)) return err('EDGE_INVALID', null);
  if (!Array.isArray(e.members) || e.members.length < 1 || !e.members.every(isId)) return err('EDGE_INVALID', null);
  if (new Set(e.members).size !== e.members.length) return err('EDGE_DUPLICATE_MEMBER', e.id);
  if (!e.members.every((m) => hasOwn(st.origins, m))) return err('EDGE_UNKNOWN_MEMBER', e.id);
  if (hasOwn(st.hyperedges, e.id)) return err('EDGE_EXISTS', e.id);
  const edge = {
    id: e.id,
    members: [...e.members],
    kind: e.kind,
    condition: getOwn(e, 'condition', null),
    effect: getOwn(e, 'effect', null),
  };
  const next = { ...st, hyperedges: { ...st.hyperedges, [edge.id]: edge } };
  return result(next, [{ type: 'EDGE_ADDED', edgeId: edge.id }], edge.members, edge);
};

const onMutate = (st, ev) => {
  const f = findOrigin(st, ev.originId);
  if (f.tag !== 'OK') return f;
  const o = f.value;
  if (o.lod === 'COLD_COMPRESSED') return err('ORIGIN_COLD', o.id);
  if (!isId(ev.key) || !Number.isSafeInteger(ev.delta)) return err('BAD_MUTATION', null);
  const from = getOwn(o.resources, ev.key, 0);
  const to = from + ev.delta;
  if (!Number.isSafeInteger(to)) return err('RESOURCE_RANGE', ev.key);
  if (to < 0) return err('NEGATIVE_RESOURCE', ev.key);
  const next = { ...o, resources: { ...o.resources, [ev.key]: to } };
  const eff = [{ type: 'RESOURCE_CHANGED', originId: o.id, key: ev.key, from, to }];
  return result({ ...st, origins: { ...st.origins, [o.id]: next } }, eff, [o.id]);
};

const onFold = (st, ev) => {
  const f = findOrigin(st, ev.originId);
  if (f.tag !== 'OK') return f;
  const c = foldToCold(f.value);
  if (c.tag === 'SKIP') return err('ALREADY_COLD', ev.originId);
  if (c.tag !== 'OK') return err('FOLD_FAILED', c.code);
  const eff = [{ type: 'ORIGIN_FOLDED', originId: ev.originId, nextWakeup: c.value.boundaryProxy.nextWakeup }];
  return result({ ...st, origins: { ...st.origins, [ev.originId]: c.value } }, eff, [ev.originId]);
};

const fireOne = (origin, obligationId, at) => {
  const obligations = origin.obligations.map((ob) => (ob.id === obligationId ? { ...ob, fired: true } : ob));
  const lc = origin.localClock;
  const localClock = { ...lc, localTick: Math.max(lc.localTick, at), nextWakeup: computeNextWakeup(obligations) };
  return { ...origin, obligations, localClock };
};

const cmpDue = (a, b) => a.at - b.at || (a.originId < b.originId ? -1 : a.originId > b.originId ? 1 : 0) || (a.ob.id < b.ob.id ? -1 : 1);

const onAdvance = (st, ev) => {
  if (!Number.isSafeInteger(ev.delta) || ev.delta < 1) return err('BAD_DELTA', null);
  const from = st.worldTick;
  const to = from + ev.delta;
  if (!Number.isSafeInteger(to)) return err('TICK_OVERFLOW', null);
  const due = [];
  for (const id of Object.keys(st.origins).sort()) {
    for (const ob of obligationsOf(st.origins[id])) {
      if (!ob.fired && ob.dueTick <= to) due.push({ originId: id, ob, at: Math.max(ob.dueTick, from + 1) });
    }
  }
  due.sort(cmpDue);
  let origins = st.origins;
  const effects = [];
  for (const d of due) {
    let o = origins[d.originId];
    if (o.lod !== 'HOT_CONE') {
      if (o.lod === 'COLD_COMPRESSED') {
        const u = unfoldFromCold(o);
        if (u.tag !== 'OK') return err('UNFOLD_FAILED', u.code);
        o = u.value;
      }
      o = { ...o, lod: 'HOT_CONE' };
      effects.push({ type: 'ORIGIN_WOKEN', originId: d.originId, atTick: d.at });
    }
    origins = { ...origins, [d.originId]: fireOne(o, d.ob.id, d.at) };
    effects.push({
      type: 'OBLIGATION_FIRED',
      originId: d.originId,
      obligationId: d.ob.id,
      dueTick: d.ob.dueTick,
      atTick: d.at,
      targetId: d.ob.targetId,
      payload: d.ob.payload,
    });
  }
  effects.push({ type: 'TICK_ADVANCED', from, to });
  return result({ ...st, worldTick: to, origins }, effects, uniqSorted(due.map((d) => d.originId)));
};

const checkFact = (st, f) => {
  if (!isPlainObject(f) || !isId(f.factId) || !isId(f.subject) || !isId(f.predicate)) return err('FACT_INVALID', null);
  if (!isData(f.value) || !FACT_STATUSES.includes(f.status) || !Array.isArray(f.visibleTo)) return err('FACT_INVALID', null);
  if (hasOwn(st.facts, f.factId)) return err('FACT_EXISTS', f.factId);
  const seen = new Set();
  for (const v of f.visibleTo) {
    if (!isPlainObject(v) || !isId(v.originId) || !isNat(v.delay)) return err('FACT_BAD_VISIBILITY', null);
    if (seen.has(v.originId)) return err('FACT_DUPLICATE_VISIBILITY', v.originId);
    if (!hasOwn(st.origins, v.originId)) return err('FACT_UNKNOWN_ORIGIN', v.originId);
    if (!Number.isSafeInteger(st.worldTick + v.delay)) return err('FACT_BAD_VISIBILITY', null);
    seen.add(v.originId);
  }
  return ok(f);
};

const onFact = (st, ev) => {
  const c = checkFact(st, ev.fact);
  if (c.tag !== 'OK') return c;
  const f = c.value;
  const fact = { factId: f.factId, subject: f.subject, predicate: f.predicate, value: f.value, status: f.status };
  let knowledge = st.knowledge;
  for (const v of f.visibleTo) {
    const known = { ...getOwn(knowledge, v.originId, {}), [f.factId]: st.worldTick + v.delay };
    knowledge = { ...knowledge, [v.originId]: known };
  }
  const stored = { ...fact, recordedAtTick: st.worldTick };
  const touched = uniqSorted(f.visibleTo.map((v) => v.originId));
  return result({ ...st, facts: { ...st.facts, [f.factId]: stored }, knowledge }, [{ type: 'FACT_RECORDED', factId: f.factId }], touched);
};

const HANDLERS = {
  REGISTER_ORIGIN: onRegister,
  ADD_HYPEREDGE: onAddEdge,
  MUTATE_RESOURCE: onMutate,
  FOLD_ORIGIN: onFold,
  ADVANCE_TICK: onAdvance,
  RECORD_FACT: onFact,
};

// Incremental derived data: patch dependencyIndex per new edge, follow it to mark the dirty set.
const incrementalDerive = (prev, next, r) => {
  let index = prev.dependencyIndex;
  if (r.edge !== null) {
    for (const m of r.edge.members) index = { ...index, [m]: uniqSorted([...getOwn(index, m, []), r.edge.id]) };
  }
  const dirty = new Set(r.touched);
  for (const t of r.touched) for (const eid of getOwn(index, t, [])) for (const m of next.hyperedges[eid].members) dirty.add(m);
  return { index, dirty: uniqSorted([...dirty]) };
};

// Independent derived data: rebuild the whole index from hyperedges and scan every edge for the dirty set.
const scratchDerive = (prev, next, r) => {
  const index = {};
  for (const eid of Object.keys(next.hyperedges).sort()) {
    for (const m of next.hyperedges[eid].members) index[m] = uniqSorted([...getOwn(index, m, []), eid]);
  }
  const touched = new Set(r.touched);
  const dirty = new Set(touched);
  for (const eid of Object.keys(next.hyperedges)) {
    const members = next.hyperedges[eid].members;
    if (members.some((m) => touched.has(m))) for (const m of members) dirty.add(m);
  }
  return { index, dirty: uniqSorted([...dirty]) };
};

const stepWith = (state, event, derive) => {
  if (!isState(state)) return reject(state, 'BAD_STATE', event);
  const eventId = eventIdOf(event);
  if (eventId === null) return reject(state, 'BAD_EVENT', event);
  if (hasOwn(state.processedEventIds, eventId)) return [state, [{ type: 'SKIPPED', reason: 'DUPLICATE_EVENT', eventId }]];
  if (!isData(event)) return reject(state, 'BAD_EVENT', event);
  if (typeof event.type !== 'string' || !hasOwn(HANDLERS, event.type)) return reject(state, 'UNKNOWN_EVENT_TYPE', event);
  const r = HANDLERS[event.type](state, event);
  if (r.tag !== 'OK') return reject(state, r.code, event);
  const seq = state.seq + 1;
  const { index, dirty } = derive(state, r.value.s, r.value);
  const nextState = {
    ...r.value.s,
    seq,
    processedEventIds: { ...state.processedEventIds, [eventId]: seq },
    dirtyIds: dirty,
    dependencyIndex: index,
    eventLog: [...state.eventLog, { seq, eventId, type: event.type, tick: r.value.s.worldTick }],
  };
  const effects = [{ type: 'APPLIED', eventId, seq }, ...r.value.effects, { type: 'DIRTY_MARKED', ids: dirty }];
  return [nextState, effects];
};

export const step = (state, event) => {
  try {
    return stepWith(state, event, incrementalDerive);
  } catch (e) {
    return reject(state, 'INTERNAL_ERROR', event);
  }
};

export const recomputeFromScratch = (initialState, events) => {
  let s = isState(initialState)
    ? { ...initialState, dirtyIds: [], dependencyIndex: {} }
    : createInitialState();
  for (const ev of Array.isArray(events) ? events : []) {
    try {
      s = stepWith(s, ev, scratchDerive)[0];
    } catch (e) {
      // a throwing event is treated as rejected, exactly like step()
    }
  }
  return s;
};
