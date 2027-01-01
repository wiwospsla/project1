// Pure deterministic closed-loop one-sentence intent orchestrator.
// Chains: parseIntent -> planIntentRun (read-only) -> applyIntentRun (targeted snapshots) -> undoIntentRun.
// Zero IO, zero clock, zero randomness, zero LLM/network calls, <= 140 cols per line.
// All outputs persist inside existing unified_studio_state.intentRuns (no new KV key).

import { USAGE_CATALOG } from './asset_classifier.mjs';
import { MODE_LAYERS, MODE_LAYER_SET } from './mode_composition.mjs';
import { timeSlots } from './subject_index.mjs';
import { planPipelineRun, applyPipelineRun, resolvePipelineRun } from './ai_pipeline.mjs';

export const INTENT_ORCHESTRATOR_PROVIDER_ID = 'intent_orchestrator';
export const INTENT_ORCHESTRATOR_SCHEMA = 'p1.intent_run.v1';
export const INTENT_PLAN_SCHEMA = 'p1.intent_plan.v1';
export const INTENT_ACTIONS = Object.freeze(['compose', 'stage', 'classify', 'bind']);
const INTENT_ACTION_SET = new Set(INTENT_ACTIONS);

export const INTENT_ERROR_CODES = Object.freeze({
  INVALID_TEXT: 'INVALID_TEXT',
  NEEDS_CLARIFY: 'NEEDS_CLARIFY',
  INVALID_PLAN: 'INVALID_PLAN',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validId = (id) => typeof id === 'string' && ID_RE.test(id);

const TIME_SLOT_KEYWORDS = Object.freeze([
  { slot: 'morning', keys: ['morning', 'dawn', 'sunrise', '清晨', '早晨', '黎明', '晨'] },
  { slot: 'afternoon', keys: ['afternoon', 'noon', 'midday', '午后', '下午', '正午', '中午'] },
  { slot: 'dusk', keys: ['dusk', 'sunset', 'evening', 'twilight', '黄昏', '傍晚', '日落', '暮'] },
  { slot: 'night', keys: ['night', 'midnight', '夜晚', '深夜', '月夜', '晚', '夜'] },
  { slot: 'default', keys: ['default', '默认'] },
]);

const ACTION_KEYWORDS = Object.freeze([
  { action: 'compose', keys: ['compose', '组合', '编排', '打包', '生成', '汇总', '拼装', '木偶', 'mode', '模式'] },
  { action: 'stage', keys: ['stage', '上台', '舞台', '演出', '排演', '出场'] },
  { action: 'classify', keys: ['classify', '分类', '归档', '整理', '坐标', '识别'] },
  { action: 'bind', keys: ['bind', '绑定', '关联', '挂载'] },
]);

const USAGE_EXTRA_KEYWORDS = Object.freeze({
  portrait: ['头像', '半身'],
  backdrop: ['bg', 'background', '图景'],
  bgm: ['music', 'audio', '音乐', '背景音'],
  sfx: ['sound'],
  memory: ['diary', 'letter', '日记', '信件'],
  timeline: ['cutscene', '演出'],
  stage: ['script', '剧本'],
});

const LAYER_KEYWORDS = Object.freeze({
  param: ['param', '参数', '数值'],
  asset: ['asset', '素材', '立绘', '背景'],
  memory: ['memory', '记忆', '日记'],
  relation: ['relation', '关系', '羁绊'],
  timeline: ['timeline', '时间轴', '配乐', '音效'],
  stage: ['stage', '舞台', '木偶', '剧本'],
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

function normalizeUsageMap(inputUsages) {
  const catalog = {};
  for (const [k, label] of Object.entries(USAGE_CATALOG)) {
    catalog[k] = [k.toLowerCase(), String(label).toLowerCase(), ...(USAGE_EXTRA_KEYWORDS[k] || [])];
  }
  if (!Array.isArray(inputUsages) || inputUsages.length === 0) return catalog;
  const filtered = {};
  for (const raw of inputUsages) {
    if (typeof raw === 'string') {
      const key = raw.trim();
      if (Object.hasOwn(catalog, key)) filtered[key] = catalog[key];
    } else if (isPlain(raw)) {
      const key = String(raw.usage ?? raw.id ?? raw.name ?? '').trim();
      if (!Object.hasOwn(catalog, key)) continue;
      const extra = [
        ...(Array.isArray(raw.keywords) ? raw.keywords : []),
        ...(Array.isArray(raw.keys) ? raw.keys : []),
      ].map((s) => String(s).trim().toLowerCase()).filter(Boolean);
      filtered[key] = [...new Set([...catalog[key], ...extra])];
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : catalog;
}

function normalizeSubjectList(subjects) {
  if (!Array.isArray(subjects)) return [];
  const out = [];
  const seen = new Set();
  for (const s of subjects) {
    if (!isPlain(s)) continue;
    const id = String(s.id || '').trim();
    if (!validId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      kind: String(s.kind || 'actor'),
      id,
      name: String(s.name || id).trim(),
    });
  }
  return out;
}

function collectSubjects(state, inputSubjects) {
  if (Array.isArray(inputSubjects)) return normalizeSubjectList(inputSubjects);
  const out = [];
  const actors = isPlain(state?.actors) ? state.actors : {};
  for (const [id, entry] of Object.entries(actors)) {
    if (validId(id)) out.push({ kind: 'actor', id, name: String(entry?.name || id).trim() });
  }
  const scenes = isPlain(state?.scenes) ? state.scenes : {};
  for (const [id, entry] of Object.entries(scenes)) {
    if (validId(id)) out.push({ kind: 'scene', id, name: String(entry?.name || id).trim() });
  }
  return out;
}

function matchSubject(lowerText, subjects) {
  const hits = [];
  for (const subj of subjects) {
    const nameLow = subj.name.toLowerCase();
    const idLow = subj.id.toLowerCase();
    const byName = Boolean(nameLow && lowerText.includes(nameLow));
    const byId = Boolean(idLow && lowerText.includes(idLow));
    if (byName || byId) {
      hits.push({
        kind: subj.kind,
        id: subj.id,
        name: subj.name,
        matchedBy: byName && byId ? 'name_and_id' : (byName ? 'name' : 'id'),
      });
    }
  }
  return hits;
}

function matchUsage(lowerText, usageMap) {
  for (const [usage, keys] of Object.entries(usageMap)) {
    for (const kw of keys) {
      if (kw && lowerText.includes(kw)) return usage;
    }
  }
  return null;
}

function matchTimeSlot(lowerText, allowedSlots) {
  const slotSet = new Set(Array.isArray(allowedSlots) && allowedSlots.length > 0 ? allowedSlots : timeSlots);
  for (const spec of TIME_SLOT_KEYWORDS) {
    if (!slotSet.has(spec.slot)) continue;
    for (const kw of spec.keys) {
      if (kw && lowerText.includes(kw)) return spec.slot;
    }
  }
  return null;
}

function matchLayer(lowerText, usage) {
  for (const layer of MODE_LAYERS) {
    const keys = LAYER_KEYWORDS[layer] || [];
    for (const kw of keys) {
      if (kw && lowerText.includes(kw)) return layer;
    }
  }
  if (usage === 'bgm' || usage === 'sfx' || usage === 'timeline') return 'timeline';
  if (usage === 'memory') return 'memory';
  if (usage === 'stage') return 'stage';
  if (usage === 'portrait' || usage === 'backdrop') return 'asset';
  return null;
}

function matchAction(lowerText) {
  for (const spec of ACTION_KEYWORDS) {
    for (const kw of spec.keys) {
      if (kw && lowerText.includes(kw)) return spec.action;
    }
  }
  return 'compose';
}

// Deterministic rule-based intent parser (zero LLM, zero network).
export function parseIntent(text, opts = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    return {
      ok: false,
      code: INTENT_ERROR_CODES.INVALID_TEXT,
      text: typeof text === 'string' ? text : '',
      intent: null,
      needsClarify: false,
      candidates: [],
      reasons: ['empty_or_invalid_text'],
    };
  }
  const cleanText = text.trim();
  const lowerText = cleanText.toLowerCase();
  const subjects = normalizeSubjectList(opts?.subjects);
  const usageMap = normalizeUsageMap(opts?.usages);
  const allowedSlots = Array.isArray(opts?.timeSlots) && opts.timeSlots.length > 0 ? opts.timeSlots : timeSlots;

  const hits = matchSubject(lowerText, subjects);
  const reasons = [];
  let subjectId = null;
  let needsClarify = false;
  let candidates = [];

  if (hits.length === 1) {
    subjectId = hits[0].id;
    reasons.push(`subject_matched:${hits[0].id}`);
  } else if (hits.length === 0) {
    needsClarify = true;
    reasons.push('no_subject_match');
  } else {
    needsClarify = true;
    candidates = hits;
    reasons.push('ambiguous_subject_match');
  }

  const usage = matchUsage(lowerText, usageMap);
  reasons.push(usage ? `usage_matched:${usage}` : 'usage_unspecified');

  const slot = matchTimeSlot(lowerText, allowedSlots);
  reasons.push(slot ? `slot_matched:${slot}` : 'slot_unspecified');

  const layer = matchLayer(lowerText, usage);
  if (layer && MODE_LAYER_SET.has(layer)) {
    reasons.push(`layer_inferred:${layer}`);
  }

  const rawAction = matchAction(lowerText);
  const action = INTENT_ACTION_SET.has(rawAction) ? rawAction : 'compose';
  reasons.push(`action:${action}`);

  return {
    ok: true,
    text: cleanText,
    intent: {
      subjectId,
      usage,
      slot,
      layer,
      action,
    },
    needsClarify,
    candidates,
    reasons,
  };
}

function enrichAssetsWithIntent(rawAssets, intent) {
  if (!Array.isArray(rawAssets)) return [];
  return rawAssets.map((item) => {
    if (!isPlain(item)) return item;
    const base = isPlain(item.asset) ? item : { asset: item, meta: isPlain(item.meta) ? item.meta : {} };
    const next = { ...base };
    if (intent.usage && next.usage === undefined) next.usage = intent.usage;
    if (intent.slot && next.time === undefined && next.at === undefined) {
      next.time = { slot: intent.slot, from: null, to: null };
    }
    if (intent.layer && next.layer === undefined) next.layer = intent.layer;
    return next;
  });
}

// Read-only intent planning: parses text, refuses when needsClarify, never mutates state.
export function planIntentRun(state, input = {}) {
  if (!isPlain(input)) {
    return {
      ok: false,
      code: INTENT_ERROR_CODES.INVALID_TEXT,
      intent: null,
      needsClarify: false,
      candidates: [],
      reasons: ['input_must_be_object'],
    };
  }
  const subjects = collectSubjects(state, input.subjects);
  const parsed = parseIntent(input.text, {
    subjects,
    usages: input.usages,
    timeSlots: input.timeSlots,
  });
  if (!parsed.ok) return parsed;

  if (parsed.needsClarify || !parsed.intent.subjectId) {
    return {
      ok: false,
      code: INTENT_ERROR_CODES.NEEDS_CLARIFY,
      text: parsed.text,
      intent: parsed.intent,
      needsClarify: true,
      candidates: parsed.candidates,
      reasons: parsed.reasons,
      steps: null,
      preview: null,
    };
  }

  const rawAssets = Array.isArray(input.assets) ? input.assets : (Array.isArray(input.items) ? input.items : []);
  const enrichedAssets = enrichAssetsWithIntent(rawAssets, parsed.intent);

  const pipePlan = planPipelineRun(state, {
    subjectId: parsed.intent.subjectId,
    subjects,
    assets: enrichedAssets,
    usages: input.usages,
    puppetId: input.puppetId,
    modeId: input.modeId,
    at: input.at,
  });
  if (!pipePlan.ok) {
    return {
      ok: false,
      code: pipePlan.code,
      text: parsed.text,
      intent: parsed.intent,
      needsClarify: false,
      candidates: [],
      reasons: [...parsed.reasons, pipePlan.reason || pipePlan.code],
      steps: null,
      preview: null,
    };
  }

  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const inputDigest = hashText(stableStringify({
    text: parsed.text,
    intent: parsed.intent,
    pipelineDigest: pipePlan.plan.inputDigest,
  }));
  const planBody = {
    schema: INTENT_PLAN_SCHEMA,
    text: parsed.text,
    intent: parsed.intent,
    baseRev,
    inputDigest,
    pipelinePlan: pipePlan.plan,
  };
  const planId = `int_${hashText(stableStringify(planBody))}`;
  const fullPlan = { ...planBody, planId };

  return {
    ok: true,
    planId,
    plan: fullPlan,
    text: parsed.text,
    intent: parsed.intent,
    needsClarify: false,
    candidates: [],
    reasons: parsed.reasons,
    steps: pipePlan.steps,
    preview: {
      ...pipePlan.preview,
      intent: parsed.intent,
    },
  };
}

function captureSliceDelta(prevMap, nextMap) {
  const prev = isPlain(prevMap) ? prevMap : {};
  const next = isPlain(nextMap) ? nextMap : {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  const before = {};
  const after = {};
  for (const key of keys) {
    const hasPrev = Object.hasOwn(prev, key);
    const hasNext = Object.hasOwn(next, key);
    const pJson = hasPrev ? stableStringify(prev[key]) : null;
    const nJson = hasNext ? stableStringify(next[key]) : null;
    if (pJson !== nJson) {
      before[key] = hasPrev ? clone(prev[key]) : null;
      after[key] = hasNext ? clone(next[key]) : null;
    }
  }
  return { before, after };
}

function restoreSliceDelta(currentMap, beforeDelta) {
  const next = isPlain(currentMap) ? clone(currentMap) : {};
  if (!isPlain(beforeDelta)) return next;
  for (const [key, prevVal] of Object.entries(beforeDelta)) {
    if (prevVal === null || prevVal === undefined) {
      delete next[key];
    } else {
      next[key] = clone(prevVal);
    }
  }
  return next;
}

// Idempotent apply across assetCoordinates, modes, puppets with targeted before/after snapshots.
export function applyIntentRun(state, planEnvelope, opts = {}) {
  const plan = planEnvelope?.plan || planEnvelope;
  const commandId = opts?.commandId;
  if (!isPlain(plan) || !validId(commandId)) {
    return { ok: false, code: INTENT_ERROR_CODES.INVALID_COMMAND };
  }
  if (plan.needsClarify === true || !plan.planId || !isPlain(plan.pipelinePlan)) {
    return { ok: false, code: INTENT_ERROR_CODES.INVALID_PLAN };
  }

  const runs = isPlain(state?.intentRuns) ? state.intentRuns : {};
  const prior = runs[commandId];
  if (prior) {
    const samePlan = prior.planId === plan.planId && prior.commandId === commandId;
    const sameDigest = Boolean(prior.inputDigest && plan.inputDigest && prior.inputDigest === plan.inputDigest);
    if (samePlan || sameDigest) {
      return { ok: true, replayed: true, state, receipt: clone(prior.receipt) };
    }
    return { ok: false, code: INTENT_ERROR_CODES.COMMAND_CONFLICT, commandId, planId: plan.planId };
  }

  const pipeRes = applyPipelineRun(state, plan.pipelinePlan, { commandId: `${commandId}:pipe` });
  if (!pipeRes.ok) {
    return { ok: false, code: pipeRes.code || INTENT_ERROR_CODES.INVALID_PLAN, detail: pipeRes };
  }

  const appliedState = pipeRes.state;
  const coordsDelta = captureSliceDelta(state?.assetCoordinates, appliedState?.assetCoordinates);
  const modesDelta = captureSliceDelta(state?.modes, appliedState?.modes);
  const puppetsDelta = captureSliceDelta(state?.puppets, appliedState?.puppets);
  const coordReceiptsDelta = captureSliceDelta(
    state?.assetCoordinateReceipts,
    appliedState?.assetCoordinateReceipts,
  );
  const modeReceiptsDelta = captureSliceDelta(state?.modeReceipts, appliedState?.modeReceipts);
  const puppetReceiptsDelta = captureSliceDelta(state?.puppetReceipts, appliedState?.puppetReceipts);
  const pipelineReceiptsDelta = captureSliceDelta(state?.pipelineReceipts, appliedState?.pipelineReceipts);

  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: plan.planId,
    ...(plan.inputDigest ? { inputDigest: plan.inputDigest } : {}),
    targetVersion: baseRev + 1,
    providerId: INTENT_ORCHESTRATOR_PROVIDER_ID,
    intent: clone(plan.intent),
    steps: clone(pipeRes.receipt.steps),
    changed: {
      assetCoordinates: Object.keys(coordsDelta.after),
      modes: Object.keys(modesDelta.after),
      puppets: Object.keys(puppetsDelta.after),
    },
    undoable: true,
    committed: true,
  };

  const runRecord = {
    schema: INTENT_ORCHESTRATOR_SCHEMA,
    commandId,
    planId: plan.planId,
    inputDigest: plan.inputDigest || null,
    at: opts?.at ?? null,
    text: plan.text || '',
    intent: clone(plan.intent),
    before: {
      assetCoordinates: coordsDelta.before,
      modes: modesDelta.before,
      puppets: puppetsDelta.before,
      assetCoordinateReceipts: coordReceiptsDelta.before,
      modeReceipts: modeReceiptsDelta.before,
      puppetReceipts: puppetReceiptsDelta.before,
      pipelineReceipts: pipelineReceiptsDelta.before,
    },
    after: {
      assetCoordinates: coordsDelta.after,
      modes: modesDelta.after,
      puppets: puppetsDelta.after,
      assetCoordinateReceipts: coordReceiptsDelta.after,
      modeReceipts: modeReceiptsDelta.after,
      puppetReceipts: puppetReceiptsDelta.after,
      pipelineReceipts: pipelineReceiptsDelta.after,
    },
    receipt,
  };

  const nextState = {
    ...appliedState,
    intentRuns: { ...runs, [commandId]: runRecord },
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}

// One-click exact undo restoring only keys recorded in intentRuns[commandId].before.
export function undoIntentRun(state, opts = {}) {
  const commandId = opts?.commandId;
  if (!validId(commandId)) {
    return { ok: false, code: INTENT_ERROR_CODES.INVALID_COMMAND };
  }
  const runs = isPlain(state?.intentRuns) ? state.intentRuns : {};
  const record = runs[commandId];
  if (!record || !isPlain(record.before)) {
    return { ok: false, code: INTENT_ERROR_CODES.RUN_NOT_FOUND, commandId };
  }

  const nextCoords = restoreSliceDelta(state?.assetCoordinates, record.before.assetCoordinates);
  const nextModes = restoreSliceDelta(state?.modes, record.before.modes);
  const nextPuppets = restoreSliceDelta(state?.puppets, record.before.puppets);
  const nextCoordReceipts = restoreSliceDelta(
    state?.assetCoordinateReceipts,
    record.before.assetCoordinateReceipts,
  );
  const nextModeReceipts = restoreSliceDelta(state?.modeReceipts, record.before.modeReceipts);
  const nextPuppetReceipts = restoreSliceDelta(state?.puppetReceipts, record.before.puppetReceipts);
  const nextPipelineReceipts = restoreSliceDelta(state?.pipelineReceipts, record.before.pipelineReceipts);

  const nextRuns = { ...runs };
  delete nextRuns[commandId];

  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: record.planId,
    providerId: INTENT_ORCHESTRATOR_PROVIDER_ID,
    action: 'undo',
    restored: {
      assetCoordinates: Object.keys(record.before.assetCoordinates || {}),
      modes: Object.keys(record.before.modes || {}),
      puppets: Object.keys(record.before.puppets || {}),
    },
    undone: true,
    committed: true,
  };

  const nextState = {
    ...state,
    assetCoordinates: nextCoords,
    modes: nextModes,
    puppets: nextPuppets,
    assetCoordinateReceipts: nextCoordReceipts,
    modeReceipts: nextModeReceipts,
    puppetReceipts: nextPuppetReceipts,
    pipelineReceipts: nextPipelineReceipts,
    intentRuns: nextRuns,
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}

// Read-only summary of one intent run (intent, three-step receipt, undoable flag).
export function resolveIntentRun(state, query = {}) {
  const commandId = typeof query?.commandId === 'string' ? query.commandId.trim() : '';
  const runs = isPlain(state?.intentRuns) ? state.intentRuns : {};
  if (!commandId) {
    return {
      ok: true,
      commandId: null,
      exists: false,
      undoable: false,
      runIds: Object.keys(runs).sort(),
    };
  }
  const record = runs[commandId];
  if (!record) {
    return {
      ok: false,
      code: INTENT_ERROR_CODES.RUN_NOT_FOUND,
      commandId,
      exists: false,
      undoable: false,
    };
  }
  const subjectId = record.intent?.subjectId || '';
  const summary = subjectId ? resolvePipelineRun(state, { subjectId }) : null;
  return {
    ok: true,
    commandId,
    exists: true,
    planId: record.planId,
    text: record.text || '',
    intent: clone(record.intent),
    steps: clone(record.receipt?.steps || []),
    receipt: clone(record.receipt || null),
    undoable: true,
    ...(summary ? { resolved: summary } : {}),
  };
}
