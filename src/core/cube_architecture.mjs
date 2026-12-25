// src/core/cube_architecture.mjs - V4 orthogonal core keeping Iceberg, FacetBundle & Timeline strictly separate.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Architectural invariants (proven by unit tests):
//   1. icebergNodes   : background world-state running low-compute common factors (4 water levels:
//                       submerged -> surfacing -> emerged -> aftermath). Zero animation, zero layout.
//   2. facetBundles   : one "thing/event" composed of 5 swappable facets bound by ID (trigger, art,
//                       effects, icebergRef, form) + left/right magnet ports. Swapping one facet
//                       NEVER mutates any other facet.
//   3. timelineTracks : PURE placement records ({ id, refKind, refId, trackId, startTick, duration,
//                       lane }). Zero conditions, zero effects, zero ownership. Removing or sliding
//                       a placement NEVER alters icebergNodes or facetBundles.
//   4. composites     : nested reusable groups/prefabs with casting slots (role placeholders) & morph form.

const WATER_LEVELS = Object.freeze(['submerged', 'surfacing', 'emerged', 'aftermath']);
const MORPH_FORMS = Object.freeze([
  'dialogue', 'cutscene', 'explore', 'progress_clocks', 'wits_duel', 'beat_tension', 'tactical_duel', 'montage', 'summary',
]);
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));

export const CUBE_WATER_ZH = Object.freeze({
  submerged: '深水潜伏',
  surfacing: '冒尖征兆',
  emerged: '出水显现',
  aftermath: '余波沉淀',
});

export const CUBE_FORM_ZH = Object.freeze({
  dialogue: '纯对话',
  cutscene: '过场图',
  explore: '自由探索',
  progress_clocks: '多钟竞速',
  wits_duel: '心理暗出',
  beat_tension: '分寸拉扯',
  tactical_duel: '战术对峙',
  montage: '快切蒙太奇',
  summary: '后台摘要',
});

export function createEmptyCube() {
  return {
    schema: 'p1.story_cube.v1',
    tick: 0,
    nextSeq: 1,
    icebergNodes: {},
    facetBundles: {},
    timelineTracks: [
      { id: 'trk_visual', label: '画面与过场', order: 0 },
      { id: 'trk_event', label: '事件与段落', order: 1 },
      { id: 'trk_cast', label: '人物与物件', order: 2 },
    ],
    timelinePlacements: [],
    composites: {},
  };
}

// Monotonic collision-free ID allocator (never reuses IDs after deletion!).
function allocId(cube, prefix, existingDict = null, existingList = null) {
  let seq = Math.max(1, Math.trunc(Number(cube.nextSeq) || 1));
  let candidate = `${prefix}_${seq}`;
  while (
    (existingDict && Object.prototype.hasOwnProperty.call(existingDict, candidate))
    || (existingList && existingList.some((x) => x.id === candidate))
  ) {
    seq += 1;
    candidate = `${prefix}_${seq}`;
  }
  return { id: candidate, nextSeq: seq + 1 };
}

function waterLevelFor(emergence, surfaceAt, emergeAt, prevLevel) {
  if (prevLevel === 'aftermath') return 'aftermath';
  if (emergence >= emergeAt) return 'emerged';
  if (emergence >= surfaceAt) return 'surfacing';
  // Hysteresis prevents flicker around surface threshold.
  if (prevLevel === 'surfacing' && emergence >= surfaceAt - 8) return 'surfacing';
  return 'submerged';
}

// 1. Iceberg node (background common factor only — zero animation or timeline fields).
export function upsertIcebergNode(cube, raw = {}) {
  const allocated = raw.id ? { id: String(raw.id).replace(/[^a-z0-9_]/gi, '_'), nextSeq: cube.nextSeq || 1 }
    : allocId(cube, 'ice', cube.icebergNodes);
  const id = allocated.id;
  const prev = cube.icebergNodes?.[id];
  const surfaceAt = clamp(raw.surfaceAt ?? prev?.surfaceAt ?? 40, 10, 95);
  const emergeAt = clamp(raw.emergeAt ?? prev?.emergeAt ?? 75, surfaceAt + 5, 100);
  const emergence = clamp(raw.emergence ?? prev?.emergence ?? 10);
  const waterLevel = WATER_LEVELS.includes(raw.waterLevel)
    ? raw.waterLevel
    : waterLevelFor(emergence, surfaceAt, emergeAt, prev?.waterLevel || 'submerged');
  const node = {
    id,
    label: String(raw.label || prev?.label || id).slice(0, 48),
    domain: String(raw.domain || prev?.domain || '暗线').slice(0, 24),
    emergence,
    ratePerTick: Number.isFinite(Number(raw.ratePerTick)) ? Number(raw.ratePerTick) : (prev?.ratePerTick ?? 0),
    surfaceAt,
    emergeAt,
    waterLevel,
    // Low-compute common factors applied silently while submerged (e.g. door locked, sound dampened).
    passiveFactors: Array.isArray(raw.passiveFactors)
      ? raw.passiveFactors.map((f) => ({ ...f }))
      : (prev?.passiveFactors || []),
    aftermathNote: String(raw.aftermathNote ?? prev?.aftermathNote ?? '').slice(0, 120),
  };
  return {
    ok: true,
    id,
    cube: { ...cube, nextSeq: allocated.nextSeq, icebergNodes: { ...cube.icebergNodes, [id]: node } },
  };
}

