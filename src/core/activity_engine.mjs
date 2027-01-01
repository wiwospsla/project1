// src/core/activity_engine.mjs
// Module 07: Declarative, data-driven Activity & Mode Engine (zero eval / zero dynamic code).
// Inspired by OpenSpiel Game/State/LegalActions concepts and declarative JSON-Logic style rules,
// grounded exclusively on existing P1 primitives:
//   - ActorCard / SceneCard stocks & switches (never merges capabilities across actors)
//   - world_norms permission / consent / licence edges (never infers authority from prose)
//   - plugin_host trusted capability bindings (optional gamelet resolution; standalone local works if disabled)
//   - unified_studio_store single-authority commit + turn_receipts idempotent ledger + board_routes provenance
// Pure zero-dependency ESM: no clock, no randomness, no IO, line width <= 140.

import { createHash } from 'node:crypto';
import { injectPulse } from './timescale_engine.mjs';
import { resolveNorm } from './world_norms.mjs';
import { resolveCapability } from './plugin_host.mjs';
import {
  launchGamelet,
  availableGameletMoves,
} from './gamelet_engine.mjs';
import { actorBinding } from './actor_identity.mjs';
import { normalizeActorMemory, normalizeSceneTrace } from './entity_cards.mjs';

export const ACTIVITY_ENGINE_VERSION = '1.0.0';
export const ACTIVITY_SCHEMA_ID = 'p1.activity_spec.v1';
export const ACTIVITY_INSTANCE_SCHEMA = 'p1.activity_instance.v1';
export const ACTIVITY_PLAN_SCHEMA = 'p1.activity_plan.v1';
export const ACTIVITY_PROVIDER_ID = 'studio.activity';

// Trusted resolution providers registered by host code only.
// Project JSON may select a registered key or omit it for standalone local execution.
// User-supplied arbitrary provider IDs are NEVER treated as trusted replacements.
export const TRUSTED_RESOLUTION_PROVIDERS = Object.freeze({
  'local.manual': Object.freeze({
    id: 'local.manual',
    version: '1.0.0',
    label: '本地手动结算（独立可用）',
    optional: false,
    pluginCapability: null,
    description: '不依赖外部或可选博弈扩展，按声明式条件与效果直接结算。',
  }),
  'gamelet.progress_clocks': Object.freeze({
    id: 'gamelet.progress_clocks',
    version: '1.0.0',
    label: '多钟竞速解析器（可选博弈）',
    optional: true,
    pluginCapability: 'gamelet.moves',
    gameletType: 'progress_clocks',
  }),
  'gamelet.wits_duel': Object.freeze({
    id: 'gamelet.wits_duel',
    version: '1.0.0',
    label: '心理暗出解析器（可选博弈）',
    optional: true,
    pluginCapability: 'gamelet.moves',
    gameletType: 'wits_duel',
  }),
  'gamelet.beat_tension': Object.freeze({
    id: 'gamelet.beat_tension',
    version: '1.0.0',
    label: '互动张力四曲线解析器（可选博弈）',
    optional: true,
    pluginCapability: 'gamelet.moves',
    gameletType: 'beat_tension',
  }),
  'gamelet.tactical_duel': Object.freeze({
    id: 'gamelet.tactical_duel',
    version: '1.0.0',
    label: '战术对峙解析器（可选博弈）',
    optional: true,
    pluginCapability: 'gamelet.moves',
    gameletType: 'tactical_duel',
  }),
});

const ALLOWED_CONDITION_TYPES = new Set([
  'actor_stock',
  'scene_stock',
  'switch',
  'scene_switch',
  'location',
  'time_slot',
  'norm_permit',
  'consent',
  'relation',
  'has_witness_role',
  'has_memory_tag',
  'not_conflict_with_active',
]);

const ALLOWED_CMP_OPS = new Set(['>=', '>', '<=', '<', '==', '!=']);
const ALLOWED_VISIBILITIES = new Set(['public', 'actor-private', 'witness-only']);
const ALLOWED_EFFECT_TARGETS = new Set(['actor_stock', 'scene_stock', 'switch', 'scene_switch', 'relation']);

const VALID_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const clamp = (v, lo = -1e9, hi = 1e9) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isSafeId = (v) => typeof v === 'string' && VALID_ID_RE.test(v.trim()) && v !== '__proto__' && v !== 'constructor';
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

const stableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) out[k] = val[k];
  }
  return out;
});
const canonicalEquals = (a, b) => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => canonicalEquals(item, b[i]));
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && canonicalEquals(a[k], b[k]));
};
const digest = (v) => createHash('sha256').update(stableJson(v)).digest('hex').slice(0, 24);

