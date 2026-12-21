// test/rp_engine.test.mjs - Externalized World-State LLM RP Mainline tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRpWorldState,
  buildRpPrompt,
  parseRpTurnOutput,
  synthesizeLocalFallbackTurn,
  applyRpTurn,
} from '../src/core/rp_engine.mjs';

test('RP-MAIN-1 builds compact world-anchored prompt and parses strict JSON + freeform fallback', () => {
  const s0 = createRpWorldState({ playerName: '空', companion: '温迪', promises: ['黄昏看花灯'] });
  const prompt = buildRpPrompt(s0, '追问无名诗签的来历');
  assert.equal(prompt[0].role, 'system');
  assert.ok(prompt[0].content.includes('黄昏看花灯'));
  assert.ok(prompt[0].content.includes('温迪'));
  assert.ok(prompt.at(-1).content.includes('追问无名诗签的来历'));

  const raw = JSON.stringify({
    speaker: '温迪', narration: '晚风卷起诗签。',
    choices: [{ label: '追问', action: 'ask', delta: { trust: 5 } }],
    memoryAdd: '追问诗签', slotNext: 'night',
  });
  const ok = parseRpTurnOutput('```json\n' + raw + '\n```');
  assert.equal(ok.ok, true);
  assert.equal(ok.speaker, '温迪');
  assert.equal(ok.choices.length, 1);
  assert.equal(ok.slotNext, 'night');

  // Non-JSON free prose degrades gracefully with 3 default choices
  const prose = parseRpTurnOutput('琴笑着递来一杯温热的花茶，窗外灯火渐起。');
  assert.equal(prose.ok, true);
  assert.equal(prose.choices.length, 3);
});

test('RP-MAIN-2 applyRpTurn mutates zero inputs, bounds trust/tension, and persists memories/history', () => {
  const s0 = createRpWorldState();
  const fb = synthesizeLocalFallbackTurn(s0, '');
  const s1 = applyRpTurn(s0, { playerAction: '', delta: { trust: 99, tension: -99 }, turnResult: fb });
  assert.equal(s0.turn, 0);
  assert.equal(s1.turn, 1);
  assert.equal(s1.variables.trust, 100);
  assert.equal(s1.variables.tension, 0);
  assert.equal(s1.memories.length, 2);
  assert.equal(s1.history.length, 1);
  assert.equal(s1.slot, 'night');
});
