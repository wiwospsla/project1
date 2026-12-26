import {
  createDefaultWorldSim,
  injectTextIntoSim,
  projectNodeFocus,
  parseTextToCausalPatch,
  encodeHierarchy,
  projectFunctionalProxy,
} from '../../core/world_sim_plus.mjs';
import { predictHierarchy } from '../../core/timescale_engine.mjs';
import { applyMacroConstraints } from '../../core/oc_mind_engine.mjs';
import { routeResidualToWake } from '../../core/emergence_engine.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';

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
export async function handleWorldModelRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/world-model/')) return false;
  const {
    getKv, setKv, transaction, getOcGraph, getEmergence, setEmergence, nextTraceId, diag, sendJson, readBody,
  } = ctx;

  if (method === 'GET' && pathname === '/api/world-model/hierarchy') {
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    sendJson(response, 200, { ok: true, hierarchy: encodeHierarchy(simCur, getOcGraph()) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/world-model/predict') {
    const body = await readBody(request, true);
    const simCur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const ocGraph = getOcGraph();
    const rawText = typeof body?.text === 'string' ? body.text.trim() : '';
    const patch = rawText ? parseTextToCausalPatch(rawText, simCur) : null;
    if (patch && !patch.ok) { sendJson(response, 400, patch); return true; }
    const ticks = Number(body?.ticks) || 30;
    const residualThreshold = Number(body?.residualThreshold) || 14;
    const hier = encodeHierarchy(simCur, ocGraph);
    const baseline = predictHierarchy(hier, { ticks, action: null, residualThreshold });
    if (!baseline.ok) { sendJson(response, 400, baseline); return true; }
    const action = wmAction(patch, body);
    const candidate = predictHierarchy(hier, { ticks, action, residualThreshold });
    const horizon = wmHorizon(body?.ticks, 30, action, candidate);
    const r2 = (v) => Math.round(v * 100) / 100;
    const diff = {
      tension: r2(candidate.finalMacro.tension - baseline.finalMacro.tension),
      order: r2(candidate.finalMacro.order - baseline.finalMacro.order),
      stress: r2(candidate.finalMacro.stress - baseline.finalMacro.stress),
      flashpoints: candidate.flashpoints,
      baselineFlashpointCount: baseline.flashpoints.length,
      unfoldRequests: candidate.unfoldRequests,
      skippedColdRatio: candidate.skippedColdRatio,
      skippedColdRatioDelta: r2(candidate.skippedColdRatio - baseline.skippedColdRatio),
    };
    const mc = applyMacroConstraints(ocGraph, wmMacroState(candidate), { dryRun: true });
    const { graph: dryGraph, ...macroConstraintPreview } = mc;
    void dryGraph;
    sendJson(response, 200, {
      ok: true, patch, baseline, candidate, diff, macroConstraintPreview,
      horizon, delayExceedsHorizon: horizon.delayExceedsHorizon,
    });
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
