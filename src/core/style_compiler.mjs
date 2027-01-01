// src/core/style_compiler.mjs - Pure deterministic StylePack compiler -> p1.style_effect.v1.
// Translates ordered enabled style pack selections into verifiable decision weights,
// structured prompt instructions, constrained render parameters, and affectedOutputs.
// Pure zero-dependency ESM: zero IO, zero clock, zero randomness, <= 140 cols.
import { createHash } from 'node:crypto';
import {
  DIRECTOR_MOTIONS,
  DIRECTOR_SUBTITLE_MODES,
  DIRECTOR_TRANSITIONS,
} from './direction.mjs';

export const STYLE_EFFECT_SCHEMA = 'p1.style_effect.v1';
export const STYLE_EFFECT_VERSION = 1;
export const STYLE_COMPILER_REV = 'p1-style-compiler-v1';

export const STYLE_PALETTES = Object.freeze([
  'neutral',
  'warm_dusk',
  'cool_mist',
  'ink_paper',
  'high_contrast',
]);

export const STYLE_CAMERA_BIASES = Object.freeze([
  'balanced',
  'wide',
  'medium',
  'close',
  'portrait',
  'panel',
]);

export const STYLE_EDITORIAL_LAYOUTS = Object.freeze([
  'standard',
  'compact',
  'spacious',
  'split',
]);

export const STYLE_OUTPUT_CHANNELS = Object.freeze([
  'decision',
  'prompt',
  'render',
  'editorial',
]);

const VALID_TRANSITIONS = new Set(DIRECTOR_TRANSITIONS);
const VALID_MOTIONS = new Set(DIRECTOR_MOTIONS);
const VALID_SUBTITLE_MODES = new Set(DIRECTOR_SUBTITLE_MODES);
const VALID_PALETTES = new Set(STYLE_PALETTES);
const VALID_CAMERA_BIASES = new Set(STYLE_CAMERA_BIASES);
const VALID_EDITORIAL_LAYOUTS = new Set(STYLE_EDITORIAL_LAYOUTS);
const VALID_DOMAINS = new Set(['narrative', 'persona', 'visual', 'editorial']);
const VALID_STYLES = new Set(['auto', 'subtle', 'direct', 'echo']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

export function canonicalJson(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined && !FORBIDDEN_KEYS.has(k)) out[k] = v[k];
    }
    return out;
  });
}

export function computeStyleHash(value) {
  const raw = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(raw).digest('hex');
}

function fail(code, message, extra = {}) {
  return {
    ok: false,
    code,
    message,
    schema: STYLE_EFFECT_SCHEMA,
    compilerRev: STYLE_COMPILER_REV,
    ...extra,
  };
}

export function createDefaultStyleEffect() {
  const decision = {
    preferredStyle: 'auto',
    pacingDensity: 0.5,
    dialogueRatio: 0.5,
    detailFocusWeight: 0.5,
    restraintBias: 0.5,
    suspenseBias: 0.3,
    candidateWeights: {
      subtle: 1,
      direct: 1,
      echo: 1,
      actionBeat: 1,
      dialogueBeat: 1,
      detailBeat: 1,
    },
    tagBoosts: {},
  };
  const prompt = [];
  const render = {
    transition: 'fade',
    motion: 'none',
    subtitleMode: 'fade',
    palette: 'neutral',
    cameraBias: 'balanced',
    shotRate: 5,
    editorialLayout: 'standard',
  };
  const affectedOutputs = [];
  return { decision, prompt, render, affectedOutputs };
}

function indexPacks(packs) {
  const map = new Map();
  if (packs instanceof Map) {
    for (const [key, pack] of packs.entries()) {
      if (!isRecord(pack)) continue;
      const id = String(pack.id || key || '').trim();
      if (id && !FORBIDDEN_KEYS.has(id)) map.set(id, pack);
    }
    return map;
  }
  if (Array.isArray(packs)) {
    for (const pack of packs) {
      if (!isRecord(pack)) continue;
      const id = String(pack.id || '').trim();
      if (id && !FORBIDDEN_KEYS.has(id)) map.set(id, pack);
    }
    return map;
  }
  if (isRecord(packs)) {
    for (const [key, pack] of Object.entries(packs)) {
      if (!isRecord(pack) || FORBIDDEN_KEYS.has(key)) continue;
      const id = String(pack.id || key).trim();
      if (id && !FORBIDDEN_KEYS.has(id)) map.set(id, pack);
    }
  }
  return map;
}

