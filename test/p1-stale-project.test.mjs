import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('stale gallery and life controls refuse same-preset writes without changing the active project',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-stale-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    const data=await r.json();assert.equal(r.status,status,data.code);return data;
  }
  await api('projects/import',{id:'alpha',name:'A'});
  const {projectId,preset,actors}=await api('gallery');
  const scope={projectId,preset,actorId:'venti',expectedRev:actors.find(a=>a.id==='venti').rev};
  await api('projects/import',{id:'beta',name:'B'});
  const before=await api('life');const gallery=await api('gallery');
  assert.equal(before.projectId,'beta');assert.equal(before.preset,preset);
  for(const [path,patch] of [['gallery',{op:'wear',lookId:''}],['gallery',{op:'profile',profile:{bio:'旧稿'}}],
    ['life',{op:'configure',enabled:true}],['life',{op:'step'}],['life',{op:'plan',action:'train'}],['life',{op:'talk',note:'旧话'}]]){
    assert.equal((await api(path,{...scope,...patch},409)).code,'STALE_PROJECT');
  }
  assert.deepEqual(await api('life'),before);
  assert.deepEqual(await api('gallery'),gallery);
  await api('projects/switch',{id:projectId});
  const resumed=await api('life',{...scope,op:'plan',action:'train'});
  assert.equal(resumed.actors.find(a=>a.id==='venti').plan,'train');
});
