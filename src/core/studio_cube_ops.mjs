// src/core/studio_cube_ops.mjs - Actions connecting V4 cube_architecture & material_dispatcher
// into UnifiedStudioStore (strictly orthogonal: Iceberg vs FacetBundle vs pure Timeline vs Composite).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import {
  createEmptyCube,
  upsertIcebergNode,
  sinkIcebergToAftermath,
  upsertFacetBundle,
  replaceBundleFacet,
  placeOnTimeline,
  moveTimelinePlacement,
  removeTimelinePlacement,
  sampleCubeAtTick,
  upsertComposite,
  resolveCastingSlots,
} from './cube_architecture.mjs';
import { runCubeRuntimeTick } from './cube_runtime.mjs';
import {
  recordEvidence, explainFactor, diagnoseIceberg, replayIceberg, hashIceberg, fromCubeIcebergs, toCubeIcebergs,
} from './iceberg_engine.mjs';
import {
  splitClip, trimClip, rippleDeleteClip, rippleInsertClip, nestSelection, addKeyframe,
  detectOverlaps, exportShootingScript, fromCubeTimeline, toCubeTimeline,
} from './nle_timeline.mjs';
import { buildDispatchDraft, applyDispatchDraft } from './material_dispatcher.mjs';

const ensureCube = (st) => (st?.cube && st.cube.schema === 'p1.story_cube.v1' ? st.cube : createEmptyCube());

export function applyCubeOp(cur, op, body = {}) {
  const cube = ensureCube(cur);

  if (op === 'cube_upsert_iceberg') {
    const r = upsertIcebergNode(cube, body.node || body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'iceberg_saved', id: r.id } },
    };
  }
  if (op === 'cube_step_iceberg') {
    const r = runCubeRuntimeTick({ ...cur, cube }, Number(body.ticks) || 1);
    return {
      ok: true,
      cubeTransitions: r.transitions,
      passiveApplied: r.passiveApplied || [],
      state: {
        ...r.state,
        lastResult: { kind: 'iceberg_stepped', transitions: r.transitions.length },
      },
    };
  }
  if (op === 'cube_sink_iceberg') {
    const r = sinkIcebergToAftermath(cube, String(body.id || ''), String(body.aftermathNote || ''));
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'iceberg_aftermath', id: body.id } },
    };
  }
  if (op === 'cube_upsert_bundle') {
    const r = upsertFacetBundle(cube, body.bundle || body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'bundle_saved', id: r.id } },
    };
  }
  if (op === 'cube_replace_facet') {
    const r = replaceBundleFacet(cube, String(body.bundleId || ''), String(body.facetName || ''), body.value);
    if (!r.ok) return r;
    return {
      ok: true,
      state: {
        ...cur,
        cube: r.cube,
        lastResult: { kind: 'facet_replaced', bundleId: body.bundleId, facetName: body.facetName },
      },
    };
  }
  if (op === 'cube_place_timeline') {
    const r = placeOnTimeline(cube, body.placement || body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'timeline_placed', id: r.id } },
    };
  }
  if (op === 'cube_move_timeline') {
    const r = moveTimelinePlacement(cube, String(body.id || ''), body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'timeline_moved', id: body.id } },
    };
  }
  if (op === 'cube_remove_timeline') {
    const r = removeTimelinePlacement(cube, String(body.id || ''));
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'timeline_removed', id: body.id } },
    };
  }
  if (op === 'cube_sample_tick') {
    const sample = sampleCubeAtTick(cube, Number(body.tick) || 0);
    return { ok: true, cubeSample: sample, state: cur };
  }
  if (op === 'cube_upsert_composite') {
    const r = upsertComposite(cube, body.composite || body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: { ...cur, cube: r.cube, lastResult: { kind: 'composite_saved', id: r.id } },
    };
  }
  if (op === 'cube_resolve_cast') {
    const comp = cube.composites?.[String(body.id || '')];
    if (!comp) return { ok: false, code: 'UNKNOWN_COMPOSITE' };
    const assignments = resolveCastingSlots(comp, Object.values(cur.actors || {}));
    return { ok: true, castAssignments: assignments, state: cur };
  }
  if (op === 'dispatch_preview') {
    const draft = buildDispatchDraft({ text: body.text || '', assets: body.assets || '' });
    if (!draft.ok) return draft;
    return { ok: true, dispatchDraft: draft, state: cur };
  }
  if (op === 'dispatch_apply') {
    const r = applyDispatchDraft({ ...cur, cube }, body.draft);
    if (!r.ok) return r;
    return { ok: true, addedCount: r.addedCount, state: r.state };
  }
  if (typeof op === 'string' && (op.startsWith('iceberg_') || op.startsWith('nle_'))) {
    return applyStandaloneOp(cur, cube, op, body);
  }
  return null;
}

const asArray = (v) => (Array.isArray(v) ? v : []);

// Standalone closed-loop engines. They only read and write the existing cube through lossless adapters.
function saveCube(cur, cube, kind, extra = {}) {
  return { ok: true, state: { ...cur, cube, lastResult: { kind, ...extra } } };
}