function normalizeParamDefs(pack) {
  const raw = pack?.params;
  if (Array.isArray(raw)) {
    const out = {};
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const key = String(item.key || item.id || '').trim();
      if (key && !FORBIDDEN_KEYS.has(key)) out[key] = item;
    }
    return out;
  }
  if (isRecord(raw)) {
    const out = {};
    for (const [key, item] of Object.entries(raw)) {
      if (!key || FORBIDDEN_KEYS.has(key) || !isRecord(item)) continue;
      out[key] = item;
    }
    return out;
  }
  return {};
}

function resolveParamValue(paramKey, def, rawValue, packId) {
  const hasRaw = rawValue !== undefined && rawValue !== null;
  const val = hasRaw ? rawValue : def.default;
  if (val === undefined || val === null) return { ok: true, skipped: true, value: undefined };

  const type = String(def.type || def.kind || '').trim();
  if (type === 'number') {
    if (!isFiniteNum(val)) {
      return fail('STYLE_PARAM_INVALID', `参数 ${packId}.${paramKey} 必须是有限数值`, { param: `${packId}.${paramKey}` });
    }
    const min = isFiniteNum(def.min) ? def.min : 0;
    const max = isFiniteNum(def.max) ? def.max : 1;
    if (val < min || val > max) {
      return fail(
        'STYLE_PARAM_OUT_OF_RANGE',
        `参数 ${packId}.${paramKey} 超出范围 [${min}, ${max}]`,
        { param: `${packId}.${paramKey}`, value: val, min, max },
      );
    }
    return { ok: true, value: round4(val), type: 'number' };
  }
  if (type === 'boolean') {
    if (typeof val !== 'boolean') {
      return fail('STYLE_PARAM_INVALID', `参数 ${packId}.${paramKey} 必须是布尔值`, { param: `${packId}.${paramKey}` });
    }
    return { ok: true, value: val, type: 'boolean' };
  }
  if (type === 'enum' || type === 'select') {
    const options = Array.isArray(def.options)
      ? def.options.map((o) => (isRecord(o) ? o.value : o))
      : [];
    if (typeof val !== 'string' || !val.trim()) {
      return fail('STYLE_PARAM_INVALID', `参数 ${packId}.${paramKey} 必须是非空枚举字符串`, { param: `${packId}.${paramKey}` });
    }
    if (options.length > 0 && !options.includes(val)) {
      return fail(
        'STYLE_PARAM_INVALID',
        `参数 ${packId}.${paramKey} 取值 "${val}" 不在合法选项内`,
        { param: `${packId}.${paramKey}`, value: val, options },
      );
    }
    return { ok: true, value: val, type };
  }
  return fail(
    'STYLE_PARAM_TYPE_UNSUPPORTED',
    `参数 ${packId}.${paramKey} 类型 "${type || 'unknown'}" 不受支持（禁止自由文本参数）`,
    { param: `${packId}.${paramKey}` },
  );
}

