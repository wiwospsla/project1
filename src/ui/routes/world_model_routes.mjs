import {
  createDefaultWorldSim,
  injectTextIntoSim,
  projectNodeFocus,
  parseTextToCausalPatch,
  encodeHierarchy,
  projectFunctionalProxy,
  WORLD_MODULE_VERSION,
  worldSimRevision,
  resolveWorldSubject,
  planWorldEdit,
  applyWorldPlan,
} from '../../core/world_sim_plus.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { predictHierarchy } from '../../core/timescale_engine.mjs';
import {createHash} from 'node:crypto';
import {forecastWorld} from '../../core/world_forecast.mjs';
import { previewMandate } from '../../core/world_retention.mjs';
import {institutionContinuity} from '../../core/institution_continuity.mjs';
import { resolveNorm } from '../../core/world_norms.mjs';
import {distributionFidelity,normFidelity} from '../../core/world_fidelity.mjs';
import { applyMacroConstraints } from '../../core/oc_mind_engine.mjs';
import { routeResidualToWake } from '../../core/emergence_engine.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';
import {
  PROVIDER_KEYS,
  LEGACY_DISABLED_KEYS,
  resolveCanonicalProviderState,
  evaluateProviderGate,
  buildNextProviderState,
  hasAuthorAuthorization,
} from '../../core/module_runtime.mjs';
import {
  createBackboneRegistry,
  resolveBackbone,
  planBackbone,
  applyBackbone,
} from '../../core/backbone_contract.mjs';

// ---- Phase C world-model helpers (pure; they read existing KV state only and never allocate a new ledger). ----
const WM_POV_KINDS = new Set(['macro', 'ally', 'rival']);

function wmPov(body) {
  const raw = body?.knowledgeCutoff;
  const cutoff = Number(raw);
  // Fail closed: a supplied but invalid cutoff blocks every fact (first tick is >= 0).
  const knowledgeCutoff = raw === undefined || raw === null ? Infinity : (Number.isFinite(cutoff) ? cutoff : -1);
  const ids = Array.isArray(body?.perceivedIds) ? body.perceivedIds.filter((s) => typeof s === 'string') : [];
  return {
    kind: WM_POV_KINDS.has(body?.povKind) ? body.povKind : 'macro',
    perceivedIds: ids.slice(0, 64),
    knowledgeCutoff,
  };
}

function wmAction(patch, body) {
  const edge = patch?.edges?.[0];
  const ek = edge?.kind || patch?.node?.tags?.[0] || 'tensions';
  const w = Number(edge?.weight) || 12;
  const derivedT = (ek === 'terminates' || ek === 'supports') ? -w : w;
  const num = (v, d) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? d : Number(v));
  const kind = typeof body?.kind === 'string' && body.kind ? body.kind : (patch?.node?.kind === 'institution' ? 'policy' : 'event');
  return {
    kind,
    deltaTension: num(body?.deltaTension, patch ? derivedT : 0),
    deltaOrder: num(body?.deltaOrder, 0),
    delayTicks: num(body?.delayTicks, 10),
  };
}

// Tick alone does not identify a snapshot: edits and project switches can preserve the tick.
function previewBasis(ctx,sim,body) {
  const {text,kind,ticks,deltaTension,deltaOrder,delayTicks,residualThreshold,applyWake,applyOc}=body;
  const input={text,kind,ticks,deltaTension,deltaOrder,delayTicks,residualThreshold,applyWake,applyOc};
  const project=ctx.getKv('rp_projects_index')?.activeId || 'default';
  const epoch=ctx.getKv('rp_run_epoch') || 'initial';
  const dependencies=[project,epoch,sim,ctx.getOcGraph(),ctx.getEmergence(),input];
  return createHash('sha256').update(JSON.stringify(dependencies)).digest('hex');
}

const WM_BRANCH_CAP = 16;
const wmIsBranch = (br) => br?.kind === 'world_model';
const wmBranches = (st) => (Array.isArray(st?.auBranches) ? st.auBranches : []).filter(wmIsBranch);

// Replace only world_model entries in auBranches; other AU branches stay untouched. Bumps studioRev like studio_routes.
function wmSaveBranches(ctx, st, wm) {
  const others = (Array.isArray(st.auBranches) ? st.auBranches : []).filter((br) => !wmIsBranch(br));
  const studioRev = Number(st.studioRev || 0) + 1;
  ctx.setKv('unified_studio_state', { ...st, auBranches: [...others, ...wm], studioRev });
}

