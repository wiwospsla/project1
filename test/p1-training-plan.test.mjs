import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction,lifeSnapshot} from '../src/core/life.mjs';
import {indexSubjects} from '../src/core/subject_index.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

for (const cause of ['ready','rest','request','waiting']) test('training plan: '+cause,()=>{
  const rp=createRpWorldState();
  let state=structuredClone(lifeWorld(createEmptyStudioState(),rp));
  const actorId=Object.keys(state.actors)[0];
  state.actors[actorId].dynamics.stocks[actorId+'.fatigue'].value=cause==='rest'?65:cause==='ready'?64:0;
  const act=(op,action)=>{
    const result=lifeAction(state,{op,actorId,action});
    assert.ok(result.ok,result.code);state=result.state;
  };
  if(cause==='request') act('request');
  if(cause==='waiting') state.activeGamelet={title:'对局',settled:false};
  const check=(planned,ready)=>{
    const {subjects}=indexSubjects(state,rp,{},id=>id);
    const row=subjects.find(r=>r.kind==='actor'&&r.id===actorId).modes.find(m=>m.label==='安排训练');
    const {training}=lifeSnapshot(state,rp).actors.find(a=>a.id===actorId);
    assert.ok(row.available);
    assert.equal(row.detail,training.detail);
    assert.equal(row.planned,planned);
    assert.equal(row.ready,ready);
  };
  check(false,cause==='ready');act('plan','train');check(true,cause==='ready');
  if(cause==='waiting'){
    assert.equal(lifeAction(state,{op:'step'}).code,'AWAIT_PLAYER');
    state={...state,activeGamelet:null};
  }else if(cause!=='ready'){
    act('step');
    const life=state.actors[actorId].life;
    assert.equal(life.practice,0);
    if(cause==='rest') assert.equal(life.activity,'休息');
    else assert.equal(life.request.status,'done');
  }
  check(true,true);act('step');
  const after=state.actors[actorId].life;
  assert.equal(after.practice,2);assert.equal(after.plan,'auto');
});