function validateRenderValue(field, value, packId) {
  if (field === 'transition' && !VALID_TRANSITIONS.has(value)) {
    return fail(
      'STYLE_INVALID_TRANSITION',
      `风格包 ${packId} 的转场值 "${value}" 非法，仅允许 ${DIRECTOR_TRANSITIONS.join('|')}`,
      { field, value, allowed: [...DIRECTOR_TRANSITIONS] },
    );
  }
  if (field === 'motion' && !VALID_MOTIONS.has(value)) {
    return fail(
      'STYLE_INVALID_MOTION',
      `风格包 ${packId} 的运动值 "${value}" 非法，仅允许 ${DIRECTOR_MOTIONS.join('|')}`,
      { field, value, allowed: [...DIRECTOR_MOTIONS] },
    );
  }
  if (field === 'subtitleMode' && !VALID_SUBTITLE_MODES.has(value)) {
    return fail(
      'STYLE_INVALID_SUBTITLE_MODE',
      `风格包 ${packId} 的字幕模式 "${value}" 非法，仅允许 ${DIRECTOR_SUBTITLE_MODES.join('|')}`,
      { field, value, allowed: [...DIRECTOR_SUBTITLE_MODES] },
    );
  }
  if (field === 'palette' && !VALID_PALETTES.has(value)) {
    return fail(
      'STYLE_INVALID_PALETTE',
      `风格包 ${packId} 的配色方案 "${value}" 非法，仅允许 ${STYLE_PALETTES.join('|')}`,
      { field, value, allowed: [...STYLE_PALETTES] },
    );
  }
  if (field === 'cameraBias' && !VALID_CAMERA_BIASES.has(value)) {
    return fail(
      'STYLE_INVALID_CAMERA_BIAS',
      `风格包 ${packId} 的镜头倾向 "${value}" 非法，仅允许 ${STYLE_CAMERA_BIASES.join('|')}`,
      { field, value, allowed: [...STYLE_CAMERA_BIASES] },
    );
  }
  if (field === 'editorialLayout' && !VALID_EDITORIAL_LAYOUTS.has(value)) {
    return fail(
      'STYLE_INVALID_EDITORIAL_LAYOUT',
      `风格包 ${packId} 的版式 "${value}" 非法，仅允许 ${STYLE_EDITORIAL_LAYOUTS.join('|')}`,
      { field, value, allowed: [...STYLE_EDITORIAL_LAYOUTS] },
    );
  }
  if (field === 'shotRate' && (!isFiniteNum(value) || value < 1 || value > 20)) {
    return fail(
      'STYLE_INVALID_SHOT_RATE',
      `风格包 ${packId} 的镜头速率 ${value} 非法，必须位于 [1, 20]`,
      { field, value },
    );
  }
  return { ok: true };
}

function applyRenderPatch(render, patch, packId, touchedOutputs) {
  if (!isRecord(patch)) return { ok: true };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined || FORBIDDEN_KEYS.has(field)) continue;
    if (!Object.hasOwn(render, field)) {
      return fail(
        'STYLE_RENDER_FIELD_UNSUPPORTED',
        `风格包 ${packId} 输出了未知渲染字段 "${field}"`,
        { field, packId },
      );
    }
    const check = validateRenderValue(field, value, packId);
    if (!check.ok) return check;
    render[field] = value;
    touchedOutputs.add(field === 'editorialLayout' ? 'editorial' : 'render');
  }
  return { ok: true };
}

function applyDecisionPatch(decision, patch, packId, touchedOutputs) {
  if (!isRecord(patch)) return { ok: true };
  if (patch.preferredStyle !== undefined) {
    if (typeof patch.preferredStyle !== 'string' || !VALID_STYLES.has(patch.preferredStyle)) {
      return fail(
        'STYLE_INVALID_PREFERRED_STYLE',
        `风格包 ${packId} 的 preferredStyle "${patch.preferredStyle}" 非法`,
        { packId, value: patch.preferredStyle },
      );
    }
    decision.preferredStyle = patch.preferredStyle;
    touchedOutputs.add('decision');
  }
  for (const key of ['pacingDensity', 'dialogueRatio', 'detailFocusWeight', 'restraintBias', 'suspenseBias']) {
    if (patch[key] === undefined) continue;
    if (!isFiniteNum(patch[key])) {
      return fail('STYLE_DECISION_INVALID', `风格包 ${packId} 的 decision.${key} 必须是数值`, { packId, key });
    }
    decision[key] = round4(clamp(patch[key], 0, 1));
    touchedOutputs.add('decision');
  }
  if (isRecord(patch.candidateWeights)) {
    for (const [wk, wv] of Object.entries(patch.candidateWeights)) {
      if (FORBIDDEN_KEYS.has(wk) || !isFiniteNum(wv)) continue;
      decision.candidateWeights[wk] = round4(clamp(wv, 0, 5));
      touchedOutputs.add('decision');
    }
  }
  if (isRecord(patch.tagBoosts)) {
    for (const [tk, tv] of Object.entries(patch.tagBoosts)) {
      if (FORBIDDEN_KEYS.has(tk) || !isFiniteNum(tv)) continue;
      decision.tagBoosts[tk] = round4(clamp(tv, -50, 50));
      touchedOutputs.add('decision');
    }
  }
  return { ok: true };
}

