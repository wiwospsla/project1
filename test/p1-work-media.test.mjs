import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('same preset media views identify the current project across switches',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-media-scope-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    assert.equal(r.status,200);return r.json();
  }
  for(const [op,id] of [['import','alpha'],['import','beta'],['switch','alpha']]){
    await api('projects/'+op,{id,name:id});
    for(const endpoint of ['subjects','gallery','works?catalog=1']){
      const result=await api(endpoint);
      assert.equal(result.projectId,id);assert.equal(result.preset,'windblume');
    }
  }
});
