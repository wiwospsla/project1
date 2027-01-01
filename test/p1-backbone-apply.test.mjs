import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'p1-backbone-apply-'));
  const opts={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  const app=createMondstadtRpgServer(opts);const base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const api=async(path,body,status=200)=>{
    const init=body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)};
    const res=await fetch(base+'/api/'+path,init);
    const value=await res.json();assert.equal(res.status,status,value.code);return value;
  };
  return {api};
}
test('server plan validates identity/version; apply commits original gamelet command once',async t=>{
  const {api}=await fixture(t);
  let state=await api('studio/state');
  const scope = s => ({projectId:s.projectId,epoch:s.epoch,expectedRev:s.studioRev});
  const start=await api('studio/action',{...scope(state),op:'launch_gamelet',type:'wits_duel',commandId:'backbone-launch-1'});
  state=await api('studio/state');
  const planRequest={op:'backbone_plan_gamelet',projectId:state.projectId,epoch:state.epoch,
    expectedRev:state.studioRev,input:{playerMove:'press',rivalMove:'feint'}};
  const plan=await api('studio/action',planRequest);
  assert.ok(plan.planId);assert.equal(plan.plan.providerId,'studio.gamelet');
  const body={op:'backbone_apply_gamelet',projectId:state.projectId,
    epoch:state.epoch,expectedRev:state.studioRev,commandId:'backbone-step-1',
    plan:plan.plan,planId:plan.planId};
  const submit=(change,status=409)=>api('studio/action',{...body,...change},status);
  assert.equal((await submit({commandId:undefined},400)).code,'INVALID_COMMAND');
  assert.equal((await submit({epoch:'expired'})).code,'STALE_RUN');
  assert.equal((await submit({projectId:'other'})).code,'STALE_PROJECT');
  const changed=structuredClone(plan.plan);
  changed.input.input.playerMove='guard';
  assert.equal((await submit({plan:changed})).code,'INVALID_BACKBONE_PLAN');
  const unchanged=await api('studio/state');
  for(const key of ['studioRev','activeGamelet','actors','scenes','undoCount'])assert.deepEqual(unchanged[key],state[key]);
  const applied=await api('studio/action',body);
  assert.equal(applied.replayed,false);assert.equal(applied.receipt.commandId,body.commandId);
  assert.equal(applied.activeGamelet.round,1);
  const replay=await api('studio/action',body);
  assert.equal(replay.replayed,true);assert.equal(replay.activeGamelet.round,1);
  assert.equal(replay.undoCount,applied.undoCount);
  assert.equal((await api('studio/action',{...body,planId:'altered'},409)).code,'COMMAND_CONFLICT');
  assert.equal(start.activeGamelet.type,'wits_duel');
});
