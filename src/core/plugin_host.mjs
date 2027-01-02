// src/core/plugin_host.mjs - RPG Maker MZ-inspired Plugin Architecture (manifest, typed params,
// commands, lifecycle hooks, enable/disable, hot-swappable extensions — ZERO hardcoded bloat).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Supports:
//   - Built-in core plugins (compositor, audio_foley, iceberg_sim, weather_particles,
//     nonbinary_gamelets, txt_dispatcher, guardrails_pacing).
//   - Custom user plugins registered dynamically with typed parameters, commands & hook listeners.
//   - Strict hook execution order & per-plugin enable/disable without breaking other plugins.
import { validateWithSchema } from './schema_validate.mjs';

export const PLUGIN_HOOKS = Object.freeze([
  'onTick', 'onTurnBefore', 'onTurnAfter', 'onIcebergEmerge', 'onBundleExecute', 'onRenderFrame', 'onAudioEvent',
]);

export const BUILTIN_PLUGINS = Object.freeze([
  {
    id: 'core_compositor',
    name: '分层渲染合成器（监视器）',
    category: '渲染与画面',
    version: '1.0.0',
    enabled: true,
    description: '实时 Canvas2D 合成背景、粒子、角色、光缝遮罩、镜头推拉与字幕。',
    params: {
      fpsCap: { type: 'number', label: '帧率上限', value: 60, min: 15, max: 60 },
      vignetteStrength: { type: 'number', label: '暗角强度', value: 0.45, min: 0, max: 1 },
      enableShake: { type: 'boolean', label: '高张力微震', value: true },
    },
    hooks: ['onRenderFrame'],
    commands: [{ id: 'camera_push', label: '镜头推近' }, { id: 'flash_cut', label: '闪白转场' }],
  },
  {
    id: 'core_weather',
    name: '天气与光影粒子',
    category: '渲染与画面',
    version: '1.0.0',
    enabled: true,
    description: '随场景与张力动态生成雨线、飘雪、浮尘与门缝冷光束。',
    params: {
      mode: { type: 'select', label: '默认氛围', value: 'auto', options: ['auto', 'rain', 'snow', 'dust'] },
      density: { type: 'number', label: '粒子密度', value: 48, min: 8, max: 120 },
    },
    hooks: ['onRenderFrame'],
    commands: [{ id: 'set_weather', label: '切换天气' }],
  },
  {
    id: 'core_audio_foley',
    name: '程序化音效与氛围混音',
    category: '声音与节奏',
    version: '1.0.0',
    enabled: true,
    description: '原生 Web Audio 实时合成雨风底噪、门吱呀声、警戒脉冲与落子点击（零外部音频）。',
    params: {
      muted: { type: 'boolean', label: '全局静音', value: false },
      volume: { type: 'number', label: '主音量', value: 0.35, min: 0, max: 1 },
    },
    hooks: ['onAudioEvent', 'onIcebergEmerge'],
    commands: [{ id: 'play_door_creak', label: '播放门吱呀声' }, { id: 'play_pulse', label: '播放警戒低音' }],
  },
  {
    id: 'core_iceberg_sim',
    name: '故事冰山后台仿真核',
    category: '规则与仿真',
    version: '1.0.0',
    enabled: true,
    description: '每拍自动推进冰山水下暗流、生效公约数、越线触发结合体与磁铁下游链。',
    params: {
      autoApplyPassive: { type: 'boolean', label: '水下公约数自动生效', value: true },
      autoEmergeExec: { type: 'boolean', label: '出水自动执行结合体', value: true },
    },
    hooks: ['onTick', 'onTurnAfter', 'onIcebergEmerge'],
    commands: [{ id: 'step_iceberg', label: '手动推进冰山' }],
  },
  {
    id: 'core_nonbinary_gamelets',
    name: '非二分博弈桌面扩展包',
    category: '玩法与博弈',
    version: '1.0.0',
    enabled: true,
    description: '挂载多钟竞速（含恶魔交易/闪回）、心理暗出、分寸拉扯四曲线与战术对峙。',
    params: {
      defaultGamelet: {
        type: 'select', label: '默认博弈桌面', value: 'progress_clocks',
        options: ['progress_clocks', 'wits_duel', 'beat_tension', 'tactical_duel'],
      },
    },
    hooks: ['onBundleExecute'],
    commands: [{ id: 'open_gamelet', label: '开启博弈桌' }],
  },
  {
    id: 'core_guardrails',
    name: '防 OOC 与节奏呼吸护栏',
    category: '规则与仿真',
    version: '1.0.0',
    enabled: true,
    description: '约束盲区隔离、防连续高压疲劳、把群组红线注入演出台词。',
    params: {
      hideBlindSpot: { type: 'boolean', label: '严格隔离角色盲区', value: true },
      maxHighStreak: { type: 'number', label: '连续高压上限拍数', value: 3, min: 1, max: 10 },
    },
    hooks: ['onTurnBefore'],
    commands: [{ id: 'add_guardrail', label: '添加群组红线' }],
  },
]);

