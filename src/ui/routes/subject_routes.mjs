import {randomUUID} from 'node:crypto';
import {dispatchSignal} from '../../core/scene_signals.mjs';
import { createEmptyStudioState, projectGameletEvents } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { indexSubjects, mediaKey, timeSlots } from '../../core/subject_index.mjs';
import { resolveAtlasSnapshot, resolveAtlasDetail } from '../../core/terra_atlas.mjs';
import { ensureStoryWorkbenchState } from '../../core/story_process.mjs';
import { normalizeHistory, recordHistoryStep } from '../../core/sharded_history.mjs';
import { INFLUENCE_TEMPLATES, previewInfluence } from '../../core/world_influence.mjs';
import { lifeWorld } from '../../core/life.mjs';
import { simulateLife } from './life_routes.mjs';
import { createSceneCard } from '../../core/entity_cards.mjs';
import { uploadAsset } from './asset_routes.mjs';
import { runEpoch } from './turn_receipts.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';
import {
  resolveModeContext,
  planModeComposition,
  applyModeComposition,
  setModeEngineLoader,
  XSTATE_VERSION,
} from '../../core/mode_composition.mjs';
import { resolveInspector } from '../../core/inspector_context.mjs';
import { resolvePuppetRig, planPuppetRig, applyPuppetRig } from '../../core/puppet_rig.mjs';
import { planPipelineRun, applyPipelineRun, resolvePipelineRun } from '../../core/ai_pipeline.mjs';
import {
  planIntentRun,
  applyIntentRun,
  undoIntentRun,
  resolveIntentRun,
} from '../../core/intent_orchestrator.mjs';

const XSTATE_VENDOR_URL = new URL('../' + 'static/vendor/xstate/xstate.esm.js', import.meta.url).href;
let cachedXstate = null;
let xstateLoadPromise = null;
function ensureVendoredXstate() {
  if (xstateLoadPromise) return xstateLoadPromise;
  xstateLoadPromise = import(XSTATE_VENDOR_URL)
    .then((mod) => {
      if (mod && typeof mod.createMachine === 'function') {
        cachedXstate = { createMachine: mod.createMachine, createActor: mod.createActor, version: XSTATE_VERSION };
      }
      return cachedXstate;
    })
    .catch(() => {
      cachedXstate = null;
      return null;
    });
  return xstateLoadPromise;
}
setModeEngineLoader(() => cachedXstate);
ensureVendoredXstate();

function readTerraAtlasSources(ctx) {
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const preset = rp.preset || 'windblume';
  const projectId = ctx.getKv('rp_projects_index')?.activeId || 'default';
  const epoch = runEpoch(ctx);
  const worldSim = ctx.getKv('world_sim_plus_state') || null;
  const rawStory = ctx.getKv('story_process_state') || null;
  const storyPreset = preset === 'dsmp_s2' ? 'dsmp_s2' : 'windblume';
  const storyProcess = rawStory
    ? ensureStoryWorkbenchState(rawStory, storyPreset)
    : ensureStoryWorkbenchState(null, storyPreset);
  const rawWorkIndex = ctx.getKv('director_work_index') || {};
  const works = [];
  for (const [workId, entry] of Object.entries(rawWorkIndex)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.projectId !== projectId || entry.preset !== preset) continue;
    works.push({
      workId,
      title: typeof entry.title === 'string' ? entry.title : workId,
      preset: entry.preset,
      rev: entry.rev,
      sourceEventId: entry.sourceEventId || '',
      sourceVersion: entry.sourceVersion ?? null,
    });
  }
  const subjectIndex = indexSubjects(st, rp, ctx.getAssetSlots(), ctx.portraitSlotFor);
  const gameletEvents = projectGameletEvents(st);
  return {
    projectId,
    preset,
    branch: preset,
    epoch,
    studioRev: st.studioRev || 0,
    studio: st,
    rp,
    subjectIndex,
    worldSim,
    storyProcess,
    gameletEvents,
    works,
  };
}

