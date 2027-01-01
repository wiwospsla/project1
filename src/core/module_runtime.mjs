// src/core/module_runtime.mjs
// Pure canonical module provider compatibility & normalization helper.
// No parallel registry, no side effects, no IO — reads/normalizes existing KV shapes only.

export const PROVIDER_KEYS = Object.freeze({
  world: 'world_module_provider_state',
  oc: 'oc_module_provider_state',
  rp: 'rp_module_provider_state',
  story: 'story_module_provider_state',
  gamelet: 'gamelet_module_provider_state',
  activity: 'activity_module_provider_state',
  director: 'director_module_provider_state',
  asset: 'asset_module_provider_state',
  production: 'production_module_provider_state',
  preference: 'preference_module_provider_state',
  backup: 'backup_module_provider_state',
  terra_atlas: 'terra_atlas_module_provider_state',
});

// reads/writes classify real storage boundaries with explicit prefixes:
//   bare name  = real rp_kv key (e.g. world_sim_plus_state, asset_slots)
//   field:     = property inside a KV document (e.g. field:unified_studio_state.actors)
//   module:    = pure core module, not persisted KV (e.g. module:actor_identity)
//   table:     = SQLite table outside rp_kv (e.g. table:uploaded_assets)
//   path:      = filesystem path/directory (e.g. path:db.sqlite, path:backups)
// Original key names are preserved after prefixes so readers and UI remain accurate.
export const BACKBONE_MODULE_SPECS = Object.freeze([
  Object.freeze({
    id: 'world',
    moduleCode: '01',
    title: '世界与主体',
    providerId: 'studio.world',
    version: '1.0.0',
    label: '内置世界规则引擎',
    contractLevel: 'domain_plan',
    readOnly: false,
    reads: Object.freeze([
      'world_sim_plus_state',
      'field:unified_studio_state.actors',
      'field:unified_studio_state.scenes',
    ]),
    writes: Object.freeze(['world_sim_plus_state']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['author', 'ally', 'rival']),
    optionalDeps: Object.freeze(['oc', 'story']),
    affectedOps: Object.freeze(['world_apply', 'world_edit']),
    routePrefixes: Object.freeze(['/api/world-model']),
    uiEntry: '/?studioCat=world_sim',
    degradationNote: '停用或主版本不兼容时仅阻断世界规则写入，草稿与独立人格保留。',
  }),
  Object.freeze({
    id: 'oc',
    moduleCode: '02',
    title: '哲学与人格',
    providerId: 'studio.oc',
    version: '1.0.0',
    label: '内置主体人格引擎',
    contractLevel: 'domain_plan',
    readOnly: false,
    reads: Object.freeze(['oc_mind_graph_state', 'module:actor_identity']),
    writes: Object.freeze(['oc_mind_graph_state']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['author', 'ally', 'rival']),
    optionalDeps: Object.freeze(['world', 'story']),
    affectedOps: Object.freeze(['oc_apply', 'oc_edit']),
    routePrefixes: Object.freeze(['/api/oc-sim']),
    uiEntry: '/?studioCat=oc_lab',
    degradationNote: '停用或主版本不兼容时仅阻断人格图谱写入，人物馆独立收藏与世界编辑保留。',
  }),
  Object.freeze({
    id: 'rp',
    moduleCode: '03-04',
    title: '主线互动与记忆时间线（共用RP路由）',
    providerId: 'studio.rp',
    version: '1.0.0',
    label: '内置主线RP引擎',
    contractLevel: 'partial',
    readOnly: false,
    reads: Object.freeze(['rp_mainline_state', 'story_process_state', 'oc_mind_graph_state']),
    // rp_routes.mjs commitWorld writes rp_mainline_state, world_sim_plus_state,
    // and all 11 runtimeKeys entries (unified_studio_state .. daily_rhythm_state).
    writes: Object.freeze([
      'rp_mainline_state',
      'world_sim_plus_state',
      'unified_studio_state',
      'story_process_state',
      'oc_mind_graph_state',
      'emergence_state',
      'director_state',
      'director_trust',
      'gear_bus_state',
      'festival_state',
      'duel_state',
      'last_settlement',
      'daily_rhythm_state',
    ]),
    operations: Object.freeze(['resolve', 'apply']),
    observers: Object.freeze(['player', 'author']),
    optionalDeps: Object.freeze(['world', 'oc', 'story', 'preference']),
    affectedOps: Object.freeze(['rp_turn', 'rp_set_var', 'rp_lore', 'rp_preset']),
    routePrefixes: Object.freeze(['/api/rp']),
    uiEntry: '/',
    degradationNote: '停用或主版本不兼容时阻断主线推进/变量/设定写入；读取状态与存档/读档/撤回/重置安全恢复操作保留。人物馆独立生活与收藏保持可用。',
  }),
  Object.freeze({
    id: 'story',
    moduleCode: '05',
    title: '外置故事引擎（含06星图/剧本台）',
    providerId: 'studio.story',
    version: '1.0.0',
    label: '内置故事编排引擎',
    contractLevel: 'full',
    readOnly: false,
    reads: Object.freeze(['story_process_state', 'world_sim_plus_state', 'oc_mind_graph_state']),
    // oc_story_routes.mjs also writes world_sim_plus_state and unified_studio_state.pluginRegistry.
    writes: Object.freeze(['story_process_state', 'world_sim_plus_state', 'unified_studio_state']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['author', 'player']),
    optionalDeps: Object.freeze(['world', 'oc', 'activity']),
    affectedOps: Object.freeze(['story_apply', 'story_export_draft']),
    routePrefixes: Object.freeze(['/api/story-process']),
    uiEntry: '/?studioCat=story_process',
    degradationNote: '停用或主版本不兼容时仅阻断故事与星图连线写入，旧档结构自动归一且保持可读。',
  }),
  Object.freeze({
    id: 'gamelet',
    moduleCode: '07',
    title: '玩法与博弈（工作台结算）',
    providerId: 'studio.gamelet',
    version: '1.0.0',
    label: '内置博弈引擎',
    contractLevel: 'full',
    readOnly: false,
    reads: Object.freeze([
      'field:unified_studio_state.activeGamelet',
      'field:unified_studio_state.actors',
      'unified_studio_state',
    ]),
    writes: Object.freeze(['unified_studio_state']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['player', 'author']),
    optionalDeps: Object.freeze(['world', 'activity']),
    affectedOps: Object.freeze(['launch_gamelet', 'step_gamelet', 'resume_gamelet', 'backbone_apply_gamelet']),
    routePrefixes: Object.freeze(['/api/studio/action']),
    uiEntry: '/?studioCat=play',
    degradationNote: '停用或主版本不兼容时阻断博弈开局与结算，工作台其余面板与历史事件可读。',
  }),
  Object.freeze({
    id: 'activity',
    moduleCode: '07',
    title: '玩法与博弈（日常活动与条件发现）',
    providerId: 'studio.activity',
    version: '1.0.0',
    label: '内置日常活动引擎',
    contractLevel: 'domain_plan',
    readOnly: false,
    reads: Object.freeze([
      'unified_studio_state',
      'world_sim_plus_state',
      'field:unified_studio_state.actors',
    ]),
    writes: Object.freeze(['unified_studio_state']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['player', 'author']),
    optionalDeps: Object.freeze(['world', 'gamelet']),
    affectedOps: Object.freeze([
      'activity_plan',
      'activity_commit',
      'activity_start',
      'activity_suspend',
      'activity_resume',
      'activity_decline',
    ]),
    routePrefixes: Object.freeze(['/api/studio/action']),
    uiEntry: '/?studioCat=play',
    degradationNote: '停用或主版本不兼容时阻断活动预演提交，活动目录发现降级为只读状态提示。',
  }),
  Object.freeze({
    id: 'director',
    moduleCode: '08',
    title: '导演与演出',
    providerId: 'studio.director',
    version: '1.0.0',
    label: '内置导演台引擎',
    contractLevel: 'partial',
    readOnly: false,
    // assets refers to SQLite table uploaded_assets (mondstadt_rpg_server.mjs).
    reads: Object.freeze(['director_boards', 'director_work_index', 'table:uploaded_assets']),
    writes: Object.freeze(['director_boards', 'director_work_index']),
    operations: Object.freeze(['resolve', 'apply']),
    observers: Object.freeze(['author', 'player']),
    optionalDeps: Object.freeze(['asset', 'story']),
    affectedOps: Object.freeze(['board_save', 'work_create', 'work_update', 'work_delete']),
    routePrefixes: Object.freeze(['/api/board', '/api/works']),
    uiEntry: '/director',
    degradationNote: '停用或主版本不兼容时阻断画板与作品写入，已保存独立作品与播放清单只读保留。',
  }),
  Object.freeze({
    id: 'asset',
    moduleCode: '09',
    title: '素材与 AI 助手（素材管线）',
    providerId: 'studio.asset',
    version: '1.0.0',
    label: '内置素材管线',
    contractLevel: 'partial',
    readOnly: false,
    // uploaded_assets is a SQLite table; asset_slots & unified_studio_state are real rp_kv writes.
    reads: Object.freeze(['table:uploaded_assets', 'asset_slots', 'asset_meta_map', 'director_work_index']),
    writes: Object.freeze(['table:uploaded_assets', 'asset_slots', 'asset_meta_map', 'unified_studio_state']),
    operations: Object.freeze(['resolve', 'apply']),
    observers: Object.freeze(['author']),
    optionalDeps: Object.freeze(['production', 'director']),
    affectedOps: Object.freeze(['asset_upload', 'asset_clear', 'asset_gc']),
    routePrefixes: Object.freeze(['/api/assets']),
    uiEntry: '/?studioCat=assets_audit',
    degradationNote: '停用或主版本不兼容时阻断上传/清理/非预演GC写入，素材引用审计与dryRun预演只读保留。',
  }),
  Object.freeze({
    id: 'production',
    moduleCode: '09-10',
    title: '素材与工作台（独立制作控制层）',
    providerId: 'studio.production',
    version: '1.0.0',
    label: '内置制作控制层',
    contractLevel: 'domain_plan',
    readOnly: false,
    reads: Object.freeze(['production_jobs_v1', 'asset_meta_map']),
    writes: Object.freeze(['production_jobs_v1', 'asset_meta_map']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['author']),
    optionalDeps: Object.freeze(['asset', 'director', 'oc']),
    affectedOps: Object.freeze([
      'production_import',
      'production_meta_update',
      'production_job_create',
      'production_job_retry',
      'production_adopt_apply',
    ]),
    routePrefixes: Object.freeze(['/api/production']),
    uiEntry: '/?studioCat=assets_audit',
    degradationNote: '停用或主版本不兼容时阻断导入/改元数据/生成/重试/采用写入，状态/库查询/预演与任务取消安全操作保留。',
  }),
  Object.freeze({
    id: 'preference',
    moduleCode: '11',
    title: '学习与质量（作者偏好与盲评诊断）',
    providerId: 'studio.preference',
    version: '1.0.0',
    label: '内置偏好与质量诊断',
    contractLevel: 'domain_plan',
    readOnly: false,
    reads: Object.freeze(['author_preferences_v1', 'story_style', 'style_selection_v1', 'story_process_state']),
    writes: Object.freeze(['author_preferences_v1', 'story_style', 'style_selection_v1']),
    operations: Object.freeze(['resolve', 'plan', 'apply']),
    observers: Object.freeze(['author']),
    optionalDeps: Object.freeze(['story', 'director']),
    affectedOps: Object.freeze([
      'preference_save',
      'story_style_save',
      'style_resolve',
      'style_plan',
      'style_apply',
      'blind_pair_create',
      'blind_pair_rate',
      'blind_pair_revoke',
      'blind_pair_adopt',
    ]),
    routePrefixes: Object.freeze(['/api/preferences', '/api/story/style', '/api/style']),
    uiEntry: '/?studioCat=story_process#ss-pref-panel',
    degradationNote: '停用或主版本不兼容时阻断偏好/盲评写入，客观质量诊断与预览/对比（不落盘）及历史负向记录只读保留。',
  }),
  Object.freeze({
    id: 'backup',
    moduleCode: '12',
    title: '性能与维护（全量本地备份与隔离恢复）',
    providerId: 'studio.backup',
    version: '1.0.0',
    label: '内置全量备份引擎',
    contractLevel: 'partial',
    readOnly: false,
    // Filesystem paths/directories managed by full_backup_store.mjs, not rp_kv keys.
    reads: Object.freeze(['path:db.sqlite', 'path:assets']),
    writes: Object.freeze(['path:backups']),
    operations: Object.freeze(['resolve', 'apply']),
    observers: Object.freeze(['author']),
    optionalDeps: Object.freeze([]),
    affectedOps: Object.freeze(['sqlite_checkpoint', 'sqlite_backup', 'full_backup_create', 'full_backup_import', 'full_backup_restore']),
    routePrefixes: Object.freeze(['/api/ops/full-backup', '/api/ops/backup', '/api/ops/checkpoint']),
    uiEntry: '/?studioCat=assets_audit',
    degradationNote: '停用或主版本不兼容时阻断检查点/新建备份/导入/恢复写入，健康检查/列表/校验/预览只读保留。',
  }),
  Object.freeze({
    id: 'terra_atlas',
    moduleCode: '06-atlas',
    title: '星图与剧本台（时间·地点·人物只读沙盘）',
    providerId: 'studio.terra_atlas',
    version: '1.0.0',
    label: '内置只读关系沙盘',
    contractLevel: 'readonly',
    readOnly: true,
    // subject_index is a pure computed index module (src/core/subject_index.mjs).
    reads: Object.freeze(['module:subject_index', 'story_process_state', 'world_sim_plus_state', 'director_work_index']),
    writes: Object.freeze([]),
    operations: Object.freeze(['resolve']),
    observers: Object.freeze(['author', 'player']),
    optionalDeps: Object.freeze(['world', 'story', 'director']),
    affectedOps: Object.freeze(['terra_atlas_resolve', 'terra_atlas_detail']),
    routePrefixes: Object.freeze(['/api/terra-atlas']),
    uiEntry: '/?studioCat=terra_atlas',
    degradationNote: '纯只读聚合视图，不伪造写入 API；停用或版本不兼容时显式返回 503/409 unavailable，原权威库不变。',
  }),
]);

