import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewDuty,resolveDuty} from '../src/core/world_norms.mjs';
import {lifeAction,lifeWorld} from '../src/core/life.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

test('a harbor watch distinguishes absent information, conflicting jurisdiction and formal removal',()=>{
  const person={id:'keeper',kind:'actor'};
  const port={id:'port',kind:'institution',label:'港务所',deontic:['obliged:灯塔值守']};
  const edge={id:'appointment',from:'port',to:'keeper',kind:'governs'};
  const world={nodes:[person,port],edges:[edge]};
  const prior=resolveDuty(world,person.id,'灯塔值守');
  const status=patch=>reviewDuty({...world,...patch},person.id,prior);
  assert.equal(status({}),'valid');
  assert.equal(status({partial:true}),'unknown');
  assert.equal(status({edges:[]}),'unknown');
  assert.equal(status({nodes:[port,person,{...person}]}),'ambiguous');
  assert.equal(status({nodes:[person,{...port,active:false}]}),'inactive');
  assert.equal(status({nodes:[person,{...port,deontic:['obliged:灯塔值守','forbid:灯塔值守']}]}),'ambiguous');
  assert.equal(status({edges:[{...edge,active:false}]}),'withdrawn');
  assert.equal(reviewDuty(world,'another',prior),'identity');
});

test('missing context suspends a pending patrol, full evidence resumes it once and withdrawal stays final',()=>{
  const rp=createRpWorldState(),sim=createDefaultWorldSim();
  const actorId='jean',source=resolveDuty(sim,'act_jean','巡防');
  const initial=lifeWorld(createEmptyStudioState(),rp);
  const plan=lifeAction(initial,{op:'scheduleDuty',actorId,source},{rp,sim}).state;
  const step=(state,world)=>lifeAction(state,{op:'step'},{rp,sim:world}).state;
  const copy={...plan.actors.jean,id:'double',linkedOcId:'jean',life:{}};
  const duplicate={...plan,actors:{...plan.actors,double:copy}};
  assert.equal(step(duplicate,sim).actors.jean.life.dutyPlan.review,'identity');
  assert.equal(lifeAction(duplicate,{op:'scheduleDuty',actorId:'double',source},{rp,sim}).ok,false);
  assert.equal(resolveDuty({...sim,partial:true},source.actorId,'巡防'),null);
  const pending=step(plan,null);
  assert.equal(pending.actors.jean.life.dutyPlan.review,'unknown');
  assert.notEqual(pending.actors.jean.life.activity,'巡防');
  assert.equal(pending.actors.jean.life.dutyResult,null);
  const saved=JSON.parse(JSON.stringify(pending));
  const restored=step(step(saved,sim),sim);
  assert.equal(restored.actors.jean.life.dutyResult.status,'done');
  assert.equal(restored.actors.jean.life.log.filter(l=>l.text.includes('已完成巡防')).length,1);
  const revoked=step(saved,{...sim,edges:sim.edges.map(e=>e.id===source.edge?{...e,active:false}:e)});
  const final=step(revoked,sim).actors.jean.life;
  assert.equal(final.dutyPlan,null);assert.equal(final.dutyResult.status,'withdrawn');
  assert.ok(!final.log.some(l=>l.text.includes('已完成巡防')));
});