export async function handleTerraAtlasResolve({method,request,response,ctx}) {
  const send = (status, payload) => ctx.sendJson(response,status,payload);
  if (method !== 'GET') return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  const atlasGate = evaluateModuleGate(ctx.getKv, 'terra_atlas', ['terra_atlas_resolve']);
  if (!atlasGate.ok) {
    return send(atlasGate.status, {
      ...atlasGate,
      unavailable: true,
      readOnly: true,
      degradationNote: '时间·地点·人物沙盘为纯只读聚合视图；停用或版本不兼容时显式返回不可用，原权威库不变。',
    });
  }
  const url = new URL(request.url || '/api/terra-atlas/resolve', 'http://127.0.0.1');
  const params = url.searchParams;
  const rawQuery = {
    projectId: params.get('projectId') || '',
    preset: params.get('preset') || '',
    branch: params.get('branch') || '',
    epoch: params.get('epoch') || '',
    observer: params.get('observer') || 'author',
    observerActorId: params.get('observerActorId') || '',
    sceneId: params.get('sceneId') || '',
    actorId: params.get('actorId') || '',
    eventId: params.get('eventId') || '',
    factId: params.get('factId') || '',
    visibility: params.get('visibility') || '',
    timeFrom: params.get('timeFrom'),
    timeTo: params.get('timeTo'),
    includeUnknownTime: params.has('includeUnknownTime') ? params.get('includeUnknownTime') : undefined,
    timeSource: params.get('timeSource') || 'any',
    tags: params.get('tags') || '',
    q: params.get('q') || '',
    causalKind: params.get('causalKind') || '',
    limit: params.get('limit') || undefined,
  };
  const snap = resolveAtlasSnapshot(readTerraAtlasSources(ctx), rawQuery);
  if (!snap.ok) {
    return send(409, snap);
  }
  return send(200, snap);
}

export async function handleTerraAtlasDetail({method,request,response,ctx}) {
  const send = (status, payload) => ctx.sendJson(response,status,payload);
  if (method !== 'GET') return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  const atlasGate = evaluateModuleGate(ctx.getKv, 'terra_atlas', ['terra_atlas_detail']);
  if (!atlasGate.ok) {
    return send(atlasGate.status, {
      ...atlasGate,
      unavailable: true,
      readOnly: true,
      degradationNote: '时间·地点·人物沙盘为纯只读聚合视图；停用或版本不兼容时显式返回不可用，原权威库不变。',
    });
  }
  const url = new URL(request.url || '/api/terra-atlas/detail', 'http://127.0.0.1');
  const params = url.searchParams;
  const detail = resolveAtlasDetail(readTerraAtlasSources(ctx), {
    projectId: params.get('projectId') || '',
    preset: params.get('preset') || '',
    branch: params.get('branch') || '',
    epoch: params.get('epoch') || '',
    observer: params.get('observer') || 'author',
    observerActorId: params.get('observerActorId') || '',
    kind: params.get('kind') || params.get('selectedKind') || '',
    id: params.get('id') || params.get('selectedId') || '',
    sceneId: params.get('sceneId') || '',
    actorId: params.get('actorId') || '',
    timeFrom: params.get('timeFrom'),
    timeTo: params.get('timeTo'),
    includeUnknownTime: params.has('includeUnknownTime') ? params.get('includeUnknownTime') : undefined,
    timeSource: params.get('timeSource') || 'any',
    tags: params.get('tags') || '',
    q: params.get('q') || '',
  });
  if (!detail.ok) {
    return send(detail.status || 400, detail);
  }
  return send(200, detail);
}

