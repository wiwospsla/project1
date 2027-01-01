import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'p1-studio-command-'));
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
  return {api,restart:async()=>{await app.stop();await start();}};
}
const scope=s=>({projectId:s.projectId,epoch:s.epoch,expectedRev:s.studioRev});
const step=s=>({...scope(s),op:'step_gamelet',commandId:'move-1',instanceId:s.activeGamelet.instanceId,
  playerMove:'press',rivalMove:'feint'});

test('same revision across projects cannot redirect a command',async t=>{
  const {api}=await fixture(t);
  async function start(id){
    await api('projects/import',{id,name:id});
    const s=await api('studio/state');
    assert.equal(s.projectId,id);
    assert.ok(s.epoch);
    return api('studio/action',{...scope(s),op:'launch_gamelet',type:'wits_duel',commandId:'start'});
  }
  const a=await start('alpha'),b=await start('beta');
  assert.equal(a.studioRev,b.studioRev);
  assert.equal((await api('studio/action',step(a),409)).code,'STALE_PROJECT');
  assert.equal((await api('studio/action',{...step(b),epoch:'other'},409)).code,'STALE_RUN');
  assert.equal((await api('studio/action',{...step(b),instanceId:'other'},409)).code,'STALE_GAMELET');
  const after=await api('studio/state');
  assert.deepEqual(after.activeGamelet,b.activeGamelet);
  assert.equal(after.studioRev,b.studioRev);
  assert.deepEqual(after.actors,b.actors);
});

test('simultaneous requests and restart replay one transaction',async t=>{
  const {api,restart}=await fixture(t);
  const submit=(body,status=200)=>api('studio/action',body,status);
  const s=await submit({...scope(await api('studio/state')),op:'launch_gamelet',type:'wits_duel',commandId:'start'});
  const cmd=step(s);
  const results=await Promise.all([submit(cmd),submit(cmd)]);
  assert.equal(results.filter(r=>r.replayed===true).length,1);
  assert.deepEqual(results[0].receipt,results[1].receipt);
  const after=await api('studio/state');
  assert.equal(after.studioRev,s.studioRev+1);
  assert.equal(after.activeGamelet.round,s.activeGamelet.round+1);
  assert.equal(after.undoCount,s.undoCount+1);
  await restart();
  assert.equal((await submit(cmd)).replayed,true);
  assert.equal((await submit({...cmd,playerMove:'guard'},409)).code,'COMMAND_CONFLICT');
  const current=await api('studio/state');
  for(const k of ['studioRev','activeGamelet','pendingGamelets','actors','undoCount'])assert.deepEqual(current[k],after[k],k);
});

