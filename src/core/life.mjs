import { createActorCard, createSceneCard, interactWithActor, SOLO_INTERACTION_CATALOG } from './entity_cards.mjs';
import { injectPulse, stepTimescale } from './timescale_engine.mjs';
import {advanceSignals} from './scene_signals.mjs';
import { lifeScope } from './life_scope.mjs';
import { matchIdentity } from './actor_identity.mjs';
import { resolveDuty, reviewDuty } from './world_norms.mjs';

function dutyActor(card,context) {
  if (!context?.rp || (context.rp.preset || 'windblume')!=='windblume') return null;
  const people=Object.keys(context.rp.relationships || {}).map(id=>({id}));
  const person=matchIdentity(card,context.cards,people,{requireId:true});
  if(!person)return null;
  const matches=context.cards.filter(c=>matchIdentity(c,context.cards,people,{requireId:true})?.id===person.id);
  return matches.length===1 ? `act_${person.id}` : null;
}
function patrolSource(card,context) {
  return resolveDuty(context.sim,dutyActor(card,context),'巡防');
}
function sameDuty(current,prior){
  return current && prior && ['actorId','edge','institution','action'].every(k=>current[k]===prior[k]);
}
import { runCubeRuntimeTick } from './cube_runtime.mjs';
import { tickSceneBackground } from './entity_cards.mjs';
import { companionIdentity, companionView, DEFAULT_LOCATIONS } from './rp_engine.mjs';
import { DSMP_LOCATIONS } from './presets.mjs';

const jobs = {
  rest: ['休息', -17, -5, 0], train: ['练习', 12, 3, 2], work: ['工作', 8, 1, 1], observe: ['留意周围', 2, -2, 0],
};
const routines = [
  [/吟游|诗人/, ['train','work','observe','rest'], '试着把街头的见闻编进歌里', '在喷泉旁练习换弦'],
  [/花店/, ['work','observe','work','rest'], '剪去枯叶，给明天的订单扎花束', '练习新的花束配色'],
  [/侦察|守望/, ['observe','train','work','rest'], '核对巡逻路线，标下异常的足迹', '练习辨认远处的动静'],
  [/团长|骑士/, ['work','train','observe','rest'], '核对巡夜报告，安排下一班岗哨', '练习剑术'],
  [/酒馆/, ['rest','work','observe','work'], '清点酒窖存货，整理柜台', '调试新饮品'],
  [/战士/, ['train','rest','work','observe'], '检查装备的磨损', '练习格挡'],
];
const stock = (card, k) => card?.dynamics.stocks[`${card.id}.${k}`]?.value ?? 0;
const change = (dyn, id, key, delta) => injectPulse(dyn, {stockId:`${id}.${key}`,delta,reason:'daily_life'}).state;
const mark = (actor, tick, text, patch = {}) => ({ ...actor, life: { ...actor.life, ...patch,
  log: [...(actor.life?.log || []), { tick, text }].slice(-24) } });
export function lifeWorld(st, rp) {
  const preset = rp.preset || 'windblume';
  const locations = preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
  const people = Object.entries(rp.relationships || {}).map(([id,n]) => ({...n,id}));
  const actors = { ...st.actors }, scenes = { ...st.scenes };
  const existing = Object.values(actors);
  for (const a of existing) if (a.lifePreset && a.lifePreset !== preset) delete actors[a.id];
  for (const sc of Object.values(scenes)) if (sc.lifePreset && sc.lifePreset !== preset) delete scenes[sc.id];
  const cards = Object.values(actors);
  for (const n of people) {
    if (cards.some(a => matchIdentity(a,cards,people)?.id === n.id)) continue;
    const loc = locations.find(l => l.id === n.location);
    const at = scenes[n.location] || Object.values(scenes).find(s => loc && s.name === loc.name);
    const sc = at || { ...createSceneCard({id:n.location, name:loc?.name || n.location}), lifePreset:preset };
    if (actors[n.id]) continue;
    actors[n.id] = { ...createActorCard({id:n.id,name:n.name,archetype:n.role}), lifePreset:preset };
    scenes[sc.id] = { ...sc, occupants: [...new Set([...sc.occupants, n.id])] };
  }
  return { ...st, actors, scenes, preset };
}

