import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('refresh confirms only the scoped receipt without revealing the original request or replaying it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-refresh-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,headers={}){
    const res=await fetch(`http://127.0.0.1:${port}/api/${path}`,{method:body?'POST':'GET',
      headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    assert.equal(res.status,200);return res.json();
  }
  await api('projects/import',{id:'alpha',name:'A'});
  const {epoch,projectId}=await api('rp/state');
  const commandId='lost-response';
  const headers={'X-P1-Project':projectId,'X-P1-Epoch':epoch,'X-P1-Receipt':commandId};
  const refresh=()=>api('rp/state',undefined,headers);
  assert.equal((await refresh()).previousReceipt,null);
  await api('rp/save-slot',{slot:1});
  const action={action:'等到日落',offline:true,commandId,epoch};
  const {receipt}=await api('rp/turn',action);
  await api('rp/turn',{...action,commandId:'another'});
  const later=await refresh();
  assert.deepEqual(later.previousReceipt,{commandId,projectId,epoch,turn:1});
  assert.equal(later.state.turn,2);
  assert.equal((await api('rp/state')).previousReceipt,undefined);
  assert.equal((await api('life')).tick,2);
  await api('projects/import',{id:'beta',name:'B'});
  assert.equal((await refresh()).previousReceipt,undefined);
  await api('projects/switch',{id:'alpha'});
  assert.deepEqual((await refresh()).previousReceipt,receipt);
  await api('rp/load-slot',{slot:1});
  assert.equal((await refresh()).previousReceipt,undefined);
  assert.equal((await refresh()).state.turn,0);
});
