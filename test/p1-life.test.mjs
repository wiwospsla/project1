import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

import { lifeWorld, lifeAction } from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';

test('work differs by occupation, noise interrupts a routine and practice affects the scene', () => {
  const base = lifeWorld(createEmptyStudioState(), createRpWorldState());
  const noisy = structuredClone(base);
  noisy.scenes.windblume_plaza.dynamics.stocks['windblume_plaza.noise'].value = 80;
  const step = s => lifeAction(s,{op:'step'}).state;
  const calm = step(base);
  const alert = step(noisy);
  assert.match(calm.actors.venti.life.activity,/练习/);
  assert.match(calm.actors.flora.life.activity,/花束/);
  assert.equal(alert.actors.venti.life.activity,'留意周围');
  assert.deepEqual(alert.actors.flora,calm.actors.flora);
  const resting = step(lifeAction(base,{op:'plan',actorId:'venti',action:'rest'}).state);
  const noise = s => s.scenes.windblume_plaza.dynamics.stocks['windblume_plaza.noise'].value;
  assert.ok(noise(calm)>noise(resting));
});

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(),'p1-life-'));
  let app, base;
  const restart = async () => {
    await app?.stop();
    app = createMondstadtRpgServer({ lifeTestInterval:50, configDir:join(dir,'config'), configPath:join(dir,'config/app_config.json'),
      dataPath:join(dir,'data/user_data.json'), dbPath:join(dir,'data/db.sqlite'), assetsDir:join(dir,'assets') });
    base = `http://127.0.0.1:${(await app.start(0,'127.0.0.1')).port}`;
  };
  await restart();
  t.after(async () => { await app.stop(); rmSync(dir,{recursive:true,force:true}); });
  const api = async (route, body, status=200) => {
    const r = await fetch(`${base}/api/${route}`, body && {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
    });
    const d = await r.json(); assert.equal(r.status,status,d.code); return d;
  };
  const life = body => api('life',body);
  const enable = enabled => life({op:'configure',enabled,intervalMs:10000});
  return {api, life, enable, restart};
}

test('server ticks in silence, pause survives restart and never advances player dialogue', async t => {
  const {api,life,enable,restart} = await start(t);
  const initial = await life();
  assert.equal(initial.enabled,false);
  await life({op:'plan',actorId:'venti',action:'train'});
  await enable(true);
  await delay(340);
  const after = await enable(false);
  assert.ok(after.tick > initial.tick);
  assert.equal(after.actors.find(a=>a.id==='venti').lifeLog[0].text.includes('练习'),true);
  await delay(180);
  assert.deepEqual(await life(), after);
  await restart();
  assert.deepEqual(await life(), after);
  assert.equal((await api('rp/state')).state.turn,0);
  const before = await api('studio/action',{op:'studio_undo'});
  assert.equal(before.tick,0);
  const redo = await api('studio/action',{op:'studio_redo'});
  assert.equal(redo.tick,after.tick);
});

test('an emerging encounter waits for the player; no silent resolution', async t => {
  const {api,life,enable} = await start(t);
  const op = body => api('studio/action',body);
  await op({op:'cube_upsert_iceberg',id:'gate',emergence:74,ratePerTick:2});
  await op({op:'cube_upsert_bundle',id:'request',icebergRef:'gate',effectFacet:{commands:[
    {op:'launch_gamelet',gameletType:'wits_duel',title:'议事请求'}]}});
  await enable(true);
  await delay(330);
  const waiting = await life();
  assert.match(waiting.waiting,/议事请求/);
  assert.equal(waiting.tick,1);
  assert.equal((await api('life',{op:'step'},409)).code,'AWAIT_PLAYER');
  assert.equal((await api('studio/state')).activeGamelet.round,0);
  await enable(false);
});

test('life actions and branch restoration have the same actor and progress',async t=>{
  const {life,api}=await start(t);
  const act = actorId => life({op:'interact',actorId,interactionId:'train_skill',note:'打磨基本功'});
  const saved=await act('venti');
  await api('rp/save-slot',{slot:1});
  await api('studio/action',{op:'save_au_branch',id:'a'});
  await act('flora');
  await api('studio/action',{op:'load_au_branch',id:'a'});
  assert.deepEqual(await life(),saved);
  await life({op:'step'});
  await api('rp/load-slot',{slot:1});
  assert.deepEqual(await life(),saved);
  await api('rp/preset',{preset:'dsmp_s2'});
  const other=await life();
  assert.equal(other.companionId,'techno');
  assert.ok(!other.actors.some(a=>a.id==='venti'));
});
