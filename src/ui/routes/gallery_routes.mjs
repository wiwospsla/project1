import { randomUUID } from 'node:crypto';
import { createActorCard } from '../../core/entity_cards.mjs';
import { applyStudioAction, createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { canViewEntry, lifeWorld, lifeSnapshot, mergeTimelineEntries } from '../../core/life.mjs';
import {
  buildDegradedMemoryRecallResult,
} from '../../infrastructure/memory_recall_node.mjs';
import {
  ensureMemoryStoreSchema,
  getIndexedMemoryTotal,
  markRequestActivity,
  queryMemoryStore,
  syncActorMemoryEntries,
} from '../../infrastructure/memory_store_sqlite.mjs';
import { redactProviderSecrets } from '../../core/model_providers.mjs';
import { mediaKey } from '../../core/subject_index.mjs';
import { recordHistoryStep } from '../../core/sharded_history.mjs';
import { uploadAsset } from './asset_routes.mjs';
import { checkTurn, persistReceipt } from './turn_receipts.mjs';
import { WORLD_MODULE_VERSION } from '../../core/world_sim_plus.mjs';
import { STORY_PROCESS_MODULE_VERSION, STORY_PROVIDER_ID } from '../../core/story_process.mjs';
import { ensurePluginRegistry } from '../../core/plugin_host.mjs';
import {
  PROVIDER_KEYS,
  LEGACY_DISABLED_KEYS,
  resolveCanonicalProviderState,
  buildLifeProviderStatus,
} from '../../core/module_runtime.mjs';
import { readOcGraphReadOnly, readLifeOcProviderInfo } from './life_routes.mjs';
import {
  resolvePersona,
  planPersonaGrowth,
  applyPersonaGrowth,
} from '../../core/persona_growth.mjs';

const WORLD_DEFAULT_PROVIDER = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world', label: '内置世界沙盘引擎' };
const STORY_DEFAULT_PROVIDER = {
  enabled: true, version: STORY_PROCESS_MODULE_VERSION, providerId: STORY_PROVIDER_ID, label: '内置故事图谱与编排引擎',
};
const STORY_PLUGIN_ID = 'core_story_workbench';

const text = (v,n=2000) => typeof v === 'string' ? v.trim().slice(0,n) : '';
const clamp = (v,min,max,fallback) => Number.isFinite(v) ? Math.max(min,Math.min(max,v)) : fallback;
const MAX_TIMELINE_LIMIT = 200;
const DEFAULT_MEMORY_EMBED_BUDGET_MS = 6000;

function resolvePositiveInt(raw, fallback, max = Infinity) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

function formatSafeRecallError(err) {
  const code = typeof err?.code === 'string' && err.code ? err.code : '';
  const rawMsg = String(err?.message || err || 'memory_recall_error');
  const redacted = redactProviderSecrets(rawMsg).replace(/\s+/g, ' ').trim().slice(0, 160);
  return code ? `${code}: ${redacted || code}` : (redacted || 'memory_recall_error');
}

function isEmbedTimeoutError(err) {
  const code = typeof err?.code === 'string' ? err.code : '';
  const msg = String(err?.message || '');
  return code === 'LOCAL_EMBED_TIMEOUT' || code === 'MEMORY_RECALL_TIMEOUT' || /timeout|budget/i.test(msg);
}

export async function handleMemoryRecall({ method, request, response, ctx }) {
  const send = (status, data) => ctx.sendJson(response, status, data);
  const fail = (code, message, status = 400) => send(status, { ok: false, code, message });
  if (method !== 'GET') return fail('METHOD', '只支持 GET 查询', 405);
  markRequestActivity();

  let actorId = '';
  let viewer = 'self';
  let q = '';
  let branch = '';
  let witness = '';
  let kind = '';
  let excludeKinds;
  let order = 'desc';
  let limit = 50;
  let offset;
  let page = 1;
  let embedBudgetMs = DEFAULT_MEMORY_EMBED_BUDGET_MS;
  let fallbackEntries = [];

  try {
    const url = new URL(String(request?.url || '/api/oc/memory-recall'), 'http://127.0.0.1');
    const params = url.searchParams;
    actorId = text(params.get('actorId') || '', 128);
    q = text(params.get('q') || params.get('query') || '', 400);
    branch = text(params.get('branch') || '', 64);
    witness = text(params.get('witness') || '', 64);
    kind = text(params.get('kind') || '', 64);
    const excludeKindsRaw = params.getAll('excludeKind');
    excludeKinds = excludeKindsRaw.length
      ? excludeKindsRaw.map((k) => text(k, 64)).filter(Boolean)
      : undefined;
    viewer = text(params.get('viewer') || 'self', 64) || 'self';
    order = params.get('order') === 'asc' ? 'asc' : 'desc';
    const rawLimit = Number(params.get('limit'));
    limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_TIMELINE_LIMIT) : 50;
    const rawOffset = Number(params.get('offset'));
    const rawPage = Number(params.get('page'));
    offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : undefined;
    page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;

    embedBudgetMs = resolvePositiveInt(
      ctx?.memoryEmbedBudgetMs ?? process.env.P1_MEMORY_EMBED_BUDGET_MS,
      DEFAULT_MEMORY_EMBED_BUDGET_MS,
      60000,
    );

    // Optional injected worker / local embedder hooks used by legacy unit tests (timeout & crash counterexamples).
    let forceLocalEmbedFallbackReason = '';
    if (ctx?.localEmbedder && typeof ctx.localEmbedder.embed === 'function') {
      try {
        await Promise.resolve().then(() => ctx.localEmbedder.embed(q || 'recall', {
          deadlineMs: Date.now() + embedBudgetMs,
          timeoutMs: embedBudgetMs,
        }));
      } catch (err) {
        forceLocalEmbedFallbackReason = isEmbedTimeoutError(err)
          ? 'embed_timeout'
          : formatSafeRecallError(err).slice(0, 120);
      }
    }

    if (ctx?.memoryRecallWorker && typeof ctx.memoryRecallWorker.recall === 'function') {
      const rp = ctx.getKv?.('rp_mainline_state') || createRpWorldState();
      const preset = rp.preset || 'windblume';
      const st = ctx.getKv?.('unified_studio_state') || createEmptyStudioState();
      const world = lifeWorld(st, rp);
      const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
      let entries = [];
      let resolvedActorKey = actorId || '__all__';
      if (actorId) {
        const card = actors.find((a) => a.id === actorId || a.linkedOcId === actorId);
        if (!card) return fail('ACTOR_NOT_FOUND', '找不到该角色', 404);
        resolvedActorKey = card.id;
        entries = mergeTimelineEntries(card, preset).map((e) => ({ ...e, actorId: card.id }));
      } else {
        for (const card of actors) {
          const merged = mergeTimelineEntries(card, preset);
          for (const e of merged) entries.push({ ...e, actorId: card.id });
        }
      }
      fallbackEntries = entries.filter((e) => e && e.text && canViewEntry(e, viewer));
      const result = await ctx.memoryRecallWorker.recall({
        actorKey: resolvedActorKey,
        entries: fallbackEntries,
        preset,
        viewer,
        query: q,
        q,
        branch,
        witness,
        kind,
        excludeKinds,
        order,
        limit,
        offset,
        page,
        embedBudgetMs,
        disableLocalEmbed: Boolean(forceLocalEmbedFallbackReason),
      }, { timeoutMs: ctx?.memoryRecallTimeoutMs });
      const embedProvider = forceLocalEmbedFallbackReason
        ? { id: 'local_hash', version: '1.0.0', degraded: true, reason: forceLocalEmbedFallbackReason }
        : (result.embedProvider || {
          id: 'local_hash',
          version: '1.0.0',
          degraded: Boolean(result.degraded),
          ...(result.reason ? { reason: result.reason } : {}),
        });
      return send(200, {
        ok: true,
        actorId: actorId || null,
        viewer,
        q,
        ...result,
        stage: result.stage || 'fts',
        vectorStage: result.vectorStage || 'pending',
        embedProvider,
        degraded: Boolean(forceLocalEmbedFallbackReason || result.degraded || embedProvider.degraded),
        reason: forceLocalEmbedFallbackReason || result.reason || embedProvider.reason || '',
        hybrid: Boolean(forceLocalEmbedFallbackReason ? false : result.hybrid),
      });
    }

    // Production Stage-1 path: direct top-k SQLite FTS5 query.
    // Never reads unified_studio_state, never reassembles KV shards, never clones large arrays, never runs ONNX.
    if (ctx?.db) {
      ensureMemoryStoreSchema(ctx.db);
      const result = queryMemoryStore(ctx.db, {
        actorId,
        viewer,
        q,
        branch,
        witness,
        kind,
        excludeKinds,
        order,
        limit,
        offset,
        page,
      });

      const degraded = Boolean(forceLocalEmbedFallbackReason || result.degraded);
      const reason = forceLocalEmbedFallbackReason || result.reason || '';
      const embedProvider = forceLocalEmbedFallbackReason
        ? { id: 'deferred', version: '1.0.0', degraded: true, reason: forceLocalEmbedFallbackReason }
        : result.embedProvider;
      const hybrid = Boolean(forceLocalEmbedFallbackReason ? false : result.hybrid);

      return send(200, {
        ok: true,
        actorId: actorId || null,
        viewer,
        q,
        ...result,
        embedProvider,
        degraded,
        reason,
        hybrid,
      });
    }

    // Pure in-memory stub ctx without ctx.db (legacy unit test stubs only).
    const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
    const preset = rp.preset || 'windblume';
    const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
    const world = lifeWorld(st, rp);
    const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
    let entries = [];
    if (actorId) {
      const card = actors.find((a) => a.id === actorId || a.linkedOcId === actorId);
      if (!card) return fail('ACTOR_NOT_FOUND', '找不到该角色', 404);
      entries = mergeTimelineEntries(card, preset).map((e) => ({ ...e, actorId: card.id }));
    } else {
      for (const card of actors) {
        const merged = mergeTimelineEntries(card, preset);
        for (const e of merged) entries.push({ ...e, actorId: card.id });
      }
    }
    fallbackEntries = entries.filter((e) => e && e.text && canViewEntry(e, viewer));
    const fallback = buildDegradedMemoryRecallResult(fallbackEntries, {
      viewer, q, query: q, branch, witness, kind, excludeKinds, order, limit, offset, page, embedBudgetMs,
    }, forceLocalEmbedFallbackReason || 'vector_stage_not_ready');
    return send(200, {
      ok: true,
      actorId: actorId || null,
      viewer,
      q,
      ...fallback,
      stage: 'like_fallback',
      indexedTotal: fallbackEntries.length,
      vectorStage: 'pending',
      degraded: true,
      reason: forceLocalEmbedFallbackReason || 'vector_stage_not_ready',
      hybrid: false,
    });
  } catch (err) {
    if (err?.code === 'MEMORY_RECALL_ACTOR_NOT_FOUND') {
      return fail('ACTOR_NOT_FOUND', '找不到该角色', 404);
    }
    const safeReason = formatSafeRecallError(err).slice(0, 120);
    console.error(`[memory-recall] degraded fallback: ${safeReason}`);
    const fallback = buildDegradedMemoryRecallResult(fallbackEntries, {
      viewer, q, query: q, branch, witness, kind, excludeKinds, order, limit, offset, page, embedBudgetMs,
    }, safeReason);
    return send(200, {
      ok: true,
      actorId: actorId || null,
      viewer,
      q,
      ...fallback,
      stage: 'fallback',
      indexedTotal: ctx?.db ? getIndexedMemoryTotal(ctx.db) : fallbackEntries.length,
      vectorStage: 'pending',
    });
  }
}