export function waitingFor(s) {
  if (s.activeGamelet && !s.activeGamelet.settled) return `等待你的选择 · ${s.activeGamelet.title}`;
  if (s.pendingGamelets?.length) return '有尚未处理的博弈';
  return '';
}

function requestView(request, scene, scenes) {
  if (request?.status !== 'pending') return request || null;
  const destination = scenes[request.sceneId];
  const delay = !destination ? '原地点已不存在，可以取消委托。'
    : scene?.id !== request.sceneId ? `已离开${destination.name}，返回后继续打听。` : '';
  return { ...request, delay };
}

function lifePriority(card, scene) {
  const request = card.life?.request;
  return {
    tired:stock(card,'fatigue') >= 65,
    investigate:!!scene && request?.status === 'pending' && request.sceneId === scene.id,
  };
}

export function trainingStatus(state, card, scene, scope=lifeScope(state)) {
  const { tired, investigate } = lifePriority(card,scene);
  const waiting = scope.open.includes(scene?.id)?'':waitingFor(state);
  const delay = waiting || (!scene ? '等待入场' : tired ? '先休息，恢复体力后再练' : investigate ? '先完成当前地点的委托'
    : card.life?.dutyPlan ? '巡防安排处理后再练' : '');
  const planned = card.life?.plan === 'train';
  return { planned, ready:!delay, delay, detail:`${planned ? '已安排' : '可安排'} · ${delay || '下一刻训练'}` };
}

function attendanceDelay(state,actor,scene){
  if(!scene || scene.id!==actor.life.invitation.sceneId)return '等对方回到约定地点';
  if(waitingFor(state))return '等待当前活动结束';
  return lifePriority(actor,scene).tired?'等对方恢复体力':'';
}

export function lifeSnapshot(s, rp, sim) {
  const people = Object.entries(rp.relationships || {}).map(([id,n]) => ({...n,id}));
  const cards = Object.values(s.actors);
  const scope=lifeScope(s);
  let companionId = '';
  const actors = cards.map(a => {
    const n = matchIdentity(a, cards, people);
    if (n && n.id === companionIdentity(rp)) companionId = a.id;
    const scene = Object.values(s.scenes).find(sc => sc.occupants.includes(a.id));
    return { id:a.id, name:a.name, role:a.archetype || n?.role || '', location:scene?.name || '尚未入场',
      activity:a.life?.activity || '自由活动', reason:a.life?.reason || '还没有安排', plan:a.life?.plan || 'auto',
      practice:a.life?.practice || 0, lifeLog:a.life?.log || [], fatigue:stock(a,'fatigue'), safety:stock(a,'safety'),
      arousal:stock(a,'arousal'), relations:{ player:a.relations.player }, linkedOcId:n?.id || null, skills:a.skills,
      training:trainingStatus(s,a,scene,scope), request:requestView(a.life?.request,scene,s.scenes),
      localScene:scope.open.includes(scene?.id)?scene.id:null, localSteps:a.life?.localSteps || 0,
      localReason:waitingFor(s) ? scope.reasons[scene?.id] || (scene?'可单独推进':'尚未入场') : '',
      notice:a.life?.notice || null, invitation:a.life?.invitation || null,decision:a.life?.decision || null,
      inviteDelay:a.life?.invitation?.status==='booked'?attendanceDelay(s,a,scene):'',
      duty:patrolSource(a,{cards,rp,sim}), dutyPlan:a.life?.dutyPlan || null, dutyResult:a.life?.dutyResult || null,
      memories: n ? companionView({...rp, companion:n.name}).history
        .filter(h => h.witness === n.id && h.role === 'narrator' && !h.obsolete)
        .slice(-6).map(h => ({turn:h.turn, text:h.content})) : [] };
  });
  return { ok:true, actors, companionId, tick:s.tick, lifeTick:s.lifeTick??s.tick, turn:rp.turn??0, waiting:waitingFor(s),
    preset:rp.preset || 'windblume', personal:true, canCancel:true };
}

