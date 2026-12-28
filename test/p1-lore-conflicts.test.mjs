import test from 'node:test';
import assert from 'node:assert/strict';
import { createRpWorldState, buildRpPrompt, synthesizeLocalFallbackTurn, retrieveActiveLore } from '../src/core/rp_engine.mjs';

const a = { id: 'a', factId: 'key', keys: ['石塔'], origin: 'canon', source: '一', content: '钥匙在井底' };
const b = { ...a, id: 'b', content: '钥匙在城门', source: '二' };
const branch = { ...a, id: 'c', keys: ['藏钥匙'], origin: 'branch', content: '钥匙在屋顶' };
function outputs(lorebook) {
  const s = createRpWorldState({ lorebook });
  return [buildRpPrompt(s, '检查石塔')[0].content, synthesizeLocalFallbackTurn(s, '检查石塔').narration];
}
test('equal standing alternatives stay disputed in either order and before truncation', () => {
  assert.deepEqual(outputs([a,b]), outputs([b,a]));
  const auto = entries => entries.map((entry, i) => ({ ...entry, id: `lore_${i + 1}` }));
  assert.deepEqual(outputs(auto([a,b])), outputs(auto([b,a])));
  for (const out of outputs([a,b])) {
    assert.match(out, /说法不一/);
    assert.match(out, /井底/);
    assert.match(out, /城门/);
  }
  assert.equal(retrieveActiveLore([a,b], ['石塔'], { maxEntries: 1 })[0].conflict, true);
  assert.doesNotMatch(outputs([a,{...b,content:a.content}])[0], /说法不一/);
});
test('the present action outranks earlier dialogue and location even with a single free slot', () => {
  const old = ['花店','酒馆','约定'].map(content => ({ id: content, keys: [content], content }));
  const lore = [...old, a, b];
  const top = retrieveActiveLore(lore, ['检查石塔', '花店 酒馆 约定'], { maxEntries: 1 });
  assert.equal(top[0].conflict, true);
  assert.deepEqual(top[0].alternatives, ['a', 'b']);
  const state = createRpWorldState({ lorebook: lore, scene: 'floral_whisper', history: [{ role: 'player', content: '花店 酒馆 约定' }] });
  assert.match(buildRpPrompt(state, '检查石塔')[0].content, /说法不一/);
  assert.match(synthesizeLocalFallbackTurn(state, '检查石塔').narration, /说法不一/);
});

test('visible branch overrides canon across aliases, invisible claims cannot signal a conflict', () => {
  for (const out of outputs([b,a,branch])) {
    assert.match(out, /本分支设定.*屋顶/);
    assert.doesNotMatch(out, /井底|城门|说法不一/);
  }
  assert.deepEqual(outputs([a,{...branch,visibility:'author'}]), outputs([a]));
  assert.deepEqual(outputs([a,{...b,visibility:'actor',actorId:'jean'}]), outputs([a]));
  assert.deepEqual(outputs([a,{...b,origin:'hypothesis'}]), outputs([a]));
});
