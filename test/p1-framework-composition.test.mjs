import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction as act, buildStudioSnapshot as view } from '../src/core/unified_studio_store.mjs';
import { resolveCapability, togglePluginEnabled } from '../src/core/plugin_host.mjs';
import { runCubeRuntimeTick } from '../src/core/cube_runtime.mjs';
import { upsertIcebergNode } from '../src/core/cube_architecture.mjs';

const id = 'core_nonbinary_gamelets';
const toggle = (s, on) => ({...s, pluginRegistry:togglePluginEnabled(s.pluginRegistry,id,on).registry});
const cmd = {op:'launch_gamelet',gameletType:'wits_duel',title:'试探'};

test('legacy projects use built-ins, incompatible versions fail locally',()=>{
  assert.equal(resolveCapability({},'gamelet.moves').ok,true);
  const s=createEmptyStudioState();
  s.pluginRegistry.plugins[id].version='2.0.0';
  assert.equal(resolveCapability(s,'gamelet.moves').code,'UNSUPPORTED_VERSION');
  assert.equal(resolveCapability(s,'simulation.tick').ok,true);
  assert.equal(act(s,{op:'launch_gamelet',type:'wits_duel'}).ok,false);
});
test('a paused encounter survives rejection, save and restore with its queue',()=>{
  const first=act(createEmptyStudioState(),{op:'launch_gamelet',type:'progress_clocks'}).state;
  const s=act(first,{op:'launch_gamelet',type:'wits_duel'}).state;
  const off=toggle(s,false), original=structuredClone(off);
  assert.ok(off.pendingGamelets.length);
  for(const op of ['launch_gamelet','resume_gamelet','step_gamelet']){
    assert.equal(act(off,{op,instanceId:off.pendingGamelets[0].instanceId,playerMove:'press'}).ok,false);
  }
  assert.deepEqual(view(off).gameletMoves,[]);
  assert.deepEqual(off,original);
  const back=toggle(JSON.parse(JSON.stringify(off)),true);
  const result=act(back,{op:'step_gamelet',playerMove:'press',rivalMove:'guard'});
  assert.equal(result.ok,true);
  assert.equal(result.state.activeGamelet.instanceId,s.activeGamelet.instanceId);
  assert.equal(result.state.activeGamelet.round,s.activeGamelet.round+1);
  assert.deepEqual(result.state.pendingGamelets,s.pendingGamelets);
});
test('script launch respects host while world clock stays independent',()=>{
  const s=createEmptyStudioState();
  const {id:ref,cube}=upsertIcebergNode(s.cube,{emergence:74,ratePerTick:2});
  s.cube={...cube,facetBundles:{b:{id:'b',icebergRef:ref,effectFacet:{commands:[cmd]}}}};
  const off=toggle(s,false);
  const run=state=>act(state,{op:'run_vm',commands:[cmd]}).state;
  assert.equal(run(s).activeGamelet.type,'wits_duel');
  assert.equal(run(off).activeGamelet,null);
  assert.deepEqual(run(off).lastResult.launched,[]);
  const enabled=runCubeRuntimeTick(s).state,disabled=runCubeRuntimeTick(off).state;
  assert.equal(enabled.activeGamelet.type,'wits_duel');
  assert.equal(disabled.activeGamelet,null);
  assert.deepEqual(disabled.pendingGamelets,[]);
  assert.equal(disabled.cube.tick,enabled.cube.tick);
});
test('detached previews keep clock changes and exclude actor costs without writing',()=>{
  const s=act(createEmptyStudioState(),{op:'launch_gamelet',type:'progress_clocks'}).state;
  const original=structuredClone(s),snap=view(s);
  assert.ok(snap.gameletMoves.some(m=>m.preview.costs.length));
  assert.ok(snap.detachedMoves.length);
  assert.deepEqual(snap.detachedMoves.map(m=>m.preview.clocks),snap.gameletMoves.map(m=>m.preview.clocks));
  assert.ok(snap.detachedMoves.every(m=>!m.preview.costs.length));
  assert.deepEqual(s,original);
});
