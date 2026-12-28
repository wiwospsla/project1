import test from 'node:test';
import assert from 'node:assert/strict';
import {createDefaultWorldSim,stepWorldSim,injectTextIntoSim} from '../src/core/world_sim_plus.mjs';
import {forecastWorld} from '../src/core/world_forecast.mjs';

test('trace preserves intermediate divergence even after convergence, and explains each first difference',()=>{
  const sim=createDefaultWorldSim();
  const before=structuredClone(sim);
  const texts=['全面禁酒令导致地下黑市抬头','北境粮车断供危机爆发'];
  const forecast=forecastWorld(sim,texts,20);
  const changed=forecast.differences.filter(d=>d.trace);
  assert.ok(changed.some(d=>d.converged && d.trace.offset>1));
  const altered=texts.reduce((s,t)=>injectTextIntoSim(s,t).sim,sim);
  for(const {id,trace} of changed){
    const {prior,natural,limit,causes,delta,offset}=trace;
    assert.equal(prior+natural+limit+causes.reduce((sum,c)=>sum+c.value,0),delta);
    const pressure=(s,t)=>stepWorldSim(s,t).sim.nodes.find(n=>n.id===id).pressure;
    for(let i=1;i<offset;i++)assert.equal(pressure(sim,i),pressure(altered,i));
    assert.equal(pressure(altered,offset)-pressure(sim,offset),delta);
    assert.ok(causes.every(c=>c.value!==0));
  }
  assert.deepEqual(sim,before);
  assert.deepEqual(stepWorldSim(sim,20).sim,stepWorldSim(sim,20,{trace:true}).sim);
  assert.deepEqual(forecastWorld(sim,[],20).differences,[]);
});
for(const [subject,text] of [['港务所','船东支持港务所'],['剧团','停演导致剧团危机']]){
  test(subject+' distinguishes active causes from unchanged incoming relations',()=>{
    const {sim,node}=injectTextIntoSim(createDefaultWorldSim(),subject);
    const base=injectTextIntoSim(sim,`居民支持${subject}`).sim;
    const r=forecastWorld(base,[text],4);
    const row=r.differences.find(n=>n.id===node.id);
    assert.equal(row.trace.offset,1);
    assert.equal(row.trace.causes.length,1);
    assert.equal(row.trace.causes[0].from,r.inputs[0].id);
    assert.ok(row.incoming.length>row.trace.causes.length);
  });
}
