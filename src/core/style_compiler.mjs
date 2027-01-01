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

function normalizeUnitNumber(value) {
  return value > 1 ? round4(clamp(value / 100, 0, 1)) : round4(clamp(value, 0, 1));
}

function applyBuiltinParamEffect(paramKey, value, pack, decision, prompt, render, touchedOutputs) {
  const pushRule = (key, rule, channel = pack.domain || 'narrative', priority = 10) => {
    pushPromptEntry(prompt, { key, channel, rule, priority, value }, pack, touchedOutputs);
  };

  if (paramKey === 'pacing.density' || paramKey === 'pacingDensity') {
    const v = normalizeUnitNumber(value);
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

  if (paramKey === 'pacing') {
    const pacingMap = {
      '慢节奏': { v: 0.25, rule: '放慢场景推进节奏，保留环境停顿与呼吸感。' },
      '均衡': { v: 0.5, rule: '场景推进与留白停顿保持均衡。' },
      '紧凑': { v: 0.85, rule: '收紧场景推进节奏与动作节拍，减少冗余过渡。' },
    };
    const spec = pacingMap[value];
    if (!spec) return false;
    decision.pacingDensity = spec.v;
    decision.candidateWeights.actionBeat = round4(0.6 + spec.v * 0.9);
    decision.candidateWeights.detailBeat = round4(1.4 - spec.v * 0.8);
    decision.tagBoosts['紧凑'] = round4((spec.v - 0.5) * 20);
    decision.tagBoosts['慢节奏'] = round4((0.5 - spec.v) * 20);
    render.shotRate = round4(3 + spec.v * 6);
    pushRule('pacing', spec.rule, 'narrative', 20);
    touchedOutputs.add('decision');
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'dialogue.ratio' || paramKey === 'dialogueRatio') {
    const v = normalizeUnitNumber(value);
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

  if (paramKey === 'dialogue_density') {
    const densityMap = {
      '留白较多': { v: 0.25, rule: '降低对白密度，保留更多动作、视线与沉默留白。' },
      '均衡': { v: 0.5, rule: '对白与动作描写保持均衡比例。' },
      '对白密集': { v: 0.85, rule: '提高对白密度，以清晰对话推动场景交互。' },
    };
    const spec = densityMap[value];
    if (!spec) return false;
    decision.dialogueRatio = spec.v;
    decision.candidateWeights.dialogueBeat = round4(0.5 + spec.v * 1.1);
    decision.candidateWeights.subtle = round4(1.3 - spec.v * 0.6);
    decision.candidateWeights.direct = round4(0.7 + spec.v * 0.7);
    decision.tagBoosts['对白密集'] = round4((spec.v - 0.5) * 20);
    decision.tagBoosts['留白较多'] = round4((0.5 - spec.v) * 20);
    pushRule('dialogue_density', spec.rule, 'narrative', 18);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'detail.focus' || paramKey === 'detailFocus' || paramKey === 'detail_focus') {
    const focusMap = {
      environment: { weight: 0.75, tag: '环境意象', rule: '镜头优先捕捉环境光线、气味与空间边界。' },
      '环境意象': { weight: 0.75, tag: '环境意象', rule: '镜头优先捕捉环境光线、气味与空间边界。' },
      action: { weight: 0.7, tag: '人物动作', rule: '镜头优先捕捉肢体停顿、视线与细微动作。' },
      '人物动作': { weight: 0.7, tag: '人物动作', rule: '镜头优先捕捉肢体停顿、视线与细微动作。' },
      relation: { weight: 0.85, tag: '关系张力', rule: '镜头优先捕捉角色间距、试探与未说完的潜台词。' },
      '关系张力': { weight: 0.85, tag: '关系张力', rule: '镜头优先捕捉角色间距、试探与未说完的潜台词。' },
      clue: { weight: 0.9, tag: '旧物线索', rule: '镜头优先捕捉已公开的旧物痕迹与前后呼应线索。' },
      '旧物线索': { weight: 0.9, tag: '旧物线索', rule: '镜头优先捕捉已公开的旧物痕迹与前后呼应线索。' },
    };
    const spec = focusMap[value] || { weight: 0.65, tag: String(value), rule: `镜头优先聚焦于 ${value} 维度。` };
    decision.detailFocusWeight = spec.weight;
    decision.tagBoosts[spec.tag] = round4((decision.tagBoosts[spec.tag] || 0) + 12);
    pushRule('detail.focus', spec.rule, 'narrative', 16);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'persona.restraint' || paramKey === 'restraint') {
    const v = normalizeUnitNumber(value);
    decision.restraintBias = v;
    decision.candidateWeights.subtle = round4(0.6 + v * 0.9);
    decision.candidateWeights.direct = round4(1.4 - v * 0.8);
    pushRule('persona.restraint', `角色情绪外显克制度设为 ${v}，高值优先用动作与留白承载情绪。`, pack.domain || 'persona', 22);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'action_ratio') {
    const v = normalizeUnitNumber(value);
    decision.candidateWeights.actionBeat = round4(0.5 + v * 1.1);
    decision.candidateWeights.dialogueBeat = round4(1.3 - v * 0.6);
    decision.dialogueRatio = round4(clamp(1 - v, 0, 1));
    decision.tagBoosts['人物动作'] = round4((decision.tagBoosts['人物动作'] || 0) + (v - 0.5) * 20);
    pushRule('action_ratio', `可见动作描写占比偏向 ${v}，同步压低冗余直白抒情。`, 'narrative', 20);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'keep_silence') {
    const enabled = value === true;
    decision.restraintBias = round4(clamp(decision.restraintBias + (enabled ? 0.12 : -0.12), 0, 1));
    decision.candidateWeights.subtle = round4(clamp(decision.candidateWeights.subtle + (enabled ? 0.2 : -0.2), 0, 5));
    decision.tagBoosts['留白较多'] = round4((decision.tagBoosts['留白较多'] || 0) + (enabled ? 10 : -10));
    pushRule(
      'keep_silence',
      enabled ? '保留停顿与沉默留白，允许未言明的情绪悬置。' : '压缩无声停顿，减少空白间歇。',
      'narrative',
      17,
    );
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'clarity') {
    const v = normalizeUnitNumber(value);
    decision.candidateWeights.direct = round4(0.6 + v * 0.9);
    decision.candidateWeights.subtle = round4(1.4 - v * 0.7);
    decision.restraintBias = round4(clamp(1 - v, 0, 1));
    pushRule('clarity', `表达直白度设为 ${v}，高值优先给出清晰立场与明确信息。`, 'narrative', 21);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'explicit_intent') {
    const enabled = value === true;
    decision.candidateWeights.direct = round4(clamp(decision.candidateWeights.direct + (enabled ? 0.25 : -0.2), 0, 5));
    decision.tagBoosts['显式表意'] = round4(enabled ? 12 : -8);
    pushRule(
      'explicit_intent',
      enabled ? '允许角色显式说出当下意图与态度，减少含混暗示。' : '保留隐含意图，避免角色直白剖白。',
      'narrative',
      17,
    );
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'echo_strength') {
    const v = normalizeUnitNumber(value);
    decision.candidateWeights.echo = round4(0.6 + v * 1.1);
    decision.suspenseBias = round4(clamp(v * 0.8 + 0.1, 0, 1));
    decision.tagBoosts['旧物线索'] = round4((decision.tagBoosts['旧物线索'] || 0) + (v - 0.5) * 20);
    pushRule('echo_strength', `旧细节回响权重设为 ${v}，优先呼应已公开的意象与线索。`, 'narrative', 21);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'callback_window') {
    const windowMap = {
      recent: { boost: 4, suspense: 0.35, rule: '回溯跨度限定为近期场景，优先承接紧邻线索。' },
      chapter: { boost: 8, suspense: 0.55, rule: '回溯跨度覆盖当前章节，编织中程呼应。' },
      arc: { boost: 12, suspense: 0.75, rule: '回溯跨度覆盖整条篇章弧线，强化远距离回响。' },
    };
    const spec = windowMap[value];
    if (!spec) return false;
    decision.suspenseBias = spec.suspense;
    decision.tagBoosts['旧物线索'] = round4((decision.tagBoosts['旧物线索'] || 0) + spec.boost);
    pushRule('callback_window', spec.rule, 'narrative', 16);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'motif_strict') {
    const enabled = value === true;
    decision.tagBoosts['旧物线索'] = round4((decision.tagBoosts['旧物线索'] || 0) + (enabled ? 8 : -4));
    decision.suspenseBias = round4(clamp(decision.suspenseBias + (enabled ? 0.1 : -0.1), 0, 1));
    pushRule(
      'motif_strict',
      enabled ? '严格限定仅引用已公开线索与物象，禁止凭空补写秘密。' : '允许轻度延展关联意象，但仍不得越界泄密。',
      'narrative',
      19,
    );
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'style') {
    if (!VALID_STYLES.has(value)) return false;
    decision.preferredStyle = value;
    if (value === 'subtle') decision.candidateWeights.subtle = round4(Math.max(decision.candidateWeights.subtle, 1.25));
    if (value === 'direct') decision.candidateWeights.direct = round4(Math.max(decision.candidateWeights.direct, 1.25));
    if (value === 'echo') decision.candidateWeights.echo = round4(Math.max(decision.candidateWeights.echo, 1.25));
    pushRule('style', `默认回合叙事呈现偏向 "${value}"。`, 'narrative', 23);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'formality') {
    const v = normalizeUnitNumber(value);
    decision.restraintBias = round4(clamp(decision.restraintBias * 0.5 + v * 0.5, 0, 1));
    decision.tagBoosts['正式措辞'] = round4((v - 0.5) * 20);
    pushRule('formality', `角色措辞正式度设为 ${v}，高值保持书面与礼貌边界。`, 'persona', 18);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'defense_mode') {
    const defenseMap = {
      open: { restraint: 0.25, rule: '角色防御方式为坦诚开放，直接回应关切。' },
      guarded: { restraint: 0.65, rule: '角色防御方式为保持戒心，先观察再表态。' },
      deflect: { restraint: 0.75, rule: '角色防御方式为转移话题，以侧写回避核心。' },
      dry_humor: { restraint: 0.55, rule: '角色防御方式为冷幽默化解压力与试探。' },
    };
    const spec = defenseMap[value];
    if (!spec) return false;
    decision.restraintBias = spec.restraint;
    decision.tagBoosts[`defense:${value}`] = 10;
    pushRule('defense_mode', spec.rule, 'persona', 19);
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'keep_honorifics') {
    const enabled = value === true;
    decision.tagBoosts['保持称谓'] = enabled ? 10 : -5;
    pushRule(
      'keep_honorifics',
      enabled ? '严格维持既有称谓习惯与距离感。' : '允许在熟悉语境下简化称谓。',
      'persona',
      15,
    );
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'reply_length') {
    const lenMap = {
      '短句': { shotRate: 7, dialogueRatio: 0.35, rule: '角色对白倾向短句利落，减少长段独白。' },
      '均衡': { shotRate: 5, dialogueRatio: 0.5, rule: '角色对白句长保持均衡。' },
      '偏长': { shotRate: 3.5, dialogueRatio: 0.7, rule: '允许角色使用较长句式展开论述与铺陈。' },
    };
    const spec = lenMap[value];
    if (!spec) return false;
    decision.dialogueRatio = spec.dialogueRatio;
    render.shotRate = spec.shotRate;
    pushRule('reply_length', spec.rule, 'persona', 14);
    touchedOutputs.add('decision');
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'shot_tempo') {
    const tempoMap = {
      '舒缓': { shotRate: 3, pacing: 0.25, rule: '镜头切换保持舒缓长镜。' },
      '均衡': { shotRate: 5, pacing: 0.5, rule: '镜头切换频率保持均衡。' },
      '明快': { shotRate: 8, pacing: 0.85, rule: '镜头切换明快利落，缩短单镜停留。' },
    };
    const spec = tempoMap[value];
    if (!spec) return false;
    render.shotRate = spec.shotRate;
    decision.pacingDensity = spec.pacing;
    pushRule('shot_tempo', spec.rule, 'visual', 16);
    touchedOutputs.add('decision');
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'motion_level') {
    const v = normalizeUnitNumber(value);
    const motion = v <= 0.1 ? 'none' : (v <= 0.45 ? 'drift' : (v <= 0.75 ? 'zoom_out' : 'ken_burns'));
    render.motion = motion;
    pushRule('motion_level', `运镜幅度设为 ${v}，映射为 ${motion}。`, 'visual', 15);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'subtitle_mode') {
    const subtitleMap = {
      bottom: 'fade',
      cinematic: 'fade',
      minimal: 'instant',
      off: 'instant',
    };
    const mapped = subtitleMap[value] || (VALID_SUBTITLE_MODES.has(value) ? value : null);
    if (!mapped) return false;
    render.subtitleMode = mapped;
    pushRule('subtitle_mode', `字幕呈现模式设为 "${value}"（渲染映射：${mapped}）。`, 'visual', 14);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'soft_transition') {
    const enabled = value === true;
    render.transition = enabled ? 'fade' : 'cut';
    pushRule('soft_transition', enabled ? '优先采用柔和淡入淡出转场。' : '优先采用干脆硬切转场。', 'visual', 13);
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'layout_preset') {
    const layoutMap = {
      compact: 'compact',
      standard: 'standard',
      airy: 'spacious',
      spacious: 'spacious',
      split: 'split',
    };
    const mapped = layoutMap[value];
    if (!mapped) return false;
    render.editorialLayout = mapped;
    pushRule('layout_preset', `分镜导出采用 "${value}" 版式模板（映射：${mapped}）。`, 'editorial', 14);
    touchedOutputs.add('editorial');
    return true;
  }

  if (paramKey === 'font_scale') {
    const scale = round4(clamp(value, 80, 140));
    decision.tagBoosts['editorial:font_scale'] = round4((scale - 100) / 2);
    pushRule('font_scale', `分镜页字号缩放设为 ${scale}%。`, 'editorial', 12);
    touchedOutputs.add('editorial');
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'show_annotations') {
    const enabled = value === true;
    decision.tagBoosts['editorial:annotations'] = enabled ? 10 : 0;
    pushRule('show_annotations', enabled ? '导出分镜页时显示备注注释栏。' : '导出分镜页时隐藏备注注释栏。', 'editorial', 11);
    touchedOutputs.add('editorial');
    touchedOutputs.add('decision');
    return true;
  }

  if (paramKey === 'density_mode') {
    const densityMap = {
      '紧凑': { layout: 'compact', rate: 6.5, rule: '分镜页采用紧凑留白密度。' },
      '适中': { layout: 'standard', rate: 5, rule: '分镜页采用适中留白密度。' },
      '宽松': { layout: 'spacious', rate: 3.5, rule: '分镜页采用宽松留白密度。' },
    };
    const spec = densityMap[value];
    if (!spec) return false;
    render.editorialLayout = spec.layout;
    render.shotRate = spec.rate;
    pushRule('density_mode', spec.rule, 'editorial', 13);
    touchedOutputs.add('editorial');
    touchedOutputs.add('render');
    return true;
  }

  if (paramKey === 'persona.voice' || paramKey === 'voice') {
    pushRule('persona.voice', `角色口吻锚定为 "${value}"，保持称谓与句式一致。`, 'persona', 20);
    return true;
  }

  if (paramKey === 'narrative.suspense' || paramKey === 'suspense') {
    const v = normalizeUnitNumber(value);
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
