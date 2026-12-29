import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction,lifeSnapshot} from '../src/core/life.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {resolveDuty} from '../src/core/world_norms.mjs';

// Pure core: jean alone, one pending or cancelled request and one scheduled patrol, same tick.
const rp=createRpWorldState(),sim=createDefaultWorldSim(),actorId='jean';
const source=resolveDuty(sim,'act_jean','巡防');
// The original rule obliges her; the changed permit keeps the same edge but no longer binds.
const permit={...sim,nodes:sim.nodes.map(n=>n.id==='inst_knights'
  ?{...n,deontic:n.deontic.map(d=>d==='obliged:巡防'?'permit:巡防':d)}:n)};
const run=(state,op,extra={},world=sim)=>{
  const result=lifeAction(state,{actorId,op,...extra},{rp,sim:world});
  assert.ok(result.ok,result.code);return result.state;
};
const fresh=()=>structuredClone(lifeWorld(createEmptyStudioState(),rp));
const view=state=>lifeSnapshot(state,rp,sim).actors.find(a=>a.id===actorId);
// life.decision is rewritten on every step and holds one enumerable reason per axis, never prose:
//   selected: 'request' local pending request investigated | 'duty' valid patrol performed
//     | 'rest' fatigue wins | 'routine' any other work (own rhythm or the player's plan)
//   duty: 'done' | 'withdrawn' the rule no longer binds | 'deferred' valid plan still waits | 'none'
//   request: 'done' report delivered | 'pending' still open | 'cancelled' | 'none'
const decide=state=>state.actors[actorId].life.decision;
const keys=['duty','request','selected'];
const completions=state=>view(state).lifeLog.filter(l=>l.text.includes('已完成巡防')).length;
const planned=(pending,world)=>{
  let state=fresh();
  state=pending?run(state,'request'):run(run(state,'request'),'cancel');
  return run(run(state,'scheduleDuty',{source}),'step',{},world);
};

test('one actor, four pending-or-cancelled request and rule combinations, one decision per tick',()=>{
  const cells=[
    {pending:true,world:sim,selected:'request',duty:'deferred',request:'done',activity:'留意周围',done:0},
    {pending:true,world:permit,selected:'request',duty:'withdrawn',request:'done',activity:'留意周围',done:0},
    {pending:false,world:sim,selected:'duty',duty:'done',request:'cancelled',activity:'巡防',done:1},
    {pending:false,world:permit,selected:'routine',duty:'withdrawn',request:'cancelled',
      activity:'核对巡夜报告，安排下一班岗哨',done:0},
  ];
  for(const c of cells){
    const state=planned(c.pending,c.world),actor=view(state),decision=decide(state);
    const tag=`${c.pending?'pending':'cancelled'} request + ${c.world===sim?'original':'permit'} rule`;
    assert.ok(keys.every(key=>Object.hasOwn(decision,key)),tag);
    assert.equal(decision.lifeTick,state.lifeTick,tag);
    assert.equal(decision.recognition,'unknown',tag);
    assert.equal(decision.institution,source.institution,tag);
    assert.equal(decision.selected,c.selected,tag);
    assert.equal(decision.duty,c.duty,tag);
    assert.equal(decision.request,c.request,tag);
    assert.equal(actor.request.status,c.request,tag);
    assert.equal(actor.activity,c.activity,tag);
    assert.equal(completions(state),c.done,tag);
    assert.equal(!!actor.dutyPlan,c.duty==='deferred',tag);
    assert.equal(actor.dutyResult?.status??null,c.duty==='deferred'?null:c.duty,tag);
  }
});

test('a valid patrol waits for the local request and then runs once',()=>{
  let state=planned(true,sim);
  assert.equal(decide(state).selected,'request');
  assert.equal(decide(state).duty,'deferred');
  assert.equal(decide(state).request,'done');
  assert.equal(view(state).dutyPlan.edge,source.edge);
  assert.equal(completions(state),0);
  state=run(state,'step');
  assert.equal(decide(state).selected,'duty');
  assert.equal(decide(state).duty,'done');
  assert.equal(view(state).dutyPlan,null);
  assert.equal(view(state).dutyResult.status,'done');
  assert.equal(completions(state),1);
});

test('fatigue rests before the request and the deferred patrol',()=>{
  let state=fresh();
  state.actors[actorId].dynamics.stocks['jean.fatigue'].value=66;
  state=run(run(state,'request'),'scheduleDuty',{source});
  state=run(state,'step');
  assert.equal(decide(state).selected,'rest');
  assert.equal(decide(state).duty,'deferred');
  assert.equal(decide(state).request,'pending');
  assert.equal(view(state).training.ready,false);
  state=run(state,'step');
  assert.equal(decide(state).selected,'request');
  assert.equal(decide(state).duty,'deferred');
  assert.equal(decide(state).request,'done');
  state=run(state,'step');
  assert.equal(decide(state).selected,'duty');
  assert.equal(decide(state).duty,'done');
  assert.equal(completions(state),1);
});

test('a request pending in another scene leaves the patrol free but unsettled',()=>{
  let state=run(fresh(),'request');
  state.actors[actorId].life.request={...state.actors[actorId].life.request,sceneId:'windblume_plaza',
    report:'我已经查清了。'};
  state=run(run(state,'scheduleDuty',{source}),'step');
  assert.equal(decide(state).selected,'duty');
  assert.equal(decide(state).duty,'done');
  assert.equal(decide(state).request,'pending');
  assert.equal(view(state).request.status,'pending');
  assert.equal(view(state).request.report,'我已经查清了。');
  assert.equal(view(state).request.finished,undefined);
});

test('JSON save and restore keep the same decision and never repeat the patrol',()=>{
  let state=planned(true,sim);
  const restored=JSON.parse(JSON.stringify(state));
  assert.deepEqual(decide(restored),decide(state));
  const live=run(state,'step'),copy=run(restored,'step');
  assert.deepEqual(decide(copy),decide(live));
  assert.equal(decide(copy).selected,'duty');
  assert.equal(decide(copy).duty,'done');
  assert.equal(completions(copy),1);
  assert.deepEqual(view(copy).decision,decide(copy));
  assert.deepEqual(view(copy).lifeLog,view(live).lifeLog);
});

test('claim text alone neither grants nor completes a patrol',()=>{
  const claim={tick:0,text:'已完成巡防（西风骑士团戒律）'};
  let state=fresh();
  state.actors[actorId].life={activity:'巡防',reason:'照你的安排',log:[claim]};
  state=run(state,'step');
  assert.equal(decide(state).selected,'routine');
  assert.equal(decide(state).duty,'none');
  assert.equal(view(state).dutyResult??null,null);
  assert.equal(completions(state),1);
  let ruled=fresh();
  ruled.actors[actorId].life={activity:'巡防',reason:'照你的安排',log:[claim]};
  ruled=run(run(ruled,'scheduleDuty',{source}),'step',{},permit);
  assert.equal(decide(ruled).duty,'withdrawn');
  assert.equal(view(ruled).dutyResult.status,'withdrawn');
  assert.notEqual(view(ruled).activity,'巡防');
  assert.equal(completions(ruled),1);
});
