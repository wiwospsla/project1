import { createDefaultWorldSim } from '../../core/world_sim_plus.mjs';
import { applyInfluence } from '../../core/world_influence.mjs';
import { mediaAt } from '../../core/subject_index.mjs';
import { recordHistoryStep, normalizeHistory } from '../../core/sharded_history.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { lifeAction, lifeWorld, lifeSnapshot, waitingFor } from '../../core/life.mjs';

export function simulateLife(ctx,studio,player,body) {
  const sim=ctx.getKv('world_sim_plus_state') || createDefaultWorldSim();
  return lifeAction(lifeWorld(studio,player),body,{rp:player,sim});
}

export function createLifeController(ctx, testInterval) {
  const { getKv, setKv, sendJson, readBody } = ctx;
  let timer, stopped = false, busy = 0, fault = '';
  const config = () => getKv('life_clock') || { enabled:false, intervalMs:30000 };
  const raw = () => getKv('unified_studio_state') || createEmptyStudioState();
  const rp = () => getKv('rp_mainline_state') || createRpWorldState();
  const simulation=()=>getKv('world_sim_plus_state') || createDefaultWorldSim();
  function view() {
    const player = rp();
    const st = raw();
    const snapshot = lifeSnapshot(lifeWorld(st,player),player,simulation());
    const slots = ctx.getAssetSlots();
    for (const actor of snapshot.actors) {
      const slot = ctx.portraitSlotFor(actor.linkedOcId || `card:${actor.id}`, player);
      actor.portraitSlot = slot;
      actor.portrait = mediaAt(st.cube?.mediaBindings,player.preset,slot,'image','default',slots[slot]?.url).url || null;
    }
    return { ...snapshot, ...config(), fault, projectId:getKv('rp_projects_index')?.activeId || 'default' };
  }
  function perform(body) {
    const current = raw();
    const player = rp();
    if(['answerInvite','planTogether'].includes(body.op) && (body.expectedRev!==(current.studioRev||0) || !body.projectId || !body.preset ||
      body.epoch!==(getKv('rp_run_epoch')||'initial'))){
      return {ok:false,code:'STALE_INVITATION'};
    }
    if(body.op==='localStep' && (body.expectedRev!==(current.studioRev || 0) || !body.projectId || !body.preset)){
      return {ok:false,code:'STALE_LOCAL_STEP'};
    }
    const result = simulateLife(ctx,current,player,body);
    if (!result.ok) return result;
    const applied = body.op === 'step' && result.state.cube?.influences?.length
      ? applyInfluence({...result.state,preset:player.preset || 'windblume',slot:player.slot}) : result.state;
    const next = { ...applied, studioRev:(current.studioRev || 0)+1 };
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
      setKv('unified_studio_state',next);
      setKv('unified_studio_history',recorded.history);
    });
    return {ok:true};
  }
  function schedule() {
    clearTimeout(timer);
    if (stopped || !config().enabled) return;
    timer = setTimeout(() => {
      try {
        if (!busy && !waitingFor(raw())) perform({op:'step'});
        schedule();
      } catch (error) {
        fault = '心跳出错，已暂停';
        ctx.diag.record({level:'error',scope:'life',code:'LIFE_STEP_FAILED',message:String(error.message).slice(0,120)});
      }
    }, testInterval || config().intervalMs);
    timer.unref();
  }
  return {
    start:schedule,
    stop() { stopped = true; clearTimeout(timer); },
    async duringTurn(fn) { busy++; try { return await fn(); } finally { busy--; } },
    async handle(method,request,response) {
      const reply=()=>{
        response.setHeader('X-P1-Life-Revision',String(raw().studioRev || 0));
        response.setHeader('X-P1-Life-Epoch',getKv('rp_run_epoch')||'initial');
        return sendJson(response,200,view());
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
      } else {
        if (busy) return sendJson(response,409,{ok:false,code:'RP_TURN_BUSY'});
        const r = perform(body);
        if (!r.ok) return sendJson(response,409,r);
      }
      return reply();
    },
  };
}