const r2 = (v) => Math.round(v * 100) / 100;
const wmDiff = (c, b) => ({
  tension: r2(c.finalMacro.tension - b.finalMacro.tension),
  order: r2(c.finalMacro.order - b.finalMacro.order),
  stress: r2(c.finalMacro.stress - b.finalMacro.stress),
});

// Shared predict pipeline: baseline vs cumulative interventions, plus per-step stackedSteps.
function wmRun(body, simCur, ocGraph) {
  const raw = Array.isArray(body?.interventions) && body.interventions.length
    ? body.interventions.slice(0, 8).filter((it) => it && typeof it === 'object')
    : [body || {}];
  const items = [];
  for (const it of raw) {
    const text = typeof it.text === 'string' ? it.text.trim() : '';
    const patch = text ? parseTextToCausalPatch(text, simCur) : null;
    if (patch && !patch.ok) return { ok: false, status: 400, error: patch };
    items.push({ text, patch, action: wmAction(patch, it) });
  }
  const ticks = Number(body?.ticks) || 30;
  const residualThreshold = Number(body?.residualThreshold) || 14;
  const hier = encodeHierarchy(simCur, ocGraph);
  const baseline = predictHierarchy(hier, { ticks, action: null, residualThreshold });
  if (!baseline.ok) return { ok: false, status: 400, error: baseline };
  const actions = items.map((it) => it.action);
  const candidate = predictHierarchy(hier, { ticks, action: actions.length === 1 ? actions[0] : actions, residualThreshold });
  const horizon = wmHorizon(body?.ticks, 30, actions[actions.length - 1], candidate);
  const diff = {
    ...wmDiff(candidate, baseline),
    flashpoints: candidate.flashpoints,
    baselineFlashpointCount: baseline.flashpoints.length,
    unfoldRequests: candidate.unfoldRequests,
    skippedColdRatio: candidate.skippedColdRatio,
    skippedColdRatioDelta: r2(candidate.skippedColdRatio - baseline.skippedColdRatio),
  };
  let prev = { tension: 0, order: 0, stress: 0, flashpointCount: baseline.flashpoints.length };
  const stackedSteps = [];
  for (let i = 0; i < items.length; i++) {
    const pred = i === items.length - 1 ? candidate : predictHierarchy(hier, { ticks, action: actions.slice(0, i + 1), residualThreshold });
    const cum = { ...wmDiff(pred, baseline), flashpointCount: pred.flashpoints.length };
    stackedSteps.push({
      step: i + 1, text: items[i].text, kind: items[i].action.kind,
      cumulative: cum,
      incremental: {
        tension: r2(cum.tension - prev.tension), order: r2(cum.order - prev.order),
        stress: r2(cum.stress - prev.stress), flashpointCount: cum.flashpointCount - prev.flashpointCount,
      },
    });
    prev = cum;
  }
  const interventions = items.map((it) => ({ text: it.text, ...it.action }));
  return { ok: true, patch: items[0].patch, baseline, candidate, diff, stackedSteps, horizon, interventions };
}

// Honest horizon report: the engine clamps ticks to 1..100 and silently ignores impulses that land past the horizon.
function wmHorizon(rawTicks, defaultTicks, action, pred) {
  const requested = Number(rawTicks) || defaultTicks;
  const ticks = Number.isFinite(Number(pred?.ticks)) ? pred.ticks : Math.max(1, Math.min(100, Math.trunc(requested)));
  const delayTicks = Math.max(0, Math.trunc(Number(action?.delayTicks) || 0));
  const isPolicy = action?.kind === 'policy';
  const firstImpulseTick = delayTicks + 1;
  const reboundTick = isPolicy ? firstImpulseTick + 10 : null;
  const delayExceedsHorizon = delayTicks >= ticks;
  const reboundBeyondHorizon = isPolicy && !delayExceedsHorizon && reboundTick > ticks;
  const notes = [];
  if (Math.trunc(requested) !== ticks) notes.push(`requested ticks ${Math.trunc(requested)} clamped to horizon ${ticks}`);
  if (delayExceedsHorizon) {
    notes.push(`delayTicks ${delayTicks} >= horizon ${ticks}: the action never fires inside this preview; no effect is shown`);
  } else if (reboundBeyondHorizon) {
    notes.push(`policy backlash is scheduled at tick ${reboundTick} > horizon ${ticks}: the rebound is not visible in this preview`);
  }
  return {
    requestedTicks: Math.trunc(requested), ticks, delayTicks, firstImpulseTick, reboundTick,
    delayExceedsHorizon, reboundBeyondHorizon, note: notes.join('; '),
  };
}