export async function handleSubjectModes({ method, pathname, request, response, ctx }) {
  const send = (status, payload) => ctx.sendJson(response, status, payload);
  await ensureVendoredXstate();
  const isApply = pathname === '/api/subject/modes/apply';
  if (method !== (isApply ? 'POST' : 'GET')) {
    return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  }
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  if (!isApply) {
    const url = new URL(request.url || '/api/subject/modes', 'http://127.0.0.1');
    const p = url.searchParams;
    const atRaw = p.get('at');
    const at = atRaw !== null && atRaw !== '' && Number.isFinite(Number(atRaw)) ? Number(atRaw) : undefined;
    const resolved = resolveModeContext(st, {
      rootId: p.get('rootId') || undefined,
      subjectId: p.get('subjectId') || undefined,
      usage: p.get('usage') || undefined,
      at,
    });
    return send(resolved.ok ? 200 : 400, {
      ...resolved,
      studioRev: st.studioRev || 0,
      modes: st.modes && typeof st.modes === 'object' ? st.modes : {},
    });
  }
  const body = await ctx.readBody(request);
  const plan = body?.plan ? { ok: true, plan: body.plan, planId: body.plan.planId } : planModeComposition(st, body || {});
  if (!plan.ok) {
    const status = plan.code === 'MODE_CYCLE_DETECTED' ? 409 : 400;
    return send(status, plan);
  }
  if (body?.preview === true) {
    return send(200, { ok: true, previewOnly: true, planId: plan.planId, preview: plan.preview || null, plan: plan.plan });
  }
  const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
  const applied = applyModeComposition(st, plan, { commandId });
  if (!applied.ok) {
    const status = applied.code === 'COMMAND_CONFLICT' ? 409 : 400;
    return send(status, applied);
  }
  if (!applied.replayed) {
    const next = { ...applied.state, studioRev: (st.studioRev || 0) + 1 };
    ctx.transaction(() => {
      const rec = recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')), st, next, { label: 'mode_composition' });
      ctx.setKv('unified_studio_state', next);
      ctx.setKv('unified_studio_history', rec.history);
    });
    return send(200, { ok: true, replayed: false, studioRev: next.studioRev, receipt: applied.receipt, modes: next.modes });
  }
  return send(200, { ok: true, replayed: true, studioRev: st.studioRev || 0, receipt: applied.receipt, modes: st.modes || {} });
}

export async function handleSubjectInspector({ method, request, response, ctx }) {
  const send = (status, payload) => ctx.sendJson(response, status, payload);
  if (method !== 'GET') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  const url = new URL(request.url || '/api/subject/inspector', 'http://127.0.0.1');
  const p = url.searchParams;
  const rawPlayhead = p.get('playhead');
  const playhead = rawPlayhead === null || rawPlayhead === ''
    ? null
    : (Number.isFinite(Number(rawPlayhead)) ? Number(rawPlayhead) : rawPlayhead);
  const stored = ctx.getKv('unified_studio_state');
  const state = stored && typeof stored === 'object' ? stored : {};
  const result = resolveInspector({
    state,
    subjectId: p.get('subjectId') || '',
    subjectKind: p.get('subjectKind') || '',
    source: p.get('source') || '',
    returnTo: p.get('returnTo'),
    focus: p.get('focus'),
    playhead,
  });
  if (!result.ok) {
    return send(400, result);
  }
  return send(200, result);
}

export async function handleSubjectPuppetRig({ method, pathname, request, response, ctx }) {
  const send = (status, payload) => ctx.sendJson(response, status, payload);
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  if (pathname === '/api/subject/puppet/rig') {
    if (method !== 'GET') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    const url = new URL(request.url || '/api/subject/puppet/rig', 'http://127.0.0.1');
    const puppetId = url.searchParams.get('puppetId') || '';
    const resolved = resolvePuppetRig(st, { puppetId });
    return send(200, { ...resolved, studioRev: st.studioRev || 0 });
  }
  if (method !== 'POST') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  const body = await ctx.readBody(request);
  const plan = body?.plan ? { ok: true, plan: body.plan, planId: body.plan.planId } : planPuppetRig(st, body || {});
  if (!plan.ok) {
    return send(400, plan);
  }
  if (pathname === '/api/subject/puppet/rig/plan') {
    return send(200, {
      ok: true,
      previewOnly: true,
      planId: plan.planId,
      plan: plan.plan,
      preview: plan.preview || null,
      changedIds: plan.changedIds || [],
    });
  }
  const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
  const applied = applyPuppetRig(st, plan, { commandId });
  if (!applied.ok) {
    const status = applied.code === 'COMMAND_CONFLICT' ? 409 : 400;
    return send(status, applied);
  }
  const puppetId = plan.plan?.puppetId || body?.puppetId || '';
  if (!applied.replayed) {
    const next = { ...applied.state, studioRev: (st.studioRev || 0) + 1 };
    ctx.transaction(() => {
      const rec = recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')), st, next, { label: 'puppet_rig' });
      ctx.setKv('unified_studio_state', next);
      ctx.setKv('unified_studio_history', rec.history);
    });
    const resolved = resolvePuppetRig(next, { puppetId });
    return send(200, { ok: true, replayed: false, studioRev: next.studioRev, receipt: applied.receipt, ...resolved });
  }
  const resolved = resolvePuppetRig(st, { puppetId });
  return send(200, { ok: true, replayed: true, studioRev: st.studioRev || 0, receipt: applied.receipt, ...resolved });
}

