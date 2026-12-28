import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {makeBoard, editBoard} from '../src/core/direction.mjs';

test('shot image survives reopening without changing world art or overwriting a newer board',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-shot-'));
  const options={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),dbPath:join(dir,'db.sqlite'),
    assetsDir:join(dir,'assets'), dataPath:join(dir,'user.json')};
  let app,url;
  async function start(){
    app=createMondstadtRpgServer(options);
    const {port}=await app.start(0,'127.0.0.1');
    url=`http://127.0.0.1:${port}`;
  }
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  const get=async path=>(await fetch(url+'/api/'+path)).json();
  const initial=await get('board'), world=await get('rp/state');
  const post=async(body,status=200)=>{
    const r=await fetch(url+'/api/board',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({preset:initial.preset,expectedRev:initial.rev,...body})});
    assert.equal(r.status,status);return r.json();
  };
  const upload={op:'shotImage',field:'actorId',dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='};
  await post({...upload,field:'sound'},400);
  const image=await post(upload);
  assert.deepEqual(await get('board'),initial);
  const text='清晨。\n修钟师：等一下。';
  const board=makeBoard(text,{style:'film',actorId:'venti'});
  const second=board.shots[1].id;
  const changed=editBoard(board,{type:'patch',id:second,patch:{actorId:image.url}}).board;
  const locked=editBoard(changed,{type:'lock',id:second,locked:true}).board;
  const saved=await post({text,board:locked});
  await app.stop();await start();
  await post(upload,409);await post({text,board},409);
  assert.deepEqual(await get('board'),saved);
  assert.equal(saved.board.shots[0].actorId,'venti');
  assert.equal(saved.board.shots[1].actorId,image.url);
  assert.equal((await fetch(url+image.url)).status,200);
  assert.equal((await get('assets/audit')).gcPlan.deletableIds.length,0);
  assert.deepEqual((await get('rp/state')).visuals,world.visuals);
});
