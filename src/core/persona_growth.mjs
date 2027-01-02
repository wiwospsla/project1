// src/core/persona_growth.mjs - Multi-dimensional persona + PAD mood growth loop.
// Reads/writes optional `graph.persona` on existing `oc_mind_graph_state` docs without
// altering node/edge schemas or introducing new KV keys.
// Pure, deterministic zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols).

import { createHash } from 'node:crypto';

export const PERSONA_SCHEMA = 'p1.persona_state.v1';
export const PERSONA_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const PERSONA_MAX_VERSIONS = 50;
export const PERSONA_DECAY_LAMBDA = 0.15;

export const PERSONA_DIMS = Object.freeze([
  'openness',
  'conscientiousness',
  'extraversion',
  'agreeableness',
  'neuroticism',
]);

export const DEFAULT_PERSONA = Object.freeze({
  personaId: 'default',
  openness: 0.5,
  conscientiousness: 0.5,
  extraversion: 0.5,
  agreeableness: 0.5,
  neuroticism: 0.5,
});

export const DEFAULT_PAD = Object.freeze({
  pleasure: 0,
  arousal: 0,
  dominance: 0,
});

export const PERSONA_ACTIONS = Object.freeze([
  'approach',
  'avoid',
  'confront',
  'withdraw',
  'defer',
  'share',
  'conceal',
]);

const EVENT_KINDS = Object.freeze(new Set([
  'praise',
  'threat',
  'betrayal',
  'conflict',
  'gift',
  'loss',
  'discovery',
  'request',
  'neutral',
]));

const TRAIT_ALIASES = Object.freeze({
  openness: ['openness'],
  conscientiousness: ['conscientiousness', 'conscientious'],
  extraversion: ['extraversion'],
  agreeableness: ['agreeableness', 'agreeable'],
  neuroticism: ['neuroticism'],
});

const ACTION_WEIGHTS = Object.freeze({
  approach: Object.freeze({
    bias: 0.1, pleasure: 0.45, arousal: 0.25, dominance: 0.3,
    openness: 0.3, conscientiousness: 0.1, extraversion: 0.5, agreeableness: 0.1, neuroticism: -0.35,
    threat: -0.55, stake: 0.1,
  }),
  avoid: Object.freeze({
    bias: 0.05, pleasure: -0.3, arousal: 0.2, dominance: -0.45,
    openness: -0.2, conscientiousness: 0.05, extraversion: -0.4, agreeableness: 0.0, neuroticism: 0.65,
    threat: 0.55, stake: 0.15,
  }),
  confront: Object.freeze({
    bias: 0.0, pleasure: -0.35, arousal: 0.55, dominance: 0.6,
    openness: 0.0, conscientiousness: 0.1, extraversion: 0.35, agreeableness: -0.65, neuroticism: -0.1,
    threat: 0.4, stake: 0.35,
  }),
  withdraw: Object.freeze({
    bias: 0.0, pleasure: -0.45, arousal: -0.35, dominance: -0.4,
    openness: -0.15, conscientiousness: 0.0, extraversion: -0.55, agreeableness: -0.1, neuroticism: 0.55,
    threat: 0.35, stake: 0.0,
  }),
  defer: Object.freeze({
    bias: 0.05, pleasure: 0.05, arousal: -0.2, dominance: -0.35,
    openness: 0.0, conscientiousness: 0.45, extraversion: -0.15, agreeableness: 0.6, neuroticism: 0.15,
    threat: 0.15, stake: 0.25,
  }),
  share: Object.freeze({
    bias: 0.05, pleasure: 0.5, arousal: 0.15, dominance: 0.05,
    openness: 0.35, conscientiousness: 0.05, extraversion: 0.55, agreeableness: 0.55, neuroticism: -0.25,
    threat: -0.4, stake: -0.1,
  }),
  conceal: Object.freeze({
    bias: 0.05, pleasure: -0.15, arousal: 0.1, dominance: 0.2,
    openness: -0.3, conscientiousness: 0.3, extraversion: -0.35, agreeableness: -0.35, neuroticism: 0.35,
    threat: 0.4, stake: 0.45,
  }),
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validId = (id) => typeof id === 'string' && ID_RE.test(id.trim());
const round4 = (n) => Number((Number.isFinite(n) ? n : 0).toFixed(4));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : 0));
const clamp01 = (v) => round4(clamp(v, 0, 1));
const clampPad = (v) => round4(clamp(v, -1, 1));