function pushPromptEntry(prompt, raw, pack, touchedOutputs) {
  if (!isRecord(raw)) return;
  const channel = String(raw.channel || pack.domain || 'narrative').trim();
  const key = String(raw.key || '').trim();
  const rule = String(raw.rule || '').trim();
  if (!key || !rule) return;
  const priority = isFiniteNum(raw.priority) ? round4(raw.priority) : 0;
  const entry = {
    packId: pack.id,
    packVersion: String(pack.packVersion || '1.0.0'),
    domain: VALID_DOMAINS.has(pack.domain) ? pack.domain : 'narrative',
    channel,
    key,
    rule,
    priority,
    ...(raw.value !== undefined ? { value: raw.value } : {}),
  };
  prompt.push(entry);
  touchedOutputs.add('prompt');
}

function applyBuiltinParamEffect(paramKey, value, pack, decision, prompt, render, touchedOutputs) {
  const pushRule = (key, rule, channel = pack.domain || 'narrative', priority = 10) => {
    pushPromptEntry(prompt, { key, channel, rule, priority, value }, pack, touchedOutputs);
  };

  if (paramKey === 'pacing.density' || paramKey === 'pacingDensity') {
    const v = round4(clamp(value, 0, 1));
    decision.pacingDensity = v;
    decision.candidateWeights.actionBeat = round4(0.6 + v * 0.9);
    decision.candidateWeights.detailBeat = round4(1.4 - v * 0.8);
    decision.tagBoosts['紧凑'] = round4((v - 0.5) * 20);
    decision.tagBoosts['慢节奏'] = round4((0.5 - v) * 20);
    render.shotRate = round4(3 + v * 6);
    pushRule('pacing.density', `控制场景推进密度为 ${v}，高值收紧转场与动作节拍，低值保留环境停顿。`, 'narrative', 20);
    touchedOutputs.add('decision');
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'dialogue.ratio' || paramKey === 'dialogueRatio') {
    const v = round4(clamp(value, 0, 1));
    decision.dialogueRatio = v;
    decision.candidateWeights.dialogueBeat = round4(0.5 + v * 1.1);
    decision.candidateWeights.subtle = round4(1.3 - v * 0.6);
    decision.candidateWeights.direct = round4(0.7 + v * 0.7);
    decision.tagBoosts['对白密集'] = round4((v - 0.5) * 20);
    decision.tagBoosts['留白较多'] = round4((0.5 - v) * 20);
    pushRule('dialogue.ratio', `将对话与动作描写比例偏向 ${v}。`, 'narrative', 18);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'detail.focus' || paramKey === 'detailFocus') {
    const focusMap = {
      environment: { weight: 0.75, tag: '环境意象', rule: '镜头优先捕捉环境光线、气味与空间边界。' },
      action: { weight: 0.7, tag: '人物动作', rule: '镜头优先捕捉肢体停顿、视线与细微动作。' },
      relation: { weight: 0.85, tag: '关系张力', rule: '镜头优先捕捉角色间距、试探与未说完的潜台词。' },
      clue: { weight: 0.9, tag: '旧物线索', rule: '镜头优先捕捉已公开的旧物痕迹与前后呼应线索。' },
    };
    const spec = focusMap[value] || { weight: 0.65, tag: String(value), rule: `镜头优先聚焦于 ${value} 维度。` };
    decision.detailFocusWeight = spec.weight;
    decision.tagBoosts[spec.tag] = round4((decision.tagBoosts[spec.tag] || 0) + 12);
    pushRule('detail.focus', spec.rule, 'narrative', 16);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'persona.restraint' || paramKey === 'restraint') {
    const v = round4(clamp(value, 0, 1));
    decision.restraintBias = v;
    decision.candidateWeights.subtle = round4(0.6 + v * 0.9);
    decision.candidateWeights.direct = round4(1.4 - v * 0.8);
    pushRule('persona.restraint', `角色情绪外显克制度设为 ${v}，高值优先用动作与留白承载情绪。`, 'persona', 22);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'persona.voice' || paramKey === 'voice') {
    pushRule('persona.voice', `角色口吻锚定为 "${value}"，保持称谓与句式一致。`, 'persona', 20);
    return true;
  }

  if (paramKey === 'narrative.suspense' || paramKey === 'suspense') {
    const v = round4(clamp(value, 0, 1));
    decision.suspenseBias = v;
    decision.candidateWeights.echo = round4(0.8 + v * 0.8);
    pushRule('narrative.suspense', `信息差与悬念保持度设为 ${v}，严禁提前泄底。`, 'narrative', 19);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'render.transition' || paramKey === 'transition') {
    const check = validateRenderValue('transition', value, pack.id);
    if (!check.ok) return check;
    render.transition = value;
    pushRule('render.transition', `默认镜头转场采用 ${value}。`, 'visual', 15);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'render.motion' || paramKey === 'motion') {
    const check = validateRenderValue('motion', value, pack.id);
    if (!check.ok) return check;
    render.motion = value;
    pushRule('render.motion', `默认画面运动采用 ${value}。`, 'visual', 14);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'render.subtitleMode' || paramKey === 'subtitleMode') {
    const check = validateRenderValue('subtitleMode', value, pack.id);
    if (!check.ok) return check;
    render.subtitleMode = value;
    pushRule('render.subtitleMode', `字幕入场方式采用 ${value}。`, 'visual', 14);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'render.palette' || paramKey === 'palette') {
    const check = validateRenderValue('palette', value, pack.id);
    if (!check.ok) return check;
    render.palette = value;
    pushRule('render.palette', `画面色彩基调采用 ${value}。`, 'visual', 12);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'render.cameraBias' || paramKey === 'cameraBias') {
    const check = validateRenderValue('cameraBias', value, pack.id);
    if (!check.ok) return check;
    render.cameraBias = value;
    pushRule('render.cameraBias', `景别构图倾向采用 ${value}。`, 'visual', 12);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'editorial.layout' || paramKey === 'editorialLayout') {
    const check = validateRenderValue('editorialLayout', value, pack.id);
    if (!check.ok) return check;
    render.editorialLayout = value;
    pushRule('editorial.layout', `分镜页版式采用 ${value}。`, 'editorial', 10);
    touchedOutputs.add('editorial');
    return true;
  }

  return false;
}

