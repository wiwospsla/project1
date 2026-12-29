import test from 'node:test';
import assert from 'node:assert/strict';
import {institutionContinuity} from '../src/core/institution_continuity.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
const edge=(from,to,kind='governs')=>({id:`${from}-${to}`,from,to,kind});
const port={nodes:[{id:'port',kind:'institution',deontic:['obliged:清点','obliged:引航']},
  {id:'union',kind:'institution',deontic:['forbid:引航']},
  ...['a','b','c'].map(id=>({id,label:'同名',kind:'actor'}))],
  edges:[edge('port','a'),edge('port','b'),edge('union','b'),edge('c','port','supports')]};
const run=(options={})=>institutionContinuity(port,{subjectId:'port',...options});

test('a flexible worker covers the constrained duty and a single person cannot fill both',()=>{
  assert.deepEqual(run().rows.map(r=>r.assigned),['b','a']);
  assert.equal(run({absent:['b']}).covered,1);
  const loss=run({absent:['a']});
  assert.equal(loss.rows[1].assigned,null);assert.equal(loss.rows.length,2);
  assert.equal(run({absent:['a'],deputy:'c'}).covered,2);
  assert.equal(run({cut:['c-port']}).support[0].available,false);
  assert.equal(run({absent:['a','b']}).covered,0);
  assert.equal(run({absent:['a'],deputy:'a'}).ok,false);
});
test('conflicting obligations, missing evidence and permission alone never produce staffing',()=>{
  const sim=structuredClone(port);sim.nodes[0].deontic.push('forbid:引航');
  assert.equal(institutionContinuity(sim,{subjectId:'port'}).rows[1].status,'conflict');
  assert.equal(institutionContinuity(sim,{subjectId:'port'}).covered,1);
  assert.equal(institutionContinuity({...sim,partial:true},{subjectId:'port'}).ok,false);
  assert.equal(institutionContinuity(createDefaultWorldSim(),{subjectId:'inst_guild'}).rows.length,0);
});
test('trial authority does not leak into the original graph',()=>{
  const sim=createDefaultWorldSim(),copy=structuredClone(sim),subjectId='inst_knights';
  const trial=institutionContinuity(sim,{subjectId,absent:['act_jean'],deputy:'act_flora'});
  assert.equal(trial.rows[0].assigned,'act_flora');
  assert.equal(institutionContinuity(sim,{subjectId}).rows[0].assigned,'act_jean');
  assert.deepEqual(sim,copy);
});
