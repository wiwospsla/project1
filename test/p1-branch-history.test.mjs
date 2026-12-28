import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpWorldState, applyRpTurn, buildRpPrompt, companionView, synthesizeLocalFallbackTurn } from '../src/core/rp_engine.mjs';

const key = { id: 'key', keys: ['石塔'], factId: 'location', origin: 'branch', content: '钥匙在井底' };
const playerAction = '检查石塔';
const prompt = s => JSON.stringify(buildRpPrompt(companionView(s), playerAction));
for (const mode of ['offline_fallback', 'llm_live']) {
  test(`${mode}: preserve player history while withdrawing changed or inaccessible evidence`, () => {
    const s = createRpWorldState({ lorebook: [key] });
    const turnResult = mode === 'llm_live' ? { narration: '钥匙在井底', memoryAdd: '记住井底', promiseAdd: '去井底' }
      : synthesizeLocalFallbackTurn(s, playerAction);
    const played = applyRpTurn(s, { mode, playerAction, turnResult });
    const restored = createRpWorldState(JSON.parse(JSON.stringify(played)));
    assert.match(prompt(restored), /井底/);
    const changed = { ...restored, lorebook: [{ ...key, content: '钥匙在城门' }] };
    assert.match(prompt(changed), /历史说法已失效/);
    assert.match(prompt(changed), /城门/);
    assert.doesNotMatch(prompt(changed), /井底/);
    const hidden = { ...restored, lorebook: [{ ...key, visibility: 'author' }] };
    assert.doesNotMatch(prompt(hidden), /井底|历史说法/);
    assert.match(hidden.history.at(-1).content, /井底/);
    assert.equal(hidden.history[0].content, playerAction);
    assert.equal(prompt({ ...restored, lorebook: [...restored.lorebook, { id: 'other', keys: ['船'], content: '海风' }] }), prompt(restored));
  });
}
test('withdrawal of one source suppresses mixed assistant text and notes while keeping the player archive', () => {
  const other = { id: 'guard', keys: ['石塔'], content: '守卫名叫林', visibility: 'actor', actorId: 'venti' };
  const s = createRpWorldState({ lorebook: [key, other] });
  const played = applyRpTurn(s, { playerAction, mode: 'llm_live', turnResult: {
    narration: '林说钥匙在井底', promiseAdd: '约林见面', memoryAdd: '林的证词' } });
  assert.match(prompt(played), /林的证词/);
  const restricted = { ...played, lorebook: [key, { ...other, visibility: 'author' }] };
  assert.doesNotMatch(prompt(restricted), /林说|约林|林的证词|守卫名叫林/);
  assert.match(prompt(restricted), /钥匙在井底/);
  assert.equal(restricted.history.at(-1).content, '林说钥匙在井底');
});

test('legacy references with no revision cannot silently establish current truth', () => {
  const s = createRpWorldState({ lorebook: [{ ...key, content: '钥匙在城门' }], history: [
    { role: 'narrator', witness: 'venti', content: '井底', loreIds: ['key'] }] });
  assert.doesNotMatch(prompt(s), /井底/);
  assert.equal(s.history[0].content, '井底');
});