function applyPackCompilerHook(pack, resolvedParams, context, state, touchedOutputs) {
  const compiler = pack.compiler;
  if (typeof compiler === 'function') {
    const out = compiler(resolvedParams, {
      context,
      packId: pack.id,
      packVersion: String(pack.packVersion || '1.0.0'),
      domain: pack.domain || 'narrative',
      current: {
        decision: structuredClone(state.decision),
        prompt: structuredClone(state.prompt),
        render: structuredClone(state.render),
      },
    });
    if (!isRecord(out)) {
      return fail('STYLE_COMPILER_INVALID_OUTPUT', `风格包 ${pack.id} compiler 必须返回对象`, { packId: pack.id });
    }
    if (out.ok === false) return out;
    const dRes = applyDecisionPatch(state.decision, out.decision, pack.id, touchedOutputs);
    if (!dRes.ok) return dRes;
    const rRes = applyRenderPatch(state.render, out.render, pack.id, touchedOutputs);
    if (!rRes.ok) return rRes;
    if (Array.isArray(out.prompt)) {
      for (const entry of out.prompt) pushPromptEntry(state.prompt, entry, pack, touchedOutputs);
    }
    if (Array.isArray(out.affectedOutputs)) {
      for (const ch of out.affectedOutputs) {
        if (STYLE_OUTPUT_CHANNELS.includes(ch)) touchedOutputs.add(ch);
      }
    }
    return { ok: true, usedCustomCompiler: true };
  }
  return { ok: true, usedCustomCompiler: false };
}

