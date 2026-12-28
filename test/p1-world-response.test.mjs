import test from 'node:test';
import assert from 'node:assert/strict';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {previewMandate,respondToGaps} from '../src/core/world_retention.mjs';

test('only unclaimed units can be sent, no earlier than the day after reporting',()=>{
  const sim=createDefaultWorldSim();
  const subjectId=sim.nodes.find(n=>n.kind==='institution').id;
  const run=patch=>previewMandate(sim,{subjectId,duty:true,authorized:true,isolated:true,rescue:true,...patch});
  const now=run({}),later=run({late:true});
  assert.deepEqual(now.steps,later.steps);
  assert.deepEqual(now.access.groups,later.access.groups);
  assert.equal(now.response.groups[1].issued,2);
  assert.equal(later.response.groups[1].issued,0);
  assert.equal(later.response.left,2);assert.ok(later.response.waiting);
  const day4=respondToGaps(later.access,{day:4,reportDay:3,rescue:true,localCapacity:2});
  assert.deepEqual(day4.groups,now.response.groups);
  for(const localCapacity of [0,1,2,100])for(const stock of [0,2,3,4,9])for(const blocked of [true,false]){
    const {response:r,deliveries,access}=run({localCapacity,stock,blocked});
    assert.equal(r.left+r.issued,deliveries[1].arrived);
    assert.equal(r.added,Math.min(access.left,localCapacity));
    assert.ok(r.groups.every(g=>g.issued<=g.need && g.missing>=0));
  }
  assert.equal(run({rescue:false}).response.left,2);
  assert.equal(run({localCapacity:-1}).ok,false);
});
