import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction,lifeSnapshot} from '../src/core/life.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

const initial=()=>lifeWorld(createEmptyStudioState(),createRpWorldState());
const step=s=>lifeAction(s,{op:'step'}).state;
const share=(s,interactionId)=>lifeAction(s,{op:'interact',actorId:'venti',interactionId}).state;
const plan=(s,action)=>lifeAction(s,{op:'plan',actorId:'venti',action}).state;
const move=(s,sceneId)=>applyStudioAction(s,{op:'place_actor',actorId:'venti',sceneId}).state;
const answer=(s,inviteId,accept)=>lifeAction(s,{op:'answerInvite',actorId:'venti',inviteId,accept});
const life=s=>s.actors.venti.life;
const stock=(s,key)=>Object.entries(s.actors.venti.dynamics.stocks).find(([id])=>id.endsWith(`.${key}`))[1].value;
const invited=interactionId=>step(share(initial(),interactionId));

test('the next idle step turns a shared activity into an open invitation without pre-paid gains',()=>{
  const shared=share(initial(),'train_skill');
  const one=step(shared);
  const invitation=life(one).invitation;
  assert.notEqual(life(shared).invitation?.status,'open');
  assert.equal(invitation.interactionId,'train_skill');
  assert.equal(invitation.status,'open');
  assert.ok(invitation.id);
  assert.notEqual(life(one).activity,'专项培养训练');
  const control=structuredClone(shared);
  delete life(control).sharedActivity;
  const routine=step(control);
  assert.equal(life(one).practice,life(routine).practice);
  assert.deepEqual(one.actors.venti.dynamics,routine.actors.venti.dynamics);
  assert.match(life(one).log.at(-1).text,/邀请你一起专项培养训练/);
  assert.deepEqual(one.actors.venti.relations,shared.actors.venti.relations);
  const answered=answer(one,invitation.id,true);
  assert.equal(answered.ok,true);
  const accepted=answered.state;
  assert.equal(life(accepted).invitation.status,'accepted');
  assert.equal(life(accepted).invitation.id,invitation.id);
  const plain=structuredClone(one);
  delete plain.actors.venti.life.invitation;
  const viaShare=share(plain,'train_skill');
  for(const key of ['fatigue','resolve','control','dignity']) assert.equal(stock(accepted,key),stock(viaShare,key));
  assert.deepEqual(accepted.actors.venti.relations,viaShare.actors.venti.relations);
  assert.equal(life(accepted).practice,life(viaShare).practice);
  const view=lifeSnapshot(accepted,createRpWorldState()).actors.find(a=>a.id==='venti');
  assert.equal(view.practice,life(accepted).practice);
  assert.equal(view.fatigue,stock(accepted,'fatigue'));
});
test('declining a quiet invitation costs nothing and is not issued again',()=>{
  const one=invited('tend_quiet');
  const invitation=life(one).invitation;
  assert.equal(invitation.interactionId,'tend_quiet');
  assert.equal(invitation.status,'open');
  const refused=answer(one,invitation.id,false);
  assert.equal(refused.ok,true);
  const declined=refused.state;
  assert.equal(life(declined).invitation.status,'declined');
  assert.equal(life(declined).activity,life(one).activity);
  assert.equal(life(declined).practice,life(one).practice);
  assert.deepEqual(declined.actors.venti.relations,one.actors.venti.relations);
  for(const key of ['safety','arousal','fatigue','belonging']) assert.equal(stock(declined,key),stock(one,key));
  const later=step(step(declined));
  assert.notEqual(life(later).invitation?.status,'open');
});
test('a consumed invitation id cannot be replayed or reused',()=>{
  const one=invited('train_skill');
  const invitation=life(one).invitation;
  const accepted=answer(one,invitation.id,true).state;
  assert.equal(answer(accepted,invitation.id,true).ok,false);
  assert.equal(answer(accepted,invitation.id,false).ok,false);
  const declined=answer(one,invitation.id,false).state;
  assert.equal(answer(declined,invitation.id,true).ok,false);
  assert.equal(answer(one,'inv_other',true).ok,false);
  const again=step(share(accepted,'train_skill'));
  assert.notEqual(life(again).invitation?.id,invitation.id);
});
test('the invitation chain survives a JSON round trip',()=>{
  const shared=JSON.parse(JSON.stringify(share(initial(),'tend_quiet')));
  const one=step(shared);
  const invitation=life(one).invitation;
  assert.equal(invitation.status,'open');
  assert.equal(invitation.interactionId,'tend_quiet');
  const restored=JSON.parse(JSON.stringify(one));
  assert.equal(life(restored).invitation.id,invitation.id);
  assert.equal(life(restored).invitation.status,'open');
  const live=answer(one,invitation.id,true),cold=answer(restored,invitation.id,true);
  assert.equal(cold.ok,true);
  assert.equal(life(cold.state).invitation.status,'accepted');
  assert.equal(stock(cold.state,'safety'),stock(live.state,'safety'));
  assert.equal(stock(cold.state,'fatigue'),stock(live.state,'fatigue'));
  assert.equal(answer(cold.state,invitation.id,true).ok,false);
});
test('an invitation cannot be accepted after the actor moves away',()=>{
  const one=invited('tend_quiet');
  const invitation=life(one).invitation;
  const away=move(one,'floral_whisper');
  assert.deepEqual(life(away).invitation,invitation);
  const refused=answer(away,invitation.id,true);
  assert.equal(refused.ok,false);
  const stayed=refused.ok?refused.state:away;
  assert.notEqual(life(stayed).invitation?.status,'accepted');
  assert.equal(stock(stayed,'safety'),stock(one,'safety'));
  assert.equal(stock(stayed,'fatigue'),stock(one,'fatigue'));
});
test('a scheduled training step defers the invitation to the next idle step',()=>{
  const busy=step(plan(share(initial(),'tend_quiet'),'train'));
  assert.match(life(busy).activity,/练习/);
  assert.notEqual(life(busy).invitation?.status,'open');
  const one=step(busy);
  assert.equal(life(one).invitation.status,'open');
  assert.equal(life(one).invitation.interactionId,'tend_quiet');
});
test('answering over HTTP needs the current revision and epoch, reload keeps the invite for one accept',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {createMondstadtRpgServer}=await import('../src/ui/mondstadt_rpg_server.mjs');
  const dir=mkdtempSync(join(tmpdir(),'p1-invite-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await r.json();assert.equal(r.status,status,result.code);
    if(path==='life' && r.ok){
      result.studioRev=Number(r.headers.get('X-P1-Life-Revision'));
      result.epoch=r.headers.get('X-P1-Life-Epoch');
    }
    return result;
  }
  const venti=view=>view.actors.find(a=>a.id==='venti');
  await api('life',{op:'interact',actorId:'venti',interactionId:'tend_quiet'});
  const opened=await api('life',{op:'step'});
  const invitation=venti(opened).invitation;
  assert.equal(invitation.status,'open');
  assert.ok(invitation.id);
  assert.ok(Number.isInteger(opened.studioRev));
  assert.ok(opened.epoch);
  const oldEpoch=opened.epoch,{projectId,preset}=opened;
  await api('rp/save-slot',{slot:1});
  await api('rp/load-slot',{slot:1});
  const loaded=await api('life');
  assert.equal(venti(loaded).invitation.id,invitation.id);
  assert.equal(venti(loaded).invitation.status,'open');
  assert.notEqual(loaded.epoch,oldEpoch);
  const answer={op:'answerInvite',actorId:'venti',inviteId:invitation.id,accept:true,projectId,preset};
  const stale=await api('life',{...answer,expectedRev:loaded.studioRev,epoch:oldEpoch},409);
  assert.equal(stale.code,'STALE_INVITATION');
  const kept=await api('life');
  assert.equal(venti(kept).invitation.status,'open');
  assert.equal(venti(kept).activity,venti(loaded).activity);
  const accepted=await api('life',{...answer,expectedRev:kept.studioRev,epoch:kept.epoch});
  assert.equal(venti(accepted).invitation.status,'accepted');
  assert.equal(venti(accepted).activity,'安静陪坐');
  const replay=await api('life',{...answer,expectedRev:accepted.studioRev,epoch:accepted.epoch},409);
  assert.equal(replay.code,'STALE_INVITATION');
});