export function lifeAction(state, body, context={}) {
  const source=card=>patrolSource(card,{...context,cards:Object.values(state.actors)});
  const { op, actorId, action, interactionId } = body;
  const a = state.actors[actorId];
  const local=op==='localStep';
  if(local){
    const scope=lifeScope(state);
    if(!scope.open.includes(body.sceneId) || !state.scenes[body.sceneId].occupants.includes(actorId)){
      return {ok:false,code:'LOCAL_STEP_BLOCKED'};
    }
  }
  if (op !== 'step' && !local) {
    if (!a?.dynamics) return {ok:false,code:'UNKNOWN_ACTOR'};
    if (op === 'scheduleDuty' || op === 'cancelDuty') {
      const pending=a.life?.dutyPlan;
      const duty=source(a);
      if(op==='scheduleDuty' && (pending || !sameDuty(duty,body.source))) return {ok:false,code:'STALE_DUTY'};
      if(op==='cancelDuty' && !pending)return {ok:false,code:'NO_DUTY'};
      const schedule=op==='scheduleDuty';
      const next=mark(a,state.tick,schedule?`安排巡防 · ${duty.label}`:'已取消巡防安排',{
        dutyPlan:schedule?duty:null,dutyResult:schedule?null:{...pending,status:'cancelled',tick:state.tick},
      });
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
    }
    if (op === 'cancel') {
      const current = a.life?.request;
      if (current?.status !== 'pending') return {ok:false,code:'NO_PENDING_REQUEST'};
      const request = {...current,status:'cancelled',finished:state.tick,report:'这件事已取消。'};
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:mark(a,state.tick,'已取消打听消息的委托',{request})}}};
    }
    if (op === 'talk' || op === 'request') {
      const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
      const question = String(body.note || '').trim().slice(0,160) || '最近在忙什么？';
      let request = a.life?.request;
      let reply;
      if (op === 'request') {
        if (!scene) return {ok:false,code:'NOT_PLACED'};
        if (request?.status === 'pending') return {ok:false,code:'ALREADY_REQUESTED'};
        request = {status:'pending',sceneId:scene.id,started:state.tick};
        reply = `我会留意${scene.name}的动静，有结果就告诉你。`;
      } else if (/委托|消息|调查|打听/.test(question) && request) {
        reply = request.report || requestView(request,scene,state.scenes).delay || '我还没弄清楚，等有把握再告诉你。';
      } else if (/累|休息|身体/.test(question)) {
        reply = stock(a,'fatigue') >= 45 ? '今天有点累，想找个地方歇一会儿。' : '我还有精神，要不要一起走走？';
      } else reply = `${scene ? `我在${scene.name}。` : ''}${a.life?.activity ? `刚才在${a.life.activity}。` : '正好有空，陪我坐坐吧。'}`;
      const text = op === 'request' ? '请帮我打听当地动静。' : question;
      const next = mark(a,state.tick,`你：${text}\n${a.name}：${reply}`,{request});
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
    }
    if (op === 'plan' && (action === 'auto' || Object.hasOwn(jobs,action))) {
      const next = { ...a, life: { ...a.life, plan:action, reason:action === 'auto' ? '自己安排' : `下一拍：${jobs[action][0]}` } };
      return { ok:true,state:{...state,actors:{...state.actors,[a.id]:next}} };
    }
    const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
    const inv=a.life?.invitation;
    const now=state.lifeTick??state.tick;
    const later=op==='planTogether';
    if(later){
      const allowed=action==='book'?inv?.status==='open':inv?.status==='booked'&&['postpone','cancel','attend'].includes(action);
      if(!allowed || !inv?.id || inv.id!==body.inviteId)return {ok:false,code:'STALE_INVITATION'};
      if(action!=='attend'){
        const nextPlan={...inv,actorId:a.id,partnerId:'player',status:'booked'};
        if(action==='cancel')Object.assign(nextPlan,{status:'cancelled',answered:state.tick});
        else if(action==='book')Object.assign(nextPlan,{due:now+1,agreed:now});
        else Object.assign(nextPlan,{due:Math.max(now,inv.due)+1,rescheduled:true});
        const detail=action==='cancel'?'取消约定':`${action==='book'?'约好':'改期到'}生活第 ${nextPlan.due} 步`;
        const next=mark(a,state.tick,`${detail} · ${inv.label}`,{invitation:nextPlan});
        return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
      }
      if(!Number.isSafeInteger(inv.due)||now<inv.due || inv.actorId!==a.id || inv.partnerId!=='player'){
        return {ok:false,code:'INVITE_UNAVAILABLE'};
      }
    }
    const answering=op==='answerInvite'||later;
    if(answering){
      if(!later && (inv?.status!=='open'||inv.id!==body.inviteId||typeof body.accept!=='boolean')){
        return {ok:false,code:'STALE_INVITATION'};
      }
      if(!later && !body.accept){
        const next=mark(a,state.tick,`你婉拒了${inv.label}的邀请`,{invitation:{...inv,status:'declined',answered:state.tick}});
        return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
      }
      if(attendanceDelay(state,a,scene))return {ok:false,code:'INVITE_UNAVAILABLE'};
    }
    const activityId=answering?inv.interactionId:interactionId;
    if((!answering && op!=='interact')||!Object.hasOwn(SOLO_INTERACTION_CATALOG,activityId))return {ok:false,code:'INVALID_LIFE_ACTION'};
    const note = answering?'':String(body.note || '').trim().slice(0,160);
    const publish=body.publishNote===true && Boolean(scene && note);
    const result = interactWithActor(a,activityId,{scene,note:publish?note:''});
    const label = SOLO_INTERACTION_CATALOG[activityId].label;
    const practice = (a.life?.practice || 0) + (activityId === 'train_skill' ? 2 : 0);
    const patch={activity:label,practice,reason:'与你一起'};
    if(answering)patch.invitation={...inv,status:'accepted',answered:state.tick};
    else if(scene && !['open','booked'].includes(inv?.status) && ['tend_quiet','train_skill'].includes(activityId)){
      patch.sharedActivity={sceneId:scene.id,interactionId:activityId,label,tick:state.tick};
    }
    const memo=note ? ` · ${publish?'现场可见':'仅记手记'} · ${note}` : '';
    const next = mark(result.actor,state.tick,`${answering?'接受邀请 · ':''}${label}${memo}`,patch);
    return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next},
      scenes:result.scene ? {...state.scenes,[scene.id]:result.scene} : state.scenes}};
  }
  if (!local && waitingFor(state)) return {ok:false,code:'AWAIT_PLAYER'};
  const tick = state.tick + Number(!local);
  const lifeTick = (state.lifeTick ?? state.tick) + Number(!local);
  const {cube,arrivals}=local?{cube:state.cube,arrivals:new Map()}:advanceSignals(state);
  const actors = {...state.actors};
  const scenes = {...state.scenes};
  for (const sc of Object.values(scenes)) {
    if(local && sc.id!==body.sceneId)continue;
    let dyn = sc.dynamics;
    const messages=arrivals.get(sc.id) || [];
    const alert = messages.length>0 || stock(sc,'alertLevel') >= 60 || stock(sc,'noise') >= 65;
    for (const id of sc.occupants) {
      const card = actors[id];
      if (!card || (!local && card.life?.lastTick === tick)) continue;
      const localSteps=(card.life?.localSteps || 0)+Number(local);
      let request = card.life?.request;
      const { tired, investigate } = lifePriority(card,sc);
      const pending=card.life?.dutyPlan;
      const review=pending && reviewDuty(context.sim,dutyActor(card,{...context,cards:Object.values(state.actors)}),pending);
      const patrol=review==='valid' && pending.action==='巡防' && !tired && !investigate;
      const plan = investigate ? 'observe' : patrol ? 'work' : card.life?.plan || 'auto';
      const routine = routines.find(([pattern]) => pattern.test(card.archetype));
      const schedule = routine?.[1] || ['work','train','observe','rest'];
      const prior=card.life?.notice;
      const revisit=!local && !tired && plan==='auto' && !alert && prior?.responded===false &&
        state.cube?.signalHistory?.some(m=>m.id===prior.signalId && m.kind==='warning' && m.to===sc.id &&
          m.preset===state.preset && m.received===prior.received && m.received<=state.tick && m.from===prior.from);
      const routineJob=schedule[(lifeTick + localSteps - 1) % schedule.length];
      const job = tired ? 'rest' : plan !== 'auto' ? plan : (alert || revisit) ? 'observe' : routineJob;
      const reason = tired ? '体力不足，先缓一缓' : plan !== 'auto' ? '照你的安排'
        : messages.length ? '收到异地预警，查看现场' : alert ? '周围动静引起注意'
          : revisit ? '主动核实先前收到的预警' : '按自己的节奏';
      const [label, fatigue, tension, gain] = jobs[job];
      let d = change(card.dynamics,id,'fatigue',fatigue);
      d = change(d,id,'arousal',tension);
      if (gain) d = change(d,id,'control',gain);
      if (job === 'work' || job === 'train') dyn = change(dyn,sc.id,'noise',job === 'train' ? 5 : 2);
      const practice = (card.life?.practice || 0) + gain;
      const activity = patrol ? '巡防' : job === 'work' ? routine?.[2] || '整理手边的事务'
        : job === 'train' && routine ? `${label} · ${routine[3]}` : label;
      let entry = `${sc.name} · ${activity}，${reason}`;
      if (investigate && !tired) {
        const detail = alert ? '附近很吵，谈话听不清楚' : stock(sc,'rumor') > 40 ? '附近流言很多，还需核实' : '没有发现明显异常';
        request = { ...request, status:'done', finished:tick, report:`我在${sc.name}看过了。${detail}。` };
        entry = `委托回报 · ${request.report}`;
      }
      const dutyPatch={};
      const shared=card.life?.sharedActivity;
      if(shared && shared.sceneId===sc.id && !local && !tired && !alert && !revisit && !pending && plan==='auto' &&
          request?.status!=='pending' && !['open','booked'].includes(card.life?.invitation?.status)){
        const inviteId=JSON.stringify([id,sc.id,shared.tick,shared.interactionId,tick]);
        dutyPatch.invitation={...shared,id:inviteId,status:'open',offered:tick};
        dutyPatch.sharedActivity=null;
        entry+=` · 邀请你一起${shared.label}`;
      }
      if(revisit)dutyPatch.notice={...prior,responded:true,checkedAt:lifeTick};
      if(messages.length){
        const {source,from,received,id:signalId}=messages.at(-1);
        dutyPatch.notice={source,from,received,lifeReceived:lifeTick,signalId,responded:job==='observe' && plan==='auto'};
        entry+=` · 预警来自${messages.map(m=>m.source).join('、')}`;
      }
      if (pending && (patrol || review==='withdrawn')) {
        dutyPatch.dutyPlan=null;
        dutyPatch.dutyResult={...pending,status:patrol?'done':'withdrawn',tick,sceneId:sc.id};
        entry+=patrol?` · 已完成巡防（${pending.label}）`:' · 巡防依据已失效，取消原安排';
      } else if(pending && review!=='valid') {
        dutyPatch.dutyPlan={...pending,review};
        entry+=' · 巡防依据待核实，保留安排';
      } else if(pending) {
        dutyPatch.dutyPlan={...pending,review:'valid'};
        entry+=tired?' · 巡防等体力恢复':' · 巡防等委托完成';
      }
      // Snapshot the scheduling evidence, without attributing an inner motive to the actor.
      const selected=tired?'rest':investigate?'request':patrol?'duty':plan!=='auto'?'plan':alert||revisit?'alert':'routine';
      const duty=!pending?'none':patrol?'done':review==='withdrawn'?'withdrawn':review==='valid'?'deferred':'review';
      dutyPatch.decision={selected,duty,request:request?.status||'none',lifeTick,localSteps,
        institution:pending?.institution||null,recognition:'unknown'};
      if(local)entry=`本地第 ${localSteps} 步 · ${entry}`;
      actors[id] = mark({...card,dynamics:stepTimescale(d,1).state},tick,entry,
        {activity,reason,practice,request,lastTick:local?card.life?.lastTick:tick,localSteps,...dutyPatch,
          plan:tired || investigate || patrol ? card.life?.plan || 'auto' : 'auto'});
    }
    scenes[sc.id] = tickSceneBackground({...sc,dynamics:dyn},1);
  }
  if(local)return {ok:true,state:{...state,actors,scenes}};
  const rt = runCubeRuntimeTick({...state,cube,tick,lifeTick,actors,scenes,
    activeActorId:'__unbound_actor__',activeSceneId:'__unbound_scene__'});
  return {ok:true,state:{...rt.state,activeActorId:state.activeActorId,activeSceneId:state.activeSceneId}};
}
