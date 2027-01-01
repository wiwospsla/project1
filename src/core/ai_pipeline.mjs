// Pure deterministic AI asset pipeline orchestrator.
// Chains: (2/3) asset_classifier -> (4) mode_composition -> (5) puppet_rig.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// All outputs persist inside existing unified_studio_state (no new KV key).

import {
  planAssetClassification,
  applyAssetClassification,
  resolveAssetCoordinates,
  coordinatesToModeOps,
} from './asset_classifier.mjs';
import {
  planModeComposition,
  applyModeComposition,
  resolveModeContext,
} from './mode_composition.mjs';
import {
  createRigFromTwoImages,
  planPuppetRig,
  applyPuppetRig,
  resolvePuppetRig,
} from './puppet_rig.mjs';

export const AI_PIPELINE_PROVIDER_ID = 'ai_pipeline';
export const AI_PIPELINE_SCHEMA = 'p1.ai_pipeline.v1';

export const AI_PIPELINE_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_PIPELINE_INPUT',
  SUBJECT_NOT_FOUND: 'SUBJECT_NOT_FOUND',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg)$/i;
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validId = (id) => typeof id === 'string' && ID_RE.test(id);

const USAGE_PRIORITY = Object.freeze({
  portrait: 0,
  sprite: 1,
  backdrop: 2,
  stage: 3,
  default: 4,
});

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

function collectSubjects(state, inputSubjects) {
  if (Array.isArray(inputSubjects)) {
    return inputSubjects
      .filter((s) => isPlain(s) && validId(String(s.id || '')))
      .map((s) => ({
        kind: String(s.kind || 'actor'),
        id: String(s.id),
        name: String(s.name || s.id),
      }));
  }
  const out = [];
  const actors = isPlain(state?.actors) ? state.actors : {};
  for (const [id, entry] of Object.entries(actors)) {
    if (validId(id)) out.push({ kind: 'actor', id, name: String(entry?.name || id) });
  }
  const scenes = isPlain(state?.scenes) ? state.scenes : {};
  for (const [id, entry] of Object.entries(scenes)) {
    if (validId(id)) out.push({ kind: 'scene', id, name: String(entry?.name || id) });
  }
  return out;
}

function isImageCoord(entry) {
  if (!isPlain(entry)) return false;
  if (entry.facts?.kind === 'image') return true;
  const mime = String(entry.facts?.facts?.mime || '').trim().toLowerCase();
  if (mime.startsWith('image/')) return true;
  const filename = String(entry.filename || '');
  return IMAGE_EXT_RE.test(filename);
}

function usageRank(usage) {
  if (typeof usage === 'string' && Object.hasOwn(USAGE_PRIORITY, usage)) {
    return USAGE_PRIORITY[usage];
  }
  return 5;
}

function sizeFromCoord(entry) {
  const w = entry?.facts?.facts?.width;
  const h = entry?.facts?.facts?.height;
  if (typeof w === 'number' && Number.isFinite(w) && w > 0
    && typeof h === 'number' && Number.isFinite(h) && h > 0) {
    return { width: w, height: h };
  }
  return { width: 256, height: 256 };
}

function defaultModeId(subjectId) {
  return `m_pipe_${subjectId}`;
}

function normalizeAssetItems(rawAssets) {
  if (!Array.isArray(rawAssets)) return [];
  return rawAssets.map((item) => {
    if (!isPlain(item)) return item;
    if (isPlain(item.asset)) return item;
    const { meta, ...rest } = item;
    return { asset: rest, meta: isPlain(meta) ? meta : {} };
  });
}

