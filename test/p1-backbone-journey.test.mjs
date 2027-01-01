import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

export async function runBackboneHttpJourney(t){
  const dir=mkdtempSync(join(tmpdir(),'p1-backbone-journey-'));
  const options={configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')};
  const app=createMondstadtRpgServer(options);
  const base='http://127.0.0.1:'+(await app.start(0,'127.0.0.1')).port;
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const api=async(path,body)=>{
    const init=body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
    const response=await fetch(base+'/api/'+path,init);const result=await response.json();
    assert.equal(response.status,200,result.code);return result;
  };
  const initial=await api('studio/state');
  const beforeActors=structuredClone(initial.actors),beforeScenes=structuredClone(initial.scenes);
  const scope = s => ({projectId:s.projectId,epoch:s.epoch,expectedRev:s.studioRev});
  const started = await api('studio/action', {
    ...scope(initial), op: 'launch_gamelet', type: 'progress_clocks', commandId: 'backbone-journey-launch-1',
  });
  let current=await api('studio/state');
  const actor=current.backbone.subject;assert.equal(actor.ok,true);
  assert.equal(actor.value.id,current.activeActorId);
  const resolved={subjectId:actor.value.id,actual:'可解析',state:JSON.stringify([current.projectId,current.studioRev,actor.value])};
  const planRequest={op:'backbone_plan_gamelet',projectId:current.projectId,
    epoch:current.epoch,expectedRev:current.studioRev,input:{move:'hold_position'}};
  const plan=await api('studio/action',planRequest);
  assert.equal(plan.plan.providerId,'studio.gamelet');assert.ok(plan.planId);
  const previewed={subjectId:actor.value.id,actual:'可预演',state:JSON.stringify([plan.planId,plan.plan])};
  const command={op:'backbone_apply_gamelet',projectId:current.projectId,epoch:current.epoch,
    expectedRev:current.studioRev,commandId:'backbone-journey-1',plan:plan.plan,planId:plan.planId};
  const applied=await api('studio/action',command);assert.equal(applied.replayed,false);
  const replay=await api('studio/action',command);assert.equal(replay.replayed,true);
  const firstCommitted=await api('studio/state');
  assert.equal(firstCommitted.activeGamelet.clocks[1].filled,1);
  assert.equal(replay.undoCount,applied.undoCount);
  assert.deepEqual(firstCommitted.actors,applied.actors);
  assert.deepEqual(firstCommitted.scenes,applied.scenes);
  current=await api('studio/state');
  assert.equal(current.studioRev,firstCommitted.studioRev);
  assert.deepEqual(current.actors,firstCommitted.actors);
  assert.deepEqual(current.scenes,firstCommitted.scenes);
  const committed={subjectId:actor.value.id,actual:'只提交一次',
    state:JSON.stringify([current.projectId,current.activeGamelet,current.undoCount])};
  assert.ok(started.activeGamelet);
  return [resolved,previewed,committed];
}

test('backbone journey uses real HTTP resolve, plan, apply and replay',async t=>{
  const observations=await runBackboneHttpJourney(t);
  assert.deepEqual(observations.map(x=>x.actual),['可解析','可预演','只提交一次']);
});
