import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction} from '../src/core/life.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {dispatchSignal} from '../src/core/scene_signals.mjs';

const from='floral_whisper',to='windblume_plaza';
const initial=()=>lifeWorld(createEmptyStudioState(),createRpWorldState());
const send=s=>dispatchSignal(s,{from,to,delay:1,id:'one'}).state;
const step=s=>lifeAction(s,{op:'step'}).state;
const plan=(s,actorId,action)=>lifeAction(s,{op:'plan',actorId,action}).state;
const move=(s,actorId,sceneId)=>applyStudioAction(s,{op:'place_actor',actorId,sceneId}).state;
const fatigue=s=>Object.entries(s.actors.venti.dynamics.stocks).find(([id])=>id.endsWith('.fatigue'))[1].value;
const answered=life=>(life.log||[]).filter(entry=>entry.text.includes('主动核实')).length;

// First step: the warning lands while venti is committed to a scheduled plan, so the plan is honoured first.
function received(){
  const one=step(plan(send(initial()),'venti','train'));
  assert.equal(one.actors.venti.life.notice.signalId,'one');
  return one;
}

test('a warning during a scheduled plan keeps the plan and is answered once on the next plain step',()=>{
  const one=received();
  assert.match(one.actors.venti.life.activity,/练习/);
  assert.equal(one.actors.venti.life.notice.responded,false);
  assert.doesNotMatch(one.actors.venti.life.reason,/主动核实/);
  const answering=step(one);
  assert.equal(answering.actors.venti.life.activity,'留意周围');
  assert.match(answering.actors.venti.life.reason,/主动核实/);
  const notice=answering.actors.venti.life.notice;
  assert.ok(!notice||notice.responded===true);
  const later=step(step(answering));
  assert.doesNotMatch(later.actors.venti.life.reason,/主动核实/);
  assert.equal(answered(later.actors.venti.life),1);
});
test('the same first step diverges in activity and fatigue only where life.notice is removed',()=>{
  const first=received();
  const control=structuredClone(first);
  delete control.actors.venti.life.notice;
  const mine=step(first),theirs=step(control);
  assert.match(mine.actors.venti.life.reason,/主动核实/);
  assert.doesNotMatch(theirs.actors.venti.life.reason,/主动核实/);
  assert.equal(mine.actors.venti.life.activity,'留意周围');
  assert.notEqual(theirs.actors.venti.life.activity,'留意周围');
  assert.notEqual(fatigue(mine),fatigue(theirs));
});
test('moving venti off the destination scene cancels the answer',()=>{
  const left=step(move(received(),'venti',from));
  assert.doesNotMatch(left.actors.venti.life.reason,/主动核实/);
  const missed=step(move(send(initial()),'venti',from));
  assert.equal(missed.actors.venti.life.notice,undefined);
  assert.doesNotMatch(step(missed).actors.venti.life.reason,/主动核实/);
});
test('a JSON-restored first step keeps answering the same way, once',()=>{
  const first=received();
  const restored=JSON.parse(JSON.stringify(first));
  const live=step(first).actors.venti.life,cold=step(restored).actors.venti.life;
  assert.match(cold.reason,/主动核实/);
  assert.equal(cold.reason,live.reason);
  assert.equal(cold.activity,live.activity);
  const later=step(step(step(restored)));
  assert.doesNotMatch(later.actors.venti.life.reason,/主动核实/);
  assert.equal(answered(later.actors.venti.life),1);
});
