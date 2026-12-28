import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {makeBoard} from '../src/core/direction.mjs';

test('same-name profile drafts and shot edits stay isolated after a second editor saves',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-drafts-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'data/user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  const call=async (path,body,status=200)=>{
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body && {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    const result=await r.json(); assert.equal(r.status,status,result.code); return result;
  };
  const {preset}=await call('gallery');
  const create=async()=> (await call('gallery',{op:'create',name:'修钟师',preset})).createdId;
  const a=await create(),b=await create();
  const save=(actorId,bio,status)=>call('gallery',{preset,actorId,op:'profile',expectedRev:0,profile:{bio}},status);
  await save(a,'第一份');await save(b,'第二份');await save(a,'过期修改',409);
  const {actors}=await call('gallery');
  assert.equal(actors.find(x=>x.id===a).profile.bio,'第一份');
  assert.equal(actors.find(x=>x.id===b).profile.bio,'第二份');
  const board=makeBoard('等一拍。');
  const draft={preset,board,expectedRev:0,text:'等一拍。'};
  const current=await call('board',draft);
  for(const text of ['旧稿','旧稿继续编辑']) await call('board',{...draft,text},409);
  assert.deepEqual(await call('board'),current);
});
