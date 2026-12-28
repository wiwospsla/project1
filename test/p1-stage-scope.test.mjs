import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('stale stage cannot advance, load or overwrite a different project',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-stage-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,project,status=200){
    const headers={'Content-Type':'application/json'};
    if(project)headers['X-P1-Project']=project;
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers,body:JSON.stringify(body)});
    const data=await r.json();assert.equal(r.status,status,path+' '+data.code);return data;
  }
  await api('projects/import',{id:'alpha',name:'A'});
  const {projectId}=await api('rp/state');assert.equal(projectId,'alpha');
  await api('projects/import',{id:'beta',name:'B'});
  const before=await api('rp/state');const slots=await api('rp/slots');
  const action={action:'在原地等待',offline:true};
  for(const route of ['turn','undo','reset','save-slot','load-slot','set-var','lore','preset']){
    const result=await api('rp/'+route,{...action,slot:1},projectId,409);
    assert.equal(result.code,'STALE_PROJECT');
  }
  assert.deepEqual((await api('rp/state')).state,before.state);
  assert.deepEqual(await api('rp/slots'),slots);
  await api('projects/switch',{id:projectId});
  const done=await api('rp/turn',action,projectId);
  assert.equal(done.state.turn,1);assert.equal(done.projectId,projectId);
});