export function createPluginRegistry(initial = BUILTIN_PLUGINS) {
  const plugins = {};
  for (const p of initial) {
    plugins[p.id] = JSON.parse(JSON.stringify(p));
  }
  return { schema: 'p1.plugin_registry.v1', plugins };
}

export function ensurePluginRegistry(state) {
  if (state?.pluginRegistry?.schema === 'p1.plugin_registry.v1') {
    const merged = { ...state.pluginRegistry.plugins };
    for (const bp of BUILTIN_PLUGINS) {
      if (!merged[bp.id]) merged[bp.id] = JSON.parse(JSON.stringify(bp));
    }
    return { schema: 'p1.plugin_registry.v1', plugins: merged };
  }
  return createPluginRegistry();
}

export function registerCustomPlugin(registry, def = {}) {
  const id = String(def.id || '').trim().replace(/[^a-z0-9_]/gi, '_');
  if (!id) return { ok: false, code: 'EMPTY_PLUGIN_ID' };
  const schemaRes = validateWithSchema('plugin_manifest', def);
  if (!schemaRes.ok) {
    return {
      ok: false,
      code: schemaRes.code,
      errors: schemaRes.errors,
      summary: schemaRes.summary,
    };
  }
  const name = String(def.name || id).trim().slice(0, 48);
  const category = String(def.category || '自定义扩展').trim().slice(0, 24);
  const hooks = Array.isArray(def.hooks) ? def.hooks.filter((h) => PLUGIN_HOOKS.includes(h)) : [];
  const params = def.params && typeof def.params === 'object' ? JSON.parse(JSON.stringify(def.params)) : {};
  const commands = Array.isArray(def.commands) ? def.commands.map((c) => ({ ...c })) : [];
  const plugin = {
    id,
    name,
    category,
    version: String(def.version || '1.0.0').slice(0, 16),
    enabled: def.enabled !== false,
    custom: true,
    description: String(def.description || '自定义扩展插件').slice(0, 140),
    params,
    hooks,
    commands,
  };
  return { ok: true, id, registry: { ...registry, plugins: { ...registry.plugins, [id]: plugin } } };
}

export function togglePluginEnabled(registry, pluginId, enabled = undefined) {
  const cur = registry?.plugins?.[pluginId];
  if (!cur) return { ok: false, code: 'UNKNOWN_PLUGIN' };
  const nextVal = enabled === undefined ? !cur.enabled : Boolean(enabled);
  return {
    ok: true,
    enabled: nextVal,
    registry: { ...registry, plugins: { ...registry.plugins, [pluginId]: { ...cur, enabled: nextVal } } },
  };
}

export function setPluginParam(registry, pluginId, paramKey, value) {
  const cur = registry?.plugins?.[pluginId];
  if (!cur) return { ok: false, code: 'UNKNOWN_PLUGIN' };
  const spec = cur.params?.[paramKey];
  if (!spec) return { ok: false, code: 'UNKNOWN_PLUGIN_PARAM' };
  let coerced = value;
  if (spec.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, code: 'INVALID_PARAM_VALUE' };
    coerced = Math.max(spec.min ?? -1e9, Math.min(spec.max ?? 1e9, n));
  } else if (spec.type === 'boolean') {
    coerced = Boolean(value);
  } else if (spec.type === 'select' && Array.isArray(spec.options) && !spec.options.includes(value)) {
    return { ok: false, code: 'INVALID_PARAM_OPTION' };
  }
  const nextParams = { ...cur.params, [paramKey]: { ...spec, value: coerced } };
  return {
    ok: true,
    value: coerced,
    registry: { ...registry, plugins: { ...registry.plugins, [pluginId]: { ...cur, params: nextParams } } },
  };
}

// Project data configures providers. Only the host binds them to operations.
const bindings = new Map([
  ['gamelet.moves', 'core_nonbinary_gamelets'],
  ['simulation.tick', 'core_iceberg_sim'],
  ['stage.compose', 'core_compositor'],
]);

