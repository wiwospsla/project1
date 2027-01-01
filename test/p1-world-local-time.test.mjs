import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {lifeAction,lifeWorld} from '../src/core/life.mjs';
import {lifeScope} from '../src/core/life_scope.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';

const fresh=()=>lifeWorld(createEmptyStudioState(),createRpWorldState());
const sceneId='windblume_plaza',actorId='venti';
const move={op:'localStep',sceneId,actorId};
const game={actorId:'oc_1',sceneId:'sc_1',settled:false,title:'等候'};

test('isolation follows pending and displaced participants; unknown or overlapping scopes stay frozen',()=>{
  const state={...fresh(),activeGamelet:game};
  assert.ok(lifeScope(state).open.includes(sceneId));
  const overlap={...state.scenes.sc_1,occupants:['oc_1','amber']};
  for(const s of [fresh(),{...state,activeGamelet:{...game,actorId:null}},
    {...state,pendingGamelets:[{actorId:'amber',sceneId:'sc_1'}]},
    {...state,scenes:{...state.scenes,sc_1:overlap}},
    {...state,cube:{influences:[{enabled:true,sceneIds:[sceneId]}]}}]){
    assert.equal(lifeAction(s,move).code,'LOCAL_STEP_BLOCKED');
  }
  assert.equal(lifeAction(state,{op:'step'}).code,'AWAIT_PLAYER');
  assert.equal(lifeAction(state,{...move,actorId:'jean'}).ok,false);
});
test('local schedules continue without moving the global clock or ending a decision',()=>{
  const s={...fresh(),activeGamelet:game};
  const before=structuredClone(s);
  const one=lifeAction(s,move).state;
  const two=lifeAction(one,move).state;
  assert.equal(two.actors.venti.life.localSteps,2);
  assert.equal(two.actors.amber.life.localSteps,2);
  assert.notEqual(two.actors.venti.life.activity,one.actors.venti.life.activity);
  assert.deepEqual(two.scenes.sc_1,before.scenes.sc_1);
  assert.deepEqual(two.actors.oc_1,before.actors.oc_1);
  assert.deepEqual(two.actors.jean,before.actors.jean);
  assert.deepEqual(two.cube,before.cube);
  assert.deepEqual(two.activeGamelet,before.activeGamelet);assert.equal(two.tick,before.tick);
  const resumed=lifeAction({...two,activeGamelet:null},{op:'step'}).state;
  assert.equal(resumed.tick,1);assert.equal(resumed.actors.venti.life.log.length,two.actors.venti.life.log.length+1);
  assert.deepEqual(s,before);
});
test('local progress survives a save, rejects stale input and does not change player time',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'local-time-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const result=await r.json();assert.equal(r.status,status,result.code);
    if(path==='life' && r.ok)result.studioRev=Number(r.headers.get('X-P1-Life-Revision'));
    return result;
  }
  const st=await api('studio/state');
  await api('studio/action', {
    op: 'launch_gamelet', type: 'wits_duel', title: '待决',
    projectId: st.projectId, epoch: st.epoch, expectedRev: st.studioRev, commandId: 'local-time-launch-1',
  });
  const {studioRev,projectId,preset}=await api('life',{op:'plan',actorId,action:'train'});
  const cmd={...move,expectedRev:studioRev,projectId,preset};
  const step=await api('life',cmd);
  assert.equal(step.actors.find(a=>a.id===actorId).practice,2);
  assert.equal((await api('life',cmd,409)).code,'STALE_LOCAL_STEP');
  await api('rp/save-slot',{slot:1});
  await api('life',{...cmd,expectedRev:step.studioRev});
  await api('rp/load-slot',{slot:1});
  const saved=await api('life');
  assert.equal(saved.actors.find(a=>a.id===actorId).localSteps,1);
  assert.equal(saved.tick,0);assert.ok(saved.waiting);assert.equal((await api('rp/state')).state.turn,0);
});
