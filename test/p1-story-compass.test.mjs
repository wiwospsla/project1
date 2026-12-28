import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

async function fixture(t){
  const d=mkdtempSync(join(tmpdir(),'p1-compass-'));
  const prompts=[];
  const mock=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    prompts.push(JSON.parse(raw).messages);
    const narration=prompts.length===3?'你被迫答应了。':'他把窗推开一条缝。';
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({narration,speaker:'温迪'})}}]}));
  });
  await new Promise(done=>mock.listen(0,'127.0.0.1',done));
  const app=createMondstadtRpgServer({configDir:join(d,'config'),configPath:join(d,'config/app.json'),
    dbPath:join(d,'data/db.sqlite'),dataPath:join(d,'data/user.json'),assetsDir:join(d,'assets')});
  t.after(async()=>{await app.stop();mock.close();rmSync(d,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function api(path,body,status=200){
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body && {method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer fixture'},
      body:JSON.stringify({...body,llmBaseUrl:`http://127.0.0.1:${mock.address().port}`})});
    const data=await r.json();assert.equal(r.status,status,data.code);return data;
  }
  return {api,prompts};
}

test('explicit preference, one turn override, disable, undo, clear, scope and stale tab',async t=>{
  const {api}=await fixture(t);
  const path='story/style';
  const initial=await api(path);
  assert.equal(initial.enabled,false);
  let state=initial;
  const change=async(op,fields={})=>state=await api(path,{op,scope:state.scope,expectedRev:state.rev,...fields});
  await change('prefer',{style:'direct'});
  await api(path,{scope:state.scope,expectedRev:0,op:'clear'},409);
  const turn=storyStyle=>api('rp/turn',{offline:true,action:'我散步',storyStyle});
  assert.equal((await turn('subtle')).storyPlan.selected,'subtle');
  assert.match((await turn('auto')).turn.narration,/慢慢来/);
  await change('toggle',{enabled:false});
  assert.doesNotMatch((await turn('auto')).turn.narration,/慢慢来/);
  await change('toggle',{enabled:true});
  await change('prefer',{style:'echo'});
  assert.equal((await change('undo')).preferred,'direct');
  await api('rp/preset',{preset:'dsmp_s2'});
  assert.deepEqual((await api(path)).history,[]);
  await api(path,{scope:initial.scope,expectedRev:0,op:'prefer',style:'echo'},409);
  await api('rp/preset',{preset:'windblume'});
  assert.equal((await api(path)).preferred,'direct');
  assert.deepEqual((await change('clear')).history,[]);
});

test('changing the presentation leaves inventory, quests, location and relationships unchanged offline',async t=>{
  const {api}=await fixture(t);
  await api('rp/save-slot',{slot:1});
  const run=async storyStyle=>{
    const r=await api('rp/turn',{action:'我去花店散步',offline:true,storyStyle});
    const {inventory,quests,scene,relationships,slot,turn,switches}=r.state;
    return {facts:{inventory,quests,scene,relationships,slot,turn,switches},text:r.turn.narration};
  };
  const first=await run('direct');
  await api('rp/load-slot',{slot:1});
  const second=await run('subtle');
  assert.notEqual(first.text,second.text);
  assert.deepEqual(first.facts,second.facts);
});

test('hidden action stays out of subsequent model requests and refusal rejects coerced generation',async t=>{
  const {api,prompts}=await fixture(t);
  const turn=action=>api('rp/turn',{action,storyStyle:'echo'});
  const a=await turn('我把蓝松石工单藏进口袋');
  assert.equal(a.storyPlan.phase,'hidden');
  assert.equal(a.mode,'llm_live');
  await turn('继续');
  assert.doesNotMatch(JSON.stringify(prompts),/蓝松石/);
  assert.match(prompts[0][0].content,/未公开/);
  const b=await turn('拒绝参与');
  assert.equal(b.llmError,'STORY_BOUNDARY');
  assert.doesNotMatch(b.turn.narration,/被迫/);
});