export const BACKBONE_SPEC_MAP = Object.freeze(
  Object.fromEntries(BACKBONE_MODULE_SPECS.map((s) => [s.id, s])),
);

export const PROVIDER_DEFAULTS = Object.freeze(
  Object.fromEntries(
    BACKBONE_MODULE_SPECS.map((s) => [
      s.id,
      Object.freeze({
        enabled: true,
        providerId: s.providerId,
        version: s.version,
        label: s.label,
      }),
    ]),
  ),
);

export function getBackboneModuleSpec(moduleId) {
  return BACKBONE_SPEC_MAP[String(moduleId || '').trim()] || null;
}

export function resolveModuleProviderState(getKv, moduleId) {
  const spec = getBackboneModuleSpec(moduleId);
  if (!spec) return null;
  const kvKey = PROVIDER_KEYS[spec.id];
  const canonical = typeof getKv === 'function' ? getKv(kvKey, null) : null;
  const legacyKey = LEGACY_DISABLED_KEYS[spec.id];
  const legacyDisabled = legacyKey && typeof getKv === 'function'
    ? getKv(legacyKey, undefined)
    : undefined;
  let pluginEnabled;
  if (spec.id === 'story' && typeof getKv === 'function') {
    // Real plugin registry lives at unified_studio_state.pluginRegistry.plugins.core_story_workbench
    // (same source as oc_story_routes.mjs, life_routes.mjs, and gallery_routes.mjs).
    const studio = getKv('unified_studio_state', null);
    const storyPlugin = studio?.pluginRegistry?.plugins?.core_story_workbench;
    if (storyPlugin && typeof storyPlugin.enabled === 'boolean') pluginEnabled = storyPlugin.enabled;
  }
  return resolveCanonicalProviderState({
    canonical,
    legacyDisabled,
    pluginEnabled,
    defaults: PROVIDER_DEFAULTS[spec.id],
  });
}