export function stepIcebergNodes(cube, ticks = 1) {
  const n = Math.max(1, Math.min(100, Math.trunc(Number(ticks) || 1)));
  const nextNodes = {};
  const transitions = [];
  const passiveApplied = [];
  for (const [id, node] of Object.entries(cube.icebergNodes || {})) {
    const nextVal = clamp(node.emergence + node.ratePerTick * n);
    const nextLevel = waterLevelFor(nextVal, node.surfaceAt, node.emergeAt, node.waterLevel);
    if (nextLevel !== node.waterLevel) {
      transitions.push({ id, label: node.label, from: node.waterLevel, to: nextLevel, emergence: nextVal });
    }
    if (node.waterLevel === 'submerged' || node.waterLevel === 'surfacing') {
      for (const f of node.passiveFactors || []) {
        passiveApplied.push({ icebergId: id, ...f, scaledDelta: (Number(f.delta) || 0) * n });
      }
    }
    nextNodes[id] = { ...node, emergence: nextVal, waterLevel: nextLevel };
  }
  return {
    ok: true,
    transitions,
    passiveApplied,
    cube: { ...cube, tick: (cube.tick || 0) + n, icebergNodes: nextNodes },
  };
}

export function sinkIcebergToAftermath(cube, icebergId, aftermathNote = '') {
  const node = cube.icebergNodes?.[icebergId];
  if (!node) return { ok: false, code: 'UNKNOWN_ICEBERG' };
  const updated = {
    ...node,
    waterLevel: 'aftermath',
    emergence: Math.min(node.emergence, Math.max(10, node.surfaceAt - 10)),
    ratePerTick: 0,
    aftermathNote: String(aftermathNote || node.aftermathNote || '已演完沉为余波').slice(0, 120),
  };
  return { ok: true, cube: { ...cube, icebergNodes: { ...cube.icebergNodes, [icebergId]: updated } } };
}

// 2. FacetBundle (one "thing/event" = 5 independently swappable facets + left/right magnet ports).
export function upsertFacetBundle(cube, raw = {}) {
  const allocated = raw.id
    ? { id: String(raw.id).replace(/[^a-z0-9_]/gi, '_'), nextSeq: cube.nextSeq || 1 }
    : allocId(cube, 'bnd', cube.facetBundles);
  const id = allocated.id;
  const prev = cube.facetBundles?.[id];
  const form = MORPH_FORMS.includes(raw.form) ? raw.form : (prev?.form || 'dialogue');
  const bundle = {
    id,
    label: String(raw.label || prev?.label || id).slice(0, 48),
    category: String(raw.category || prev?.category || '事件').slice(0, 20),
    // Facet 1: Trigger (when allowed to happen)
    triggerFacet: raw.triggerFacet ? { ...raw.triggerFacet } : (prev?.triggerFacet || { mode: 'action', summary: '待设定触发' }),
    // Facet 2: Art & Mask (images, keyframes, intro/outro, filter)
    artFacet: raw.artFacet
      ? {
        ...raw.artFacet,
        frames: Array.isArray(raw.artFacet.frames) ? raw.artFacet.frames.map((fr) => ({ ...fr })) : [],
      }
      : (prev?.artFacet || { label: '默认画面', intro: '淡入', outro: '留痕定格', frames: [], maskFilter: '' }),
    // Facet 3: Scene & Actor Effects (zero-eval VM command list or summary)
    effectFacet: raw.effectFacet
      ? {
        ...raw.effectFacet,
        commands: Array.isArray(raw.effectFacet.commands) ? raw.effectFacet.commands.map((c) => ({ ...c })) : [],
      }
      : (prev?.effectFacet || { summary: '无影响', commands: [] }),
    // Facet 4: Loose Iceberg link (ID ref only)
    icebergRef: raw.icebergRef !== undefined ? (raw.icebergRef || null) : (prev?.icebergRef || null),
    // Facet 5: Presentation morph form
    form,
    // Magnet ports (left = inputs required, right = outputs chained to next bundle)
    ports: raw.ports
      ? {
        in: Array.isArray(raw.ports.in) ? [...raw.ports.in] : [],
        out: Array.isArray(raw.ports.out) ? [...raw.ports.out] : [],
      }
      : (prev?.ports || { in: [], out: [] }),
  };
  return {
    ok: true,
    id,
    cube: { ...cube, nextSeq: allocated.nextSeq, facetBundles: { ...cube.facetBundles, [id]: bundle } },
  };
}