function applyIcebergOp(cur, cube, op, body) {
  const store = fromCubeIcebergs(cube);
  if (op === 'iceberg_record_evidence') {
    const id = String(body.id || '');
    const r = recordEvidence(store, id, { source: body.source, delta: body.delta, note: body.note, tick: body.tick });
    if (!r.ok) return { ok: false, code: r.code };
    const w = toCubeIcebergs(r.store, cube);
    if (!w.ok) return { ok: false, code: w.code };
    // Snapshot the pre-event nodes once, right before the first logged event, so replay can start from the true origin.
    const firstEvent = asArray(cube.icebergLog?.eventLog).length === 0;
    if (firstEvent && !w.cube.icebergBaseline) {
      w.cube.icebergBaseline = JSON.parse(JSON.stringify(cube.icebergNodes || {}));
    }
    return saveCube(cur, w.cube, 'iceberg_evidence', { id, status: r.status, applied: r.applied });
  }
  if (op === 'iceberg_diagnose') {
    const icebergDiagnosis = diagnoseIceberg(store);
    return { ok: true, icebergDiagnosis, state: cur };
  }
  if (op === 'iceberg_explain') {
    const icebergExplanation = explainFactor(store, String(body.id || ''));
    if (!icebergExplanation.ok) return { ok: false, code: icebergExplanation.code };
    return { ok: true, icebergExplanation, state: cur };
  }
  // With a stored pre-event snapshot, replay starts from it; otherwise from the current nodes (honestly labelled).
  const log = cube.icebergLog;
  const events = Array.isArray(log) ? log : asArray(log?.eventLog);
  const base = cube.icebergBaseline;
  const hasBaseline = Boolean(base) && typeof base === 'object' && !Array.isArray(base);
  const rep = replayIceberg(hasBaseline ? base : cube.icebergNodes, events);
  const icebergReplay = {
    ok: rep.ok,
    code: rep.code || null,
    index: rep.index ?? null,
    applied: rep.applied ?? 0,
    hash: rep.hash,
    currentHash: hashIceberg(store),
    matchesCurrent: rep.hash === hashIceberg(store),
    baseline: hasBaseline ? 'initial_snapshot' : 'current_nodes',
  };
  return { ok: true, icebergReplay, state: cur };
}

function applyNleOp(cur, cube, op, body) {
  const proj = fromCubeTimeline(cube);
  let r = null;
  if (op === 'nle_split') r = splitClip(proj, String(body.clipId || ''), body.atTick);
  else if (op === 'nle_trim') {
    const patch = {};
    for (const k of ['startTick', 'duration', 'inPoint']) if (body[k] !== undefined) patch[k] = body[k];
    r = trimClip(proj, String(body.clipId || ''), patch);
  } else if (op === 'nle_ripple_delete') r = rippleDeleteClip(proj, String(body.clipId || ''));
  else if (op === 'nle_ripple_insert') {
    const spec = {};
    for (const k of ['refKind', 'refId', 'label', 'trackId', 'startTick', 'duration']) if (body[k] !== undefined) spec[k] = body[k];
    r = rippleInsertClip(proj, spec);
  } else if (op === 'nle_nest') {
    const opts = body.trackId === undefined ? { label: body.label } : { label: body.label, trackId: body.trackId };
    r = nestSelection(proj, body.clipIds, opts);
  } else if (op === 'nle_add_keyframe') {
    const kf = { prop: body.prop, tick: body.tick, value: body.value };
    if (body.easing !== undefined) kf.easing = body.easing;
    r = addKeyframe(proj, String(body.clipId || ''), kf);
  } else if (op === 'nle_overlaps') {
    return { ok: true, nleOverlaps: detectOverlaps(proj), state: cur };
  } else if (op === 'nle_export_script') {
    const format = body.format === 'markdown' ? 'markdown' : (body.format === undefined ? 'json' : body.format);
    const s = exportShootingScript(proj, { format });
    if (!s.ok) return { ok: false, code: s.code };
    return { ok: true, shootingScript: s, format: s.format, state: cur };
  }
  if (!r) return null;
  if (!r.ok) return { ok: false, code: r.code };
  const w = toCubeTimeline(r.proj, cube);
  if (!w.ok) return { ok: false, code: w.code };
  return saveCube(cur, w.cube, op, { id: r.id || r.leftId || body.clipId || null });
}

function applyStandaloneOp(cur, cube, op, body) {
  if (op.startsWith('iceberg_')) {
    const known = ['iceberg_record_evidence', 'iceberg_diagnose', 'iceberg_explain', 'iceberg_replay'];
    return known.includes(op) ? applyIcebergOp(cur, cube, op, body || {}) : null;
  }
  const known = [
    'nle_split', 'nle_trim', 'nle_ripple_delete', 'nle_ripple_insert', 'nle_nest', 'nle_add_keyframe',
    'nle_overlaps', 'nle_export_script',
  ];
  return known.includes(op) ? applyNleOp(cur, cube, op, body || {}) : null;
}