// Plan all three pipeline stages without mutating state.
export function planPipelineRun(state, input = {}) {
  if (!isPlain(input)) {
    return { ok: false, code: AI_PIPELINE_ERROR_CODES.INVALID_INPUT, reason: 'input_must_be_object', blockers: ['invalid_input'] };
  }
  const subjectId = typeof input.subjectId === 'string' ? input.subjectId.trim() : '';
  if (!validId(subjectId)) {
    return {
      ok: false,
      code: AI_PIPELINE_ERROR_CODES.SUBJECT_NOT_FOUND,
      subjectId: subjectId || null,
      reason: 'invalid_or_missing_subject_id',
      blockers: ['subject_not_found'],
    };
  }
  const subjects = collectSubjects(state, input.subjects);
  const targetSubject = subjects.find((s) => s.id === subjectId);
  if (!targetSubject) {
    return {
      ok: false,
      code: AI_PIPELINE_ERROR_CODES.SUBJECT_NOT_FOUND,
      subjectId,
      reason: `subject_not_found:${subjectId}`,
      blockers: ['subject_not_found'],
    };
  }
  const rawAssets = Array.isArray(input.assets) ? input.assets : (Array.isArray(input.items) ? input.items : []);
  if (rawAssets.length === 0) {
    return {
      ok: false,
      code: AI_PIPELINE_ERROR_CODES.INVALID_INPUT,
      subjectId,
      reason: 'no_assets_provided',
      blockers: ['no_assets'],
    };
  }

  const items = normalizeAssetItems(rawAssets);
  const puppetId = validId(input.puppetId) ? input.puppetId.trim() : subjectId;
  const modeId = validId(input.modeId) ? input.modeId.trim() : defaultModeId(subjectId);

  // Stage 2/3: classify asset coordinates
  const coordPlan = planAssetClassification(state, {
    items,
    subjects,
    usages: input.usages,
    at: input.at,
  });
  if (!coordPlan.ok) {
    return { ok: false, step: 'coordinates', ...coordPlan, blockers: [coordPlan.code] };
  }
  const stateAfterCoords = {
    ...state,
    assetCoordinates: coordPlan.plan.nextCoordinates,
  };

  // Stage 4: project confirmed (non-needsReview) coordinates of this subject into a Mode
  const allCoords = coordPlan.plan.nextCoordinates;
  const subjectConfirmed = {};
  let subjectCoordCount = 0;
  let needsReviewCount = 0;
  for (const [assetId, entry] of Object.entries(allCoords)) {
    if (!isPlain(entry)) continue;
    if (entry.needsReview === true) {
      needsReviewCount += 1;
      continue;
    }
    if (entry.subject?.id === subjectId) {
      subjectConfirmed[assetId] = entry;
      subjectCoordCount += 1;
    }
  }
  const modeOps = coordinatesToModeOps(
    { assetCoordinates: subjectConfirmed },
    { modeId, label: `${targetSubject.name} 素材层`, includeReview: false },
  );
  const modeLayerCount = modeOps[0]?.mode?.layers?.length || 0;
  const modePlan = planModeComposition(stateAfterCoords, {
    ops: modeOps,
    rootId: modeId,
    subjectId,
    at: input.at,
  });
  if (!modePlan.ok) {
    return { ok: false, step: 'modes', ...modePlan, blockers: [modePlan.code] };
  }
  const stateAfterModes = {
    ...stateAfterCoords,
    modes: modePlan.plan.nextModes,
  };

  // Stage 5: pick top two image assets for this subject -> puppet rig
  const imageCandidates = Object.values(subjectConfirmed)
    .filter(isImageCoord)
    .sort((a, b) => (usageRank(a.usage) - usageRank(b.usage)) || a.assetId.localeCompare(b.assetId));

  let puppetStep;
  let puppetPlanBody;
  if (imageCandidates.length < 2) {
    puppetStep = {
      ok: true,
      skipped: true,
      reason: 'insufficient_images',
      imageCount: imageCandidates.length,
      puppetId,
    };
    puppetPlanBody = { skipped: true, reason: 'insufficient_images', imageCount: imageCandidates.length, puppetId };
  } else {
    const baseImg = imageCandidates[0];
    const topImg = imageCandidates[1];
    const baseRef = baseImg.url || baseImg.assetId;
    const topRef = topImg.url || topImg.assetId;
    const baseSize = sizeFromCoord(baseImg);
    const topSize = sizeFromCoord(topImg);
    const rig = createRigFromTwoImages({ puppetId, baseRef, topRef, baseSize, topSize });
    const puppetPlan = planPuppetRig(stateAfterModes, {
      op: 'create',
      puppetId,
      baseRef,
      topRef,
      baseSize,
      topSize,
    });
    if (!puppetPlan.ok) {
      return { ok: false, step: 'puppet', ...puppetPlan, blockers: [puppetPlan.code] };
    }
    puppetStep = {
      ok: true,
      skipped: false,
      planId: puppetPlan.planId,
      puppetId,
      baseRef,
      topRef,
      layerCount: Array.isArray(rig?.skeleton?.slots) ? rig.skeleton.slots.length : 0,
      boneCount: Array.isArray(rig?.skeleton?.bones) ? rig.skeleton.bones.length : 0,
      preview: puppetPlan.preview,
    };
    puppetPlanBody = puppetPlan.plan;
  }

  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const inputDigest = hashText(stableStringify({
    subjectId,
    modeId,
    puppetId,
    coordsDigest: coordPlan.plan.inputDigest,
    modesDigest: modePlan.plan.inputDigest,
    puppetDigest: puppetPlanBody.skipped ? 'skipped' : puppetPlanBody.inputDigest,
  }));
  const planBody = {
    schema: AI_PIPELINE_SCHEMA,
    subjectId,
    modeId,
    puppetId,
    baseRev,
    inputDigest,
    steps: {
      coordinates: coordPlan.plan,
      modes: modePlan.plan,
      puppet: puppetPlanBody,
    },
  };
  const planId = `pipe_${hashText(stableStringify(planBody))}`;
  const fullPlan = { ...planBody, planId };

  return {
    ok: true,
    planId,
    plan: fullPlan,
    steps: {
      coordinates: {
        ok: true,
        planId: coordPlan.planId,
        changedIds: coordPlan.changedIds,
        preview: coordPlan.preview,
      },
      modes: {
        ok: true,
        planId: modePlan.planId,
        changedIds: modePlan.changedIds,
        modeId,
        layerCount: modeLayerCount,
        preview: modePlan.preview,
      },
      puppet: puppetStep,
    },
    preview: {
      subjectId,
      coordinateCount: subjectCoordCount,
      needsReviewCount,
      modeId,
      puppetId: puppetStep.skipped ? null : puppetId,
      layers: modeLayerCount,
    },
    blockers: [],
  };
}

