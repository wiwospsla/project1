import test from 'node:test';
import assert from 'node:assert/strict';
import {allocateBatch,previewMandate} from '../src/core/world_retention.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';

test('equal arrivals can hide unequal receipt, delayed reporting changes knowledge only',()=>{
  const sim=createDefaultWorldSim(),subjectId=sim.nodes.find(n=>n.kind==='institution').id;
  const run=patch=>previewMandate(sim,{subjectId,duty:true,authorized:true,...patch});
  const a=run({}),b=run({isolated:true}),c=run({isolated:true,late:true});
  assert.deepEqual(a.deliveries,b.deliveries);
  assert.equal(a.access.decision,'各区已领足');assert.equal(b.access.decision,'高地仍有缺口');
  assert.equal(c.access.decision,'等待分区核查');assert.equal(c.access.known,false);
  assert.deepEqual(c.access.groups,b.access.groups);
  assert.equal(b.access.left,2);assert.equal(b.access.totalOnly,true);
  assert.equal(run({blocked:true}).access.issued,0);
  assert.equal(run({stock:0}).access.totalOnly,false);
  assert.equal(run({demand:0}).access.decision,'无需配送');
  for (const demand of [1,3,4,8])for(const stock of [0,1,4,10])for(const isolated of [false,true]){
    const {access,deliveries}=run({isolated,stock,demand});
    assert.equal(access.groups.reduce((n,g)=>n+g.issued,0)+access.left,deliveries[1].arrived);
    assert.equal(access.groups.reduce((n,g)=>n+g.need,0),demand);
  }
});
test('a second resource can reuse the allocator without changing the request',()=>{
  const rooms=[{id:'library',need:3,reachable:false},{id:'hall',need:2,reachable:true}];
  const before=structuredClone(rooms);
  const books=allocateBatch(5,rooms);
  assert.deepEqual(books.groups.map(g=>g.issued),[0,2]);assert.equal(books.left,3);
  assert.deepEqual(rooms,before);
  assert.throws(()=>allocateBatch(5,[rooms[0],rooms[0]]),/INVALID_GROUP/);
});
