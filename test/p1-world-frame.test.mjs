import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {createDefaultWorldSim,injectTextIntoSim,stepWorldSim} from '../src/core/world_sim_plus.mjs';
import {forecastWorld} from '../src/core/world_forecast.mjs';
import {inspectScope} from '../scripts/scope_review.mjs';

test('cross-batch review sees repeated scenarios in different modules and ignores duplicate reports',()=>{
  const a={id:'549631e',files:['src/core/life.mjs','test/p1-life-duty.test.mjs']};
  const b={id:'045bc91',files:['src/core/world_influence.mjs','test/p1-duty-impact.test.mjs']};
  assert.equal(inspectScope([b,a]).review,true);
  assert.equal(inspectScope([a,a]).review,false);
  assert.equal(inspectScope([a,{id:'c',files:['test/p1-branch.test.mjs']}]).review,false);
});
for(const [name,subject,policy] of [['港口','港务所','船东支持港务所'],['剧院','剧团','停演导致剧团危机']]){
  test(name+' uses the same propagation rules in preview and actual world steps',()=>{
    const sim=injectTextIntoSim(createDefaultWorldSim(),subject).sim;
    const before=structuredClone(sim);
    const result=forecastWorld(sim,[policy],4);
    assert.ok(result.ok);assert.deepEqual(sim,before);
    const live=stepWorldSim(injectTextIntoSim(sim,policy).sim,4).sim;
    assert.deepEqual(result.projected,live);
    assert.ok(result.differences.some(d=>d.label.includes(subject)&&d.before!==null&&d.incoming.length));
  });
}
test('preview is read-only, actual world and reloaded save agree on the affected nodes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-frame-'));
  const options={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  let app,base;
  async function start(){app=createMondstadtRpgServer(options);base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;}
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  async function api(path,body){
    const r=await fetch(base+'/api/'+path,body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const v=await r.json();assert.ok(v.ok,v.code);return v;
  }
  const original=(await api('sim/state')).sim;
  const text='行会支持芙萝拉';
  const {worldComparison:preview}=await api('world-model/predict',{text,ticks:3});
  assert.equal(preview.ok,true);
  assert.deepEqual((await api('sim/state')).sim,original);
  assert.ok(preview.differences.some(d=>d.id==='act_flora'&&d.after<d.before));
  await api('world-model/commit',{text,expectedTick:original.tick});
  const actual=(await api('sim/step',{ticks:3})).sim;
  for(const d of preview.differences)assert.equal(actual.nodes.find(n=>n.id===d.id).pressure,d.after);
  await api('rp/save-slot',{slot:1});await api('sim/step',{ticks:2});
  await app.stop();await start();await api('rp/load-slot',{slot:1});
  assert.deepEqual((await api('sim/state')).sim,actual);
});
