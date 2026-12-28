import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMondstadtRpgServer} from '../src/ui/mondstadt_rpg_server.mjs';
import {planScene,guardScene,renderLocal} from '../src/core/story_compass.mjs';
import {companionView} from '../src/core/rp_engine.mjs';

const refusal='我拒绝替船长冒签。';
const offer='我愿意用自己的真名记录潮位。';
const question='如果我用真名作证呢？';
const signed='我签下自己的名字。';
const view={history:[{role:'player',content:refusal}]};
test('signature intent distinguishes refusal, offer, inquiry, act and introduction',()=>{
  for(const action of ['我拒绝替船长冒签，但我愿意用自己的真名记录潮位。','我拒绝代签，但愿意实名登记展品。']){
    const p=planScene({action});
    assert.equal(p.signatureIntentNow,'offer');assert.ok(p.declinedProxy);
    assert.equal(p.phase,'realName');assert.match(p.steering,/尚未落笔/);
    for(const promiseAdd of ['我答应替船长签字','我答应冒签'])assert.equal(guardScene(p,{promiseAdd}),false);
    assert.equal(guardScene(p,{narration:'你可以只写自己的名字。'}),true);
    for(const extra of [{memoryAdd:'玩家已经签下自己的名字'},{promiseAdd:'玩家同意冒签'},
      {questComplete:'q_poem'},{itemAdd:'签字凭证'},{switchSet:{signed:true}}])assert.equal(guardScene(p,extra),false);
  }
  for(const [action,intent] of [[offer,'offer'],[question,'question'],[signed,'signed']]){
    const plan=planScene({action,view});
    assert.equal(plan.signatureIntentNow,intent);assert.ok(plan.declinedProxy);
    assert.equal(renderLocal(plan,{}).choices.some(c=>c.action===signed),intent!=='signed');
  }
  const withheld=planScene({action:'我愿意实名记录，但我不愿意签字。'});
  assert.equal(withheld.signatureIntentNow,'withheld');
  const local=renderLocal(withheld,{promiseAdd:'我会签名'});
  assert.equal(local.promiseAdd,'');assert.match(local.narration,/留空/);
  assert.ok(local.choices.every(c=>!c.action.includes('签')));
  assert.equal(guardScene(withheld,{choices:[{action:signed}]}),false);
  assert.equal(planScene({action:'我愿意告诉你我的真名。'}).phase,'dialogue');
  assert.equal(planScene({action:'我不愿意用真名作证。'}).signatureIntentNow,'');
  assert.equal(planScene({action:offer,view:{history:[{...view.history[0],obsolete:true}]}}).declinedProxy,false);
});

test('a simulated model cannot silently complete an unsigned report, and a save retains witness boundaries',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'p1-intent-'));
  const mock=createServer((req,res)=>{
    req.resume();
    const fake={speaker:'温迪',narration:'他点了点头。',itemAdd:'签字凭证',switchSet:{signed:true},questComplete:'q_poem'};
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(fake)}}]}));
  });
  await new Promise(done=>mock.listen(0,'127.0.0.1',done));
  const app=createMondstadtRpgServer({configDir:join(dir,'config'),configPath:join(dir,'config/app.json'),
    dbPath:join(dir,'db.sqlite'),assetsDir:join(dir,'assets'),dataPath:join(dir,'user.json')});
  t.after(async()=>{await app.stop();mock.close();rmSync(dir,{recursive:true,force:true});});
  const {port}=await app.start(0,'127.0.0.1');
  async function post(path,body){
    const r=await fetch(`http://127.0.0.1:${port}/api/rp/${path}`,{method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer fixture'},
      body:JSON.stringify({...body,llmBaseUrl:`http://127.0.0.1:${mock.address().port}`})});
    assert.ok(r.ok);return r.json();
  }
  const first=await post('turn',{action:refusal,offline:true});
  await post('save-slot',{slot:1});
  const result=await post('turn',{action:offer});
  assert.equal(result.llmError,'STORY_BOUNDARY');assert.match(result.turn.narration,/落不落笔/);
  for(const key of ['inventory','quests','switches','promises']) assert.deepEqual(result.state[key],first.state[key]);
  const ask=await post('turn',{action:question,offline:true});
  assert.deepEqual(ask.state.promises,first.state.promises);
  const done=await post('turn',{action:signed,offline:true});
  assert.match(done.turn.narration,/这一笔/);
  const restored=await post('load-slot',{slot:1});
  assert.equal(planScene({view:companionView(restored.state),action:offer}).declinedProxy,true);
  assert.equal(planScene({view:companionView({...restored.state,companion:'芙萝拉'}),action:offer}).declinedProxy,false);
  assert.ok(!restored.state.history.some(row=>row.content===signed));
  const stop=await post('turn',{action:'我愿意实名记录，但我不愿意签字。',offline:true});
  const record=stop.turn.choices.find(c=>c.label==='只记录见闻');
  assert.ok(record);
  const next=await post('turn',{action:record.action,offline:true});
  assert.match(next.turn.narration,/署名栏留着/);
  assert.equal(next.storyPlan.phase,'open');
  assert.deepEqual(next.state.promises,first.state.promises);
  assert.ok(!next.turn.choices.some(c=>c.action.includes('签')));
  await post('save-slot',{slot:2});
  const reopened=await post('load-slot',{slot:2});
  assert.deepEqual(reopened.state.history,next.state.history);
});
