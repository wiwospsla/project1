import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {makeBoard} from '../src/core/direction.mjs';

test('work copies keep independent revisions and images across restart and project changes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-work-copy-'));
  const options={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),dbPath:join(dir,'db.sqlite'),
    assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  let app,url;
  async function start(){
    app=createMondstadtRpgServer(options);
    const {port}=await app.start(0,'127.0.0.1');
    url=`http://127.0.0.1:${port}`;
  }
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  async function api(path,body,rejected=false){
    const endpoint=path==='board' && (body?.op==='copy'||body?.workId!==undefined)?'works':path.replace('board?','works?');
    const r=await fetch(url+'/api/'+endpoint,body && {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const value=await r.json();
    if(rejected)assert.ok([400,404,409].includes(r.status),JSON.stringify(value));
    else assert.ok(r.ok,JSON.stringify(value));
    return value;
  }
  const catalog=()=>api('board?catalog=1');
  const {preset,projectId}=await catalog();
  const input={preset,projectId,board:makeBoard('旧稿。'),text:'旧稿。'};
  const old=await api('board',{...input,expectedRev:0});
  const copy={...input,op:'copy',title:'同名'};
  const a=await api('board',copy),b=await api('board',copy);
  assert.ok(a.workId && b.workId);assert.notEqual(a.workId,b.workId);
  const list=await catalog();
  assert.equal(list.works.length,2);assert.ok(list.works.every(w=>!w.board && w.title==='同名'));
  const scope={preset,projectId,workId:a.workId,expectedRev:a.rev};
  const {url:image}=await api('board',{...scope,op:'shotImage',field:'actorId',
    dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='});
  const board=makeBoard('另一个结局。');
  board.shots[0].actorId=image;board.shots[0].locked=true;
  const edit={...scope,board,text:'另一个结局。'};
  const saved=await api('board',edit);
  assert.equal(saved.rev,a.rev+1);
  await api('board',edit,true);
  await api('board',{...edit,projectId:'wrong',expectedRev:saved.rev},true);
  await api('board',{...edit,workId:'',expectedRev:old.rev},true);
  await api('works',{...edit,workId:undefined,expectedRev:old.rev},true);
  await api('works',{...edit,projectId:undefined,expectedRev:saved.rev},true);
  const wrong=await fetch(url+'/api/board',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...edit,expectedRev:old.rev})});
  assert.equal(wrong.status,400);
  await app.stop();await start();
  const read=id=>'board?workId='+id;
  assert.deepEqual(await api(read(a.workId)),saved);
  assert.deepEqual(await api(read(b.workId)),b);
  assert.deepEqual(await api('board'),old);
  assert.equal((await fetch(url+image)).status,200);
  assert.equal((await api('assets/audit')).gcPlan.deletableIds.length,0);
  await api('projects/import',{name:'Other',id:'other',preset});
  assert.equal((await catalog()).works.length,0);
  await api(read(a.workId),null,true);
  await api('board',{...edit,expectedRev:saved.rev},true);
  await api('board',copy,true);
});