// Honest wake mapping: separates residual hot ids that matched emergence hotNodes from ids woken through fallback.
function wmWakeMapping(state, residuals, wake, threshold, fallbackNodeIds) {
  const hotNodes = state?.hotNodes;
  if (!hotNodes) return { matchedIds: [], fallbackIds: [], note: '当前没有唤醒热点节点状态，所以没有唤醒任何节点。' };
  const peak = new Map();
  for (const r of Array.isArray(residuals) ? residuals : []) {
    const id = typeof r?.nodeId === 'string' && r.nodeId.length ? r.nodeId : '*';
    const v = Number(r?.residual);
    if (Number.isFinite(v)) peak.set(id, Math.max(peak.get(id) ?? 0, v));
  }
  const hot = [...peak.keys()].filter((id) => peak.get(id) >= threshold);
  const matched = hot.filter((id) => id !== '*' && Object.hasOwn(hotNodes, id));
  const unmatched = hot.filter((id) => !matched.includes(id));
  const woken = Array.isArray(wake?.wokenNodeIds) ? wake.wokenNodeIds : [];
  const fallbackIds = unmatched.length ? woken.filter((id) => !matched.includes(id)) : [];
  const matchedText = matched.length ? matched.slice().sort().join('、') : '无';
  const note = !unmatched.length
    ? `预测偏差较大的节点已全部直接对应到唤醒热点节点：${matchedText}。`
    : `预测偏差较大的节点中，直接对应到唤醒热点节点的有：${matchedText}；`
      + `没有对应上的有 ${unmatched.length} 个：${unmatched.join('、')}。`
      + `这些没对应上的节点没有被唤醒，系统改为按备用热点节点（${fallbackNodeIds.join('、') || '无'}）`
      + `唤醒了：${fallbackIds.join('、') || '无'}。`;
  return { matchedIds: matched.sort(), fallbackIds, note };
}

function wmMacroState(pred) {
  const f = pred?.finalMacro || {};
  return { macroTension: f.tension, macroOrder: f.order, macroStress: f.stress };
}

function wmDecodePrompt(sim, proxy, pov) {
  const seen = new Set(pov.perceivedIds);
  const hidden = proxy.cutoffBlocked || proxy.mode === 'summary';
  const focus = hidden ? null : projectNodeFocus(sim, proxy.nodeId);
  if (focus?.ok) {
    const nbrs = [...focus.incoming.map((e) => e.from), ...focus.outgoing.map((e) => e.to)];
    const open = nbrs.every((id) => {
      if (projectFunctionalProxy(sim, id, pov).cutoffBlocked) return false;
      return seen.size === 0 || seen.has(id);
    });
    if (open) return focus.compactPrompt;
  }
  const head = `【POV(${pov.kind}) 局部叙述 · 第 ${sim.tick} 拍】`;
  const body = hidden ? '一个观察者无从详知的节点。' : `角色=${proxy.qualitativeRole} | 阻力/影响=${proxy.resistanceOrImpact}`;
  return `${head}\n${body}\n${proxy.summary}\n请以克制的上帝视角写 120 字左右的局势描述，不得补写未提供的事实。`;
}

