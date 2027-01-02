// src/core/unified_studio_store.mjs - Unified blank-capable Studio state bridging M1-M4 cores.
// Zero default story text required! Holds actors (ActorCard), scenes (SceneCard), event pages (VM),
// active non-binary gamelet overlay, and vibe history in ONE serializable project object.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import {
  createActorCard,
  createSceneCard,
  tickSceneBackground,
  interactWithActor,
  SOLO_INTERACTION_CATALOG,
} from './entity_cards.mjs';
import {
  scheduleGamelets, resumeGamelet, availableGameletMoves,
  stepClocksGamelet,
  stepWitsDuel,
  stepBeatTension,
  stepTacticalDuelGamelet,
  applyGameletVectorToActor,
} from './gamelet_engine.mjs';
import {
  siftDramaticBeats,
  projectDualLens,
  compareCounterfactualBranches,
  listInFlightSignals,
  scrubToTick,
  explainStockWhy,
} from './deduction_layer.mjs';
import {
  matchHighestEventPage,
  executeVmCommands,
  lintEventPages,
} from './world_vm.mjs';
import {
  compileVibeToPatch,
  describeVibeFromState,
} from './vibe_compiler.mjs';
import { applyAuthoringOp } from './studio_authoring_ops.mjs';
import { applySlotOp } from './studio_slot_ops.mjs';
import { applyCubeOp } from './studio_cube_ops.mjs';
import { applyEgoOp } from './studio_ego_ops.mjs';
import {
  ensureExternalEgo,
  syncExternalEgoFromStudio,
  stepExternalEgo,
  EGO_STATUS_ZH,
  EGO_PLANE_ROLE_ZH,
} from './external_ego.mjs';
import { resolveStoryProcess } from './narrative_gear.mjs';
import { runCubeRuntimeTick } from './cube_runtime.mjs';
import {
  ensurePluginRegistry, resolveCapability,
  registerCustomPlugin,
  togglePluginEnabled,
  setPluginParam,
  collectPluginHookTrace,
  slotReport,
} from './plugin_host.mjs';
import {
  createDefaultSlotHub,
  executeActionSlot,
  projectChatBubbles,
  projectLetterDossier,
  exportProjectBundle,
  importProjectBundle,
  TYPED_SLOTS,
} from './plugin_slots.mjs';
import { createEmptyCube, CUBE_WATER_ZH, CUBE_FORM_ZH } from './cube_architecture.mjs';
import { listAllSlots, VM_OP_CATALOG, LAYER_ZH, DECAY_MODE_ZH, TRIGGER_ZH, GAMELET_ZH } from './slot_registry.mjs';
import { projectStudioBackbone } from './studio_backbone_adapter.mjs';
import {
  projectGameletEvent,
  projectGameletEvents,
} from './gamelet_event_projection.mjs';
export { projectGameletEvent, projectGameletEvents };
import {
  listActivitySpecs,
  discoverActivities,
  upsertActivitySpec,
  transitionActivityInstance,
  commitActivityPlan,
  verifyActivityGameletGuards,
  appendActivityTimelineEntry,
  TRUSTED_RESOLUTION_PROVIDERS,
} from './activity_engine.mjs';
import { buildModeTreeSummary } from './mode_composition.mjs';
import { buildAssetCoordinatesSummary } from './asset_classifier.mjs';
import { buildPuppetsSummary } from './puppet_rig.mjs';

const DEFAULT_SLOT_HUB = createDefaultSlotHub();

export const STUDIO_STATE_SCHEMA = 'p1.studio_state.v1';
export const STUDIO_STATE_VERSION = 1;
const STUDIO_SCHEMA_FAMILY_RE = /^p1\.studio_state\.v(\d+)$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const STUDIO_STATE_UPCASTERS = [
  {
    from: 0,
    to: 1,
    up: (doc) => ({
      ...doc,
      schema: STUDIO_STATE_SCHEMA,
      version: 1,
    }),
  },
];

function schemaUnsupportedResult(state, reason, extra = {}) {
  const schema = isPlainObject(state) && typeof state.schema === 'string' ? state.schema : null;
  const fromVersion = isPlainObject(state) ? (state.version ?? null) : null;
  return {
    ok: false,
    code: extra.code || 'STUDIO_SCHEMA_UNSUPPORTED',
    readOnly: true,
    schema,
    fromSchema: schema,
    fromVersion,
    toVersion: extra.toVersion ?? STUDIO_STATE_VERSION,
    reason,
    state,
    rawState: state,
    ...(extra.details ? { details: extra.details } : {}),
  };
}

export function normalizeStudioState(state, opts = {}) {
  if (state === null || state === undefined) {
    return {
      ok: true,
      code: 'OK',
      state: createEmptyStudioState(),
      schema: STUDIO_STATE_SCHEMA,
      version: STUDIO_STATE_VERSION,
      fromSchema: null,
      fromVersion: null,
      toVersion: STUDIO_STATE_VERSION,
      migrated: false,
      createdEmpty: true,
    };
  }
  if (!isPlainObject(state)) {
    return schemaUnsupportedResult(state, 'state_not_object');
  }
  const rawSchema = typeof state.schema === 'string' ? state.schema.trim() : '';
  const match = rawSchema ? STUDIO_SCHEMA_FAMILY_RE.exec(rawSchema) : null;
  if (!match) {
    return schemaUnsupportedResult(state, 'unrecognized_schema');
  }
  const schemaVer = Number(match[1]);
  const targetVersion = Number.isInteger(opts.targetVersion) && opts.targetVersion >= 0
    ? opts.targetVersion
    : STUDIO_STATE_VERSION;
  if (!Number.isSafeInteger(schemaVer) || schemaVer > targetVersion) {
    return schemaUnsupportedResult(state, 'schema_version_newer_than_supported', {
      code: 'STUDIO_SCHEMA_UNSUPPORTED',
      toVersion: targetVersion,
      details: { schemaVersion: schemaVer, targetVersion },
    });
  }
  const hasExplicitVersion = state.version !== undefined && state.version !== null;
  if (hasExplicitVersion && (!Number.isInteger(state.version) || state.version < 0)) {
    return schemaUnsupportedResult(state, 'invalid_version_field', {
      code: 'STUDIO_SCHEMA_VERSION_UNSUPPORTED',
      toVersion: targetVersion,
      details: { version: state.version },
    });
  }
  if (hasExplicitVersion && state.version > targetVersion) {
    return schemaUnsupportedResult(state, 'version_newer_than_supported', {
      code: 'STUDIO_SCHEMA_VERSION_UNSUPPORTED',
      toVersion: targetVersion,
      details: { version: state.version, targetVersion },
    });
  }
  const fromVersion = hasExplicitVersion ? state.version : (schemaVer === 1 ? 0 : schemaVer);
  if (schemaVer === targetVersion && fromVersion === targetVersion && rawSchema === state.schema) {
    let nextState = state;
    if (nextState.modes === undefined) nextState = { ...nextState, modes: {} };
    if (nextState.assetCoordinates === undefined) nextState = { ...nextState, assetCoordinates: {} };
    if (nextState.puppets === undefined) nextState = { ...nextState, puppets: {} };
    return {
      ok: true,
      code: 'OK',
      state: nextState,
      schema: state.schema,
      version: targetVersion,
      fromSchema: state.schema,
      fromVersion,
      toVersion: targetVersion,
      migrated: false,
    };
  }
  const chain = Array.isArray(opts.upcasters) ? opts.upcasters : STUDIO_STATE_UPCASTERS;
  let current = { ...state };
  let ver = fromVersion;
  while (ver < targetVersion) {
    const step = chain.find((m) => m && m.from === ver && typeof m.up === 'function');
    if (!step) {
      return schemaUnsupportedResult(state, 'upcast_step_missing', {
        code: 'STUDIO_SCHEMA_UNSUPPORTED',
        toVersion: targetVersion,
        details: { missingFrom: ver, targetVersion },
      });
    }
    let next;
    try {
      next = step.up({ ...current });
    } catch (err) {
      return schemaUnsupportedResult(state, 'upcast_step_failed', {
        code: 'STUDIO_SCHEMA_UNSUPPORTED',
        toVersion: targetVersion,
        details: { stepFrom: ver, error: err instanceof Error ? err.message : String(err) },
      });
    }
    if (!isPlainObject(next)) {
      return schemaUnsupportedResult(state, 'upcast_step_failed', {
        code: 'STUDIO_SCHEMA_UNSUPPORTED',
        toVersion: targetVersion,
        details: { stepFrom: ver, error: 'upcaster_must_return_object' },
      });
    }
    const nextVer = Number.isInteger(step.to) && step.to > ver ? step.to : ver + 1;
    const nextSchema = nextVer === STUDIO_STATE_VERSION ? STUDIO_STATE_SCHEMA : `p1.studio_state.v${nextVer}`;
    current = { ...next, schema: nextSchema, version: nextVer };
    ver = nextVer;
  }
  const finalSchema = ver === STUDIO_STATE_VERSION ? STUDIO_STATE_SCHEMA : `p1.studio_state.v${ver}`;
  if (current.schema !== finalSchema || current.version !== ver) {
    current = { ...current, schema: finalSchema, version: ver };
  }
  if (current.modes === undefined) {
    current = { ...current, modes: {} };
  }
  if (current.assetCoordinates === undefined) {
    current = { ...current, assetCoordinates: {} };
  }
  if (current.puppets === undefined) {
    current = { ...current, puppets: {} };
  }
  return {
    ok: true,
    code: 'OK',
    state: current,
    schema: current.schema,
    version: current.version,
    fromSchema: state.schema,
    fromVersion,
    toVersion: ver,
    migrated: true,
  };
}

