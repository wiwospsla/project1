// src/core/entity_cards.mjs - Parity-depth ActorCard (OC sheet + solo spotlight) & SceneCard (multi-decay site).
// Built directly on src/core/timescale_engine.mjs (L0-L3 Stocks/Flows/Gates) — ZERO binary win/lose, ZERO filler fields.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Supports:
//   1. Blank-project ActorCard creation with full L0-L3 stocks, skills, flaws, memories (keyword-triggered), secrets.
//   2. Blank-project SceneCard creation with parity multi-decay variable groups (physical/social/traces/resource),
//      site history traces with discovery threshold & blur decay, local selfSwitches A/B/C/D, background slow clock.
//   3. Solo Spotlight interactions (zero story required!): multi-dimensional vector deltas (never single affection+/-).
//   4. Strict POV filter (strips god-view & other actors' private secrets/memories).
//   5. Cross-AU Core Capsule export/import (separates soul from world binding).

import {
  createTimescaleState,
  injectPulse,
  stepTimescale,
} from './timescale_engine.mjs';
import { GEAR_CONSTANTS } from './gear_constants.mjs';

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));
const finiteNum = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// Normalize a memory entry to canonical ActorCard shape while preserving optional metadata (visibility, tags, etc.).
export function normalizeActorMemory(m = {}, idx = 0) {
  const extra = m && typeof m === 'object' ? { ...m } : {};
  const keywords = Array.isArray(extra.keywords)
    ? extra.keywords.filter((k) => typeof k === 'string' && k)
    : [];
  const tags = Array.isArray(extra.tags)
    ? extra.tags.filter((t) => typeof t === 'string' && t)
    : undefined;
  return {
    ...extra,
    id: String(extra.id || `mem_${idx + 1}`),
    tick: finiteNum(extra.tick, 0),
    keywords,
    event: String(extra.event || ''),
    scar: String(extra.scar || ''),
    intensity: clamp(finiteNum(extra.intensity, 60)),
    halfLife: Math.max(4, finiteNum(extra.halfLife, 30)),
    arousalShift: finiteNum(extra.arousalShift, 14),
    linkedSceneId: extra.linkedSceneId || null,
    linkedActorId: extra.linkedActorId || null,
    ...(tags ? { tags } : {}),
  };
}

// Normalize a scene trace entry to canonical SceneCard shape while preserving optional metadata (visibility, tick, etc.).
export function normalizeSceneTrace(t = {}, idx = 0) {
  const extra = t && typeof t === 'object' ? { ...t } : {};
  const keywords = Array.isArray(extra.keywords)
    ? extra.keywords.filter((k) => typeof k === 'string' && k)
    : [];
  const visibility = extra.visibility === undefined ? 'public' : String(extra.visibility);
  const createdAtTick = finiteNum(extra.createdAtTick ?? extra.tick, 0);
  return {
    ...extra,
    id: String(extra.id || `tr_${idx + 1}`),
    kind: String(extra.kind || 'residue'),
    text: String(extra.text || ''),
    keywords,
    freshness: clamp(finiteNum(extra.freshness, 100)),
    decayPerTick: Math.max(0.5, finiteNum(extra.decayPerTick, 4)),
    discoverThreshold: clamp(finiteNum(extra.discoverThreshold, 30)),
    createdAtTick,
    linkedActorId: extra.linkedActorId || null,
    visibility,
  };
}

// Check whether an actor can perceive a scene trace.
// Legacy traces without `visibility` default to 'public'.
// Non-public traces ('actor-private', 'witness-only', etc.) are NEVER inferred from scene occupants.
export function canActorSeeTrace(trace, actorId, { observer = 'actor' } = {}) {
  if (!trace || typeof trace !== 'object') return false;
  if (observer === 'author') return true;
  const vis = trace.visibility === undefined || trace.visibility === null || trace.visibility === ''
    ? 'public'
    : String(trace.visibility);
  if (vis === 'public') return true;
  if (!actorId) return false;
  if (trace.linkedActorId === actorId) return true;
  if (vis === 'witness-only' && Array.isArray(trace.witnessIds) && trace.witnessIds.includes(actorId)) {
    return true;
  }
  return false;
}

