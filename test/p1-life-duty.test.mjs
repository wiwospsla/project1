import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld,lifeAction,lifeSnapshot} from '../src/core/life.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {createDefaultWorldSim} from '../src/core/world_sim_plus.mjs';
import {resolveDuty} from '../src/core/world_norms.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

const rp=createRpWorldState(),sim=createDefaultWorldSim();
const actorId='jean';
const source=resolveDuty(sim,'act_jean','巡防');
function run(state,op,extra={},world=sim){
  const result=lifeAction(state,{actorId,op,...extra},{rp,sim:world});
  assert.ok(result.ok,result.code);return result.state;
}
const fresh=()=>structuredClone(lifeWorld(createEmptyStudioState(),rp));
test('only direct governing authority grants the duty and withdrawal cancels pending work',()=>{
  const initial=fresh();
  assert.equal(source.institution,'inst_knights');
  const support={...sim,edges:sim.edges.map(e=>({...e,kind:'supports'}))};
  assert.equal(resolveDuty(support,'act_jean','巡防'),null);
  const input={actorId,op:'scheduleDuty',source};
  const clone={...initial.actors.jean,id:'other',linkedOcId:null,independent:true};
  initial.actors.other=clone;
  assert.equal(lifeAction(initial,{...input,actorId:'other'},{rp,sim}).ok,false);
  assert.equal(lifeAction(initial,{...input,actorId:'diluc'},{rp,sim}).ok,false);
  assert.equal(lifeAction(initial,input,{rp,sim:support}).ok,false);
  const planned=run(initial,'scheduleDuty',{source});
  assert.equal(lifeAction(planned,input,{rp,sim}).ok,false);
  const revoked=run(planned,'step',{},support).actors.jean.life;
  assert.equal(revoked.dutyResult.status,'withdrawn');assert.equal(revoked.dutyPlan,null);
  assert.match(revoked.log.at(-1).text,/失效/);
  assert.equal(run(planned,'cancelDuty').actors.jean.life.dutyResult.status,'cancelled');
});
for(const delay of ['tired','request'])test('pending work survives '+delay+' and leaves training queued',()=>{
  let state=fresh();
  if(delay==='tired')state.actors.jean.dynamics.stocks['jean.fatigue'].value=65;
  else state=run(state,'request');
  state=run(run(state,'plan',{action:'train'}),'scheduleDuty',{source});
  state=run(state,'step');
  assert.ok(state.actors.jean.life.dutyPlan);
  assert.equal(lifeSnapshot(state,rp,sim).actors.find(a=>a.id===actorId).training.ready,false);
  state=run(state,'step');
  assert.equal(state.actors.jean.life.dutyResult.status,'done');
  assert.equal(state.actors.jean.life.plan,'train');
  state=run(state,'step');
  assert.equal(state.actors.jean.life.plan,'auto');
  assert.equal(state.actors.jean.life.log.filter(x=>x.text.includes('已完成巡防')).length,1);
});
test('save and restore retain the completed duty without repeating it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-duty-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  const call=async(path,body)=>{
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});const v=await r.json();assert.ok(v.ok,v.code);return v;
  };
  await call('life',{op:'scheduleDuty',actorId,source});await call('life',{op:'step'});
  await call('rp/save-slot',{slot:1});await call('rp/load-slot',{slot:1});
  const actor=(await call('life',{op:'step'})).actors.find(a=>a.id===actorId);
  assert.equal(actor.dutyResult.status,'done');assert.equal(actor.dutyPlan,null);
  assert.equal(actor.lifeLog.filter(l=>l.text.includes('已完成巡防')).length,1);
});
