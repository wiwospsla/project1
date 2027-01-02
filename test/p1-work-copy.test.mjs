import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {makeBoard} from '../src/core/direction.mjs';
import {createKvPartsStore,readKvJsonForAnyKey} from '../src/infrastructure/kv_parts_store.mjs';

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

test(
  'POST /api/works op=copy supports opt-in idempotent receipts, conflict, restart,'
    + ' scope/epoch checks, source removal replay, and legacy no-command compatibility',
  async t => {
  const dir=mkdtempSync(join(tmpdir(),'p1-work-copy-receipt-'));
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
  async function api(path,body,status=200){
    const r=await fetch(url+'/api/'+path,body && {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const value=await r.json();
    assert.equal(r.status,status,`${path} status ${r.status} != ${status}: ${JSON.stringify(value)}`);
    return value;
  }
  const catalog=()=>api('works?catalog=1');
  const {preset,projectId}=await catalog();
  let state=await api('studio/state');
  const epoch=state.epoch;
  const scope=s=>({projectId:s.projectId,epoch:s.epoch,expectedRev:s.studioRev});

  // 1. No-command legacy behavior: repeated copy creates distinct works and omits receipt/replayed
  const legacyBody={op:'copy',preset,projectId,title:'无回执旧版',board:makeBoard('旧版自由稿。'),text:'旧版自由稿。'};
  const l1=await api('works',legacyBody);
  const l2=await api('works',legacyBody);
  assert.notEqual(l1.workId,l2.workId);
  assert.equal(l1.receipt,undefined);
  assert.equal(l1.replayed,undefined);
  assert.equal(l2.receipt,undefined);
  assert.equal(l2.replayed,undefined);
  assert.equal((await catalog()).works.length,2);

  // 2. Invalid commandId, missing/empty/stale epoch, alias conflict/match, and wrong projectId are rejected without creating a work
  assert.equal((await api('works',{...legacyBody,commandId:'bad id with spaces',epoch},400)).code,'INVALID_COMMAND_ID');
  assert.equal((await api('works',{...legacyBody,commandId:'missing-ep'},400)).code,'INVALID_COMMAND');
  assert.equal((await api('works',{...legacyBody,requestId:'missing-ep-req'},400)).code,'INVALID_COMMAND');
  assert.equal((await api('works',{...legacyBody,commandId:'empty-ep',epoch:''},400)).code,'INVALID_COMMAND');
  assert.equal((await api('works',{...legacyBody,commandId:'blank-ep',epoch:'   '},400)).code,'INVALID_COMMAND');
  assert.equal((await api('works',{...legacyBody,commandId:'nonstring-ep',epoch:123},400)).code,'INVALID_COMMAND');
  assert.equal((await api('works',{...legacyBody,commandId:'alias-a',requestId:'alias-b',epoch},400)).code,'INVALID_COMMAND_ID');
  assert.equal((await api('works',{...legacyBody,commandId:'stale-ep',epoch:'wrong-epoch'},409)).code,'STALE_RUN');
  assert.equal((await api('works',{...legacyBody,commandId:'wrong-proj',projectId:'wrong-project',epoch},409)).code,'WORK_SCOPE_MISMATCH');
  assert.equal((await catalog()).works.length,2);
  // Same value for commandId and requestId is accepted and replays idempotently
  const aliasMatchBody={...legacyBody,commandId:'alias-same-1',requestId:'alias-same-1',epoch,title:'别名同值副本'};
  const am1=await api('works',aliasMatchBody);
  const am2=await api('works',aliasMatchBody);
  assert.equal(am1.replayed,false);
  assert.equal(am2.replayed,true);
  assert.equal(am1.workId,am2.workId);
  assert.equal(am1.receipt.commandId,'alias-same-1');
  assert.equal((await catalog()).works.length,3);
  const baseCount=3;

  // 3. Create a public gamelet settlement source so we can test source removal after commit still replaying
  state=await api('studio/action',{...scope(state),op:'create_scene',id:'sc_pub_rcpt',name:'回执广场',visibility:'public'});
  state=await api('studio/action',{...scope(state),op:'launch_gamelet',type:'wits_duel',title:'回执辩论',commandId:'rcpt-launch-1'});
  const instId=state.activeGamelet.instanceId;
  for(let i=1;i<=3;i++){
    state = await api('studio/action', {
      ...scope(state), op: 'step_gamelet', instanceId: instId,
      commandId: `rcpt-step-${i}`, playerMove: 'press', rivalMove: 'press',
    });
  }
  const evId=state.lastResult.eventId;
  const evVer=state.lastResult.eventVersion;

  // 4. Fresh command failing (non-existent source event) does NOT record a receipt and does NOT create a work
  const failingCmd={
    op:'copy',preset,projectId,epoch,commandId:'cmd-fail-then-ok',title:'先失败后重试',
    sourceEventId:'missing-event',sourceVersion:1,
  };
  assert.equal((await api('works',failingCmd,404)).code,'SOURCE_EVENT_NOT_FOUND');
  assert.equal((await catalog()).works.length,baseCount);
  // Retrying the same commandId with valid source succeeds (proving no receipt was persisted on failure)
  const retryAfterFail=await api('works',{...failingCmd,sourceEventId:evId,sourceVersion:evVer});
  assert.equal(retryAfterFail.replayed,false);
  assert.equal(retryAfterFail.receipt.commandId,'cmd-fail-then-ok');
  assert.equal(retryAfterFail.receipt.projectId,projectId);
  assert.equal(retryAfterFail.receipt.epoch,epoch);
  assert.equal(retryAfterFail.receipt.turn,1);
  assert.equal(retryAfterFail.sourceRef.eventId,evId);
  assert.equal((await catalog()).works.length,baseCount+1);

  // 5. Command-aware copy with source: concurrent/exact replay returns original full creation payload and workId
  const cmdCopy={
    op:'copy',preset,projectId,epoch,commandId:'cmd-source-copy-1',title:'幂等来源副本',
    sourceEventId:evId,sourceVersion:evVer,
  };
  const [c1,c2]=await Promise.all([api('works',cmdCopy),api('works',cmdCopy)]);
  assert.equal(c1.workId,c2.workId);
  assert.deepEqual(c1.receipt,c2.receipt);
  assert.equal(c1.receipt.commandId,'cmd-source-copy-1');
  assert.deepEqual([c1.replayed,c2.replayed].sort(),[false,true]);
  const created=c1.replayed?c2:c1;
  const replayed=c1.replayed?c1:c2;
  const {replayed:_r1,...createdCore}=created;
  const {replayed:_r2,...replayedCore}=replayed;
  assert.deepEqual(replayedCore,createdCore);
  assert.equal((await catalog()).works.length,baseCount+2);

  // 6. Same commandId with changed payload returns 409 COMMAND_CONFLICT without mutating works
  assert.equal((await api('works',{...cmdCopy,title:'被篡改标题'},409)).code,'COMMAND_CONFLICT');
  assert.equal((await catalog()).works.length,baseCount+2);

  // 7. Mutate the created work (rev 1 -> rev 2) and remove source event via studio reset;
  //    replay of original creation command still returns the original full creation payload (rev 1) and workId!
  const updated=await api('works',{
    preset,projectId,workId:created.workId,expectedRev:created.rev,title:'已改名副本',
  });
  assert.equal(updated.rev,2);
  // Remove source event from unified_studio_state
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(options.dbPath);
  try{
    const studioObj=readKvJsonForAnyKey(db,'unified_studio_state').value;
    delete studioObj.gameletEvents;
    for(const actor of Object.values(studioObj.actors||{})){
      if(actor?.life) delete actor.life.gameletResult;
    }
    createKvPartsStore(db).write('unified_studio_state',studioObj,{
      selectKv:db.prepare('SELECT value FROM rp_kv WHERE key=?'),
      selectKvShardKeys:db.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
      deleteKv:db.prepare('DELETE FROM rp_kv WHERE key=?'),
    });
  }finally{db.close();}

  // Verify the source really is gone for a NEW commandId
  assert.equal((await api('works',{...cmdCopy,commandId:'cmd-after-source-gone'},404)).code,'SOURCE_EVENT_NOT_FOUND');

  // Verify exact replay of committed command STILL succeeds before restart
  const replayBeforeRestart=await api('works',cmdCopy);
  assert.equal(replayBeforeRestart.replayed,true);
  assert.equal(replayBeforeRestart.workId,created.workId);
  assert.equal(replayBeforeRestart.rev,1);
  assert.equal(replayBeforeRestart.title,'幂等来源副本');
  assert.deepEqual(replayBeforeRestart.sourceRef,created.sourceRef);
  assert.deepEqual(replayBeforeRestart.sourceSnapshot,created.sourceSnapshot);
  assert.deepEqual(replayBeforeRestart.receipt,created.receipt);

  // 8. Restart server: exact replay STILL returns original full creation payload and conflict still returns 409
  await app.stop();await start();
  const replayAfterRestart=await api('works',cmdCopy);
  assert.equal(replayAfterRestart.replayed,true);
  const {replayed:_r3,...afterRestartCore}=replayAfterRestart;
  assert.deepEqual(afterRestartCore,createdCore);
  assert.equal((await api('works',{...cmdCopy,title:'重启后冲突'},409)).code,'COMMAND_CONFLICT');
  assert.equal((await catalog()).works.length,baseCount+2);
  // Persisted work remains at rev 2 (replay did not overwrite it)
  assert.equal((await api('works?workId='+created.workId)).rev,2);

  // 9. Epoch rotation invalidates old command epoch with 409 STALE_RUN
  await api('rp/reset',{companion:'温迪'});
  const nextState=await api('studio/state');
  assert.notEqual(nextState.epoch,epoch);
  assert.equal((await api('works',cmdCopy,409)).code,'STALE_RUN');
  assert.equal((await api('works',{...cmdCopy,epoch:nextState.epoch},409)).code,'STALE_RUN');
});
