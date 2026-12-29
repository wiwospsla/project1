import test from 'node:test';
import assert from 'node:assert/strict';
import {lifeWorld} from '../src/core/life.mjs';
import {createRpWorldState} from '../src/core/rp_engine.mjs';
import {createEmptyStudioState,applyStudioAction} from '../src/core/unified_studio_store.mjs';
import {publicOpinions,spokenBeliefs} from '../src/core/belief_disclosure.mjs';
import {compileStudioSteeringForRp} from '../src/core/studio_rp_bridge.mjs';

const rp=createRpWorldState();
const text='彩排的秘密';
const cmd={op:'add_belief_slot',actorId:'venti',text,topicTitle:'排练'};
const initial=()=>applyStudioAction(lifeWorld(createEmptyStudioState(),rp),cmd).state;
test('a malformed topic cannot disclose its body via plain speech, the menu or the RP prompt',()=>{
  for(const entries of [[{text,title:''}],[{text,title:'  '}],[{text}],[{text,title:2}],[{text,title:'甲'},{text,title:'乙'}],{}]){
    const s=structuredClone(initial());
    const a=s.actors.venti;
    a.beliefs.topicTitles=entries;
    assert.ok(a.beliefs.knows.includes(text));
    assert.ok(!spokenBeliefs(a).beliefs.includes(text));
    assert.ok(!publicOpinions(s,rp,true).some(b=>b.testimony.text===text));
    assert.ok(!compileStudioSteeringForRp(s,{rpState:rp}).includes(text));
  }
});
test('explicit removal restores normal visibility but cannot override private scope',()=>{
  const s=initial();
  assert.equal(publicOpinions(s,rp,true).at(-1).label,'聊聊「排练」');
  const removed=applyStudioAction(s,{...cmd,op:'set_topic_title',topicTitle:''}).state;
  assert.ok(spokenBeliefs(removed.actors.venti).beliefs.includes(text));
  const hidden=applyStudioAction(removed,{...cmd,topicTitle:'',disclosure:'private'}).state;
  assert.ok(!spokenBeliefs(hidden.actors.venti).beliefs.includes(text));
});
