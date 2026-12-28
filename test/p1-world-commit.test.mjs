import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('a world preview protects the exact inputs and project, including changes within the same tick',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-world-commit-'));
  const options={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  const app=createMondstadtRpgServer(options);
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const result=await r.json();assert.equal(r.status,status,result.code);return result;
  }
  const input={text:'行会支持芙萝拉',kind:'policy',ticks:5};
  async function preview(){
    const {previewBasis,baseTick}=await api('world-model/predict',input);
    assert.ok(previewBasis);return {...input,previewBasis,expectedTick:baseTick};
  }
  const a=await preview();
  const reject=async change=>assert.equal((await api('world-model/commit',change,409)).code,'STALE_FORECAST');
  await reject({...a,text:'另一份计划'});
  await reject({...a,ticks:1});
  await reject({...a,applyOc:false});
  const {sim}=await api('sim/inject',{text:'港口封航'});
  assert.equal(sim.tick,a.expectedTick);await reject(a);
  assert.deepEqual((await api('sim/state')).sim,sim);
  const fresh=await preview();
  const committed=await api('world-model/commit',fresh);
  assert.ok(committed.sim.nodes.some(n=>n.summary===input.text));
  await reject(fresh);
  await api('projects/import',{id:'alpha',name:'A'});
  const alpha=await preview();
  await api('projects/import',{id:'beta',name:'B'});
  await reject(alpha);
  assert.ok(!(await api('sim/state')).sim.nodes.some(n=>n.summary===input.text));
  const stacked=await api('world-model/predict',{interventions:[input,input]});
  assert.equal(stacked.previewBasis,null);
});
