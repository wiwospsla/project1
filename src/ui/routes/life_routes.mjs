import { createDefaultWorldSim, WORLD_MODULE_VERSION } from '../../core/world_sim_plus.mjs';
import { applyInfluence } from '../../core/world_influence.mjs';
import { mediaAt } from '../../core/subject_index.mjs';
import { recordHistoryStep, normalizeHistory } from '../../core/sharded_history.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { lifeAction, lifeWorld, lifeSnapshot, waitingFor, searchLifeTimeline } from '../../core/life.mjs';
import { getLastRequestActivityAt, syncStudioStateMemories } from '../../infrastructure/memory_store_sqlite.mjs';
import { createDefaultOcGraph, OC_MIND_MODULE_VERSION } from '../../core/oc_mind_engine.mjs';
import { STORY_PROCESS_MODULE_VERSION, STORY_PROVIDER_ID } from '../../core/story_process.mjs';
import { ensurePluginRegistry, togglePluginEnabled } from '../../core/plugin_host.mjs';
import { checkTurn, persistReceipt, runEpoch } from './turn_receipts.mjs';
import {
  PROVIDER_KEYS,
  LEGACY_DISABLED_KEYS,
  resolveCanonicalProviderState,
  buildLifeProviderStatus,
} from '../../core/module_runtime.mjs';

const WORLD_DEFAULT_PROVIDER = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world', label: '内置世界沙盘引擎' };
const STORY_DEFAULT_PROVIDER = {
  enabled: true, version: STORY_PROCESS_MODULE_VERSION, providerId: STORY_PROVIDER_ID, label: '内置故事图谱与编排引擎',
};
const OC_DEFAULT_PROVIDER = {
  enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality', label: '内置 OC 人格与认知图引擎',
};
const STORY_PLUGIN_ID = 'core_story_workbench';

/**
 * Shared read-only OC graph resolver (never calls ctx.getOcGraph, which writes defaults on missing KV).
 * Returns the saved graph when populated, otherwise an ephemeral default matching mondstadt_rpg_server's getOcGraph preset rule.
 */