function stableStringify(val) {
  return JSON.stringify(val, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

function hashId(prefix, payload, len = 16) {
  const digest = createHash('sha256').update(stableStringify(payload)).digest('hex').slice(0, len);
  return `${prefix}_${digest}`;
}

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function normalizeDimValue(raw, fallback = 0.5) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  // OC node traits are stored on a 0..100 integer scale; persona dims use 0..1.
  return clamp01(n > 1 ? n / 100 : n);
}

function extractNodePersona(node) {
  const tr = isPlain(node?.traits) ? node.traits : {};
  const dims = {};
  for (const dim of PERSONA_DIMS) {
    const keys = TRAIT_ALIASES[dim];
    let val = DEFAULT_PERSONA[dim];
    for (const k of keys) {
      if (Object.hasOwn(tr, k) && Number.isFinite(Number(tr[k]))) {
        val = normalizeDimValue(tr[k], DEFAULT_PERSONA[dim]);
        break;
      }
    }
    dims[dim] = val;
  }
  return dims;
}

export function normalizePersona(input, fallbackId = 'default') {
  const src = isPlain(input) ? input : {};
  const personaId = validId(src.personaId) ? src.personaId.trim() : (validId(fallbackId) ? fallbackId.trim() : 'default');
  const dims = {};
  for (const dim of PERSONA_DIMS) {
    dims[dim] = Object.hasOwn(src, dim) ? normalizeDimValue(src[dim], DEFAULT_PERSONA[dim]) : DEFAULT_PERSONA[dim];
  }
  return { personaId, ...dims };
}

export function createPad(seed = {}) {
  const src = isPlain(seed) ? seed : {};
  return {
    pleasure: clampPad(src.pleasure ?? 0),
    arousal: clampPad(src.arousal ?? 0),
    dominance: clampPad(src.dominance ?? 0),
  };
}

/**
 * Exponential decay of PAD toward a baseline over dtTicks:
 *   next[k] = baseline[k] + (pad[k] - baseline[k]) * exp(-rate * max(0, dtTicks))
 * Deterministic, pure, clamped to [-1, 1] and rounded to 4 decimals.
 */
export function padDecay(pad, dtTicks = 0, opts = {}) {
  const cur = createPad(pad);
  const base = createPad(opts?.baseline || DEFAULT_PAD);
  const dt = Math.max(0, Number.isFinite(Number(dtTicks)) ? Number(dtTicks) : 0);
  const rate = Math.max(0, Number.isFinite(Number(opts?.rate)) ? Number(opts.rate) : PERSONA_DECAY_LAMBDA);
  const factor = Math.exp(-rate * dt);
  return {
    pleasure: clampPad(base.pleasure + (cur.pleasure - base.pleasure) * factor),
    arousal: clampPad(base.arousal + (cur.arousal - base.arousal) * factor),
    dominance: clampPad(base.dominance + (cur.dominance - base.dominance) * factor),
  };
}

function normalizeEvent(event) {
  if (!isPlain(event)) return { ok: false, code: 'PERSONA_INVALID', message: 'event must be an object' };
  const kind = typeof event.kind === 'string' && event.kind.trim() ? event.kind.trim().toLowerCase() : 'neutral';
  if (!EVENT_KINDS.has(kind)) {
    return { ok: false, code: 'PERSONA_INVALID', message: `unknown event.kind: ${kind}` };
  }
  const intensity = clamp(event.intensity ?? 0.5, 0, 1);
  const hasValence = Object.hasOwn(event, 'valence') && Number.isFinite(Number(event.valence));
  const defaultValence = (kind === 'threat' || kind === 'betrayal' || kind === 'conflict' || kind === 'loss')
    ? -0.6
    : ((kind === 'praise' || kind === 'gift' || kind === 'discovery') ? 0.6 : 0);
  const valence = clamp(hasValence ? Number(event.valence) : defaultValence, -1, 1);
  const agency = event.agency === 'self' || event.agency === 'other' || event.agency === 'circumstance'
    ? event.agency
    : 'other';
  const target = typeof event.target === 'string' ? event.target.trim().slice(0, 64) : '';
  return {
    ok: true,
    event: { kind, valence: round4(valence), intensity: round4(intensity), target, agency },
  };
}

/**
 * Appraise an event into PAD deltas modulated by persona dimensions.
 * Formulas (all inputs normalized: dims in [0,1], valence in [-1,1], intensity in [0,1]):
 *   - pleasure:
 *       negative valence: valence * intensity * (0.55 + 0.90 * neuroticism - 0.15 * conscientiousness)
 *       positive valence: valence * intensity * (0.60 + 0.45 * extraversion + 0.25 * agreeableness)
 *   - arousal:
 *       positive valence: intensity * (0.25 + 0.55 * extraversion + 0.20 * openness)
 *       negative valence: intensity * (0.30 + 0.50 * neuroticism + 0.15 * (1 - agreeableness))
 *   - dominance:
 *       agency='self' -> +0.25, 'other' -> -0.15, 'circumstance' -> -0.05
 *       base = (agencyBias + valence * 0.25) * intensity
 *       delta = base + intensity * (0.25 * (extraversion - 0.5) - 0.35 * (neuroticism - 0.5) + 0.15 * (conscientiousness - 0.5))
 */
export function appraiseEvent(persona, pad, event) {
  const p = normalizePersona(persona);
  const curPad = createPad(pad);
  const norm = normalizeEvent(event);
  if (!norm.ok) return norm;
  const ev = norm.event;

  const isNeg = ev.valence < 0;
  const kindBoost = (ev.kind === 'betrayal' || ev.kind === 'threat')
    ? 1.15
    : ((ev.kind === 'discovery' && p.openness >= 0.5) ? 1.1 : 1.0);

  const dpRaw = isNeg
    ? ev.valence * ev.intensity * (0.55 + 0.9 * p.neuroticism - 0.15 * p.conscientiousness) * kindBoost
    : ev.valence * ev.intensity * (0.6 + 0.45 * p.extraversion + 0.25 * p.agreeableness) * kindBoost;

  const daRaw = isNeg
    ? ev.intensity * (0.3 + 0.5 * p.neuroticism + 0.15 * (1 - p.agreeableness)) * kindBoost
    : ev.intensity * (0.25 + 0.55 * p.extraversion + 0.2 * p.openness) * (ev.valence === 0 ? 0.5 : 1.0);

  const agencyBias = ev.agency === 'self' ? 0.25 : (ev.agency === 'other' ? -0.15 : -0.05);
  const ddRaw = (agencyBias + ev.valence * 0.25) * ev.intensity
    + ev.intensity * (0.25 * (p.extraversion - 0.5) - 0.35 * (p.neuroticism - 0.5) + 0.15 * (p.conscientiousness - 0.5));

  const delta = {
    pleasure: round4(clamp(dpRaw, -1, 1)),
    arousal: round4(clamp(daRaw, -1, 1)),
    dominance: round4(clamp(ddRaw, -1, 1)),
  };
  const nextPad = createPad({
    pleasure: curPad.pleasure + delta.pleasure,
    arousal: curPad.arousal + delta.arousal,
    dominance: curPad.dominance + delta.dominance,
  });

  // Subtle deterministic persona drift on intense events (bounded tightly to avoid runaway).
  const driftScale = ev.intensity * 0.03;
  const personaDelta = {
    openness: round4(ev.kind === 'discovery' ? driftScale : 0),
    conscientiousness: round4(ev.kind === 'request' ? driftScale * 0.5 : 0),
    extraversion: round4(ev.valence > 0 ? driftScale * 0.6 : -driftScale * 0.3),
    agreeableness: round4(ev.kind === 'betrayal' ? -driftScale * 1.2 : (ev.kind === 'gift' ? driftScale * 0.8 : 0)),
    neuroticism: round4(isNeg ? driftScale * 0.8 : -driftScale * 0.5),
  };
  const nextPersona = normalizePersona({
    personaId: p.personaId,
    openness: p.openness + personaDelta.openness,
    conscientiousness: p.conscientiousness + personaDelta.conscientiousness,
    extraversion: p.extraversion + personaDelta.extraversion,
    agreeableness: p.agreeableness + personaDelta.agreeableness,
    neuroticism: p.neuroticism + personaDelta.neuroticism,
  }, p.personaId);

  return {
    ok: true,
    event: ev,
    delta,
    padBefore: curPad,
    padAfter: nextPad,
    personaDelta,
    personaAfter: nextPersona,
  };
}

/**
 * Score every action in PERSONA_ACTIONS deterministically from persona dims, PAD, and situation.
 * Returns the highest-scoring action with full explainable breakdown.
 */
export function decide(persona, pad, situation = {}) {
  const p = normalizePersona(persona);
  const m = createPad(pad);
  const sit = isPlain(situation) ? situation : {};
  const threat = clamp(sit.threat ?? sit.pressure ?? 0.3, 0, 1);
  const stake = clamp(sit.stake ?? sit.exposure ?? 0.5, 0, 1);

  const centeredDims = {};
  for (const dim of PERSONA_DIMS) centeredDims[dim] = p[dim] - 0.5;

  const breakdown = [];
  for (const action of PERSONA_ACTIONS) {
    const w = ACTION_WEIGHTS[action];
    const terms = {
      bias: round4(w.bias),
      pleasure: round4(w.pleasure * m.pleasure),
      arousal: round4(w.arousal * m.arousal),
      dominance: round4(w.dominance * m.dominance),
      openness: round4(w.openness * centeredDims.openness),
      conscientiousness: round4(w.conscientiousness * centeredDims.conscientiousness),
      extraversion: round4(w.extraversion * centeredDims.extraversion),
      agreeableness: round4(w.agreeableness * centeredDims.agreeableness),
      neuroticism: round4(w.neuroticism * centeredDims.neuroticism),
      threat: round4(w.threat * threat),
      stake: round4(w.stake * stake),
    };
    const score = round4(Object.values(terms).reduce((acc, v) => acc + v, 0));
    breakdown.push({ action, score, terms });
  }

  breakdown.sort((a, b) => b.score - a.score || a.action.localeCompare(b.action));
  const best = breakdown[0];
  return {
    ok: true,
    action: best.action,
    score: best.score,
    breakdown,
    situation: { threat: round4(threat), stake: round4(stake) },
  };
}

function buildVersionSummary(dims, pad) {
  const parts = PERSONA_DIMS.map((d) => `${d.slice(0, 1).toUpperCase()}:${round4(dims[d])}`);
  return `${parts.join(' ')} | PAD(${round4(pad.pleasure)},${round4(pad.arousal)},${round4(pad.dominance)})`;
}

function normalizeVersionRecord(rec) {
  if (!isPlain(rec)) return null;
  const fallbackId = validId(rec.personaId) ? rec.personaId.trim() : 'default';
  const dims = normalizePersona(rec.dims || rec, fallbackId);
  const padBaseline = createPad(rec.padBaseline || rec.pad || DEFAULT_PAD);
  const tick = Number.isFinite(Number(rec.tick)) ? Math.trunc(Number(rec.tick)) : 0;
  const reason = typeof rec.reason === 'string' ? rec.reason.trim().slice(0, 140) : '';
  const snapshot = {
    personaId: dims.personaId,
    dims: Object.fromEntries(PERSONA_DIMS.map((d) => [d, dims[d]])),
    padBaseline,
    tick,
    reason,
  };
  const versionId = typeof rec.versionId === 'string' && rec.versionId.trim()
    ? rec.versionId.trim()
    : hashId('pv', snapshot, 16);
  return {
    versionId,
    ...snapshot,
    summary: buildVersionSummary(snapshot.dims, padBaseline),
  };
}

function readPersonaBucket(graph) {
  const raw = isPlain(graph?.persona) ? graph.persona : null;
  if (!raw) return { exists: false, data: null };
  return { exists: true, data: raw };
}

function getEffectivePersonaState(graph, actorId = '') {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const target = actorId
    ? nodes.find((n) => n && n.id === actorId)
    : (nodes.find((n) => n && n.kind === 'oc') || nodes[0] || null);
  const nodeDims = target ? extractNodePersona(target) : null;
  const { exists, data } = readPersonaBucket(graph);
  const actorKey = target?.id || (validId(actorId) ? actorId.trim() : 'default');
  const storedActor = (data && isPlain(data.actors) && isPlain(data.actors[actorKey]))
    ? data.actors[actorKey]
    : null;
  const degraded = !exists || (!storedActor && !nodeDims);

  const dimsSource = isPlain(storedActor?.dims)
    ? storedActor.dims
    : (isPlain(data?.current) ? data.current : (nodeDims || DEFAULT_PERSONA));
  const persona = normalizePersona({ ...dimsSource, personaId: actorKey }, actorKey);
  const pad = createPad(storedActor?.pad || data?.pad || DEFAULT_PAD);
  const baseline = createPad(storedActor?.padBaseline || data?.padBaseline || DEFAULT_PAD);
  const versions = Array.isArray(data?.versions)
    ? data.versions.map((v) => normalizeVersionRecord(v)).filter(Boolean)
    : [];
  const receipts = isPlain(data?.receipts) ? cloneJson(data.receipts) : {};

  return {
    target,
    actorId: actorKey,
    persona,
    pad,
    baseline,
    versions,
    receipts,
    degraded,
    hasStoredPersona: exists,
  };
}

/**
 * Resolve read-only persona state from an `oc_mind_graph_state`-shaped graph.
 * Never mutates the input graph. Legacy graphs without `graph.persona` degrade cleanly.
 */
export function resolvePersona(graph, opts = {}) {
  const actorId = typeof opts?.actorId === 'string' ? opts.actorId.trim() : '';
  if (actorId && Array.isArray(graph?.nodes) && !graph.nodes.some((n) => n && n.id === actorId)) {
    return {
      ok: false,
      code: 'PERSONA_INVALID',
      message: `unknown actorId: ${actorId}`,
      degraded: true,
    };
  }
  const st = getEffectivePersonaState(graph, actorId);
  const result = {
    ok: true,
    schema: PERSONA_SCHEMA,
    actorId: st.actorId,
    persona: cloneJson(st.persona),
    pad: cloneJson(st.pad),
    padBaseline: cloneJson(st.baseline),
    versions: listPersonaVersions(graph),
    tick: Number.isFinite(Number(graph?.tick)) ? Number(graph.tick) : 0,
  };
  if (st.degraded) result.degraded = true;
  return result;
}

/**
 * Append a content-hashed persona snapshot version into `nextGraph.persona.versions`.
 * Caps at PERSONA_MAX_VERSIONS (50) by evicting the oldest entries from the front.
 * Pure: returns a new graph object with only `persona` changed; never mutates input.
 */
export function recordPersonaVersion(graph, opts = {}) {
  const base = isPlain(graph) ? graph : { nodes: [], edges: [], tick: 0 };
  const actorId = typeof opts?.actorId === 'string' ? opts.actorId.trim() : '';
  const st = getEffectivePersonaState(base, actorId);
  const overrideDims = isPlain(opts?.dims) || isPlain(opts?.persona)
    ? normalizePersona({ ...(opts.persona || {}), ...(opts.dims || {}), personaId: st.actorId }, st.actorId)
    : st.persona;
  const padBaseline = createPad(opts?.padBaseline || opts?.pad || st.pad);
  const tick = Number.isFinite(Number(opts?.tick))
    ? Math.trunc(Number(opts.tick))
    : (Number.isFinite(Number(base.tick)) ? Math.trunc(Number(base.tick)) : 0);
  const reason = typeof opts?.reason === 'string' ? opts.reason.trim().slice(0, 140) : 'manual_snapshot';

  const snapshotPayload = {
    personaId: overrideDims.personaId,
    dims: Object.fromEntries(PERSONA_DIMS.map((d) => [d, overrideDims[d]])),
    padBaseline,
    tick,
    reason,
  };
  const versionId = hashId('pv', snapshotPayload, 16);
  const entry = {
    versionId,
    ...snapshotPayload,
    summary: buildVersionSummary(snapshotPayload.dims, padBaseline),
  };

  const prevVersions = Array.isArray(base.persona?.versions) ? cloneJson(base.persona.versions) : [];
  const nextVersions = [...prevVersions, entry].slice(-PERSONA_MAX_VERSIONS);
  const prevActors = isPlain(base.persona?.actors) ? cloneJson(base.persona.actors) : {};
  prevActors[st.actorId] = {
    dims: cloneJson(snapshotPayload.dims),
    pad: cloneJson(st.pad),
    padBaseline: cloneJson(padBaseline),
    tick,
  };
  const nextPersona = {
    ...(isPlain(base.persona) ? cloneJson(base.persona) : {}),
    schema: PERSONA_SCHEMA,
    current: cloneJson(snapshotPayload.dims),
    pad: cloneJson(st.pad),
    padBaseline: cloneJson(padBaseline),
    actors: prevActors,
    versions: nextVersions,
    receipts: isPlain(base.persona?.receipts) ? cloneJson(base.persona.receipts) : {},
  };

  const nextGraph = { ...base, persona: nextPersona };
  return { ok: true, versionId, version: cloneJson(entry), graph: nextGraph };
}

/**
 * List persona versions newest-first (read-only).
 */
export function listPersonaVersions(graph) {
  const raw = Array.isArray(graph?.persona?.versions) ? graph.persona.versions : [];
  const out = [];
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const rec = normalizeVersionRecord(raw[i]);
    if (!rec) continue;
    out.push({
      versionId: rec.versionId,
      personaId: rec.personaId,
      tick: rec.tick,
      reason: rec.reason,
      summary: rec.summary,
    });
  }
  return out;
}