// World-model routes. ctx: { getKv, setKv, transaction, getOcGraph, getEmergence, setEmergence, nextTraceId,
// diag, sendJson, readBody }. Returns true when handled, false so the caller can continue routing.
const WM_PROVIDER_KEY = PROVIDER_KEYS.world;
const WM_RECEIPTS_KEY = 'world_module_receipts';
const WM_BACKBONE_SCOPE = 'world_sim';
const WM_DEFAULT_PROVIDER = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world', label: '内置世界沙盘引擎' };
const wmProviderState = (getKv) => resolveCanonicalProviderState({
  canonical: getKv(WM_PROVIDER_KEY),
  legacyDisabled: getKv(LEGACY_DISABLED_KEYS.world),
  defaults: WM_DEFAULT_PROVIDER,
});
const wmReceipts = (getKv) => ({ ...(getKv(WM_RECEIPTS_KEY) || {}) });
const wmStableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const wmBackboneRegistry = (providerState = {}) => {
  const ver = typeof providerState.version === 'string' && /^\d+\.\d+\.\d+$/.test(providerState.version)
    ? providerState.version
    : WORLD_MODULE_VERSION;
  return createBackboneRegistry([{
    id: providerState.providerId || WM_DEFAULT_PROVIDER.providerId,
    version: ver,
    enabled: providerState.enabled !== false,
    readOnly: false,
    observers: ['author', 'player', 'public', 'macro', 'ally', 'rival'],
    reads: ['world.nodes', 'world.edges', 'world.tick', 'world.rules'],
    writes: ['world.nodes', 'world.edges', 'world.rules', 'world.log'],
    operations: ['upsert_edge', 'delete_edge', 'update_node_rule', 'add_node', 'inject_text'],
  }]);
};
const resolveWmBackboneEnvelope = (sim, provider, { observer = 'author', nodeId = '', purpose = 'inspect' } = {}) => {
  const safeObs = ['author', 'player', 'public', 'macro', 'ally', 'rival'].includes(observer) ? observer : 'player';
  const target = (Array.isArray(sim?.nodes) ? sim.nodes : []).find((n) => n.id === nodeId) || sim?.nodes?.[0] || null;
  const ref = { id: target?.id || nodeId || 'world', kind: target?.kind || 'world_graph' };
  return resolveBackbone(wmBackboneRegistry(provider), {
    providerId: provider.providerId || WM_DEFAULT_PROVIDER.providerId,
    observer: safeObs,
    scope: WM_BACKBONE_SCOPE,
    ref,
    purpose,
  });
};
const buildWmBackbonePlan = (sim, provider, edit, { currentRev, previewTicks = 2, observer = 'author', seed = 'world-plan-v1' } = {}) => {
  const resolved = resolveWmBackboneEnvelope(sim, provider, { observer, purpose: 'plan' });
  if (!resolved.ok) return resolved;
  const steps = Math.max(0, Math.min(8, Math.trunc(Number(previewTicks) || 0)));
  return planBackbone(resolved, { edit, currentRev, previewTicks: steps }, {
    ruleVersion: WORLD_MODULE_VERSION,
    at: Number(sim?.tick) || 0,
    seed: String(seed || 'world-plan-v1'),
  });
};
const verifyWmBackbonePlan = (sim, provider, plan, { expectedSimRev = null, currentRev }) => {
  const provId = provider.providerId || WM_DEFAULT_PROVIDER.providerId;
  const provVer = provider.version || WORLD_MODULE_VERSION;
  const curTick = Number(sim?.tick) || 0;
  if (plan?.schema !== 'p1.backbone_plan.v1' || typeof plan?.planId !== 'string' || !plan.planId.trim()) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_envelope' };
  }
  if (plan.providerId !== provId) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'provider_mismatch' };
  }
  if (plan.providerVersion !== provVer || plan.ruleVersion !== WORLD_MODULE_VERSION) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'version_mismatch' };
  }
  if (plan.scope !== WM_BACKBONE_SCOPE) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'scope_mismatch' };
  }
  if (plan.at !== curTick) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'base_rev_mismatch' };
  }
  if (typeof plan.seed !== 'string') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'seed_invalid' };
  }
  const edit = plan?.input?.edit;
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_edit' };
  }
  const expected = expectedSimRev || plan?.input?.currentRev;
  if (!expected || expected !== currentRev) {
    return { ok: false, code: 'STALE_WORLD_REV', currentRev, expectedSimRev: expected };
  }
  const previewTicks = plan?.input?.previewTicks ?? 2;
  const domainPlan = planWorldEdit(sim, edit, {
    expectedSimRev: expected,
    previewTicks,
    observer: 'author',
    providerState: provider,
    seed: plan.seed,
  });
  if (!domainPlan.ok) return domainPlan;
  const canonical = buildWmBackbonePlan(sim, provider, edit, {
    currentRev,
    previewTicks,
    observer: 'author',
    seed: plan.seed,
  });
  if (!canonical.ok) return canonical;
  if (canonical.planId !== plan.planId || wmStableJson(canonical.plan) !== wmStableJson(plan)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'canonical_plan_mismatch' };
  }
  return { ok: true, canonical, domainPlan, edit: canonical.plan.input.edit };
};

