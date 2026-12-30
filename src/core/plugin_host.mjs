// src/core/plugin_host.mjs - RPG Maker MZ-inspired Plugin Architecture (manifest, typed params,
// commands, lifecycle hooks, enable/disable, hot-swappable extensions — ZERO hardcoded bloat).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Supports:
//   - Built-in core plugins (compositor, audio_foley, iceberg_sim, weather_particles,
//     nonbinary_gamelets, txt_dispatcher, guardrails_pacing).
//   - Custom user plugins registered dynamically with typed parameters, commands & hook listeners.
//   - Strict hook execution order & per-plugin enable/disable without breaking other plugins.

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
