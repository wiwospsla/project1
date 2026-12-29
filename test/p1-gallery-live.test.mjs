import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('gallery placement shares the live actor and rejects stale actions across branches and projects',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gallery-clock-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);return v;
  }
  const {projectId,preset}=await api('gallery');
  const g=await api('gallery',{op:'create',projectId,preset,name:'初见'});
  const actorId=g.createdId,find=v=>v.actors.find(a=>a.id===actorId);
  const place={op:'place',actorId,projectId,preset,expectedRev:find(g).rev,epoch:g.epoch,sceneId:g.places[0].id,studioRev:g.studioRev};
  const live=await api('gallery',place);
  assert.equal(find(live).location,g.places[0].name);
  await api('gallery',place,409);
  const action={op:'interact',actorId,interactionId:'train_skill',epoch:live.epoch,projectId,preset};
  await api('life',action);
  await api('rp/save-slot',{slot:1});
  const next=await api('life',{op:'step'});
  assert.equal(find(next).invitation.status,'open');
  assert.deepEqual(find(next).invitation,find(await api('gallery')).invitation);
  await api('rp/load-slot',{slot:1});
  const before=await api('gallery');
  await api('life',action,409);
  await api('life',{...action,op:'configure',enabled:true,intervalMs:10000},409);
  assert.deepEqual(find(await api('gallery')),find(before));
  assert.equal((await api('gallery')).clock.enabled,false);
  await api('projects/import',{id:'other_gallery',name:'不同工程'});
  await api('life',action,409);
});
