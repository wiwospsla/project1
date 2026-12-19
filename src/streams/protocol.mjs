import { ok, err, hasOwn, getOwn, isPlainObject, isNat, deepClone, deepFreeze } from '../core/adt.mjs';

// Hard-contract layers. This table is the only source of `priority`; stream preference never changes it.
export const CONTRACT_PRIORITY = Object.freeze({ INVARIANT: 3, DUE_OBLIGATION: 2, CONCURRENT_PROPOSAL: 1 });
export const STREAMS = Object.freeze(['author', 'game', 'simulation']);

// Integer fixed-point domain 0..10000. Total: non-numbers and NaN map to 0.
export const clamp10k = (v) => (typeof v !== 'number' || Number.isNaN(v) ? 0 : Math.max(0, Math.min(10000, Math.trunc(v))));

const toInt = (v) => (Number.isSafeInteger(v) ? v : 0);

// Read-only author-state helpers shared by the streams (authorState lives in author.mjs, readers live here).
export const debtOf = (author, id) => toInt(getOwn(author.debts, id, 0));
export const resentmentOf = (author, actorId) => {
  let r = 0;
  for (const k of Object.keys(author.relations)) {
    if (k.split('|').includes(actorId)) r = Math.max(r, toInt(author.relations[k].resentment));
  }
  return r;
};

const isId = (v) => typeof v === 'string' && v !== '';
const isIdList = (v) => Array.isArray(v) && v.every(isId);
const isIntVec = (v) => Array.isArray(v) && v.length > 0 && v.every(Number.isSafeInteger);
const PRIORITIES = Object.values(CONTRACT_PRIORITY);

const FIELD_CHECKS = [
  ['id', isId],
  ['stream', (v) => STREAMS.includes(v)],
  ['triggerId', isId],
  ['baseSeq', isNat],
  ['contract', (v) => hasOwn(CONTRACT_PRIORITY, v)],
  ['readSet', isIdList],
  ['writeSet', isIdList],
  ['effects', (v) => Array.isArray(v) && v.every(isPlainObject)],
  ['valueVector', isIntVec],
  ['idempotencyKey', isId],
  ['evidenceIds', isIdList],
];

export const createProposal = (spec) => {
  if (!isPlainObject(spec)) return err('PROPOSAL_NOT_OBJECT', null);
  for (const [name, check] of FIELD_CHECKS) if (!check(spec[name])) return err('BAD_FIELD', name);
  const priority = CONTRACT_PRIORITY[spec.contract];
  if (hasOwn(spec, 'priority') && spec.priority !== priority) return err('PRIORITY_OVERRIDE', spec.id);
  return ok(deepFreeze(deepClone({
    id: spec.id,
    stream: spec.stream,
    triggerId: spec.triggerId,
    baseSeq: spec.baseSeq,
    contract: spec.contract,
    priority,
    readSet: spec.readSet,
    writeSet: spec.writeSet,
    effects: spec.effects,
    valueVector: spec.valueVector,
    idempotencyKey: spec.idempotencyKey,
    evidenceIds: spec.evidenceIds,
  })));
};

// vecA is dominated by vecB: B is >= on every dimension and > on at least one.
export const isDominated = (vecA, vecB) => {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length !== vecB.length) return false;
  let strictly = false;
  for (let i = 0; i < vecA.length; i += 1) {
    if (vecB[i] < vecA[i]) return false;
    if (vecB[i] > vecA[i]) strictly = true;
  }
  return strictly;
};

export const paretoFrontier = (items, getVec = (x) => x) => {
  const list = Array.isArray(items) ? items : [];
  return list.filter((it, i) => !list.some((other, j) => j !== i && isDominated(getVec(it), getVec(other))));
};

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const conflicts = (a, b) => a.writeSet.some((w) => b.writeSet.includes(w));
const reads = (p) => (isIdList(p.readSet) ? p.readSet : []);

// Read-write conflict: one side writes a key the other side reads (either direction). Missing readSet counts as empty.
export const hasReadWriteConflict = (a, b) =>
  a.writeSet.some((w) => reads(b).includes(w)) || b.writeSet.some((w) => reads(a).includes(w));

