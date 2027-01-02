import {checkTurn, persistReceipt, runEpoch} from './turn_receipts.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { buildDispatchDraft } from '../../core/material_dispatcher.mjs';
import { createEmptyStudioState, buildStudioSnapshot, applyStudioAction } from '../../core/unified_studio_store.mjs';
import { createStoryProcessState } from '../../core/story_process.mjs';
import { isDeepStrictEqual } from 'node:util';
import { captureBranch, restoreBranch, normalizeSavedWorld } from './rp_routes.mjs';
import { ocRevision } from './oc_revision.mjs';
import { buildCanonicalActorProjection } from '../../core/canonical_projection.mjs';
import { applyStudioBackbone, planStudioGamelet } from '../../core/studio_backbone_adapter.mjs';
import {
  ACTIVITY_ENGINE_VERSION,
  ACTIVITY_PROVIDER_ID,
  discoverActivities,
  planActivityAction,
} from '../../core/activity_engine.mjs';
import {
  evaluateModuleGate,
  resolveModuleProviderState,
} from '../../core/module_runtime.mjs';
import {
  createBackboneRegistry,
  resolveBackbone,
  planBackbone,
  applyBackbone,
} from '../../core/backbone_contract.mjs';
import { createHistory, normalizeHistory, recordHistoryStep, stepUndo, stepRedo } from '../../core/sharded_history.mjs';
import {
  SYNC_SCHEMA,
  createSyncSession,
  planSyncApply,
  applySyncApply,
} from '../../core/studio_sync.mjs';

const withRev = (state, rev) => (rev > 0 ? { ...state, studioRev: rev } : state);
const stripRev = ({ studioRev: _rev, ...rest }) => rest;

const ACT_BACKBONE_SCOPE = 'activity';
const ACT_RECEIPTS_KEY = 'activity_module_receipts';
const actProviderState = (getKv) => resolveModuleProviderState(getKv, 'activity') || {
  enabled: true,
  providerId: ACTIVITY_PROVIDER_ID,
  version: ACTIVITY_ENGINE_VERSION,
  label: '内置日常活动引擎',
};
const actReceipts = (getKv) => ({ ...(getKv(ACT_RECEIPTS_KEY) || {}) });
const actStableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const actBackboneRegistry = (providerState = {}) => {
  const ver = typeof providerState.version === 'string' && /^\d+\.\d+\.\d+$/.test(providerState.version)
    ? providerState.version
    : ACTIVITY_ENGINE_VERSION;
  return createBackboneRegistry([{
    id: providerState.providerId || ACTIVITY_PROVIDER_ID,
    version: ver,
    enabled: providerState.enabled !== false,
    readOnly: false,
    observers: ['player', 'author'],
    reads: ['unified_studio_state', 'world_sim_plus_state', 'field:unified_studio_state.actors'],
    writes: ['unified_studio_state'],
    operations: ['activity_discover', 'activity_plan', 'activity_commit'],
  }]);
};
const resolveActBackboneEnvelope = (cur, provider, {
  observer = 'player',
  actorId = '',
  sceneId = '',
  activityId = '',
  purpose = 'inspect',
} = {}) => {
  const safeObs = observer === 'author' ? 'author' : 'player';
  const ref = {
    id: String(activityId || sceneId || actorId || 'activity'),
    kind: activityId ? 'activity' : 'activity_catalog',
    actorId: String(actorId || cur?.activeActorId || ''),
    sceneId: String(sceneId || cur?.activeSceneId || ''),
  };
  return resolveBackbone(actBackboneRegistry(provider), {
    providerId: provider.providerId || ACTIVITY_PROVIDER_ID,
    observer: safeObs,
    scope: ACT_BACKBONE_SCOPE,
    ref,
    purpose,
  });
};
const buildActBackbonePlan = (cur, provider, planInput, {
  currentRev,
  domainPlan,
  observer = 'player',
  seed = 'activity-plan-v1',
} = {}) => {
  const resolved = resolveActBackboneEnvelope(cur, provider, {
    observer,
    actorId: planInput.actorId,
    sceneId: planInput.sceneId,
    activityId: planInput.activityId,
    purpose: 'plan',
  });
  if (!resolved.ok) return resolved;
  return planBackbone(resolved, {
    actorId: planInput.actorId,
    sceneId: planInput.sceneId,
    activityId: planInput.activityId,
    actionId: planInput.actionId,
    instanceId: planInput.instanceId ?? null,
    partnerId: planInput.partnerId ?? null,
    slot: domainPlan?.slot || planInput.slot || 'default',
    useOptionalGamelet: Boolean(planInput.useOptionalGamelet),
    projectId: planInput.projectId,
    epoch: planInput.epoch,
    expectedRev: currentRev,
    domainPlanId: domainPlan?.planId || null,
  }, {
    ruleVersion: ACTIVITY_ENGINE_VERSION,
    at: Number(cur?.tick || 0),
    seed: String(seed || 'activity-plan-v1'),
  });
};
const verifyActBackbonePlan = (cur, provider, plan, {
  projectId,
  epoch,
  currentRev,
  rpSaved,
  worldSim,
} = {}) => {
  const provId = provider.providerId || ACTIVITY_PROVIDER_ID;
  const provVer = provider.version || ACTIVITY_ENGINE_VERSION;
  const curTick = Number(cur?.tick || 0);
  if (plan?.schema !== 'p1.backbone_plan.v1' || typeof plan?.planId !== 'string' || !plan.planId.trim()) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_envelope' };
  }
  if (plan.providerId !== provId) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'provider_mismatch' };
  }
  if (plan.providerVersion !== provVer || plan.ruleVersion !== ACTIVITY_ENGINE_VERSION) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'version_mismatch' };
  }
  if (plan.scope !== ACT_BACKBONE_SCOPE) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'scope_mismatch' };
  }
  if (plan.at !== curTick) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'base_rev_mismatch' };
  }
  if (typeof plan.seed !== 'string') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'seed_invalid' };
  }
  const input = plan?.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_input' };
  }
  if (input.projectId !== projectId) {
    return { ok: false, code: 'STALE_PROJECT' };
  }
  if (input.epoch !== epoch) {
    return { ok: false, code: 'STALE_RUN' };
  }
  if (input.expectedRev !== currentRev) {
    return { ok: false, code: 'STALE_STUDIO_REV', currentRev };
  }
  const planArgs = {
    projectId,
    epoch,
    expectedRev: currentRev,
    actorId: input.actorId,
    sceneId: input.sceneId,
    activityId: input.activityId,
    actionId: input.actionId,
    instanceId: input.instanceId !== undefined ? input.instanceId : null,
    observer: 'player',
    slot: input.slot || (rpSaved?.slot || cur.slot || 'default'),
    worldSim,
    partnerId: input.partnerId || null,
    useOptionalGamelet: Boolean(input.useOptionalGamelet),
  };
  const domainPlan = planActivityAction(cur, planArgs);
  if (!domainPlan.ok) return domainPlan;
  const canonical = buildActBackbonePlan(cur, provider, planArgs, {
    currentRev,
    domainPlan: domainPlan.plan,
    observer: 'player',
    seed: plan.seed,
  });
  if (!canonical.ok) return canonical;
  if (canonical.planId !== plan.planId || actStableJson(canonical.plan) !== actStableJson(plan)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'canonical_plan_mismatch' };
  }
  return { ok: true, canonical, domainPlan };
};

