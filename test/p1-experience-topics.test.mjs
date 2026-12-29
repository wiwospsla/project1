import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';

// Isolated HTTP fixture: local temp store, no LLM endpoint, only in-process life steps deliver signals.
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'experience-topics-'));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  return async(path,body,status=200)=>{
    const r=await fetch(`http://127.0.0.1:${port}/api/${path}`,body&&{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    const v=await r.json();assert.equal(r.status,status,v.code);return v;
  };
}

test('a warning topic appears only after delivery, hides its source in the menu and answers it on follow-up',async t=>{
  const api=await fixture(t);
  const sub=await api('subjects');
  await api('subjects/media',{expectedRev:sub.studioRev,preset:sub.preset,projectId:sub.projectId,kind:'scene',
    id:'floral_whisper',sendWarning:{to:'windblume_plaza',delay:1}});
  const notice=async()=>((await api('life')).actors.find(a=>a.id==='venti')||{}).notice;
  const menu=async()=>(await api('rp/state')).topics;
  const choose=id=>({action:'聊聊近况',delta:{topicId:id},offline:true});
  assert.ok(!(await notice()));
  assert.doesNotMatch(JSON.stringify(await menu()),/预警/);
  await api('rp/save-slot',{slot:1});
  await api('life',{op:'step'});
  assert.equal((await notice()).source,'花语花店');
  const listed=await menu();
  const warning=listed.find(topic=>topic.label==='聊聊收到的预警');
  assert.ok(warning,JSON.stringify(listed));
  assert.doesNotMatch(JSON.stringify(listed),/花语/);
  await api('rp/save-slot',{slot:2});
  await api('rp/load-slot',{slot:1});
  assert.deepEqual(await menu(),[]);
  await api('rp/turn',choose(warning.id),409);
  await api('rp/load-slot',{slot:2});
  const restored=(await menu()).find(topic=>topic.label==='聊聊收到的预警');
  assert.ok(restored);
  const chosen=await api('rp/turn',choose(restored.id));
  assert.match(chosen.turn.narration,/刚收到一份预警/);
  assert.doesNotMatch(chosen.turn.narration,/花语|传来的/);
  const ask=chosen.turn.choices.find(choice=>choice.label==='追问预警来源');
  assert.ok(ask,JSON.stringify(chosen.turn.choices.map(choice=>choice.label)));
  await api('rp/turn',choose(restored.id),409);
  assert.ok(ask.delta.followId);
  const follow=await api('rp/turn',{...ask,offline:true});
  await api('rp/turn',{...ask,offline:true},409);
  assert.match(follow.turn.narration,/花语花店传来的/);
  assert.match(follow.turn.narration,/没亲眼/);
  await api('rp/reset',{companion:'安柏'});
  const other=(await menu()).map(topic=>topic.id);
  assert.ok(!other.includes(restored.id));
  await api('rp/turn',choose(restored.id),409);
});

test('an old follow-up cannot silently switch to a second warning from the same place',async t=>{
  const api=await fixture(t);
  async function deliver(){
    const {studioRev:expectedRev,preset,projectId}=await api('subjects');
    await api('subjects/media',{expectedRev,preset,projectId,kind:'scene',id:'floral_whisper',
      sendWarning:{to:'windblume_plaza',delay:1}});
    const life=await api('life',{op:'step'});
    return life.actors.find(a=>a.id==='venti').notice.signalId;
  }
  const first=await deliver();
  const topic=(await api('rp/state')).topics.find(t=>t.label==='聊聊收到的预警');
  const selected=await api('rp/turn',{action:'聊聊近况',delta:{topicId:topic.id},offline:true});
  const ask=selected.turn.choices.find(c=>c.label==='追问预警来源');
  assert.notEqual(await deliver(),first);
  const before=(await api('rp/state')).state;
  assert.equal((await api('rp/turn',{...ask,offline:true},409)).code,'STALE_TOPIC');
  assert.deepEqual((await api('rp/state')).state.history,before.history);
});

test('a completed duty offers its own menu label without leaking the rule and states it on follow-up',async t=>{
  const api=await fixture(t);
  await api('rp/reset',{companion:'琴'});
  const duty=(await api('life')).actors.find(actor=>actor.id==='jean').duty;
  await api('life',{op:'scheduleDuty',actorId:'jean',source:duty});
  const sub=await api('subjects');
  await api('subjects/media',{kind:'scene',id:'favonius_plaza',policy:'patrol',enabled:true,expectedRev:sub.studioRev});
  await api('life',{op:'step'});
  assert.equal((await api('life')).actors.find(actor=>actor.id==='jean').dutyResult.status,'done');
  const listed=(await api('rp/state')).topics;
  const record=listed.find(topic=>topic.label==='聊聊完成的职责');
  assert.ok(record,JSON.stringify(listed));
  assert.doesNotMatch(JSON.stringify(listed),/西风骑士团戒律|巡防/);
  const chosen=await api('rp/turn',{action:'聊聊近况',delta:{topicId:record.id},offline:true});
  assert.match(chosen.turn.narration,/巡防已经结束/);
  const ask=chosen.turn.choices.find(choice=>choice.action==='你刚完成的职责是什么？');
  assert.ok(ask,JSON.stringify(chosen.turn.choices.map(choice=>choice.label)));
  assert.ok(ask.delta.followId);
  const follow=await api('rp/turn',{...ask,offline:true});
  await api('rp/turn',{...ask,offline:true},409);
  assert.match(follow.turn.narration,/西风骑士团戒律/);
  await api('rp/turn',{action:'聊聊近况',delta:{topicId:record.id},offline:true},409);
});