const DEFAULT_ACTOR_STOCKS = (id) => [
  // L0 fast
  { id: `${id}.arousal`, label: '当场张力', layer: 'L0', owner: id, baseline: 20, value: 20, tau: 2 },
  { id: `${id}.alertness`, label: '戒备', layer: 'L0', owner: id, baseline: 30, value: 30, tau: 3 },
  { id: `${id}.exposure`, label: '暴露', layer: 'L0', owner: id, baseline: 20, value: 20, tau: 4 },
  // L1 mid
  { id: `${id}.fatigue`, label: '疲惫', layer: 'L1', owner: id, baseline: 10, value: 10, tau: 10 },
  { id: `${id}.safety`, label: '安全感', layer: 'L1', owner: id, baseline: 60, value: 60, tau: 14 },
  { id: `${id}.dignity`, label: '尊严', layer: 'L1', owner: id, baseline: 70, value: 70, tau: 18 },
  { id: `${id}.control`, label: '掌控感', layer: 'L1', owner: id, baseline: 55, value: 55, tau: 15 },
  { id: `${id}.belonging`, label: '归属感', layer: 'L1', owner: id, baseline: 50, value: 50, tau: 20 },
  // L2 slow
  { id: `${id}.autonomy`, label: '自治', layer: 'L2', owner: id, baseline: 60, value: 60, tau: 80 },
  { id: `${id}.pact`, label: '契约', layer: 'L2', owner: id, baseline: 60, value: 60, tau: 80 },
  { id: `${id}.order`, label: '秩序', layer: 'L2', owner: id, baseline: 50, value: 50, tau: 80 },
  { id: `${id}.loyalty`, label: '情义', layer: 'L2', owner: id, baseline: 60, value: 60, tau: 80 },
  { id: `${id}.selfProtect`, label: '自保', layer: 'L2', owner: id, baseline: 55, value: 55, tau: 80 },
  { id: `${id}.resolve`, label: '定力', layer: 'L2', owner: id, baseline: 65, value: 65, tau: 60 },
];

const DEFAULT_SCENE_STOCKS = (id) => [
  // L0 fast physical/ambient
  { id: `${id}.light`, label: '光照', layer: 'L0', owner: id, baseline: 60, value: 60, tau: 4 },
  { id: `${id}.noise`, label: '噪度', layer: 'L0', owner: id, baseline: 25, value: 25, tau: 2 },
  { id: `${id}.heat`, label: '张力余温', layer: 'L0', owner: id, baseline: 10, value: 10, tau: 3 },
  // L1 mid social/info
  { id: `${id}.rumor`, label: '谣言浓度', layer: 'L1', owner: id, baseline: 15, value: 15, tau: 12 },
  { id: `${id}.surveillance`, label: '耳目覆盖', layer: 'L1', owner: id, baseline: 25, value: 25, tau: 15 },
  { id: `${id}.alertLevel`, label: '警戒等级', layer: 'L1', owner: id, baseline: 20, value: 20, tau: 10 },
  // L3 slow structural/resource
  { id: `${id}.supplies`, label: '物资存量', layer: 'L3', owner: id, baseline: 60, value: 60, tau: 90, decayMode: 'step', stepDecay: 1 },
  { id: `${id}.integrity`, label: '完好度', layer: 'L3', owner: id, baseline: 80, value: 80, tau: 120 },
  { id: `${id}.reputation`, label: '场所声誉', layer: 'L3', owner: id, baseline: 50, value: 50, tau: 100 },
];