export async function handleSubjectPipeline({ method, pathname, request, response, ctx }) {
  const send = (status, payload) => ctx.sendJson(response, status, payload);
  await ensureVendoredXstate();
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  if (pathname === '/api/subject/pipeline') {
    if (method !== 'GET') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    const url = new URL(request.url || '/api/subject/pipeline', 'http://127.0.0.1');
    const subjectId = url.searchParams.get('subjectId') || '';
    const puppetId = url.searchParams.get('puppetId') || undefined;
    const modeId = url.searchParams.get('modeId') || undefined;
    const resolved = resolvePipelineRun(st, { subjectId, puppetId, modeId });
    return send(200, { ...resolved, studioRev: st.studioRev || 0 });
  }
  if (method !== 'POST') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  const body = await ctx.readBody(request);
  const plan = body?.plan
    ? { ok: true, plan: body.plan, planId: body.plan.planId, steps: body.plan.steps, preview: body.preview || null }
    : planPipelineRun(st, body || {});
  if (!plan.ok) {
    const status = plan.code === 'MODE_CYCLE_DETECTED' ? 409 : 400;
    return send(status, plan);
  }
  if (pathname === '/api/subject/pipeline/plan') {
    return send(200, {
      ok: true,
      previewOnly: true,
      planId: plan.planId,
      plan: plan.plan,
      steps: plan.steps || null,
      preview: plan.preview || null,
      blockers: plan.blockers || [],
    });
  }
  const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
  const applied = applyPipelineRun(st, plan, { commandId });
  if (!applied.ok) {
    const status = applied.code === 'COMMAND_CONFLICT' ? 409 : 400;
    return send(status, applied);
  }
  const subjectId = plan.plan?.subjectId || body?.subjectId || '';
  const puppetId = plan.plan?.puppetId || body?.puppetId || undefined;
  if (!applied.replayed) {
    const next = { ...applied.state, studioRev: (st.studioRev || 0) + 1 };
    ctx.transaction(() => {
      const rec = recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')), st, next, { label: 'ai_pipeline' });
      ctx.setKv('unified_studio_state', next);
      ctx.setKv('unified_studio_history', rec.history);
    });
    const resolved = resolvePipelineRun(next, { subjectId, puppetId });
    return send(200, { ok: true, replayed: false, studioRev: next.studioRev, receipt: applied.receipt, ...resolved });
  }
  const resolved = resolvePipelineRun(st, { subjectId, puppetId });
  return send(200, { ok: true, replayed: true, studioRev: st.studioRev || 0, receipt: applied.receipt, ...resolved });
}

