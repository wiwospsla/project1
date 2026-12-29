import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {lifeWorld,lifeAction} from '../src/core/life.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {dispatchSignal} from '../src/core/scene_signals.mjs';

const from='floral_whisper',to='windblume_plaza';
const initial=()=>lifeWorld(createEmptyStudioState(),createRpWorldState());
const send=s=>dispatchSignal(s,{from,to,delay:2,id:'one'}).state;
const step=s=>lifeAction(s,{op:'step'}).state;

test('only people in the destination on arrival receive a warning, with prior plans retained',()=>{
  const move=(s,actorId,sceneId)=>applyStudioAction(s,{op:'place_actor',actorId,sceneId}).state;
  const one=step(send(initial()));
  assert.equal(one.actors.venti.life.notice,undefined);
  const changed=move(move(one,'venti',from),'flora',to);
  const planned=lifeAction(changed,{op:'plan',actorId:'flora',action:'train'}).state;
  const two=step(planned);
  assert.equal(two.actors.venti.life.notice,undefined);
  assert.equal(two.actors.flora.life.notice.signalId,'one');
  assert.match(two.actors.flora.life.activity,/练习/);
  assert.equal(two.actors.amber.life.activity,'留意周围');
  assert.equal(two.cube.signalHistory.length,1);
  assert.equal(step(two).cube.signalHistory.length,1);
});
test('local time cannot consume a shared delivery and an absent destination keeps its message',()=>{
  const s=send(initial());
  const waiting={...s,activeGamelet:{actorId:'oc_1',sceneId:'sc_1',settled:false}};
  const local=lifeAction(waiting,{op:'localStep',sceneId:to,actorId:'venti'}).state;
  assert.deepEqual(local.cube,s.cube);
  const missing=structuredClone(s);delete missing.scenes[to];
  assert.equal(step(missing).cube.sceneSignals[0].remaining,2);
  assert.equal(dispatchSignal(s,{from,to,delay:0,id:'no'}).ok,false);
});
test('in-flight save, restart, delivery, repeated steps and restored branches preserve one delivery per timeline',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-signal-'));
  const opts={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  let app,base;
  async function start(){app=createMondstadtRpgServer(opts);base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;}
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});await start();
  async function api(path,body,status=200){
    const r=await fetch(base+'/api/'+path,body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await r.json();assert.equal(r.status,status,result.code);return result;
  }
  const {studioRev:expectedRev,preset,projectId}=await api('subjects');
  const msg={expectedRev,preset,projectId,kind:'scene',id:from,sendWarning:{to,delay:2}};
  await api('subjects/media',{...msg,projectId:'other'},409);
  const queued=await api('subjects/media',msg);
  assert.equal(queued.sceneSignals.length,1);await api('subjects/media',msg,409);
  const next=async()=> (await api('life',{op:'step'})).actors.find(a=>a.id==='venti');
  assert.equal((await next()).notice,null);
  await api('rp/save-slot',{slot:1});await app.stop();await start();
  for(const replay of [false,true]){
    if(replay)await api('rp/load-slot',{slot:1});
    const actor=await next();assert.equal(actor.notice.signalId,queued.sceneSignals[0].id);
    assert.equal(actor.activity,'留意周围');
    const later=await next();assert.equal(later.lifeLog.filter(l=>l.text.includes('预警来自')).length,1);
    const result=await api('subjects');assert.equal(result.sceneSignals.length,0);assert.equal(result.signalHistory.length,1);
  }
});