export const SOLO_INTERACTION_CATALOG = Object.freeze({
  tend_quiet: {
    id: 'tend_quiet', label: '安静陪坐',
    deltas: { arousal: -10, alertness: -8, fatigue: -12, safety: 8, belonging: 6 },
    traceKind: 'calm_presence',
  },
  spar_test: {
    id: 'spar_test', label: '切磋试探',
    deltas: { arousal: 16, alertness: 10, fatigue: 14, control: 6, dignity: 4, exposure: 8 },
    traceKind: 'scuff_mark',
  },
  probe_boundary: {
    id: 'probe_boundary', label: '追问敏感旧事',
    deltas: { arousal: 22, alertness: 18, exposure: 14, safety: -10, dignity: -6 },
    traceKind: 'tense_exchange',
  },
  share_gift: {
    id: 'share_gift', label: '赠送带意义物件',
    deltas: { safety: 10, belonging: 12, alertness: -4, exposure: 4 },
    traceKind: 'kept_token',
  },
  train_skill: {
    id: 'train_skill', label: '专项培养训练',
    deltas: { fatigue: 16, resolve: 4, control: 8, dignity: 6 },
    traceKind: 'training_wear',
  },
  confront_scar: {
    id: 'confront_scar', label: '直面旧印记',
    deltas: { arousal: 28, fatigue: 18, exposure: 18, safety: -6, resolve: 8, dignity: 4 },
    traceKind: 'emotional_echo',
  },
});

export function createActorCard({
  id,
  name,
  aliases = [],
  archetype = '',
  defense = '沉默核对事实后再表态',
  weakness = '',
  moralNeed = '',
  voice = { tone: '', tabooLine: '' },
  skills = [],
  flaws = [],
  memories = [],
  secrets = [],
  beliefs = { knows: [], suspects: [], misreads: [], blindSpot: '' },
  relations = {},
  customStocks = [],
  overrides = {},
} = {}) {
  const aid = String(id || '').trim();
  if (!aid) throw new Error('EMPTY_ACTOR_ID');
  const stockDefs = DEFAULT_ACTOR_STOCKS(aid).map((s) => {
    const key = s.id.split('.')[1];
    return key in overrides ? { ...s, baseline: overrides[key], value: overrides[key] } : s;
  });
  for (const cs of customStocks) {
    if (cs?.id) stockDefs.push({ ...cs, id: `${aid}.${cs.id}`, owner: aid });
  }
  const dyn = createTimescaleState({
    stocks: stockDefs,
    gates: [
      {
        id: `${aid}.defense_gate`, stockId: `${aid}.arousal`, enterAt: 65, exitAt: 48,
        mode: 'switch', switchKey: `${aid}_defending`, label: `${name || aid} 激活防御机制`,
      },
      {
        id: `${aid}.revolt_scar`, stockId: `${aid}.arousal`, enterAt: 85, exitAt: 60,
        mode: 'revolt', once: true, switchKey: `${aid}_scar_shifted`, label: `${name || aid} 高压固化自保倾向`,
        effects: [{ stockId: `${aid}.selfProtect`, delta: 12, shiftBaseline: 10 }],
      },
    ],
  });
  return {
    id: aid,
    kind: 'actor',
    name: String(name || aid),
    aliases: [...aliases],
    archetype: String(archetype),
    defense: String(defense),
    weakness: String(weakness),
    moralNeed: String(moralNeed),
    voice: { tone: String(voice.tone || ''), tabooLine: String(voice.tabooLine || '') },
    skills: skills.map((s) => ({ ...s })),
    flaws: [...flaws],
    memories: memories.map((m, idx) => normalizeActorMemory(m, idx)),
    secrets: [...secrets],
    beliefs: {
      knows: [...(beliefs.knows || [])],
      suspects: [...(beliefs.suspects || [])],
      misreads: [...(beliefs.misreads || [])],
      ...(beliefs.disclosure ? {disclosure:beliefs.disclosure.map(r=>({...r}))} : {}),
      ...(beliefs.topicTitles ? {topicTitles:beliefs.topicTitles.map(r=>({...r}))} : {}),
      blindSpot: String(beliefs.blindSpot || ''),
    },
    relations: { ...relations },
    dynamics: dyn,
  };
}

