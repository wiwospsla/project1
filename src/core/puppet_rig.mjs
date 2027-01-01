// Pure two-image mesh-deform puppet rig engine.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Rigs live inside existing unified_studio_state.puppets (no separate KV key).

export const PUPPET_RIG_SCHEMA = 'p1.puppet_rig.v1';
export const PUPPET_RIG_VERSION = 1;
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

function buildGridVertices(width, height, cols, rows) {
  const verts = [];
  for (let r = 0; r <= rows; r += 1) {
    const v = r / rows;
    const y = v * height;
    for (let c = 0; c <= cols; c += 1) {
      const u = c / cols;
      const x = u * width;
      verts.push({ x, y, u, v });
    }
  }
  return verts;
}

function makeDefaultBone(id, layerId, width, height) {
  return {
    id,
    layerId,
    head: { x: width * 0.5, y: height * 0.75 },
    tail: { x: width * 0.5, y: height * 0.25 },
    influence: Math.max(width, height) * 0.75,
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
  const baseLayer = {
    id: 'base',
    ref: typeof baseRef === 'string' ? baseRef.trim() : '',
    width: bSize.width,
    height: bSize.height,
    mesh: { cols: c, rows: r },
    vertices: buildGridVertices(bSize.width, bSize.height, c, r),
  };
  const topLayer = {
    id: 'top',
    ref: typeof topRef === 'string' ? topRef.trim() : '',
    width: tSize.width,
    height: tSize.height,
    mesh: { cols: c, rows: r },
    vertices: buildGridVertices(tSize.width, tSize.height, c, r),
  };
  const bones = [
    makeDefaultBone('bone_base', 'base', bSize.width, bSize.height),
    makeDefaultBone('bone_top', 'top', tSize.width, tSize.height),
  ];
  return {
    schema: PUPPET_RIG_SCHEMA,
    version: PUPPET_RIG_VERSION,
    puppetId,
    layers: [baseLayer, topLayer],
    bones,
    pose: {
      bone_base: { dx: 0, dy: 0, rot: 0 },
      bone_top: { dx: 0, dy: 0, rot: 0 },
    },
  };
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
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

export function applyBonePose(rig, boneId, pose = {}) {
  if (!isPlain(rig) || !Array.isArray(rig.bones)) throw new Error('INVALID_RIG');
  if (!validId(boneId) || !rig.bones.some((b) => b && b.id === boneId)) {
    throw new Error(`UNKNOWN_BONE_ID:${String(boneId)}`);
  }
  if (!isValidPoseObj(pose)) throw new Error('INVALID_POSE');
  const next = clone(rig);
  if (!isPlain(next.pose)) next.pose = {};
  next.pose[boneId] = normalizePoseObj(pose);
  return next;
}

export function computeDeformedVertices(rig, layerId) {
  if (!isPlain(rig) || !Array.isArray(rig.layers)) return [];
  const layer = rig.layers.find((l) => l && l.id === layerId);
  if (!layer || !Array.isArray(layer.vertices)) return [];
  const bones = Array.isArray(rig.bones) ? rig.bones.filter((b) => b && b.layerId === layerId) : [];
  const poseMap = isPlain(rig.pose) ? rig.pose : {};
  return layer.vertices.map((vt) => {
    let offX = 0;
    let offY = 0;
    for (const bone of bones) {
      const bp = poseMap[bone.id];
      if (!bp) continue;
      const dx = isFiniteNum(bp.dx) ? bp.dx : 0;
      const dy = isFiniteNum(bp.dy) ? bp.dy : 0;
      const rot = isFiniteNum(bp.rot) ? bp.rot : 0;
      if (dx === 0 && dy === 0 && rot === 0) continue;
      const hx = bone.head?.x ?? 0;
      const hy = bone.head?.y ?? 0;
      const tx = bone.tail?.x ?? hx;
      const ty = bone.tail?.y ?? hy;
      const inf = isFiniteNum(bone.influence) && bone.influence > 0 ? bone.influence : 1;
      const dist = pointToSegmentDist(vt.x, vt.y, hx, hy, tx, ty);
      const raw = Math.max(0, 1 - dist / inf);
      const weight = raw * raw * (3 - 2 * raw);
      if (weight <= 0) continue;
      const rx = vt.x - hx;
      const ry = vt.y - hy;
      const cos = Math.cos(rot);
      const sin = Math.sin(rot);
      const rotX = hx + rx * cos - ry * sin + dx - vt.x;
      const rotY = hy + rx * sin + ry * cos + dy - vt.y;
      offX += rotX * weight;
      offY += rotY * weight;
    }
    return { x: vt.x + offX, y: vt.y + offY, u: vt.u, v: vt.v };
  });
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
  if (!isPlain(raw) || !Array.isArray(raw.layers)) {
    return {
      ok: true,
      empty: true,
      puppetId,
      rig: null,
      deformed: {},
      missing: [`puppet:${puppetId}`],
    };
  }
  const rig = clone(raw);
  const deformed = {};
  for (const layer of rig.layers) {
    if (layer?.id) deformed[layer.id] = computeDeformedVertices(rig, layer.id);
  }
  return { ok: true, empty: false, puppetId, rig, deformed, missing: [] };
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
    nextRig = nextPuppets[puppetId] ? clone(nextPuppets[puppetId]) : null;
    if (!nextRig) {
      return { ok: false, code: PUPPET_ERROR_CODES.PUPPET_NOT_FOUND, reason: `puppet_not_found:${puppetId}` };
    }
  }

  if (input.boneId !== undefined || input.pose !== undefined) {
    if (!validId(input.boneId) || !nextRig.bones?.some((b) => b && b.id === input.boneId)) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_BONE_ID, reason: `unknown_bone:${String(input.boneId)}` };
    }
    if (!isValidPoseObj(input.pose)) {
      return { ok: false, code: PUPPET_ERROR_CODES.INVALID_POSE, reason: 'invalid_pose_values' };
    }
    nextRig = applyBonePose(nextRig, input.boneId, input.pose);
  }

  if (isPlain(input.poses)) {
    for (const [bid, bp] of Object.entries(input.poses)) {
      if (!validId(bid) || !nextRig.bones?.some((b) => b && b.id === bid)) {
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
