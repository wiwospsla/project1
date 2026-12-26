import { DEFAULT_LOCATIONS, DEFAULT_NPCS, createRpWorldState, retrieveActiveLore, buildRpPrompt, parseRpTurnOutput,
  synthesizeLocalFallbackTurn, applyRpTurn } from '../../core/rp_engine.mjs';
import { createDefaultWorldSim, projectNodeFocus } from '../../core/world_sim_plus.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { createStoryProcessState } from '../../core/story_process.mjs';
import { buildLiveStageUi } from '../../core/live_ui_schema.mjs';
import { DSMP_LOCATIONS, DSMP_NPCS, DSMP_PHASES, createDsmpRpState, createDsmpSimNodes } from '../../core/presets.mjs';
import { runGearBusTurn } from '../../core/gear_bus.mjs';
import { createDefaultOcGraph, summarizeOcGraphForSteering } from '../../core/oc_mind_engine.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { compileStudioSteeringForRp, syncRpTurnIntoStudio } from '../../core/studio_rp_bridge.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';

const SAVE_SLOT_IDS = [0, 1, 2, 3];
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
  const { saveEmergence, saveDirector, saveGear } = ctx;
  // Handlers below reply via 'return sendJson(...)'; make that signal handled.
  const sendJson = (res, status, payload) => { ctx.sendJson(res, status, payload); return true; };

  if (method === 'GET' && pathname === '/api/rp/slots') {
    const slots = SAVE_SLOT_IDS.map((slot) => buildSlotMeta(slot, getKv(`rp_quicksave_${slot}`)));
    return sendJson(response, 200, { ok: true, slots });
  }

  if (method === 'POST' && pathname === '/api/rp/save-slot') {
    const body = await readBody(request);
    const slot = Number(body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
    }
    const rpState = getKv('rp_mainline_state') || createRpWorldState();
    const simState = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const savedAt = new Date().toISOString();
    const record = buildSaveSlotRecord(slot, rpState, simState, savedAt);
    setKv(`rp_quicksave_${slot}`, record);
    return sendJson(response, 200, {
      ok: true, slot, isAuto: slot === 0, savedTurn: record.savedTurn, scene: record.scene,
      slotTime: record.slotTime, preset: record.preset, companion: record.companion,
      summary: record.summary, savedAt,
    });
  }

  if (method === 'POST' && pathname === '/api/rp/load-slot') {
    const body = await readBody(request);
    const slot = Number(body?.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
      return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
    }
    const saved = getKv(`rp_quicksave_${slot}`);
    if (!saved?.rpState) return sendJson(response, 404, { ok: false, code: 'EMPTY_SAVE_SLOT' });
    setKv('rp_mainline_state', saved.rpState);
    if (saved.simState) setKv('world_sim_plus_state', saved.simState);
    const spCur = getKv('story_process_state') || createStoryProcessState(saved.rpState.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
    const rpState = saved.rpState;
    const simCur = saved.simState || createDefaultWorldSim();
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
    const rpState = getKv('rp_mainline_state');
    if (!rpState || !Array.isArray(rpState.history) || rpState.history.length === 0) {
      return sendJson(response, 400, { ok: false, code: 'NOTHING_TO_UNDO' });
    }
    const hist = [...rpState.history];
    if (hist.at(-1)?.role === 'narrator') hist.pop();
    if (hist.at(-1)?.role === 'player') hist.pop();
    const nextRp = { ...rpState, history: hist, turn: Math.max(0, hist.filter((h) => h.role === 'narrator').length) };
    setKv('rp_mainline_state', nextRp);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spCur = getKv('story_process_state') || createStoryProcessState(nextRp.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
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
    const body = await readBody(request);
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
    setKv('rp_mainline_state', fresh);
    setKv('world_sim_plus_state', nextSim);
    setKv('story_process_state', nextSp);
    setKv('oc_mind_graph_state', nextOcGraph);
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
      ok: true, mode, preset: isDsmp ? 'dsmp_s2' : 'windblume',
      state: rpState, phases: isDsmp ? DSMP_PHASES : [],
      inventoryDelta: lastNarrator?.inventoryDelta || [],
      locations: locs, npcs,
      liveUi,
      visuals: resolveStageVisuals(rpState, liveUi, turnObj?.speaker || liveUi.companion),
      turn: turnObj,
    });
  }

  if (method === 'POST' && pathname === '/api/rp/set-var') {
    const body = await readBody(request);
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
    const body = await readBody(request);
    const cur = createRpWorldState(getKv('rp_mainline_state') || {});
    const keys = Array.isArray(body?.keys)
      ? body.keys.map((k) => String(k || '').trim()).filter(Boolean)
      : String(body?.keys || '').split(/[,，\s]+/).map((k) => k.trim()).filter(Boolean);
    const content = String(body?.content || '').trim().slice(0, 400);
    if (!keys.length || !content) return sendJson(response, 400, { ok: false, code: 'INVALID_LORE_ENTRY' });
    const id = String(body?.id || `lore_${cur.lorebook.length + 1}`).trim().slice(0, 48);
    const nextLore = [...cur.lorebook.filter((l) => l.id !== id), { id, keys, content }].slice(-40);
    const nextState = createRpWorldState({ ...cur, lorebook: nextLore });
    setKv('rp_mainline_state', nextState);
    return sendJson(response, 200, { ok: true, entry: { id, keys, content }, state: nextState });
  }

  if (method === 'POST' && pathname === '/api/rp/reset') {
    const body = await readBody(request, true);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const spCur = getKv('story_process_state') || createStoryProcessState('windblume');
    const fresh = createRpWorldState({
      playerName: typeof body?.playerName === 'string' && body.playerName.trim() ? body.playerName.trim() : '旅者',
      companion: typeof body?.companion === 'string' && body.companion.trim() ? body.companion.trim() : '温迪',
    });
    setKv('rp_mainline_state', fresh);
    const liveUi = buildLiveStageUi({ rpState: fresh, simState: simCur, storyProcess: spCur, turn: null });
    return sendJson(response, 200, {
      ok: true, mode: null, state: fresh, locations: DEFAULT_LOCATIONS, npcs: DEFAULT_NPCS,
      liveUi,
      visuals: resolveStageVisuals(fresh, liveUi, liveUi.companion),
    });
  }

  if (method === 'POST' && pathname === '/api/rp/turn') {
    const body = await readBody(request);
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
    const delta = body?.delta && typeof body.delta === 'object' ? body.delta : {};
    // Low-compute deterministic Gear Bus runs BEFORE the LLM so all existing engines co-drive the turn.
    const bus = runGearBusTurn({
      rpState: cur,
      simState: simCur,
      emergenceState,
      directorState,
      storyProcessState: spCur,
      festivalState,
      duelState,
      gearState,
      playerAction,
      actorId: body?.actorId || '',
    });
    const prompt = buildRpPrompt(cur, playerAction, bus.simState || simCur);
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
    const studioSteer = compileStudioSteeringForRp(studioCur);
    const ocDigest = summarizeOcGraphForSteering(getOcGraph(), body?.actorId || cur.companion || '');
    if (prompt[0]?.role === 'system' && bus.compactSteeringBlock) {
      const extraParts = [bus.compactSteeringBlock, ocDigest, studioSteer].filter(Boolean);
      prompt[0] = { role: 'system', content: `${prompt[0].content}\n${extraParts.join('\n')}` };
    }
    const activeLore = retrieveActiveLore(cur.lorebook, [playerAction, ...cur.history.slice(-2).map((h) => h.content)]);
    const llmBase = (process.env.P1_LLM_BASE_URL || '').replace(/\/+$/, '');
    const llmKey = process.env.P1_LLM_API_KEY || '';
    const llmModel = process.env.P1_LLM_MODEL || 'gemini-4-hydrogen';
    let turnResult = null;
    let mode = 'offline_fallback';
    let llmError = null;
    const authHdr = typeof request.headers.authorization === 'string' && request.headers.authorization.trim()
      ? request.headers.authorization.trim()
      : (llmKey ? `Bearer ${llmKey}` : '');
    const targetBase = typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
      ? body.llmBaseUrl.replace(/\/+$/, '') : llmBase;
    const llmTimeout = Math.min(30000, Math.max(1000,
      Number(body?.timeoutMs) || Number(process.env.P1_RP_LLM_TIMEOUT_MS) || 4500));
    if (targetBase && authHdr && body?.offline !== true) {
      const extraHeaders = { Authorization: authHdr };
      if (targetBase.includes(':18911')) extraHeaders['x-nt-project'] = String(body?.projectId || 'p1-rp');
      const llmRes = await callStructuredLlm({
        baseUrl: targetBase,
        apiKey: authHdr,
        model: body?.model || llmModel,
        messages: prompt,
        maxTokens: 900,
        temperature: 0.8,
        timeoutMs: llmTimeout,
        extraHeaders,
      });
      if (llmRes.ok || llmRes.errorCode === 'EMPTY_CONTENT') {
        const parsed = parseRpTurnOutput(llmRes.content);
        if (parsed.ok) { turnResult = parsed; mode = 'llm_live'; }
        else llmError = parsed.code;
      } else {
        llmError = redactSecrets(llmRes.errorCode === 'NETWORK_ERROR' ? llmRes.errorMessage : llmRes.errorCode);
      }
      diag.record({
        level: llmRes.ok ? 'info' : 'warn', scope: 'llm-gateway', traceId: nextTraceId(),
        code: llmRes.ok ? 'LLM_OK' : String(llmRes.errorCode || 'LLM_FAIL'), message: 'rp turn', latencyMs: llmRes.latencyMs,
      });
    }
    if (!turnResult) {
      turnResult = synthesizeLocalFallbackTurn(cur, playerAction);
      mode = 'offline_fallback';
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
    setKv('rp_mainline_state', nextState);
    // Slot 0 autosave: best-effort only so a storage hiccup can never fail a turn.
    try {
      const autoSim = bus.simState || simCur;
      setKv('rp_quicksave_0', buildSaveSlotRecord(0, nextState, autoSim, new Date().toISOString()));
    } catch { /* autosave is best-effort */ }
    if (bus.simState) setKv('world_sim_plus_state', bus.simState);
    if (bus.emergenceState) saveEmergence(bus.emergenceState);
    if (bus.directorState) saveDirector(bus.directorState, trustBelief);
    saveGear(bus.gearState);
    const studioSync = syncRpTurnIntoStudio(studioCur, {
      playerAction,
      delta,
      note: playerAction || turnResult?.narration?.slice(0, 48) || '',
    });
    if (studioSync.ok && studioSync.state) setKv('unified_studio_state', studioSync.state);
    const lastHist = nextState.history[nextState.history.length - 1];
    const liveUi = buildLiveStageUi({
      rpState: nextState, simState: bus.simState || simCur, storyProcess: spCur, turn: turnResult,
    });
    return sendJson(response, 200, {
      ok: true, mode, preset: isDsmp ? 'dsmp_s2' : 'windblume',
      llmError, turn: turnResult, state: nextState, phases: isDsmp ? DSMP_PHASES : [],
      inventoryDelta: lastHist?.inventoryDelta || [],
      activeLore, locations: locs, npcs,
      liveUi,
      gearTrace: bus.gearTrace,
      studioSync: {
        interactionId: studioSync.interactionId,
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
      compiledPromptTurns: prompt.length,
    });
  }

  return false;
}
