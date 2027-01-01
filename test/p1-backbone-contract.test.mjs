import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBackboneRegistry,registerBackboneProvider,resolveBackbone,
  planBackbone,applyBackbone,
} from '../src/core/backbone_contract.mjs';
const provider={
  id:'world-core',version:'1.0.0',reads:['world','actor'],writes:['events'],
  operations:['observe','commit'],observers:['player','author'],
};
function setup(){
  const r=registerBackboneProvider(createBackboneRegistry(),provider);
  assert.equal(r.ok,true);return r.registry;
}
test('resolve is visible, versioned and read-only',()=>{
  const r=setup();
  const x=resolveBackbone(r,{providerId:'world-core',observer:'player',
    scope:'project:a',ref:{kind:'actor',id:'oc_1'}});
  assert.equal(x.ok,true);assert.equal(x.version,'1.0.0');
  assert.deepEqual(x.reads,['world','actor']);
  assert.equal(resolveBackbone(r,{providerId:'world-core',observer:'unknown'}).code,'NOT_VISIBLE');
});
test('plan is deterministic and does not mutate the registry',()=>{
  const r=setup();
  const x=resolveBackbone(r,{providerId:'world-core',scope:'project:a',
    ref:{kind:'actor',id:'oc_1'}});
  const a=planBackbone(x,{action:'observe',value:1},{at:3,seed:'s'});
  const b=planBackbone(x,{action:'observe',value:1},{at:3,seed:'s'});
  assert.equal(a.ok,true);assert.equal(a.planId,b.planId);assert.deepEqual(r,setup());
});
test('apply validates and replays an identical command',()=>{
  const r=setup();
  const p=planBackbone(resolveBackbone(r,{providerId:'world-core',scope:'p',ref:{id:'oc_1'}}),{action:'commit'});
  assert.equal(applyBackbone({plan:p.plan}).code,'INVALID_COMMAND');
  assert.equal(applyBackbone({plan:p.plan,commandId:'cmd-1'}).code,'TARGET_VERSION_REQUIRED');
  assert.equal(applyBackbone({plan:p.plan,commandId:'cmd-1',targetVersion:2}).code,'AUTHORIZATION_REQUIRED');
  const args={plan:p.plan,commandId:'cmd-1',targetVersion:2,authorization:{actor:'player'}};
  const first=applyBackbone(args);assert.equal(first.replayed,false);
  assert.equal(applyBackbone({...args,priorReceipt:first.receipt}).replayed,true);
  assert.equal(applyBackbone({...args,priorReceipt:{...first.receipt,planId:'other'}}).code,'COMMAND_CONFLICT');
});
test('unknown and disabled providers stay isolated',()=>{
  const r=setup();
  assert.equal(resolveBackbone(r,{providerId:'missing'}).code,'PROVIDER_MISSING');
  const disabled={...r,providers:{...r.providers,
    'world-core':{...r.providers['world-core'],enabled:false}}};
  assert.equal(resolveBackbone(disabled,{providerId:'world-core'}).code,'PROVIDER_DISABLED');
});