export function readOcGraphReadOnly(getKv, presetHint = '') {
  if (typeof getKv !== 'function') return null;
  try {
    const saved = getKv('oc_mind_graph_state');
    if (saved && Array.isArray(saved.nodes) && saved.nodes.length > 0) return saved;
    const preset = presetHint || (getKv('rp_mainline_state')?.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume');
    return createDefaultOcGraph(preset);
  } catch {
    return null;
  }
}

export function readLifeOcProviderInfo(getKv) {
  const ocState = resolveCanonicalProviderState({
    canonical: typeof getKv === 'function' ? getKv(PROVIDER_KEYS.oc) : null,
    defaults: OC_DEFAULT_PROVIDER,
  });
  const compatible = String(ocState.version || OC_MIND_MODULE_VERSION).split('.')[0] === String(OC_MIND_MODULE_VERSION).split('.')[0];
  const ocProviderDetails = {
    ...ocState,
    status: ocState.enabled === false
      ? 'disabled'
      : (!compatible ? 'version_mismatch' : 'active'),
    compatible,
    expectedVersion: OC_MIND_MODULE_VERSION,
    reason: ocState.enabled === false
      ? '人格图提供者已停用，独立生活沿用默认节奏。'
      : (!compatible ? '人格图提供者版本不兼容，独立生活沿用默认节奏。' : ''),
  };
  return { ocState, ocProviderDetails };
}

function readLifeProviderStates(getKv) {
  const studio = getKv('unified_studio_state');
  const reg = ensurePluginRegistry(studio);
  const plugin = reg.plugins?.[STORY_PLUGIN_ID];
  const worldState = resolveCanonicalProviderState({
    canonical: getKv(PROVIDER_KEYS.world),
    legacyDisabled: getKv(LEGACY_DISABLED_KEYS.world),
    defaults: WORLD_DEFAULT_PROVIDER,
  });
  const storyState = resolveCanonicalProviderState({
    canonical: getKv(PROVIDER_KEYS.story),
    pluginEnabled: plugin ? plugin.enabled !== false : undefined,
    legacyDisabled: getKv(LEGACY_DISABLED_KEYS.story),
    defaults: STORY_DEFAULT_PROVIDER,
  });
  const { ocState, ocProviderDetails } = readLifeOcProviderInfo(getKv);
  const base = buildLifeProviderStatus(worldState, storyState, WORLD_MODULE_VERSION, STORY_PROCESS_MODULE_VERSION);
  return {
    worldState,
    storyState,
    ocState,
    ocProviderDetails,
    ...base,
    providers: { ...base.providers, oc: ocProviderDetails.status },
    providerDetails: { ...base.providerDetails, oc: ocProviderDetails },
  };
}

export function simulateLife(ctx,studio,player,body) {
  const { worldDisabled, storyDisabled, ocState } = readLifeProviderStates(ctx.getKv);
  const sim = worldDisabled ? null : (ctx.getKv('world_sim_plus_state') || createDefaultWorldSim());
  const ocGraph = readOcGraphReadOnly(ctx.getKv, player?.preset || studio?.preset || 'windblume');
  const effectivePlayer = storyDisabled ? { ...player, storyDisabled: true, worldDisabled } : { ...player, worldDisabled };
  return lifeAction(lifeWorld(studio,effectivePlayer),body,{rp:effectivePlayer,sim,ocGraph,ocProviderState:ocState});
}

export const DEFAULT_LIFE_IDLE_WINDOW_MS = 0;

export function createLifeController(ctx, testInterval, options = {}) {
  const { getKv, setKv, sendJson, readBody } = ctx;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const lastActivityFn = typeof options.lastActivityFn === 'function'
    ? options.lastActivityFn
    : getLastRequestActivityAt;
  const idleWindowMs = Number.isFinite(options.idleWindowMs) && options.idleWindowMs >= 0
    ? Math.trunc(options.idleWindowMs)
    : DEFAULT_LIFE_IDLE_WINDOW_MS;
  const setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;
  let timer, stopped = false, busy = 0, fault = '', skippedForActivity = 0;
  function isRequestActive() {
    if (idleWindowMs <= 0) return false;
    const last = Number(lastActivityFn() ?? 0);
    if (!Number.isFinite(last) || last <= 0) return false;
    return nowFn() - last < idleWindowMs;
  }
  function getStats() {
    return {
      skippedForActivity,
      idleWindowMs,
      busy,
      stopped,
      fault,
    };
  }
  const config = () => getKv('life_clock') || { enabled:false, intervalMs:30000 };
  const raw = () => getKv('unified_studio_state') || createEmptyStudioState();
  const rp = () => getKv('rp_mainline_state') || createRpWorldState();
  const providerInfo = () => readLifeProviderStates(getKv);
  const simulation = () => providerInfo().worldDisabled ? null : (getKv('world_sim_plus_state') || createDefaultWorldSim());
  function view(urlObj = null) {
    const player = rp();
    const st = raw();
    const pInfo = providerInfo();
    const flags = {
      worldDisabled: pInfo.worldDisabled,
      storyDisabled: pInfo.storyDisabled,
      ocGraph: readOcGraphReadOnly(getKv, player?.preset || st?.preset || 'windblume'),
      ocProviderState: pInfo.ocState,
    };
    const snapshot = lifeSnapshot(lifeWorld(st,player),player,simulation(),flags);
    const slots = ctx.getAssetSlots();
    const q = urlObj?.searchParams?.get('q') || '';
    const branch = urlObj?.searchParams?.get('branch') || '';
    const witness = urlObj?.searchParams?.get('witness') || '';
    const actorFilter = urlObj?.searchParams?.get('actorId') || '';
    const viewer = urlObj?.searchParams?.get('viewer') || 'self';
    const mergedProviders = pInfo.providers;
    const mergedProviderDetails = pInfo.providerDetails;
    for (const actor of snapshot.actors) {
      const slot = ctx.portraitSlotFor(actor.linkedOcId || `card:${actor.id}`, player);
      actor.portraitSlot = slot;
      actor.portrait = mediaAt(st.cube?.mediaBindings,player.preset,slot,'image','default',slots[slot]?.url).url || null;
      actor.providers = { ...mergedProviders };
      if (q || branch || witness) {
        actor.timelineFiltered = searchLifeTimeline(actor.timeline, q, { branch, witness, viewer });
      }
    }
    const result = {
      ...snapshot,
      providers: mergedProviders,
      providerDetails: mergedProviderDetails,
      ...config(),
      fault,
      skippedForActivity,
      projectId:getKv('rp_projects_index')?.activeId || 'default',
    };
    if (actorFilter && (q || branch || witness)) {
      const target = snapshot.actors.find(a => a.id === actorFilter);
      result.timelineResults = target ? searchLifeTimeline(target.timeline, q, { branch, witness, viewer }) : [];
      result.timelineQuery = { actorId: actorFilter, q, branch, witness, viewer };
    }
    return result;
  }
  function perform(body) {
    const current = raw();
    const player = rp();
    const isInviteOp = ['answerInvite', 'planTogether'].includes(body.op);
    if (isInviteOp && (!body.projectId || !body.preset || body.epoch !== (getKv('rp_run_epoch') || 'initial'))) {
      return { ok: false, code: 'STALE_INVITATION' };
    }
    if (body.op === 'localStep' && (body.expectedRev !== (current.studioRev || 0) || !body.projectId || !body.preset)) {
      return { ok: false, code: 'STALE_LOCAL_STEP' };
    }
    const activeProjectId = getKv('rp_projects_index')?.activeId || 'default';
    let command = null;
    if ((body.op === 'soloStep' || isInviteOp) && (body.commandId !== undefined || body.requestId !== undefined)) {
      command = checkTurn(ctx, activeProjectId, body, 'life-receipt-v1');
      if (command.error) return { ok: false, code: command.error, status: command.error === 'INVALID_COMMAND_ID' ? 400 : 409 };
      if (command.prior) return { ok: true, replayed: true, receipt: command.prior };
    }
    if (isInviteOp && body.expectedRev !== (current.studioRev || 0)) {
      return { ok: false, code: 'STALE_INVITATION' };
    }
    if (body.op === 'soloStep' && body.expectedRev !== undefined && body.expectedRev !== (current.studioRev || 0)) {
      return { ok: false, code: 'STALE_SOLO_STEP', status: 409 };
    }
    const result = simulateLife(ctx,current,player,body);
    if (!result.ok) {
      return result.code === 'STALE_OC_GRAPH' ? { ...result, status: 409 } : result;
    }
    const applied = body.op === 'step' && result.state.cube?.influences?.length
      ? applyInfluence({...result.state,preset:player.preset || 'windblume',slot:player.slot}) : result.state;
    const next = { ...applied, studioRev:(current.studioRev || 0)+1 };
    let receipt = null;
    ctx.transaction(() => {
      const history = normalizeHistory(getKv('unified_studio_history'));
      const previous = history.undo.at(-1);
      const label = `life_${body.op}`;
      let before = current;
      if (label === 'life_step' && previous?.label === label && !history.redo.length) {
        before = { ...current, ...previous.before };
        history.undo.pop();
      }
      const recorded = recordHistoryStep(history,before,next,{label});
      // A contiguous run of life steps may rebase a pending media edit. Other writes break the run.
      if (body.op === 'step') {
        const prior = getKv('life_revision_range');
        const start = current.studioRev || 0;
        setKv('life_revision_range',{from:prior?.to === start ? prior.from : start,to:next.studioRev});
      }
      if (ctx.db && typeof ctx.withMemorySyncSuppressed === 'function') {
        ctx.withMemorySyncSuppressed(() => setKv('unified_studio_state', next));
      } else {
        setKv('unified_studio_state', next);
      }
      setKv('unified_studio_history',recorded.history);
      if (ctx.db) {
        syncStudioStateMemories(ctx.db, next, {
          preset: player?.preset || next?.preset || 'windblume',
          prevState: current,
        });
      }
      if (command?.key) receipt = persistReceipt(ctx, command, next.studioRev);
    });
    return receipt ? { ok: true, replayed: false, receipt } : { ok: true };
  }
  function schedule() {
    clearTimeoutFn(timer);
    if (stopped || !config().enabled) return;
    timer = setTimeoutFn(() => {
      try {
        // Background life simulation yields during active HTTP requests so its synchronous
        // transaction write of unified_studio_state (required for state/history/memory atomicity)
        // never blocks health/interactive endpoints with multi-hundred-ms I/O + serialization.
        if (isRequestActive()) {
          skippedForActivity += 1;
        } else if (!busy && !waitingFor(raw())) {
          perform({op:'step'});
        }
        schedule();
      } catch (error) {
        fault = '心跳出错，已暂停';
        ctx.diag.record({level:'error',scope:'life',code:'LIFE_STEP_FAILED',message:String(error.message).slice(0,120)});
      }
    }, testInterval || config().intervalMs);
    timer?.unref?.();
  }
  return {
    start:schedule,
    stop() { stopped = true; clearTimeoutFn(timer); },
    getStats,
    async duringTurn(fn) { busy++; try { return await fn(); } finally { busy--; } },
    async handle(method,request,response) {
      let urlObj = null;
      try { urlObj = new URL(request.url || '/api/life', 'http://127.0.0.1'); } catch { /* ignore */ }
      const reply=()=>{
        response.setHeader('X-P1-Life-Revision',String(raw().studioRev || 0));
        response.setHeader('X-P1-Life-Epoch',getKv('rp_run_epoch')||'initial');
        return sendJson(response,200,view(urlObj));
      };
      if (method === 'GET') return reply();
      if (method !== 'POST') return sendJson(response,405,{ok:false,code:'METHOD_NOT_ALLOWED'});
      const body = await readBody(request);
      if ((body.projectId !== undefined && body.projectId !== (getKv('rp_projects_index')?.activeId || 'default')) ||
          (body.preset !== undefined && body.preset !== (rp().preset || 'windblume'))) {
        return sendJson(response,409,{ok:false,code:'STALE_PROJECT'});
      }
      if(body.epoch!==undefined && body.epoch!==(getKv('rp_run_epoch')||'initial')){
        return sendJson(response,409,{ok:false,code:'STALE_INVITATION'});
      }
      if (body.op === 'configure') {
        const intervalMs = body.intervalMs ?? config().intervalMs;
        if (typeof body.enabled !== 'boolean' || ![10000,30000,60000].includes(intervalMs)) {
          return sendJson(response,400,{ok:false,code:'INVALID_LIFE_CLOCK'});
        }
        setKv('life_clock',{enabled:body.enabled,intervalMs});
        fault = '';
        schedule();
      } else if (body.op === 'setProviders') {
        const pInfo = readLifeProviderStates(getKv);
        const persist = () => {
          if (typeof body.worldDisabled === 'boolean') {
            const nextWorld = {
              enabled: !body.worldDisabled,
              providerId: pInfo.worldState.providerId,
              version: pInfo.worldState.version,
              label: pInfo.worldState.label,
            };
            setKv(PROVIDER_KEYS.world, nextWorld);
            setKv(LEGACY_DISABLED_KEYS.world, body.worldDisabled);
          }
          if (typeof body.storyDisabled === 'boolean') {
            const nextStory = {
              enabled: !body.storyDisabled,
              providerId: pInfo.storyState.providerId,
              version: pInfo.storyState.version,
              label: pInfo.storyState.label,
            };
            setKv(PROVIDER_KEYS.story, nextStory);
            setKv(LEGACY_DISABLED_KEYS.story, body.storyDisabled);
            const studio = getKv('unified_studio_state');
            if (studio && typeof studio === 'object' && studio.pluginRegistry) {
              let reg = ensurePluginRegistry(studio);
              if (reg.plugins?.[STORY_PLUGIN_ID]) {
                const toggled = togglePluginEnabled(reg, STORY_PLUGIN_ID, nextStory.enabled);
                if (toggled.ok) reg = toggled.registry;
                setKv('unified_studio_state', { ...studio, pluginRegistry: reg });
              }
            }
          }
        };
        if (typeof ctx.transaction === 'function') ctx.transaction(persist);
        else persist();
        fault = '';
      } else {
        if (busy) return sendJson(response,409,{ok:false,code:'RP_TURN_BUSY'});
        const r = perform(body);
        if (!r.ok) return sendJson(response,r.status || 409,r);
        if (r.receipt) {
          const payload = view(urlObj);
          response.setHeader('X-P1-Life-Revision',String(raw().studioRev || 0));
          response.setHeader('X-P1-Life-Epoch',getKv('rp_run_epoch')||'initial');
          return sendJson(response,200,{ ...payload, replayed: Boolean(r.replayed), receipt: r.receipt });
        }
      }
      return reply();
    },
  };
}
