import { createDefaultWorldSim, injectTextIntoSim, stepWorldSim, projectNodeFocus } from '../../core/world_sim_plus.mjs';
import { ocRevision } from './oc_revision.mjs';
import { matchIdentity } from '../../core/actor_identity.mjs';
import { redactSecrets } from '../../infrastructure/security_guards.mjs';
import {
  createStoryProcessState,
  setSyuzhetMode,
  upsertForeshadow,
  updateCharacterBdi,
  addAuthorOverride,
  auditStoryProcess,
  compileStorySteeringBlock,
} from '../../core/story_process.mjs';
import {
  createDefaultOcGraph,
  propagatePulse,
  previewThreeFutures,
  applyOcGraphEdit,
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
  OC_TEXT_CATEGORIES,
} from '../../core/oc_mind_engine.mjs';
import { callStructuredLlm } from '../../infrastructure/llm_gateway.mjs';

// Story-process, world-sim and OC-sim routes (/api/story-process/*, /api/sim/*, /api/oc-sim/*).
// ctx: { sendJson, readBody, getKv, setKv, getOcGraph }.
// Returns true when the request was handled, false so the caller can continue routing.
export async function handleOcStoryRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/story-process/') && !pathname.startsWith('/api/sim/')
    && !pathname.startsWith('/api/oc-sim/')) return false;
  const { readBody, getKv, setKv, getOcGraph } = ctx;
  const parsedUrl = new URL(request.url, 'http://127.0.0.1');
  // Handlers below reply via 'return sendJson(...)'; make that signal handled.
  const sendJson = (res, status, payload) => {
    ctx.sendJson(res, status, payload?.graph ? { ...payload, ocRev: ocRevision(payload.graph) } : payload);
    return true;
  };
  const stale = body => body?.expectedOcRev !== undefined && body.expectedOcRev !== ocRevision(getOcGraph());
  const conflict = () => sendJson(response, 409, { ok: false, code: 'STALE_OC_GRAPH' });

  if (method === 'GET' && pathname === '/api/story-process/state') {
    const sp = getKv('story_process_state') || createStoryProcessState();
    const actorId = parsedUrl.searchParams.get('actorId') || 'jean';
    return sendJson(response, 200, {
      ok: true,
      storyProcess: sp,
      audit: auditStoryProcess(sp),
      steeringBlock: compileStorySteeringBlock(sp, { activeActorId: actorId }),
    });
  }

  if (method === 'POST' && pathname === '/api/story-process/update') {
    const body = await readBody(request);
    let sp = getKv('story_process_state') || createStoryProcessState();
    let out = { ok: true, state: sp };
    if (body?.op === 'syuzhet') out = setSyuzhetMode(sp, body.mode);
    else if (body?.op === 'foreshadow') out = upsertForeshadow(sp, body);
    else if (body?.op === 'bdi') out = updateCharacterBdi(sp, body);
    else if (body?.op === 'override') out = addAuthorOverride(sp, body.rule);
    else if (body?.op === 'reset') out = { ok: true, state: createStoryProcessState() };
    else return sendJson(response, 400, { ok: false, code: 'INVALID_STORY_OP' });
    if (!out.ok) return sendJson(response, 400, out);
    setKv('story_process_state', out.state);
    return sendJson(response, 200, {
      ok: true,
      storyProcess: out.state,
      audit: auditStoryProcess(out.state),
      steeringBlock: compileStorySteeringBlock(out.state, { activeActorId: body?.actorId || body?.id || 'jean' }),
    });
  }

  if (method === 'GET' && pathname === '/api/sim/state') {
    const sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const focusId = parsedUrl.searchParams.get('focusId') || sim.nodes[0]?.id;
    return sendJson(response, 200, { ok: true, sim, focusView: projectNodeFocus(sim, focusId) });
  }

  if (method === 'POST' && pathname === '/api/sim/inject') {
    const body = await readBody(request);
    const cur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const out = injectTextIntoSim(cur, String(body?.text || ''));
    if (!out.ok) return sendJson(response, 400, out);
    setKv('world_sim_plus_state', out.sim);
    return sendJson(response, 200, {
      ok: true, sim: out.sim, patch: out.patch, focusView: projectNodeFocus(out.sim, out.node.id),
    });
  }

  if (method === 'POST' && pathname === '/api/sim/step') {
    const body = await readBody(request, true);
    const cur = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const out = stepWorldSim(cur, Number(body?.ticks || 1));
    setKv('world_sim_plus_state', out.sim);
    const focusId = body?.focusId || out.flashpoints[0]?.nodeId || out.sim.nodes[0]?.id;
    return sendJson(response, 200, {
      ok: true, sim: out.sim, flashpoints: out.flashpoints, focusView: projectNodeFocus(out.sim, focusId),
    });
  }

  if (method === 'POST' && pathname === '/api/sim/narrate') {
    const body = await readBody(request);
    const sim = getKv('world_sim_plus_state') || createDefaultWorldSim();
    const view = projectNodeFocus(sim, body?.nodeId || sim.nodes[0]?.id);
    const llmBase = (process.env.P1_LLM_BASE_URL || '').replace(/\/+$/, '');
    const llmKey = process.env.P1_LLM_API_KEY || '';
    const llmModel = process.env.P1_LLM_MODEL || 'gemini-helium';
    const authHdr = typeof request.headers.authorization === 'string' && request.headers.authorization.trim()
      ? request.headers.authorization.trim() : (llmKey ? `Bearer ${llmKey}` : '');
    const custom = Boolean(request.headers.authorization?.trim());
    const targetBase = custom && typeof body?.llmBaseUrl === 'string' && /^https?:\/\//.test(body.llmBaseUrl)
      ? body.llmBaseUrl.replace(/\/+$/, '') : llmBase;
    let narrative = '';
    let mode = 'offline_preview';
    let llmError = null;
    if (targetBase && authHdr) {
      const extraHeaders = { Authorization: authHdr };
      if (targetBase.includes(':18911')) extraHeaders['x-nt-project'] = String(body?.projectId || 'p1-sim');
      const up = await callStructuredLlm({
        baseUrl: targetBase, apiKey: authHdr, model: body?.model || llmModel,
        messages: [{ role: 'user', content: view.compactPrompt }],
        maxTokens: 400, temperature: 0.75, timeoutMs: 25000, extraHeaders,
      });
      if (up.ok) { narrative = up.content; mode = 'llm_live'; }
      else llmError = redactSecrets(up.errorCode || up.errorMessage);
    }
    if (!narrative) {
      narrative = `【第 ${view.tick} 拍 · ${view.focus.label}】当前处于「${view.stance}」（压力 ${view.focus.pressure}/100）。`
        + `上游来力 ${view.incoming.length} 条（威胁 ${view.threatScore}），下游波及 ${view.outgoing.length} 条。`
        + '（零算力摘要预览；如需小说级文笔，传入临时 Key 后仅耗费约 180 token 按需单点渲染）';
    }
    return sendJson(response, 200, {
      ok: true, mode, llmError, narrative, promptTokensEst: Math.ceil(view.compactPrompt.length / 2), focusView: view,
    });
  }

  if (method === 'POST' && pathname === '/api/sim/reset') {
    const fresh = createDefaultWorldSim();
    setKv('world_sim_plus_state', fresh);
    return sendJson(response, 200, { ok: true, sim: fresh, focusView: projectNodeFocus(fresh, fresh.nodes[0]?.id) });
  }

  if (method === 'GET' && pathname === '/api/oc-sim/state') {
    const presetParam = String(parsedUrl.searchParams.get('preset') || '');
    const graph = getOcGraph(presetParam);
    const focusId = String(parsedUrl.searchParams.get('focusId') || graph.nodes[0]?.id || '');
    return sendJson(response, 200, {
      ok: true,
      graph,
      paramSchema: {
        nodeCategories: OC_PARAM_CATEGORIES,
        edgeFields: OC_EDGE_PARAM_SCHEMA,
        textCategories: OC_TEXT_CATEGORIES,
      },
      futures: previewThreeFutures(graph, focusId),
    });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/reset') {
    const body = await readBody(request, true);
    if (stale(body)) return conflict();
    const rpPreset = getKv('rp_mainline_state')?.preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
    const preset = body?.preset === 'windblume' ? 'windblume' : (body?.preset === 'dsmp_s2' ? 'dsmp_s2' : rpPreset);
    const fresh = createDefaultOcGraph(preset);
    setKv('oc_mind_graph_state', fresh);
    return sendJson(response, 200, {
      ok: true,
      graph: fresh,
      futures: previewThreeFutures(fresh, fresh.nodes[0]?.id || ''),
    });
  }

  if (method === 'POST' && pathname === '/api/oc-sim/edit') {
    const body = await readBody(request);
    if (stale(body)) return conflict();
    const graph = getOcGraph();
    if (body?.linkedActorId !== undefined) {
      const studio = getKv('unified_studio_state');
      const cards = Object.values(studio?.actors || {});
      const actor = cards.find(a => a.id === body.linkedActorId);
      const link = matchIdentity(actor, cards, graph.nodes.filter(n => n.kind === 'oc'), { requireId: true });
      if (!link || link.id !== body.nodeId || body.expectedRev !== (studio?.studioRev || 0)) {
        return sendJson(response, 409, { ok: false, code: 'STALE_OC_BINDING' });
      }
    }
    const res = applyOcGraphEdit(graph, body || {});
    if (!res.ok) return sendJson(response, 400, res);
    setKv('oc_mind_graph_state', res.graph);
    return sendJson(response, 200, res);
  }

  if (method === 'POST' && pathname === '/api/oc-sim/propagate') {
    const body = await readBody(request);
    if (stale(body)) return conflict();
    const graph = getOcGraph();
    const srcId = String(body?.sourceId || graph.nodes[0]?.id || '');
    const impulse = Number.isFinite(Number(body?.impulse)) ? Number(body.impulse) : 22;
    const apply = body?.apply !== false;
    const res = propagatePulse(graph, {
      sourceId: srcId,
      impulse,
      maxHops: Number(body?.maxHops) || 3,
      reason: String(body?.reason || '手动脉冲推演'),
      apply,
    });
    if (!res.ok) return sendJson(response, 400, res);
    if (apply) setKv('oc_mind_graph_state', res.graph);
    return sendJson(response, 200, {
      ...res,
      futures: previewThreeFutures(res.graph, srcId),
    });
  }

  return false;
}