export function evaluateModuleGate(getKv, moduleId, affectedOperations = null) {
  const spec = getBackboneModuleSpec(moduleId);
  if (!spec) {
    return {
      ok: false,
      status: 404,
      code: 'UNKNOWN_MODULE',
      providerId: String(moduleId || 'unknown'),
      reason: `未知模块「${moduleId}」。`,
    };
  }
  const state = resolveModuleProviderState(getKv, spec.id);
  const ops = Array.isArray(affectedOperations) && affectedOperations.length
    ? affectedOperations
    : spec.affectedOps;
  return evaluateProviderGate(state, spec.version, ops);
}

export function buildBackboneRuntimeStatus(getKv) {
  const modules = BACKBONE_MODULE_SPECS.map((spec) => {
    const state = resolveModuleProviderState(getKv, spec.id);
    const gate = evaluateProviderGate(state, spec.version, spec.affectedOps);
    const status = gate.ok
      ? 'active'
      : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled');
    return {
      id: spec.id,
      moduleCode: spec.moduleCode,
      title: spec.title,
      contractLevel: spec.contractLevel,
      readOnly: spec.readOnly,
      status,
      enabled: state.enabled,
      providerId: state.providerId,
      version: state.version,
      expectedVersion: spec.version,
      label: state.label,
      source: state.source,
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      reads: spec.reads,
      writes: spec.writes,
      operations: spec.operations,
      observers: spec.observers,
      optionalDeps: spec.optionalDeps,
      affectedOps: spec.affectedOps,
      routePrefixes: spec.routePrefixes,
      uiEntry: spec.uiEntry,
      degradationNote: spec.degradationNote,
    };
  });
  const degraded = modules.filter((m) => m.status !== 'active');
  return {
    ok: true,
    schema: 'p1.backbone_runtime_status.v1',
    summary: {
      total: modules.length,
      active: modules.length - degraded.length,
      disabled: modules.filter((m) => m.status === 'disabled').length,
      versionMismatch: modules.filter((m) => m.status === 'version_mismatch').length,
      fullContract: modules.filter((m) => m.contractLevel === 'full').length,
      domainPlanContract: modules.filter((m) => m.contractLevel === 'domain_plan').length,
      partialContract: modules.filter((m) => m.contractLevel === 'partial').length,
      readonlyContract: modules.filter((m) => m.contractLevel === 'readonly').length,
    },
    degradedIds: degraded.map((m) => m.id),
    modules,
  };
}