export async function handlePersona({ method, pathname = '', request, response, ctx }) {
  const send = (status, data) => ctx.sendJson(response, status, data);
  const fail = (code, message, status = 400) => send(status, { ok: false, code, message });
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const preset = rp.preset || 'windblume';
  const graph = readOcGraphReadOnly(ctx.getKv, preset);
  if (!graph) return fail('OC_GRAPH_UNAVAILABLE', 'oc_mind_graph_state 不可用', 500);

  if (pathname === '/api/oc/persona') {
    if (method !== 'GET') return fail('METHOD', '只支持 GET 查询', 405);
    const url = new URL(String(request?.url || '/api/oc/persona'), 'http://127.0.0.1');
    const actorId = text(url.searchParams.get('actorId') || '', 128);
    const res = resolvePersona(graph, { actorId });
    return send(res.ok ? 200 : 400, res);
  }

  if (pathname === '/api/oc/persona/plan') {
    if (method !== 'POST') return fail('METHOD', '只支持 POST', 405);
    const body = await ctx.readBody(request);
    const res = planPersonaGrowth(graph, {
      actorId: text(body?.actorId || '', 128),
      event: body?.event,
      dtTicks: body?.dtTicks,
      situation: body?.situation,
      reason: text(body?.reason || '', 140),
    });
    return send(res.ok ? 200 : 400, res);
  }

  if (pathname === '/api/oc/persona/apply') {
    if (method !== 'POST') return fail('METHOD', '只支持 POST', 405);
    const body = await ctx.readBody(request);
    const planOrOpts = body?.plan
      ? { ok: true, planId: body?.planId || body.plan?.planId, plan: body.plan }
      : {
        actorId: text(body?.actorId || '', 128),
        event: body?.event,
        dtTicks: body?.dtTicks,
        situation: body?.situation,
        reason: text(body?.reason || '', 140),
      };
    const res = applyPersonaGrowth(graph, planOrOpts, {
      commandId: text(body?.commandId || '', 96),
    });
    if (!res.ok) return send(400, res);
    if (!res.replayed) ctx.setKv('oc_mind_graph_state', res.graph);
    return send(200, {
      ok: true,
      replayed: res.replayed,
      receipt: res.receipt,
      persona: resolvePersona(res.graph, { actorId: res.receipt?.actorId || '' }),
    });
  }

  return fail('NOT_FOUND', '未知 persona 路由', 404);
}

