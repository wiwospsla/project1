import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {lifeScope} from '../src/core/life_scope.mjs';

test('shared links propagate across locations and stop at preset boundaries',()=>{
  const scenes={},actors={};
  for(const id of ['a','b','c','d']){scenes[id]={id,occupants:[id]};actors[id]={id};}
  const sharedResources=['ab','bc','ca','cd'].map(pair=>({scenes:[...pair],preset:pair==='cd'?'other':'current'}));
  const s={preset:'current',scenes,actors,activeGamelet:{actorId:'a',sceneId:'a'},cube:{sharedResources}};
  const scope=lifeScope(s);
  assert.deepEqual(scope.open,['d']);assert.equal(scope.reasons.c,'共用资源等待决定');
  assert.equal(lifeScope({...s,cube:{sharedResources:sharedResources.slice(0,2)}}).reasons.c,'共用资源等待决定');
});

test('shared ferry locks a remote area through save/load; unlinking permits a local step',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-links-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);return v;
  }
  const st=await api('studio/state');
  await api('studio/action', {
    op: 'launch_gamelet', type: 'wits_duel', title: '等待',
    projectId: st.projectId, epoch: st.epoch, expectedRev: st.studioRev, commandId: 'world-deps-launch-1',
  });
  const id='windblume_plaza',peer='sc_1';
  const {studioRev:expectedRev,projectId,preset}=await api('subjects');
  const link={kind:'scene',id,expectedRev,projectId,preset,resourceLink:{peer,enabled:true,label:'渡船'}};
  await api('subjects/media',{...link,projectId:'foreign'},409);
  const linked=await api('subjects/media',link);assert.equal(linked.sharedResources.length,1);
  const cmd={op:'localStep',actorId:'venti',sceneId:id,projectId,preset,expectedRev:linked.studioRev};
  assert.equal((await api('life',cmd,409)).code,'LOCAL_STEP_BLOCKED');
  await api('rp/save-slot',{slot:1});
  const unlink=async()=>api('subjects/media',{...link,id:peer,expectedRev:(await api('subjects')).studioRev,
    resourceLink:{peer:id,label:'渡船',enabled:false}});
  const unlinked=await unlink();assert.equal(unlinked.sharedResources.length,0);
  await api('life',{...cmd,expectedRev:unlinked.studioRev});
  await api('rp/load-slot',{slot:1});
  const restored=await api('life');
  assert.equal(restored.actors.find(a=>a.id==='venti').localReason,'共用资源等待决定');
  assert.equal(restored.actors.find(a=>a.id==='jean').localReason,'可单独推进');
  assert.equal((await api('subjects')).sharedResources.length,1);
});
