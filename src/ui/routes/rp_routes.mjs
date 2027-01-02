import { DEFAULT_LOCATIONS, DEFAULT_NPCS, createRpWorldState, retrieveActiveLore, buildRpPrompt, parseRpTurnOutput,
  synthesizeLocalFallbackTurn, applyRpTurn, companionIdentity, companionView, resolveTurnAudience } from '../../core/rp_engine.mjs';
import { createDefaultWorldSim, projectNodeFocus } from '../../core/world_sim_plus.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { deleteKvForAnyKey } from '../../infrastructure/kv_parts_store.mjs';
import { createStoryProcessState } from '../../core/story_process.mjs';
import { buildLiveStageUi } from '../../core/live_ui_schema.mjs';
import { DSMP_LOCATIONS, DSMP_NPCS, DSMP_PHASES, createDsmpRpState, createDsmpSimNodes } from '../../core/presets.mjs';
import { runGearBusTurn } from '../../core/gear_bus.mjs';
import { createDefaultOcGraph } from '../../core/oc_mind_engine.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { compileStudioSteeringForRp, syncRpTurnIntoStudio } from '../../core/studio_rp_bridge.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';
import {
  resolveModelProviders,
  completeWithProvider,
  redactProviderSecrets,
} from '../../core/model_providers.mjs';

import {randomUUID,createHash} from 'node:crypto';
import {publicOpinions} from '../../core/belief_disclosure.mjs';

// Bind a suggested conversation to its current speaker and branch. Never accept a client-supplied claim.
function topicsFor(studio,rp,project,epoch){
  const scope=[project,epoch,rp.preset||'windblume',rp.turn,rp.scene,studio.studioRev||0];
  const plan=planScene({view:companionView(rp),action:'聊聊近况'});
  if(plan.hidden||plan.declined||plan.signatureIntentNow||plan.phase==='refusal')return [];
  const experiences=experienceTopics(experienceView(studio,rp));
  return [...publicOpinions(studio,rp,true),...experiences].map(beat=>({beat,label:beat.label,
    id:createHash('sha256').update(JSON.stringify([...scope,beat.record??beat.testimony])).digest('hex')}));
}
import {testimony} from '../../core/testimony.mjs';
import {opinionBeat} from '../../core/belief_disclosure.mjs';
import {experienceView,experienceBeat,experienceTopics,planOptions} from '../../core/experience_view.mjs';
import {actorBinding} from '../../core/actor_identity.mjs';
import {lifeAction} from '../../core/life.mjs';
import { buildMemoryRecallBlock } from '../../core/memory_index.mjs';
import { storyStyle, chooseStyle, resolveTurnPreferencePolicy } from './story_style.mjs';
import { buildPreferencePromptBlock } from '../../core/author_preference.mjs';
import { planScene, guardScene, renderLocal, privateAction } from '../../core/story_compass.mjs';

import {checkTurn,persistReceipt,rotateEpoch,runEpoch,lookupReceipt} from './turn_receipts.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';
const SAVE_SLOT_IDS = [0, 1, 2, 3];
const runtimeKeys = {
  studio: 'unified_studio_state', story: 'story_process_state', oc: 'oc_mind_graph_state',
  emergence: 'emergence_state', director: 'director_state', trust: 'director_trust', gear: 'gear_bus_state',
  festival: 'festival_state', duel: 'duel_state', settlement: 'last_settlement', daily: 'daily_rhythm_state',
};
function snapshot(ctx, rpState, simState) {
  const preset = rpState.preset || 'windblume';
  const world = {
    ...ctx.getSideRuntime(),
    studio: ctx.getKv(runtimeKeys.studio) || createEmptyStudioState(),
    story: ctx.getKv(runtimeKeys.story) || createStoryProcessState(preset), oc: ctx.getOcGraph(preset),
    emergence: ctx.getEmergence(), director: ctx.getDirectorState(), trust: ctx.getTrustBelief(), gear: ctx.getGearState(),
  };
  return { rpState, simState, world };
}
function withoutEncounters(studio) {
  return { ...studio, activeGamelet: null, pendingGamelets: [] };
}
export function captureBranch(ctx) {
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const frame = snapshot(ctx, rp, ctx.getKv('world_sim_plus_state') || createDefaultWorldSim());
  delete frame.world.studio;
  frame.rpState = { ...rp, lorebook: rp.lorebook.filter(l => l.origin === 'branch') };
  return frame;
}

export function restoreBranch(ctx, frame, studio, history) {
  const live = ctx.getKv('rp_mainline_state') || createRpWorldState();
  if ((live.preset || 'windblume') !== (frame.rpState.preset || 'windblume')) return 'BRANCH_PRESET_MISMATCH';
  const shared = live.lorebook.filter(l => l.origin !== 'branch');
  const ids = new Set(shared.map(l => l.id));
  const local = frame.rpState.lorebook.map(l => {
    let id = l.id;
    while (ids.has(id)) id = `b_${id}`;
    ids.add(id);
    return { ...l, id };
  });
  const rpState = { ...frame.rpState, lorebook: [...shared, ...local] };
  const world = { ...frame.world, studio: { ...studio, storyProcess: frame.world.story } };
  commitWorld(ctx, { ...frame, rpState, world }, [], { history, auto: true });
  return null;
}

export function normalizeSavedWorld(ctx, world) {
  const missing = ['festival', 'duel', 'daily', 'settlement'].some(k => !Object.hasOwn(world, k));
  return missing ? { ...ctx.freshRpRuntime(), ...world } : world;
}