function snapshotEffectCore(state) {
  return {
    decision: state.decision,
    prompt: state.prompt,
    render: state.render,
  };
}

function detectInertOverride(pack, paramKey, def, currentValue, stateSnapshot, context, entry, packsList, strictInert) {
  if (!strictInert) return { ok: true };
  let altValue;
  const type = String(def.type || def.kind || '').trim();
  if (type === 'number') {
    const min = isFiniteNum(def.min) ? def.min : 0;
    const max = isFiniteNum(def.max) ? def.max : 1;
    if (max <= min) return { ok: true };
    altValue = currentValue === max ? min : max;
  } else if (type === 'boolean') {
    altValue = !currentValue;
  } else if (type === 'enum' || type === 'select') {
    const options = Array.isArray(def.options)
      ? def.options.map((o) => (isRecord(o) ? o.value : o))
      : [];
    altValue = options.find((o) => o !== currentValue);
    if (altValue === undefined) return { ok: true };
  } else {
    return { ok: true };
  }

  const probeEntry = {
    ...entry,
    params: {
      ...(isRecord(entry.params) ? entry.params : {}),
      [paramKey]: altValue,
    },
  };
  const probeSelection = { packs: [probeEntry] };
  const probe = compileStyleEffect(probeSelection, packsList, { ...context, checkInert: false });
  if (!probe.ok) return probe;

  const baseEntry = { ...entry };
  const base = compileStyleEffect({ packs: [baseEntry] }, packsList, { ...context, checkInert: false });
  if (!base.ok) return base;

  const baseCoreHash = computeStyleHash(snapshotEffectCore(base));
  const probeCoreHash = computeStyleHash(snapshotEffectCore(probe));
  if (baseCoreHash === probeCoreHash) {
    return fail(
      'STYLE_PARAM_INERT',
      `风格参数 ${pack.id}.${paramKey} 改变后产出完全不变（疑似空壳参数）`,
      { packId: pack.id, param: `${pack.id}.${paramKey}`, value: currentValue, probeValue: altValue },
    );
  }
  return { ok: true };
}

/**
 * Compile an ordered style selection against registered StylePacks into p1.style_effect.v1.
 * Pure, deterministic, zero-clock, zero-randomness.
 */