export function createEmptyStudioState() {
  const actor = createActorCard({
    id: 'oc_1',
    name: '未命名角色',
    archetype: '可随时重写',
    defense: '沉默核对事实后再表态',
    beliefs: { knows: [], suspects: [], misreads: [], blindSpot: '' },
  });
  const scene = createSceneCard({
    id: 'sc_1',
    name: '未命名场景',
    occupants: ['oc_1'],
  });
  return {
    schema: STUDIO_STATE_SCHEMA,
    version: STUDIO_STATE_VERSION,
    tick: 0, lifeTick: 0,
    actors: { oc_1: actor },
    scenes: { sc_1: scene },
    switches: {},
    pages: [
      {
        id: 'pg_ambient',
        label: '常规并行检测',
        priority: 0,
        trigger: 'parallel',
        condition: {},
        commands: [],
      },
      {
        id: 'pg_high_tension',
        label: '高张力防御介入',
        priority: 40,
        trigger: 'autorun',
        condition: { stockCmp: { scope: 'actor', targetId: 'oc_1', key: 'arousal', op: '>=', value: 65 } },
        commands: [{ op: 'launch_gamelet', gameletType: 'wits_duel', title: '防线对峙' }],
      },
    ],
    activeActorId: 'oc_1',
    activeSceneId: 'sc_1',
    activeGamelet: null,
    pendingGamelets: [], nextGameletSeq: 1,
    lastResult: null,
    vibeHistory: [],
    auBranches: [],
    cube: createEmptyCube(),
    ego: ensureExternalEgo(null),
    modes: {},
    assetCoordinates: {},
    puppets: {},
    pluginRegistry: ensurePluginRegistry({}),
  };
}