export async function handleSubjectIntent({ method, pathname, request, response, ctx }) {
  const send = (status, payload) => ctx.sendJson(response, status, payload);
  await ensureVendoredXstate();
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  if (pathname === '/api/subject/intent') {
    if (method !== 'GET') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    const url = new URL(request.url || '/api/subject/intent', 'http://127.0.0.1');
    const commandId = url.searchParams.get('commandId') || '';
    const resolved = resolveIntentRun(st, { commandId });
    if (!resolved.ok) return send(400, resolved);
    return send(200, { ...resolved, studioRev: st.studioRev || 0 });
  }
  if (method !== 'POST') return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  const body = await ctx.readBody(request);
  if (pathname === '/api/subject/intent/undo') {
    const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
    const undone = undoIntentRun(st, { commandId });
    if (!undone.ok) return send(400, undone);
    const next = { ...undone.state, studioRev: (st.studioRev || 0) + 1 };
    ctx.transaction(() => {
      const rec = recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')), st, next, { label: 'intent_undo' });
      ctx.setKv('unified_studio_state', next);
      ctx.setKv('unified_studio_history', rec.history);
    });
    return send(200, { ok: true, studioRev: next.studioRev, receipt: undone.receipt });
  }
  const plan = body?.plan
    ? { ok: true, plan: body.plan, planId: body.plan.planId, intent: body.plan.intent, steps: body.steps || null, preview: body.preview }
    : planIntentRun(st, body || {});
  if (!plan.ok) {
    const status = plan.code === 'MODE_CYCLE_DETECTED' ? 409 : 400;
    return send(status, plan);
  }
  if (pathname === '/api/subject/intent/plan') {
    return send(200, {
      ok: true,
      previewOnly: true,
      planId: plan.planId,
      plan: plan.plan,
      intent: plan.intent || null,
      needsClarify: Boolean(plan.needsClarify),
      steps: plan.steps || null,
      preview: plan.preview || null,
      reasons: plan.reasons || [],
    });
  }
  const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
  const applied = applyIntentRun(st, plan, { commandId, at: body?.at ?? null });
  if (!applied.ok) {
    const status = applied.code === 'COMMAND_CONFLICT' ? 409 : 400;
    return send(status, applied);
  }
  if (!applied.replayed) {
    const next = { ...applied.state, studioRev: (st.studioRev || 0) + 1 };
    ctx.transaction(() => {
      const rec = recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')), st, next, { label: 'intent_apply' });
      ctx.setKv('unified_studio_state', next);
      ctx.setKv('unified_studio_history', rec.history);
    });
    return send(200, { ok: true, replayed: false, studioRev: next.studioRev, receipt: applied.receipt });
  }
  return send(200, { ok: true, replayed: true, studioRev: st.studioRev || 0, receipt: applied.receipt });
}

