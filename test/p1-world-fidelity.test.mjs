import test from 'node:test';
import assert from 'node:assert/strict';
import {compareProjection,normFidelity,distributionFidelity} from '../src/core/world_fidelity.mjs';
import {createDefaultWorldSim,encodeHierarchy} from '../src/core/world_sim_plus.mjs';
import {resolveNorm} from '../src/core/world_norms.mjs';
import {previewMandate} from '../src/core/world_retention.mjs';

test('hard fields preserve zero and false; withheld evidence stays unknown without disclosing a value',()=>{
  const fields=['allowed','stock'];
  const full={allowed:false,stock:0};
  assert.equal(compareProjection({fields,full,compact:full}).status,'match');
  assert.deepEqual(compareProjection({fields,full,compact:{stock:5}}).issues,
    [{key:'allowed',reason:'missing'},{key:'stock',reason:'different'}]);
  const withheld=compareProjection({fields,full:{stock:0},compact:{allowed:true,stock:0,private:'not public'}});
  assert.deepEqual(withheld,{status:'unresolved',issues:[{key:'allowed',reason:'unknown'}]});
});
test('macro counts cannot grant rights but a local projection can recover a rule and its source',()=>{
  const sim=createDefaultWorldSim();
  const {macro,micro}=encodeHierarchy(sim);
  const rule=resolveNorm(sim,'inst_guild','自由交易');
  assert.equal(normFidelity(rule,macro,resolveNorm).status,'expand');
  assert.equal(normFidelity(rule,micro,resolveNorm).status,'match');
  const changed=structuredClone(micro);
  changed.nodes.find(n=>n.id===rule.subjectId).deontic=['forbid:自由交易'];
  assert.deepEqual(normFidelity(rule,changed,resolveNorm).issues,[{key:'status',reason:'different'}]);
  assert.equal(normFidelity(resolveNorm(sim,'inst_knights','自由交易'),micro,resolveNorm).status,'unresolved');
});
test('delivery totals and the knowledge available to the deciding institution are distinct',()=>{
  const sim=createDefaultWorldSim();
  for(const isolated of [false,true])for(const late of [false,true])for(const stock of [0,2,4,9]){
    const {access}=previewMandate(sim,{subjectId:'inst_knights',authorized:true,duty:true,stock,isolated,late});
    const result=distributionFidelity(access);
    const expected=late && stock>0?'unresolved':isolated && stock>=4?'expand':'match';
    assert.equal(result.status,expected);
  }
});