export function buildStudioSnapshot(state) {
  const norm = normalizeStudioState(state);
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      readOnly: true,
      schema: norm.schema,
      fromSchema: norm.fromSchema,
      fromVersion: norm.fromVersion,
      toVersion: norm.toVersion,
      reason: norm.reason,
      ...(norm.details ? { details: norm.details } : {}),
      rawState: norm.rawState,
      state: norm.state,
    };
  }
  const st = norm.state;
  const actorsArr = Object.values(st.actors || {});
  const scenesArr = Object.values(st.scenes || {});
  const activeActor = st.actors?.[st.activeActorId] || actorsArr[0] || null;
  const activeScene = st.scenes?.[st.activeSceneId] || scenesArr[0] || null;
  const vmMatch = matchHighestEventPage(st.pages || [], {
    actors: st.actors, scenes: st.scenes, switches: st.switches,
  });
  const lint = lintEventPages(st.pages || [], { actors: st.actors, scenes: st.scenes });
  const beats = siftDramaticBeats({ actors: actorsArr, scenes: scenesArr, dynState: activeActor?.dynamics });
  const dualLens = activeActor ? projectDualLens(activeActor, activeScene) : null;
  const vibe = describeVibeFromState({ actor: activeActor, scene: activeScene });
  const inFlight = activeScene ? listInFlightSignals(activeScene.dynamics).map((s) => ({ ...s, scope: 'scene' })) : [];
  const actorInFlight = activeActor ? listInFlightSignals(activeActor.dynamics).map((s) => ({ ...s, scope: 'actor' })) : [];
  const gameletEvents = projectGameletEvents(st);
  return {
    ok: true,
    schema: st.schema,
    version: st.version,
    preset: st.preset || 'windblume',
    backbone: projectStudioBackbone(st, { actorId:st.activeGamelet ? st.activeGamelet.actorId : st.activeActorId }),
    tick: st.tick || 0,
    activeActorId: activeActor?.id || '',
    activeSceneId: activeScene?.id || '',
    gameletEvents,
    activityCatalog: listActivitySpecs(st).map(({ id, version, kind, title, summary, resolution, visibility, tags, authored }) =>
      ({ id, version, kind, title, summary, resolution, visibility, tags, authored })),
    activityDiscovery: activeActor && activeScene
      ? discoverActivities(st, { actorId: activeActor.id, sceneId: activeScene.id, observer: 'player', slot: st.slot || 'default' })
      : null,
    activityStoryInputs: Array.isArray(st.activityStoryInputs) ? st.activityStoryInputs.slice(-32) : [],
    activityProviders: Object.values(TRUSTED_RESOLUTION_PROVIDERS),
    actors: actorsArr.map((a) => ({
      id: a.id, name: a.name, archetype: a.archetype, defense: a.defense,
      memoryCount: a.memories.length, relations: a.relations,
      stocks: Object.fromEntries(Object.entries(a.dynamics.stocks).map(([k, s]) => [k.split('.')[1] || k, s])),
      switches: a.dynamics.switches,
      historyRange: {
        min: a.dynamics.history[0]?.tick ?? 0,
        max: a.dynamics.history[a.dynamics.history.length - 1]?.tick ?? 0,
      },
      memories: a.memories,
      beliefs: a.beliefs, heard: a.heard || [],
      gameletResults: gameletEvents.filter(ev => ev.actorId === a.id),
    })),
    scenes: scenesArr.map((sc) => ({
      id: sc.id, name: sc.name, visibility: sc.visibility, occupants: sc.occupants,
      exits: sc.exits || [],
      selfSwitches: sc.selfSwitches, traces: sc.traces,
      stocks: Object.fromEntries(Object.entries(sc.dynamics.stocks).map(([k, s]) => [k.split('.')[1] || k, s])),
      switches: sc.dynamics.switches,
    })),
    pages: st.pages || [],
    vmMatch,
    lint,
    beats,
    dualLens,
    vibe,
    inFlight: [...inFlight, ...actorInFlight],
    soloCatalog: Object.values(SOLO_INTERACTION_CATALOG),
    activeGamelet: st.activeGamelet,
    pendingGamelets: (st.pendingGamelets || []).map(({ instanceId, title, type, round, actorId, sceneId }) =>
      ({ instanceId, title, type, round, actorId, sceneId })),
    capabilities: ['gamelet.moves', 'simulation.tick', 'stage.compose'].map(key => resolveCapability(st, key)),
    detachedMoves: st.activeGamelet && resolveCapability(st, 'gamelet.moves').ok
      ? availableGameletMoves({ ...st.activeGamelet, actorId:null, sceneId:null }) : [],
    gameletMoves: resolveCapability(st, 'gamelet.moves').ok
      ? availableGameletMoves(st.activeGamelet, st.actors[st.activeGamelet?.actorId]) : [],
    lastResult: st.lastResult,
    vibeHistory: (st.vibeHistory || []).slice(-6).reverse(),
    auBranches: (st.auBranches || []).map((b) => ({
      id: b.id, kind: b.kind || 'studio', hasRpFrame: Boolean(b.rpBranch),
      label: b.label,
      tick: b.tick || 0,
      actorCount: Object.keys(b.actors || {}).length,
      sceneCount: Object.keys(b.scenes || {}).length,
    })),
    switches: { ...(st.switches || {}) },
    stageAudio: st.stageAudio || null,
    lastVmTrace: Array.isArray(st.lastVmTrace) ? st.lastVmTrace.slice(-24) : [],
    recipes: RPG_RECIPES,
    commonEvents: st.commonEvents || {},
    slots: listAllSlots(st),
    cube: st.cube && st.cube.schema === 'p1.story_cube.v1' ? st.cube : createEmptyCube(),
    ego: syncExternalEgoFromStudio(st, { sp: resolveStoryProcess(st) }),
    modes: buildModeTreeSummary(st),
    assetCoordinates: buildAssetCoordinatesSummary(st),
    puppets: buildPuppetsSummary(st),
    pluginRegistry: ensurePluginRegistry(st),
    pluginSlotReport: slotReport(st),
    chatBubbles: projectChatBubbles(st),
    letterDossier: projectLetterDossier(st),
    causalTrace: st.lastCausalTrace || [],
    causalTraceCount: (st.causalTraceLog || []).length,
    valueChargeHistory: (st.valueChargeHistory || []).slice(-10),
    pluginSlotsMeta: TYPED_SLOTS.map((s) => ({
      slot: s,
      contributions: (DEFAULT_SLOT_HUB.contributions[s] || []).map((c) => ({
        pluginId: c.pluginId, id: c.id, label: c.label, zIndex: c.zIndex, schema: c.schema || null,
      })),
    })),
    zhDict: {
      layers: LAYER_ZH,
      decayModes: DECAY_MODE_ZH,
      triggers: TRIGGER_ZH,
      gamelets: GAMELET_ZH,
      vmOps: VM_OP_CATALOG,
      waterLevels: CUBE_WATER_ZH,
      forms: CUBE_FORM_ZH,
      egoStatus: EGO_STATUS_ZH,
      egoPlaneRoles: EGO_PLANE_ROLE_ZH,
    },
  };
}

const STARTER_ACTORS = [
  ['oc_wendy', '温迪', '吟游诗人', '以歌谣与玩笑回避正面回答'],
  ['oc_jean', '琴', '代理团长', '先公务后私情，以条文自持'],
  ['oc_diluc', '迪卢克', '酒馆主', '冷面寡言，用行动代替解释'],
];
const STARTER_SCENES = [['sc_square', '风花广场'], ['sc_angel', '天使的馈赠'], ['sc_pier', '果酒湖栈桥']];
const STARTER_ICE = [
  { id: 'ice_famine', label: '北境粮荒', domain: '民生', emergence: 48, surfaceAt: 40, emergeAt: 75, ratePerTick: 2 },
  { id: 'ice_poem', label: '无名诗签旧约', domain: '旧约', emergence: 35, surfaceAt: 45, emergeAt: 80, ratePerTick: 1 },
  { id: 'ice_tax', label: '暗巷酒税风声', domain: '暗线', emergence: 62, surfaceAt: 40, emergeAt: 85, ratePerTick: 2 },
];
const STARTER_BUNDLES = [
  ['bnd_open', '风花开幕', '风花广场彩带升起，温迪在人群中试音。'],
  ['bnd_tavern', '酒馆密谈', '天使的馈赠后厅，迪卢克压低声音谈起酒税。'],
  ['bnd_pier', '栈桥之约', '果酒湖栈桥，琴带来一份未署名的诗签。'],
];
const STARTER_CLIPS = [
  ['bnd_open', 'trk_visual', 0], ['bnd_tavern', 'trk_event', 3], ['bnd_pier', 'trk_cast', 6],
];

function loadStarterWindblume(cur) {
  const actors = {};
  for (const [id, name, archetype, defense] of STARTER_ACTORS) actors[id] = createActorCard({ id, name, archetype, defense });
  const scenes = {};
  STARTER_SCENES.forEach(([id, name], i) => {
    scenes[id] = createSceneCard({ id, name, occupants: [STARTER_ACTORS[i][0]] });
  });
  const keepA = Object.fromEntries(Object.entries(cur.actors || {}).filter(([, a]) => a.name !== '未命名角色'));
  const keepS = Object.fromEntries(Object.entries(cur.scenes || {}).filter(([, x]) => x.name !== '未命名场景'));
  let st = {
    ...cur, actors: { ...keepA, ...actors }, scenes: { ...keepS, ...scenes },
    activeActorId: 'oc_wendy', activeSceneId: 'sc_square',
  };
  const steps = [
    ...STARTER_ICE.map((node) => ({ op: 'cube_upsert_iceberg', node })),
    ...STARTER_BUNDLES.map(([id, label, summary]) => ({
      op: 'cube_upsert_bundle',
      bundle: {
        id, label, category: '剧情', form: 'dialogue',
        triggerFacet: { mode: 'action', summary },
        artFacet: { label, intro: '淡入', outro: '留痕定格', frames: [], maskFilter: '' },
      },
    })),
    ...STARTER_CLIPS.map(([refId, trackId, startTick]) => ({
      op: 'cube_place_timeline',
      placement: { id: `pl_${refId}`, refKind: 'bundle', refId, trackId, startTick, duration: 3 },
    })),
  ];
  for (const stp of steps) {
    const r = applyCubeOp(st, stp.op, stp);
    if (!r.ok) return r;
    st = r.state;
  }
  return { ok: true, state: { ...st, lastResult: { kind: 'starter_loaded', preset: 'windblume' } } };
}