export const LEGACY_DISABLED_KEYS = Object.freeze({
  world: 'provider_world_disabled',
  story: 'provider_story_disabled',
});

export function semverMajor(version) {
  const s = String(version ?? '').trim();
  const m = /^v?(\d+)(?:\.\d+)?(?:\.\d+)?/i.exec(s);
  return m ? m[1] : '';
}

export function isCompatibleVersion(actualVersion, expectedVersion) {
  const actualMajor = semverMajor(actualVersion);
  const expectedMajor = semverMajor(expectedVersion);
  return Boolean(actualMajor && expectedMajor && actualMajor === expectedMajor);
}

/**
 * Resolve canonical provider state for a module.
 * Precedence:
 *   1. Canonical KV object (`*_module_provider_state`) when present as a plain object.
 *   2. Plugin registry fallback (for story only, when canonical `enabled` is not a boolean).
 *   3. Legacy boolean disabled flag (`provider_world_disabled` / `provider_story_disabled`)
 *      ONLY when canonical state is absent (or lacks a boolean `enabled`).
 *   4. Default provider object.
 */
export function resolveCanonicalProviderState({
  canonical = null,
  legacyDisabled = undefined,
  pluginEnabled = undefined,
  defaults = {},
} = {}) {
  const hasCanonical = Boolean(canonical && typeof canonical === 'object' && !Array.isArray(canonical));
  const saved = hasCanonical ? canonical : {};

  let enabled;
  let source;
  if (typeof saved.enabled === 'boolean') {
    enabled = saved.enabled;
    source = 'canonical';
  } else if (typeof pluginEnabled === 'boolean') {
    enabled = pluginEnabled;
    source = 'plugin_registry';
  } else if (typeof legacyDisabled === 'boolean') {
    enabled = !legacyDisabled;
    source = 'legacy_flag';
  } else {
    enabled = defaults.enabled !== false;
    source = 'default';
  }

  const providerId = typeof saved.providerId === 'string' && saved.providerId.trim()
    ? saved.providerId.trim().slice(0, 64)
    : String(defaults.providerId || 'studio.default');
  const version = typeof saved.version === 'string' && saved.version.trim()
    ? saved.version.trim().slice(0, 24)
    : String(defaults.version || '1.0.0');
  const label = typeof saved.label === 'string' && saved.label.trim()
    ? saved.label.trim().slice(0, 60)
    : String(defaults.label || providerId);

  return Object.freeze({
    enabled,
    providerId,
    version,
    label,
    source,
  });
}

