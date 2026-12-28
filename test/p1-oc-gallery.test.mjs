import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function setup(t) {
  const d=mkdtempSync(join(tmpdir(),'p1-closet-'));
  const app=createMondstadtRpgServer({configDir:join(d,'config'),configPath:join(d,'config/app.json'),
    dbPath:join(d,'db.sqlite'),assetsDir:join(d,'assets'),dataPath:join(d,'data/user.json')});
  t.after(async()=>{await app.stop();rmSync(d,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  return async (path,body,status=200)=>{
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({preset:'windblume',...body})});
    const v=await r.json();assert.equal(r.status,status,v.code);return v;
  };
}
const look={op:'addLook',label:'雨夜',category:'daily',x:14,y:-10,zoom:1.2,
  dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='};
test('original profile persists across save rewind, look is reversible, GC preserves the gallery',async t=>{
  const api=await setup(t);
  const get=v=>v.actors.find(a=>a.id==='venti');
  const change=(expectedRev,body,status)=>api('gallery',{actorId:'venti',expectedRev,...body},status);
  const base=(await api('rp/state')).visuals.portrait;
  await api('rp/save-slot',{slot:1});
  const first=get(await change(0,look));
  const item=first.looks[0];
  assert.ok(item.url);
  await change(0,{op:'wear',lookId:item.id},409);
  assert.equal((await api('assets/audit')).gcPlan.deletableIds.length,0);
  await change(1,{op:'wear',lookId:item.id});
  const stage=(await api('rp/state')).visuals;
  assert.equal(stage.portrait,item.url);
  assert.deepEqual(stage.framing,{x:14,y:-10,zoom:1.2});
  await change(2,{op:'profile',profile:{bio:'我的原始设定'}});
  await api('rp/load-slot',{slot:1});
  assert.equal((await api('rp/state')).visuals.portrait,base);
  const back=get(await api('gallery'));
  assert.equal(back.profile.bio,'我的原始设定');assert.equal(back.looks[0].id,item.id);assert.equal(back.activeLookId,'');
});
test('independent namesakes keep distinct originals and reject each other’s look ids',async t=>{
  const api=await setup(t);
  await api('rp/save-slot',{slot:1});
  const create=async()=> (await api('gallery',{op:'create',name:'小夏'})).createdId;
  const a=await create(),b=await create();assert.notEqual(a,b);
  const g=await api('gallery',{actorId:a,expectedRev:0,...look});
  const id=g.actors.find(x=>x.id===a).looks[0].id;
  assert.equal(g.actors.find(x=>x.id===b).looks.length,0);
  await api('gallery',{actorId:b,expectedRev:0,op:'wear',lookId:id},400);
  await api('rp/load-slot',{slot:1});
  const archived=(await api('gallery')).actors.find(x=>x.id===a);
  assert.ok(archived.archived);
  assert.equal(archived.looks[0].id,id);
  assert.ok(!(await api('life')).actors.some(x=>x.id===a));
  await api('gallery',{op:'join',actorId:a,expectedRev:archived.rev});
  assert.ok((await api('life')).actors.some(x=>x.id===a));
});