export function compileStyleEffect(selection = {}, packs = [], context = {}) {
  if (!isRecord(selection)) {
    return fail('STYLE_SELECTION_INVALID', 'selection 必须是对象');
  }
  const rawList = Array.isArray(selection.packs) ? selection.packs : [];
  const packMap = indexPacks(packs);
  const state = createDefaultStyleEffect();
  const touchedOutputs = new Set();
  const appliedPacks = [];
  const ignoredPacks = [];
  const checkInert = context?.checkInert !== false;
  const packsList = [...packMap.values()];

  for (const item of rawList) {
    if (!isRecord(item)) {
      return fail('STYLE_SELECTION_ENTRY_INVALID', 'selection.packs[] 元素必须是对象');
    }
    const packId = String(item.packId || item.id || '').trim();
    if (!packId || FORBIDDEN_KEYS.has(packId)) {
      return fail('STYLE_PACK_ID_INVALID', '风格包 ID 非法或缺失');
    }
    const enabled = item.enabled !== false;
    if (!enabled) {
      ignoredPacks.push({ packId, reason: 'disabled' });
      continue;
    }
    const pack = packMap.get(packId);
    if (!pack) {
      return fail('STYLE_PACK_MISSING', `缺少风格包: ${packId}`, { packId });
    }
    if (item.packVersion && pack.packVersion && String(item.packVersion) !== String(pack.packVersion)) {
      return fail(
        'STYLE_PACK_VERSION_MISMATCH',
        `风格包 ${packId} 版本不匹配: 需要 ${item.packVersion}，实际 ${pack.packVersion}`,
        { packId, expected: String(item.packVersion), actual: String(pack.packVersion) },
      );
    }

    const paramDefs = normalizeParamDefs(pack);
    const inputParams = isRecord(item.params) ? item.params : {};
    const resolvedParams = {};

    for (const key of Object.keys(inputParams)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!Object.hasOwn(paramDefs, key)) {
        return fail(
          'STYLE_PARAM_INERT',
          `风格参数 ${packId}.${key} 未在 pack.params 中声明，无合法消费者`,
          { packId, param: `${packId}.${key}` },
        );
      }
    }

    for (const [paramKey, def] of Object.entries(paramDefs)) {
      const r = resolveParamValue(paramKey, def, inputParams[paramKey], packId);
      if (!r.ok) return r;
      if (!r.skipped) resolvedParams[paramKey] = r.value;
    }

    if (pack.legacyStyle && VALID_STYLES.has(pack.legacyStyle)) {
      state.decision.preferredStyle = pack.legacyStyle;
      touchedOutputs.add('decision');
    }

    const hookRes = applyPackCompilerHook(pack, resolvedParams, context, state, touchedOutputs);
    if (!hookRes.ok) return hookRes;

    const handledByHook = hookRes.usedCustomCompiler;
    for (const [paramKey, value] of Object.entries(resolvedParams)) {
      const def = paramDefs[paramKey];
      const consumedBuiltin = applyBuiltinParamEffect(
        paramKey,
        value,
        pack,
        state.decision,
        state.prompt,
        state.render,
        touchedOutputs,
      );
      if (consumedBuiltin && typeof consumedBuiltin === 'object' && consumedBuiltin.ok === false) {
        return consumedBuiltin;
      }
      if (!consumedBuiltin && !handledByHook) {
        return fail(
          'STYLE_PARAM_INERT',
          `风格参数 ${packId}.${paramKey} 没有绑定任何消费者（空壳参数）`,
          { packId, param: `${packId}.${paramKey}` },
        );
      }
      if (handledByHook && !consumedBuiltin && checkInert && Object.hasOwn(inputParams, paramKey)) {
        const inertRes = detectInertOverride(
          pack,
          paramKey,
          def,
          value,
          state,
          context,
          item,
          packsList,
          checkInert,
        );
        if (!inertRes.ok) return inertRes;
      }
    }

    appliedPacks.push({
      packId,
      packVersion: String(pack.packVersion || '1.0.0'),
      domain: VALID_DOMAINS.has(pack.domain) ? pack.domain : 'narrative',
      params: resolvedParams,
    });
  }

  state.prompt.sort((a, b) => (
    (b.priority - a.priority)
    || a.packId.localeCompare(b.packId)
    || a.key.localeCompare(b.key)
  ));

  const affectedOutputs = STYLE_OUTPUT_CHANNELS.filter((ch) => touchedOutputs.has(ch));
  const selectionHash = selection.selectionHash && typeof selection.selectionHash === 'string'
    ? selection.selectionHash
    : computeStyleHash({
      packs: appliedPacks.map((p) => ({
        packId: p.packId,
        packVersion: p.packVersion,
        params: p.params,
      })),
    });

  const effectPayload = {
    schema: STYLE_EFFECT_SCHEMA,
    version: STYLE_EFFECT_VERSION,
    compilerRev: STYLE_COMPILER_REV,
    selectionHash,
    appliedPacks,
    ignoredPacks,
    decision: state.decision,
    prompt: state.prompt,
    render: state.render,
    affectedOutputs,
  };
  const effectHash = computeStyleHash({
    schema: STYLE_EFFECT_SCHEMA,
    version: STYLE_EFFECT_VERSION,
    compilerRev: STYLE_COMPILER_REV,
    selectionHash,
    appliedPacks,
    decision: state.decision,
    prompt: state.prompt,
    render: state.render,
    affectedOutputs,
  });

  return {
    ok: true,
    ...effectPayload,
    effectHash,
  };
}