export async function handleWorldModelRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/world-model/')) return false;
  const {
    getKv, setKv, transaction, getOcGraph, getEmergence, setEmergence, nextTraceId, diag, sendJson, readBody,
  } = ctx;

  if (method === 'GET' && pathname === '/api/world-model/provider') {
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const provider = wmProviderState(getKv);
    const gate = evaluateProviderGate(
      provider, WORLD_MODULE_VERSION, ['resolve', 'plan', 'apply', 'predict', 'commit', 'step', 'inject', 'reset'],
    );
    const receipts = wmReceipts(getKv);
    sendJson(response, 200, {
      ok: true,
      provider,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: WORLD_MODULE_VERSION,
      simRev: worldSimRevision(simCur),
      tick: simCur.tick || 0,
      receiptCount: Object.keys(receipts).length,
      recentReceipts: Object.values(receipts).slice(-5).reverse(),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/provider') {
    const body = await readBody(request);
    const cur = wmProviderState(getKv);
    const next = buildNextProviderState(cur, body, WM_DEFAULT_PROVIDER, 'studio.world.alt');
    const persist = () => {
      setKv(WM_PROVIDER_KEY, next);
      setKv(LEGACY_DISABLED_KEYS.world, !next.enabled);
    };
    if (typeof transaction === 'function') transaction(persist);
    else persist();
    const gate = evaluateProviderGate(
      next, WORLD_MODULE_VERSION, ['resolve', 'plan', 'apply', 'predict', 'commit', 'step', 'inject', 'reset'],
    );
    sendJson(response, 200, {
      ok: true,
      provider: next,
      status: gate.ok ? 'active' : (gate.code === 'PROVIDER_VERSION_MISMATCH' ? 'version_mismatch' : 'disabled'),
      compatible: gate.code !== 'PROVIDER_VERSION_MISMATCH',
      reason: gate.reason,
      expectedVersion: WORLD_MODULE_VERSION,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/resolve') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const provider = wmProviderState(getKv);
    const rawCutoff = body?.knowledgeCutoff;
    const knowledgeCutoff = rawCutoff === undefined || rawCutoff === null ? Infinity : Number(rawCutoff);
    const nodeId = String(body?.nodeId || '');
    const observer = String(body?.observer || 'author');
    const purpose = String(body?.purpose || 'inspect');
    const res = resolveWorldSubject(simCur, {
      nodeId,
      observer,
      purpose,
      providerState: provider,
      knowledgeCutoff,
      perceivedIds: Array.isArray(body?.perceivedIds) ? body.perceivedIds : [],
    });
    const backbone = res.ok
      ? resolveWmBackboneEnvelope(simCur, provider, { observer, nodeId: res.ref?.id || nodeId, purpose })
      : undefined;
    const status = res.ok ? 200
      : (res.code === 'UNKNOWN_NODE' ? 404
        : (res.code === 'PROVIDER_DISABLED' ? 503
          : (res.code === 'PROVIDER_VERSION_MISMATCH' ? 409 : 400)));
    sendJson(response, status, {
      ...res,
      ...(backbone?.ok ? { backbone } : {}),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/plan') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const provider = wmProviderState(getKv);
    const observer = String(body?.observer || 'author');
    const edit = body?.edit || {};
    const previewTicks = body?.previewTicks ?? 2;
    const seed = String(body?.seed || 'world-plan-v1');
    const res = planWorldEdit(simCur, edit, {
      expectedSimRev: body?.expectedSimRev || null,
      previewTicks,
      observer,
      providerState: provider,
      seed,
    });
    const bbPlan = res.ok
      ? buildWmBackbonePlan(simCur, provider, edit, { currentRev: res.currentRev, previewTicks, observer, seed })
      : null;
    if (res.ok && !bbPlan?.ok) {
      sendJson(response, 400, bbPlan);
      return true;
    }
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (res.code === 'STALE_WORLD_REV' || res.code === 'PROVIDER_VERSION_MISMATCH' ? 409
          : (res.code === 'FORBIDDEN_OBSERVER' ? 403 : 400)));
    sendJson(response, status, res.ok ? {
      ...res,
      planId: bbPlan.planId,
      plan: bbPlan.plan,
      backbonePlan: bbPlan.plan,
      domainPlan: res.plan,
      domainPlanId: res.planId,
    } : res);
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/apply') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const provider = wmProviderState(getKv);
    const receipts = wmReceipts(getKv);
    // Fail closed: require explicit author authorization consistently with /api/story-process/apply.
    if (!hasAuthorAuthorization(body)) {
      sendJson(response, 403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
        simRev: worldSimRevision(simCur),
      });
      return true;
    }
    const incomingPlan = body?.plan || null;
    const isBackbonePlan = incomingPlan?.schema === 'p1.backbone_plan.v1';
    const commandId = String(body?.commandId || '').trim();
    const priorReceipt = commandId && Object.hasOwn(receipts, commandId) ? receipts[commandId] : null;
    const currentRev = worldSimRevision(simCur);
    const expectedSimRev = body?.expectedSimRev || null;
    let res;
    if (isBackbonePlan) {
      const gate = evaluateProviderGate(provider, WORLD_MODULE_VERSION, ['apply']);
      if (!gate.ok) {
        sendJson(response, gate.status, {
          ok: false,
          code: gate.code,
          reason: gate.reason,
          providerId: provider.providerId,
          version: provider.version,
          simRev: currentRev,
        });
        return true;
      }
      const backboneRes = applyBackbone({
        plan: incomingPlan,
        commandId,
        targetVersion: expectedSimRev || incomingPlan?.input?.currentRev || currentRev,
        authorization: body.authorization,
        priorReceipt,
      });
      if (!backboneRes.ok) {
        const st = backboneRes.code === 'COMMAND_CONFLICT' ? 409
          : (backboneRes.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400);
        sendJson(response, st, { ...backboneRes, simRev: currentRev });
        return true;
      }
      if (backboneRes.replayed) {
        sendJson(response, 200, {
          ok: true,
          replayed: true,
          receipt: backboneRes.receipt,
          simRev: currentRev,
        });
        return true;
      }
      const verified = verifyWmBackbonePlan(simCur, provider, incomingPlan, {
        expectedSimRev,
        currentRev,
      });
      if (!verified.ok) {
        const st = verified.code === 'PROVIDER_DISABLED' ? 503
          : (['STALE_WORLD_REV', 'PLAN_TAMPERED', 'PROVIDER_VERSION_MISMATCH'].includes(verified.code) ? 409 : 400);
        sendJson(response, st, { ...verified, simRev: currentRev });
        return true;
      }
      res = applyWorldPlan(simCur, {
        plan: verified.domainPlan.plan,
        commandId,
        expectedSimRev,
        authorization: body.authorization,
        receipts: {},
        providerState: provider,
      });
      if (res.ok && !res.replayed) {
        const receipt = Object.freeze({
          ...res.receipt,
          schema: 'p1.backbone_receipt.v1',
          planId: verified.canonical.planId,
          domainPlanId: verified.domainPlan.planId,
          targetVersion: expectedSimRev || incomingPlan?.input?.currentRev || currentRev,
        });
        res = { ...res, receipt, receipts: { ...receipts, [commandId]: receipt } };
      }
    } else {
      res = applyWorldPlan(simCur, {
        plan: incomingPlan,
        commandId,
        expectedSimRev,
        authorization: body.authorization,
        receipts,
        providerState: provider,
      });
    }
    if (res.ok && !res.replayed) {
      transaction(() => {
        setKv('world_sim_plus_state', res.sim);
        setKv(WM_RECEIPTS_KEY, res.receipts);
      });
      diag.record({
        level: 'info', scope: 'world-model', traceId: nextTraceId(), code: 'APPLY_OK',
        message: `apply cmd=${res.receipt.commandId} op=${res.receipt.op}`,
      });
    }
    const status = res.ok ? 200
      : (res.code === 'PROVIDER_DISABLED' ? 503
        : (['STALE_WORLD_REV', 'COMMAND_CONFLICT', 'PROVIDER_VERSION_MISMATCH', 'PLAN_TAMPERED'].includes(res.code) ? 409
          : (res.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400)));
    const reason = !res.ok && (res.code === 'PROVIDER_DISABLED' || res.code === 'PROVIDER_VERSION_MISMATCH')
      ? evaluateProviderGate(provider, WORLD_MODULE_VERSION, ['apply']).reason
      : res.reason;
    sendJson(response, status, {
      ...res,
      ...(reason ? { reason } : {}),
      simRev: worldSimRevision(res.sim || simCur),
      receipts: undefined,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/world-model/hierarchy') {
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    sendJson(response, 200, { ok: true, hierarchy: encodeHierarchy(simCur, getOcGraph()) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/continuity') {
    const input=await readBody(request);
    const result=institutionContinuity(getKv('world_sim_plus_state') || createDefaultWorldSim(),input || {});
    sendJson(response,result.ok?200:400,result);
    return true;
  }
  if (method === 'POST' && pathname === '/api/world-model/norm') {
    const {subjectId,action}=await readBody(request);
    const sim=getKv('world_sim_plus_state') || createDefaultWorldSim();
    const result=resolveNorm(sim,subjectId,action);
    if(result.ok){
      const {macro,micro}=encodeHierarchy(sim);
      result.fidelity={macro:normFidelity(result,macro,resolveNorm),micro:normFidelity(result,micro,resolveNorm)};
    }
    sendJson(response,result.ok?200:400,result);
    return true;
  }
  if (method === 'POST' && pathname === '/api/world-model/mandate') {
    const input=await readBody(request);
    const result=previewMandate(getKv('world_sim_plus_state') || createDefaultWorldSim(),input);
    if(result.ok)result.fidelity=distributionFidelity(result.access);
    sendJson(response,result.ok?200:400,result);
    return true;
  }
  if (method === 'POST' && pathname === '/api/world-model/predict') {
    const body = await readBody(request, true);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const run = wmRun(body, simCur, getOcGraph());
    if (!run.ok) { sendJson(response, run.status, run.error); return true; }
    const { patch, baseline, candidate, diff, stackedSteps, horizon } = run;
    const mc = applyMacroConstraints(getOcGraph(), wmMacroState(candidate), { dryRun: true });
    const { graph: dryGraph, ...macroConstraintPreview } = mc;
    void dryGraph;
    const texts=run.interventions.map(i=>i.text).filter(Boolean);
    const comparison=texts.length?forecastWorld(simCur,texts,Math.min(20,Math.max(1,Math.trunc(Number(body.ticks)||30)))):null;
    const worldComparison=comparison?.ok?{ok:true,start:comparison.start,end:comparison.end,inputs:comparison.inputs,
      differences:comparison.differences}:comparison;
    sendJson(response, 200, {
      ok: true, patch, baseline, candidate, diff, stackedSteps, macroConstraintPreview,worldComparison,
      previewBasis:!body.interventions?.length && body.text?.trim() && comparison?.ok ? previewBasis(ctx,simCur,body) : null,
      baseTick:simCur.tick,
      horizon, delayExceedsHorizon: horizon.delayExceedsHorizon,
    });
    return true;
  }

  if (pathname === '/api/world-model/branches' && method === 'GET') {
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    sendJson(response, 200, { ok: true, branches: wmBranches(st) });
    return true;
  }

  if (pathname === '/api/world-model/branches' && method === 'POST') {
    const body = await readBody(request, true);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    if (body?.expectedTick !== undefined && Number(body.expectedTick) !== simCur.tick) {
      sendJson(response, 409, { ok: false, code: 'STALE_TICK', currentTick: simCur.tick });
      return true;
    }
    const run = wmRun(body, simCur, getOcGraph());
    if (!run.ok) { sendJson(response, run.status, run.error); return true; }
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    const old = wmBranches(st);
    const id = `wm_${simCur.tick}_${Date.now().toString(36)}${old.length}`;
    const label = String(body?.label || '').trim().slice(0, 48) || `世界模型分支_${old.length + 1}`;
    const branch = {
      id, kind: 'world_model', label, baseTick: simCur.tick, ticks: run.horizon.ticks, interventions: run.interventions,
      baselineMacro: run.baseline.finalMacro, candidateMacro: run.candidate.finalMacro, diff: run.diff,
      flashpoints: run.candidate.flashpoints, coldSkipRate: run.candidate.skippedColdRatio,
    };
    const wm = [...old, branch].slice(-WM_BRANCH_CAP);
    wmSaveBranches(ctx, st, wm);
    sendJson(response, 200, { ok: true, branch, branches: wm });
    return true;
  }

  const wmDeleteId = (method === 'DELETE' && pathname === '/api/world-model/branches')
    ? String(new URL(request.url, 'http://localhost').searchParams.get('id') || '')
    : null;
  if (wmDeleteId !== null || (method === 'POST' && pathname === '/api/world-model/branches/delete')) {
    const id = wmDeleteId !== null ? wmDeleteId : String((await readBody(request, true))?.id || '');
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    const old = wmBranches(st);
    if (!id || !old.some((br) => br.id === id)) { sendJson(response, 404, { ok: false, code: 'BRANCH_NOT_FOUND' }); return true; }
    const wm = old.filter((br) => br.id !== id);
    wmSaveBranches(ctx, st, wm);
    sendJson(response, 200, { ok: true, deleted: id, branches: wm });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/proxy') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const proxy = projectFunctionalProxy(simCur, String(body?.nodeId || ''), wmPov(body));
    sendJson(response, proxy.ok === false ? 404 : 200, { ok: proxy.ok !== false, proxy });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/commit') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    if (body?.expectedTick !== undefined && Number(body.expectedTick) !== simCur.tick) {
      sendJson(response, 409, { ok: false, code: 'STALE_TICK', currentTick: simCur.tick });
      return true;
    }
    if (Object.hasOwn(body,'previewBasis') && (body.interventions?.length || body.previewBasis!==previewBasis(ctx,simCur,body))) {
      sendJson(response,409,{ok:false,code:'STALE_FORECAST',currentTick:simCur.tick});
      return true;
    }
    const out = injectTextIntoSim(simCur, String(body?.text || ''));
    if (!out.ok) { sendJson(response, 400, { ok: false, code: out.code }); return true; }
    const ocGraph = getOcGraph();
    const residualThreshold = Number(body?.residualThreshold) || 14;
    const hier = encodeHierarchy(out.sim, ocGraph);
    const commitAction = wmAction(out.patch, body);
    const pred = predictHierarchy(hier, {
      ticks: Number(body?.ticks) || 10, action: commitAction, residualThreshold,
    });
    if (!pred.ok) { sendJson(response, 400, pred); return true; }
    const emergenceState = getEmergence();
    const fallbackNodeIds = Object.keys(emergenceState?.hotNodes || {}).slice(0, 3);
    const wake = emergenceState?.hotNodes
      ? routeResidualToWake(emergenceState, pred.residuals, { threshold: residualThreshold, fallbackNodeIds })
      : { ok: true, state: emergenceState, wokenNodeIds: [], coldSkipRate: pred.skippedColdRatio };
    const applyWake = body?.applyWake !== false && wake.state !== emergenceState;
    let nextOc = ocGraph;
    let thresholdFlips = [];
    if (body?.applyOc !== false) {
      const mc = applyMacroConstraints(ocGraph, wmMacroState(pred));
      if (mc.ok) { nextOc = mc.graph; thresholdFlips = mc.thresholdFlips; }
    }
    transaction(() => {
      setKv('world_sim_plus_state', out.sim);
      if (applyWake) setKv('emergence_state', wake.state);
      if (nextOc !== ocGraph) setKv('oc_mind_graph_state', nextOc);
    });
    if (applyWake) setEmergence(wake.state);
    diag.record({
      level: 'info', scope: 'world-model', traceId: nextTraceId(), code: 'COMMIT_OK',
      message: `commit tick=${out.sim?.tick} woken=${wake.wokenNodeIds?.length ?? 0}`,
    });
    const horizon = wmHorizon(body?.ticks, 10, commitAction, pred);
    const wakeMapping = wmWakeMapping(getEmergence(), pred.residuals, wake, residualThreshold, fallbackNodeIds);
    sendJson(response, 200, {
      ok: true, sim: out.sim, hierarchy: encodeHierarchy(out.sim, nextOc),
      wokenNodeIds: wake.wokenNodeIds, coldSkipRate: wake.coldSkipRate, thresholdFlips,
      horizon, delayExceedsHorizon: horizon.delayExceedsHorizon, wakeMapping,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/decode') {
    const body = await readBody(request);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const before = JSON.stringify(simCur);
    const pov = wmPov(body);
    const proxy = projectFunctionalProxy(simCur, String(body?.nodeId || ''), pov);
    if (proxy.ok === false) { sendJson(response, 404, { ok: false, proxy }); return true; }
    const prompt = wmDecodePrompt(simCur, proxy, pov);
    const llmBase = String(process.env.P1_LLM_BASE_URL || '').trim();
    const llmKey = String(process.env.P1_LLM_API_KEY || '').trim();
    const llmModel = String(process.env.P1_LLM_MODEL || '').trim();
    let narrative = '';
    let mode = 'offline_fallback';
    let llmError = null;
    if (llmBase && llmKey && llmModel) {
      const res = await callStructuredLlm({
        baseUrl: llmBase, apiKey: llmKey, model: llmModel,
        messages: [{ role: 'user', content: prompt }], maxTokens: 400, temperature: 0.7, timeoutMs: 25000,
      });
      if (res.ok) { narrative = res.content; mode = 'llm_live'; }
      else llmError = redactSecrets(res.errorCode || res.errorMessage);
      diag.record({
        level: res.ok ? 'info' : 'warn', scope: 'llm-gateway', traceId: nextTraceId(),
        code: res.ok ? 'LLM_OK' : String(res.errorCode || 'LLM_FAIL'), message: 'world-model decode', latencyMs: res.latencyMs,
      });
    }
    if (!narrative) narrative = `【offline_fallback · 未调用 LLM】${proxy.summary}`;
    if (JSON.stringify(getKv('world_sim_plus_state') || createDefaultWorldSim()) !== before) {
      sendJson(response, 500, { ok: false, code: 'DECODE_MUTATED_SIM' });
      return true;
    }
    sendJson(response, 200, {
      ok: true, mode, llmError, narrative, proxy, promptTokensEst: Math.ceil(prompt.length / 2),
    });
    return true;
  }

  return false;
}
