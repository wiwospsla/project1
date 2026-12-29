import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction,lifeSnapshot} from '../src/core/life.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

const initial=()=>lifeWorld(createEmptyStudioState(),createRpWorldState());
const step=s=>lifeAction(s,{op:'step'}).state;
const life=s=>s.actors.venti.life;
const now=s=>s.lifeTick??s.tick;
const stock=(s,key)=>Object.entries(s.actors.venti.dynamics.stocks).find(([id])=>id.endsWith(`.${key}`))[1].value;
const share=(s,interactionId)=>lifeAction(s,{op:'interact',actorId:'venti',interactionId}).state;
const plan=(s,inviteId,action,actorId='venti')=>lifeAction(s,{op:'planTogether',actorId,inviteId,action});
const opened=interactionId=>step(share(initial(),interactionId));
const advance=(s,to)=>{let t=s;while(now(t)<to)t=step(t);return t;};
const view=s=>lifeSnapshot(s,createRpWorldState()).actors.find(a=>a.id==='venti');
const away=s=>applyStudioAction(s,{op:'place_actor',actorId:'venti',sceneId:'floral_whisper'}).state;
const arranged=interactionId=>{
  const one=opened(interactionId),inv=life(one).invitation;
  return {one,inv,at:plan(one,inv.id,'book').state};
};

test('booking an open invitation pins the due step one life tick ahead and costs nothing',()=>{
  const one=opened('train_skill');
  const invitation=life(one).invitation;
  assert.equal(invitation.status,'open');
  const booked=plan(one,invitation.id,'book');
  assert.equal(booked.ok,true);
  const at=booked.state,plan0=life(at).invitation;
  assert.equal(plan0.status,'booked');
  assert.equal(plan0.id,invitation.id);
  assert.equal(plan0.interactionId,'train_skill');
  assert.equal(plan0.due,now(one)+1);
  assert.equal(plan0.agreed,now(one));
  assert.equal(now(at),now(one));
  assert.equal(at.tick,one.tick);
  assert.equal(life(at).activity,life(one).activity);
  assert.equal(life(at).practice,life(one).practice);
  assert.deepEqual(at.actors.venti.dynamics,one.actors.venti.dynamics);
  assert.deepEqual(at.actors.venti.relations,one.actors.venti.relations);
  assert.match(life(at).log.at(-1).text,new RegExp(`约好生活第 ${plan0.due} 步`));
  assert.deepEqual(booked.state.actors.amber,one.actors.amber);
  assert.equal(view(at).invitation.status,'booked');
});

test('postponing a booked plan moves the due one step past the later of plan and now',()=>{
  const {inv,at}=arranged('train_skill');
  const first=plan(at,inv.id,'postpone');
  assert.equal(first.ok,true);
  const moved=life(first.state).invitation;
  assert.equal(moved.status,'booked');
  assert.equal(moved.rescheduled,true);
  assert.equal(moved.due,Math.max(life(at).invitation.due,now(at))+1);
  assert.deepEqual(first.state.actors.venti.dynamics,at.actors.venti.dynamics);
  assert.match(life(first.state).log.at(-1).text,new RegExp(`改期到生活第 ${moved.due} 步`));
  const late=advance(first.state,moved.due+1);
  const second=plan(late,inv.id,'postpone');
  assert.equal(second.ok,true);
  const shifted=life(second.state).invitation;
  assert.equal(shifted.due,now(late)+1);
  assert.ok(shifted.due>moved.due);
  assert.equal(shifted.id,inv.id);
});

test('cancelling a booked plan closes it without running the interaction',()=>{
  const {inv,at}=arranged('train_skill');
  const cancelled=plan(at,inv.id,'cancel');
  assert.equal(cancelled.ok,true);
  const closed=life(cancelled.state).invitation;
  assert.equal(closed.status,'cancelled');
  assert.equal(closed.answered,at.tick);
  assert.equal(closed.id,inv.id);
  assert.equal(life(cancelled.state).activity,life(at).activity);
  assert.equal(life(cancelled.state).practice,life(at).practice);
  assert.deepEqual(cancelled.state.actors.venti.dynamics,at.actors.venti.dynamics);
  assert.deepEqual(cancelled.state.actors.venti.relations,at.actors.venti.relations);
  for(const action of ['book','postpone','cancel','attend']) assert.equal(plan(cancelled.state,inv.id,action).ok,false);
  const later=step(step(cancelled.state));
  assert.equal(life(later).invitation.status,'cancelled');
  const fresh=life(later).log.filter(entry=>entry.tick>at.tick).map(entry=>entry.text);
  assert.equal(fresh.some(text=>/邀请你一起/.test(text)),false);
});

