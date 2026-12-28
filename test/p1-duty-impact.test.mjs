import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('preview and delivery agree on patrol source, place, tick and single effect',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'duty-impact-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body){
    const res=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const result=await res.json();assert.ok(result.ok,result.code);return result;
  }
  const actorId='jean';
  const source=(await api('life')).actors.find(a=>a.id===actorId).duty;
  const scheduled=await api('life',{op:'scheduleDuty',actorId,source});
  const {studioRev:expectedRev}=await api('subjects');
  const policy={kind:'scene',id:'favonius_plaza',policy:'patrol',enabled:true,expectedRev};
  const preview=async id=>(await api('subjects/media',{...policy,id,preview:true})).changes;
  assert.deepEqual(await preview('windblume_plaza'),[]);
  const changes=await preview(policy.id);
  assert.equal(changes.length,1);assert.equal(changes[0].actorId,actorId);assert.equal(changes[0].delta,5);
  assert.deepEqual(await api('life'),scheduled);
  await api('subjects/media',policy);
  await api('life',{op:'step'});
  const impacts=async()=> (await api('subjects')).impacts.filter(c=>c.ruleId===changes[0].ruleId);
  assert.deepEqual(await impacts(),changes);
  await api('life',{op:'step'});assert.deepEqual(await impacts(),changes);
});
