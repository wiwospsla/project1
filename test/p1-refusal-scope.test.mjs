import test from 'node:test';
import assert from 'node:assert/strict';
import {planScene,guardScene,renderLocal} from '../src/core/story_compass.mjs';
import {applyRpTurn,createRpWorldState,companionView,synthesizeLocalFallbackTurn} from '../src/core/rp_engine.mjs';

const action='我把钥匙还给店主。';
const viewOf=content=>({history:[{role:'player',content}]});
for(const content of ['她让我代签，我拒绝了。','我拒绝替船长冒签。']){
  test(`scope of ${content}`,()=>{
    const state=createRpWorldState();
    const next=applyRpTurn(state,{playerAction:content,turnResult:synthesizeLocalFallbackTurn(state,content)});
    const view=companionView(next);
    for(const move of [action,'我把账本放回抽屉。','我去喝茶。']){
      const plan=planScene({view,action:move});
      assert.ok(plan.declinedProxy);assert.notEqual(plan.phase,'refusal');
      assert.ok(!guardScene(plan,{memoryAdd:'玩家同意冒签'}));
      assert.ok(guardScene(plan,{narration:'你答应了明天归还钥匙。'}));
      const turn=renderLocal(plan,synthesizeLocalFallbackTurn(next,move));
      assert.doesNotMatch(turn.narration,/退开半步/);
      const result=applyRpTurn(next,{playerAction:move,turnResult:turn});
      assert.equal(result.history.at(-2).content,move);
      assert.ok(planScene({view:companionView(result),action:'继续'}).declinedProxy);
    }
    const other=Object.values(next.relationships).find(p=>p.name!==next.companion);
    assert.ok(other);
    assert.equal(planScene({view:companionView({...next,companion:other.name}),action}).declinedProxy,false);
    assert.equal(planScene({view:{history:[{role:'player',content,obsolete:true}]},action}).declinedProxy,false);
  });
}
test('a separate mention of forgery cannot cancel an invitation refusal',()=>{
  const view=viewOf('我拒绝参加宴会，他提到了冒签。');
  const plan=planScene({view,action:'我只是坐下。'});
  assert.ok(plan.declined);assert.equal(plan.declinedProxy,false);
  assert.equal(guardScene(plan,{narration:'你被迫答应了。'}),false);
});