/**
 * Fetch a full historical persona version snapshot by versionId (read-only).
 */
export function getPersonaVersion(graph, versionId) {
  const id = typeof versionId === 'string' ? versionId.trim() : '';
  if (!id) return null;
  const raw = Array.isArray(graph?.persona?.versions) ? graph.persona.versions : [];
  for (const item of raw) {
    const rec = normalizeVersionRecord(item);
    if (rec && rec.versionId === id) return cloneJson(rec);
  }
  return null;
}

/**
 * Compute per-dimension and PAD baseline differences between two persona versions (b - a).
 */
export function diffPersonaVersions(graph, versionIdA, versionIdB) {
  const a = getPersonaVersion(graph, versionIdA);
  const b = getPersonaVersion(graph, versionIdB);
  if (!a || !b) {
    return {
      ok: false,
      code: 'PERSONA_INVALID',
      message: `version not found: ${!a ? versionIdA : versionIdB}`,
    };
  }
  const dims = {};
  for (const d of PERSONA_DIMS) {
    dims[d] = round4((b.dims[d] ?? 0) - (a.dims[d] ?? 0));
  }
  const padBaseline = {
    pleasure: round4((b.padBaseline.pleasure ?? 0) - (a.padBaseline.pleasure ?? 0)),
    arousal: round4((b.padBaseline.arousal ?? 0) - (a.padBaseline.arousal ?? 0)),
    dominance: round4((b.padBaseline.dominance ?? 0) - (a.padBaseline.dominance ?? 0)),
  };
  return {
    ok: true,
    from: a.versionId,
    to: b.versionId,
    dims,
    padBaseline,
    tickDelta: b.tick - a.tick,
  };
}