// Idempotent apply across coordinates -> modes -> puppet using derived commandIds.
export function applyPipelineRun(state, planEnvelope, opts = {}) {
  const plan = planEnvelope?.plan || planEnvelope;
  const commandId = opts?.commandId;
  if (!plan?.planId || !isPlain(plan.steps) || !validId(commandId)) {
    return { ok: false, code: AI_PIPELINE_ERROR_CODES.INVALID_COMMAND };
  }
  const receipts = isPlain(state?.pipelineReceipts) ? state.pipelineReceipts : {};
  const prior = receipts[commandId];
  if (prior) {
    const samePlan = prior.planId === plan.planId && prior.commandId === commandId;
    const sameDigest = Boolean(prior.inputDigest && plan.inputDigest && prior.inputDigest === plan.inputDigest);
    if (samePlan || sameDigest) {
      return { ok: true, replayed: true, state, receipt: clone(prior) };
    }
    return { ok: false, code: AI_PIPELINE_ERROR_CODES.COMMAND_CONFLICT, commandId, planId: plan.planId };
  }

  let cur = state;
  const stepReceipts = [];

  const coordsRes = applyAssetClassification(cur, plan.steps.coordinates, {
    commandId: `${commandId}:coords`,
  });
  if (!coordsRes.ok) return { ok: false, step: 'coordinates', ...coordsRes };
  cur = coordsRes.state;
  stepReceipts.push({ step: 'coordinates', replayed: coordsRes.replayed, receipt: coordsRes.receipt });

  const modesRes = applyModeComposition(cur, plan.steps.modes, {
    commandId: `${commandId}:modes`,
  });
  if (!modesRes.ok) return { ok: false, step: 'modes', ...modesRes };
  cur = modesRes.state;
  stepReceipts.push({ step: 'modes', replayed: modesRes.replayed, receipt: modesRes.receipt });

  if (plan.steps.puppet?.skipped === true) {
    stepReceipts.push({
      step: 'puppet',
      skipped: true,
      reason: plan.steps.puppet.reason || 'insufficient_images',
    });
  } else {
    const puppetRes = applyPuppetRig(cur, plan.steps.puppet, {
      commandId: `${commandId}:puppet`,
    });
    if (!puppetRes.ok) return { ok: false, step: 'puppet', ...puppetRes };
    cur = puppetRes.state;
    stepReceipts.push({ step: 'puppet', replayed: puppetRes.replayed, receipt: puppetRes.receipt });
  }

  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: plan.planId,
    ...(plan.inputDigest ? { inputDigest: plan.inputDigest } : {}),
    targetVersion: baseRev + 1,
    providerId: AI_PIPELINE_PROVIDER_ID,
    steps: stepReceipts,
    committed: true,
  };
  const nextState = {
    ...cur,
    pipelineReceipts: { ...receipts, [commandId]: receipt },
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}