function parseTimelineLimit(request) {
  try {
    const raw = new URL(String(request?.url || '/'), 'http://127.0.0.1').searchParams.get('timelineLimit');
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
    return Math.min(parsed, MAX_TIMELINE_LIMIT);
  } catch {
    return null;
  }
}

export async function handleGallery({method,request,response,ctx}) {
  const send = (status,data) => ctx.sendJson(response,status,data);
  const fail = (code,message,status=400) => send(status,{ok:false,code,message});
  if (!['GET','POST'].includes(method)) return fail('METHOD','只支持读取或保存',405);
  const timelineLimit = parseTimelineLimit(request);
  const body = method === 'POST' ? await ctx.readBody(request) : null;
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const preset = rp.preset || 'windblume';
  const library = ctx.getKv('oc_gallery_v1') || {};
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  const slotOf = a => ctx.portraitSlotFor(a.linkedOcId || `card:${a.id}`,rp);
  const identity = a => JSON.stringify([preset,slotOf(a)]);
  const binding = a => mediaKey(preset,slotOf(a),'image','default');
  function view(state) {
    const world=lifeWorld(state,rp);
    const reg = ensurePluginRegistry(state);
    const plugin = reg.plugins?.[STORY_PLUGIN_ID];
    const worldState = resolveCanonicalProviderState({
      canonical: ctx.getKv(PROVIDER_KEYS.world),
      legacyDisabled: ctx.getKv(LEGACY_DISABLED_KEYS.world),
      defaults: WORLD_DEFAULT_PROVIDER,
    });
    const storyState = resolveCanonicalProviderState({
      canonical: ctx.getKv(PROVIDER_KEYS.story),
      pluginEnabled: plugin ? plugin.enabled !== false : undefined,
      legacyDisabled: ctx.getKv(LEGACY_DISABLED_KEYS.story),
      defaults: STORY_DEFAULT_PROVIDER,
    });
    const pInfo = buildLifeProviderStatus(worldState, storyState, WORLD_MODULE_VERSION, STORY_PROCESS_MODULE_VERSION);
    const { ocState, ocProviderDetails } = readLifeOcProviderInfo(ctx.getKv);
    const mergedProviders = { ...pInfo.providers, oc: ocProviderDetails.status };
    const mergedProviderDetails = { ...pInfo.providerDetails, oc: ocProviderDetails };
    const { worldDisabled, storyDisabled } = pInfo;
    const ocGraph = readOcGraphReadOnly(ctx.getKv, rp?.preset || state?.preset || 'windblume');
    const snap = lifeSnapshot(world,rp,worldDisabled ? null : ctx.getKv('world_sim_plus_state'),{
      worldDisabled,
      storyDisabled,
      ocGraph,
      ocProviderState: ocState,
    });
    const places=Object.values(world.scenes).map(({id,name})=>({id,name}));
    const actors = snap.actors.map(a => {
      const record = library[identity(a)] || {};
      const active = state.cube?.mediaBindings?.[binding(a)];
      const portrait = active?.url || ctx.getAssetSlots()[slotOf(a)]?.url || '';
      const timelinePatch = timelineLimit !== null && Array.isArray(a.timeline)
        ? {
          timeline: a.timeline.slice(-timelineLimit),
          timelineTotal: a.timelineTotal ?? a.timeline.length,
          timelineTruncated: a.timeline.length > timelineLimit,
        }
        : {};
      return {
        ...a,
        ...timelinePatch,
        providers: { ...mergedProviders },
        profile: record.profile || {},
        looks: record.looks || [],
        rev: record.rev || 0,
        originalPortrait: active?.original?.url || (!active?.lookId && portrait) || ctx.getAssetSlots()[slotOf(a)]?.url || '',
        portrait,
        activeLookId: active?.lookId || '',
        profileHistory: record.profileHistory || [],
      };
    });
    const present = new Set(actors.map(a=>a.id));
    for (const entry of Object.values(library)) {
      if (!entry.base || entry.preset !== preset || present.has(entry.base.id)) continue;
      actors.push({...entry.base,archived:true,location:'尚未入场',profile:entry.profile || {},looks:entry.looks || [],
        activeLookId:'',portrait:entry.looks?.[0]?.url || '',rev:entry.rev});
    }
    const clock=ctx.getKv('life_clock')||{enabled:false,intervalMs:30000};
    return {
      ...snap, providers: mergedProviders, providerDetails: mergedProviderDetails,
      actors, places, clock, studioRev: ctx.getKv('unified_studio_state')?.studioRev || 0,
      epoch:ctx.getKv('rp_run_epoch')||'initial',
      projectId:ctx.getKv('rp_projects_index')?.activeId || 'default'};
  }
  if (!body) return send(200,view(st));
  if (body.projectId !== undefined && body.projectId !== (ctx.getKv('rp_projects_index')?.activeId || 'default')) {
    return fail('STALE_PROJECT','工程已切换，未提交。请切回原工程或刷新人物馆。',409);
  }
  if (body.preset !== preset) return fail('STALE_PRESET','剧本已切换，请重新读取',409);
  function commit(next) {
    const snapshot = {...next,studioRev:(st.studioRev || 0)+1};
    const history = recordHistoryStep(ctx.getKv('unified_studio_history'),st,snapshot,{label:'gallery_'+body.op}).history;
    ctx.setKv('unified_studio_state',snapshot);
    ctx.setKv('unified_studio_history',history);
  }
  if (body.op === 'create') {
    const name = text(body.name,64);
    if (!name) return fail('EMPTY_NAME','请填写角色名');
    const id = 'oc_'+randomUUID().replaceAll('-','');
    const role = text(body.role, 40);
    const branch = text(body.branch, 48) || preset;
    const card = {
      ...createActorCard({ id, name, archetype: role }),
      independent: true,
      linkedOcId: null,
      life: { branch, scheduleTasks: [], timeline: [], log: [] },
    };
    const next = {...st,actors:{...st.actors,[id]:card}};
    let initialLooks = [];
    const finishCreate = () => {
      ctx.transaction(()=>{
        library[identity(card)] = {base:{id,name,role},preset,rev:0,looks:initialLooks,profile:{}};
        ctx.setKv('oc_gallery_v1',library);
        commit(next);
      });
      return send(200,{...view(next),createdId:id});
    };
    if (typeof body.dataUrl === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(body.dataUrl)) {
      const slot = slotOf(card);
      let uploaded = false;
      uploadAsset(ctx, response, { slot, filename: body.filename || `${name}.png`, dataUrl: body.dataUrl }, asset => {
        uploaded = true;
        const lookId = randomUUID();
        initialLooks = [{ ...asset, id: lookId, label: text(body.label, 80) || '初始立绘', category: 'avatar', x: 0, y: 0, zoom: 1 }];
        const mediaBindings = { ...(next.cube?.mediaBindings || {}), [binding(card)]: { ...initialLooks[0], lookId } };
        next.cube = { ...(next.cube || {}), mediaBindings };
      });
      if (!uploaded) return;
    }
    return finishCreate();
  }
  const actor = view(st).actors.find(a=>a.id===body.actorId);
  if (!actor) return fail('ACTOR_NOT_FOUND','找不到该角色',404);
  if (body.expectedRev !== actor.rev) return fail('STALE_GALLERY','已有新的修改，请刷新后再保存',409);
  const key = identity(actor);
  const record = {...library[key],rev:actor.rev+1};
  const save = () => {library[key]=record; ctx.setKv('oc_gallery_v1',library);};
  let next = st;
  if(body.op==='place'){
    const world=lifeWorld(st,rp);
    if(actor.archived||!body.projectId||body.epoch!==(ctx.getKv('rp_run_epoch')||'initial')||
      body.studioRev!==(st.studioRev||0)||Object.values(world.scenes).some(s=>s.occupants.includes(actor.id))){
      return fail('STALE_PLACEMENT','地点或人生已变化，请刷新。',409);
    }
    const placed=applyStudioAction(world,{op:'place_actor',actorId:actor.id,sceneId:body.sceneId});
    if(!placed.ok)return fail('INVALID_PLACE','地点已不存在');
    ctx.transaction(()=>commit(placed.state));
    return send(200,view({...placed.state,studioRev:(st.studioRev||0)+1}));
  }
  if (body.op === 'join' && actor.archived) {
    const card = {...createActorCard(record.base), independent:true,linkedOcId:null};
    next = {...st,actors:{...st.actors,[card.id]:card}};
    ctx.transaction(()=>{
      save();
      commit(next);
      if (ctx.db) {
        const merged = mergeTimelineEntries(card, preset);
        if (merged.length) syncActorMemoryEntries(ctx.db, card.id, merged, { replace: false, wrapTx: false });
      }
    });
  } else if (body.op === 'profile') {
    if (!body.profile || typeof body.profile !== 'object') return fail('PROFILE_REQUIRED','请填写档案');
    record.profile = {...actor.profile};
    for (const k of ['bio','appearance','voice','principles','notes']) {
      if (Object.hasOwn(body.profile,k)) record.profile[k] = text(body.profile[k],4000);
    }
    record.profileHistory = [actor.profile,...actor.profileHistory].slice(0,20);
    ctx.transaction(save);
  } else if (body.op === 'addLook') {
    if (!/^data:image\/(png|jpeg|webp|gif);base64,/.test(body.dataUrl)) return fail('IMAGE_REQUIRED','请选择支持的图片');
    const slot = slotOf(actor);
    uploadAsset(ctx,response,{slot,filename:body.filename,dataUrl:body.dataUrl},asset=>{
      record.looks = [...actor.looks,{...asset,id:randomUUID(),label:text(body.label,80)||'新外观',
        category:text(body.category,32)||'日常',x:clamp(body.x,-50,50,0),y:clamp(body.y,-50,50,0),zoom:clamp(body.zoom,0.5,2,1)}];
      save();
    });
    if (!record.looks) return;
  } else if (body.op === 'wear') {
    const look = actor.looks.find(l=>l.id===body.lookId);
    if (!look && body.lookId !== '') return fail('UNKNOWN_LOOK','该外观不存在');
    const mediaBindings = {...st.cube?.mediaBindings};
    const dest = binding(actor);
    const before = mediaBindings[dest];
    if (look) mediaBindings[dest] = {...look,lookId:look.id,original:before?.lookId ? before.original : before};
    else if (before?.lookId && before.original) mediaBindings[dest] = before.original;
    else if (before?.lookId) delete mediaBindings[dest];
    next = {...st,cube:{...st.cube,mediaBindings}};
    ctx.transaction(()=>{save();commit(next);});
  } else return fail('UNKNOWN_OP','操作不存在');
  return send(200,view(next));
}