/**
 * Evaluate runtime availability and honest human-readable reason for a resolved provider.
 */
export function evaluateProviderGate(providerState, expectedVersion, affectedOperations = []) {
  const providerId = providerState?.providerId || 'unknown';
  const version = String(providerState?.version || expectedVersion || '1.0.0');
  const expectedMajor = semverMajor(expectedVersion);
  const actualMajor = semverMajor(version);

  if (providerState?.enabled === false) {
    return {
      ok: false,
      status: 503,
      code: 'PROVIDER_DISABLED',
      providerId,
      version,
      expectedVersion,
      affectedOperations: [...affectedOperations],
      reason: `提供者「${providerState.label || providerId}」已停用，受影响操作暂不可用；本地草稿与独立生活数据已保留。`,
      preserved: { standaloneEditable: true, draftsPreserved: true },
    };
  }

  if (!isCompatibleVersion(version, expectedVersion)) {
    return {
      ok: false,
      status: 409,
      code: 'PROVIDER_VERSION_MISMATCH',
      providerId,
      version,
      expectedVersion,
      expectedMajor,
      actualMajor,
      affectedOperations: [...affectedOperations],
      reason: `替换提供者「${providerState.label || providerId}」版本 ${version} 与预期主版本 ${expectedMajor}.x 不兼容，受影响操作已在本地拦截；请恢复或替换为兼容版本。`,
      preserved: { readOnlyData: true, draftsPreserved: true },
    };
  }

  return {
    ok: true,
    status: 200,
    code: 'OK',
    providerId,
    version,
    expectedVersion,
    affectedOperations: [],
    reason: '',
  };
}