export function resolveCapability(state, capability, major = 1) {
  const providerId = bindings.get(capability);
  const ref = { capability, major, providerId };
  if (!providerId) return { ...ref, ok:false, code:'UNKNOWN_CAPABILITY' };
  const registry = state?.pluginRegistry;
  if (registry && registry.schema !== 'p1.plugin_registry.v1') return { ...ref, ok:false, code:'UNKNOWN_REGISTRY' };
  const plugin = ensurePluginRegistry(state).plugins[providerId];
  if (plugin.custom || plugin.id !== providerId) return { ...ref, ok:false, code:'UNBOUND_PROVIDER' };
  if (major !== 1 || !/^1\.\d+\.\d+$/.test(plugin.version)) return { ...ref, ok:false, code:'UNSUPPORTED_VERSION' };
  if (plugin.enabled !== true) return { ...ref, ok:false, code:'PLUGIN_DISABLED' };
  return { ...ref, ok:true, version:plugin.version };
}

export function isPluginEnabled(state, pluginId) {
  const reg = ensurePluginRegistry(state);
  return Boolean(reg.plugins?.[pluginId]?.enabled);
}

export function getPluginParam(state, pluginId, paramKey, fallback = undefined) {
  const reg = ensurePluginRegistry(state);
  const val = reg.plugins?.[pluginId]?.params?.[paramKey]?.value;
  return val === undefined ? fallback : val;
}

// Fire a lifecycle hook across all enabled plugins subscribing to hookName.
export function collectPluginHookTrace(registry, hookName, payload = {}) {
  if (!PLUGIN_HOOKS.includes(hookName)) return [];
  const hits = [];
  for (const p of Object.values(registry?.plugins || {})) {
    if (!p.enabled || !Array.isArray(p.hooks) || !p.hooks.includes(hookName)) continue;
    hits.push({ pluginId: p.id, name: p.name, hook: hookName, summary: payload.summary || '' });
  }
  return hits;
}

// --- Version negotiation & replaceable plugin slots (host-level declarations only) ---

export const SLOT_SCHEMA = 'p1.plugin_slot.v1';

export const SLOT_CAPABILITIES = Object.freeze([
  'graph.render',
  'render.geometry',
  'render.keyframe',
  'export.film',
  'policy.hook',
]);

export const SLOT_PROVIDERS = Object.freeze({
  'graph.render': Object.freeze([
    Object.freeze({
      id: 'cytoscape',
      capability: 'graph.render',
      version: '1.0.0',
      label: 'Cytoscape 图渲染槽位（声明）',
      license: 'MIT',
    }),
    Object.freeze({
      id: 'graph_svg',
      capability: 'graph.render',
      version: '1.0.0',
      label: 'SVG 图渲染替代实现（声明）',
      license: 'MIT(项目自有)',
    }),
  ]),
  'render.geometry': Object.freeze([
    Object.freeze({
      id: 'rigby2d',
      capability: 'render.geometry',
      version: '4.2.0',
      label: 'Rigby2D 骨骼几何求值器',
      license: 'MIT OR Apache-2.0',
    }),
  ]),
  'render.keyframe': Object.freeze([
    Object.freeze({
      id: 'theatre',
      capability: 'render.keyframe',
      version: '0.7.2',
      label: 'Theatre.js 关键帧插值器',
      license: 'Apache-2.0',
    }),
  ]),
  'export.film': Object.freeze([
    Object.freeze({
      id: 'p1_film',
      capability: 'export.film',
      version: '1.0.0',
      label: 'P1 离线影像导出器',
      license: 'MIT(项目自有)',
    }),
  ]),
  'policy.hook': Object.freeze([
    Object.freeze({
      id: 'plugin_registry',
      capability: 'policy.hook',
      version: '1.0.0',
      label: 'P1 插件注册表钩子总线',
      license: 'MIT(项目自有)',
    }),
  ]),
});

