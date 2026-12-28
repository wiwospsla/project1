import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

test('same-preset projects resume their own turn, appearance, life and slots after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-project-life-'));
  const opts={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),dbPath:join(dir,'db.sqlite'),
    assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  let app,base;
  async function start(){app=createMondstadtRpgServer(opts);base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;}
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  async function api(path,body){
    const r=await fetch(base+'/api/'+path,body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const v=await r.json();assert.ok(r.ok,path+' '+v.code);return v;
  }
  const actorId='venti',preset='windblume';
  const actor=async()=> (await api('gallery')).actors.find(a=>a.id===actorId);
  async function wear(label){
    const edit=async patch=>api('gallery',{preset,actorId,expectedRev:(await actor()).rev,...patch});
    await edit({op:'addLook',label,dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='});
    const look=(await actor()).looks.at(-1);
    await edit({op:'wear',lookId:look.id});return look;
  }
  const view=async()=>{
    const rp=await api('rp/state');
    return {turn:rp.state.turn,tick:(await api('life')).tick,look:(await actor()).activeLookId,
      custom:rp.visuals.portraitCustom,portrait:rp.visuals.portraitCustom?rp.visuals.portrait:''};
  };
  const original=await view();
  await api('projects/import',{id:'alpha',name:'A'});
  await api('rp/turn',{action:'原地等待',offline:true});
  const a=await wear('甲');
  const {studioRev}=await api('subjects');
  await api('subjects/media',{kind:'scene',id:'windblume_plaza',channel:'image',slot:'night',expectedRev:studioRev,
    dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='});
  const night=async()=> (await api('subjects')).subjects.find(x=>x.kind==='scene'&&x.id==='windblume_plaza')
    .variants.find(x=>x.slot==='night').image;
  const image=await night();assert.ok(image.startsWith('/assets/'));
  await api('rp/save-slot',{slot:1});
  const first=await view();assert.equal(first.portrait,a.url);
  await api('projects/import',{id:'beta',name:'B'});
  const fresh=await view();assert.deepEqual(fresh,original);
  assert.notEqual(await night(),image);
  const assetId=image.split('/').at(-1).split('.')[0];
  const gc=await api('assets/gc',{dryRun:true});
  assert.ok(gc.referencedIds.includes(assetId));
  const response=await fetch(base+'/api/assets/gc',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({dryRun:false,assetIds:[assetId]})});
  assert.equal(response.status,409);assert.equal((await response.json()).code,'ASSET_REFERENCED');
  assert.ok((await actor()).looks.some(x=>x.id===a.id));
  const b=await wear('乙');await api('life',{op:'step'});await api('life',{op:'step'});
  const second=await view();assert.equal(second.look,b.id);
  await api('rp/save-slot',{slot:1});
  await app.stop();await start();
  const db=new DatabaseSync(opts.dbPath);
  try {
    db.exec(`CREATE TRIGGER interrupt_switch BEFORE DELETE ON project_runtime_v1 WHEN OLD.project='alpha'
      BEGIN SELECT RAISE(ABORT,'interrupted project switch'); END`);
    const failed=await fetch(base+'/api/projects/switch',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:'alpha'})});
    assert.equal(failed.status,500);
    assert.equal((await api('projects')).activeId,'beta');
    assert.deepEqual(await view(),second);
    await api('rp/load-slot',{slot:1});assert.deepEqual(await view(),second);
  } finally { db.exec('DROP TRIGGER IF EXISTS interrupt_switch');db.close(); }
  for(const [id,expected] of [['alpha',first],['beta',second],['default',original],['alpha',first]]){
    await api('projects/switch',{id});assert.deepEqual(await view(),expected);
  }
  await api('rp/load-slot',{slot:1});assert.deepEqual(await view(),first);
});
