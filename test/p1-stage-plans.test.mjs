import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('only a current offered plan choice can change life; RP undo restores both',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'plan-rp-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);
    if(path==='life')Object.assign(v,{expectedRev:Number(r.headers.get('X-P1-Life-Revision')),epoch:r.headers.get('X-P1-Life-Epoch')});
    return v;
  }
  const actorId='venti',get=v=>v.actors.find(a=>a.id===actorId).invitation;
  const act=(v,action)=>api('life',{op:'planTogether',action,actorId,inviteId:get(v).id,expectedRev:v.expectedRev,
    epoch:v.epoch,projectId:v.projectId,preset:v.preset});
  const talk=async()=>{
    const topic=(await api('rp/state')).topics.find(x=>x.label==='聊聊我们的约定');
    return (await api('rp/turn',{action:'聊聊近况',delta:{topicId:topic.id},offline:true})).turn.choices;
  };
  await api('life',{op:'interact',actorId,interactionId:'tend_quiet'});
  const booked=await act(await api('life',{op:'step'}),'book');
  const [later,cancel]=await talk();
  assert.equal(later.label,'推迟一步');assert.equal(cancel.label,'取消这次约定');
  await api('rp/turn',{...later,action:cancel.action},409);
  await api('rp/turn',{...later,delta:{...later.delta,trust:100}},409);
  const response=await api('rp/turn',later);
  assert.match(response.turn.narration,/已经改期/);
  assert.equal(get(await api('life')).due,get(booked).due+1);
  await api('rp/turn',later,409);
  await api('rp/undo',{});
  assert.deepEqual(get(await api('life')),get(booked));
  await api('rp/turn',cancel,409);
  const [,obsolete]=await talk();
  const moved=await act(await api('life'),'postpone');
  await api('rp/turn',obsolete,409);
  assert.deepEqual(get(await api('life')),get(moved));
  const [,fresh]=await talk();
  const final=await api('rp/turn',fresh);
  assert.match(final.turn.narration,/已取消/);
  assert.equal(get(await api('life')).status,'cancelled');
  assert.ok(!(await talk()).some(c=>c.label==='推迟一步'));
});