/**
 * Read-only dry-run plan for persona growth (decay -> appraise -> decide).
 * Never mutates input graph. Returns structured error code `PERSONA_INVALID` on bad inputs.
 */
export function planPersonaGrowth(graph, opts = {}) {
  if (!isPlain(graph)) {
    return { ok: false, code: 'PERSONA_INVALID', message: 'graph must be an object' };
  }
  const actorId = typeof opts?.actorId === 'string' ? opts.actorId.trim() : '';
  if (actorId && !validId(actorId)) {
    return { ok: false, code: 'PERSONA_INVALID', message: 'invalid actorId' };
  }
  if (actorId && Array.isArray(graph.nodes) && !graph.nodes.some((n) => n && n.id === actorId)) {
    return { ok: false, code: 'PERSONA_INVALID', message: `unknown actorId: ${actorId}` };
  }
  if (!isPlain(opts?.event)) {
    return { ok: false, code: 'PERSONA_INVALID', message: 'event is required' };
  }
  const dtTicks = opts?.dtTicks === undefined ? 0 : Number(opts.dtTicks);
  if (!Number.isFinite(dtTicks) || dtTicks < 0) {
    return { ok: false, code: 'PERSONA_INVALID', message: 'dtTicks must be a non-negative finite number' };
  }

  const st = getEffectivePersonaState(graph, actorId);
  const padBefore = cloneJson(st.pad);
  const padDecayed = padDecay(padBefore, dtTicks, { baseline: st.baseline });
  const appraisal = appraiseEvent(st.persona, padDecayed, opts.event);
  if (!appraisal.ok) return appraisal;

  const situation = isPlain(opts?.situation)
    ? opts.situation
    : { threat: appraisal.event.valence < 0 ? appraisal.event.intensity : 0.1, stake: appraisal.event.intensity };
  const decision = decide(appraisal.personaAfter, appraisal.padAfter, situation);
  const nextTick = (Number.isFinite(Number(graph.tick)) ? Math.trunc(Number(graph.tick)) : 0) + Math.trunc(dtTicks);
  const reason = typeof opts?.reason === 'string' && opts.reason.trim()
    ? opts.reason.trim().slice(0, 140)
    : `event:${appraisal.event.kind}`;

  const versionPayload = {
    personaId: appraisal.personaAfter.personaId,
    dims: Object.fromEntries(PERSONA_DIMS.map((d) => [d, appraisal.personaAfter[d]])),
    padBaseline: appraisal.padAfter,
    tick: nextTick,
    reason,
  };
  const versionId = hashId('pv', versionPayload, 16);
  const planBody = {
    actorId: st.actorId,
    dtTicks,
    event: appraisal.event,
    reason,
    padBefore,
    padDecayed,
    padAfter: appraisal.padAfter,
    delta: appraisal.delta,
    personaBefore: st.persona,
    personaAfter: appraisal.personaAfter,
    personaDelta: appraisal.personaDelta,
    tick: nextTick,
    versionId,
    decision,
  };
  const planId = hashId('pp', planBody, 16);

  return {
    ok: true,
    planId,
    writeOccurred: false,
    plan: planBody,
  };
}