// ---- Composable RPG recipes (Lego builder): pure data templates, applied ONLY through existing ops ----
// Stocks attach to the active actor (VM pulse/stockCmp resolve `<actorId>.<key>`); icebergs/bundles/clips go via
// applyCubeOp; stocks via applyAuthoringOp('add_custom_axis'); pages via applyAuthoringOp('upsert_page').
const pulse = (aid, key, delta, reason) => ({ op: 'pulse_stock', scope: 'actor', targetId: aid, key, delta, reason });
const setSw = (key, value) => ({ op: 'set_switch', key, value });
const stockCmp = (aid, key, op, value) => ({ stockCmp: { scope: 'actor', targetId: aid, key, op, value } });
const RECIPE_TEMPLATES = [
  {
    id: 'shop_item',
    label: '金币与道具经济',
    desc: '金币买止血药剂，药剂回体力；酒馆柜台可随时开关。',
    tags: ['经济', '道具', '商店'],
    stocks: [
      { key: 'gold', label: '金币', value: 120, min: 0, max: 9999 },
      { key: 'hp', label: '体力', value: 80, min: 0, max: 100 },
      { key: 'potion', label: '止血药剂', value: 2, min: 0, max: 99 },
    ],
    switches: { shop_open: true },
    icebergs: [],
    bundles: [{
      id: 'bnd_recipe_counter', label: '酒馆柜台', category: '经济', form: 'dialogue',
      triggerFacet: { mode: 'action', summary: '玩家走到柜台前' },
      artFacet: { label: '酒馆柜台', intro: '淡入', outro: '留痕定格', frames: [], maskFilter: '' },
    }],
    clips: [],
    pages: (aid) => [
      {
        id: 'pg_recipe_shop_buy', label: '买药剂：金币-30，药剂+1', priority: 20, trigger: 'action',
        condition: { switchTrue: 'shop_open' },
        commands: [pulse(aid, 'gold', -30, '买药剂'), pulse(aid, 'potion', 1, '买药剂')],
      },
      {
        id: 'pg_recipe_shop_drink', label: '喝药剂：药剂-1，体力+25', priority: 20, trigger: 'action',
        condition: stockCmp(aid, 'potion', '>=', 1),
        commands: [pulse(aid, 'potion', -1, '喝药剂'), pulse(aid, 'hp', 25, '喝药剂')],
      },
    ],
  },
  {
    id: 'quest_hidden',
    label: '任务与隐藏支线',
    desc: '交付旧信涨声望，并解锁一条由冰山承载的暗线。',
    tags: ['任务', '支线', '冰山'],
    stocks: [{ key: 'reputation', label: '声望', value: 0, min: 0, max: 100 }],
    switches: { quest_letter_open: true, quest_letter_done: false, quest_secret_clue: false },
    icebergs: [{
      id: 'ice_recipe_old_letter', label: '旧信暗线', domain: '暗线', emergence: 42, surfaceAt: 40, emergeAt: 75,
      ratePerTick: 2, waterLevel: 'surfacing',
    }],
    bundles: [],
    clips: [{
      id: 'pl_recipe_old_letter', refKind: 'iceberg', refId: 'ice_recipe_old_letter', trackId: 'trk_event',
      startTick: 2, duration: 3,
    }],
    pages: (aid) => [
      {
        id: 'pg_recipe_quest_deliver', label: '交付旧信：声望+10', priority: 30, trigger: 'action',
        condition: { switchTrue: 'quest_letter_open' },
        commands: [setSw('quest_letter_done', true), setSw('quest_letter_open', false), pulse(aid, 'reputation', 10, '交付旧信')],
      },
      {
        id: 'pg_recipe_quest_secret', label: '隐藏支线：暗线已现', priority: 25, trigger: 'autorun',
        condition: { switchTrue: 'quest_letter_done' },
        commands: [setSw('quest_secret_clue', true)],
      },
    ],
  },
  {
    id: 'day_night_cycle',
    label: '昼夜天气与音乐过渡',
    desc: '时刻推进到入夜即切暗调与雨声开关并触发 play_bgm 淡出；破晓恢复晴日并淡出停乐；BGM 淡入淡出原语已接线。',
    tags: ['昼夜', '天气', '氛围'],
    stocks: [{ key: 'clock_hour', label: '时刻', value: 18, min: 0, max: 24 }],
    switches: { is_night: false, is_raining: false },
    icebergs: [{
      id: 'ice_recipe_night_fog', label: '夜雾将起', domain: '天象', emergence: 30, surfaceAt: 40, emergeAt: 75,
      ratePerTick: 2,
    }],
    bundles: [],
    clips: [],
    pages: (aid) => [
      {
        id: 'pg_recipe_night_fall', label: '入夜切换：暗调、雨声与 BGM 淡出', priority: 20, trigger: 'autorun',
        condition: stockCmp(aid, 'clock_hour', '>=', 18),
        commands: [
          setSw('is_night', true), setSw('is_raining', true),
          { op: 'play_bgm', url: '', fadeMs: 900, label: '入夜·雨声淡出停乐', stop: true },
        ],
      },
      {
        id: 'pg_recipe_dawn', label: '破晓恢复：晴日与静音淡出', priority: 20, trigger: 'autorun',
        condition: stockCmp(aid, 'clock_hour', '<', 6),
        commands: [
          setSw('is_night', false), setSw('is_raining', false),
          { op: 'play_bgm', url: '', fadeMs: 700, label: '破晓·晴日淡出停乐', stop: true },
        ],
      },
    ],
  },
  {
    id: 'dice_check',
    label: '跑团检定与博弈',
    desc: '勇气够高可强行通过；受挫则张力反噬。（确定性规则，无随机骰。）',
    tags: ['跑团', '检定', '博弈'],
    stocks: [
      { key: 'courage', label: '勇气', value: 50, min: 0, max: 100 },
      { key: 'tension', label: '张力', value: 20, min: 0, max: 100 },
    ],
    switches: { check_passed: false, check_fumbled: false },
    icebergs: [],
    bundles: [{
      id: 'bnd_recipe_check', label: '检定结果', category: '博弈', form: 'dialogue',
      triggerFacet: { mode: 'action', summary: '发起一次检定' },
      artFacet: { label: '检定结果', intro: '淡入', outro: '留痕定格', frames: [], maskFilter: '' },
    }],
    clips: [{ id: 'pl_recipe_check', refKind: 'bundle', refId: 'bnd_recipe_check', trackId: 'trk_event', startTick: 4, duration: 2 }],
    pages: (aid) => [
      {
        id: 'pg_recipe_check_push', label: '高勇气强行通过', priority: 30, trigger: 'action',
        condition: stockCmp(aid, 'courage', '>=', 60),
        commands: [setSw('check_passed', true), pulse(aid, 'courage', -10, '强行通过')],
      },
      {
        id: 'pg_recipe_check_backlash', label: '受挫引发反噬', priority: 20, trigger: 'action',
        condition: stockCmp(aid, 'courage', '<', 40),
        commands: [setSw('check_fumbled', true), pulse(aid, 'tension', 15, '受挫反噬')],
      },
    ],
  },
  {
    id: 'custom_stat_decay',
    label: '自定义状态与理智衰减',
    desc: '理智随时间向基线衰减；跌破阈值触发失衡。',
    tags: ['状态', '衰减', '理智'],
    // decayPerTick=-2 maps to the engine's step decay: every 2 ticks pull 2 points toward baseline 60.
    stocks: [{ key: 'sanity', label: '理智', value: 90, min: 0, max: 100, baseline: 60, tau: 2, decayMode: 'step', stepDecay: 2 }],
    switches: { sanity_low: false },
    icebergs: [{
      id: 'ice_recipe_mind_crack', label: '心绪裂隙', domain: '心理', emergence: 28, surfaceAt: 40, emergeAt: 75,
      ratePerTick: 4,
    }],
    bundles: [],
    clips: [],
    pages: (aid) => [
      {
        id: 'pg_recipe_sanity_low', label: '理智告急触发失衡', priority: 30, trigger: 'autorun',
        condition: stockCmp(aid, 'sanity', '<=', 30),
        commands: [setSw('sanity_low', true)],
      },
    ],
  },
];

