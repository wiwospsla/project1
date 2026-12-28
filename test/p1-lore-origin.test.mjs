import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpWorldState, buildRpPrompt, synthesizeLocalFallbackTurn } from '../src/core/rp_engine.mjs';

const content = '石塔的钥匙在井底';
function render(origin, visibility = 'public', source = '第六章') {
  const state = createRpWorldState({ lorebook: [{ id: 'tower', keys: ['石塔'], content, origin, visibility, source }] });
  return [buildRpPrompt(state, '看看石塔')[0].content, synthesizeLocalFallbackTurn(state, '看看石塔').narration];
}

test('hypotheses remain tentative in both generation paths', () => {
  const [prompt, text] = render('hypothesis');
  assert.match(prompt, /未证实推测.*石塔的钥匙在井底/);
  assert.match(text, /还没得到证实.*石塔的钥匙在井底/);
  for (const output of render('branch')) assert.match(output, /本分支设定.*石塔的钥匙在井底/);
});

test('canon label requires attribution and never bypasses visibility', () => {
  for (const output of render('canon')) assert.match(output, /作者标注的原作记载.*石塔的钥匙在井底/);
  for (const output of render('canon', 'public', '')) assert.doesNotMatch(output, /原作记载/);
  for (const output of render('canon', 'author')) assert.doesNotMatch(output, /石塔的钥匙在井底/);
});