function commitWorld(ctx, frame, undo, { resetHistory = false, auto = false, history, command } = {}) {
  let receipt;
  const { rpState, simState, world } = frame;
  const revision = Number(ctx.getKv(runtimeKeys.studio)?.studioRev || 0) + 1;
  const next = { ...normalizeSavedWorld(ctx, world), studio: { ...world.studio, studioRev: revision } };
  ctx.transaction(() => {
    ctx.setKv('rp_mainline_state', rpState);
    ctx.setKv('world_sim_plus_state', simState);
    for (const [field, key] of Object.entries(runtimeKeys)) ctx.setKv(key, next[field]);
    const index = undo.map((item, i) => {
      if (typeof item === 'string') return item;
      const key = `rp_frame_${revision}_${i}`;
      ctx.setKv(key, item);
      return key;
    });
    for (const old of ctx.getKv('rp_undo_stack', [])) {
      if (typeof old === 'string' && /^rp_frame_\d+_\d+$/.test(old) && !index.includes(old)) {
        deleteKvForAnyKey(ctx.db, old, { kvPartsStore: ctx.kvPartsStore });
      }
    }
    ctx.setKv('rp_undo_stack', index);
    ctx.setKv('rp_undo_revision', revision);
    if (history) ctx.setKv('unified_studio_history', history);
    else if (resetHistory) ctx.setKv('unified_studio_history', { undo: [], redo: [] });
    if (auto) ctx.setKv('rp_quicksave_0', { ...buildSaveSlotRecord(0, rpState, simState, new Date().toISOString()), world: next });
    if (resetHistory || history) rotateEpoch(ctx);
    receipt = persistReceipt(ctx,command,rpState.turn);
  });
  ctx.syncRpRuntime(next);
  return receipt;
}
function loadFrame(ctx, saved, undo) {
  const { rpState } = saved;
  const preset = rpState.preset || 'windblume';
  const simState = saved.simState || (preset === 'dsmp_s2' ? { ...createDsmpSimNodes(), tick: 0, log: [] } : createDefaultWorldSim());
  const world = saved.world || { ...ctx.freshRpRuntime(), story: createStoryProcessState(preset),
    oc: createDefaultOcGraph(preset), studio: withoutEncounters(ctx.getKv(runtimeKeys.studio) || createEmptyStudioState()) };
  commitWorld(ctx, { rpState, simState, world }, undo, { resetHistory: true, auto: true });
  return { story: world.story, simState };
}
const SLOT_SUMMARY_MAX = 80;

function summarizeRpNarration(rpState) {
  const hist = Array.isArray(rpState?.history) ? rpState.history : [];
  const lastNarr = [...hist].reverse().find((h) => h.role === 'narrator');
  const text = String(lastNarr?.content || lastNarr?.narration || '').replace(/\s+/g, ' ').trim();
  return text.length > SLOT_SUMMARY_MAX ? `${text.slice(0, SLOT_SUMMARY_MAX - 1)}…` : text;
}

function buildSaveSlotRecord(slot, rpState, simState, savedAt) {
  return {
    slot, isAuto: slot === 0, savedTurn: rpState.turn || 0, scene: rpState.scene || '',
    slotTime: rpState.slot || '', companion: rpState.companion || '',
    preset: rpState.preset || 'windblume', summary: summarizeRpNarration(rpState),
    savedAt, rpState, simState,
  };
}

function buildSlotMeta(slot, saved) {
  const isAuto = slot === 0;
  const rp = saved?.rpState;
  if (!rp) {
    return { slot, isAuto, empty: true, savedTurn: 0, scene: '', slotTime: '', companion: '',
      preset: '', summary: '', savedAt: '' };
  }
  return {
    slot, isAuto, empty: false,
    savedTurn: Number.isFinite(Number(saved.savedTurn)) ? Number(saved.savedTurn) : (rp.turn || 0),
    scene: saved.scene || rp.scene || '',
    slotTime: saved.slotTime || rp.slot || '',
    companion: saved.companion || rp.companion || '',
    preset: saved.preset || rp.preset || 'windblume',
    summary: saved.summary || summarizeRpNarration(rp),
    savedAt: saved.savedAt || '',
  };
}

