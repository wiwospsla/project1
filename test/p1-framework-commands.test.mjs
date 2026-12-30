import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'p1-studio-command-'));
  const opts={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),dbPath:join(dir,'db.sqlite'),
    assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  let app,base;
  async function start(){app=createMondstadtRpgServer(opts);base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;}
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  async function api(path,body,status=200){
    const r=await fetch(base+'/api/'+path,body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await r.json();assert.equal(r.status,status,result.code);return result;
  }
  return {api,restart:async()=>{await app.stop();await start();}};
}
const scope=s=>({projectId:s.projectId,epoch:s.epoch,expectedRev:s.studioRev});
const step=s=>({...scope(s),op:'step_gamelet',commandId:'move-1',instanceId:s.activeGamelet.instanceId,
  playerMove:'press',rivalMove:'feint'});

test('same revision across projects cannot redirect a command',async t=>{
  const {api}=await fixture(t);
  async function start(id){
    await api('projects/import',{id,name:id});
    const s=await api('studio/state');
    assert.equal(s.projectId,id);
    assert.ok(s.epoch);
    return api('studio/action',{...scope(s),op:'launch_gamelet',type:'wits_duel',commandId:'start'});
  }
  const a=await start('alpha'),b=await start('beta');
  assert.equal(a.studioRev,b.studioRev);
  assert.equal((await api('studio/action',step(a),409)).code,'STALE_PROJECT');
  assert.equal((await api('studio/action',{...step(b),epoch:'other'},409)).code,'STALE_RUN');
  assert.equal((await api('studio/action',{...step(b),instanceId:'other'},409)).code,'STALE_GAMELET');
  const after=await api('studio/state');
  assert.deepEqual(after.activeGamelet,b.activeGamelet);
  assert.equal(after.studioRev,b.studioRev);
  assert.deepEqual(after.actors,b.actors);
});

test('simultaneous requests and restart replay one transaction',async t=>{
  const {api,restart}=await fixture(t);
  const submit=(body,status=200)=>api('studio/action',body,status);
  const s=await submit({...scope(await api('studio/state')),op:'launch_gamelet',type:'wits_duel',commandId:'start'});
  const cmd=step(s);
  const results=await Promise.all([submit(cmd),submit(cmd)]);
  assert.equal(results.filter(r=>r.replayed===true).length,1);
  assert.deepEqual(results[0].receipt,results[1].receipt);
  const after=await api('studio/state');
  assert.equal(after.studioRev,s.studioRev+1);
  assert.equal(after.activeGamelet.round,s.activeGamelet.round+1);
  assert.equal(after.undoCount,s.undoCount+1);
  await restart();
  assert.equal((await submit(cmd)).replayed,true);
  assert.equal((await submit({...cmd,playerMove:'guard'},409)).code,'COMMAND_CONFLICT');
  const current=await api('studio/state');
  for(const k of ['studioRev','activeGamelet','pendingGamelets','actors','undoCount'])assert.deepEqual(current[k],after[k],k);
});