test('all gamelet mutations reject missing or malformed scope/command without mutating state',async t=>{
  const {api}=await fixture(t);
  const s0=await api('studio/state');
  const launchBase={...scope(s0),op:'launch_gamelet',type:'wits_duel',commandId:'req-launch-1'};

  for(const bad of [
    {commandId:undefined},
    {commandId:''},
    {commandId:'bad id with spaces'},
    {commandId:123},
    {commandId:'alias-a',requestId:'alias-b'},
    {commandId:undefined,requestId:'bad id'},
    {projectId:undefined},
    {projectId:''},
    {projectId:'   '},
    {epoch:undefined},
    {epoch:''},
    {epoch:'   '},
    {epoch:123},
    {expectedRev:undefined},
    {expectedRev:-1},
    {expectedRev:'0'},
    {expectedRev:1.5},
  ]){
    const badCmdId = bad.commandId === 'alias-a' || bad.commandId === ''
      || bad.commandId === 'bad id with spaces' || bad.commandId === 123 || bad.requestId === 'bad id';
    const expectedCode = badCmdId ? 'INVALID_COMMAND_ID' : 'INVALID_COMMAND';
    assert.equal((await api('studio/action',{...launchBase,...bad},400)).code,expectedCode,JSON.stringify(bad));
  }
  const afterLaunchRejects=await api('studio/state');
  assert.equal(afterLaunchRejects.studioRev,s0.studioRev);
  assert.equal(afterLaunchRejects.activeGamelet,null);
  assert.equal(afterLaunchRejects.undoCount,s0.undoCount);

  // Valid launch using requestId alias alone works and replays idempotently
  const reqOnly={...scope(s0),op:'launch_gamelet',type:'wits_duel',requestId:'req-only-1'};
  const launched1=await api('studio/action',reqOnly);
  assert.equal(launched1.receipt.commandId,'req-only-1');
  const launched2=await api('studio/action',reqOnly);
  assert.equal(launched2.replayed,true);
  assert.deepEqual(launched2.receipt,launched1.receipt);
  assert.equal((await api('studio/action',{...reqOnly,type:'progress_clocks'},409)).code,'COMMAND_CONFLICT');
  assert.equal((await api('studio/action',{...reqOnly,commandId:'req-only-1',requestId:'other-id'},400)).code,'INVALID_COMMAND_ID');

  // Identical commandId and requestId alias works for step_gamelet
  const s1=await api('studio/state');
  const stepBase={...scope(s1),op:'step_gamelet',commandId:'alias-step-1',requestId:'alias-step-1',
    instanceId:s1.activeGamelet.instanceId,playerMove:'press',rivalMove:'press'};
  for (const bad of [
    { commandId: undefined, requestId: undefined },
    { projectId: undefined },
    { epoch: undefined },
    { expectedRev: undefined },
    { commandId: 'a', requestId: 'b' },
  ]) {
    const expectedCode=bad.commandId==='a'?'INVALID_COMMAND_ID':'INVALID_COMMAND';
    assert.equal((await api('studio/action',{...stepBase,...bad},400)).code,expectedCode);
  }
  const step1=await api('studio/action',stepBase);
  assert.equal(step1.replayed,false);
  assert.equal(step1.receipt.commandId,'alias-step-1');
  const stepReplay=await api('studio/action',stepBase);
  assert.equal(stepReplay.replayed,true);

  // resume_gamelet also rejects missing scope/command
  const s2=await api('studio/state');
  const resumeBase={...scope(s2),op:'resume_gamelet',instanceId:s2.activeGamelet.instanceId,commandId:'resume-1'};
  for(const bad of [{commandId:undefined},{projectId:undefined},{epoch:undefined},{expectedRev:undefined},{commandId:'a',requestId:'b'}]){
    const expectedCode=bad.commandId==='a'?'INVALID_COMMAND_ID':'INVALID_COMMAND';
    assert.equal((await api('studio/action',{...resumeBase,...bad},400)).code,expectedCode);
  }
  assert.equal((await api('studio/state')).studioRev,s2.studioRev);

  // backbone_apply_gamelet rejects missing scope/command and alias mismatch
  for(const bad of [{commandId:undefined},{projectId:undefined},{epoch:undefined},{expectedRev:undefined},{commandId:'a',requestId:'b'}]){
    const expectedCode=bad.commandId==='a'?'INVALID_COMMAND_ID':'INVALID_COMMAND';
    assert.equal((await api('studio/action',{...scope(s2),op:'backbone_apply_gamelet',commandId:'bb-1',...bad},400)).code,expectedCode);
  }
  assert.equal((await api('studio/state')).studioRev,s2.studioRev);
});