// Single-owner helper for Module 09+10 asset adoption into an OC gallery actor (adds version, preserves original).
export function adoptAssetIntoGallery(ctx, {
  actorId, preset, projectId, expectedRev, asset, label = '采用素材', category = '日常',
  wear = true, commandId, epoch, requestFingerprintPayload = null,
}) {
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const activePreset = rp.preset || 'windblume';
  const activeProject = ctx.getKv('rp_projects_index')?.activeId || 'default';
  if (preset !== activePreset || projectId !== activeProject) {
    return { ok: false, status: 409, code: 'SCOPE_MISMATCH' };
  }
  if (typeof commandId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(commandId)) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND_ID' };
  }
  if (typeof epoch !== 'string' || !epoch.trim()) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND' };
  }
  const library = ctx.getKv('oc_gallery_v1') || {};
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  const world = lifeWorld(st, rp);
  const slotOf = a => ctx.portraitSlotFor(a.linkedOcId || `card:${a.id}`, rp);
  const identity = a => JSON.stringify([activePreset, slotOf(a)]);
  const binding = a => mediaKey(activePreset, slotOf(a), 'image', 'default');

  const actorCard = Object.values(world.actors || {}).find(a => a && a.id === actorId);
  if (!actorCard) return { ok: false, status: 404, code: 'ACTOR_NOT_FOUND' };
  const key = identity(actorCard);
  const currentRecord = library[key] || {
    base: { id: actorCard.id, name: actorCard.name }, preset: activePreset, rev: 0, looks: [], profile: {},
  };
  const currentRev = currentRecord.rev || 0;
  const cmdPayload = requestFingerprintPayload && typeof requestFingerprintPayload === 'object'
    ? { ...requestFingerprintPayload, commandId, projectId, epoch }
    : {
      op: 'adopt_gallery_asset', actorId, assetId: asset.assetId, url: asset.url,
      label: text(label, 80) || '采用素材', category: text(category, 32) || '日常',
      expectedRev, wear, commandId, projectId, epoch,
    };
  const command = checkTurn(ctx, projectId, cmdPayload, 'turn-receipt-v1');
  if (command?.error) {
    return { ok: false, status: command.error === 'INVALID_COMMAND_ID' ? 400 : 409, code: command.error };
  }
  if (command?.prior) {
    const saved = ctx.getKv(JSON.stringify(['turn-receipt-v1', projectId, command.prior.commandId]), null);
    const resp = saved?.response && typeof saved.response === 'object' ? saved.response : {};
    return {
      ok: true, status: 200, replayed: true, receipt: command.prior, actorId,
      rev: resp.rev ?? command.prior.turn, lookId: resp.lookId, assetUrl: resp.assetUrl ?? asset.url,
    };
  }
  if (currentRev !== expectedRev) {
    return { ok: false, status: 409, code: 'STALE_GALLERY', currentRev };
  }

  const lookId = randomUUID();
  const newLook = {
    assetId: asset.assetId,
    filename: asset.filename || asset.url,
    mime: asset.mime || 'image/png',
    url: asset.url,
    id: lookId,
    label: text(label, 80) || '采用素材',
    category: text(category, 32) || '日常',
    x: 0, y: 0, zoom: 1,
  };
  const nextRecord = { ...currentRecord, rev: currentRev + 1, looks: [...(currentRecord.looks || []), newLook] };
  let nextState = st;
  if (wear) {
    const mediaBindings = { ...(st.cube?.mediaBindings || {}) };
    const dest = binding(actorCard);
    const before = mediaBindings[dest];
    mediaBindings[dest] = { ...newLook, lookId, original: before?.lookId ? before.original : before };
    nextState = { ...st, cube: { ...(st.cube || {}), mediaBindings }, studioRev: (st.studioRev || 0) + 1 };
  }
  let receipt;
  ctx.transaction(() => {
    library[key] = nextRecord;
    ctx.setKv('oc_gallery_v1', library);
    if (wear) {
      const history = recordHistoryStep(ctx.getKv('unified_studio_history'), st, nextState, { label: 'gallery_adopt_asset' }).history;
      ctx.setKv('unified_studio_state', nextState);
      ctx.setKv('unified_studio_history', history);
    }
    if (command?.key) {
      receipt = persistReceipt(ctx, command, nextRecord.rev, {
        response: { actorId, rev: nextRecord.rev, lookId, assetUrl: asset.url },
      });
    }
  });
  return { ok: true, status: 200, replayed: false, actorId, rev: nextRecord.rev, lookId, assetUrl: asset.url, receipt };
}