// Swap ONE single facet without touching the other 4 facets or any timeline placement.
export function replaceBundleFacet(cube, bundleId, facetName, value) {
  const cur = cube.facetBundles?.[bundleId];
  if (!cur) return { ok: false, code: 'UNKNOWN_BUNDLE' };
  const allowed = new Set(['triggerFacet', 'artFacet', 'effectFacet', 'icebergRef', 'form', 'ports']);
  if (!allowed.has(facetName)) return { ok: false, code: 'UNKNOWN_FACET' };
  if (facetName === 'form' && !MORPH_FORMS.includes(value)) return { ok: false, code: 'INVALID_FORM' };
  const next = { ...cur, [facetName]: value };
  return { ok: true, cube: { ...cube, facetBundles: { ...cube.facetBundles, [bundleId]: next } } };
}

// 3. Pure Timeline Placement (ONLY placement coords: refKind/refId/trackId/startTick/duration/lane).
// Strictly zero conditions, zero effects, zero asset pixels, zero iceberg ownership!
export function placeOnTimeline(cube, raw = {}) {
  const refId = String(raw.refId || '').trim();
  if (!refId) return { ok: false, code: 'EMPTY_REF_ID' };
  const refKind = ['bundle', 'iceberg', 'composite', 'art'].includes(raw.refKind) ? raw.refKind : 'bundle';
  const trackId = String(raw.trackId || 'trk_event').trim();
  const tracks = cube.timelineTracks || [];
  if (!tracks.some((t) => t.id === trackId)) return { ok: false, code: 'UNKNOWN_TRACK' };
  const startTick = Math.max(0, Math.round((Number(raw.startTick) || 0) * 10) / 10);
  const duration = Math.max(0.5, Math.min(40, Math.round((Number(raw.duration) || 2) * 10) / 10));
  const lane = Math.max(0, Math.trunc(Number(raw.lane) || 0));
  const allocated = raw.id
    ? { id: String(raw.id).replace(/[^a-z0-9_]/gi, '_'), nextSeq: cube.nextSeq || 1 }
    : allocId(cube, `pl_${refId.replace(/[^a-z0-9_]/gi, '_')}`, null, cube.timelinePlacements || []);
  const id = allocated.id;
  const nextItem = { id, refKind, refId, trackId, startTick, duration, lane };
  const rest = (cube.timelinePlacements || []).filter((p) => p.id !== id);
  return { ok: true, id, cube: { ...cube, nextSeq: allocated.nextSeq, timelinePlacements: [...rest, nextItem] } };
}

export function moveTimelinePlacement(cube, placementId, { startTick, duration, trackId, lane } = {}) {
  const list = cube.timelinePlacements || [];
  const idx = list.findIndex((p) => p.id === placementId);
  if (idx < 0) return { ok: false, code: 'UNKNOWN_PLACEMENT' };
  const cur = list[idx];
  const nextTrack = trackId && (cube.timelineTracks || []).some((t) => t.id === trackId) ? trackId : cur.trackId;
  const updated = {
    ...cur,
    trackId: nextTrack,
    startTick: startTick !== undefined ? Math.max(0, Math.round((Number(startTick) || 0) * 10) / 10) : cur.startTick,
    duration: duration !== undefined ? Math.max(0.5, Math.min(40, Math.round((Number(duration) || 1) * 10) / 10)) : cur.duration,
    lane: lane !== undefined ? Math.max(0, Math.trunc(Number(lane) || 0)) : cur.lane,
  };
  const nextList = list.slice();
  nextList[idx] = updated;
  return { ok: true, placement: updated, cube: { ...cube, timelinePlacements: nextList } };
}

