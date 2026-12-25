// src/core/studio_cube_ops.mjs - Actions connecting V4 cube_architecture & material_dispatcher
// into UnifiedStudioStore (strictly orthogonal: Iceberg vs FacetBundle vs pure Timeline vs Composite).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import {
  createEmptyCube,
  upsertIcebergNode,
  stepIcebergNodes,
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
    const r = stepIcebergNodes(cube, Number(body.ticks) || 1);
    return {
      ok: true,
      cubeTransitions: r.transitions,
      passiveApplied: r.passiveApplied,
      state: {
        ...cur,
        cube: r.cube,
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
  return null;
}
