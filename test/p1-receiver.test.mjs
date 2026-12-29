import test from 'node:test';
import assert from 'node:assert/strict';
import {experienceView,experienceBeat,experienceTopics} from '../src/core/experience_view.mjs';

test('a menu report preserves attribution without disclosing the source in the label',()=>{
  const {state,rp,source}=fixture();
  const menu=()=>experienceTopics(experienceView(state,rp));
  const [topic]=menu();
  assert.equal(topic.label,'聊聊听来的消息');
  assert.match(topic.line,/旧戏台开放.*没确认/);
  assert.equal(topic.testimony.reportId,source.statementId);
  const reply=testimony(state,rp,topic.choices[0].action,{});
  assert.match(reply.line,/温迪的判断/);
  state.actors.amber.beliefs.disclosure=[{scope:'private',text:source.text}];
  assert.deepEqual(menu(),[]);
});
import {testimony} from '../src/core/testimony.mjs';
import {createEmptyStudioState} from '../src/core/unified_studio_store.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {lifeWorld} from '../src/core/life.mjs';

function fixture(){
  const rp={...createRpWorldState(),companion:'安柏',turn:4};
  const state=structuredClone(lifeWorld(createEmptyStudioState(),rp));
  state.tick=8;
  const text='旧戏台开放';
  const source={id:'one',from:'venti',preset:state.preset,viaPlayer:true,statementId:'first',speaker:'温迪',tick:5,text};
  const actor=state.actors.amber;
  actor.heard=[source];actor.beliefs.suspects=[text];
  const beat=experienceBeat(experienceView(state,rp),'你听说了什么？',{});
  assert.ok(beat.line.includes(text));
  rp.history=[{witness:'amber',speaker:rp.companion,scene:rp.scene,role:'narrator',turn:4,testimony:beat.testimony,choices:beat.choices}];
  return {state,rp,actor,source,action:beat.choices[0].action};
}

test('follow-up remains bound to the heard report across reload and newer testimony',()=>{
  const {state,rp,actor,source,action}=fixture();
  actor.heard.push({...source,statementId:'second',speaker:'琴',text:'临时停演',tick:7});
  actor.beliefs.suspects.push('临时停演');
  const saved=JSON.parse(JSON.stringify({state,rp}));
  assert.equal(experienceView(saved.state,saved.rp)[0].id,'second');
  const response=testimony(saved.state,saved.rp,action,{});
  assert.match(response.line,/温迪的判断/);assert.doesNotMatch(response.line,/琴/);
  assert.equal(response.actors,undefined);
  assert.equal(experienceView(state,{...rp,companion:'琴'}).length,0);
  assert.equal(actor.beliefs.knows.includes(source.text),false);
});

test('lost provenance, later restriction and conflicting identity block both initial and follow-up reads',()=>{
  for(const change of [({actor})=>{actor.heard=[];},({actor})=>{actor.heard[0].preset='other';},
    ({actor})=>{actor.heard[0].tick=10;},({actor,source})=>{actor.beliefs.disclosure=[{scope:'private',text:source.text}];},
    ({state,actor})=>{state.actors.copy={...actor,id:'copy',linkedOcId:'amber'};},
    ({actor,source})=>{actor.beliefs.knows.push(source.text);}]){
    const x=fixture();change(x);
    assert.deepEqual(experienceView(x.state,x.rp),[]);
    assert.equal(testimony(x.state,x.rp,x.action,{}),null);
  }
});