// Pure read-only summary of persisted coordinates, Mode, and puppet for a subject.
export function resolvePipelineRun(state, query = {}) {
  const q = isPlain(query) ? query : {};
  const subjectId = typeof q.subjectId === 'string' ? q.subjectId.trim() : '';
  const puppetId = typeof q.puppetId === 'string' && q.puppetId.trim() ? q.puppetId.trim() : subjectId;
  const modeId = validId(q.modeId) ? q.modeId.trim() : (subjectId ? defaultModeId(subjectId) : '');

  const coordQuery = subjectId ? { subjectId, includeReview: true } : { includeReview: true };
  const coordRes = resolveAssetCoordinates(state, coordQuery);
  const confirmed = coordRes.ok ? coordRes.matched.filter((c) => !c.needsReview) : [];
  const needsReview = coordRes.ok ? coordRes.matched.filter((c) => c.needsReview) : [];

  const modesMap = isPlain(state?.modes) ? state.modes : {};
  const hasMode = Boolean(modeId && modesMap[modeId]);
  const modeRes = hasMode
    ? resolveModeContext(state, { rootId: modeId, subjectId: subjectId || undefined })
    : { ok: true, empty: true, rootId: modeId || null, path: [], activeLayers: [], missing: modeId ? [modeId] : [] };

  const puppetRes = puppetId
    ? resolvePuppetRig(state, { puppetId })
    : { ok: true, empty: true, puppetId: '', rig: null, deformed: {}, missing: ['puppetId'] };

  return {
    ok: true,
    subjectId: subjectId || null,
    puppetId: puppetId || null,
    modeId: modeId || null,
    coordinates: {
      total: coordRes.ok ? coordRes.total : 0,
      matchedCount: coordRes.ok ? coordRes.matched.length : 0,
      confirmedCount: confirmed.length,
      needsReviewCount: needsReview.length,
      items: coordRes.ok ? coordRes.matched : [],
    },
    mode: {
      exists: hasMode,
      modeId: modeId || null,
      layerCount: modeRes.activeLayers?.length || 0,
      activeLayers: modeRes.activeLayers || [],
      path: modeRes.path || [],
    },
    puppet: {
      exists: !puppetRes.empty,
      puppetId: puppetRes.puppetId || null,
      layerCount: Array.isArray(puppetRes.rig?.skeleton?.slots) ? puppetRes.rig.skeleton.slots.length : 0,
      boneCount: Array.isArray(puppetRes.rig?.skeleton?.bones) ? puppetRes.rig.skeleton.bones.length : 0,
      rig: puppetRes.rig || null,
    },
  };
}