export async function handleSubjects({method,pathname,request,response,ctx}) {
  if (pathname === '/api/subject/intent'
    || pathname === '/api/subject/intent/plan'
    || pathname === '/api/subject/intent/apply'
    || pathname === '/api/subject/intent/undo') {
    return handleSubjectIntent({ method, pathname, request, response, ctx });
  }
  if (pathname === '/api/subject/pipeline'
    || pathname === '/api/subject/pipeline/plan'
    || pathname === '/api/subject/pipeline/apply') {
    return handleSubjectPipeline({ method, pathname, request, response, ctx });
  }
  if (pathname === '/api/subject/puppet/rig'
    || pathname === '/api/subject/puppet/rig/plan'
    || pathname === '/api/subject/puppet/rig/apply') {
    return handleSubjectPuppetRig({ method, pathname, request, response, ctx });
  }
  if (pathname === '/api/subject/inspector') {
    return handleSubjectInspector({ method, request, response, ctx });
  }
  if (pathname === '/api/subject/modes' || pathname === '/api/subject/modes/apply') {
    return handleSubjectModes({ method, pathname, request, response, ctx });
  }
  if (pathname === '/api/terra-atlas/resolve') {
    return handleTerraAtlasResolve({method,request,response,ctx});
  }
  if (pathname === '/api/terra-atlas/detail') {
    return handleTerraAtlasDetail({method,request,response,ctx});
  }
  if (pathname !== '/api/subjects' && pathname !== '/api/subjects/media') {
    return ctx.sendJson(response, 404, { ok: false, code: 'NOT_FOUND' });
  }
  const send = (status, payload) => ctx.sendJson(response,status,payload);
  const edit = pathname === '/api/subjects/media';
  if (method !== (edit ? 'POST' : 'GET')) return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  const body = edit ? await ctx.readBody(request) : null;
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const rev = st.studioRev || 0;
  const preset = rp.preset || 'windblume';
  const view = state => ({ok:true,studioRev:state.studioRev || 0,...indexSubjects(state,rp,ctx.getAssetSlots(),ctx.portraitSlotFor),
    projectId:ctx.getKv('rp_projects_index')?.activeId || 'default',preset,
    sceneSignals:(state.cube?.sceneSignals||[]).filter(m=>m.preset===preset),
    signalHistory:(state.cube?.signalHistory||[]).filter(m=>m.preset===preset),
    sharedResources:(state.cube?.sharedResources || []).filter(link=>link.preset===preset),
    policies:INFLUENCE_TEMPLATES.map(({id,label})=>({id,label})),
    enabledRules:(state.cube?.influences || []).filter(r=>r.preset===preset && r.enabled).map(r=>r.id),
    impacts:(state.cube?.influenceLog || []).filter(r=>r.preset===preset && r.target!=='judgment').slice(-32)});
  if (!edit) return send(200,view(st));
  const range = ctx.getKv('life_revision_range');
  const backgroundOnly = !body.materialize && range?.to === rev && Number.isSafeInteger(body.expectedRev)
    && body.expectedRev >= range.from && body.expectedRev < rev;
  if (body.expectedRev !== rev && !backgroundOnly) return send(409,{ok:false,code:'STALE_STUDIO_REV'});
  const {kind,id,channel,slot} = body;
  const row = view(st).subjects.find(s => s.id === id && s.kind === kind);
  if (body.sendWarning) {
    const {to,delay}=body.sendWarning;
    if(body.projectId!==(ctx.getKv('rp_projects_index')?.activeId || 'default') || body.preset!==preset || body.expectedRev!==rev){
      return send(409,{ok:false,code:'STALE_SIGNAL'});
    }
    if(kind!=='scene'||!row?.cardId)return send(400,{ok:false,code:'INVALID_ORIGIN'});
    const queued=dispatchSignal(lifeWorld(st,rp),{from:row.cardId,to,delay,id:randomUUID()});
    if(!queued.ok)return send(400,queued);
    const next={...st,cube:queued.state.cube,studioRev:rev+1};
    ctx.transaction(()=>{
      const rec=recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')),st,next,{label:'scene_signal'});
      ctx.setKv('unified_studio_state',next);
      ctx.setKv('unified_studio_history',rec.history);
    });
    return send(200,view(next));
  }
  if (body.resourceLink) {
    const {peer,enabled,label}=body.resourceLink;
    const projectId=ctx.getKv('rp_projects_index')?.activeId || 'default';
    if(body.projectId!==projectId || body.preset!==preset || body.expectedRev!==rev)return send(409,{ok:false,code:'STALE_RESOURCE'});
    const scenes=view(st).subjects.filter(s=>s.kind==='scene' && s.cardId);
    const other=scenes.find(s=>s.cardId===peer);
    if(kind!=='scene'||!row?.cardId||peer===row.cardId||typeof enabled!=='boolean'||(enabled&&!other)||
       typeof peer!=='string'||typeof label!=='string'||!label.trim()||label.length>48)return send(400,{ok:false,code:'INVALID_RESOURCE'});
    const pair=[row.cardId,peer].sort();
    const linkId=JSON.stringify([preset,...pair,label.trim()]);
    const links=st.cube?.sharedResources || [];
    const sharedResources=links.filter(l=>l.id!==linkId);
    if(enabled){
      if(sharedResources.length>=512)return send(400,{ok:false,code:'RESOURCE_LIMIT'});
      sharedResources.push({id:linkId,preset,scenes:pair,label:label.trim()});
    }
    const next={...st,studioRev:rev+1,cube:{...st.cube,sharedResources}};
    ctx.transaction(()=>{
      const rec=recordHistoryStep(normalizeHistory(ctx.getKv('unified_studio_history')),st,next,{label:'scene_resource'});
      ctx.setKv('unified_studio_state',next);
      ctx.setKv('unified_studio_history',rec.history);
    });
    return send(200,view(next));
  }
  if (body.policy && kind === 'scene' && row) {
    const template = INFLUENCE_TEMPLATES.find(t=>t.id===body.policy);
    if (!template || typeof body.enabled !== 'boolean') return send(400,{ok:false,code:'INVALID_POLICY'});
    if (body.expectedRev !== rev) return send(409,{ok:false,code:'STALE_POLICY'});
    const sceneId = row.cardId || id;
    const ruleId = JSON.stringify([preset,sceneId,template.id]);
    const influences = (st.cube?.influences || []).filter(r=>r.id!==ruleId);
    if (body.enabled) influences.push({...template,id:ruleId,sceneIds:[sceneId],preset});
    const next = {...st,studioRev:rev+1,cube:{...st.cube,influences}};
    if (body.preview) {
      const tick = simulateLife(ctx,next,rp,{op:'step'});
      const time = timeSlots.includes(slot) && slot!=='default' ? slot : rp.slot;
      const changes = tick.ok ? previewInfluence({...tick.state,preset,slot:time}) : [];
      return send(200,{...view(st),blocked:!tick.ok,changes:changes.filter(c=>c.ruleId===ruleId)});
    }
    ctx.transaction(()=>{
      const rec = recordHistoryStep(ctx.getKv('unified_studio_history'),st,next,{label:'scene_policy'});
      ctx.setKv('unified_studio_state',next);
      ctx.setKv('unified_studio_history',rec.history);
    });
    return send(200,view(next));
  }
  if (body.materialize && row?.needsCard) {
    const world = lifeWorld(st,rp);
    const scenes = {...st.scenes};
    const actors = {...st.actors};
    if (kind === 'actor') {
      actors[id] = world.actors[id];
      const loc = Object.values(world.scenes).find(sc=>sc.occupants.includes(id));
      if (loc) scenes[loc.id] = {...loc,occupants:loc.occupants.filter(k=>actors[k])};
    } else {
      const sc = world.scenes[row.cardId || id] || {...createSceneCard({id,name:row.name}),lifePreset:rp.preset || 'windblume'};
      scenes[sc.id] = {...sc,occupants:sc.occupants.filter(k=>actors[k])};
    }
    const next = {...st,studioRev:rev+1,actors,scenes};
    ctx.transaction(()=>{
      const record = recordHistoryStep(ctx.getKv('unified_studio_history'),st,next,{label:'subject_card'});
      ctx.setKv('unified_studio_state',next);
      ctx.setKv('unified_studio_history',record.history);
    });
    return send(200,view(next));
  }
  if (!row || !timeSlots.includes(slot) || !['image','music'].includes(channel)
    || !(kind === 'scene' || (kind === 'actor' && channel === 'image' && slot === 'default'))) {
    return send(400,{ok:false,code:'INVALID_BINDING',message:'请重新选择人物、地点或时段'});
  }
  const owner = kind === 'actor' ? row.portraitSlot : `scene_${id}`;
  const key = mediaKey(rp.preset,owner,channel,slot);
  let saved;
  function bind(asset) {
    const mediaBindings = {...st.cube?.mediaBindings};
    if (asset) mediaBindings[key] = asset;
    else delete mediaBindings[key];
    saved = {...st,studioRev:rev+1,cube:{...st.cube,mediaBindings},lastResult:{kind:'subject_media',id,slot,channel}};
    const history = recordHistoryStep(ctx.getKv('unified_studio_history'),st,saved,{label:'subject_media'}).history;
    ctx.setKv('unified_studio_state',saved);
    ctx.setKv('unified_studio_history',history);
  }
  if (body.clear === true) ctx.transaction(() => bind(null));
  else {
    const prefix = channel === 'image' ? 'data:image/' : 'data:audio/';
    if (typeof body.dataUrl !== 'string' || !body.dataUrl.startsWith(prefix)) {
      return send(400,{ok:false,code:'INVALID_MEDIA',message:'素材类型与所选位置不符'});
    }
    uploadAsset(ctx,response,{slot:channel === 'music' ? 'bgm' : owner,dataUrl:body.dataUrl,filename:body.filename},bind);
    if (!saved) return;
  }
  return send(200,view(saved));
}