// All conflicting pairs, ordered by id: write-write pairs and read-write pairs (a pair may appear in both lists).
export const detectConflicts = (proposals) => {
  const list = (Array.isArray(proposals) ? proposals : []).filter(isShapedLoose).sort(byId);
  const writeWrite = [];
  const readWrite = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (conflicts(list[i], list[j])) writeWrite.push([list[i].id, list[j].id]);
      if (hasReadWriteConflict(list[i], list[j])) readWrite.push([list[i].id, list[j].id]);
    }
  }
  return { writeWrite, readWrite };
};
const sameVec = (a, b) => a.valueVector.length === b.valueVector.length && a.valueVector.every((x, i) => x === b.valueVector[i]);

function isShapedLoose(p) {
  return isPlainObject(p) && isId(p.id) && isIdList(p.writeSet);
}

const isShaped = (p) =>
  isPlainObject(p) && isId(p.id) && isId(p.idempotencyKey) && PRIORITIES.includes(p.priority) &&
  isIdList(p.writeSet) && isIntVec(p.valueVector);

const dedupe = (sorted) => {
  const seen = new Map();
  const unique = [];
  const duplicates = [];
  for (const p of sorted) {
    if (seen.has(p.idempotencyKey)) duplicates.push({ id: p.id, of: seen.get(p.idempotencyKey) });
    else {
      seen.set(p.idempotencyKey, p.id);
      unique.push(p);
    }
  }
  return { unique, duplicates };
};

const components = (nodes) => {
  const left = new Set(nodes);
  const out = [];
  for (const start of nodes) {
    if (!left.has(start)) continue;
    const comp = [];
    const stack = [start];
    left.delete(start);
    while (stack.length > 0) {
      const cur = stack.pop();
      comp.push(cur);
      for (const n of nodes) {
        if (left.has(n) && conflicts(cur, n)) {
          left.delete(n);
          stack.push(n);
        }
      }
    }
    out.push(comp.sort(byId));
  }
  return out;
};

// One layer = one contract priority. Higher layers claim their write sets first; peers inside a layer are
// compared only by Pareto dominance. Mutually non-dominated peers are returned as a frontier, never scored.
export const runArbitration = (proposals, opts = {}) => {
  const checkReadWrite = !isPlainObject(opts) || opts.checkReadWrite !== false;
  if (!Array.isArray(proposals)) return err('BAD_PROPOSALS', null);
  const bad = proposals.findIndex((p) => !isShaped(p));
  if (bad >= 0) return err('BAD_PROPOSAL', bad);
  const { unique, duplicates } = dedupe([...proposals].sort(byId));
  const accepted = [];
  const rejected = [];
  const groups = [];
  const claimed = [];
  for (const prio of [...new Set(unique.map((p) => p.priority))].sort((a, b) => b - a)) {
    const cands = [];
    for (const p of unique.filter((u) => u.priority === prio)) {
      const hit = claimed.find((c) => conflicts(p, c));
      const stale = checkReadWrite && !hit ? claimed.find((c) => c.writeSet.some((w) => reads(p).includes(w))) : undefined;
      if (hit) rejected.push({ id: p.id, reason: 'LOWER_PRIORITY', by: hit.id });
      else if (stale) rejected.push({ id: p.id, reason: 'READ_WRITE_CONFLICT', by: stale.id });
      else cands.push(p);
    }
    const alive = cands.filter((p) => {
      const by = cands.find((q) => q !== p && conflicts(p, q) && isDominated(p.valueVector, q.valueVector));
      if (by) rejected.push({ id: p.id, reason: 'DOMINATED', by: by.id });
      return !by;
    });
    for (const comp of components(alive)) {
      if (comp.length === 1 || comp.every((p) => sameVec(p, comp[0]))) {
        const chosen = [];
        for (const p of comp) {
          const hit = chosen.find((c) => conflicts(p, c));
          if (hit) rejected.push({ id: p.id, reason: 'ID_TIEBREAK', by: hit.id });
          else chosen.push(p);
        }
        accepted.push(...chosen);
        claimed.push(...chosen);
      } else {
        groups.push(comp.map((p) => p.id));
        claimed.push(...comp);
      }
    }
  }
  const frontier = unique.filter((p) => groups.some((g) => g.includes(p.id)));
  return ok({ accepted, rejected, duplicates, groups, frontier });
};