/**
 * Build canonical next provider object from a route mutation body.
 */
export function buildNextProviderState(cur, body, defaults, altPrefix = 'studio.alt') {
  const op = String(body?.op || 'update');
  const baseVersion = String(defaults?.version || '1.0.0');
  if (op === 'reset' || op === 'recover') {
    return {
      enabled: defaults.enabled !== false,
      providerId: defaults.providerId,
      version: baseVersion,
      label: defaults.label,
    };
  }
  if (op === 'disable') {
    return {
      enabled: false,
      providerId: cur.providerId,
      version: cur.version,
      label: cur.label,
    };
  }
  if (op === 'enable') {
    return {
      enabled: true,
      providerId: cur.providerId,
      version: cur.version,
      label: cur.label,
    };
  }
  if (op === 'replace') {
    const nextId = String(body?.providerId || altPrefix).trim().slice(0, 64) || altPrefix;
    const nextVer = String(body?.version || baseVersion).trim().slice(0, 24) || baseVersion;
    const nextLabel = String(body?.label || `替换提供者 (${nextId})`).trim().slice(0, 60);
    return {
      enabled: body?.enabled !== false,
      providerId: nextId,
      version: nextVer,
      label: nextLabel,
    };
  }
  return {
    enabled: typeof body?.enabled === 'boolean' ? body.enabled : cur.enabled,
    providerId: typeof body?.providerId === 'string' && body.providerId.trim()
      ? body.providerId.trim().slice(0, 64)
      : cur.providerId,
    version: typeof body?.version === 'string' && body.version.trim()
      ? body.version.trim().slice(0, 24)
      : cur.version,
    label: typeof body?.label === 'string' && body.label.trim()
      ? body.label.trim().slice(0, 60)
      : cur.label,
  };
}

/**
 * Derive life/gallery compatible provider view from canonical provider states.
 * Never invents state — returns exact status (`active` | `disabled` | `version_mismatch`) plus legacy booleans.
 */
export function buildLifeProviderStatus(worldState, storyState, expectedWorldVersion = '1.0.0', expectedStoryVersion = '1.0.0') {
  const worldGate = evaluateProviderGate(worldState, expectedWorldVersion, ['duty', 'sim']);
  const storyGate = evaluateProviderGate(storyState, expectedStoryVersion, ['memories', 'story_links']);
  const worldStatus = worldGate.ok ? 'active' : (worldGate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled');
  const storyStatus = storyGate.ok ? 'active' : (storyGate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled');
  return {
    worldDisabled: !worldGate.ok,
    storyDisabled: !storyGate.ok,
    providers: {
      world: worldStatus,
      story: storyStatus,
      life: 'active',
    },
    providerDetails: {
      world: {
        ...worldState,
        status: worldStatus,
        compatible: worldGate.code !== 'PROVIDER_VERSION_MISMATCH',
        expectedVersion: expectedWorldVersion,
        reason: worldGate.reason,
      },
      story: {
        ...storyState,
        status: storyStatus,
        compatible: storyGate.code !== 'PROVIDER_VERSION_MISMATCH',
        expectedVersion: expectedStoryVersion,
        reason: storyGate.reason,
      },
      life: {
        enabled: true,
        providerId: 'studio.life',
        version: '1.0.0',
        label: '内置角色独立生活引擎',
        status: 'active',
        compatible: true,
        expectedVersion: '1.0.0',
        reason: '',
      },
    },
  };
}

/**
 * Fail-closed local single-author authorization check matching /api/story-process/apply.
 * Missing or non-author authorization is rejected with AUTHORIZATION_REQUIRED (403).
 */
export function hasAuthorAuthorization(body) {
  return body?.authorization?.observer === 'author';
}