export function createSceneCard({
  id,
  name,
  visibility = 'semi_private',
  exits = [],
  traces = [],
  occupants = [],
  selfSwitches = { A: false, B: false, C: false, D: false },
  customStocks = [],
  overrides = {},
} = {}) {
  const sid = String(id || '').trim();
  if (!sid) throw new Error('EMPTY_SCENE_ID');
  const stockDefs = DEFAULT_SCENE_STOCKS(sid).map((s) => {
    const key = s.id.split('.')[1];
    return key in overrides ? { ...s, baseline: overrides[key], value: overrides[key] } : s;
  });
  for (const cs of customStocks) {
    if (cs?.id) stockDefs.push({ ...cs, id: `${sid}.${cs.id}`, owner: sid });
  }
  const dyn = createTimescaleState({
    stocks: stockDefs,
    flows: [
      // Social coupling: rising rumor amplifies surveillance alertness after delay=1.
      {
        id: `${sid}.rumor_to_alert`, from: `${sid}.rumor`, to: `${sid}.alertLevel`,
        channel: 'rumor', weight: 0.45, delay: 1, fidelity: 0.85,
      },
      // Ambient heat raises rumor slightly when surveillance is high (Remember modulation).
      {
        id: `${sid}.heat_to_rumor`, from: `${sid}.heat`, to: `${sid}.rumor`,
        channel: 'witness', weight: 0.35, delay: 1, fidelity: 0.75,
        modifierStock: `${sid}.surveillance`, modifierGain: 0.7,
      },
    ],
    gates: [
      {
        id: `${sid}.lockdown_gate`, stockId: `${sid}.alertLevel`, enterAt: 65, exitAt: 45,
        mode: 'switch', switchKey: `${sid}_high_alert`, label: `${name || sid} 进入高戒备`,
      },
    ],
  });
  return {
    id: sid,
    kind: 'scene',
    name: String(name || sid),
    visibility: String(visibility),
    exits: exits.map((e) => ({ ...e })),
    traces: traces.map((t, idx) => normalizeSceneTrace(t, idx)),
    occupants: [...occupants],
    selfSwitches: { A: false, B: false, C: false, D: false, ...selfSwitches },
    dynamics: dyn,
  };
}

// Advance background slow clock of a scene (even when player is absent): decays stocks AND trace freshness.
export function tickSceneBackground(scene, ticks = 1) {
  const n = Math.max(1, Math.min(100, Math.trunc(Number(ticks) || 1)));
  const stepped = stepTimescale(scene.dynamics, n);
  const traces = (Array.isArray(scene.traces) ? scene.traces : []).map((raw, idx) => {
    const t = normalizeSceneTrace(raw, idx);
    return {
      ...t,
      freshness: clamp(t.freshness - t.decayPerTick * n),
    };
  });
  return {
    ...scene,
    traces,
    dynamics: stepped.state,
  };
}