/**
 * Apply a persona growth plan onto `graph.persona` (idempotent per commandId).
 * Strictly preserves every field of `graph` outside `graph.persona`.
 * Supports both:
 *   applyPersonaGrowth(graph, planResult, { commandId })
 *   applyPersonaGrowth(graph, { actorId, event, dtTicks }, { commandId })
 */
export function applyPersonaGrowth(graph, planOrOpts, payload = {}) {
  if (!isPlain(graph)) {
    return { ok: false, code: 'PERSONA_INVALID', message: 'graph must be an object' };
  }
  const commandId = validId(payload?.commandId)
    ? payload.commandId.trim()
    : (validId(planOrOpts?.commandId) ? planOrOpts.commandId.trim() : '');

  const resolvedPlan = (isPlain(planOrOpts) && typeof planOrOpts.planId === 'string' && isPlain(planOrOpts.plan))
    ? planOrOpts
    : planPersonaGrowth(graph, planOrOpts);
  if (!resolvedPlan?.ok) return resolvedPlan;

  const planId = resolvedPlan.planId;
  const effectiveCmdId = commandId || `cmd_${planId}`;
  const prevReceipts = isPlain(graph.persona?.receipts) ? cloneJson(graph.persona.receipts) : {};

  if (Object.hasOwn(prevReceipts, effectiveCmdId)) {
    const prior = prevReceipts[effectiveCmdId];
    return {
      ok: true,
      replayed: true,
      graph,
      receipt: cloneJson(prior),
    };
  }

  const p = resolvedPlan.plan;
  const snapshotPayload = {
    personaId: p.personaAfter.personaId,
    dims: Object.fromEntries(PERSONA_DIMS.map((d) => [d, p.personaAfter[d]])),
    padBaseline: cloneJson(p.padAfter),
    tick: p.tick,
    reason: p.reason,
  };
  const versionId = p.versionId || hashId('pv', snapshotPayload, 16);
  const versionEntry = {
    versionId,
    ...snapshotPayload,
    summary: buildVersionSummary(snapshotPayload.dims, p.padAfter),
  };

  const prevVersions = Array.isArray(graph.persona?.versions) ? cloneJson(graph.persona.versions) : [];
  const nextVersions = [...prevVersions, versionEntry].slice(-PERSONA_MAX_VERSIONS);
  const prevActors = isPlain(graph.persona?.actors) ? cloneJson(graph.persona.actors) : {};
  prevActors[p.actorId] = {
    dims: cloneJson(snapshotPayload.dims),
    pad: cloneJson(p.padAfter),
    padBaseline: cloneJson(p.padAfter),
    tick: p.tick,
  };

  const receipt = Object.freeze({
    schema: PERSONA_RECEIPT_SCHEMA,
    action: 'persona_growth',
    commandId: effectiveCmdId,
    planId,
    versionId,
    actorId: p.actorId,
    decision: p.decision.action,
    committed: true,
  });
  prevReceipts[effectiveCmdId] = cloneJson(receipt);

  const nextPersona = {
    ...(isPlain(graph.persona) ? cloneJson(graph.persona) : {}),
    schema: PERSONA_SCHEMA,
    current: cloneJson(snapshotPayload.dims),
    pad: cloneJson(p.padAfter),
    padBaseline: cloneJson(p.padAfter),
    actors: prevActors,
    versions: nextVersions,
    receipts: prevReceipts,
  };

  // Shallow spread preserves every top-level field outside `persona` verbatim.
  const nextGraph = { ...graph, persona: nextPersona };
  return {
    ok: true,
    replayed: false,
    graph: nextGraph,
    receipt: cloneJson(receipt),
  };
}