// Reject any code/eval/function-like payload inside declarative JSON specs.
const FORBIDDEN_SPEC_KEYS = new Set(['eval', 'code', 'fn', 'script', 'handler', '__proto__', 'constructor', 'prototype']);
function scanForbiddenKeys(node, path = '') {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = scanForbiddenKeys(node[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_SPEC_KEYS.has(k)) return `${path ? `${path}.` : ''}${k}`;
    const hit = scanForbiddenKeys(v, path ? `${path}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

function compareNum(actual, op, expected) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  switch (op) {
    case '>=': return actual >= expected;
    case '>': return actual > expected;
    case '<=': return actual <= expected;
    case '<': return actual < expected;
    case '==': return actual === expected;
    case '!=': return actual !== expected;
    default: return false;
  }
}

// Built-in extensible authored templates (demonstration examples, NOT a fixed upper limit).
// Authors can inspect, edit, clone, or add completely new JSON specs under studio.activities.
export const BUILTIN_ACTIVITY_TEMPLATES = Object.freeze([
  {
    schema: ACTIVITY_SCHEMA_ID,
    id: 'act_survey_site',
    version: 1,
    kind: 'exploration',
    title: '实地勘查与记录',
    summary: '核对现场痕迹与地形条件，为后续交涉或行动留存可核验记录。',
    roles: [{ id: 'lead', label: '勘查主责', required: true }],
    resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
    optionalGameletProvider: 'gamelet.progress_clocks',
    allowedSlots: ['morning', 'afternoon', 'dusk', 'night', 'default'],
    visibility: 'public',
    conditions: [
      { id: 'c_scene_present', type: 'location', label: '身处目标地点', publicReason: '需要角色实际位于当前地点' },
      { id: 'c_energy', type: 'actor_stock', key: 'fatigue', op: '<=', value: 85, label: '体力充足', publicReason: '疲劳度过高，无法安全勘查' },
    ],
    actions: [
      {
        id: 'inspect_careful',
        label: '细致勘查',
        summary: '放慢脚步核对细节，消耗少量体力换取公开记录。',
        conditions: [
          { id: 'c_careful_skill', type: 'actor_stock', key: 'craft', op: '>=', value: 20, label: '具备基础技艺', publicReason: '需要个人技艺值不低于 20' },
        ],
        effects: [
          { target: 'actor_stock', key: 'fatigue', delta: 8, label: '疲劳 +8' },
          { target: 'actor_stock', key: 'safety', delta: 4, label: '安全感 +4' },
          { target: 'scene_stock', key: 'alertLevel', delta: 3, label: '场景警觉 +3' },
        ],
        outcomeText: '完成细致勘查并留下公开现场记录。',
        visibility: 'public',
        settles: true,
      },
      {
        id: 'quick_sweep',
        label: '快速掠视',
        summary: '仅做表层巡查，消耗较低但容易错过深层线索。',
        conditions: [],
        effects: [
          { target: 'actor_stock', key: 'fatigue', delta: 4, label: '疲劳 +4' },
          { target: 'actor_stock', key: 'alertness', delta: 5, label: '警觉 +5' },
        ],
        outcomeText: '快速巡视现场并记录基础动向。',
        visibility: 'public',
        settles: true,
      },
    ],
    tags: ['exploration', 'standalone'],
  },
  {
    schema: ACTIVITY_SCHEMA_ID,
    id: 'act_formal_negotiation',
    version: 1,
    kind: 'negotiation',
    title: '契约与条件交涉',
    summary: '在明确授权与对方同意的前提下交换筹码，形成可追溯的协商结果。',
    roles: [
      { id: 'initiator', label: '发起方', required: true },
      { id: 'counterpart', label: '协商对象', required: false },
    ],
    resolution: { providerId: 'gamelet.wits_duel', fallbackProviderId: 'local.manual' },
    optionalGameletProvider: 'gamelet.wits_duel',
    allowedSlots: ['morning', 'afternoon', 'dusk', 'default'],
    visibility: 'public',
    conditions: [
      { id: 'c_loc', type: 'location', label: '双方所在地点确认', publicReason: '需位于可协商的当前地点' },
      { id: 'c_licence', type: 'norm_permit', action: 'negotiate_charter', label: '具备交涉许可', publicReason: '缺少制度授予的交涉许可' },
      { id: 'c_consent', type: 'consent', action: 'negotiate_charter', label: '对方已同意交涉', publicReason: '对方尚未给出明确同意，或已撤回' },
      { id: 'c_coin', type: 'actor_stock', key: 'funds', op: '>=', value: 10, label: '具备筹码资金', publicReason: '个人筹码资金不足（至少 10）' },
    ],
    actions: [
      {
        id: 'propose_terms',
        label: '提出互惠方案',
        summary: '拿出明确筹码交换条款让步，记录公开协商结论。',
        conditions: [
          {
            id: 'c_trust', type: 'relation', partner: 'counterpart', key: 'trust', op: '>=', value: 30,
            label: '基础信任充足', publicReason: '双方基础信任不足以直接谈互惠条款',
          },
        ],
        effects: [
          { target: 'actor_stock', key: 'funds', delta: -10, label: '筹码资金 -10' },
          { target: 'actor_stock', key: 'dignity', delta: 5, label: '体面 +5' },
          { target: 'relation', partner: 'counterpart', key: 'trust', delta: 8, label: '信任 +8' },
        ],
        outcomeText: '双方达成阶段性互惠方案并留下公开记录。',
        visibility: 'public',
        settles: true,
      },
      {
        id: 'table_counter',
        label: '保留立场暂缓签署',
        summary: '不支付筹码，记录已接触但不签署，留待后续再议。',
        conditions: [],
        effects: [
          { target: 'actor_stock', key: 'alertness', delta: 4, label: '警觉 +4' },
          { target: 'actor_stock', key: 'dignity', delta: 2, label: '体面 +2' },
        ],
        outcomeText: '暂缓签署条款，保留继续协商的余地。',
        visibility: 'public',
        settles: true,
      },
    ],
    tags: ['negotiation', 'permission'],
  },
  {
    schema: ACTIVITY_SCHEMA_ID,
    id: 'act_coop_repair',
    version: 1,
    kind: 'cooperation',
    title: '协作修缮与共担',
    summary: '要求参与者各自具备个人资质与同意，严禁借用他人技能或物资凑数。',
    roles: [
      { id: 'lead', label: '主修人员', required: true },
      { id: 'witness', label: '见证人', required: false },
    ],
    resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
    optionalGameletProvider: 'gamelet.beat_tension',
    allowedSlots: ['morning', 'afternoon', 'dusk', 'default'],
    visibility: 'public',
    conditions: [
      { id: 'c_loc', type: 'location', label: '身处修缮地点', publicReason: '需位于当前修缮地点' },
      { id: 'c_skill', type: 'actor_stock', key: 'craft', op: '>=', value: 40, label: '个人技艺达标', publicReason: '本人技艺值未达到 40（不合并他人技艺）' },
      { id: 'c_parts', type: 'actor_stock', key: 'parts', op: '>=', value: 2, label: '自带备用零件', publicReason: '本人备件不足（至少 2，不合并他人物资）' },
      { id: 'c_licence', type: 'norm_permit', action: 'operate_repair', label: '操作许可有效', publicReason: '当前缺少或已被撤回操作许可' },
    ],
    actions: [
      {
        id: 'execute_repair',
        label: '执行协作修缮',
        summary: '消耗自带备件并付出体力完成修缮，改善现场安全度。',
        conditions: [],
        effects: [
          { target: 'actor_stock', key: 'parts', delta: -2, label: '备件 -2' },
          { target: 'actor_stock', key: 'fatigue', delta: 10, label: '疲劳 +10' },
          { target: 'actor_stock', key: 'dignity', delta: 6, label: '体面 +6' },
          { target: 'scene_stock', key: 'alertLevel', delta: -6, label: '场景警觉 -6' },
        ],
        outcomeText: '协作修缮完成，现场运行状况已公开记录。',
        visibility: 'public',
        settles: true,
      },
      {
        id: 'safety_check_only',
        label: '仅做安全检查',
        summary: '不动用备件，只做低风险检查并留痕。',
        conditions: [],
        effects: [
          { target: 'actor_stock', key: 'fatigue', delta: 4, label: '疲劳 +4' },
          { target: 'actor_stock', key: 'safety', delta: 4, label: '安全感 +4' },
        ],
        outcomeText: '已完成安全检查并记录待修状态。',
        visibility: 'public',
        settles: true,
      },
    ],
    tags: ['cooperation', 'skill'],
  },
]);

export function validateActivitySpec(raw) {
  if (!isPlainObj(raw)) return { ok: false, code: 'INVALID_ACTIVITY_SPEC', reason: '活动定义必须是 JSON 对象' };
  const badKey = scanForbiddenKeys(raw);
  if (badKey) return { ok: false, code: 'FORBIDDEN_SPEC_KEY', reason: `不允许包含可执行或危险字段：${badKey}` };
  if (raw.schema !== undefined && raw.schema !== ACTIVITY_SCHEMA_ID) {
    return { ok: false, code: 'UNSUPPORTED_ACTIVITY_SCHEMA', reason: `不支持的活动定义版本：${String(raw.schema)}` };
  }
  if (!isSafeId(raw.id)) return { ok: false, code: 'INVALID_ACTIVITY_ID', reason: '活动标识无效（仅允许字母数字及 _ . : -）' };
  const title = String(raw.title || '').trim().slice(0, 80);
  if (!title) return { ok: false, code: 'EMPTY_ACTIVITY_TITLE', reason: '活动名称不能为空' };
  const kind = String(raw.kind || 'custom').trim().slice(0, 32) || 'custom';
  const version = Number.isSafeInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
  const visibility = ALLOWED_VISIBILITIES.has(raw.visibility) ? raw.visibility : 'public';

  const resolutionIn = isPlainObj(raw.resolution) ? raw.resolution : {};
  const providerId = typeof resolutionIn.providerId === 'string' && resolutionIn.providerId.trim()
    ? resolutionIn.providerId.trim() : 'local.manual';
  const fallbackProviderId = typeof resolutionIn.fallbackProviderId === 'string' && resolutionIn.fallbackProviderId.trim()
    ? resolutionIn.fallbackProviderId.trim() : 'local.manual';
  const expectedProviderVersion = typeof resolutionIn.version === 'string' && resolutionIn.version.trim()
    ? resolutionIn.version.trim() : '1.0.0';

  if (raw.conditions !== undefined && !Array.isArray(raw.conditions)) {
    return { ok: false, code: 'INVALID_CONDITIONS', reason: 'conditions 必须是数组' };
  }
  const conditions = [];
  for (let i = 0; i < (raw.conditions || []).length; i += 1) {
    const c = raw.conditions[i];
    if (!isPlainObj(c) || !ALLOWED_CONDITION_TYPES.has(c.type)) {
      return { ok: false, code: 'INVALID_CONDITION_TYPE', reason: `不支持的条件类型：${String(c?.type)}` };
    }
    if ((c.type === 'actor_stock' || c.type === 'scene_stock' || c.type === 'relation') && !ALLOWED_CMP_OPS.has(c.op)) {
      return { ok: false, code: 'INVALID_CONDITION_OP', reason: `不支持的比较运算符：${String(c.op)}` };
    }
    if ((c.type === 'actor_stock' || c.type === 'scene_stock' || c.type === 'relation') && !Number.isFinite(Number(c.value))) {
      return { ok: false, code: 'INVALID_CONDITION_VALUE', reason: `条件数值无效：${String(c.id || i)}` };
    }
    conditions.push({
      ...clone(c),
      id: isSafeId(c.id) ? c.id.trim() : `cond_${i + 1}`,
      label: String(c.label || c.id || c.type).trim().slice(0, 80),
      publicReason: String(c.publicReason || '').trim().slice(0, 120),
    });
  }

  if (!Array.isArray(raw.actions) || raw.actions.length === 0) {
    return { ok: false, code: 'EMPTY_ACTIVITY_ACTIONS', reason: '至少需要定义一个声明式行动项' };
  }
  const actions = [];
  const seenActions = new Set();
  for (let i = 0; i < raw.actions.length; i += 1) {
    const a = raw.actions[i];
    if (!isPlainObj(a) || !isSafeId(a.id)) {
      return { ok: false, code: 'INVALID_ACTION_ID', reason: `第 ${i + 1} 个行动标识无效` };
    }
    const aid = a.id.trim();
    if (seenActions.has(aid)) return { ok: false, code: 'DUPLICATE_ACTION_ID', reason: `重复的行动标识：${aid}` };
    seenActions.add(aid);
    const label = String(a.label || aid).trim().slice(0, 64);
    const actConds = [];
    for (let j = 0; j < (a.conditions || []).length; j += 1) {
      const c = a.conditions[j];
      if (!isPlainObj(c) || !ALLOWED_CONDITION_TYPES.has(c.type)) {
        return { ok: false, code: 'INVALID_ACTION_CONDITION', reason: `行动 ${aid} 包含不支持的条件类型` };
      }
      if ((c.type === 'actor_stock' || c.type === 'scene_stock' || c.type === 'relation')
        && (!ALLOWED_CMP_OPS.has(c.op) || !Number.isFinite(Number(c.value)))) {
        return { ok: false, code: 'INVALID_ACTION_CONDITION', reason: `行动 ${aid} 的数值条件无效` };
      }
      actConds.push({
        ...clone(c),
        id: isSafeId(c.id) ? c.id.trim() : `${aid}_cond_${j + 1}`,
        label: String(c.label || c.id || c.type).trim().slice(0, 80),
        publicReason: String(c.publicReason || '').trim().slice(0, 120),
      });
    }
    const effects = [];
    for (const e of (a.effects || [])) {
      if (!isPlainObj(e) || !ALLOWED_EFFECT_TARGETS.has(e.target)) {
        return { ok: false, code: 'INVALID_EFFECT_TARGET', reason: `行动 ${aid} 包含不支持的效果目标：${String(e?.target)}` };
      }
      if ((e.target === 'actor_stock' || e.target === 'scene_stock' || e.target === 'relation') && !Number.isFinite(Number(e.delta))) {
        return { ok: false, code: 'INVALID_EFFECT_DELTA', reason: `行动 ${aid} 的数值变化无效` };
      }
      if ((e.target === 'switch' || e.target === 'scene_switch') && typeof e.value !== 'boolean') {
        return { ok: false, code: 'INVALID_EFFECT_VALUE', reason: `行动 ${aid} 的开关效果必须是布尔值` };
      }
      effects.push({
        ...clone(e),
        label: String(e.label || `${e.key || e.target}`).trim().slice(0, 80),
      });
    }
    const actVis = ALLOWED_VISIBILITIES.has(a.visibility) ? a.visibility : visibility;
    actions.push({
      id: aid,
      label,
      summary: String(a.summary || '').trim().slice(0, 160),
      conditions: actConds,
      effects,
      outcomeText: String(a.outcomeText || `${title}：${label}`).trim().slice(0, 200),
      visibility: actVis,
      settles: a.settles !== false,
    });
  }

  const roles = Array.isArray(raw.roles)
    ? raw.roles.filter((r) => isPlainObj(r) && isSafeId(r.id)).map((r) => ({
      id: r.id.trim(),
      label: String(r.label || r.id).trim().slice(0, 48),
      required: Boolean(r.required),
    }))
    : [{ id: 'lead', label: '主责', required: true }];

  const spec = {
    schema: ACTIVITY_SCHEMA_ID,
    id: raw.id.trim(),
    version,
    kind,
    title,
    summary: String(raw.summary || '').trim().slice(0, 200),
    roles,
    resolution: {
      providerId,
      fallbackProviderId,
      version: expectedProviderVersion,
    },
    ...(typeof raw.optionalGameletProvider === 'string' && raw.optionalGameletProvider.trim()
      ? { optionalGameletProvider: raw.optionalGameletProvider.trim() }
      : {}),
    allowedSlots: Array.isArray(raw.allowedSlots)
      ? raw.allowedSlots.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
      : ['default', 'morning', 'afternoon', 'dusk', 'night'],
    visibility,
    conditions,
    actions,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string').slice(0, 12) : [],
    authored: Boolean(raw.authored),
  };
  return { ok: true, spec };
}

export function listActivitySpecs(state) {
  const map = new Map();
  for (const tpl of BUILTIN_ACTIVITY_TEMPLATES) {
    map.set(tpl.id, clone(tpl));
  }
  const custom = state?.activities;
  if (isPlainObj(custom)) {
    for (const raw of Object.values(custom)) {
      const checked = validateActivitySpec(raw);
      if (checked.ok) map.set(checked.spec.id, checked.spec);
    }
  } else if (Array.isArray(custom)) {
    for (const raw of custom) {
      const checked = validateActivitySpec(raw);
      if (checked.ok) map.set(checked.spec.id, checked.spec);
    }
  }
  return [...map.values()];
}

// Resolve a spec's execution provider honestly.
// Unknown / untrusted provider IDs are explicitly rejected (never faked as replaced).
// Optional gamelet provider disabled degrades ONLY to trusted fallback (e.g. local.manual) and reports why.
export function resolveActivityProvider(state, spec) {
  const requestedId = spec?.resolution?.providerId || 'local.manual';
  const expectedVersion = spec?.resolution?.version || '1.0.0';
  const fallbackId = spec?.resolution?.fallbackProviderId || 'local.manual';
  const requested = Object.hasOwn(TRUSTED_RESOLUTION_PROVIDERS, requestedId)
    ? TRUSTED_RESOLUTION_PROVIDERS[requestedId]
    : null;
  if (!requested) {
    return {
      ok: false,
      status: 'untrusted_provider',
      code: 'UNKNOWN_OR_UNTRUSTED_PROVIDER',
      requestedProviderId: requestedId,
      activeProviderId: null,
      degraded: false,
      reason: `未登记或不受信任的执行提供者「${requestedId}」，已拒绝伪装替换。`,
    };
  }
  const reqMajor = /^(\d+)\./.exec(expectedVersion)?.[1];
  const actualMajor = /^(\d+)\./.exec(requested.version)?.[1];
  if (!reqMajor || reqMajor !== actualMajor) {
    return {
      ok: false,
      status: 'version_mismatch',
      code: 'PROVIDER_VERSION_MISMATCH',
      requestedProviderId: requestedId,
      expectedVersion,
      actualVersion: requested.version,
      activeProviderId: null,
      degraded: false,
      reason: `提供者版本 ${requested.version} 与活动要求 ${expectedVersion} 不兼容。`,
    };
  }
  if (!requested.pluginCapability) {
    return {
      ok: true,
      status: 'active',
      code: 'OK',
      requestedProviderId: requestedId,
      activeProviderId: requestedId,
      activeProvider: requested,
      degraded: false,
      reason: '',
    };
  }
  const gate = resolveCapability(state, requested.pluginCapability, Number(reqMajor));
  if (gate.ok) {
    return {
      ok: true,
      status: 'active',
      code: 'OK',
      requestedProviderId: requestedId,
      activeProviderId: requestedId,
      activeProvider: requested,
      degraded: false,
      reason: '',
    };
  }
  // Optional gamelet provider is unavailable -> degrade to trusted standalone fallback if registered.
  const fb = Object.hasOwn(TRUSTED_RESOLUTION_PROVIDERS, fallbackId)
    ? TRUSTED_RESOLUTION_PROVIDERS[fallbackId]
    : null;
  if (fb && !fb.pluginCapability) {
    return {
      ok: true,
      status: 'degraded_local',
      code: gate.code,
      requestedProviderId: requestedId,
      activeProviderId: fb.id,
      activeProvider: fb,
      degraded: true,
      reason: `可选博弈提供者不可用（${gate.code}），已降级为本地手动结算，独立活动仍可正常进行。`,
    };
  }
  return {
    ok: false,
    status: 'provider_unavailable',
    code: gate.code,
    requestedProviderId: requestedId,
    activeProviderId: null,
    degraded: false,
    reason: `所需提供者不可用（${gate.code}），且无可用本地回退。`,
  };
}

// Single-actor condition check (NEVER merges skills/resources/licences from another actor!).
// Public observer mode omits private/hidden secret values from failure explanations.
function evaluateCondition(state, cond, ctx, observer = 'player') {
  const { actor, scene, slot, worldSim, activeInstances, spec } = ctx;
  const isAuthor = observer === 'author';
  const publicFallback = (fallback) => (cond.publicReason || fallback);
  const res = (status, reason, extra = {}) => ({
    id: cond.id,
    type: cond.type,
    label: cond.label,
    status, // 'met' | 'missing' | 'refused' | 'conflict'
    ok: status === 'met',
    reason,
    ...(isAuthor ? extra : {}),
  });

  if (cond.type === 'location') {
    const ok = Boolean(scene && actor && Array.isArray(scene.occupants) && scene.occupants.includes(actor.id));
    if (ok) return res('met', '已在目标地点');
    return res('missing', publicFallback('当前角色不在所选地点，不能参与此活动'));
  }

  if (cond.type === 'time_slot') {
    const allowed = Array.isArray(cond.slots) ? cond.slots : spec.allowedSlots || [];
    const ok = !allowed.length || allowed.includes(slot) || allowed.includes('default');
    if (ok) return res('met', `当前时段（${slot || 'default'}）符合要求`);
    return res('missing', publicFallback(`当前时段不开放此活动（需：${allowed.join(' / ')}）`));
  }

  if (cond.type === 'actor_stock') {
    const stockId = `${actor?.id}.${cond.key}`;
    const entry = actor?.dynamics?.stocks?.[stockId];
    const actual = Number(entry?.value);
    if (!Number.isFinite(actual)) {
      return res('missing', publicFallback(`缺少本人属性「${cond.label}」（不借用他人能力）`), { key: cond.key, actual: null });
    }
    const ok = compareNum(actual, cond.op, Number(cond.value));
    if (ok) return res('met', `${cond.label} 已满足`, { key: cond.key, actual, expected: `${cond.op} ${cond.value}` });
    return res('missing', publicFallback(`本人「${cond.label}」未满足条件（不合并他人能力）`),
      { key: cond.key, actual, expected: `${cond.op} ${cond.value}` });
  }

  if (cond.type === 'scene_stock') {
    const stockId = `${scene?.id}.${cond.key}`;
    const actual = Number(scene?.dynamics?.stocks?.[stockId]?.value);
    if (!Number.isFinite(actual)) {
      return res('missing', publicFallback(`当前地点缺少状态项「${cond.label}」`), { key: cond.key, actual: null });
    }
    const ok = compareNum(actual, cond.op, Number(cond.value));
    if (ok) return res('met', `${cond.label} 已满足`, { key: cond.key, actual });
    return res('missing', publicFallback(`当前地点「${cond.label}」未满足条件`),
      { key: cond.key, actual, expected: `${cond.op} ${cond.value}` });
  }

  if (cond.type === 'switch') {
    const expected = cond.value !== false;
    const actual = Boolean(state?.switches?.[cond.key]);
    if (actual === expected) return res('met', `${cond.label} 已满足`);
    return res('missing', publicFallback(`全局条件「${cond.label}」尚未满足`));
  }

  if (cond.type === 'scene_switch') {
    const swKey = cond.key || 'A';
    const expected = cond.value !== false;
    const actual = Boolean(scene?.selfSwitches?.[swKey]);
    if (actual === expected) return res('met', `${cond.label} 已满足`);
    return res('missing', publicFallback(`地点状态「${cond.label}」尚未满足`));
  }

  if (cond.type === 'norm_permit') {
    const action = String(cond.action || '').trim();
    // Strict local rule check against existing world_norms (never infers permission from prose).
    if (!worldSim || !Array.isArray(worldSim.nodes) || !Array.isArray(worldSim.edges) || worldSim.partial) {
      // Fallback: explicit actor-local licence record if present on actor.permissions.
      const localPerm = actor?.permissions?.[action];
      if (localPerm === 'permit' || localPerm === true) return res('met', `${cond.label}（本地许可）`);
      if (localPerm === 'forbid' || localPerm === 'revoked') {
        return res('refused', publicFallback(`「${cond.label}」已被拒绝或撤回`));
      }
      if (localPerm === 'conflict') {
        return res('conflict', publicFallback(`「${cond.label}」存在规则冲突`));
      }
      return res('missing', publicFallback(`缺少「${cond.label}」授权记录`));
    }
    const governs = worldSim.edges.filter((e) => e.active !== false && e.kind === 'governs' && e.to === actor?.id);
    let sawPermit = false;
    let sawForbid = false;
    let sawConflict = false;
    for (const edge of governs) {
      const rule = resolveNorm(worldSim, edge.from, action);
      if (!rule.ok) continue;
      if (rule.status === 'conflict') sawConflict = true;
      else if (rule.status === 'forbid') sawForbid = true;
      else if (rule.status === 'permit' || rule.status === 'obliged') sawPermit = true;
    }
    // Check explicit actor-level revocation override as well.
    if (actor?.permissions?.[action] === 'revoked' || actor?.permissions?.[action] === 'forbid') sawForbid = true;
    if (actor?.permissions?.[action] === 'permit' || actor?.permissions?.[action] === true) sawPermit = true;
    if (sawConflict || (sawPermit && sawForbid)) {
      return res('conflict', publicFallback(`「${cond.label}」存在相互冲突的制度条款`));
    }
    if (sawForbid) {
      return res('refused', publicFallback(`「${cond.label}」已被禁止或撤回`));
    }
    if (sawPermit) return res('met', `${cond.label} 有效`);
    return res('missing', publicFallback(`尚未取得「${cond.label}」`));
  }

  if (cond.type === 'consent') {
    const action = String(cond.action || spec.id).trim();
    const consentMap = actor?.consents || state?.activityConsents?.[actor?.id] || {};
    const entry = consentMap[action];
    const status = typeof entry === 'object' && entry !== null ? entry.status : entry;
    if (status === true || status === 'granted' || status === 'consented') {
      return res('met', `${cond.label} 已确认`);
    }
    if (status === false || status === 'revoked' || status === 'refused' || status === 'declined') {
      return res('refused', publicFallback(`「${cond.label}」未获同意或已被撤回`));
    }
    return res('missing', publicFallback(`尚待确认「${cond.label}」`));
  }

  if (cond.type === 'relation') {
    const partnerId = cond.partner === 'counterpart'
      ? (ctx.partnerId || Object.keys(actor?.relations || {})[0] || '')
      : String(cond.partner || '');
    const rel = partnerId ? actor?.relations?.[partnerId] : null;
    const actual = Number(rel?.[cond.key]);
    if (!Number.isFinite(actual)) {
      return res('missing', publicFallback(`缺少对应关系记录「${cond.label}」`), { partnerId, key: cond.key });
    }
    const ok = compareNum(actual, cond.op, Number(cond.value));
    if (ok) return res('met', `${cond.label} 已满足`, { partnerId, actual });
    return res('missing', publicFallback(`关系条件「${cond.label}」尚未满足`),
      { partnerId, actual, expected: `${cond.op} ${cond.value}` });
  }

  if (cond.type === 'has_witness_role') {
    const hasOther = Boolean(scene && Array.isArray(scene.occupants)
      && scene.occupants.some((id) => id !== actor?.id && state?.actors?.[id]));
    if (hasOther) return res('met', '现场已有其他在场者');
    return res('missing', publicFallback('当前地点缺少在场见证人'));
  }

  if (cond.type === 'has_memory_tag') {
    const tag = String(cond.tag || '').trim();
    const hit = Array.isArray(actor?.memories)
      && actor.memories.some((m) => (m?.tags || []).includes(tag) || m?.id === tag);
    if (hit) return res('met', `${cond.label} 已满足`);
    // Never reveal hidden memory text to non-author observers.
    return res('missing', publicFallback(`缺少相关前置经历（${cond.label}）`));
  }

  if (cond.type === 'not_conflict_with_active') {
    const conflict = (activeInstances || []).some((inst) =>
      inst.status === 'active' && inst.actorId === actor?.id && inst.activityId === spec.id);
    if (!conflict) return res('met', '无进行中的同名冲突活动');
    return res('conflict', publicFallback('当前角色已有正在进行的同名活动，请先恢复或暂停'));
  }

  return res('missing', publicFallback('未满足未知条件'));
}

function summarizeConditionStatus(checks) {
  if (checks.some((c) => c.status === 'conflict')) return 'conflict';
  if (checks.some((c) => c.status === 'refused')) return 'refused';
  if (checks.some((c) => c.status === 'missing')) return 'missing';
  return 'available';
}

// Compute isolated deterministic preview of an action's effects without mutating input state.
export function previewActivityEffects(state, { actorId, sceneId, spec, actionId, partnerId = null }) {
  const actor = state?.actors?.[actorId];
  const scene = state?.scenes?.[sceneId];
  const action = spec?.actions?.find((a) => a.id === actionId);
  if (!actor || !scene || !action) {
    return { ok: false, code: 'INVALID_PREVIEW_TARGET', effects: [], costs: [] };
  }
  let simActor = clone(actor);
  let simScene = clone(scene);
  const simSwitches = { ...(state.switches || {}) };
  const effects = [];
  const costs = [];
  for (const eff of action.effects || []) {
    if (eff.target === 'actor_stock') {
      const sid = `${simActor.id}.${eff.key}`;
      if (!simActor.dynamics?.stocks?.[sid]) {
        effects.push({ target: 'actor_stock', key: eff.key, label: eff.label, skipped: true, reason: 'stock_missing' });
        continue;
      }
      const before = simActor.dynamics.stocks[sid].value;
      const r = injectPulse(simActor.dynamics, { stockId: sid, delta: Number(eff.delta), reason: `activity:${spec.id}:${action.id}` });
      simActor = { ...simActor, dynamics: clone(r.state) };
      const after = r.state.stocks[sid].value;
      const row = { target: 'actor_stock', key: eff.key, label: eff.label, from: before, to: after, delta: r.applied };
      effects.push(row);
      if (eff.delta < 0 || eff.key === 'fatigue' || eff.key === 'exposure' || eff.key === 'debt') costs.push(row);
    } else if (eff.target === 'scene_stock') {
      const sid = `${simScene.id}.${eff.key}`;
      if (!simScene.dynamics?.stocks?.[sid]) {
        effects.push({ target: 'scene_stock', key: eff.key, label: eff.label, skipped: true, reason: 'stock_missing' });
        continue;
      }
      const before = simScene.dynamics.stocks[sid].value;
      const r = injectPulse(simScene.dynamics, { stockId: sid, delta: Number(eff.delta), reason: `activity:${spec.id}:${action.id}` });
      simScene = { ...simScene, dynamics: clone(r.state) };
      const after = r.state.stocks[sid].value;
      effects.push({ target: 'scene_stock', key: eff.key, label: eff.label, from: before, to: after, delta: r.applied });
    } else if (eff.target === 'relation') {
      const pid = eff.partner === 'counterpart'
        ? (partnerId || Object.keys(simActor.relations || {})[0] || 'player')
        : String(eff.partner || 'player');
      const prevRel = simActor.relations?.[pid] || { trust: 50, resentment: 0, debt: 0, familiarity: 10 };
      const before = Number(prevRel[eff.key] ?? 0);
      const after = clamp(before + Number(eff.delta), eff.key === 'debt' ? 0 : 0, eff.key === 'debt' ? 9999 : 100);
      simActor = { ...simActor, relations: { ...simActor.relations, [pid]: { ...prevRel, [eff.key]: after } } };
      effects.push({ target: 'relation', partnerId: pid, key: eff.key, label: eff.label, from: before, to: after, delta: after - before });
    } else if (eff.target === 'switch') {
      const before = Boolean(simSwitches[eff.key]);
      simSwitches[eff.key] = Boolean(eff.value);
      effects.push({ target: 'switch', key: eff.key, label: eff.label, from: before, to: Boolean(eff.value) });
    } else if (eff.target === 'scene_switch') {
      const before = Boolean(simScene.selfSwitches?.[eff.key]);
      simScene = { ...simScene, selfSwitches: { ...(simScene.selfSwitches || {}), [eff.key]: Boolean(eff.value) } };
      effects.push({ target: 'scene_switch', key: eff.key, label: eff.label, from: before, to: Boolean(eff.value) });
    }
  }
  return {
    ok: true,
    effects,
    costs,
    outcomeText: action.outcomeText,
    visibility: action.visibility,
    settles: action.settles,
    nextActor: simActor,
    nextScene: simScene,
    nextSwitches: simSwitches,
  };
}

// Discover all configured activities for a specific actor + scene context.
// Returns honest per-activity eligibility status, missing/refused/conflicting reasons,
// legal actions, provider resolution state (including graceful degradation), and ZERO writes.
export function discoverActivities(state, {
  actorId,
  sceneId,
  observer = 'player',
  slot = null,
  worldSim = null,
  partnerId = null,
} = {}) {
  const actor = state?.actors?.[actorId] || null;
  const scene = state?.scenes?.[sceneId] || null;
  const activeSlot = slot || state?.slot || 'default';
  const specs = listActivitySpecs(state);
  const instances = Array.isArray(state?.activityInstances) ? state.activityInstances : [];
  const activities = [];

  for (const spec of specs) {
    const provider = resolveActivityProvider(state, spec);
    const timeCheck = {
      id: 'slot_gate',
      type: 'time_slot',
      slots: spec.allowedSlots,
      label: '时段开放',
      publicReason: `当前时段（${activeSlot}）未开放此活动`,
    };
    const ctx = { actor, scene, slot: activeSlot, worldSim, activeInstances: instances, spec, partnerId };
    const checks = [
      evaluateCondition(state, timeCheck, ctx, observer),
      ...spec.conditions.map((c) => evaluateCondition(state, c, ctx, observer)),
    ];
    let overallStatus = summarizeConditionStatus(checks);
    if (!provider.ok) {
      overallStatus = 'conflict';
    }
    const actions = spec.actions.map((action) => {
      const actionChecks = action.conditions.map((c) => evaluateCondition(state, c, ctx, observer));
      const actionStatus = overallStatus === 'available' ? summarizeConditionStatus(actionChecks) : overallStatus;
      const preview = previewActivityEffects(state, { actorId, sceneId, spec, actionId: action.id, partnerId });
      const actionIsPrivate = action.visibility !== 'public' || spec.visibility !== 'public'
        || hasSecretDisclosure(state, action.outcomeText);
      const visibleOutcomeText = observer === 'author' || !actionIsPrivate
        ? action.outcomeText
        : '（非公开结果，结算后仅参与角色可见）';
      return {
        id: action.id,
        label: action.label,
        summary: action.summary,
        status: actionStatus,
        available: actionStatus === 'available',
        checks: actionChecks,
        effects: preview.ok ? preview.effects.map(({ target, key, label, from, to, delta, skipped }) =>
          ({ target, key, label, from, to, delta, skipped })) : [],
        outcomeText: visibleOutcomeText,
        visibility: action.visibility,
        settles: action.settles,
      };
    });
    const activeInstance = instances.find((inst) =>
      inst.activityId === spec.id && inst.actorId === actorId && inst.sceneId === sceneId
      && (inst.status === 'active' || inst.status === 'suspended')) || null;
    const isPrivateSpec = spec.visibility !== 'public';
    activities.push({
      id: spec.id,
      version: spec.version,
      kind: spec.kind,
      title: spec.title,
      summary: observer === 'author' || !isPrivateSpec || !hasSecretDisclosure(state, spec.summary)
        ? spec.summary
        : '（受限活动摘要）',
      roles: spec.roles,
      visibility: spec.visibility,
      tags: spec.tags,
      authored: spec.authored,
      status: overallStatus,
      available: overallStatus === 'available' && actions.some((a) => a.available),
      provider,
      checks,
      missing: checks.filter((c) => !c.ok).map((c) => ({ id: c.id, status: c.status, label: c.label, reason: c.reason })),
      actions,
      activeInstance: activeInstance ? {
        instanceId: activeInstance.instanceId,
        status: activeInstance.status,
        round: activeInstance.round || 0,
        note: observer === 'author' || (activeInstance.visibility === 'public' && !hasSecretDisclosure(state, activeInstance.note))
          ? (activeInstance.note || '')
          : '',
      } : null,
      spec: observer === 'author' ? clone(spec) : undefined,
    });
  }

  return {
    ok: true,
    actorId: actor?.id || null,
    actorName: actor?.name || '',
    sceneId: scene?.id || null,
    sceneName: scene?.name || '',
    slot: activeSlot,
    tick: Number(state?.tick || 0),
    observer,
    activities,
    activeInstances: instances.filter((inst) => inst.status === 'active' || inst.status === 'suspended').map((inst) => ({
      instanceId: inst.instanceId,
      activityId: inst.activityId,
      title: inst.title,
      kind: inst.kind,
      actorId: inst.actorId,
      sceneId: inst.sceneId,
      status: inst.status,
      round: inst.round || 0,
      providerId: inst.providerId,
      updatedTick: inst.updatedTick ?? inst.startedTick ?? 0,
      note: observer === 'author' || (inst.visibility === 'public' && !hasSecretDisclosure(state, inst.note))
        ? (inst.note || '')
        : '',
    })),
  };
}

// Isolated deterministic plan (pure, ZERO writes). Returns stable planId bound to exact state rev/epoch/project.
export function planActivityAction(state, {
  projectId = 'default',
  epoch = 'initial',
  expectedRev = 0,
  actorId,
  sceneId,
  activityId,
  actionId,
  instanceId = null,
  observer = 'player',
  slot = null,
  worldSim = null,
  partnerId = null,
  useOptionalGamelet = false,
} = {}) {
  const actor = state?.actors?.[actorId];
  const scene = state?.scenes?.[sceneId];
  if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR', reason: '指定角色不存在' };
  if (!scene) return { ok: false, code: 'UNKNOWN_SCENE', reason: '指定地点不存在' };
  const spec = listActivitySpecs(state).find((s) => s.id === activityId);
  if (!spec) return { ok: false, code: 'UNKNOWN_ACTIVITY', reason: '指定活动不存在' };
  const action = spec.actions.find((a) => a.id === actionId);
  if (!action) return { ok: false, code: 'UNKNOWN_ACTION', reason: '指定行动选项不存在' };

  const normalizedInstanceId = typeof instanceId === 'string' && instanceId.trim() ? instanceId.trim() : null;
  if (instanceId !== null && instanceId !== undefined && instanceId !== '' && !normalizedInstanceId) {
    return { ok: false, code: 'INVALID_ACTIVITY_INSTANCE', reason: '指定的活动实例标识无效' };
  }
  if (normalizedInstanceId) {
    const instances = Array.isArray(state?.activityInstances) ? state.activityInstances : [];
    const inst = instances.find((i) => i && i.instanceId === normalizedInstanceId);
    if (!inst) {
      return { ok: false, code: 'UNKNOWN_ACTIVITY_INSTANCE', reason: '指定的活动实例不存在' };
    }
    if (inst.actorId !== actorId || inst.sceneId !== sceneId || inst.activityId !== spec.id) {
      return { ok: false, code: 'ACTIVITY_INSTANCE_MISMATCH', reason: '活动实例与当前角色、地点或活动不匹配' };
    }
    if (Number(inst.activityVersion || 1) !== Number(spec.version || 1)) {
      return { ok: false, code: 'ACTIVITY_VERSION_MISMATCH', reason: '活动实例版本与当前活动定义不一致' };
    }
    if (inst.status !== 'active') {
      return { ok: false, code: 'ACTIVITY_NOT_ACTIVE', reason: `活动实例当前状态（${inst.status}）不可结算` };
    }
  }

  const provider = resolveActivityProvider(state, spec);
  if (!provider.ok) {
    return { ok: false, code: provider.code, reason: provider.reason, provider };
  }

  const discovery = discoverActivities(state, { actorId, sceneId, observer, slot, worldSim, partnerId });
  const item = discovery.activities.find((a) => a.id === spec.id);
  const failedActivity = (item?.checks || []).filter((c) => !c.ok);
  const actView = item?.actions.find((a) => a.id === action.id);
  const failedAction = (actView?.checks || []).filter((c) => !c.ok);
  const blockers = [...failedActivity, ...failedAction];
  if (blockers.length > 0) {
    const code = blockers.some((b) => b.status === 'conflict')
      ? 'CONDITION_CONFLICT'
      : blockers.some((b) => b.status === 'refused')
        ? 'PERMISSION_OR_CONSENT_REFUSED'
        : 'CONDITION_NOT_MET';
    return {
      ok: false,
      code,
      reason: blockers.map((b) => `${b.label}：${b.reason}`).join('；'),
      blockers,
      provider,
    };
  }

  const sim = previewActivityEffects(state, { actorId, sceneId, spec, actionId: action.id, partnerId });
  if (!sim.ok) return sim;

  const canPublish = Boolean(
    spec.visibility === 'public'
    && action.visibility === 'public'
    && scene.visibility === 'public'
    && !hasSecretDisclosure(state, action.outcomeText)
  );
  const resultingVisibility = canPublish ? 'public' : (action.visibility === 'witness-only' ? 'witness-only' : 'actor-private');

  // Record required permission/consent guards from spec so a bridged gamelet re-checks them before every write.
  const requiredPermissions = [...new Set(
    [...spec.conditions, ...action.conditions]
      .filter((c) => c.type === 'norm_permit' && c.action)
      .map((c) => String(c.action).trim()),
  )];
  const requiredConsents = [...new Set(
    [...spec.conditions, ...action.conditions]
      .filter((c) => c.type === 'consent')
      .map((c) => String(c.action || spec.id).trim()),
  )];

  const gameletOffer = useOptionalGamelet && provider.activeProvider?.gameletType
    ? {
      type: provider.activeProvider.gameletType,
      title: spec.title,
      actorId,
      sceneId,
      partnerId: partnerId || null,
      activityId: spec.id,
      activityVersion: spec.version,
      actionId: action.id,
      visibility: resultingVisibility,
      requiredPermissions,
      requiredConsents,
      moves: availableGameletMoves(launchGamelet({ type: provider.activeProvider.gameletType, title: spec.title }, actorId, sceneId), actor)
        .map((m) => m.label),
    }
    : null;

  const planBody = {
    schema: ACTIVITY_PLAN_SCHEMA,
    providerId: ACTIVITY_PROVIDER_ID,
    providerVersion: ACTIVITY_ENGINE_VERSION,
    resolutionProviderId: provider.activeProviderId,
    degraded: provider.degraded,
    degradeReason: provider.reason,
    projectId,
    epoch,
    expectedRev,
    tick: Number(state?.tick || 0),
    slot: discovery.slot,
    actorId,
    sceneId,
    activityId: spec.id,
    activityVersion: spec.version,
    activityTitle: spec.title,
    activityKind: spec.kind,
    actionId: action.id,
    actionLabel: action.label,
    instanceId: normalizedInstanceId,
    partnerId: partnerId || null,
    outcomeText: action.outcomeText,
    visibility: resultingVisibility,
    settles: action.settles,
    effects: sim.effects.map(({ target, key, label, from, to, delta, partnerId: pid, skipped }) =>
      ({ target, key, label, from, to, delta, ...(pid ? { partnerId: pid } : {}), ...(skipped ? { skipped } : {}) })),
    costs: sim.costs.map(({ target, key, label, from, to, delta }) =>
      ({ target, key, label, from, to, delta })),
    ...(gameletOffer ? { gameletOffer } : {}),
  };
  const planId = digest(planBody);
  return {
    ok: true,
    planId,
    plan: { ...planBody, planId },
    provider,
    readOnly: true,
  };
}

function hasSecretDisclosure(state, text) {
  if (typeof text !== 'string' || !text) return false;
  return Object.values(state?.actors || {}).some((a) =>
    Array.isArray(a?.beliefs?.disclosure)
    && a.beliefs.disclosure.some((r) => r && r.scope !== 'public' && r.text && text.includes(r.text))
  );
}

// Re-verify consent/permission guards for an active activity-bridged gamelet (zero writes).
export function verifyActivityGameletGuards(state, gamelet, { worldSim = null } = {}) {
  const ctx = gamelet?.activityContext;
  if (!ctx || typeof ctx !== 'object') return { ok: true };
  const actor = state?.actors?.[gamelet.actorId || ctx.actorId];
  const scene = state?.scenes?.[gamelet.sceneId || ctx.sceneId];
  if (!actor) return { ok: false, code: 'GAMELET_ACTOR_MISSING', reason: '活动博弈绑定的角色不存在' };
  if (!scene) return { ok: false, code: 'GAMELET_SCENE_MISSING', reason: '活动博弈绑定的场景不存在' };
  if (ctx.actorId && gamelet.actorId && ctx.actorId !== gamelet.actorId) {
    return { ok: false, code: 'ACTIVITY_SCOPE_MISMATCH', reason: '博弈角色与活动上下文不一致' };
  }
  if (ctx.sceneId && gamelet.sceneId && ctx.sceneId !== gamelet.sceneId) {
    return { ok: false, code: 'ACTIVITY_SCOPE_MISMATCH', reason: '博弈场景与活动上下文不一致' };
  }
  const spec = listActivitySpecs(state).find((s) => s.id === ctx.activityId) || null;
  if (spec && Number(ctx.activityVersion || 1) !== Number(spec.version || 1)) {
    return { ok: false, code: 'ACTIVITY_VERSION_MISMATCH', reason: '活动定义版本已变化' };
  }
  const evalCtx = {
    actor,
    scene,
    slot: state?.slot || 'default',
    worldSim,
    activeInstances: [],
    spec: spec || { id: ctx.activityId, allowedSlots: [] },
    partnerId: ctx.partnerId || null,
  };
  const perms = new Set(Array.isArray(ctx.requiredPermissions) ? ctx.requiredPermissions : []);
  const consents = new Set(Array.isArray(ctx.requiredConsents) ? ctx.requiredConsents : []);
  if (spec) {
    const action = spec.actions.find((a) => a.id === ctx.actionId);
    for (const c of [...spec.conditions, ...(action?.conditions || [])]) {
      if (c.type === 'norm_permit' && c.action) perms.add(String(c.action).trim());
      if (c.type === 'consent') consents.add(String(c.action || spec.id).trim());
    }
  }
  for (const act of perms) {
    const check = evaluateCondition(state, { id: `guard_perm_${act}`, type: 'norm_permit', action: act, label: act }, evalCtx, 'player');
    if (!check.ok) {
      return {
        ok: false,
        code: check.status === 'conflict' ? 'CONDITION_CONFLICT' : 'PERMISSION_OR_CONSENT_REFUSED',
        reason: check.reason,
        guard: check,
      };
    }
  }
  for (const act of consents) {
    const check = evaluateCondition(state, { id: `guard_consent_${act}`, type: 'consent', action: act, label: act }, evalCtx, 'player');
    if (!check.ok) {
      return {
        ok: false,
        code: check.status === 'conflict' ? 'CONDITION_CONFLICT' : 'PERMISSION_OR_CONSENT_REFUSED',
        reason: check.reason,
        guard: check,
      };
    }
  }
  return { ok: true };
}

export function appendActivityTimelineEntry(actor, entry) {
  const prev = Array.isArray(actor?.life?.timeline) ? actor.life.timeline : [];
  if (!entry || !entry.id) return prev;
  if (prev.some((row) => row && (row.id === entry.id || (entry.eventId && row.eventId === entry.eventId)))) {
    return prev;
  }
  const lifeTick = Number.isFinite(entry.lifeTick) ? entry.lifeTick : Number(entry.tick || 0);
  const worldTick = Number.isFinite(entry.worldTick) ? entry.worldTick : Number(entry.tick || 0);
  const vis = entry.visibility === 'public' ? 'public' : 'private';
  return [
    ...prev,
    {
      id: entry.id,
      tick: Number(entry.tick || 0),
      lifeTick,
      worldTick,
      text: String(entry.text || ''),
      kind: entry.kind || 'activity_result',
      sceneId: entry.sceneId || null,
      sceneName: entry.sceneName || null,
      branch: entry.branch || actor?.life?.branch || 'main',
      witness: entry.witness || 'self',
      visibility: vis,
      ...(vis !== 'public' ? { private: true } : {}),
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      taskId: null,
      ...(entry.eventId ? { eventId: entry.eventId } : {}),
      ...(entry.instanceId ? { instanceId: entry.instanceId } : {}),
    },
  ];
}

// Re-verify plan against current live state inside the domain owner commit step.
// Protects against revoked permissions, altered stocks, stale rev, or tampered effects.
export function commitActivityPlan(state, {
  plan,
  projectId = 'default',
  epoch = 'initial',
  expectedRev = 0,
  worldSim = null,
} = {}) {
  if (!isPlainObj(plan) || plan.schema !== ACTIVITY_PLAN_SCHEMA || !plan.planId) {
    return { ok: false, code: 'INVALID_ACTIVITY_PLAN', reason: '活动预演方案无效' };
  }
  if (plan.projectId !== projectId) return { ok: false, code: 'STALE_PROJECT', reason: '方案不属于当前项目' };
  if (plan.epoch !== epoch) return { ok: false, code: 'STALE_RUN', reason: '方案属于旧运行轮次' };
  if (plan.expectedRev !== expectedRev) return { ok: false, code: 'STALE_STUDIO_REV', reason: '工作台状态已变化，请重新预演' };

  const fresh = planActivityAction(state, {
    projectId,
    epoch,
    expectedRev,
    actorId: plan.actorId,
    sceneId: plan.sceneId,
    activityId: plan.activityId,
    actionId: plan.actionId,
    instanceId: plan.instanceId,
    observer: 'player',
    slot: plan.slot,
    worldSim,
    partnerId: plan.partnerId,
    useOptionalGamelet: Boolean(plan.gameletOffer),
  });
  if (!fresh.ok) return fresh;
  if (fresh.planId !== plan.planId || !canonicalEquals(fresh.plan, plan)) {
    return { ok: false, code: 'PLAN_MISMATCH', reason: '预演方案与当前规则或状态不一致，请重新预演' };
  }

  const spec = listActivitySpecs(state).find((s) => s.id === plan.activityId);
  const sim = previewActivityEffects(state, {
    actorId: plan.actorId,
    sceneId: plan.sceneId,
    spec,
    actionId: plan.actionId,
    partnerId: plan.partnerId,
  });
  if (!sim.ok) return sim;

  const preset = state.preset || 'windblume';
  const tick = Number(state.tick || 0);
  const normalizedInstanceId = typeof plan.instanceId === 'string' && plan.instanceId.trim() ? plan.instanceId.trim() : null;
  if (plan.instanceId !== null && plan.instanceId !== undefined && plan.instanceId !== '' && !normalizedInstanceId) {
    return { ok: false, code: 'INVALID_ACTIVITY_INSTANCE', reason: '方案中的活动实例标识无效' };
  }
  const instances = Array.isArray(state.activityInstances) ? [...state.activityInstances] : [];
  let nextSeq = Number(state.nextActivitySeq || 1);
  let instanceIdx = -1;
  if (normalizedInstanceId) {
    instanceIdx = instances.findIndex((i) => i && i.instanceId === normalizedInstanceId);
    if (instanceIdx < 0) {
      return { ok: false, code: 'UNKNOWN_ACTIVITY_INSTANCE', reason: '指定的活动实例不存在' };
    }
    const existing = instances[instanceIdx];
    if (existing.actorId !== plan.actorId || existing.sceneId !== plan.sceneId || existing.activityId !== plan.activityId) {
      return { ok: false, code: 'ACTIVITY_INSTANCE_MISMATCH', reason: '活动实例与当前角色、地点或活动不匹配' };
    }
    if (Number(existing.activityVersion || 1) !== Number(plan.activityVersion || 1)) {
      return { ok: false, code: 'ACTIVITY_VERSION_MISMATCH', reason: '活动实例版本与当前活动定义不一致' };
    }
    if (existing.status !== 'active') {
      return { ok: false, code: 'ACTIVITY_NOT_ACTIVE', reason: `活动实例当前状态（${existing.status}）不可结算` };
    }
  }
  const instanceId = instanceIdx >= 0 ? instances[instanceIdx].instanceId : `act_inst_${nextSeq++}`;
  const prevInst = instanceIdx >= 0 ? instances[instanceIdx] : null;
  const hasSecretOutcome = hasSecretDisclosure(state, plan.outcomeText);
  const effectiveVisibility = hasSecretOutcome && plan.visibility === 'public' ? 'actor-private' : plan.visibility;
  const nextInst = {
    schema: ACTIVITY_INSTANCE_SCHEMA,
    instanceId,
    activityId: plan.activityId,
    activityVersion: plan.activityVersion,
    title: plan.activityTitle,
    kind: plan.activityKind,
    actorId: plan.actorId,
    sceneId: plan.sceneId,
    providerId: plan.resolutionProviderId,
    degraded: plan.degraded,
    status: plan.settles ? 'settled' : 'active',
    round: (prevInst?.round || 0) + 1,
    startedTick: prevInst?.startedTick ?? tick,
    updatedTick: tick,
    lastActionId: plan.actionId,
    lastActionLabel: plan.actionLabel,
    note: plan.outcomeText,
    visibility: effectiveVisibility,
  };
  if (instanceIdx >= 0) instances[instanceIdx] = nextInst;
  else instances.push(nextInst);

  // Add trace ONLY to the bound scene (never broadcasts to bystanders' memories!).
  const traceId = `tr_${instanceId}_r${nextInst.round}`;
  const settledText = `${plan.activityTitle}（${plan.actionLabel}）· ${plan.outcomeText}`;
  const traceKeywords = [...new Set([
    plan.activityTitle,
    plan.actionLabel,
    plan.activityKind,
  ].filter((k) => typeof k === 'string' && k.trim()))];
  const traceEntry = normalizeSceneTrace({
    id: traceId,
    kind: 'activity_outcome',
    text: settledText,
    keywords: traceKeywords,
    freshness: 100,
    decayPerTick: 4,
    discoverThreshold: 30,
    createdAtTick: tick,
    linkedActorId: plan.actorId,
    visibility: effectiveVisibility,
    tick,
  });
  const nextScene = {
    ...sim.nextScene,
    traces: [...(sim.nextScene.traces || []), traceEntry],
  };

  // Record provenance event compatible with board_routes.mjs findGameletEvent verification.
  // Only actors who actually participated (plan.actorId) receive actor.life.gameletResult!
  const eventVersion = 1;
  const eventId = `evt_activity_${instanceId}_r${nextInst.round}_v${eventVersion}`;
  const witness = actorBinding(sim.nextActor) || plan.actorId;
  const activityEvent = {
    id: eventId,
    version: eventVersion,
    kind: 'activity_result',
    activityId: plan.activityId,
    activityKind: plan.activityKind,
    actionId: plan.actionId,
    actorId: plan.actorId,
    witness,
    instanceId,
    sceneId: plan.sceneId,
    preset,
    tick,
    title: plan.activityTitle,
    summary: settledText,
    gameletType: plan.resolutionProviderId,
    publicText: effectiveVisibility === 'public' ? settledText : '',
    visibility: effectiveVisibility,
    traceId,
  };

  // Append witness-only memory to participant ONLY — bystanders never receive private results.
  const priorMemories = Array.isArray(sim.nextActor.memories) ? sim.nextActor.memories : [];
  const nextMemory = normalizeActorMemory({
    id: `mem_${instanceId}_r${nextInst.round}`,
    tick,
    keywords: traceKeywords,
    event: settledText,
    scar: '',
    intensity: 55,
    halfLife: 30,
    arousalShift: 8,
    linkedSceneId: plan.sceneId,
    linkedActorId: plan.actorId,
    visibility: effectiveVisibility,
    tags: ['activity', plan.activityKind, plan.activityId],
  });
  const priorEvents = Array.isArray(sim.nextActor.life?.gameletResult)
    ? sim.nextActor.life.gameletResult
    : (sim.nextActor.life?.gameletResult ? [sim.nextActor.life.gameletResult] : []);
  const nextActor = {
    ...sim.nextActor,
    memories: [...priorMemories.filter((m) => m?.id !== nextMemory.id), nextMemory],
    life: {
      ...(sim.nextActor.life || {}),
      activity: plan.activityTitle,
      lastTick: tick,
      gameletResult: [...priorEvents.filter((e) => e?.id !== activityEvent.id), activityEvent],
      timeline: appendActivityTimelineEntry(sim.nextActor, {
        id: `tl_${eventId}`,
        tick,
        text: effectiveVisibility === 'public' ? settledText : `${plan.activityTitle}（受限活动记录）`,
        kind: 'activity_result',
        sceneId: plan.sceneId,
        sceneName: sim.nextScene?.name || null,
        branch: preset,
        witness,
        visibility: effectiveVisibility === 'public' ? 'public' : 'private',
        tags: ['activity', plan.activityKind, plan.activityId],
        eventId,
        instanceId,
      }),
    },
  };

  const nextGameletEvents = [
    ...(Array.isArray(state.gameletEvents) ? state.gameletEvents : []).filter((e) => e?.id !== activityEvent.id),
    activityEvent,
  ];

  // Record story input reference only when public (non-public facts never leak into public story input).
  const storyInputs = Array.isArray(state.activityStoryInputs) ? [...state.activityStoryInputs] : [];
  if (effectiveVisibility === 'public') {
    storyInputs.push({
      id: `si_${instanceId}_r${nextInst.round}`,
      eventId,
      version: eventVersion,
      actorId: plan.actorId,
      sceneId: plan.sceneId,
      tick,
      title: plan.activityTitle,
      summary: settledText,
      traceId,
      visibility: 'public',
    });
  }

  // When launching an optional multi-round gamelet from an activity commit,
  // keep the activity instance active (not settled yet) and defer the final
  // timeline/event settlement until the gamelet itself settles in step_gamelet.
  const provider = resolveActivityProvider(state, spec);
  if (!provider.ok) {
    return { ok: false, code: provider.code, reason: provider.reason, provider };
  }
  const shouldLaunchGamelet = Boolean(plan.gameletOffer && provider.activeProvider?.gameletType);
  if (shouldLaunchGamelet) {
    const activeInst = {
      ...nextInst,
      status: 'active',
      gameletType: plan.gameletOffer.type,
      partnerId: plan.partnerId || null,
      note: `${plan.activityTitle}：已开启多回合博弈（待结算）`,
    };
    const nextInstances = instances.map((i) => (i.instanceId === instanceId ? activeInst : i));
    const launchedActivityContext = {
      activityId: plan.activityId,
      activityVersion: plan.activityVersion,
      activityTitle: plan.activityTitle,
      activityKind: plan.activityKind,
      actionId: plan.actionId,
      actionLabel: plan.actionLabel,
      activityInstanceId: instanceId,
      actorId: plan.actorId,
      sceneId: plan.sceneId,
      partnerId: plan.partnerId || null,
      visibility: effectiveVisibility,
      outcomeText: plan.outcomeText,
      requiredPermissions: Array.isArray(plan.gameletOffer.requiredPermissions)
        ? plan.gameletOffer.requiredPermissions : [],
      requiredConsents: Array.isArray(plan.gameletOffer.requiredConsents)
        ? plan.gameletOffer.requiredConsents : [],
      planId: plan.planId,
      preset,
    };
    return {
      ok: true,
      instance: activeInst,
      event: null,
      gameletLaunch: {
        type: plan.gameletOffer.type,
        title: plan.gameletOffer.title || plan.activityTitle,
        actorId: plan.actorId,
        sceneId: plan.sceneId,
        partnerId: plan.partnerId || null,
        activityContext: launchedActivityContext,
      },
      state: {
        ...state,
        activityInstances: nextInstances,
        nextActivitySeq: nextSeq,
        lastResult: {
          kind: 'activity_gamelet_launched',
          activityId: plan.activityId,
          actionId: plan.actionId,
          instanceId,
          actorId: plan.actorId,
          sceneId: plan.sceneId,
          partnerId: plan.partnerId || null,
          visibility: effectiveVisibility,
          gameletType: plan.gameletOffer.type,
          degraded: plan.degraded,
        },
      },
    };
  }

  return {
    ok: true,
    instance: nextInst,
    event: activityEvent,
    state: {
      ...state,
      actors: { ...state.actors, [plan.actorId]: nextActor },
      scenes: { ...state.scenes, [plan.sceneId]: nextScene },
      switches: sim.nextSwitches,
      activityInstances: instances,
      nextActivitySeq: nextSeq,
      gameletEvents: nextGameletEvents,
      activityStoryInputs: storyInputs.slice(-64),
      lastResult: {
        kind: 'activity_committed',
        activityId: plan.activityId,
        actionId: plan.actionId,
        instanceId,
        actorId: plan.actorId,
        sceneId: plan.sceneId,
        visibility: effectiveVisibility,
        eventId,
        eventVersion,
        traceId,
        degraded: plan.degraded,
      },
    },
  };
}

// Lifecycle transitions: start (suspendable), suspend, decline, resume.
// Never freezes unrelated actors or world ticks!
export function transitionActivityInstance(state, { op, instanceId, activityId, actorId, sceneId, note = '' }) {
  const instances = Array.isArray(state?.activityInstances) ? [...state.activityInstances] : [];
  let nextSeq = Number(state?.nextActivitySeq || 1);
  const tick = Number(state?.tick || 0);

  if (op === 'activity_start') {
    const spec = listActivitySpecs(state).find((s) => s.id === activityId);
    if (!spec) return { ok: false, code: 'UNKNOWN_ACTIVITY' };
    if (!state?.actors?.[actorId]) return { ok: false, code: 'UNKNOWN_ACTOR' };
    if (!state?.scenes?.[sceneId]) return { ok: false, code: 'UNKNOWN_SCENE' };
    const provider = resolveActivityProvider(state, spec);
    if (!provider.ok) return { ok: false, code: provider.code, reason: provider.reason };
    const existing = instances.find(
      (i) => i.activityId === activityId && i.actorId === actorId && i.sceneId === sceneId && i.status === 'active',
    );
    if (existing) return { ok: true, instance: existing, state };
    const inst = {
      schema: ACTIVITY_INSTANCE_SCHEMA,
      instanceId: `act_inst_${nextSeq++}`,
      activityId: spec.id,
      activityVersion: spec.version,
      title: spec.title,
      kind: spec.kind,
      actorId,
      sceneId,
      providerId: provider.activeProviderId,
      degraded: provider.degraded,
      status: 'active',
      round: 0,
      startedTick: tick,
      updatedTick: tick,
      note: String(note || '已开始，可随时暂挂或退出').slice(0, 120),
      visibility: spec.visibility,
    };
    instances.push(inst);
    return {
      ok: true,
      instance: inst,
      state: {
        ...state,
        activityInstances: instances,
        nextActivitySeq: nextSeq,
        lastResult: { kind: 'activity_started', instanceId: inst.instanceId, activityId: spec.id, actorId, sceneId },
      },
    };
  }

  const idx = instances.findIndex((i) => i.instanceId === instanceId);
  if (idx < 0) return { ok: false, code: 'UNKNOWN_ACTIVITY_INSTANCE' };
  const cur = instances[idx];

  if (op === 'activity_suspend') {
    if (cur.status !== 'active') return { ok: false, code: 'ACTIVITY_NOT_ACTIVE' };
    const next = { ...cur, status: 'suspended', updatedTick: tick, note: String(note || '已暂挂，不影响其他角色与世界运行').slice(0, 120) };
    instances[idx] = next;
    return {
      ok: true,
      instance: next,
      state: { ...state, activityInstances: instances, lastResult: { kind: 'activity_suspended', instanceId } },
    };
  }

  if (op === 'activity_resume') {
    if (cur.status !== 'suspended' && cur.status !== 'active') return { ok: false, code: 'ACTIVITY_NOT_RESUMABLE' };
    const next = { ...cur, status: 'active', updatedTick: tick, note: String(note || '已恢复进行').slice(0, 120) };
    instances[idx] = next;
    return {
      ok: true,
      instance: next,
      state: { ...state, activityInstances: instances, lastResult: { kind: 'activity_resumed', instanceId } },
    };
  }

  if (op === 'activity_decline') {
    if (cur.status === 'settled') return { ok: false, code: 'ACTIVITY_ALREADY_SETTLED' };
    const next = { ...cur, status: 'declined', updatedTick: tick, note: String(note || '已婉拒并退出').slice(0, 120) };
    instances[idx] = next;
    return {
      ok: true,
      instance: next,
      state: { ...state, activityInstances: instances, lastResult: { kind: 'activity_declined', instanceId } },
    };
  }

  return { ok: false, code: 'UNKNOWN_ACTIVITY_OP' };
}

export function upsertActivitySpec(state, rawSpec) {
  const checked = validateActivitySpec(rawSpec);
  if (!checked.ok) return checked;
  const spec = { ...checked.spec, authored: true };
  const prev = isPlainObj(state?.activities) ? state.activities : {};
  return {
    ok: true,
    spec,
    state: {
      ...state,
      activities: { ...prev, [spec.id]: spec },
      lastResult: { kind: 'activity_spec_saved', activityId: spec.id, title: spec.title },
    },
  };
}