// RP routes (/api/rp/*). ctx: { diag, sendJson, readBody, getKv, setKv, getOcGraph, resolveStageVisuals, nextTraceId,
//   getEmergence, getDirectorState, getTrustBelief, getFestivalState, getDuelState, getGearState,
//   saveEmergence, saveDirector, saveGear }.
// Returns true when the request was handled, false so the caller can continue routing.
export async function handleRpRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/rp/')) return false;
  const { diag, readBody, getKv, setKv, getOcGraph, resolveStageVisuals, nextTraceId } = ctx;
  const { getEmergence, getDirectorState, getTrustBelief, getFestivalState, getDuelState, getGearState } = ctx;
  const undoStack = () => getKv('rp_undo_revision') === getKv(runtimeKeys.studio)?.studioRev
    ? getKv('rp_undo_stack', []) : [];
  // Handlers below reply via 'return sendJson(...)'; make that signal handled.
  const sendJson = (res, status, payload) => {
    if (payload.ok && payload.state) payload.epoch = runEpoch(ctx);
    ctx.sendJson(res, status, payload);
    return true;
  };

  const activeProject = () => getKv('rp_projects_index')?.activeId || 'default';
  const scoped = request.headers?.['x-p1-project'];
  let body;
  if (method === 'POST') {
    const rpSafeOps = new Set(['/api/rp/save-slot', '/api/rp/load-slot', '/api/rp/undo', '/api/rp/reset']);
    if (!rpSafeOps.has(pathname)) {
      const rpGate = evaluateModuleGate(getKv, 'rp', [pathname]);
      if (!rpGate.ok) return sendJson(response, rpGate.status, rpGate);
    }
    body = await readBody(request, pathname === '/api/rp/reset' || pathname === '/api/rp/undo');
    if (scoped !== undefined && scoped !== activeProject()) {
      return sendJson(response,409,{ok:false,code:'STALE_PROJECT'});
    }
  }
  if (method === 'GET' && pathname === '/api/rp/slots') {
    const slots = SAVE_SLOT_IDS.map((slot) => buildSlotMeta(slot, getKv(`rp_quicksave_${slot}`)));
    return sendJson(response, 200, { ok: true, slots });
  }

  if (method === 'POST' && pathname === '/api/rp/save-slot') {
    const slot = Number(body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
    }
    const rpState = getKv('rp_mainline_state') || createRpWorldState();
    const simState = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const savedAt = new Date().toISOString();
    const record = buildSaveSlotRecord(slot, rpState, simState, savedAt);
    setKv(`rp_quicksave_${slot}`, { ...record, world: snapshot(ctx, rpState, simState).world });
    return sendJson(response, 200, {
      ok: true, slot, isAuto: slot === 0, savedTurn: record.savedTurn, scene: record.scene,
      slotTime: record.slotTime, preset: record.preset, companion: record.companion,
      summary: record.summary, savedAt,
    });
  }

  if (method === 'POST' && pathname === '/api/rp/load-slot') {
    const slot = Number(body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
    }
    const saved = getKv(`rp_quicksave_${slot}`);
    if (!saved?.rpState) return sendJson(response, 404, { ok: false, code: 'EMPTY_SAVE_SLOT' });
    const { story: spCur, simState: simCur } = loadFrame(ctx, saved, []);
    const rpState = saved.rpState;
    const lastNarr = [...(rpState.history || [])].reverse().find((h) => h.role === 'narrator');
    const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
      choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
    const liveUi = buildLiveStageUi({ rpState, simState: simCur, storyProcess: spCur, turn: turnObj });
    return sendJson(response, 200, {
      ok: true, slot, state: rpState, turn: turnObj, mode: lastNarr?.mode || null,
      locations: rpState.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
      npcs: rpState.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
      liveUi,
      visuals: resolveStageVisuals(rpState, liveUi, turnObj?.speaker || liveUi.companion),
    });
  }

  if (method === 'POST' && pathname === '/api/rp/undo') {
    const undo = undoStack();
    const ref = undo.pop();
    const frame = typeof ref === 'string' ? getKv(ref) : ref;
    if (!frame) return sendJson(response, 400, { ok: false, code: 'NOTHING_TO_UNDO' });
    const nextRp = frame.rpState;
    const hist = nextRp.history;
    const { story: spCur, simState: simCur } = loadFrame(ctx, frame, undo);
    const lastNarr = [...hist].reverse().find((h) => h.role === 'narrator');
    const turnObj = lastNarr ? { speaker: lastNarr.speaker, narration: lastNarr.content,
      choices: lastNarr.choices || [], mode: lastNarr.mode } : null;
    const liveUi = buildLiveStageUi({ rpState: nextRp, simState: simCur, storyProcess: spCur, turn: turnObj });
    return sendJson(response, 200, {
      ok: true, state: nextRp, turn: turnObj, mode: lastNarr?.mode || null,
      locations: nextRp.preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS,
      npcs: nextRp.preset === 'dsmp_s2' ? DSMP_NPCS : DEFAULT_NPCS,
      liveUi,
      visuals: resolveStageVisuals(nextRp, liveUi, turnObj?.speaker || liveUi.companion),
    });
  }

  if (method === 'POST' && pathname === '/api/rp/preset') {
    const presetId = String(body?.preset || 'windblume');
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    let fresh;
    let nextSim = simCur;
    let locs = DEFAULT_LOCATIONS;
    let npcs = DEFAULT_NPCS;
    if (presetId === 'dsmp_s2') {
      fresh = createDsmpRpState();
      const ds = createDsmpSimNodes();
      nextSim = { tick: 0, title: ds.title, nodes: ds.nodes, edges: ds.edges,
        log: [{ tick: 0, kind: 'init', text: 'DSMP 第二季 · Technoblade 回归沙盘已加载。' }] };
      locs = DSMP_LOCATIONS;
      npcs = DSMP_NPCS;
    } else {
      fresh = createRpWorldState();
      nextSim = createDefaultWorldSim();
    }
    const nextSp = createStoryProcessState(presetId === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
    const nextOcGraph = createDefaultOcGraph(presetId === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
    const world = { ...ctx.freshRpRuntime(), story: nextSp, oc: nextOcGraph,
      studio: withoutEncounters(getKv('unified_studio_state') || createEmptyStudioState()) };
    commitWorld(ctx, { rpState: fresh, simState: nextSim, world }, [], { resetHistory: true });
    const lastNarr = [...(fresh.history || [])].reverse().find((h) => h.role === 'narrator');
    const turnObj = lastNarr ? {
      speaker: lastNarr.speaker, narration: lastNarr.content,
      choices: lastNarr.choices || [], mode: lastNarr.mode,
    } : null;
    const liveUi = buildLiveStageUi({ rpState: fresh, simState: nextSim, storyProcess: nextSp, turn: turnObj });
    return sendJson(response, 200, {
      ok: true, preset: presetId, mode: lastNarr?.mode || null, state: fresh,
      locations: locs, npcs, phases: presetId === 'dsmp_s2' ? DSMP_PHASES : [],
      sim: nextSim, focusView: projectNodeFocus(nextSim, nextSim.nodes[0]?.id),
      liveUi, turn: turnObj,
      visuals: resolveStageVisuals(fresh, liveUi, turnObj?.speaker || liveUi.companion),
    });
  }

  if (method === 'GET' && pathname === '/api/rp/state') {
    const saved = getKv('rp_mainline_state');
    const isDsmp = saved?.preset === 'dsmp_s2';
    const rpState = saved ? (isDsmp ? saved : createRpWorldState(saved)) : createRpWorldState();
    const locs = isDsmp ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
    const npcs = isDsmp ? DSMP_NPCS : DEFAULT_NPCS;
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
    const lastNarrator = [...(rpState.history || [])].reverse().find((h) => h.role === 'narrator');
    const mode = lastNarrator?.mode || null;
    const turnObj = lastNarrator ? {
      speaker: lastNarrator.speaker, narration: lastNarrator.content,
      choices: lastNarrator.choices || [], mode: lastNarrator.mode, loreIds: lastNarrator.loreIds || [],
      inventoryDelta: lastNarrator.inventoryDelta || [],
    } : null;
    const liveUi = buildLiveStageUi({ rpState, simState: simCur, storyProcess: spCur, turn: turnObj });
    return sendJson(response, 200, {
      ok: true, mode, projectId:activeProject(), preset: isDsmp ? 'dsmp_s2' : 'windblume',
      topics:topicsFor(getKv('unified_studio_state')||createEmptyStudioState(),rpState,activeProject(),runEpoch(ctx))
        .map(({id,label})=>({id,label})),
      previousReceipt:lookupReceipt(ctx,activeProject(),request.headers),
      state: rpState, phases: isDsmp ? DSMP_PHASES : [],
      inventoryDelta: lastNarrator?.inventoryDelta || [],
      locations: locs, npcs,
      liveUi,
      visuals: resolveStageVisuals(rpState, liveUi, turnObj?.speaker || liveUi.companion),
      turn: turnObj,
    });
  }

  if (method === 'POST' && pathname === '/api/rp/set-var') {
    const key = String(body?.key ?? '').trim();
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_VAR_KEY' });
    }
    const hasVal = body?.value !== undefined && body?.value !== null && body?.value !== '';
    const hasDelta = body?.delta !== undefined && body?.delta !== null && body?.delta !== '';
    const num = Number(hasVal ? body.value : body?.delta);
    if ((!hasVal && !hasDelta) || !Number.isFinite(num)) return sendJson(response, 400, { ok: false, code: 'INVALID_VAR_VALUE' });
    const saved = getKv('rp_mainline_state');
    const cur = saved ? (saved.preset === 'dsmp_s2' ? saved : createRpWorldState(saved)) : createRpWorldState();
    let prev = Number(cur.variables?.[key]);
    if (key === 'trust' && cur.relationships) {
      const rel = Object.values(cur.relationships).find((n) => n?.name === cur.companion);
      const rt = Number(rel?.trust);
      if (rel && rel.trust !== null && rel.trust !== undefined && Number.isFinite(rt)) prev = rt;
    }
    const base = Number.isFinite(prev) ? prev : 0;
    const raw = Math.round(hasVal ? num : base + num);
    const [lo, hi] = key === 'trust' || key === 'tension' ? [0, 100] : [-9999, 9999];
    const value = Math.max(lo, Math.min(hi, raw));
    const nextVars = { ...(cur.variables || {}), [key]: value };
    const next = { ...cur, variables: Object.freeze(nextVars) };
    if (key === 'trust' && next.relationships) {
      const entry = Object.entries(next.relationships).find(([, n]) => n?.name === next.companion);
      if (entry) next.relationships = Object.freeze({ ...next.relationships, [entry[0]]: { ...entry[1], trust: value } });
    }
    setKv('rp_mainline_state', next);
    return sendJson(response, 200, { ok: true, key, value, variables: nextVars, state: next });
  }

  if (method === 'POST' && pathname === '/api/rp/lore') {
    const cur = getKv('rp_mainline_state') || createRpWorldState();
    const keys = Array.isArray(body?.keys)
      ? body.keys.map((k) => String(k || '').trim()).filter(Boolean)
      : String(body?.keys || '').split(/[,，\s]+/).map((k) => k.trim()).filter(Boolean);
    const content = String(body?.content || '').trim().slice(0, 400);
    if (!keys.length || !content) return sendJson(response, 400, { ok: false, code: 'INVALID_LORE_ENTRY' });
    const usedIds = new Set(cur.lorebook.map(l => l.id));
    let index = cur.lorebook.length + 1;
    while (usedIds.has(`lore_${index}`)) index++;
    const id = String(body?.id || '').trim().slice(0, 48) || `lore_${index}`;
    const prior = cur.lorebook.find(l => l.id === id);
    const visibility = body.visibility ?? prior?.visibility ?? 'public';
    const actorId = visibility === 'actor' ? String(body.actorId ?? prior?.actorId ?? '') : '';
    if (!['public', 'actor', 'author'].includes(visibility) || (visibility === 'actor' && !Object.hasOwn(cur.relationships, actorId))) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_LORE_AUDIENCE' });
    }
    const origin = body.origin ?? prior?.origin ?? 'background';
    const source = String(body.source ?? prior?.source ?? '').trim().slice(0, 160);
    if (!['background', 'canon', 'hypothesis', 'branch'].includes(origin) || (origin === 'canon' && !source)) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_LORE_ORIGIN' });
    }
    const factId = String(body.factId ?? prior?.factId ?? '').trim();
    if (factId.length > 96) return sendJson(response, 400, { ok: false, code: 'INVALID_FACT_ID' });
    const entry = { id, keys, content, visibility, actorId, origin, source, factId };
    const nextLore = prior ? cur.lorebook.map(l => l.id === id ? entry : l) : [...cur.lorebook, entry];
    const nextState = { ...cur, lorebook: nextLore };
    setKv('rp_mainline_state', nextState);
    return sendJson(response, 200, { ok: true, entry, state: nextState });
  }

  if (method === 'POST' && pathname === '/api/rp/reset') {
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spCur = getKv('story_process_state') || createStoryProcessState('windblume');
    const fresh = createRpWorldState({
      playerName: typeof body?.playerName === 'string' && body.playerName.trim() ? body.playerName.trim() : '旅者',
      companion: typeof body?.companion === 'string' && body.companion.trim() ? body.companion.trim() : '温迪',
    });
    ctx.transaction(()=>{setKv('rp_mainline_state', fresh);rotateEpoch(ctx);});
    const liveUi = buildLiveStageUi({ rpState: fresh, simState: simCur, storyProcess: spCur, turn: null });
    return sendJson(response, 200, {
      ok: true, mode: null, state: fresh, locations: DEFAULT_LOCATIONS, npcs: DEFAULT_NPCS,
      liveUi,
      visuals: resolveStageVisuals(fresh, liveUi, liveUi.companion),
    });
  }

  if (method === 'POST' && pathname === '/api/rp/turn') {
    const command = checkTurn(ctx,activeProject(),body);
    if (command.error) return sendJson(response,409,{ok:false,code:command.error});
    if (command.prior) return sendJson(response,200,{ok:true,replayed:true,receipt:command.prior});
    const emergenceState = getEmergence();
    const directorState = getDirectorState();
    const trustBelief = getTrustBelief();
    const festivalState = getFestivalState();
    const duelState = getDuelState();
    const gearState = getGearState();
    const savedRp = getKv('rp_mainline_state');
    const isDsmp = savedRp?.preset === 'dsmp_s2';
    const cur = savedRp ? (isDsmp ? savedRp : createRpWorldState(savedRp)) : createRpWorldState();
    const locs = isDsmp ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
    const npcs = isDsmp ? DSMP_NPCS : DEFAULT_NPCS;
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
    const playerAction = typeof body?.action === 'string' ? body.action.trim() : '';
    const {statementTurn,statementActor,statementId:ref,topicId,followId,...delta}=
      body?.delta && typeof body.delta==='object'?body.delta:{};
    // Low-compute deterministic Gear Bus runs BEFORE the LLM so all existing engines co-drive the turn.
    const audience = resolveTurnAudience(cur, playerAction);
    const companionId = companionIdentity(audience);
    const bound=statementTurn!==undefined || statementActor!==undefined || ref!==undefined;
    if(bound){
      const row=cur.history.at(-1);
      if(!ref || row?.statementId!==ref || !row.testimony || row.turn!==statementTurn || row.testimony.actorId!==statementActor ||
        !row.choices?.some(c=>c.action===playerAction && c.delta?.statementTurn===statementTurn)){
        return sendJson(response,409,{ok:false,code:'STALE_RP_TURN'});
      }
    }
    const bus = runGearBusTurn({
      rpState: audience,
      simState: simCur,
      emergenceState,
      directorState,
      storyProcessState: spCur,
      festivalState,
      duelState,
      gearState,
      playerAction,
      actorId: companionId,
    });
    const view = companionView(audience);
    const modernOverride = body?.requestPreferenceOverride && typeof body.requestPreferenceOverride === 'object'
      ? body.requestPreferenceOverride
      : null;
    const prefPolicy = resolveTurnPreferencePolicy(ctx, audience, {
      actorId: companionId,
      workId: typeof body?.workId === 'string' ? body.workId.trim() : '',
      sceneRef: typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : (audience.scene || ''),
      requestStyle: Object.hasOwn(body || {}, 'storyStyle') ? body.storyStyle : undefined,
      requestPreferenceOverride: modernOverride,
      requestDimensions: body?.styleDimensions,
      requestExplanations: body?.styleExplanations,
    });
    const profile = storyStyle(ctx, audience, {
      actorId: companionId,
      workId: typeof body?.workId === 'string' ? body.workId.trim() : '',
      sceneRef: typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : (audience.scene || ''),
    });
    const style = chooseStyle(Object.hasOwn(body || {}, 'storyStyle') ? body.storyStyle : undefined, { ...profile, policy: prefPolicy });
    const plan = planScene({view,action:playerAction,style});
    const privateMove = privateAction(playerAction);
    const visibleAction = privateMove ? '玩家没有公开这次行动的细节。' : playerAction;
    const safeView = { ...view, inventory:[], history:view.history.filter(h=>!privateAction(h.content)) };
    const prompt = buildRpPrompt(safeView, visibleAction);
    if (isDsmp && prompt[0]?.role === 'system') {
      const ph = DSMP_PHASES[cur.phaseIndex ?? 0] || DSMP_PHASES[0];
      prompt[0] = {
        role: 'system',
        content: prompt[0].content.replace('《风花之刻》', '《DSMP 第二季 · Technoblade 回归》')
          + `\n【剧本核心原则】当前阶段=${ph.label}；目标=${ph.goal}；Technoblade 保持冷峻克制、黑色幽默、重契约护短、绝不无脑降智。`,
      };
    }
    // Apply unified gear steering block (Story Grid / BDI / switches / event page / Studio / External Ego).
    const rawStudio = getKv('unified_studio_state', null) || createEmptyStudioState();
    const studioCur = { ...rawStudio, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
    const followKey=(record,turn)=>createHash('sha256').update(JSON.stringify([activeProject(),runEpoch(ctx),turn,
      record.witness,record.preset,record.kind,record.id,record.tick,record.action,record.reply,
      record.actorId,record.due,record.lifeTick,record.phase])).digest('hex');
    let topic=null;
    if(followId!==undefined){
      const last=cur.history.at(-1);
      const offered=last?.turn===cur.turn && last.choices?.some(c=>c.action===playerAction && c.delta?.followId===followId);
      const stale=()=>sendJson(response,409,{ok:false,code:'STALE_TOPIC'});
      if(!offered||bound||topicId!==undefined||Object.keys(delta).length||privateMove)return stale();
      const records=experienceView(studioCur,audience);
      const record=records.find(e=>e.action===playerAction && followKey(e,cur.turn)===followId);
      if(record){
        topic=experienceBeat([record],playerAction,plan);
        if(!topic)return stale();
      }else{
        if(plan.hidden||plan.declined||plan.signatureIntentNow||plan.phase==='refusal')return stale();
        const agreement=records.find(e=>e.kind==='agreement');
        const option=agreement && planOptions(agreement).find(c=>c.action===playerAction);
        if(!option||followKey({...agreement,action:playerAction},cur.turn)!==followId)return stale();
        const result=lifeAction(studioCur,{op:'planTogether',actorId:agreement.actorId,inviteId:agreement.id,action:option.command},
          {rp:audience});
        if(!result.ok)return stale();
        const actors=result.state.actors;
        const due=actors[agreement.actorId].life.invitation.due;
        const line=option.command==='cancel'?'“这次的约定已取消。以后想见面，我们再约。”':`“已经改期，生活第 ${due} 步再见。”`;
        topic={line,actors,choices:[]};
      }
    }
    if(topicId!==undefined){
      if(!bound && playerAction==='聊聊近况' && !Object.keys(delta).length){
        topic=topicsFor(studioCur,cur,activeProject(),runEpoch(ctx)).find(t=>t.id===topicId)?.beat;
      }
      if(!topic)return sendJson(response,409,{ok:false,code:'STALE_TOPIC'});
    }
    const studioSteer = compileStudioSteeringForRp(studioCur, { rpState: audience, locations: locs });
    const speaker = spCur.characters?.[companionId];
    const role = speaker && speaker.name === audience.companion
      ? `当前角色 ${speaker.name} · 立场 ${speaker.philosophy} · 信念 ${speaker.belief.join('；')} · 意图 ${speaker.intention}` : '';
    const oc = getOcGraph()?.nodes?.filter(n => n.kind === 'oc' && n.id === companionId && n.label === audience.companion) || [];
    const ocDigest = oc.length === 1 ? `当前角色防御方式 ${oc[0].defense}` : '';
    const baseVersion = ctx.getRuntimeVersion();
    const prefPromptBlock = buildPreferencePromptBlock(prefPolicy, { characterPhilosophy: speaker?.philosophy || '' });
    const recent = companionView(audience).history.slice(-2).map(h => h.content);
    const boundActors = Object.values(studioCur.actors || {}).filter((a) => a && actorBinding(a) === companionId);
    const companionActor = boundActors.length === 1 ? boundActors[0] : null;
    const recallQuery = [playerAction, ...recent].filter(Boolean).join(' ').trim();
    const memoryRecall = companionActor && recallQuery
      ? buildMemoryRecallBlock(companionActor, {
        query: recallQuery,
        limit: 5,
        viewer: 'self',
        witness: companionId,
        excludeKinds: ['gamelet_result'],
        preset: isDsmp ? 'dsmp_s2' : 'windblume',
      })
      : { ok: true, engine: 'fallback', query: '', total: 0, matched: 0, usedIds: [], block: '', truncated: false };
    if (memoryRecall.usedIds.length > 0) {
      diag.record({
        level: 'info',
        scope: 'memory-recall',
        traceId: nextTraceId(),
        code: 'MEMORY_RECALL_INJECTED',
        message: `matched=${memoryRecall.matched} used=${memoryRecall.usedIds.join(',')}`,
      });
    }
    if (prompt[0]?.role === 'system') {
      const extraParts = [
        role, ocDigest, studioSteer, plan.steering, prefPromptBlock, memoryRecall.block, ...(spCur.authorOverrides || []),
      ].filter(Boolean);
      prompt[0] = { role: 'system', content: `${prompt[0].content}\n${extraParts.join('\n')}` };
    }
    const activeLore = retrieveActiveLore(cur.lorebook, [playerAction, ...recent]);
    const customAuth = typeof request.headers.authorization === 'string' ? request.headers.authorization.trim() : '';
    const custom = Boolean(customAuth);
    const modelRegistry = resolveModelProviders(process.env, {
      ...(custom && typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
        ? { llmBaseUrl: body.llmBaseUrl } : {}),
      ...(custom ? { llmApiKey: customAuth } : {}),
      ...(body?.offline === true ? { offline: true } : {}),
    });
    const remoteCfg = modelRegistry.providers.remote_env;
    const rawEnvKey = custom ? customAuth : (process.env.P1_LLM_API_KEY || '');
    const authHdr = custom ? customAuth : (rawEnvKey ? `Bearer ${rawEnvKey}` : '');
    const targetBase = remoteCfg?.baseUrl || '';
    const llmModel = body?.model || remoteCfg?.model || '';
    let turnResult = null;
    let mode = 'offline_fallback';
    let llmError = null;
    let modelProviderInfo = {
      id: remoteCfg?.available ? 'remote_env' : 'local',
      version: remoteCfg?.available ? remoteCfg.version : (modelRegistry.providers.local?.version || '1.0.0'),
      kind: 'llm',
    };
    let modelDegraded = !remoteCfg?.available;
    let modelReason = remoteCfg?.available ? '' : (remoteCfg?.reason || 'local_fallback');
    let modelReceipt = null;
    const llmTimeout = Math.min(30000, Math.max(1000,
      Number(body?.timeoutMs) || Number(process.env.P1_RP_LLM_TIMEOUT_MS) || 4500));
    if (!bound && !topic && body?.offline !== true) {
      const extraHeaders = authHdr ? { Authorization: authHdr } : {};
      if (targetBase.includes(':18911')) extraHeaders['x-nt-project'] = String(body?.projectId || 'p1-rp');
      const llmCall = await completeWithProvider(modelRegistry, {
        messages: prompt,
        model: llmModel,
        maxTokens: 900,
        temperature: 0.8,
        timeoutMs: llmTimeout,
        commandId: body?.commandId ? `llm:${body.commandId}` : '',
        costCap: body?.costCap,
      }, {
        callStructuredLlm,
        baseUrl: targetBase,
        apiKey: authHdr,
        model: llmModel,
        extraHeaders,
      });
      if (!llmCall.ok && llmCall.code === 'COST_LIMIT_EXCEEDED') {
        return sendJson(response, 400, {
          ok: false,
          code: 'COST_LIMIT_EXCEEDED',
          provider: modelProviderInfo,
          degraded: true,
          reason: llmCall.reason,
          estimatedUnits: llmCall.plan?.estimatedUnits,
          cap: llmCall.plan?.cap,
        });
      }
      modelReceipt = llmCall.receipt || null;
      modelProviderInfo = llmCall.receipt?.provider || {
        id: llmCall.providerId || 'local',
        version: '1.0.0',
        kind: 'llm',
      };
      modelDegraded = Boolean(llmCall.degraded);
      modelReason = redactProviderSecrets(llmCall.reason || '');
      if (llmCall.providerId === 'remote_env' && llmCall.ok && llmCall.result?.content) {
        const parsed = parseRpTurnOutput(llmCall.result.content);
        if (parsed.ok && !guardScene(plan, parsed)) llmError = 'STORY_BOUNDARY';
        else if (parsed.ok) { turnResult = parsed; mode = 'llm_live'; }
        else llmError = parsed.code;
      } else if (llmCall.raw?.errorCode) {
        llmError = redactSecrets(
          llmCall.raw.errorCode === 'NETWORK_ERROR' ? llmCall.raw.errorMessage : llmCall.raw.errorCode,
        );
      }
      diag.record({
        level: llmCall.providerId === 'remote_env' && !llmCall.degraded ? 'info' : 'warn',
        scope: 'llm-gateway',
        traceId: nextTraceId(),
        code: llmCall.raw?.errorCode ? String(llmCall.raw.errorCode) : (llmCall.degraded ? 'LLM_DEGRADED' : 'LLM_OK'),
        message: `rp turn provider=${modelProviderInfo.id} degraded=${modelDegraded}`,
        latencyMs: llmCall.raw?.latencyMs ?? 0,
      });
    }
    if (!turnResult) {
      turnResult = synthesizeLocalFallbackTurn(cur, playerAction);
      mode = 'offline_fallback';
    }
    if (audience !== cur && (turnResult.speaker !== audience.companion || turnResult.companion !== audience.companion)) {
      if (turnResult.speaker && turnResult.speaker !== audience.companion) {
        turnResult = synthesizeLocalFallbackTurn(cur, playerAction);
        llmError = 'SPEAKER_MISMATCH';
        mode = 'offline_fallback';
      }
      turnResult = { ...turnResult, companion: audience.companion, speaker: audience.companion };
    }
    if (mode === 'offline_fallback') {
      if (privateMove) turnResult = {...turnResult,narration:'四周依然如常。',memoryAdd:'',promiseAdd:'',usedLore:[]};
      turnResult = renderLocal(plan,turnResult);
    }
    const beat=!privateMove && turnResult.speaker===audience.companion && mode==='offline_fallback' &&
      (topic || (bound ? testimony(studioCur,audience,playerAction,plan) :
        experienceBeat(experienceView(studioCur,audience),playerAction,plan) || opinionBeat(studioCur,audience,playerAction,plan)));
    if(bound && !beat)return sendJson(response,409,{ok:false,code:'STALE_RP_TURN'});
    if(beat){
      const statementId=bound?ref:beat.testimony?randomUUID():null;
      const options=beat.testimony?beat.choices.map(c=>({...c,delta:{...c.delta,
        statementId,statementTurn:cur.turn+1,statementActor:beat.testimony.actorId}})):beat.choices.map(c=>{
          const record=experienceView(studioCur,audience).find(e=>e.action===c.action && e.reply);
          return record?{...c,delta:{followId:followKey(record,cur.turn+1)}}:c;
        });
      if(beat.record?.kind==='agreement')for(const {label,action} of planOptions(beat.record)){
        options.push({label,action,delta:{followId:followKey({...beat.record,action},cur.turn+1)}});
      }
      turnResult={...turnResult,...(beat.asNarrator?{speaker:'旁白'}:{}),narration:beat.line,
        choices:[...options,...(turnResult.choices||[])].slice(0,4),...(statementId?{statementId}:{}),
        ...(beat.testimony?{testimony:beat.testimony}:{})};
    }
    const rawNext = applyRpTurn(cur, { playerAction, delta, turnResult, mode });
    // Guard against LLM returning a scene ID from the wrong preset (e.g. favonius_hq inside dsmp_s2).
    const validSceneIds = new Set(locs.map((l) => l.id));
    const fallbackScene = validSceneIds.has(cur.scene) ? cur.scene : (locs[0]?.id || rawNext.scene);
    const safeScene = validSceneIds.has(rawNext.scene) ? rawNext.scene : fallbackScene;
    const nextPhaseIdx = isDsmp ? Math.min(2, Math.floor((rawNext.turn || 0) / 4)) : 0;
    const nextState = isDsmp ? {
      ...rawNext,
      scene: safeScene,
      preset: 'dsmp_s2',
      phaseIndex: nextPhaseIdx,
      phaseLabel: DSMP_PHASES[nextPhaseIdx].label,
    } : { ...rawNext, scene: safeScene };
    if (baseVersion !== ctx.getRuntimeVersion()) {
      return sendJson(response, 409, { ok: false, code: 'STALE_RP_TURN' });
    }
    const before = snapshot(ctx, cur, simCur);
    const studioSync = syncRpTurnIntoStudio(beat?.actors?{...studioCur,actors:beat.actors}:studioCur, {
      rpState: nextState, locations: locs, playerAction:visibleAction,
      delta,
      note: visibleAction || turnResult?.narration?.slice(0, 48) || '',
    });
    const world = { ...before.world, studio: studioSync.state || rawStudio, gear: bus.gearState,
      director: bus.directorState || directorState, emergence: bus.emergenceState || emergenceState };
    const undo = [...undoStack().slice(-9), before];
    const receipt=commitWorld(ctx, { rpState: nextState, simState: bus.simState || simCur, world }, undo, { auto:true,command });
    const lastHist = nextState.history[nextState.history.length - 1];
    const liveUi = buildLiveStageUi({
      rpState: nextState, simState: bus.simState || simCur, storyProcess: spCur, turn: turnResult,
    });
    return sendJson(response, 200, {
      ok: true, mode, projectId:activeProject(), preset: isDsmp ? 'dsmp_s2' : 'windblume',
      receipt, llmError, turn: turnResult, state: nextState, phases: isDsmp ? DSMP_PHASES : [],
      provider: modelProviderInfo,
      degraded: modelDegraded,
      reason: modelReason,
      modelReceipt,
      storyPlan: { phase:plan.phase, reason:plan.reason, choices:plan.choices, selected:plan.selected },
      preferencePolicy: {
        status: prefPolicy.status,
        preferredStyle: prefPolicy.preferredStyle,
        activeScope: prefPolicy.activeScope,
        effective: prefPolicy.effective,
        whyEffective: prefPolicy.whyEffective,
        shadowed: prefPolicy.shadowed,
        isLegacyFallback: Boolean(prefPolicy.activeScope?.isLegacyFallback),
        ephemeral: Boolean(prefPolicy.activeScope?.ephemeral),
        personalityInference: false,
      },
      inventoryDelta: lastHist?.inventoryDelta || [],
      activeLore, locations: locs, npcs,
      liveUi,
      gearTrace: bus.gearTrace,
      studioSync: {
        interactionId: studioSync.interactionId,
        unbound: studioSync.unbound || [],
        triggeredCount: studioSync.triggered?.length || 0,
        egoFired: studioSync.egoFired || 0,
        topAnchor: studioSync.state?.lastResult?.topAnchor || 'steady_state',
        tick: studioSync.state?.tick || 0,
      },
      gearSummary: {
        activePage: bus.activePage ? { id: bus.activePage.id, label: bus.activePage.label, trigger: bus.activePage.trigger } : null,
        switches: bus.gearState.switches,
        variables: bus.gearState.variables,
        selfSwitches: bus.gearState.selfSwitches,
      },
      visuals: resolveStageVisuals(nextState, liveUi, turnResult?.speaker || liveUi.companion),
      memoryRecall: {
        matched: memoryRecall.matched,
        usedIds: memoryRecall.usedIds,
        truncated: Boolean(memoryRecall.truncated),
      },
      compiledPromptTurns: prompt.length,
    });
  }

  return false;
}
