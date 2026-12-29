import test from 'node:test';
import assert from 'node:assert/strict';
import {createEmptyStudioState,applyStudioAction,buildStudioSnapshot} from '../src/core/unified_studio_store.mjs';
import {availableGameletMoves,launchGamelet} from '../src/core/gamelet_engine.mjs';

const start=()=>structuredClone(applyStudioAction(createEmptyStudioState(),{op:'launch_gamelet',type:'progress_clocks'}).state);
const act=(state,args)=>applyStudioAction(state,{op:'step_gamelet',...args});
test('preview uses actual participant and bounded clock changes without touching the live world',()=>{
  const s=start(),g=s.activeGamelet,who=g.actorId;
  s.actors[who].dynamics.stocks[`${who}.fatigue`].value=99;
  g.clocks[0].filled=5;g.clocks[1].filled=3;
  const before=structuredClone(s);
  const options=buildStudioSnapshot(s).gameletMoves;
  assert.equal(options.length,4);
  for(const {args,preview:p} of options){
    const {state,ok}=act(s,args);assert.ok(ok);
    const actor=state.actors[who],next=state.activeGamelet;
    assert.equal(p.settled,next.settled);assert.equal(p.position,next.position);
    assert.ok(p.costs.length>0);
    for(const c of p.clocks)assert.equal(c.to,next.clocks.find(a=>a.label===c.label).filled);
    for(const {key,to} of p.costs)assert.equal(to,key==='debt'?actor.relations.player.debt:actor.dynamics.stocks[`${who}.${key}`].value);
  }
  const push=options.find(o=>o.args.move==='push').preview;
  assert.equal(push.costs.find(c=>c.key==='fatigue').to,100);
  assert.equal(push.clocks.filter(c=>c.to===c.size).length,2);
  assert.deepEqual(s,before);
});
test('holding through the last pressure segment settles once and leaves a trace',()=>{
  let s=start();
  for(let i=1;i<=4;i++){
    const move=buildStudioSnapshot(s).gameletMoves.find(m=>m.args.move==='hold_position');
    assert.equal(move.preview.settled,i===4);
    s=act(s,move.args).state;
    assert.equal(s.activeGamelet.settled,i===4);
  }
  assert.equal(s.activeGamelet.clocks[1].filled,4);
  assert.ok(s.lastResult.traceId);
  assert.deepEqual(buildStudioSnapshot(s).gameletMoves,[]);
  assert.equal(act(s,{move:'push'}).code,'GAMELET_SETTLED');
});
test('no invented card costs for unbound games or reveal of simultaneous moves',()=>{
  assert.ok(availableGameletMoves(launchGamelet({type:'progress_clocks'})).every(m=>m.preview.costs.length===0));
  assert.ok(availableGameletMoves(launchGamelet({type:'wits_duel'})).every(m=>!m.preview));
});
