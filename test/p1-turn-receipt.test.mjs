import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'p1-receipt-'));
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
  const progress=async()=>[(await api('rp/state')).state.turn,(await api('life')).tick];
  return {api,progress,restart:async()=>{await app.stop();await start();},dbPath:opts.dbPath};
}
const wait={action:'在原地等待',offline:true,commandId:'wait-1'};
test('one offline command across simultaneous calls, restart and later actions',async t=>{
  const {api,progress,restart}=await fixture(t);
  const results=await Promise.all([api('rp/turn',wait),api('rp/turn',wait)]);
  assert.equal(results.filter(r=>r.replayed).length,1);
  assert.deepEqual(results[0].receipt,results[1].receipt);
  assert.deepEqual(await progress(),[1,1]);
  await restart();
  const replay=await api('rp/turn',{commandId:wait.commandId,offline:true,action:wait.action});
  assert.equal(replay.replayed,true);assert.deepEqual(replay.receipt,results[0].receipt);
  assert.equal((await api('rp/turn',{...wait,action:'离开'},409)).code,'COMMAND_CONFLICT');
  await api('rp/turn',{...wait,commandId:'wait-2'});
  assert.deepEqual((await api('rp/turn',wait)).receipt,replay.receipt);
  assert.deepEqual(await progress(),[2,2]);
  await api('rp/undo',{});
  assert.equal((await api('rp/turn',wait,409)).code,'STALE_RUN');
  assert.deepEqual(await progress(),[1,1]);
});
test('a loaded save rejects a delayed first submission and a replay from the old run',async t=>{
  const {api,progress}=await fixture(t);
  const {epoch}=await api('rp/state');assert.ok(epoch);
  await api('rp/save-slot',{slot:1});
  await api('rp/turn',{...wait,epoch});
  const restored=await api('rp/load-slot',{slot:1});assert.notEqual(restored.epoch,epoch);
  for(const commandId of ['wait-1','never-arrived']){
    assert.equal((await api('rp/turn',{...wait,commandId,epoch},409)).code,'STALE_RUN');
  }
  assert.deepEqual(await progress(),[0,0]);
  await api('rp/turn',{...wait,epoch:restored.epoch,commandId:'fresh'});
  assert.deepEqual(await progress(),[1,1]);
});
test('the same command number in another project has its own receipt',async t=>{
  const {api,progress}=await fixture(t);
  await api('projects/import',{id:'alpha',name:'A'});
  const a=await api('rp/turn',wait);
  await api('projects/import',{id:'beta',name:'B'});
  const b=await api('rp/turn',wait);
  assert.equal(a.receipt.projectId,'alpha');assert.equal(b.receipt.projectId,'beta');
  assert.deepEqual(await progress(),[1,1]);
  await api('projects/switch',{id:'alpha'});
  assert.deepEqual((await api('rp/turn',wait)).receipt,a.receipt);
  assert.deepEqual(await progress(),[1,1]);
});
test('failed receipt insert rolls back the world, life and automatic slot',async t=>{
  const {api,progress,dbPath}=await fixture(t);
  const before=await api('rp/slots');
  const db=new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON rp_kv WHEN instr(NEW.key,'turn-receipt-v1')>0
      BEGIN SELECT RAISE(ABORT,'simulate receipt failure'); END`);
    await api('rp/turn',wait,500);
    assert.deepEqual(await progress(),[0,0]);assert.deepEqual(await api('rp/slots'),before);
  }finally{db.exec('DROP TRIGGER IF EXISTS reject_receipt');db.close();}
  assert.equal((await api('rp/turn',wait)).receipt.turn,1);
  assert.deepEqual(await progress(),[1,1]);
});
