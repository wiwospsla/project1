// Pure two-image mesh-deform puppet rig engine backed by Rigby2D skeleton JSON.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Rigs live inside existing unified_studio_state.puppets (no separate KV key).

import { readSkeletonJson } from './vendor/rigby2d/interop.js';
import { Pose } from './vendor/rigby2d/pose.js';

export const PUPPET_RIG_SCHEMA = 'p1.puppet_rig.v2';
export const PUPPET_RIG_VERSION = 2;
export const PUPPET_RIG_LEGACY_SCHEMA = 'p1.puppet_rig.v1';
export const PUPPET_SKELETON_VERSION = '4.2.0';
export const PUPPET_PROVIDER_ID = 'puppet_rig';

export const PUPPET_ERROR_CODES = Object.freeze({
  INVALID_PUPPET_ID: 'INVALID_PUPPET_ID',
  INVALID_IMAGE_SIZE: 'INVALID_IMAGE_SIZE',
  INVALID_MESH: 'INVALID_MESH',
  INVALID_BONE_ID: 'INVALID_BONE_ID',
  INVALID_POSE: 'INVALID_POSE',
  INVALID_INPUT: 'INVALID_PUPPET_INPUT',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
  PUPPET_NOT_FOUND: 'PUPPET_NOT_FOUND',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const SLOT_NAMES = Object.freeze(['base', 'top']);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const validId = (id) => typeof id === 'string' && ID_RE.test(id);

function stableStringify(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

function hashText(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function normalizeSize(size, fallback = 256) {
  if (isPlain(size)) {
    const w = isFiniteNum(size.width) && size.width > 0 ? size.width : fallback;
    const h = isFiniteNum(size.height) && size.height > 0 ? size.height : fallback;
    return { width: w, height: h };
  }
  return { width: fallback, height: fallback };
}

function hasValidSize(size) {
  if (size === undefined) return true;
  if (!isPlain(size)) return false;
  return isFiniteNum(size.width) && size.width > 0 && isFiniteNum(size.height) && size.height > 0;
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

function worldToBoneLocal(wx, wy, bone) {
  const dx = wx - (bone.x ?? 0);
  const dy = wy - (bone.y ?? 0);
  const rad = -((bone.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
}

function buildMeshAttachment(slotName, width, height, cols, rows, boneIndex, boneDef) {
  const uvs = [];
  const triangles = [];
  const vertices = [];
  const headX = boneDef.x;
  const headY = boneDef.y;
  const tailX = boneDef.x;
  const tailY = boneDef.y + boneDef.length;
  const influence = Math.max(width, height) * 0.75;
  const rowStride = cols + 1;
  const halfW = width * 0.5;
  const halfH = height * 0.5;

  for (let r = 0; r <= rows; r += 1) {
    const v = r / rows;
    const wy = -halfH + v * height;
    for (let c = 0; c <= cols; c += 1) {
      const u = c / cols;
      const wx = -halfW + u * width;
      uvs.push(u, v);

      const d = pointToSegmentDist(wx, wy, headX, headY, tailX, tailY);
      const raw = Math.max(0, 1 - d / influence);
      const wBone = raw * raw * (3 - 2 * raw);
      const wRoot = 1 - wBone;
      const local = worldToBoneLocal(wx, wy, boneDef);
      if (wRoot > 0) {
        vertices.push(2, boneIndex, local.x, local.y, wBone, 0, wx, wy, wRoot);
      } else {
        vertices.push(1, boneIndex, local.x, local.y, 1);
      }
    }
  }

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const i0 = r * rowStride + c;
      const i1 = i0 + 1;
      const i2 = i0 + rowStride;
      const i3 = i2 + 1;
      triangles.push(i0, i1, i3, i0, i3, i2);
    }
  }

  const hull = Math.min(4, (cols + 1) * (rows + 1));
  return {
    type: 'mesh',
    name: slotName,
    width,
    height,
    hull,
    uvs,
    triangles,
    vertices,
  };
}

function makeBoneDef(name, width, height) {
  const x = name === 'bone_base' ? -14 : name === 'bone_top' ? 14 : 0;
  return {
    name,
    parent: 'root',
    length: height * 0.5,
    x,
    y: -height * 0.25,
    rotation: 90,
  };
}

function isLegacyV1Rig(rig) {
  return isPlain(rig) && !isPlain(rig.skeleton) && Array.isArray(rig.layers);
}

function isV2Rig(rig) {
  return (
    isPlain(rig) &&
    isPlain(rig.skeleton) &&
    Array.isArray(rig.skeleton.bones) &&
    Array.isArray(rig.skeleton.slots)
  );
}

function listBoneNames(rig) {
  if (isV2Rig(rig)) return rig.skeleton.bones.map((b) => b?.name).filter((n) => typeof n === 'string');
  return [];
}

function inferGridFromLayer(layer) {
  const cols = Number.isInteger(layer?.mesh?.cols) && layer.mesh.cols >= 1 ? layer.mesh.cols : 4;
  const rows = Number.isInteger(layer?.mesh?.rows) && layer.mesh.rows >= 1 ? layer.mesh.rows : 4;
  return {
    cols: Math.min(32, cols),
    rows: Math.min(32, rows),
  };
}

export function createRigFromTwoImages({
  puppetId,
  baseRef = '',
  topRef = '',
  baseSize = { width: 256, height: 256 },
  topSize = { width: 256, height: 256 },
  cols = 4,
  rows = 4,
} = {}) {
  if (!validId(puppetId)) throw new Error('INVALID_PUPPET_ID');
  const c = Number.isInteger(cols) && cols >= 1 && cols <= 32 ? cols : 4;
  const r = Number.isInteger(rows) && rows >= 1 && rows <= 32 ? rows : 4;
  const bSize = normalizeSize(baseSize, 256);
  const tSize = normalizeSize(topSize, 256);
  const maxW = Math.max(bSize.width, tSize.width);
  const maxH = Math.max(bSize.height, tSize.height);

  const rootBone = { name: 'root' };
  const baseBone = makeBoneDef('bone_base', bSize.width, bSize.height);
  const topBone = makeBoneDef('bone_top', tSize.width, tSize.height);
  const baseMesh = buildMeshAttachment('base', bSize.width, bSize.height, c, r, 1, baseBone);
  const topMesh = buildMeshAttachment('top', tSize.width, tSize.height, c, r, 2, topBone);

  const skeleton = {
    skeleton: {
      hash: '',
      spine: PUPPET_SKELETON_VERSION,
      x: -maxW * 0.5,
      y: -maxH * 0.5,
      width: maxW,
      height: maxH,
      fps: 30,
    },
    bones: [rootBone, baseBone, topBone],
    slots: [
      { name: 'base', bone: 'root', attachment: 'base' },
      { name: 'top', bone: 'root', attachment: 'top' },
    ],
    skins: [
      {
        name: 'default',
        attachments: {
          base: { base: baseMesh },
          top: { top: topMesh },
        },
      },
    ],
    animations: {},
  };

  return {
    schema: PUPPET_RIG_SCHEMA,
    version: PUPPET_RIG_VERSION,
    puppetId,
    skeleton,
    images: {
      base: {
        ref: typeof baseRef === 'string' ? baseRef.trim() : '',
        width: bSize.width,
        height: bSize.height,
      },
      top: {
        ref: typeof topRef === 'string' ? topRef.trim() : '',
        width: tSize.width,
        height: tSize.height,
      },
    },
    pose: {
      bone_base: { dx: 0, dy: 0, rot: 0 },
      bone_top: { dx: 0, dy: 0, rot: 0 },
    },
  };
}

export function adaptLegacyRig(legacyRig) {
  if (!isPlain(legacyRig)) return null;
  if (isV2Rig(legacyRig)) return clone(legacyRig);
  if (!isLegacyV1Rig(legacyRig)) return null;

  const layers = legacyRig.layers;
  const baseLayer = layers.find((l) => l && l.id === 'base') || layers[0] || {};
  const topLayer = layers.find((l) => l && l.id === 'top') || layers[1] || baseLayer;
  const baseGrid = inferGridFromLayer(baseLayer);
  const topGrid = inferGridFromLayer(topLayer);
  const cols = baseGrid.cols;
  const rows = baseGrid.rows;
  const bSize = normalizeSize({ width: baseLayer.width, height: baseLayer.height }, 256);
  const tSize = normalizeSize({ width: topLayer.width, height: topLayer.height }, 256);
  const rawId = typeof legacyRig.puppetId === 'string' ? legacyRig.puppetId.trim() : '';
  const puppetId = validId(rawId) ? rawId : 'legacy_puppet';

  const next = createRigFromTwoImages({
    puppetId,
    baseRef: typeof baseLayer.ref === 'string' ? baseLayer.ref : '',
    topRef: typeof topLayer.ref === 'string' ? topLayer.ref : '',
    baseSize: bSize,
    topSize: tSize,
    cols,
    rows,
  });

  if (topGrid.cols !== cols || topGrid.rows !== rows) {
    const topBone = next.skeleton.bones[2];
    const topMesh = buildMeshAttachment('top', tSize.width, tSize.height, topGrid.cols, topGrid.rows, 2, topBone);
    next.skeleton.skins[0].attachments.top.top = topMesh;
  }

  if (isPlain(legacyRig.pose)) {
    for (const [boneId, bp] of Object.entries(legacyRig.pose)) {
      if (isValidPoseObj(bp) && Object.hasOwn(next.pose, boneId)) {
        next.pose[boneId] = normalizePoseObj(bp);
      }
    }
  }
  return next;
}

function isValidPoseObj(pose) {
  if (!isPlain(pose)) return false;
  const dx = pose.dx === undefined ? 0 : pose.dx;
  const dy = pose.dy === undefined ? 0 : pose.dy;
  const rot = pose.rot === undefined ? 0 : pose.rot;
  return isFiniteNum(dx) && isFiniteNum(dy) && isFiniteNum(rot);
}

function normalizePoseObj(pose) {
  return {
    dx: pose.dx === undefined ? 0 : pose.dx,
    dy: pose.dy === undefined ? 0 : pose.dy,
    rot: pose.rot === undefined ? 0 : pose.rot,
  };
}

function coerceV2Rig(rig) {
  if (isV2Rig(rig)) return rig;
  if (isLegacyV1Rig(rig)) return adaptLegacyRig(rig);
  return null;
}

export function applyBonePose(rig, boneId, pose = {}) {
  const v2 = coerceV2Rig(rig);
  if (!v2) throw new Error('INVALID_RIG');
  const boneNames = listBoneNames(v2);
  if (!validId(boneId) || !boneNames.includes(boneId)) {
    throw new Error(`UNKNOWN_BONE_ID:${String(boneId)}`);
  }
  if (!isValidPoseObj(pose)) throw new Error('INVALID_POSE');
  const next = clone(v2);
  if (!isPlain(next.pose)) next.pose = {};
  next.pose[boneId] = normalizePoseObj(pose);
  return next;
}

export function buildEvaluatedPose(skeletonData, poseMap = {}) {
  const { skeleton: sk } = readSkeletonJson(skeletonData, 'puppet');
  const pose = new Pose(sk);
  if (isPlain(poseMap)) {
    for (let i = 0; i < sk.bones.length; i += 1) {
      const name = sk.bones[i].name;
      const bp = poseMap[name];
      if (!isPlain(bp)) continue;
      const dx = isFiniteNum(bp.dx) ? bp.dx : 0;
      const dy = isFiniteNum(bp.dy) ? bp.dy : 0;
      const rot = isFiniteNum(bp.rot) ? bp.rot : 0;
      pose.local[i].x += dx;
      pose.local[i].y += dy;
      pose.local[i].rotation += rot;
    }
  }
  pose.updateWorld(sk);
  return { sk, pose };
}

export function computeDeformedVertices(rig, slotName) {
  const v2 = coerceV2Rig(rig);
  if (!v2) return [];
  const { sk, pose } = buildEvaluatedPose(v2.skeleton, v2.pose);
  const slotIndex = sk.slots.findIndex((s) => s && s.name === slotName);
  if (slotIndex < 0) return [];
  const att = pose.slotAttachment(sk, slotIndex);
  if (!att || (att.type !== 'mesh' && att.type !== 'linkedmesh')) return [];
  const source = sk.meshSource(slotIndex, att);
  if (!source) return [];
  const flat = pose.worldVertices(sk, slotIndex, att);
  const uvs = Array.isArray(source.uvs) ? source.uvs : [];
  const count = Math.floor(flat.length / 2);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      x: flat[2 * i],
      y: flat[2 * i + 1],
      u: uvs[2 * i] ?? 0,
      v: uvs[2 * i + 1] ?? 0,
    });
  }
  return out;
}

function normalizePuppetsMap(raw) {
  if (!isPlain(raw)) return {};
  const out = {};
  for (const [id, rig] of Object.entries(raw)) {
    if (validId(id) && isPlain(rig)) out[id] = clone(rig);
  }
  return out;
}

export function resolvePuppetRig(state, query = {}) {
  const puppetId = typeof query?.puppetId === 'string' ? query.puppetId.trim() : '';
  if (!puppetId) {
    return { ok: true, empty: true, puppetId: '', rig: null, deformed: {}, missing: ['puppetId'] };
  }
  const puppets = isPlain(state?.puppets) ? state.puppets : {};
  const raw = puppets[puppetId];
  const wasLegacy = isLegacyV1Rig(raw);
  const rig = wasLegacy ? adaptLegacyRig(raw) : isV2Rig(raw) ? clone(raw) : null;
  if (!rig) {
    return {
      ok: true,
      empty: true,
      puppetId,
      rig: null,
      deformed: {},
      missing: [`puppet:${puppetId}`],
    };
  }
  const deformed = {};
  for (const slot of rig.skeleton.slots) {
    if (slot?.name) deformed[slot.name] = computeDeformedVertices(rig, slot.name);
  }
  return {
    ok: true,
    empty: false,
    puppetId,
    rig,
    deformed,
    missing: [],
    ...(wasLegacy ? { legacyAdapted: true } : {}),
  };
}

export function buildPuppetsSummary(state) {
  const puppets = normalizePuppetsMap(isPlain(state) ? state.puppets : {});
  const ids = Object.keys(puppets).sort();
  return { count: ids.length, ids, puppets };
}

export function planPuppetRig(state, input = {}) {
  const basePuppets = normalizePuppetsMap(isPlain(state) ? state.puppets : {});
  const puppetId = typeof input?.puppetId === 'string' ? input.puppetId.trim() : '';
  if (!validId(puppetId)) {
    return { ok: false, code: PUPPET_ERROR_CODES.INVALID_PUPPET_ID, reason: 'missing_or_invalid_puppet_id' };
  }
  const nextPuppets = clone(basePuppets);
  let nextRig = null;

  if (input.op === 'create' || (!nextPuppets[puppetId] && (input.baseRef !== undefined || input.topRef !== undefined))) {
    if (!hasValidSize(input.baseSize) || !hasValidSize(input.topSize)) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_IMAGE_SIZE, reason: 'invalid_image_size' };
    }
    const cols = input.cols === undefined ? 4 : input.cols;
    const rows = input.rows === undefined ? 4 : input.rows;
    if (!Number.isInteger(cols) || cols < 1 || cols > 32 || !Number.isInteger(rows) || rows < 1 || rows > 32) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_MESH, reason: 'invalid_mesh_grid' };
    }
    nextRig = createRigFromTwoImages({
      puppetId,
      baseRef: input.baseRef ?? '',
      topRef: input.topRef ?? '',
      baseSize: input.baseSize ?? { width: 256, height: 256 },
      topSize: input.topSize ?? { width: 256, height: 256 },
      cols,
      rows,
    });
  } else {
    const rawRig = nextPuppets[puppetId];
    nextRig = rawRig ? coerceV2Rig(rawRig) : null;
    if (!nextRig) {
      return { ok: false, code: PUPPET_ERROR_CODES.PUPPET_NOT_FOUND, reason: `puppet_not_found:${puppetId}` };
    }
    nextRig = clone(nextRig);
  }

  const boneNames = listBoneNames(nextRig);
  if (input.boneId !== undefined || input.pose !== undefined) {
    if (!validId(input.boneId) || !boneNames.includes(input.boneId)) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_BONE_ID, reason: `unknown_bone:${String(input.boneId)}` };
    }
    if (!isValidPoseObj(input.pose)) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_POSE, reason: 'invalid_pose_values' };
    }
    nextRig = applyBonePose(nextRig, input.boneId, input.pose);
  }

  if (isPlain(input.poses)) {
    for (const [bid, bp] of Object.entries(input.poses)) {
      if (!validId(bid) || !boneNames.includes(bid)) {
        return { ok: false, code: PUPPET_ERROR_CODES.INVALID_BONE_ID, reason: `unknown_bone:${bid}` };
      }
      if (!isValidPoseObj(bp)) {
        return { ok: false, code: PUPPET_ERROR_CODES.INVALID_POSE, reason: `invalid_pose:${bid}` };
      }
      nextRig = applyBonePose(nextRig, bid, bp);
    }
  }

  nextPuppets[puppetId] = nextRig;
  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const planBody = {
    schema: 'p1.puppet_plan.v1',
    puppetId,
    nextPuppets,
    changedIds: [puppetId],
    baseRev,
  };
  const planId = `pr_${hashText(stableStringify(planBody))}`;
  const inputDigest = hashText(stableStringify({ puppetId, nextRig }));
  const preview = resolvePuppetRig({ puppets: nextPuppets }, { puppetId });
  return {
    ok: true,
    planId,
    plan: { ...planBody, planId, inputDigest },
    preview,
    changedIds: [puppetId],
  };
}

