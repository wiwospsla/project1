import test from 'node:test';
import assert from 'node:assert/strict';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {previewMandate} from '../src/core/world_retention.mjs';

test('report latency changes central decisions without changing local observations or stock',()=>{
  const sim=createDefaultWorldSim(), snapshot=structuredClone(sim);
  const subjectId=sim.nodes.find(n=>n.kind==='institution').id;
  const run=(patch={})=>previewMandate(sim,{subjectId,duty:true,authorized:true,...patch});
  const direct=run(),held=run({blocked:true}),late=run({blocked:true,late:true});
  assert.deepEqual(direct.steps,held.steps);assert.deepEqual(held.steps,late.steps);
  assert.equal(direct.deliveries[1].received,4);
  assert.equal(held.deliveries[1].received,0);
  assert.equal(held.deliveries[1].response,'协调改道');
  assert.equal(late.deliveries[1].response,'查询进度');
  assert.equal(late.deliveries[1].local,held.deliveries[1].local);
  assert.equal(late.deliveries[2].response,'协调改道');
  for(const stock of [0,3,8,15])for(const blocked of [false,true])for(const late of [false,true]){
    const r=run({stock,blocked,late});
    for(const d of r.deliveries)assert.equal(d.remaining+d.inTransit+d.received,stock);
    if(!stock)assert.equal(r.deliveries[1].central,'首日未发运');
  }
  assert.equal(run({blocked:'false'}).ok,false);
  assert.deepEqual(sim,snapshot);
});
