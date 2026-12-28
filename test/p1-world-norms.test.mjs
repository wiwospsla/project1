import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveNorm} from '../src/core/world_norms.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';

test('an institution cannot borrow another institution’s permissions',()=>{
  const sim=createDefaultWorldSim(), before=structuredClone(sim);
  const check=(id,action)=>resolveNorm(sim,id,action);
  assert.equal(check('inst_knights','巡防').status,'obliged');
  assert.equal(check('inst_knights','夜闹').status,'forbid');
  assert.equal(check('inst_knights','自由交易').status,'unknown');
  assert.equal(check('inst_guild','自由交易').status,'permit');
  assert.equal(check('act_venti','巡防').ok,false);
  assert.equal(check('inst_guild','交易').status,'unknown');
  assert.deepEqual(sim,before);
});
test('contradictions require review and withdrawal removes exactly the corresponding evidence',()=>{
  const node={kind:'institution',id:'harbor',label:'港务所',deontic:['permit:夜航','forbid:夜航']};
  const query=()=>resolveNorm({nodes:[node]},'harbor','夜航');
  assert.equal(query().status,'conflict');assert.equal(query().evidence.length,2);
  node.deontic.pop();assert.equal(query().status,'permit');assert.equal(query().evidence.length,1);
  node.deontic.length=0;assert.equal(query().status,'unknown');
  node.active=false;assert.equal(query().ok,false);
});
