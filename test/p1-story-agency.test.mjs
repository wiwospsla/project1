import test from 'node:test';
import assert from 'node:assert/strict';
import {planScene,guardScene,renderLocal} from '../src/core/story_compass.mjs';

test('after declining, a factual question changes the focus but does not reopen an invitation',()=>{
  const view={history:[{role:'player',content:'下一轮我不参与。'}]};
  const plan=planScene({view,action:'那些盘子漂去哪儿？'});
  assert.ok(plan.followup && plan.declined);
  assert.match(plan.steering,/先具体回答/);
  assert.equal(guardScene(plan,{narration:'下一轮漂流宴快开始了，你要是——'}),false);
  assert.equal(guardScene(plan,{narration:'沿水道回到清洗间。'}),true);
  assert.equal(guardScene(plan,{narration:'你要是顺着水流看，就会看到出口。'}),true);
  assert.doesNotMatch(renderLocal(plan,{narration:'他看向水面。'}).narration,/好，就到这里/);
  const agreed=planScene({view,action:'我改主意了，同意参与。'});
  assert.equal(agreed.declined,false);
});