test('attending after the due step runs the invited interaction exactly once',()=>{
  const {inv,at}=arranged('train_skill');
  const due=advance(at,life(at).invitation.due);
  assert.equal(life(due).invitation.status,'booked');
  const attended=plan(due,inv.id,'attend');
  assert.equal(attended.ok,true);
  const accepted=attended.state;
  assert.equal(life(accepted).invitation.status,'accepted');
  assert.equal(life(accepted).invitation.id,inv.id);
  assert.equal(life(accepted).invitation.answered,due.tick);
  assert.equal(life(accepted).activity,'专项培养训练');
  assert.equal(life(accepted).practice,life(due).practice+2);
  const control=structuredClone(due);
  delete control.actors.venti.life.invitation;
  const direct=share(control,'train_skill');
  assert.deepEqual(accepted.actors.venti.dynamics,direct.actors.venti.dynamics);
  assert.deepEqual(accepted.actors.venti.relations,direct.actors.venti.relations);
  assert.equal(life(accepted).practice,life(direct).practice);
  assert.equal(stock(accepted,'fatigue'),stock(direct,'fatigue'));
  assert.equal(plan(accepted,inv.id,'attend').ok,false);
  assert.equal(life(accepted).practice,life(due).practice+2);
});

test('no step settles a booked plan and a booked plan blocks a second invitation',()=>{
  const {inv,at}=arranged('tend_quiet');
  let t=at;
  for(let i=0;i<3;i++) t=step(t);
  assert.ok(now(t)>life(t).invitation.due);
  assert.deepEqual(life(t).invitation,life(at).invitation);
  assert.notEqual(life(t).activity,'安静陪坐');
  const texts=life(t).log.filter(entry=>entry.tick>at.tick).map(entry=>entry.text);
  assert.equal(texts.some(text=>/邀请你一起/.test(text)),false);
  assert.equal(texts.some(text=>/安静陪坐/.test(text)),false);
  const shared=share(t,'tend_quiet');
  assert.equal(life(shared).sharedActivity??null,null);
  assert.deepEqual(life(shared).invitation,life(at).invitation);
  const after=step(shared);
  assert.equal(life(after).invitation.status,'booked');
  assert.equal(life(after).invitation.id,inv.id);
  assert.equal(life(after).log.at(-1).text.includes('邀请你一起'),false);
});

test('a booked plan survives a JSON round trip and still waits for an explicit attend',()=>{
  const {inv,at}=arranged('tend_quiet');
  const restored=JSON.parse(JSON.stringify(at));
  assert.deepEqual(life(restored).invitation,life(at).invitation);
  const due=advance(at,life(at).invitation.due),coldDue=advance(restored,life(restored).invitation.due);
  assert.equal(now(coldDue),now(due));
  assert.deepEqual(life(coldDue).invitation,life(due).invitation);
  assert.equal(life(coldDue).invitation.status,'booked');
  const live=plan(due,inv.id,'attend'),cold=plan(coldDue,inv.id,'attend');
  assert.equal(live.ok,true);
  assert.equal(cold.ok,true);
  assert.equal(life(cold.state).invitation.status,'accepted');
  assert.equal(life(cold.state).activity,life(live.state).activity);
  assert.equal(life(cold.state).practice,life(live.state).practice);
  assert.equal(stock(cold.state,'fatigue'),stock(live.state,'fatigue'));
  assert.equal(plan(cold.state,inv.id,'attend').ok,false);
});

test('only the invited actor at the agreed place and fit enough can attend',()=>{
  const {inv,at}=arranged('train_skill');
  const due=advance(at,life(at).invitation.due);
  const other=plan(due,inv.id,'attend','amber');
  assert.equal(other.ok,false);
  assert.equal(other.code,'STALE_INVITATION');
  assert.equal(other.state,undefined);
  const left=away(due);
  assert.deepEqual(life(left).invitation,life(due).invitation);
  const absent=plan(left,inv.id,'attend');
  assert.equal(absent.ok,false);
  assert.equal(absent.code,'INVITE_UNAVAILABLE');
  const tired=structuredClone(due);
  tired.actors.venti.dynamics.stocks['venti.fatigue'].value=70;
  const refused=plan(tired,inv.id,'attend');
  assert.equal(refused.ok,false);
  assert.equal(refused.code,'INVITE_UNAVAILABLE');
  assert.deepEqual(life(tired).invitation,life(due).invitation);
  assert.match(view(tired).inviteDelay,/恢复体力/);
  assert.equal(view(due).inviteDelay,'');
  let fit=tired;
  while(stock(fit,'fatigue')>=65) fit=step(fit);
  const recovered=plan(fit,inv.id,'attend');
  assert.equal(recovered.ok,true);
  assert.equal(life(recovered.state).invitation.status,'accepted');
});

test('the autonomous routine is unchanged while a booked plan waits',()=>{
  const {at}=arranged('train_skill');
  const control=structuredClone(at);
  delete control.actors.venti.life.invitation;
  const live=step(at),cold=step(control);
  assert.equal(life(live).activity,life(cold).activity);
  assert.equal(life(live).practice,life(cold).practice);
  assert.equal(life(live).reason,life(cold).reason);
  assert.deepEqual(live.actors.venti.dynamics,cold.actors.venti.dynamics);
  assert.deepEqual(live.actors.venti.relations,cold.actors.venti.relations);
  assert.equal(life(live).log.at(-1).text,life(cold).log.at(-1).text);
  assert.match(life(live).log.at(-1).text,/按自己的节奏/);
  assert.equal(life(live).invitation.status,'booked');
  assert.deepEqual(life(live).decision,life(cold).decision);
});