// Studio routes. ctx: { sendJson, readBody, getKv, setKv, getOcGraph }.
export async function handleStudioRoute({ method, pathname, request, response, ctx }) {
  const { readBody, getKv, setKv, getOcGraph } = ctx;
  const activeProject=()=>getKv('rp_projects_index')?.activeId || 'default';
  const send = (res, status, payload) => {
    ctx.sendJson(res, status, payload?.canonical ? { ...payload, projectId:activeProject(), epoch:runEpoch(ctx),
      ocRev: ocRevision(getOcGraph()) } : payload);
    return true;
  };

  if (method === 'GET' && pathname === '/api/studio/state') {
    const saved = getKv('unified_studio_state', null) || createEmptyStudioState();
    const rpSaved = getKv('rp_mainline_state');
    const isDsmp = rpSaved?.preset === 'dsmp_s2';
    const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
    const withCtx = { ...saved, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
    const hist = normalizeHistory(getKv('unified_studio_history', createHistory()));
    return send(response, 200, {
      ...buildStudioSnapshot(withCtx),
      studioRev: Number(saved.studioRev || 0),
      canonical: buildCanonicalActorProjection({ ocGraph: getOcGraph(), studioActors: withCtx.actors, storyProcess: spCur }),
      undoCount: hist.undo.length,
      redoCount: hist.redo.length,
    });
  }

  if (method === 'POST' && pathname === '/api/studio/action') {
    const body = await readBody(request);
    const rawCur = getKv('unified_studio_state', null) || createEmptyStudioState();
    const rpSaved = getKv('rp_mainline_state');
    const isDsmp = rpSaved?.preset === 'dsmp_s2';
    const spCur = getKv('story_process_state') || createStoryProcessState(isDsmp ? 'dsmp_s2' : 'windblume');
    const cur = { ...rawCur, storyProcess: spCur, preset: isDsmp ? 'dsmp_s2' : 'windblume' };
    const opName = String(body?.op || '').trim();
    const backup=['export_project_bundle','import_project_bundle'].includes(opName);
    if(backup && body.projectId!==undefined && body.projectId!==activeProject()){
      return send(response,409,{ok:false,code:'STALE_PROJECT'});
    }
    // Optional optimistic lock: callers that omit expectedRev keep the old last-write-wins behavior.
    const curRev = Number(rawCur.studioRev || 0);
    const prepare = input => {
      const g=cur.activeGamelet;
      if(!g?.instanceId || g.settled)return {ok:false,code:'NO_ACTIVE_GAMELET'};
      const options=buildStudioSnapshot(cur).gameletMoves;
      const choice=options.find(m=>Object.entries(m.args).every(([k,v])=>input?.[k]===v));
      if(!choice)return {ok:false,code:'MOVE_UNAVAILABLE'};
      const ref={actorId:g.actorId??null,sceneId:g.sceneId??null,epoch:runEpoch(ctx),revision:curRev};
      const proposed=planStudioGamelet(cur,{kind:'gamelet',input:choice.args,...ref},{at:cur.tick||0,scope:activeProject()});
      return {...proposed,preview:choice.preview??null};
    };
    if (opName === 'backbone_plan_gamelet') {
      const gameletGate = evaluateModuleGate(getKv, 'gamelet', ['backbone_plan_gamelet']);
      if (!gameletGate.ok) return send(response, gameletGate.status, { ...gameletGate, readOnly: true });
      if (typeof body.projectId !== 'string' || !body.projectId.trim() ||
          typeof body.epoch !== 'string' || !body.epoch.trim() ||
          !Number.isSafeInteger(body.expectedRev) || body.expectedRev < 0) {
        return send(response,400,{ok:false,code:'INVALID_COMMAND'});
      }
      if (body.projectId !== activeProject()) return send(response,409,{ok:false,code:'STALE_PROJECT'});
      if (body.epoch !== runEpoch(ctx)) return send(response,409,{ok:false,code:'STALE_RUN'});
      if (body.expectedRev !== curRev) return send(response,409,{ok:false,code:'STALE_STUDIO_REV',currentRev:curRev});
      if(body.observer!==undefined && body.observer!=='player')return send(response,403,{ok:false,code:'NOT_VISIBLE'});
      const result=prepare(body.input);
      return send(response,result.ok?200:400,{...result,studioRev:curRev,backbone:true});
    }
    if (opName === 'activity_discover') {
      const activityGate = evaluateModuleGate(getKv, 'activity', ['activity_discover']);
      if (!activityGate.ok) {
        return send(response, 200, {
          ok: true,
          degraded: true,
          providerGate: activityGate,
          activities: [],
          studioRev: curRev,
          projectId: activeProject(),
          epoch: runEpoch(ctx),
          readOnly: true,
          notice: activityGate.reason,
        });
      }
      const worldSim = getKv('world_sim_state', null);
      const slot = typeof body.slot === 'string' && body.slot.trim() ? body.slot.trim() : (rpSaved?.slot || cur.slot || 'default');
      const observer = body.observer === 'author' ? 'author' : 'player';
      const targetActorId = typeof body.actorId === 'string' && body.actorId.trim() ? body.actorId.trim() : cur.activeActorId;
      const targetSceneId = typeof body.sceneId === 'string' && body.sceneId.trim() ? body.sceneId.trim() : cur.activeSceneId;
      const result = discoverActivities(cur, {
        actorId: targetActorId,
        sceneId: targetSceneId,
        observer,
        slot,
        worldSim,
        partnerId: typeof body.partnerId === 'string' && body.partnerId.trim() ? body.partnerId.trim() : null,
      });
      const backbone = resolveActBackboneEnvelope(cur, actProviderState(getKv), {
        observer,
        actorId: targetActorId,
        sceneId: targetSceneId,
        purpose: 'discover',
      });
      return send(response, 200, {
        ...result,
        ...(backbone?.ok ? { backbone } : {}),
        studioRev: curRev,
        projectId: activeProject(),
        epoch: runEpoch(ctx),
        readOnly: true,
      });
    }
    if (opName === 'activity_plan') {
      const activityGate = evaluateModuleGate(getKv, 'activity', ['activity_plan']);
      if (!activityGate.ok) return send(response, activityGate.status, { ...activityGate, readOnly: true });
      if (typeof body.projectId !== 'string' || !body.projectId.trim()
        || typeof body.epoch !== 'string' || !body.epoch.trim()
        || !Number.isSafeInteger(body.expectedRev) || body.expectedRev < 0) {
        return send(response, 400, { ok: false, code: 'INVALID_COMMAND' });
      }
      if (body.projectId !== activeProject()) return send(response, 409, { ok: false, code: 'STALE_PROJECT' });
      if (body.epoch !== runEpoch(ctx)) return send(response, 409, { ok: false, code: 'STALE_RUN' });
      if (body.expectedRev !== curRev) return send(response, 409, { ok: false, code: 'STALE_STUDIO_REV', currentRev: curRev });
      const worldSim = getKv('world_sim_state', null);
      const slot = typeof body.slot === 'string' && body.slot.trim() ? body.slot.trim() : (rpSaved?.slot || cur.slot || 'default');
      const observer = body.observer === 'author' ? 'author' : 'player';
      const seed = String(body.seed || 'activity-plan-v1');
      const planArgs = {
        projectId: activeProject(),
        epoch: runEpoch(ctx),
        expectedRev: curRev,
        actorId: body.actorId || cur.activeActorId,
        sceneId: body.sceneId || cur.activeSceneId,
        activityId: body.activityId,
        actionId: body.actionId,
        instanceId: body.instanceId !== undefined ? body.instanceId : null,
        observer,
        slot,
        worldSim,
        partnerId: body.partnerId || null,
        useOptionalGamelet: Boolean(body.useOptionalGamelet),
      };
      const result = planActivityAction(cur, planArgs);
      if (!result.ok) {
        return send(response, 400, { ...result, studioRev: curRev, projectId: activeProject(), epoch: runEpoch(ctx) });
      }
      const bbPlan = buildActBackbonePlan(cur, actProviderState(getKv), planArgs, {
        currentRev: curRev,
        domainPlan: result.plan,
        observer,
        seed,
      });
      if (!bbPlan?.ok) {
        return send(response, 400, { ...bbPlan, studioRev: curRev, projectId: activeProject(), epoch: runEpoch(ctx) });
      }
      return send(response, 200, {
        ...result,
        backbonePlanId: bbPlan.planId,
        backbonePlan: bbPlan.plan,
        studioRev: curRev,
        projectId: activeProject(),
        epoch: runEpoch(ctx),
      });
    }
    const gameOp = ['launch_gamelet','step_gamelet','resume_gamelet'].includes(opName);
    const activityCommitOp = opName === 'activity_commit';
    const activityLifecycleOp = ['activity_start', 'activity_suspend', 'activity_resume', 'activity_decline'].includes(opName);
    const backboneApply = opName === 'backbone_apply_gamelet';
    const scoped = gameOp || backboneApply || activityCommitOp || activityLifecycleOp;
    if (gameOp || backboneApply) {
      const gameletGate = evaluateModuleGate(getKv, 'gamelet', [opName]);
      if (!gameletGate.ok) return send(response, gameletGate.status, { ...gameletGate, studioRev: curRev });
    }
    if (activityCommitOp || activityLifecycleOp) {
      const activityGate = evaluateModuleGate(getKv, 'activity', [opName]);
      if (!activityGate.ok) return send(response, activityGate.status, { ...activityGate, studioRev: curRev });
    }
    let command, receipt, preparedMove, actBackboneMeta = null;
    if (scoped) {
      const hasCommandId = Object.hasOwn(body || {}, 'commandId') && body.commandId !== undefined;
      const hasRequestId = Object.hasOwn(body || {}, 'requestId') && body.requestId !== undefined;
      if (hasCommandId && hasRequestId && body.commandId !== body.requestId) {
        return send(response,400,{ok:false,code:'INVALID_COMMAND_ID'});
      }
      if (!hasCommandId && !hasRequestId) {
        return send(response,400,{ok:false,code:'INVALID_COMMAND'});
      }
      if (typeof body.projectId !== 'string' || !body.projectId.trim() ||
          typeof body.epoch !== 'string' || !body.epoch.trim() ||
          !Number.isSafeInteger(body.expectedRev) || body.expectedRev < 0) {
        return send(response,400,{ok:false,code:'INVALID_COMMAND'});
      }
      if (body.projectId !== activeProject()) {
        return send(response,409,{ok:false,code:'STALE_PROJECT'});
      }
      if (body.epoch !== runEpoch(ctx)) {
        return send(response,409,{ok:false,code:'STALE_RUN'});
      }
      const isActBackbonePlan = activityCommitOp && body.plan?.schema === 'p1.backbone_plan.v1';
      if (isActBackbonePlan) {
        const cmdId = String(body.commandId ?? body.requestId ?? '').trim();
        const receipts = actReceipts(getKv);
        const priorReceipt = cmdId && Object.hasOwn(receipts, cmdId) ? receipts[cmdId] : null;
        const backboneRes = applyBackbone({
          plan: body.plan,
          commandId: cmdId,
          targetVersion: body.expectedRev ?? body.plan?.input?.expectedRev ?? curRev,
          authorization: body.authorization || { observer: 'player' },
          priorReceipt,
        });
        if (!backboneRes.ok) {
          const st = backboneRes.code === 'COMMAND_CONFLICT' ? 409
            : (backboneRes.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400);
          return send(response, st, { ...backboneRes, studioRev: curRev });
        }
        if (backboneRes.replayed) {
          const history = normalizeHistory(getKv('unified_studio_history', createHistory()));
          return send(response, 200, {
            ...buildStudioSnapshot(cur),
            studioRev: curRev,
            replayed: true,
            receipt: backboneRes.receipt,
            canonical: buildCanonicalActorProjection({ ocGraph: getOcGraph(), studioActors: cur.actors, storyProcess: spCur }),
            undoCount: history.undo.length,
            redoCount: history.redo.length,
            actionResult: { changedSlices: [] },
          });
        }
        if (body.expectedRev !== curRev) {
          return send(response, 409, { ok: false, code: 'STALE_STUDIO_REV', currentRev: curRev });
        }
        const verified = verifyActBackbonePlan(cur, actProviderState(getKv), body.plan, {
          projectId: activeProject(),
          epoch: runEpoch(ctx),
          currentRev: curRev,
          rpSaved,
          worldSim: getKv('world_sim_state', null),
        });
        if (!verified.ok) {
          return send(response, 409, { ...verified, studioRev: curRev });
        }
        actBackboneMeta = {
          commandId: cmdId,
          planId: verified.canonical.planId,
          domainPlanId: verified.domainPlan.planId,
          providerId: verified.canonical.plan.providerId,
          targetVersion: body.expectedRev,
          receipts,
        };
        preparedMove = {
          op: 'activity_commit',
          plan: verified.domainPlan.plan,
          projectId: activeProject(),
          epoch: runEpoch(ctx),
          expectedRev: curRev,
          worldSim: getKv('world_sim_state', null),
        };
      } else {
        const receiptScope = activityCommitOp
          ? 'activity-receipt-v1'
          : (backboneApply ? 'backbone-receipt-v1' : 'studio-receipt-v1');
        command=checkTurn(ctx,activeProject(),body,receiptScope);
        if (command.error) {
          return send(response,command.error==='INVALID_COMMAND_ID'?400:409,{ok:false,code:command.error});
        }
        if (command.prior) {
          const history=normalizeHistory(getKv('unified_studio_history',createHistory()));
          return send(response,200,{
            ...buildStudioSnapshot(cur),studioRev:curRev,replayed:true,receipt:command.prior,
            canonical:buildCanonicalActorProjection({ocGraph:getOcGraph(),studioActors:cur.actors,storyProcess:spCur}),
            undoCount:history.undo.length,redoCount:history.redo.length,actionResult:{changedSlices:[]},
          });
        }
        if (body.expectedRev !== curRev) {
          return send(response,409,{ok:false,code:'STALE_STUDIO_REV',currentRev:curRev});
        }
        if (opName==='step_gamelet' && body.instanceId!==(cur.activeGamelet?.instanceId??null)) {
          return send(response,409,{ok:false,code:'STALE_GAMELET'});
        }
        if (activityCommitOp) {
          if (!body.plan || !body.planId || body.planId !== body.plan.planId) {
            return send(response, 409, { ok: false, code: 'INVALID_ACTIVITY_PLAN' });
          }
          if (body.plan.projectId !== activeProject()) return send(response, 409, { ok: false, code: 'STALE_PROJECT' });
          if (body.plan.epoch !== runEpoch(ctx)) return send(response, 409, { ok: false, code: 'STALE_RUN' });
          if (body.plan.expectedRev !== curRev) return send(response, 409, { ok: false, code: 'STALE_STUDIO_REV', currentRev: curRev });
          const freshPlan = planActivityAction(cur, {
            projectId: activeProject(),
            epoch: runEpoch(ctx),
            expectedRev: curRev,
            actorId: body.plan.actorId,
            sceneId: body.plan.sceneId,
            activityId: body.plan.activityId,
            actionId: body.plan.actionId,
            instanceId: body.plan.instanceId !== undefined ? body.plan.instanceId : null,
            observer: 'player',
            slot: body.plan.slot || (rpSaved?.slot || cur.slot || 'default'),
            worldSim: getKv('world_sim_state', null),
            partnerId: body.plan.partnerId || null,
            useOptionalGamelet: Boolean(body.plan.gameletOffer),
          });
          if (!freshPlan.ok || !isDeepStrictEqual(freshPlan.plan, body.plan)) {
            return send(response, 409, {
              ok: false,
              code: freshPlan.ok ? 'INVALID_ACTIVITY_PLAN' : freshPlan.code,
              reason: freshPlan.reason,
            });
          }
          preparedMove = {
            op: 'activity_commit',
            plan: freshPlan.plan,
            projectId: activeProject(),
            epoch: runEpoch(ctx),
            expectedRev: curRev,
            worldSim: getKv('world_sim_state', null),
          };
        }
        if (backboneApply) {
          if (!body.plan || !body.planId || body.planId!==body.plan.planId) {
            return send(response,409,{ok:false,code:'INVALID_BACKBONE_PLAN'});
          }
          if (body.plan.scope!==activeProject() || body.plan.providerId!=='studio.gamelet') {
            return send(response,409,{ok:false,code:'STALE_BACKBONE_SCOPE'});
          }
          if (body.plan.providerVersion!=='1.0.0') return send(response,409,{ok:false,code:'STALE_BACKBONE_PROVIDER'});
          if (body.plan.ref?.id!==(cur.activeGamelet?.instanceId||'new')) return send(response,409,{ok:false,code:'STALE_GAMELET'});
          const fresh=prepare(body.plan.input?.input);
          if(!fresh.ok || !isDeepStrictEqual(fresh.plan,body.plan))return send(response,409,{ok:false,code:'INVALID_BACKBONE_PLAN'});
          const checked=applyStudioBackbone({state:{...cur,studioRev:curRev,projectId:activeProject()},plan:fresh.plan,
            commandId:command.commandId,authorization:{actorId:'player'}});
          if(!checked.ok)return send(response,409,checked);
          preparedMove={...fresh.plan.input.input,op:'step_gamelet',instanceId:fresh.plan.ref.id,worldSim:getKv('world_sim_state',null)};
        }
      }
    }
    if (body?.expectedRev !== undefined && Number(body.expectedRev) !== curRev) {
      return send(response, 409, { ok: false, code: 'STALE_STUDIO_REV', currentRev: curRev });
    }
    // Server-side sharded incremental Undo/Redo stack (stores only changed top-level slices).
    const HIST_SKIP = new Set([
      'select_focus', 'why', 'scrub', 'fork_compare', 'slot_refs',
      'cube_sample_tick', 'cube_resolve_cast', 'dispatch_preview', 'export_capsule',
      'export_project_bundle', 'studio_undo', 'studio_redo',
      'activity_discover', 'activity_plan',
    ]);
    const hist = normalizeHistory(getKv('unified_studio_history', createHistory()));
    const expected = opName === 'studio_undo' ? hist.undo.at(-1)?.after : opName === 'studio_redo' ? hist.redo.at(-1)?.before : null;
    if (expected?.rpBranch) {
      const saved = expected.rpBranch;
      const normalized = { ...saved, world: normalizeSavedWorld(ctx, saved.world) };
      if (!isDeepStrictEqual(normalized, captureBranch(ctx))) {
        return send(response, 409, { ok: false, code: 'STALE_BRANCH_HISTORY' });
      }
    }
    const branchOp = opName === 'load_au_branch' || opName === 'save_au_branch';
    if (branchOp) cur.rpBranch = captureBranch(ctx);
    const persist = (state, rev, history, restore, receiptExtra) => {
      const { rpBranch, ...studio } = state;
      if (restore && rpBranch) {
        const code = restoreBranch(ctx, rpBranch, studio, history);
        if (code) return code;
        state.storyProcess = rpBranch.world.story;
      } else {
        ctx.transaction(() => {
          setKv('unified_studio_state', withRev(studio, rev));
          if (history) setKv('unified_studio_history', history);
          if (command) receipt = persistReceipt(ctx, command, rev, receiptExtra);
          if (actBackboneMeta) {
            receipt = Object.freeze({
              schema: 'p1.backbone_receipt.v1',
              commandId: actBackboneMeta.commandId,
              planId: actBackboneMeta.planId,
              domainPlanId: actBackboneMeta.domainPlanId,
              targetVersion: actBackboneMeta.targetVersion,
              providerId: actBackboneMeta.providerId,
              epoch: runEpoch(ctx),
              projectId: activeProject(),
              turn: rev,
              committed: true,
            });
            setKv(ACT_RECEIPTS_KEY, { ...actBackboneMeta.receipts, [actBackboneMeta.commandId]: receipt });
          }
        });
      }
      return null;
    };
    if (opName === 'studio_undo') {
      const u = stepUndo(hist, cur);
      if (u.ok) {
        const code = persist(u.state, curRev + 1, u.history, true);
        if (code) return send(response, 409, { ok: false, code });
      }
      return send(response, 200, {
        ...buildStudioSnapshot(u.state), studioRev: curRev + Number(u.ok), rpRestored: Boolean(u.state.rpBranch),
        canonical: buildCanonicalActorProjection({
          ocGraph: getOcGraph(), studioActors: u.state.actors, storyProcess: u.state.storyProcess,
        }),
        undoCount: u.history.undo.length,
        redoCount: u.history.redo.length,
        actionResult: { undone: u.ok, restoredSlices: u.restoredSlices, label: u.label || '' },
      });
    }
    if (opName === 'studio_redo') {
      const rd = stepRedo(hist, cur);
      if (rd.ok) {
        const code = persist(rd.state, curRev + 1, rd.history, true);
        if (code) return send(response, 409, { ok: false, code });
      }
      return send(response, 200, {
        ...buildStudioSnapshot(rd.state), studioRev: curRev + Number(rd.ok), rpRestored: Boolean(rd.state.rpBranch),
        canonical: buildCanonicalActorProjection({
          ocGraph: getOcGraph(), studioActors: rd.state.actors, storyProcess: rd.state.storyProcess,
        }),
        undoCount: rd.history.undo.length,
        redoCount: rd.history.redo.length,
        actionResult: { redone: rd.ok, restoredSlices: rd.restoredSlices, label: rd.label || '' },
      });
    }
    const domainBody = (backboneApply || activityCommitOp)
      ? preparedMove
      : (opName === 'step_gamelet' ? { ...(body || {}), worldSim: getKv('world_sim_state', null) } : (body || {}));
    const res = applyStudioAction(cur, domainBody, ['link_actor_oc', 'step_gamelet'].includes(domainBody.op) ? getOcGraph() : null);
    if (!res.ok) return send(response, res.code === 'PERMISSION_OR_CONSENT_REFUSED' || res.code === 'CONDITION_CONFLICT' ? 409 : 400, res);
    // Read-only ops keep the revision; committed mutations bump it by one.
    const nextRev = HIST_SKIP.has(opName) ? curRev : curRev + 1;
    let nextHist = hist;
    let changedSlices = [];
    if (opName && !HIST_SKIP.has(opName)) {
      const rec = recordHistoryStep(hist, stripRev(cur), stripRev(res.state), { label: opName, maxSteps: 40 });
      nextHist = rec.history;
      if (opName === 'load_au_branch' && rec.recorded && res.state.rpBranch !== cur.rpBranch) {
        const entry = nextHist.undo.at(-1);
        if (!entry.slices.includes('rpBranch')) {
          entry.slices.push('rpBranch');
          entry.before.rpBranch = cur.rpBranch;
          entry.after.rpBranch = res.state.rpBranch;
        }
      }
      changedSlices = rec.changedSlices;
    }
    const restore = opName === 'load_au_branch' && res.state.rpBranch !== cur.rpBranch;
    const code = persist(res.state, nextRev, nextHist, restore);
    if (code) return send(response, 409, { ok: false, code });
    return send(response, 200, {
      ...buildStudioSnapshot(res.state), rpRestored: restore,
      studioRev: nextRev, ...(receipt && { receipt, replayed: false }),
      canonical: buildCanonicalActorProjection({ ocGraph: getOcGraph(), studioActors: res.state.actors,
        storyProcess: res.state.storyProcess || spCur }),
      undoCount: nextHist.undo.length,
      redoCount: nextHist.redo.length,
      actionResult: {
        changedSlices,
        patch: res.patch || null,
        step: res.step || null,
        vmTrace: res.vmTrace || null,
        compare: res.compare || null,
        why: res.why || null,
        scrub: res.scrub || null,
        capsule: res.capsule || null,
        refs: res.refs || null,
        dispatchDraft: res.dispatchDraft || null,
        cubeSample: res.cubeSample || null,
        cubeTransitions: res.cubeTransitions || null,
        passiveWarnings: res.passiveWarnings || null,
        emergedExecutions: res.emergedExecutions || null,
        castAssignments: res.castAssignments || null,
        addedCount: res.addedCount ?? null,
        diceResult: res.diceResult || null,
        projectBundle: res.projectBundle || null,
        icebergDiagnosis: res.icebergDiagnosis || null,
        icebergExplanation: res.icebergExplanation || null,
        icebergReplay: res.icebergReplay || null,
        nleOverlaps: res.nleOverlaps || null,
        shootingScript: res.shootingScript || null,
      },
    });
  }

  if (method === 'POST' && pathname === '/api/studio/dispatch-llm') {
    const body = await readBody(request);
    const text = String(body?.text || '').trim();
    const assets = body?.assets || '';
    const baseDraft = buildDispatchDraft({ text, assets });
    if (!baseDraft.ok) return send(response, 400, baseDraft);
    const llmBase = String(process.env.P1_LLM_BASE_URL || '').trim();
    const llmKey = String(process.env.P1_LLM_API_KEY || '').trim();
    const llmModel = String(process.env.P1_LLM_MODEL || '').trim();
    if (!llmBase || !llmKey || !llmModel) {
      return send(response, 200, { ...baseDraft, dispatchMode: 'offline_rule' });
    }
    try {
      const sys = '你是 OC 故事素材分拣助手。把输入的 TXT 与素材文件名拆成 JSON，只输出合法 JSON 对象。'
        + '格式：{"actors":[{"name":"","defense":""}],"scenes":[{"name":""}],'
        + '"icebergs":[{"label":"","domain":""}],"bundles":[{"label":"","form":"dialogue|cutscene|wits_duel|beat_tension"}]}';
      const resp = await callStructuredLlm({
        baseUrl: llmBase, apiKey: llmKey, model: llmModel,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: `TXT:\n${text}\n\n素材:\n${Array.isArray(assets) ? assets.join(', ') : assets}` },
        ],
        maxTokens: 900, temperature: 0.2, timeoutMs: 12000,
      });
      if (!resp.ok) throw new Error(`LLM_${resp.errorCode || 'FAILED'}`);
      const raw = String(resp.content || '');
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) throw new Error('LLM_NO_JSON');
      const parsed = JSON.parse(match[0]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('LLM_BAD_OBJECT');
      }
      const warnings = [];
      const validForms = new Set([
        'dialogue', 'cutscene', 'explore', 'progress_clocks', 'wits_duel',
        'beat_tension', 'tactical_duel', 'montage', 'summary',
      ]);
      if (Array.isArray(parsed.actors)) {
        const cleanActors = parsed.actors.filter((a) => a && String(a.name || '').trim()).slice(0, 6);
        if (cleanActors.length > 0) {
          baseDraft.columns.actors = cleanActors.map((a, i) => ({
            id: `oc_l_${i + 1}`,
            name: String(a.name).trim().slice(0, 24),
            defense: String(a.defense || '先观察再回应').trim().slice(0, 80),
            selected: true,
          }));
        }
      }
      if (Array.isArray(parsed.scenes)) {
        const cleanScenes = parsed.scenes.filter((s) => s && String(s.name || '').trim()).slice(0, 4);
        if (cleanScenes.length > 0) {
          baseDraft.columns.scenes = cleanScenes.map((s, i) => ({
            id: `sc_l_${i + 1}`,
            name: String(s.name).trim().slice(0, 24),
            selected: true,
          }));
        }
      }
      if (Array.isArray(parsed.icebergs)) {
        const cleanIce = parsed.icebergs.filter((ic) => ic && String(ic.label || '').trim()).slice(0, 4);
        if (cleanIce.length > 0) {
          baseDraft.columns.icebergs = cleanIce.map((ic, i) => ({
            id: `ice_l_${i + 1}`,
            label: String(ic.label).trim().slice(0, 32),
            domain: String(ic.domain || '暗线').trim().slice(0, 20),
            emergence: 20, ratePerTick: 8, surfaceAt: 40, emergeAt: 75,
            passiveFactors: [{ target: 'scene.rumor', delta: 2 }],
            selected: true,
          }));
        }
      }
      if (Array.isArray(parsed.bundles)) {
        const cleanBnd = parsed.bundles.filter((b) => b && String(b.label || '').trim()).slice(0, 6);
        if (cleanBnd.length > 0) {
          const oldFrames = baseDraft.columns.bundles.flatMap((x) => x.artFacet?.frames || []);
          baseDraft.columns.bundles = cleanBnd.map((b, i) => {
            const rawForm = String(b.form || '').trim();
            const form = validForms.has(rawForm) ? rawForm : 'dialogue';
            if (rawForm && !validForms.has(rawForm)) warnings.push(`bundle[${i}].form invalid: ${rawForm}`);
            const iceRef = baseDraft.columns.icebergs[Math.min(i, baseDraft.columns.icebergs.length - 1)]?.id || null;
            const frames = form === 'cutscene' ? oldFrames : (oldFrames[i] ? [oldFrames[i]] : []);
            return {
              id: `bnd_l_${i + 1}`,
              label: String(b.label).trim().slice(0, 32),
              category: form === 'cutscene' ? '过场' : (form === 'dialogue' ? '对话' : '冲突'),
              triggerFacet: { mode: form === 'cutscene' ? 'touch' : 'action', summary: '由 LLM 分拣建议' },
              artFacet: {
                label: frames[0]?.label ? `${frames[0].label}序列` : '待补画面',
                intro: '淡入', outro: '留痕定格', frames, maskFilter: '',
              },
              effectFacet: {
                summary: '按多维向量记录变化',
                commands: [{ op: 'add_trace', text: String(b.label).trim().slice(0, 14), kind: 'clue' }],
              },
              icebergRef: iceRef,
              form,
              selected: true,
            };
          });
          baseDraft.columns.timeline = baseDraft.columns.bundles.map((b, i) => ({
            id: `pl_l_${i + 1}`,
            refKind: 'bundle',
            refId: b.id,
            trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event',
            startTick: i * 2,
            duration: b.form === 'cutscene' ? 3 : 2,
            lane: 0,
            selected: true,
          }));
        }
      }
      // Keep icebergRef pointers coherent even if LLM replaced icebergs without replacing bundles.
      const iceIds = new Set(baseDraft.columns.icebergs.map((x) => x.id));
      baseDraft.columns.bundles = baseDraft.columns.bundles.map((b, i) => {
        if (b.icebergRef && !iceIds.has(b.icebergRef)) {
          const fallbackId = baseDraft.columns.icebergs[Math.min(i, baseDraft.columns.icebergs.length - 1)]?.id || null;
          return { ...b, icebergRef: fallbackId };
        }
        return b;
      });
      // Recompute summary accurately after LLM merge.
      baseDraft.summary = `识别 ${baseDraft.columns.actors.length} 个角色、`
        + `${baseDraft.columns.scenes.length} 个地方、`
        + `${baseDraft.columns.icebergs.length} 条冰山暗线、`
        + `${baseDraft.columns.bundles.length} 个多侧面结合体、`
        + `${baseDraft.assetCount} 张素材图`;
      return send(response, 200, { ...baseDraft, dispatchMode: 'llm_enhanced', validationWarnings: warnings });
    } catch (err) {
      return send(response, 200, {
        ...baseDraft,
        dispatchMode: 'offline_rule_fallback',
        fallbackReason: redactSecrets(String(err?.message || 'LLM_FAILED')).slice(0, 64),
      });
    }
  }

  if (method === 'GET' && pathname === '/api/studio/sync/doc') {
    const saved = getKv('unified_studio_state', null) || createEmptyStudioState();
    const curRev = Number(saved.studioRev || 0);
    const seedId = `server-${activeProject()}`;
    const session = createSyncSession(saved, { clientId: seedId });
    const stateVectorBase64 = Buffer.from(session.encodeStateVector()).toString('base64');
    const updateBase64 = Buffer.from(session.encodeUpdate()).toString('base64');
    const suggestedClientId = `win-${runEpoch(ctx).slice(0, 8)}-${curRev + 1}`;
    return send(response, 200, {
      ok: true,
      schema: SYNC_SCHEMA,
      projectId: activeProject(),
      epoch: runEpoch(ctx),
      studioRev: curRev,
      clientId: suggestedClientId,
      stateVectorBase64,
      updateBase64,
      readOnly: true,
    });
  }

  if (method === 'POST' && pathname === '/api/studio/sync/update') {
    const body = await readBody(request);
    const rawCur = getKv('unified_studio_state', null) || createEmptyStudioState();
    const curRev = Number(rawCur.studioRev || 0);
    const rawCommandId = typeof body?.commandId === 'string' && body.commandId.trim() ? body.commandId.trim() : '';
    const commandId = rawCommandId || `sync-${curRev + 1}`;
    const rawB64 = body?.updateBase64;
    let decodedUpdate = null;
    if (typeof rawB64 === 'string' && rawB64.length > 0 && /^[A-Za-z0-9+/=]+$/.test(rawB64)) {
      decodedUpdate = new Uint8Array(Buffer.from(rawB64, 'base64'));
    }
    const localApplied = body?.localApplied && typeof body.localApplied === 'object' && !Array.isArray(body.localApplied)
      ? body.localApplied
      : null;

    // Reuse existing turn_receipts storage (no new KV key for studio state).
    const syncReceiptCheck = rawCommandId
      ? checkTurn(
        ctx,
        activeProject(),
        { commandId: rawCommandId, op: 'studio_sync', updateBase64: rawB64 || '' },
        'studio-sync-receipt-v1',
      )
      : {};
    if (syncReceiptCheck.error) {
      return send(response, syncReceiptCheck.error === 'STALE_RUN' || syncReceiptCheck.error === 'COMMAND_CONFLICT' ? 409 : 400, {
        ok: false,
        code: syncReceiptCheck.error,
        studioRev: curRev,
      });
    }
    if (syncReceiptCheck.prior) {
      const priorKey = JSON.stringify(['studio-sync-receipt-v1', activeProject(), rawCommandId]);
      const priorStored = getKv(priorKey, null);
      return send(response, 200, {
        ok: true,
        replayed: true,
        schema: SYNC_SCHEMA,
        studioRev: Number(syncReceiptCheck.prior.turn ?? curRev),
        receipt: priorStored?.syncReceipt || syncReceiptCheck.prior,
        mergedKeys: priorStored?.syncReceipt?.mergedKeys || [],
        conflicts: priorStored?.syncReceipt?.conflicts || [],
        degraded: Boolean(priorStored?.syncReceipt?.degraded),
      });
    }

    const plan = planSyncApply(rawCur, { update: decodedUpdate, commandId, clientId: 'server-sync' });
    const applied = applySyncApply(rawCur, plan, { commandId, localApplied });
    if (!applied.ok) {
      // Fallback preserves local state (plus any localApplied field) without losing data.
      // Rev is NOT bumped because no remote CRDT merge succeeded (localApplied persists if provided).
      let fallbackRev = curRev;
      if (localApplied && typeof localApplied.key === 'string' && localApplied.key) {
        fallbackRev = curRev + 1;
        ctx.transaction(() => {
          setKv('unified_studio_state', withRev(applied.state, fallbackRev));
          if (syncReceiptCheck.key) {
            persistReceipt(ctx, syncReceiptCheck, fallbackRev, { syncReceipt: applied.receipt });
          }
        });
      }
      return send(response, 200, {
        ok: false,
        code: applied.code,
        reason: applied.reason,
        fallbackLocal: true,
        degraded: true,
        localApplied: applied.localApplied,
        state: applied.state,
        studioRev: fallbackRev,
        mergedKeys: [],
        conflicts: [],
        receipt: applied.receipt,
        replayed: false,
      });
    }

    // Rev strategy: bump studioRev by 1 whenever the merged state actually changed (mergedKeys.length > 0),
    // keeping curRev unchanged for no-op sync updates so optimistic locks and history stay aligned.
    const nextRev = applied.mergedKeys.length > 0 ? curRev + 1 : curRev;
    const hist = normalizeHistory(getKv('unified_studio_history', createHistory()));
    let nextHist = hist;
    if (applied.mergedKeys.length > 0) {
      const rec = recordHistoryStep(hist, stripRev(rawCur), stripRev(applied.state), {
        label: 'studio_sync',
        maxSteps: 40,
      });
      nextHist = rec.history;
    }
    const mergedReceipt = Object.freeze({
      ...applied.receipt,
      projectId: activeProject(),
      epoch: runEpoch(ctx),
      turn: nextRev,
    });
    ctx.transaction(() => {
      if (applied.mergedKeys.length > 0) {
        setKv('unified_studio_state', withRev(applied.state, nextRev));
        setKv('unified_studio_history', nextHist);
      }
      if (syncReceiptCheck.key) {
        persistReceipt(ctx, syncReceiptCheck, nextRev, { syncReceipt: mergedReceipt });
      }
    });
    return send(response, 200, {
      ok: true,
      replayed: false,
      schema: SYNC_SCHEMA,
      projectId: activeProject(),
      epoch: runEpoch(ctx),
      studioRev: nextRev,
      mergedKeys: applied.mergedKeys,
      conflicts: applied.conflicts,
      degraded: false,
      state: withRev(applied.state, nextRev),
      receipt: mergedReceipt,
      undoCount: nextHist.undo.length,
      redoCount: nextHist.redo.length,
    });
  }

  return false;
}