export const RPG_RECIPES = RECIPE_TEMPLATES.map((t) => ({
  id: t.id,
  label: t.label,
  desc: t.desc,
  tags: t.tags,
  wires: {
    stocks: t.stocks.map((s) => s.label),
    switches: Object.keys(t.switches),
    pages: t.pages('_').map((p) => p.label),
    icebergs: t.icebergs.map((n) => n.label),
    bundles: t.bundles.map((b) => b.label),
    clips: t.clips.length,
  },
}));

function applyRecipeTemplate(cur, recipeId, aid) {
  const tpl = RECIPE_TEMPLATES.find((t) => t.id === recipeId);
  if (!tpl) return { ok: false, code: 'UNKNOWN_RECIPE' };
  if (!cur.actors[aid]) return { ok: false, code: 'UNKNOWN_ACTOR' };
  const added = { stocks: 0, switches: 0, pages: 0, icebergs: 0, bundles: 0, clips: 0 };
  let st = cur;
  for (const s of tpl.stocks) {
    if (st.actors[aid].dynamics.stocks[`${aid}.${s.key}`]) continue;
    const r = applyAuthoringOp(st, 'add_custom_axis', { scope: 'actor', ...s }, { actorId: aid, sceneId: st.activeSceneId });
    if (!r.ok) return r;
    st = r.state;
    added.stocks += 1;
  }
  for (const [key, value] of Object.entries(tpl.switches)) {
    if (st.switches?.[key] !== undefined) continue;
    st = { ...st, switches: { ...(st.switches || {}), [key]: value } };
    added.switches += 1;
  }
  for (const pg of tpl.pages(aid)) {
    if ((st.pages || []).some((p) => p.id === pg.id)) continue;
    const r = applyAuthoringOp(st, 'upsert_page', pg, { actorId: aid, sceneId: st.activeSceneId });
    if (!r.ok) return r;
    st = r.state;
    added.pages += 1;
  }
  for (const node of tpl.icebergs) {
    if (st.cube?.icebergNodes?.[node.id]) continue;
    const r = applyCubeOp(st, 'cube_upsert_iceberg', { node });
    if (!r.ok) return r;
    st = r.state;
    added.icebergs += 1;
  }
  for (const bundle of tpl.bundles) {
    if (st.cube?.facetBundles?.[bundle.id]) continue;
    const r = applyCubeOp(st, 'cube_upsert_bundle', { bundle });
    if (!r.ok) return r;
    st = r.state;
    added.bundles += 1;
  }
  for (const placement of tpl.clips) {
    if ((st.cube?.timelinePlacements || []).some((p) => p.id === placement.id)) continue;
    const r = applyCubeOp(st, 'cube_place_timeline', { placement });
    if (!r.ok) return r;
    st = r.state;
    added.clips += 1;
  }
  st = { ...st, lastResult: { kind: 'recipe_applied', recipeId, label: tpl.label, added } };
  return { ok: true, state: st, added };
}

import { actorBinding, bindingTaken } from './actor_identity.mjs';

