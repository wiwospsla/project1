import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('two editors can survive a heartbeat but cannot overwrite a competing edit or a restored branch',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-rev-'));
  const app=createMondstadtRpgServer({dbPath:join(dir,'db'),assetsDir:join(dir,'assets'),
    configPath:join(dir,'config/app.json'),dataPath:join(dir,'data/user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0);
  async function api(path,body,code=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`, body && {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const d=await r.json();assert.equal(r.status,code,d.code);return d;
  }
  const [a,b]=await Promise.all([api('subjects'),api('subjects')]);
  const step=()=>api('life',{op:'step'});
  await step();await step();
  const bind={kind:'scene',id:'windblume_plaza',channel:'image',slot:'night'};
  const dataUrl='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  const saved=await api('subjects/media',{...bind,dataUrl,expectedRev:a.studioRev});
  assert.equal((await api('life')).tick,2);
  await step();
  const clear=(v,status)=>api('subjects/media',{...bind,clear:true,expectedRev:v.studioRev},status);
  await clear(b,409);
  await api('studio/action',{op:'save_au_branch',id:'withnight'});
  await clear(await api('subjects'),200);
  const stale=await api('subjects');
  await api('studio/action',{op:'load_au_branch',id:'withnight'});
  await step();await clear(stale,409);
  const picture=v=>v.subjects.find(x=>x.id===bind.id).variants.find(x=>x.slot==='night').image;
  assert.ok(picture(saved));assert.equal(picture(await api('subjects')),picture(saved));
});