function parseSemverParts(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(version ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function resolveSlotEntry(capability, providerId) {
  const list = SLOT_PROVIDERS[capability];
  if (!Array.isArray(list)) return null;
  if (!providerId) return list[0] || null;
  return list.find((p) => p.id === providerId) || null;
}

export function negotiateSlot(state, { capability, required = { major: 1, minor: null } } = {}) {
  if (!SLOT_CAPABILITIES.includes(capability)) {
    return { ok: false, capability, providerId: '', version: '', code: 'UNKNOWN_CAPABILITY' };
  }
  const list = SLOT_PROVIDERS[capability];
  if (!Array.isArray(list) || !list.length) {
    return { ok: false, capability, providerId: '', version: '', code: 'NO_PROVIDER' };
  }
  const boundId = state?.pluginSlots?.[capability]?.providerId;
  const entry = boundId ? resolveSlotEntry(capability, boundId) : list[0];
  if (!entry) {
    return { ok: false, capability, providerId: String(boundId || ''), version: '', code: 'NO_PROVIDER' };
  }
  const pluginEntry = state?.pluginRegistry?.plugins?.[entry.id];
  if (pluginEntry && pluginEntry.enabled === false) {
    return { ok: false, capability, providerId: entry.id, version: entry.version, code: 'PLUGIN_DISABLED' };
  }
  const parsed = parseSemverParts(entry.version);
  const reqMajor = required && Number.isInteger(required.major) ? required.major : null;
  if (reqMajor !== null && (!parsed || parsed.major !== reqMajor)) {
    return { ok: false, capability, providerId: entry.id, version: entry.version, code: 'INCOMPATIBLE_MAJOR' };
  }
  const reqMinor = required && Number.isInteger(required.minor) ? required.minor : null;
  if (reqMinor !== null && (!parsed || parsed.minor < reqMinor)) {
    return { ok: false, capability, providerId: entry.id, version: entry.version, code: 'INCOMPATIBLE_MINOR' };
  }
  return { ok: true, capability, providerId: entry.id, version: entry.version, code: 'OK' };
}

export function bindSlot(state, { capability, providerId } = {}) {
  if (!SLOT_CAPABILITIES.includes(capability)) {
    return { ok: false, code: 'UNKNOWN_CAPABILITY', capability, providerId: String(providerId || '') };
  }
  const target = resolveSlotEntry(capability, providerId);
  if (!providerId || !target || target.capability !== capability) {
    return { ok: false, code: 'UNKNOWN_PROVIDER', capability, providerId: String(providerId || '') };
  }
  const curId = state?.pluginSlots?.[capability]?.providerId || SLOT_PROVIDERS[capability]?.[0]?.id || '';
  if (curId === providerId) {
    return { ok: true, unchanged: true, capability, providerId, state };
  }
  const currentEntry = resolveSlotEntry(capability, curId);
  const curParts = parseSemverParts(currentEntry?.version);
  const nextParts = parseSemverParts(target.version);
  if (!curParts || !nextParts || curParts.major !== nextParts.major) {
    return { ok: false, code: 'INCOMPATIBLE_MAJOR', capability, providerId };
  }
  const nextSlots = { ...(state?.pluginSlots || {}), [capability]: { providerId } };
  const nextState = { ...(state || {}), pluginSlots: nextSlots };
  return { ok: true, unchanged: false, capability, providerId, version: target.version, state: nextState };
}

export function disableSlotProvider(state, { capability, providerId } = {}) {
  const baseReg = ensurePluginRegistry(state);
  const targetId = providerId || state?.pluginSlots?.[capability]?.providerId || SLOT_PROVIDERS[capability]?.[0]?.id || '';
  if (!targetId) {
    return { ok: false, code: 'UNKNOWN_PROVIDER', capability, providerId: '' };
  }
  const slotEntry = resolveSlotEntry(capability, targetId);
  const existing = baseReg.plugins[targetId];
  const nextEntry = existing
    ? { ...existing, enabled: false }
    : {
      id: targetId,
      name: slotEntry?.label || targetId,
      category: '插件槽',
      version: slotEntry?.version || '1.0.0',
      enabled: false,
      custom: true,
      description: '由 disableSlotProvider 创建的槽位停用记录。',
      params: {},
      hooks: [],
      commands: [],
    };
  const nextReg = { ...baseReg, plugins: { ...baseReg.plugins, [targetId]: nextEntry } };
  return { ok: true, capability, providerId: targetId, enabled: false, state: { ...(state || {}), pluginRegistry: nextReg } };
}

export function slotReport(state) {
  const slots = SLOT_CAPABILITIES.map((capability) => {
    const candidates = (SLOT_PROVIDERS[capability] || []).map((p) => {
      const regEntry = state?.pluginRegistry?.plugins?.[p.id];
      return {
        id: p.id,
        version: p.version,
        label: p.label,
        license: p.license,
        enabled: regEntry ? regEntry.enabled !== false : true,
      };
    });
    const first = SLOT_PROVIDERS[capability]?.[0];
    const parsed = parseSemverParts(first?.version);
    const required = { major: parsed ? parsed.major : 1, minor: null };
    const res = negotiateSlot(state, { capability, required });
    return {
      capability,
      providerId: res.providerId,
      version: res.version,
      ok: res.ok,
      code: res.code,
      candidates,
    };
  });
  return { schema: SLOT_SCHEMA, slots };
}