// Check which actor memories & scene traces resonate on an action/text/arrival (non-binary vector wake).
export function triggerActorMemories(actor, text = '', scene = null, { observer = 'actor' } = {}) {
  const hay = String(text || '');
  const hits = [];
  let dyn = actor.dynamics;
  const memories = Array.isArray(actor.memories) ? actor.memories : [];
  for (let i = 0; i < memories.length; i += 1) {
    const m = normalizeActorMemory(memories[i], i);
    const kwHit = m.keywords.some((k) => k && hay.includes(k));
    const sceneHit = Boolean(scene && m.linkedSceneId === scene.id);
    if (!kwHit && !sceneHit) continue;
    const scale = Math.max(GEAR_CONSTANTS.memory.minIntensityScale, m.intensity / 100);
    const delta = Math.round(m.arousalShift * scale);
    const alertDelta = Math.round(delta * GEAR_CONSTANTS.memory.alertnessRatioFromArousal);
    dyn = injectPulse(dyn, { stockId: `${actor.id}.arousal`, delta, reason: `memory:${m.id}` }).state;
    dyn = injectPulse(dyn, { stockId: `${actor.id}.alertness`, delta: alertDelta, reason: `memory:${m.id}` }).state;
    hits.push({ memoryId: m.id, event: m.event, scar: m.scar, arousalDelta: delta, via: kwHit ? 'keyword' : 'scene' });
  }
  if (scene) {
    const traces = Array.isArray(scene.traces) ? scene.traces : [];
    for (let i = 0; i < traces.length; i += 1) {
      const tr = normalizeSceneTrace(traces[i], i);
      if (!canActorSeeTrace(tr, actor.id, { observer })) continue;
      if (tr.freshness < tr.discoverThreshold) continue;
      if (tr.linkedActorId === actor.id || tr.keywords.some((k) => k && hay.includes(k))) {
        const trAlert = Math.round(GEAR_CONSTANTS.memory.traceAlertBase * Math.max(0.4, tr.freshness / 100));
        dyn = injectPulse(dyn, { stockId: `${actor.id}.alertness`, delta: trAlert, reason: `trace:${tr.id}` }).state;
        hits.push({ traceId: tr.id, text: tr.text, freshness: tr.freshness, via: 'scene_trace' });
      }
    }
  }
  return { actor: { ...actor, dynamics: dyn }, hits };
}

// Solo Spotlight interaction (works with ZERO story!): applies multi-dimensional deltas & optional memory/trace.
export function interactWithActor(actor, interactionId, {
  scene = null,
  note = '',
  partnerId = 'player',
  addMemory = null,
} = {}) {
  const spec = SOLO_INTERACTION_CATALOG[interactionId];
  if (!spec) return { ok: false, code: 'UNKNOWN_INTERACTION', actor, scene };
  let dyn = actor.dynamics;
  const appliedVector = {};
  for (const [k, d] of Object.entries(spec.deltas)) {
    const sid = `${actor.id}.${k}`;
    if (!dyn.stocks[sid]) continue;
    const res = injectPulse(dyn, { stockId: sid, delta: d, reason: `solo:${interactionId}` });
    dyn = res.state;
    appliedVector[k] = res.applied;
  }
  dyn = stepTimescale(dyn, 1).state;

  // Dual orthogonal relationship ledger: trust & resentment NEVER cancel into one number.
  const RC = GEAR_CONSTANTS.relation;
  const prevRel = actor.relations[partnerId] || { trust: 50, resentment: 0, debt: 0, familiarity: 10 };
  const trustDelta = Math.round(((appliedVector.safety || 0) + (appliedVector.belonging || 0)) * RC.trustGainPerSafetyBelonging);
  const resentDelta = (appliedVector.safety || 0) < 0 ? Math.abs(appliedVector.safety) * RC.resentmentPerSafetyLoss : 0;
  const nextRel = {
    trust: clamp(prevRel.trust + trustDelta),
    resentment: clamp(prevRel.resentment + resentDelta),
    debt: prevRel.debt + (interactionId === 'share_gift' ? RC.giftDebtIncrement : 0),
    familiarity: clamp(prevRel.familiarity + RC.familiarityPerInteraction),
  };

  const memories = [...actor.memories];
  if (addMemory?.event) {
    memories.push({
      id: `mem_${memories.length + 1}`,
      tick: dyn.tick,
      keywords: Array.isArray(addMemory.keywords) ? addMemory.keywords : [],
      event: String(addMemory.event),
      scar: String(addMemory.scar || ''),
      intensity: clamp(addMemory.intensity ?? 55),
      halfLife: 30,
      arousalShift: Number(addMemory.arousalShift) || 10,
      linkedSceneId: scene?.id || null,
      linkedActorId: partnerId,
    });
  }

  const nextActor = {
    ...actor,
    dynamics: dyn,
    relations: { ...actor.relations, [partnerId]: nextRel },
    memories,
  };

  let nextScene = scene;
  if (scene) {
    let sDyn = scene.dynamics;
    if ((appliedVector.arousal || 0) > 0) {
      const hDelta = Math.round(appliedVector.arousal * 0.5);
      sDyn = injectPulse(sDyn, { stockId: `${scene.id}.heat`, delta: hDelta, reason: interactionId }).state;
    }
    const nextTraces = [...scene.traces, {
      id: `tr_${scene.traces.length + 1}`,
      kind: spec.traceKind,
      text: note || `${actor.name} · ${spec.label}`,
      keywords: [spec.label],
      freshness: 100,
      decayPerTick: 5,
      discoverThreshold: 25,
      createdAtTick: sDyn.tick,
      linkedActorId: actor.id,
    }].slice(-24);
    nextScene = { ...scene, dynamics: sDyn, traces: nextTraces };
  }

  const trig = note ? triggerActorMemories(nextActor, note, nextScene) : { actor: nextActor, hits: [] };
  return {
    ok: true,
    interaction: spec.id,
    appliedVector,
    relationAfter: nextRel,
    triggeredMemories: trig.hits,
    actor: trig.actor,
    scene: nextScene,
  };
}

