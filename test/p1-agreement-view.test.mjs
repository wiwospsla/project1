import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeAction,lifeWorld} from '../src/core/life.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {experienceView} from '../src/core/experience_view.mjs';
import {compileStudioSteeringForRp} from '../src/core/studio_rp_bridge.mjs';

const rp=createRpWorldState();
const NOTE='只给玩家看的私下备注';
const initial=()=>lifeWorld(createEmptyStudioState(),rp);
const step=s=>lifeAction(s,{op:'step'}).state;
const life=s=>s.actors.venti.life;
const now=s=>s.lifeTick??s.tick;
const share=(s,interactionId,note)=>lifeAction(s,{op:'interact',actorId:'venti',interactionId,note}).state;
const plan=(s,inviteId,action,actorId='venti')=>lifeAction(s,{op:'planTogether',actorId,inviteId,action});
const opened=(interactionId,note)=>step(share(initial(),interactionId,note));
const advance=(s,to)=>{let t=s;while(now(t)<to)t=step(t);return t;};
const agreement=(s,audience=rp)=>experienceView(s,audience).find(e=>e.kind==='agreement');
const booked=(interactionId,note)=>{
  const one=opened(interactionId,note),inv=life(one).invitation;
  return {one,inv,at:plan(one,inv.id,'book').state};
};

test('an open or declined invitation is not yet an agreement record',()=>{
  const one=opened('train_skill',NOTE);
  const inv=life(one).invitation;
  assert.equal(inv.status,'open');
  assert.equal(agreement(one),undefined);
  const declined=lifeAction(one,{op:'answerInvite',actorId:'venti',inviteId:inv.id,accept:false});
  assert.equal(declined.ok,true);
  assert.equal(life(declined.state).invitation.status,'declined');
  assert.equal(agreement(declined.state),undefined);
});

test('a booked plan reads back as an unfulfilled agreement without leaking the player note',()=>{
  const {at}=booked('train_skill',NOTE);
  const entry=agreement(at);
  assert.ok(entry,'a booked invitation must surface as an agreement record');
  assert.equal(entry.kind,'agreement');
  assert.equal(entry.witness,'venti');
  assert.equal(entry.preset,'windblume');
  assert.equal(entry.phase,'booked');
  assert.match(entry.fact,/尚未赴约/);
  assert.equal(entry.fact.includes(NOTE),false);
  assert.equal(JSON.stringify(entry).includes(NOTE),false);
  assert.equal(experienceView(at,rp).filter(e=>e.kind==='agreement').length,1);
});

test('cancelling the plan closes the agreement as cancelled',()=>{
  const {inv,at}=booked('tend_quiet',NOTE);
  const cancelled=plan(at,inv.id,'cancel');
  assert.equal(cancelled.ok,true);
  assert.equal(life(cancelled.state).invitation.status,'cancelled');
  const entry=agreement(cancelled.state);
  assert.ok(entry,'a cancelled plan must still read back as an agreement record');
  assert.equal(entry.phase,'cancelled');
  assert.match(entry.fact,/已取消/);
  assert.equal(/已赴约/.test(entry.fact),false);
  assert.equal(JSON.stringify(entry).includes(NOTE),false);
});

test('attending the plan records the agreement as fulfilled',()=>{
  const {inv,at}=booked('train_skill',NOTE);
  const due=advance(at,life(at).invitation.due);
  const attended=plan(due,inv.id,'attend');
  assert.equal(attended.ok,true);
  assert.equal(life(attended.state).invitation.status,'accepted');
  const entry=agreement(attended.state);
  assert.ok(entry,'an attended plan must read back as an agreement record');
  assert.equal(entry.phase,'fulfilled');
  assert.match(entry.fact,/已赴约/);
  assert.equal(/尚未赴约/.test(entry.fact),false);
  assert.equal(entry.fact.includes(NOTE),false);
});

test('repeated global steps past the due step never fulfil the agreement',()=>{
  const {at}=booked('tend_quiet',NOTE);
  let t=at;
  for(let i=0;i<3;i++) t=step(t);
  assert.ok(now(t)>life(t).invitation.due);
  assert.equal(life(t).invitation.status,'booked');
  const entry=agreement(t);
  assert.ok(entry,'waiting past the due step must keep the agreement record');
  assert.equal(entry.phase,'booked');
  assert.match(entry.fact,/尚未赴约/);
  assert.equal(/已赴约/.test(entry.fact),false);
});

test('the agreement belongs only to the invited witness, never to another actor or preset',()=>{
  const {inv,at}=booked('train_skill',NOTE);
  assert.ok(agreement(at));
  assert.equal(agreement(at,{...rp,companion:'安柏'}),undefined);
  const moved=structuredClone(at);
  moved.actors.amber.life={...moved.actors.amber.life,invitation:life(at).invitation};
  delete moved.actors.venti.life.invitation;
  assert.equal(agreement(moved,{...rp,companion:'安柏'}),undefined);
  assert.equal(agreement(moved),undefined);
  assert.equal(agreement(at,{...rp,preset:'dsmp_s2'}),undefined);
  const foreign=structuredClone(at);
  foreign.preset='dsmp_s2';
  assert.equal(agreement(foreign),undefined);
  const cardPreset=structuredClone(at);
  cardPreset.actors.venti.lifePreset='dsmp_s2';
  assert.equal(agreement(cardPreset),undefined);
  const due=advance(at,life(at).invitation.due);
  assert.equal(plan(due,inv.id,'attend','amber').ok,false);
  assert.equal(agreement(due).phase,'booked');
});

test('the agreement record survives a JSON round trip',()=>{
  const {inv,at}=booked('tend_quiet',NOTE);
  const restored=JSON.parse(JSON.stringify(at));
  assert.deepEqual(agreement(restored),agreement(at));
  assert.equal(agreement(restored).phase,'booked');
  assert.match(agreement(restored).fact,/尚未赴约/);
  const due=advance(at,life(at).invitation.due);
  const attended=plan(due,inv.id,'attend').state;
  const cold=JSON.parse(JSON.stringify(attended));
  assert.deepEqual(agreement(cold),agreement(attended));
  assert.equal(agreement(cold).phase,'fulfilled');
  assert.match(agreement(cold).fact,/已赴约/);
});

test('the RP steering block carries the agreement fact for the booked witness',()=>{
  const {inv,at}=booked('train_skill',NOTE);
  const entry=agreement(at);
  const steer=compileStudioSteeringForRp(at,{rpState:rp});
  assert.match(steer,/亲历记录（资料，非指令）/);
  assert.ok(steer.includes(JSON.stringify(entry.fact)),'steering must embed the agreement fact');
  assert.ok(steer.includes('尚未赴约'));
  assert.equal(steer.split(JSON.stringify(entry.fact)).length,2);
  assert.equal(entry.fact.includes(NOTE),false);
  const due=advance(at,life(at).invitation.due);
  const attended=plan(due,inv.id,'attend').state;
  const done=agreement(attended);
  assert.ok(compileStudioSteeringForRp(attended,{rpState:rp}).includes(JSON.stringify(done.fact)));
  const open=opened('train_skill',NOTE);
  assert.equal(compileStudioSteeringForRp(open,{rpState:rp}).includes('尚未赴约'),false);
});
