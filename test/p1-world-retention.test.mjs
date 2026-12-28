import test from 'node:test';
import assert from 'node:assert/strict';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {previewMandate} from '../src/core/world_retention.mjs';

test('order expiry separates duty from power, conserves stock and leaves the source intact',()=>{
  const sim=createDefaultWorldSim(), before=structuredClone(sim);
  const subjectId=sim.nodes.find(n=>n.kind==='institution').id;
  const run=(opts={})=>previewMandate(sim,{subjectId,duty:true,authorized:true,...opts});
  const a=run(), b=run({authorized:false}), c=run({duty:false});
  assert.deepEqual(a.steps[0],b.steps[0]);assert.deepEqual(a.steps[0],c.steps[0]);
  assert.deepEqual(a.steps.map(d=>d.sent),[4,4,0]);
  assert.equal(a.steps[2].decision,'申请补给');
  assert.equal(b.steps[1].decision,'请求授权');assert.equal(c.steps[1].decision,'等待新调令');
  assert.equal(b.steps[1].remaining,4);assert.equal(c.steps[1].remaining,4);
  assert.equal(run({capacity:0}).steps[1].decision,'等待运力');
  for(const stock of [0,1,8,100])for(const demand of [0,1,4,9])for(const capacity of [0,3,9]){
    const {steps}=run({stock,demand,capacity});
    assert.equal(steps.at(-1).remaining+steps.reduce((n,s)=>n+s.sent,0),stock);
    for(const s of steps){assert.ok(s.sent<=capacity && s.remaining>=0);assert.equal(s.shortfall+s.sent,demand);}
  }
  for(const opts of [{stock:-1},{capacity:1.1},{authorized:null},{duty:1},{subjectId:'missing'}])assert.equal(run(opts).ok,false);
  assert.deepEqual(sim,before);
});