test('replay runs before expectedRev check and never double-settles events, traces, or costs; read/plan need no commandId',async t=>{
  const {api,restart}=await fixture(t);
  let s=await api('studio/state');
  // Read-only ops and backbone_plan_gamelet do not require commandId and do not mutate studioRev
  const readRes=await api('studio/action',{op:'select_focus',actorId:s.activeActorId,sceneId:s.activeSceneId});
  assert.equal(readRes.studioRev,s.studioRev);

  s=await api('studio/action',{...scope(s),op:'launch_gamelet',type:'progress_clocks',commandId:'clk-launch'});
  const instId=s.activeGamelet.instanceId;
  const plan=await api('studio/action',{op:'backbone_plan_gamelet',projectId:s.projectId,epoch:s.epoch,
    expectedRev:s.studioRev,input:{move:'hold_position'}});
  assert.equal(plan.ok,true);
  assert.ok(plan.planId);
  assert.equal((await api('studio/state')).studioRev,s.studioRev);

  // Commit step 1 via step_gamelet (advances clock 0->1 and studioRev)
  const cmd1={...scope(s),op:'step_gamelet',commandId:'clk-step-1',instanceId:instId,move:'hold_position'};
  const r1=await api('studio/action',cmd1);
  assert.equal(r1.replayed,false);
  assert.equal(r1.activeGamelet.clocks[1].filled,1);

  // Advance studioRev with step 2 and step 3 so cmd1's expectedRev is now stale
  let cur=r1;
  for(const n of [2,3]){
    cur=await api('studio/action',{...scope(cur),op:'step_gamelet',commandId:`clk-step-${n}`,instanceId:instId,move:'hold_position'});
  }
  const traceCountBefore=cur.scenes.reduce((acc,sc)=>acc+(sc.traces?.length||0),0);
  const eventsBefore=cur.gameletEvents?.length||0;
  const actorsBefore=structuredClone(cur.actors);
  assert.ok(cur.studioRev>cmd1.expectedRev);

  // Exact replay of cmd1 MUST succeed (200 replayed:true) even though cmd1.expectedRev is stale!
  const replayStale=await api('studio/action',cmd1);
  assert.equal(replayStale.replayed,true);
  assert.deepEqual(replayStale.receipt,r1.receipt);
  const afterReplay=await api('studio/state');
  assert.equal(afterReplay.studioRev,cur.studioRev);
  assert.equal(afterReplay.undoCount,cur.undoCount);
  assert.equal(afterReplay.scenes.reduce((acc,sc)=>acc+(sc.traces?.length||0),0),traceCountBefore);
  assert.equal(afterReplay.gameletEvents?.length||0,eventsBefore);
  assert.deepEqual(afterReplay.actors,actorsBefore);

  // Same stale commandId with altered payload MUST return 409 COMMAND_CONFLICT (not STALE_STUDIO_REV)
  assert.equal((await api('studio/action',{...cmd1,move:'flashback'},409)).code,'COMMAND_CONFLICT');

  // Settle gamelet on step 4 and verify concurrent + post-restart replay does not duplicate events/traces/costs
  const settleCmd={...scope(cur),op:'step_gamelet',commandId:'clk-step-4',instanceId:instId,move:'hold_position'};
  const settledResults=await Promise.all([api('studio/action',settleCmd),api('studio/action',settleCmd)]);
  assert.deepEqual(settledResults.map(x=>x.replayed).sort(),[false,true]);
  assert.deepEqual(settledResults[0].receipt,settledResults[1].receipt);
  const settled=await api('studio/state');
  assert.equal(settled.activeGamelet.settled,true);
  const settledEvents=settled.gameletEvents?.length||0;
  const settledTraces=settled.scenes.reduce((acc,sc)=>acc+(sc.traces?.length||0),0);
  const settledActors=structuredClone(settled.actors);

  await restart();
  const postRestartReplay=await api('studio/action',settleCmd);
  assert.equal(postRestartReplay.replayed,true);
  const finalState=await api('studio/state');
  assert.equal(finalState.studioRev,settled.studioRev);
  assert.equal(finalState.undoCount,settled.undoCount);
  assert.equal(finalState.gameletEvents?.length||0,settledEvents);
  assert.equal(finalState.scenes.reduce((acc,sc)=>acc+(sc.traces?.length||0),0),settledTraces);
  assert.deepEqual(finalState.actors,settledActors);
});