// Removing a placement ONLY removes it from the timeline — iceberg & facetBundles stay untouched!
export function removeTimelinePlacement(cube, placementId) {
  return {
    ok: true,
    cube: {
      ...cube,
      timelinePlacements: (cube.timelinePlacements || []).filter((p) => p.id !== placementId),
    },
  };
}

// Read-only playhead sampler: resolves active placements at tick into live bundle/art/iceberg snapshots.
export function sampleCubeAtTick(cube, tick = 0) {
  const t = Number(tick) || 0;
  const active = (cube.timelinePlacements || []).filter((p) => t >= p.startTick && t < p.startTick + p.duration);
  const resolved = active.map((p) => {
    const localProgress = Math.max(0, Math.min(1, (t - p.startTick) / Math.max(0.5, p.duration)));
    const bundle = p.refKind === 'bundle' ? (cube.facetBundles?.[p.refId] || null) : null;
    const ice = p.refKind === 'iceberg'
      ? (cube.icebergNodes?.[p.refId] || null)
      : (bundle?.icebergRef ? (cube.icebergNodes?.[bundle.icebergRef] || null) : null);
    const frames = bundle?.artFacet?.frames || [];
    const activeFrame = frames.length > 0
      ? frames[Math.min(frames.length - 1, Math.floor(localProgress * frames.length))]
      : null;
    return {
      placementId: p.id,
      trackId: p.trackId,
      refKind: p.refKind,
      refId: p.refId,
      localProgress: Math.round(localProgress * 100) / 100,
      label: bundle?.label || ice?.label || cube.composites?.[p.refId]?.label || p.refId,
      form: bundle?.form || null,
      activeFrame,
      icebergLevel: ice?.waterLevel || null,
    };
  });
  return { ok: true, tick: t, activeCount: resolved.length, items: resolved };
}

// 4. Composite / Prefab group with role casting slots (works across any AU!).
export function upsertComposite(cube, raw = {}) {
  const allocated = raw.id
    ? { id: String(raw.id).replace(/[^a-z0-9_]/gi, '_'), nextSeq: cube.nextSeq || 1 }
    : allocId(cube, 'cmp', cube.composites);
  const id = allocated.id;
  const prev = cube.composites?.[id];
  const form = MORPH_FORMS.includes(raw.form) ? raw.form : (prev?.form || 'dialogue');
  const comp = {
    id,
    label: String(raw.label || prev?.label || id).slice(0, 48),
    memberIds: Array.isArray(raw.memberIds) ? [...new Set(raw.memberIds.map(String))] : (prev?.memberIds || []),
    castSlots: Array.isArray(raw.castSlots)
      ? raw.castSlots.map((cs) => ({
        slotId: String(cs.slotId || 'role_1'),
        roleHint: String(cs.roleHint || '任意角色'),
        needTag: String(cs.needTag || ''),
        minAutonomy: Number.isFinite(Number(cs.minAutonomy)) ? Number(cs.minAutonomy) : null,
      }))
      : (prev?.castSlots || []),
    form,
    pacing: ['slow_burn', 'steady', 'tight_escalation', 'wave'].includes(raw.pacing)
      ? raw.pacing
      : (prev?.pacing || 'wave'),
    guardrails: Array.isArray(raw.guardrails) ? [...raw.guardrails] : (prev?.guardrails || []),
  };
  return {
    ok: true,
    id,
    cube: { ...cube, nextSeq: allocated.nextSeq, composites: { ...cube.composites, [id]: comp } },
  };
}

// Auto-fill casting slots from any pool of ActorCards (cross-AU reusable!).
export function resolveCastingSlots(composite, actors = []) {
  const used = new Set();
  const assignments = [];
  for (const cs of composite?.castSlots || []) {
    const candidate = actors.find((a) => {
      if (used.has(a.id)) return false;
      if (cs.needTag && !(String(a.archetype || '').includes(cs.needTag) || String(a.defense || '').includes(cs.needTag))) {
        return false;
      }
      if (cs.minAutonomy !== null) {
        const val = a.dynamics?.stocks?.[`${a.id}.autonomy`]?.value ?? 0;
        if (val < cs.minAutonomy) return false;
      }
      return true;
    }) || null;
    if (candidate) used.add(candidate.id);
    assignments.push({ slotId: cs.slotId, roleHint: cs.roleHint, actorId: candidate?.id || null, actorName: candidate?.name || '空缺' });
  }
  return assignments;
}