export function applyStudioAction(state, body = {}, ocGraph = null) {
  const norm = normalizeStudioState(state);
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      readOnly: true,
      schema: norm.schema,
      fromSchema: norm.fromSchema,
      fromVersion: norm.fromVersion,
      toVersion: norm.toVersion,
      reason: norm.reason,
      ...(norm.details ? { details: norm.details } : {}),
      rawState: norm.rawState,
      state: norm.state,
    };
  }
  const cur = norm.state;
  const op = String(body.op || '').trim();
  const actorId = String(body.actorId || cur.activeActorId || Object.keys(cur.actors)[0] || 'oc_1');
  const sceneId = String(body.sceneId || cur.activeSceneId || Object.keys(cur.scenes)[0] || 'sc_1');

  if (op === 'reset_empty') {
    return { ok: true, state: createEmptyStudioState() };
  }
  if (op === 'load_starter_windblume') return loadStarterWindblume(cur);
  if (op === 'link_actor_oc') {
    const actor = cur.actors[body.actorId];
    if (!actor?.beliefs) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const id = body.ocId;
    if (id !== null) {
      const nodes = (ocGraph?.nodes || []).filter(n => n.kind === 'oc');
      if (!id || nodes.filter(n => n.id === id).length !== 1) return { ok: false, code: 'UNKNOWN_OC' };
      if (bindingTaken(Object.values(cur.actors), id, actor.id)) return { ok: false, code: 'OC_ALREADY_LINKED' };
    }
    const actors = { ...cur.actors, [actor.id]: { ...actor, linkedOcId: id } };
    return { ok: true, state: { ...cur, actors, lastResult: { kind: op, actorId: actor.id, ocId: id } } };
  }
  if (op === 'create_actor') {
    const id = String(body.id || `oc_${Object.keys(cur.actors).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    if (Object.hasOwn(cur.actors, id) || id === '__proto__') return { ok: false, code: 'ACTOR_ID_IN_USE' };
    if (bindingTaken(Object.values(cur.actors), actorBinding({ id }))) return { ok: false, code: 'OC_ALREADY_LINKED' };
    const card = createActorCard({
      id,
      name: String(body.name || id).slice(0, 32),
      archetype: String(body.archetype || '').slice(0, 48),
      defense: String(body.defense || '沉默核对事实后再表态').slice(0, 100),
    });
    const actor = { ...card, independent: true };
    let nextScenes = cur.scenes;
    if (body.sceneId && cur.scenes[body.sceneId]) {
      const targetScene = cur.scenes[body.sceneId];
      const occ = Array.isArray(targetScene.occupants) ? targetScene.occupants : [];
      if (!occ.includes(id)) {
        nextScenes = { ...cur.scenes, [body.sceneId]: { ...targetScene, occupants: [...occ, id] } };
      }
    }
    return { ok: true, state: { ...cur, actors: { ...cur.actors, [id]: actor }, scenes: nextScenes, activeActorId: id } };
  }
  if (op === 'create_scene') {
    const id = String(body.id || `sc_${Object.keys(cur.scenes).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    const sc = createSceneCard({
      id,
      name: String(body.name || id).slice(0, 32),
      visibility: String(body.visibility || 'semi_private'),
    });
    return { ok: true, state: { ...cur, scenes: { ...cur.scenes, [id]: sc }, activeSceneId: id } };
  }
  if (op === 'select_focus') {
    return {
      ok: true,
      state: {
        ...cur,
        activeActorId: cur.actors[actorId] ? actorId : cur.activeActorId,
        activeSceneId: cur.scenes[sceneId] ? sceneId : cur.activeSceneId,
      },
    };
  }
  if (op === 'solo_interact') {
    const actor = cur.actors[actorId];
    const scene = cur.scenes[sceneId] || null;
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const r = interactWithActor(actor, String(body.interactionId || 'tend_quiet'), {
      scene, note: String(body.note || ''), addMemory: body.addMemory || null,
    });
    if (!r.ok) return r;
    const nextScenes = r.scene ? { ...cur.scenes, [r.scene.id]: r.scene } : cur.scenes;
    return {
      ok: true,
      state: {
        ...cur,
        tick: (cur.tick || 0) + 1, lifeTick:cur.lifeTick ?? cur.tick ?? 0,
        actors: { ...cur.actors, [actor.id]: r.actor },
        scenes: nextScenes,
        lastResult: { kind: 'solo_interact', vector: r.appliedVector, triggered: r.triggeredMemories },
      },
    };
  }
  if (op === 'tick_world') {
    const n = Math.max(1, Math.min(20, Math.trunc(Number(body.ticks) || 1)));
    const nextScenes = {};
    for (const [k, sc] of Object.entries(cur.scenes)) nextScenes[k] = tickSceneBackground(sc, n);
    let nextState = { ...cur, tick: (cur.tick || 0) + n, lifeTick:cur.lifeTick ?? cur.tick ?? 0, scenes: nextScenes };
    const pluginReg = ensurePluginRegistry(nextState);
    const icebergOn = pluginReg.plugins?.core_iceberg_sim?.enabled !== false;
    let cubeTransitions = [];
    let emergedExecutions = [];
    if (icebergOn) {
      const rt = runCubeRuntimeTick(nextState, n);
      nextState = rt.state;
      cubeTransitions = rt.transitions || [];
      emergedExecutions = rt.emergedExecutions || [];
    }
    const egoRes = stepExternalEgo(nextState, { ticks: n, sp: resolveStoryProcess(nextState) });
    if (egoRes?.ok && egoRes.state) nextState = egoRes.state;
    const hookTrace = collectPluginHookTrace(pluginReg, 'onTick', { summary: `tick+${n}` });
    return {
      ok: true,
      cubeTransitions,
      emergedExecutions,
      egoFired: (egoRes?.fired || []).length,
      pluginHookTrace: hookTrace,
      state: {
        ...nextState,
        pluginRegistry: pluginReg,
        lastResult: {
          kind: 'tick_world',
          ticks: n,
          icebergTransitions: cubeTransitions.length,
          emergedExecs: emergedExecutions.length,
          egoFired: (egoRes?.fired || []).length,
        },
      },
    };
  }
  if (op === 'plugin_toggle') {
    const reg = ensurePluginRegistry(cur);
    const r = togglePluginEnabled(reg, String(body.pluginId || ''), body.enabled);
    if (!r.ok) return r;
    return {
      ok: true,
      state: {
        ...cur,
        pluginRegistry: r.registry,
        lastResult: { kind: 'plugin_toggled', pluginId: body.pluginId, enabled: r.enabled },
      },
    };
  }
  if (op === 'plugin_set_param') {
    const reg = ensurePluginRegistry(cur);
    const r = setPluginParam(reg, String(body.pluginId || ''), String(body.paramKey || ''), body.value);
    if (!r.ok) return r;
    return {
      ok: true,
      state: {
        ...cur,
        pluginRegistry: r.registry,
        lastResult: { kind: 'plugin_param_saved', pluginId: body.pluginId, paramKey: body.paramKey },
      },
    };
  }
  if (op === 'plugin_register') {
    const reg = ensurePluginRegistry(cur);
    const r = registerCustomPlugin(reg, body.plugin || body);
    if (!r.ok) return r;
    return {
      ok: true,
      state: {
        ...cur,
        pluginRegistry: r.registry,
        lastResult: { kind: 'plugin_registered', pluginId: r.id },
      },
    };
  }
  if (op === 'plugin_run_dice') {
    const r = executeActionSlot(DEFAULT_SLOT_HUB, 'dice_check', cur, {
      difficulty: Number(body.difficulty) || 8,
      modifier: Number(body.modifier) || 0,
      seed: Number(body.seed) || 0,
    });
    if (!r.ok) return r;
    return {
      ok: true,
      diceResult: r.trace,
      state: { ...cur, lastResult: { kind: 'dice_checked', ...r.trace } },
    };
  }
  if (op === 'export_project_bundle') {
    const reg = ensurePluginRegistry(cur);
    const params = Object.fromEntries(
      Object.entries(reg.plugins || {}).map(([k, p]) => [
        k,
        Object.fromEntries(Object.entries(p.params || {}).map(([pk, spec]) => [pk, spec.value])),
      ]),
    );
    return { ok: true, projectBundle: exportProjectBundle(cur, params), state: cur };
  }
  if (op === 'import_project_bundle') {
    const r = importProjectBundle(body.bundle);
    if (!r.ok) return r;
    return { ok: true, state: { ...r.state, lastResult: { kind: 'project_imported' } } };
  }
  if (op === 'apply_vibe') {
    const patch = compileVibeToPatch(String(body.text || ''), { actorId, sceneId });
    if (!patch.ok) return patch;
    const prevA = cur.actors[actorId];
    const prevS = cur.scenes[sceneId];
    const tune = (card, overrides, extra = {}) => {
      const stocks = { ...extra, ...card.dynamics.stocks };
      for (const [key, value] of Object.entries(overrides)) {
        const id = `${card.id}.${key}`;
        if (stocks[id]) stocks[id] = { ...stocks[id], baseline: value, value };
      }
      return { ...card.dynamics, stocks };
    };
    const nextA = prevA ? {
      ...prevA, archetype: patch.matchedProfiles[0]?.label || prevA.archetype,
      defense: patch.defenseHint || prevA.defense,
      relations: { player: patch.relationSeed, ...prevA.relations },
      dynamics: tune(prevA, patch.actorOverrides, createActorCard({ id: prevA.id, customStocks: patch.customAxes }).dynamics.stocks),
    } : null;
    const nextS = prevS ? { ...prevS, dynamics: tune(prevS, patch.sceneOverrides) } : null;
    return {
      ok: true,
      patch,
      state: {
        ...cur,
        actors: nextA ? { ...cur.actors, [actorId]: nextA } : cur.actors,
        scenes: nextS ? { ...cur.scenes, [sceneId]: nextS } : cur.scenes,
        vibeHistory: [...(cur.vibeHistory || []), { text: patch.input, profiles: patch.matchedProfiles }].slice(-12),
        lastResult: { kind: 'vibe_applied', note: patch.note, recommendedGamelet: patch.recommendedGamelet },
      },
    };
  }
  if (['launch_gamelet','resume_gamelet','step_gamelet'].includes(op)) {
    const gate = resolveCapability(cur, 'gamelet.moves');
    if (!gate.ok) return gate;
  }
  if (op === 'launch_gamelet') {
    return { ok: true, state: { ...cur, ...scheduleGamelets(cur, [body], actorId, sceneId, true) } };
  }
  if (op === 'resume_gamelet') {
    return resumeGamelet(cur, body.instanceId);
  }
  if (op === 'step_gamelet') {
    const g = cur.activeGamelet;
    if (!g) return { ok: false, code: 'NO_ACTIVE_GAMELET' };
    if (body.instanceId !== undefined && body.instanceId !== (g.instanceId ?? null)) {
      return { ok: false, code: 'STALE_GAMELET' };
    }
    const boundId = g.actorId ?? null;
    const actor = boundId ? cur.actors[boundId] : null;
    if (boundId && !actor) return { ok: false, code: 'GAMELET_ACTOR_MISSING' };
    if (g.settled) return { ok: false, code: 'GAMELET_SETTLED' };
    const sceneIdBound = g.sceneId ?? null;
    const scene = sceneIdBound ? cur.scenes[sceneIdBound] : null;
    if (sceneIdBound && !scene) return { ok: false, code: 'GAMELET_SCENE_MISSING' };
    // Enforce live consent/permission/scope guards before every write for activity-bridged gamelets.
    if (g.activityContext) {
      const guard = verifyActivityGameletGuards(cur, g, { worldSim: body.worldSim || null });
      if (!guard.ok) return guard;
    }
    const oc = actor && ocGraph?.nodes?.find(n => n.kind === 'oc' && n.id === actorBinding(actor));
    const rival = actor && oc ? { ...actor, riskPreference: oc.values?.selfProtect } : actor;
    const r = g.type === 'wits_duel' ? stepWitsDuel(g, body, rival)
      : (g.type === 'beat_tension' ? stepBeatTension(g, body)
        : (g.type === 'tactical_duel' ? stepTacticalDuelGamelet(g, body) : stepClocksGamelet(g, body)));
    if (!r.ok) return r;
    const applied = actor ? applyGameletVectorToActor(actor, r.costVector, {
      partnerId: g.partnerId || g.activityContext?.partnerId || 'player',
      reason: g.type,
    }) : null;
    const preset = cur.preset || 'windblume';
    const eventTick = cur.tick || 0;
    const settledText = `${g.title} · ${r.summary}`;
    const actCtx = g.activityContext || null;
    const aftermath = r.gamelet.settled && scene && applyAuthoringOp(cur, 'add_trace', {
      kind: actCtx ? 'activity_outcome' : 'gamelet_outcome',
      text: settledText,
      linkedActorId: boundId,
      visibility: actCtx ? actCtx.visibility : undefined,
    }, { actorId: boundId, sceneId: sceneIdBound });
    if (r.gamelet.settled && scene && !aftermath?.ok) {
      return aftermath || { ok: false, code: 'TRACE_WRITE_FAILED' };
    }
    const traceId = aftermath?.state?.lastResult?.traceId ?? null;
    const actorWitness = actor ? actorBinding(actor) : null;
    const eventVersion = 1;
    const eventId = r.gamelet.settled && g.instanceId ? `evt_gamelet_${g.instanceId}_v${eventVersion}` : null;
    const publicText = settledText;
    const hasSecretDisclosure = (text) => {
      if (typeof text !== 'string' || !text) return false;
      return Object.values(cur.actors || {}).some(a =>
        Array.isArray(a?.beliefs?.disclosure) &&
        a.beliefs.disclosure.some(r => r && r.scope !== 'public' && r.text && text.includes(r.text))
      );
    };
    const canPublish = Boolean(
      scene && scene.visibility === 'public'
      && (!actCtx || actCtx.visibility === 'public')
      && !hasSecretDisclosure(publicText)
    );
    const eventVisibility = canPublish
      ? 'public'
      : (actCtx?.visibility === 'witness-only' ? 'witness-only' : 'actor-private');
    const gameletEvent = r.gamelet.settled && actor && actorWitness && eventId ? {
      id: eventId,
      version: eventVersion,
      kind: 'gamelet_result',
      ...(actCtx ? {
        activityId: actCtx.activityId,
        activityKind: actCtx.activityKind,
        actionId: actCtx.actionId,
        activityInstanceId: actCtx.activityInstanceId,
        partnerId: actCtx.partnerId || null,
      } : {}),
      actorId: boundId,
      witness: actorWitness,
      instanceId: g.instanceId,
      sceneId: sceneIdBound,
      preset,
      tick: eventTick,
      summary: r.summary,
      title: g.title,
      gameletType: g.type,
      publicText: hasSecretDisclosure(publicText) || eventVisibility === 'public' ? publicText : '',
      visibility: eventVisibility,
      traceId,
    } : null;
    let nextActor = applied ? applied.actor : actor;
    if (gameletEvent && nextActor) {
      const priorEvents = Array.isArray(nextActor.life?.gameletResult)
        ? nextActor.life.gameletResult
        : (nextActor.life?.gameletResult ? [nextActor.life.gameletResult] : []);
      nextActor = {
        ...nextActor,
        life: {
          ...nextActor.life,
          gameletResult: [...priorEvents.filter(e => e?.id !== gameletEvent.id), gameletEvent],
          timeline: appendActivityTimelineEntry(nextActor, {
            id: `tl_${gameletEvent.id}`,
            tick: eventTick,
            text: eventVisibility === 'public' ? settledText : `${g.title}（受限对局记录）`,
            kind: 'gamelet_result',
            sceneId: sceneIdBound,
            sceneName: scene?.name || null,
            branch: preset,
            witness: actorWitness,
            visibility: eventVisibility === 'public' ? 'public' : 'private',
            tags: ['gamelet', g.type, ...(actCtx ? ['activity', actCtx.activityId] : [])],
            eventId: gameletEvent.id,
            instanceId: g.instanceId,
          }),
        },
      };
    }
    const nextGameletEvents = gameletEvent
      ? [...(Array.isArray(cur.gameletEvents) ? cur.gameletEvents : []).filter(e => e?.id !== gameletEvent.id), gameletEvent]
      : (cur.gameletEvents || []);
    // If this gamelet was launched from an activity instance, settle that activity instance once as well.
    let nextActivityInstances = cur.activityInstances;
    let nextStoryInputs = cur.activityStoryInputs;
    if (gameletEvent && actCtx?.activityInstanceId && Array.isArray(cur.activityInstances)) {
      nextActivityInstances = cur.activityInstances.map((inst) => (
        inst && inst.instanceId === actCtx.activityInstanceId
          ? {
            ...inst,
            status: 'settled',
            round: r.gamelet.round || inst.round || 1,
            updatedTick: eventTick,
            note: r.summary,
            visibility: eventVisibility,
            settledEventId: gameletEvent.id,
            gameletInstanceId: g.instanceId,
          }
          : inst
      ));
      if (eventVisibility === 'public') {
        const priorSi = Array.isArray(cur.activityStoryInputs) ? cur.activityStoryInputs : [];
        const siId = `si_${actCtx.activityInstanceId}_g_${g.instanceId}`;
        if (!priorSi.some((row) => row?.id === siId || row?.eventId === gameletEvent.id)) {
          nextStoryInputs = [
            ...priorSi,
            {
              id: siId,
              eventId: gameletEvent.id,
              version: gameletEvent.version,
              actorId: boundId,
              sceneId: sceneIdBound,
              tick: eventTick,
              title: g.title,
              summary: settledText,
              traceId,
              visibility: 'public',
            },
          ].slice(-64);
        }
      }
    }
    return {
      ok: true,
      step: r,
      state: {
        ...cur,
        activeGamelet: { ...r.gamelet, actorId: boundId },
        actors: nextActor ? { ...cur.actors, [boundId]: nextActor } : cur.actors,
        scenes: aftermath?.state?.scenes ?? cur.scenes,
        ...(gameletEvent ? { gameletEvents: nextGameletEvents } : {}),
        ...(nextActivityInstances !== cur.activityInstances ? { activityInstances: nextActivityInstances } : {}),
        ...(nextStoryInputs !== cur.activityStoryInputs ? { activityStoryInputs: nextStoryInputs } : {}),
        lastResult: { kind: 'gamelet_step', summary: r.summary, costVector: r.costVector,
          traceId, sceneId: sceneIdBound, actorId: boundId,
          partnerId: g.partnerId || actCtx?.partnerId || null,
          ...(gameletEvent ? { eventId: gameletEvent.id, eventVersion: gameletEvent.version } : {}) },
      },
    };
  }
  if (op === 'run_vm') {
    const vmMatch = matchHighestEventPage(cur.pages || [], {
      actors: cur.actors, scenes: cur.scenes, switches: cur.switches,
    });
    const cmds = Array.isArray(body.commands) ? body.commands : (vmMatch.winner?.commands || []);
    const res = executeVmCommands({
      actors: cur.actors, scenes: cur.scenes, switches: cur.switches, commands: cmds,
      commonEvents: cur.commonEvents || {}, tick: cur.tick || 0,
    });
    const gate = resolveCapability(cur, 'gamelet.moves');
    const launched = gate.ok ? res.launchedGamelets : [];
    const skipped = !gate.ok && res.launchedGamelets.length ? { skippedGamelets: res.launchedGamelets.length, reason: gate.code } : {};
    return {
      ok: true,
      vmTrace: res.trace,
      state: {
        ...cur,
        actors: res.actors,
        scenes: res.scenes,
        switches: res.switches,
        ...(launched.length ? scheduleGamelets(cur, launched, actorId, sceneId) : {}),
        stageAudio: res.stageAudio || cur.stageAudio || null,
        lastVmTrace: res.trace.slice(-24),
        lastResult: { kind: 'vm_run', steps: res.steps, launched, ...skipped },
      },
    };
  }
  if (op === 'fork_compare') {
    const actor = cur.actors[actorId];
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const cmp = compareCounterfactualBranches(actor.dynamics, [
      { id: 'soothe', label: '降温坦白', pulses: [{ stockId: `${actor.id}.arousal`, delta: -20, reason: 'calm' }] },
      { id: 'press', label: '高压逼问', pulses: [{ stockId: `${actor.id}.arousal`, delta: 28, reason: 'press' }] },
    ], 3);
    return { ok: true, compare: cmp, state: cur };
  }
  if (op === 'why') {
    const actor = cur.actors[actorId];
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const key = String(body.stockKey || 'arousal');
    return { ok: true, why: explainStockWhy(actor.dynamics, `${actor.id}.${key}`), state: cur };
  }
  if (op === 'scrub') {
    const actor = cur.actors[actorId];
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    return { ok: true, scrub: scrubToTick(actor.dynamics, body.tick ?? 0), state: cur };
  }
  if (op === 'toggle_switch') {
    // Compact inline switch toggle used by the F8 debug popover (and any API caller).
    const key = String(body.key || '').trim().slice(0, 48);
    if (!key) return { ok: false, code: 'EMPTY_SWITCH_KEY' };
    const val = body.value === undefined ? !cur.switches?.[key] : Boolean(body.value);
    return {
      ok: true,
      state: {
        ...cur,
        switches: { ...(cur.switches || {}), [key]: val },
        lastResult: { kind: 'global_switch_toggled', key, value: val },
      },
    };
  }
  if (op === 'apply_recipe') return applyRecipeTemplate(cur, String(body.recipeId || '').trim(), actorId);
  if (op === 'activity_upsert_spec') {
    const r = upsertActivitySpec(cur, body.spec || body);
    return r;
  }
  if (op === 'activity_set_consent') {
    const actor = cur.actors[actorId];
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const actionKey = String(body.action || '').trim();
    if (!actionKey) return { ok: false, code: 'INVALID_CONSENT_ACTION' };
    const status = body.status === true || body.status === 'granted' || body.status === 'consented'
      ? 'granted'
      : (body.status === false || body.status === 'revoked' || body.status === 'refused' ? 'revoked' : 'unset');
    const prevConsents = actor.consents && typeof actor.consents === 'object' ? actor.consents : {};
    const nextConsents = { ...prevConsents };
    if (status === 'unset') delete nextConsents[actionKey];
    else nextConsents[actionKey] = status;
    return {
      ok: true,
      state: {
        ...cur,
        actors: { ...cur.actors, [actor.id]: { ...actor, consents: nextConsents } },
        lastResult: { kind: 'activity_consent_updated', actorId: actor.id, action: actionKey, status },
      },
    };
  }
  if (op === 'activity_set_permission') {
    const actor = cur.actors[actorId];
    if (!actor) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const actionKey = String(body.action || '').trim();
    if (!actionKey) return { ok: false, code: 'INVALID_PERMISSION_ACTION' };
    const value = body.status === 'permit' || body.status === true
      ? 'permit'
      : (body.status === 'forbid' || body.status === 'revoked' ? 'revoked'
        : (body.status === 'conflict' ? 'conflict' : 'unset'));
    const prevPerms = actor.permissions && typeof actor.permissions === 'object' ? actor.permissions : {};
    const nextPerms = { ...prevPerms };
    if (value === 'unset') delete nextPerms[actionKey];
    else nextPerms[actionKey] = value;
    return {
      ok: true,
      state: {
        ...cur,
        actors: { ...cur.actors, [actor.id]: { ...actor, permissions: nextPerms } },
        lastResult: { kind: 'activity_permission_updated', actorId: actor.id, action: actionKey, status: value },
      },
    };
  }
  if (['activity_start', 'activity_suspend', 'activity_resume', 'activity_decline'].includes(op)) {
    return transitionActivityInstance(cur, {
      op,
      instanceId: body.instanceId || null,
      activityId: body.activityId || null,
      actorId,
      sceneId,
      note: body.note || '',
    });
  }
  if (op === 'activity_commit') {
    const r = commitActivityPlan(cur, {
      plan: body.plan,
      projectId: body.projectId || cur.projectId || 'default',
      epoch: body.epoch || 'initial',
      expectedRev: body.expectedRev ?? cur.studioRev ?? 0,
      worldSim: body.worldSim || null,
    });
    if (!r.ok || !r.gameletLaunch) return r;
    // Bridge activity offer directly into the single-authority gamelet scheduler in the same transaction.
    const gate = resolveCapability(r.state, 'gamelet.moves');
    if (!gate.ok) return gate;
    const gl = r.gameletLaunch;
    const scheduled = scheduleGamelets(r.state, [gl], gl.actorId, gl.sceneId, true);
    const launchedId = scheduled.activeGamelet?.instanceId || null;
    const linkedInstances = Array.isArray(r.state.activityInstances)
      ? r.state.activityInstances.map((inst) => (
        inst && inst.instanceId === r.instance?.instanceId
          ? { ...inst, gameletInstanceId: launchedId }
          : inst
      ))
      : r.state.activityInstances;
    return {
      ...r,
      gameletInstanceId: launchedId,
      state: {
        ...r.state,
        ...scheduled,
        activityInstances: linkedInstances,
        lastResult: {
          ...r.state.lastResult,
          gameletInstanceId: launchedId,
        },
      },
    };
  }
  const authored = applyAuthoringOp(cur, op, body, { actorId, sceneId });
  if (authored) return authored;
  const slotted = applySlotOp(cur, op, body, { actorId, sceneId });
  if (slotted) return slotted;
  const cubed = applyCubeOp(cur, op, body);
  if (cubed) return cubed;
  const egoed = applyEgoOp(cur, op, body);
  if (egoed) return egoed;
  return { ok: false, code: 'UNKNOWN_STUDIO_OP' };
}