export function applyPuppetRig(state, planEnvelope, opts = {}) {
  const plan = planEnvelope?.plan || planEnvelope;
  const commandId = opts?.commandId;
  if (!plan?.planId || !isPlain(plan.nextPuppets) || !validId(commandId)) {
    return { ok: false, code: PUPPET_ERROR_CODES.INVALID_COMMAND };
  }
  const receipts = isPlain(state?.puppetReceipts) ? state.puppetReceipts : {};
  const prior = receipts[commandId];
  if (prior) {
    const samePlan = prior.planId === plan.planId && prior.commandId === commandId;
    const sameDigest = Boolean(prior.inputDigest && plan.inputDigest && prior.inputDigest === plan.inputDigest);
    if (samePlan || sameDigest) {
      return { ok: true, replayed: true, state, receipt: clone(prior) };
    }
    return { ok: false, code: PUPPET_ERROR_CODES.COMMAND_CONFLICT, commandId, planId: plan.planId };
  }
  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: plan.planId,
    ...(plan.inputDigest ? { inputDigest: plan.inputDigest } : {}),
    targetVersion: baseRev + 1,
    providerId: PUPPET_PROVIDER_ID,
    changedIds: [...(plan.changedIds || [])],
    committed: true,
  };
  const nextState = {
    ...state,
    puppets: normalizePuppetsMap(plan.nextPuppets),
    puppetReceipts: { ...receipts, [commandId]: receipt },
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}

export { SLOT_NAMES };
