import { randomUUID } from 'node:crypto';
import { createActorCard } from '../../core/entity_cards.mjs';
import { applyStudioAction, createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { lifeWorld, lifeSnapshot } from '../../core/life.mjs';
import { mediaKey } from '../../core/subject_index.mjs';
import { recordHistoryStep } from '../../core/sharded_history.mjs';
import { uploadAsset } from './asset_routes.mjs';

const text = (v,n=2000) => typeof v === 'string' ? v.trim().slice(0,n) : '';
const clamp = (v,min,max,fallback) => Number.isFinite(v) ? Math.max(min,Math.min(max,v)) : fallback;
export async function handleGallery({method,request,response,ctx}) {
  const send = (status,data) => ctx.sendJson(response,status,data);
  const fail = (code,message,status=400) => send(status,{ok:false,code,message});
  if (!['GET','POST'].includes(method)) return fail('METHOD','只支持读取或保存',405);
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
    const snap = lifeSnapshot(world,rp,ctx.getKv('world_sim_plus_state'));
    const places=Object.values(world.scenes).map(({id,name})=>({id,name}));
    const actors = snap.actors.map(a => {
      const record = library[identity(a)] || {};
      const active = state.cube?.mediaBindings?.[binding(a)];
      const portrait = active?.url || ctx.getAssetSlots()[slotOf(a)]?.url || '';
      return {...a,profile:record.profile || {},looks:record.looks || [],rev:record.rev || 0,
        originalPortrait:active?.original?.url || (!active?.lookId && portrait) || ctx.getAssetSlots()[slotOf(a)]?.url || '',
        portrait,activeLookId:active?.lookId || '',profileHistory:record.profileHistory || []};
    });
    const present = new Set(actors.map(a=>a.id));
    for (const entry of Object.values(library)) {
      if (!entry.base || entry.preset !== preset || present.has(entry.base.id)) continue;
      actors.push({...entry.base,archived:true,location:'尚未入场',profile:entry.profile || {},looks:entry.looks || [],
        activeLookId:'',portrait:entry.looks?.[0]?.url || '',rev:entry.rev});
    }
    const clock=ctx.getKv('life_clock')||{enabled:false,intervalMs:30000};
    return {...snap,actors,places,clock,studioRev:ctx.getKv('unified_studio_state')?.studioRev||0,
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
    const card = {...createActorCard({id,name}),independent:true,linkedOcId:null};
    const next = {...st,actors:{...st.actors,[id]:card}};
    ctx.transaction(()=>{
      library[identity(card)] = {base:{id,name},preset,rev:0};
      ctx.setKv('oc_gallery_v1',library);
      commit(next);
    });
    return send(200,{...view(next),createdId:id});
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
    ctx.transaction(()=>{save();commit(next);});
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
