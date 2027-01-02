// Read-only RendererDelegate facade over vendored Rigby2D geometry evaluation.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Renderers never write back; mutations must go through puppet_rig plan/apply.

import { drawSkeletonGeometry, imageLookup } from './vendor/rigby2d/draw.js';
import {
  PUPPET_SKELETON_VERSION,
  buildEvaluatedPose,
  resolvePuppetRig,
} from './puppet_rig.mjs';
import {
  RENDERER_OUTPUT_SCHEMA,
  OUTPUT_RENDERER_IDS,
  listOutputRenderers,
  composeSceneData,
  renderOutput,
  renderOutputWithFallback,
} from './renderer_outputs.mjs';

export {
  RENDERER_OUTPUT_SCHEMA,
  OUTPUT_RENDERER_IDS,
  listOutputRenderers,
  composeSceneData,
  renderOutput,
  renderOutputWithFallback,
};

export const RENDERER_DELEGATE_SCHEMA = 'p1.renderer_delegate.v1';
export const RENDERER_IDS = Object.freeze(['rigby2d', 'theatre']);

const UPSTREAM_REPO = 'https://github.com/jaisurya-dev-art/rigby2d';
const UPSTREAM_COMMIT = '60bbd6a070858fc81e3883ea8d541e40a32a5591';

const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function listRenderers() {
  return [
    {
      id: 'rigby2d',
      label: 'Rigby2D Core (JS)',
      license: 'MIT OR Apache-2.0',
      upstream: UPSTREAM_REPO,
      upstreamCommit: UPSTREAM_COMMIT,
      skeletonVersion: PUPPET_SKELETON_VERSION,
      outputForms: OUTPUT_RENDERER_IDS,
    },
  ];
}

export function resolveSceneData(state, query = {}) {
  const studioRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const resolved = resolvePuppetRig(state, query);
  if (!resolved.ok || resolved.empty || !resolved.rig) {
    return {
      ok: true,
      empty: true,
      puppetId: resolved.puppetId || '',
      studioRev,
      skeleton: null,
      images: {},
      pose: {},
      missing: clone(resolved.missing || []),
    };
  }
  return {
    ok: true,
    schema: 'p1.scene_data.v1',
    puppetId: resolved.puppetId,
    studioRev,
    skeleton: clone(resolved.rig.skeleton),
    images: clone(resolved.rig.images || {}),
    pose: clone(resolved.rig.pose || {}),
    missing: [],
    ...(resolved.legacyAdapted ? { legacyAdapted: true } : {}),
  };
}

function buildImageMap(images) {
  const map = new Map();
  if (!isPlain(images)) return map;
  for (const [name, entry] of Object.entries(images)) {
    const w = typeof entry?.width === 'number' && entry.width > 0 ? entry.width : 1;
    const h = typeof entry?.height === 'number' && entry.height > 0 ? entry.height : 1;
    map.set(name, { name, width: w, height: h });
  }
  return map;
}

export function renderScene(sceneData, { rendererId = 'rigby2d' } = {}) {
  if (!RENDERER_IDS.includes(rendererId)) {
    return { ok: false, code: 'UNKNOWN_RENDERER', rendererId };
  }
  if (rendererId !== 'rigby2d') {
    return { ok: false, code: 'UNSUPPORTED_RENDERER', rendererId };
  }
  if (!isPlain(sceneData) || !isPlain(sceneData.skeleton)) {
    return { ok: false, code: 'INVALID_SCENE_DATA' };
  }
  const { sk, pose } = buildEvaluatedPose(sceneData.skeleton, sceneData.pose);
  const lookup = imageLookup(buildImageMap(sceneData.images));
  const draws = [];
  let totalVertices = 0;
  drawSkeletonGeometry(
    sk,
    pose,
    lookup,
    (tex, blend, positions, uvs, triangles, light) => {
      const posCopy = Array.from(positions);
      const uvCopy = Array.from(uvs);
      const triCopy = Array.from(triangles);
      const lightCopy = Array.from(light);
      totalVertices += Math.floor(posCopy.length / 2);
      draws.push({
        image: tex?.name || '',
        blend,
        positions: posCopy,
        uvs: uvCopy,
        triangles: triCopy,
        light: lightCopy,
      });
    },
  );
  return {
    ok: true,
    rendererId,
    draws,
    metrics: {
      draws: draws.length,
      vertices: totalVertices,
      slots: sk.slots.length,
    },
  };
}

export function previewRender(state, { puppetId, rendererId = 'rigby2d' } = {}) {
  const studioRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const sceneData = resolveSceneData(state, { puppetId });
  const result = sceneData.empty
    ? { ok: true, rendererId, draws: [], metrics: { draws: 0, vertices: 0, slots: 0 } }
    : renderScene(sceneData, { rendererId });
  return {
    ok: Boolean(result.ok),
    studioRev,
    sceneData,
    result,
  };
}

export function applyRender() {
  return {
    ok: false,
    code: 'RENDERER_READ_ONLY',
    reason: 'renderers never write; write back through puppet_rig plan/apply',
  };
}
