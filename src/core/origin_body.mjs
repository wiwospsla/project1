import { ok, err, skip, deepClone, sha256, hasOwn, isPlainObject, isNat, isData } from './adt.mjs';

export const KINDS = ['CHARACTER', 'NARRATOR', 'POV', 'INSTITUTION', 'FACTION'];
export const PRIMITIVES = ['entities', 'states', 'relations', 'changes', 'conditions', 'timeline', 'experiences', 'drives'];
export const LODS = ['HOT_CONE', 'WARM_BOUNDARY', 'COLD_COMPRESSED'];

const isStr = (v) => typeof v === 'string';
const isId = (v) => typeof v === 'string' && v !== '';
const isBool = (v) => typeof v === 'boolean';
const isStrList = (v) => Array.isArray(v) && v.every(isStr);
const isDataList = (v) => Array.isArray(v) && isData(v);
const isObj = (v) => isPlainObject(v);
const isWake = (v) => v === null || isNat(v);
const isDeform = (v) => Array.isArray(v) && v.length === 9 && v.every(Number.isSafeInteger);
const isResources = (v) => isPlainObject(v) && Object.keys(v).every((k) => isNat(v[k]));

// Validates a plain object against { key: [default, checker] } and returns a fresh normalized copy.
const shape = (v, name, defs) => {
  const o = v === undefined ? {} : v;
  if (!isPlainObject(o)) return err('BAD_FIELD', name);
  for (const k of Object.keys(o)) if (!hasOwn(defs, k)) return err('UNKNOWN_KEY', name + '.' + k);
  const out = {};
  for (const k of Object.keys(defs)) {
    const [dflt, check] = defs[k];
    const val = hasOwn(o, k) ? o[k] : dflt;
    if (!check(val)) return err('BAD_FIELD', name + '.' + k);
    out[k] = deepClone(val);
  }
  return ok(out);
};

export const computeNextWakeup = (obligations) => {
  let best = null;
  for (const ob of Array.isArray(obligations) ? obligations : []) {
    if (ob && ob.fired === false && Number.isSafeInteger(ob.dueTick) && (best === null || ob.dueTick < best)) best = ob.dueTick;
  }
  return best;
};

const zeros9 = () => [0, 0, 0, 0, 0, 0, 0, 0, 0];

const TOP = {
  id: [null, isId],
  kind: [null, (v) => KINDS.includes(v)],
  atomicSeed: [{}, isObj],
  philosophyLenses: [[], isStrList],
  tensions: [[], isDataList],
  reflexiveSelf: [{}, isObj],
  localClock: [{}, isObj],
  umwelt: [{}, isObj],
  topology: [{}, isObj],
  lod: ['HOT_CONE', isStr],
  resources: [{}, isResources],
  obligations: [[], Array.isArray],
};

const SEED = Object.fromEntries(PRIMITIVES.map((p) => [p, [[], isDataList]]));
const SELF = {
  firstOrderDesires: [[], isStrList],
  secondOrderDesires: [[], isStrList],
  narrativeIdentity: ['', isStr],
  abyss: ['', isStr],
};
const CLOCK = { rate: [1, (v) => Number.isSafeInteger(v) && v >= 1], localTick: [0, isNat], nextWakeup: [null, isWake] };
const UMWELT = { perceivedIds: [[], isStrList], actionableIds: [[], isStrList], knowledgeCutoff: [0, isNat] };
const TOPO = {
  nodes: [[], isDataList],
  edges: [[], isDataList],
  hyperedges: [[], isDataList],
  boundaryPorts: [[], isDataList],
  deformation9: [zeros9(), isDeform],
};
const OBLIGATION = { id: [null, isId], dueTick: [null, isNat], targetId: [null, isId], payload: [null, isData], fired: [false, isBool] };

const normalizeObligations = (list) => {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const r = shape(raw, 'obligation', OBLIGATION);
    if (r.tag !== 'OK') return r;
    if (seen.has(r.value.id)) return err('DUPLICATE_OBLIGATION', r.value.id);
    seen.add(r.value.id);
    out.push(r.value);
  }
  return ok(out);
};

export const createOrigin = (spec) => {
  if (!isPlainObject(spec)) return err('SPEC_NOT_OBJECT', null);
  if (!isData(spec)) return err('SPEC_NOT_DATA', null);
  const top = shape(spec, 'origin', TOP);
  if (top.tag !== 'OK') return top;
  const t = top.value;
  if (t.lod === 'COLD_COMPRESSED') return err('LOD_COLD_FORBIDDEN', t.id);
  if (t.lod !== 'HOT_CONE' && t.lod !== 'WARM_BOUNDARY') return err('BAD_FIELD', 'origin.lod');
  const parts = [
    ['atomicSeed', SEED],
    ['reflexiveSelf', SELF],
    ['localClock', CLOCK],
    ['umwelt', UMWELT],
    ['topology', TOPO],
  ];
  const built = {};
  for (const [name, defs] of parts) {
    const r = shape(t[name], name, defs);
    if (r.tag !== 'OK') return r;
    built[name] = r.value;
  }
  const obs = normalizeObligations(t.obligations);
  if (obs.tag !== 'OK') return obs;
  built.localClock.nextWakeup = computeNextWakeup(obs.value);
  return ok({
    id: t.id,
    kind: t.kind,
    atomicSeed: built.atomicSeed,
    philosophyLenses: t.philosophyLenses,
    tensions: t.tensions,
    reflexiveSelf: built.reflexiveSelf,
    localClock: built.localClock,
    umwelt: built.umwelt,
    topology: built.topology,
    lod: t.lod,
    resources: t.resources,
    obligations: obs.value,
  });
};

export const originHash = (origin) => sha256(origin);

export const foldToCold = (origin) => {
  if (isPlainObject(origin) && origin.lod === 'COLD_COMPRESSED') return skip('ALREADY_COLD');
  const v = createOrigin(origin);
  if (v.tag !== 'OK') return err('ORIGIN_INVALID', v.code);
  const snap = v.value;
  if (snap.lod !== 'HOT_CONE') return err('NOT_HOT', snap.lod);
  return ok({
    id: snap.id,
    kind: snap.kind,
    lod: 'COLD_COMPRESSED',
    boundaryProxy: {
      originId: snap.id,
      nextWakeup: snap.localClock.nextWakeup,
      obligations: deepClone(snap.obligations),
      resources: deepClone(snap.resources),
      stateHash: originHash(snap),
    },
    coldSnapshot: deepClone(snap),
  });
};

export const unfoldFromCold = (origin) => {
  if (!isPlainObject(origin)) return err('ORIGIN_INVALID', null);
  if (origin.lod === 'HOT_CONE' || origin.lod === 'WARM_BOUNDARY') return skip('NOT_COLD');
  if (origin.lod !== 'COLD_COMPRESSED' || !isPlainObject(origin.boundaryProxy)) return err('COLD_INVALID', null);
  const proxy = origin.boundaryProxy;
  if (originHash(origin.coldSnapshot) !== proxy.stateHash) return err('HASH_MISMATCH', proxy.originId);
  const v = createOrigin(origin.coldSnapshot);
  if (v.tag !== 'OK') return err('SNAPSHOT_INVALID', v.code);
  if (v.value.id !== proxy.originId) return err('ID_MISMATCH', proxy.originId);
  return ok(v.value);
};