// Strict actor POV projection: hides god-view, other actors' secrets, private traces, and undiscovered faint traces.
export function projectActorPov(actor, scene = null, { observer = 'actor' } = {}) {
  const visibleTraces = scene
    ? (Array.isArray(scene.traces) ? scene.traces : [])
      .map((raw, idx) => normalizeSceneTrace(raw, idx))
      .filter((t) => canActorSeeTrace(t, actor.id, { observer })
        && (t.freshness >= t.discoverThreshold || t.linkedActorId === actor.id))
    : [];
  const stockSummary = {};
  for (const [k, s] of Object.entries(actor.dynamics.stocks)) {
    stockSummary[k.split('.')[1] || k] = { value: s.value, layer: s.layer };
  }
  return {
    actorId: actor.id,
    name: actor.name,
    archetype: actor.archetype,
    defenseActive: Boolean(actor.dynamics.switches[`${actor.id}_defending`]),
    knows: [...actor.beliefs.knows],
    suspects: [...actor.beliefs.suspects],
    misreads: [...actor.beliefs.misreads],
    // Note: blindSpot & external secrets are deliberately NOT exposed as actor knowledge.
    stocks: stockSummary,
    visibleSceneTraces: visibleTraces.map((t) => ({ id: t.id, kind: t.kind, text: t.text, freshness: t.freshness })),
  };
}

// Cross-AU Core Capsule: exports ONLY the soul (values, traits, defense, voice, core memories) — zero world bindings.
export function exportCoreCapsule(actor) {
  const coreStocks = {};
  for (const [k, s] of Object.entries(actor.dynamics.stocks)) {
    if (s.layer === 'L2' || s.custom) coreStocks[k.split('.')[1] || k] = { baseline: s.baseline, tau: s.tau, layer: s.layer };
  }
  return {
    schema: 'p1.oc_core_capsule.v1',
    id: actor.id,
    name: actor.name,
    archetype: actor.archetype,
    defense: actor.defense,
    weakness: actor.weakness,
    moralNeed: actor.moralNeed,
    voice: { ...actor.voice },
    skills: actor.skills.map((s) => ({ ...s })),
    flaws: [...actor.flaws],
    coreMemories: actor.memories.map((m) => ({ ...m, linkedSceneId: null, linkedActorId: null })),
    coreStocks,
  };
}

export function importCoreCapsuleToAu(capsule, { newId = '', newBeliefs = null } = {}) {
  const overrides = {};
  for (const [k, meta] of Object.entries(capsule.coreStocks || {})) overrides[k] = meta.baseline;
  return createActorCard({
    id: newId || capsule.id,
    name: capsule.name,
    archetype: capsule.archetype,
    defense: capsule.defense,
    weakness: capsule.weakness,
    moralNeed: capsule.moralNeed,
    voice: capsule.voice,
    skills: capsule.skills,
    flaws: capsule.flaws,
    memories: capsule.coreMemories,
    beliefs: newBeliefs || { knows: [], suspects: [], misreads: [], blindSpot: '' },
    overrides,
  });
}
