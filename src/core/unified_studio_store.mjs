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
  createClocksGamelet,
  stepClocksGamelet,
  createWitsDuelGamelet,
  stepWitsDuel,
  createBeatTensionGamelet,
  stepBeatTension,
  createTacticalDuelGamelet,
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
  ensurePluginRegistry,
  registerCustomPlugin,
  togglePluginEnabled,
  setPluginParam,
  collectPluginHookTrace,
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

const DEFAULT_SLOT_HUB = createDefaultSlotHub();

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
    schema: 'p1.studio_state.v1',
    tick: 0,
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
    lastResult: null,
    vibeHistory: [],
    auBranches: [],
    cube: createEmptyCube(),
    ego: ensureExternalEgo(null),
    pluginRegistry: ensurePluginRegistry({}),
  };
}

export function buildStudioSnapshot(state) {
  const st = state && state.schema === 'p1.studio_state.v1' ? state : createEmptyStudioState();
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
  return {
    ok: true,
    schema: st.schema,
    tick: st.tick || 0,
    activeActorId: activeActor?.id || '',
    activeSceneId: activeScene?.id || '',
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
      beliefs: a.beliefs,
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
    lastResult: st.lastResult,
    vibeHistory: (st.vibeHistory || []).slice(-6).reverse(),
    auBranches: (st.auBranches || []).map((b) => ({
      id: b.id,
      label: b.label,
      tick: b.tick || 0,
      actorCount: Object.keys(b.actors || {}).length,
      sceneCount: Object.keys(b.scenes || {}).length,
    })),
    switches: { ...(st.switches || {}) },
    commonEvents: st.commonEvents || {},
    slots: listAllSlots(st),
    cube: st.cube && st.cube.schema === 'p1.story_cube.v1' ? st.cube : createEmptyCube(),
    ego: syncExternalEgoFromStudio(st, { sp: resolveStoryProcess(st) }),
    pluginRegistry: ensurePluginRegistry(st),
    chatBubbles: projectChatBubbles(st),
    letterDossier: projectLetterDossier(st),
    causalTrace: st.lastCausalTrace || [],
    causalTraceCount: (st.causalTraceLog || []).length,
    valueChargeHistory: (st.valueChargeHistory || []).slice(-10),
    pluginSlotsMeta: TYPED_SLOTS.map((s) => ({
      slot: s,
      contributions: (DEFAULT_SLOT_HUB.contributions[s] || []).map((c) => ({
        pluginId: c.pluginId, id: c.id, label: c.label, zIndex: c.zIndex,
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

export function applyStudioAction(state, body = {}) {
  const cur = state && state.schema === 'p1.studio_state.v1' ? state : createEmptyStudioState();
  const op = String(body.op || '').trim();
  const actorId = String(body.actorId || cur.activeActorId || Object.keys(cur.actors)[0] || 'oc_1');
  const sceneId = String(body.sceneId || cur.activeSceneId || Object.keys(cur.scenes)[0] || 'sc_1');

  if (op === 'reset_empty') {
    return { ok: true, state: createEmptyStudioState() };
  }
  if (op === 'load_starter_windblume') return loadStarterWindblume(cur);
  if (op === 'create_actor') {
    const id = String(body.id || `oc_${Object.keys(cur.actors).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    const card = createActorCard({
      id,
      name: String(body.name || id).slice(0, 32),
      archetype: String(body.archetype || '').slice(0, 48),
      defense: String(body.defense || '沉默核对事实后再表态').slice(0, 100),
    });
    return { ok: true, state: { ...cur, actors: { ...cur.actors, [id]: card }, activeActorId: id } };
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
        tick: (cur.tick || 0) + 1,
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
    let nextState = { ...cur, tick: (cur.tick || 0) + n, scenes: nextScenes };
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
    const nextA = prevA ? createActorCard({
      id: prevA.id, name: prevA.name, archetype: patch.matchedProfiles[0]?.label || prevA.archetype,
      defense: patch.defenseHint || prevA.defense, memories: prevA.memories, beliefs: prevA.beliefs,
      relations: { ...prevA.relations, player: patch.relationSeed },
      customStocks: patch.customAxes, overrides: patch.actorOverrides,
    }) : null;
    const nextS = prevS ? createSceneCard({
      id: prevS.id, name: prevS.name, visibility: prevS.visibility,
      traces: prevS.traces, occupants: prevS.occupants, overrides: patch.sceneOverrides,
    }) : null;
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
  if (op === 'launch_gamelet') {
    const type = String(body.type || 'progress_clocks');
    const g = type === 'wits_duel' ? createWitsDuelGamelet()
      : (type === 'beat_tension' ? createBeatTensionGamelet()
        : (type === 'tactical_duel' ? createTacticalDuelGamelet() : createClocksGamelet()));
    return { ok: true, state: { ...cur, activeGamelet: g } };
  }
  if (op === 'step_gamelet') {
    const g = cur.activeGamelet;
    if (!g) return { ok: false, code: 'NO_ACTIVE_GAMELET' };
    const r = g.type === 'wits_duel' ? stepWitsDuel(g, body)
      : (g.type === 'beat_tension' ? stepBeatTension(g, body)
        : (g.type === 'tactical_duel' ? stepTacticalDuelGamelet(g, body) : stepClocksGamelet(g, body)));
    if (!r.ok) return r;
    const actor = cur.actors[actorId];
    const applied = actor ? applyGameletVectorToActor(actor, r.costVector, { reason: g.type }) : null;
    return {
      ok: true,
      step: r,
      state: {
        ...cur,
        activeGamelet: r.gamelet,
        actors: applied ? { ...cur.actors, [actorId]: applied.actor } : cur.actors,
        lastResult: { kind: 'gamelet_step', summary: r.summary, costVector: r.costVector },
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
    });
    return {
      ok: true,
      vmTrace: res.trace,
      state: {
        ...cur,
        actors: res.actors,
        scenes: res.scenes,
        switches: res.switches,
        lastResult: { kind: 'vm_run', steps: res.steps, launched: res.launchedGamelets },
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
