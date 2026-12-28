import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function world(t){
  const d=mkdtempSync(join(tmpdir(),'p1-laws-'));
  const app=createMondstadtRpgServer({configDir:join(d,'config'),configPath:join(d,'config/app.json'),
    dbPath:join(d,'db.sqlite'),assetsDir:join(d,'assets'),dataPath:join(d,'data/user.json')});
  t.after(async()=>{await app.stop();rmSync(d,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  return async (path,body,status=200)=>{
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    const v=await r.json();assert.equal(r.status,status,v.code);return v;
  };
}
test('local curfew preview matches next life tick and leaves the flower shop unaffected',async t=>{
  const api=await world(t), control=await world(t);
  for(const call of [api,control]){
    await call('rp/turn',{offline:true,action:'看看广场'});
    await call('life',{op:'request',actorId:'amber'});
  }
  const base=await api('subjects');
  const rule={kind:'scene',id:'windblume_plaza',policy:'curfew',enabled:true,expectedRev:base.studioRev};
  const preview=await api('subjects/media',{...rule,preview:true,slot:'night'});
  assert.ok(preview.changes.length>0);
  assert.deepEqual((await api('subjects')),base);
  assert.deepEqual((await api('subjects/media',{...rule,slot:'morning',preview:true})).changes,[]);
  await api('subjects/media',rule);
  await api('studio/action',{op:'studio_undo'});
  assert.deepEqual((await api('subjects')).enabledRules,[]);
  await api('studio/action',{op:'studio_redo'});
  const changed=await api('life',{op:'step'}), plain=await control('life',{op:'step'});
  const actor=(view,id)=>view.actors.find(a=>a.id===id);
  assert.deepEqual(actor(changed,'flora'),actor(plain,'flora'));
  assert.equal(actor(changed,'amber').request.status,'done');
  assert.deepEqual((await api('subjects')).impacts,preview.changes);
  assert.equal(actor(changed,'venti').plan,'rest');
  assert.notEqual(actor(plain,'venti').plan,'rest');
  const v=await api('subjects');
  await api('subjects/media',{...rule,enabled:false,expectedRev:v.studioRev});
  await api('life',{op:'step'});
  assert.deepEqual((await api('subjects')).impacts,v.impacts);
});
