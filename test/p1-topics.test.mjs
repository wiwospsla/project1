import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('specific public topic survives selection but cannot be replayed after restriction or restore',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'topics-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.equal(r.status,status,v.code);return v;
  }
  await api('life',{op:'step'});
  const add=(text,disclosure='public')=>api('studio/action',{op:'add_belief_slot',actorId:'venti',bucket:'misreads',text,disclosure});
  await add('暗号','private');await add('晚会取消');await add('合唱队将解散');
  const read=()=>api('rp/state');
  const old=await read();assert.equal(old.topics.length,2);assert.doesNotMatch(JSON.stringify(old.topics),/暗号|误读/);
  const choose=state=>({action:'聊聊近况',delta:{topicId:state.topics[0].id}});
  await api('rp/save-slot',{slot:1});
  await add('晚会取消','private');
  await api('rp/turn',choose(old),409);assert.equal((await read()).state.turn,0);
  assert.doesNotMatch(JSON.stringify((await read()).topics),/晚会取消/);
  await api('rp/load-slot',{slot:1});await api('rp/turn',choose(old),409);
  const cmd=choose(await read());
  const selected=await api('rp/turn',cmd);
  assert.match(selected.turn.narration,/晚会取消/);assert.doesNotMatch(selected.turn.narration,/合唱队|暗号/);
  assert.equal(selected.state.variables.topicId,undefined);await api('rp/turn',cmd,409);
});
