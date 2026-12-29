import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {lifeWorld,lifeAction} from '../src/core/life.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {syncRpTurnIntoStudio} from '../src/core/studio_rp_bridge.mjs';

test('legacy schedules retain their position through a world tick, interaction or RP action',()=>{
  const rpState=createRpWorldState();
  const old=lifeWorld(createEmptyStudioState(),rpState);delete old.lifeTick;old.tick=4;
  const next=s=>lifeAction(s,{op:'step'}).state;
  for(const state of [applyStudioAction(old,{op:'tick_world',ticks:2}).state,
    applyStudioAction(old,{op:'solo_interact',actorId:'oc_1',sceneId:'sc_1',interactionId:'tend_quiet'}).state,
    syncRpTurnIntoStudio(old,{playerAction:'观察广场',rpState}).state]){
    assert.equal(state.lifeTick,4);assert.ok(state.tick>4);
    assert.equal(next(state).lifeTick,5);
    assert.equal(next(state).actors.venti.life.activity,next(old).actors.venti.life.activity);
  }
});

test('RP interleaving, undo and restored branches do not consume life steps or deliveries',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-clocks-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.ok(v.ok,v.code);return v;
  }
  const {studioRev:expectedRev,preset,projectId}=await api('subjects');
  await api('subjects/media',{expectedRev,preset,projectId,kind:'scene',id:'floral_whisper',sendWarning:{to:'windblume_plaza',delay:2}});
  const actor=v=>v.actors.find(a=>a.id==='venti');
  const step=()=>api('life',{op:'step'});
  await api('rp/save-slot',{slot:1});
  const direct=actor(await step());
  await api('rp/load-slot',{slot:1});
  await api('rp/turn',{offline:true,action:'观察广场'});
  const mixed=await step();
  assert.equal(mixed.turn,1);assert.equal(mixed.lifeTick,1);assert.equal(mixed.tick,2);
  assert.equal(actor(mixed).activity,direct.activity);assert.equal(actor(mixed).notice,null);
  await api('studio/action',{op:'studio_undo'});
  assert.equal((await api('life')).lifeTick,0);
  await api('studio/action',{op:'studio_redo'});
  const arrived=actor(await step()).notice;
  assert.equal(arrived.lifeReceived,2);assert.equal(arrived.received,3);
  await api('rp/turn',{offline:true,action:'继续观察'});
  const after=await api('life');assert.equal(after.lifeTick,2);assert.deepEqual(actor(after).notice,arrived);
  assert.equal((await api('subjects')).signalHistory.length,1);
});
