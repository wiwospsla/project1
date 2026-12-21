// test/rp_engine.test.mjs - Externalized World-State Open-World LLM RP Simulator tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRpWorldState,
  retrieveActiveLore,
  parseFreeActionSignals,
  buildRpPrompt,
  parseRpTurnOutput,
  synthesizeLocalFallbackTurn,
  applyRpTurn,
} from '../src/core/rp_engine.mjs';

test('RP-OPEN-1 builds world-anchored prompt with Lorebook, NPCs, inventory & quests; parses structured patch', () => {
  const s0 = createRpWorldState({ playerName: '空', companion: '温迪', promises: ['黄昏看花灯'] });
  const lore = retrieveActiveLore(s0.lorebook, ['我想追查诗签上的署名']);
  assert.ok(lore.some((l) => l.id === 'lore_poem'));

  const prompt = buildRpPrompt(s0, '追问无名诗签的来历并准备去酒馆');
  assert.equal(prompt[0].role, 'system');
  assert.ok(prompt[0].content.includes('黄昏看花灯'));
  assert.ok(prompt[0].content.includes('命中世界书(Lorebook)'));
  assert.ok(prompt[0].content.includes('背包物品'));
  assert.ok(prompt[0].content.includes('进行中任务'));
  assert.ok(prompt[0].content.includes('角色关系网'));
  assert.ok(prompt.at(-1).content.includes('追问无名诗签的来历'));

  const raw = JSON.stringify({
    speaker: '温迪', narration: '晚风卷起诗签。',
    choices: [{ label: '追问', action: 'ask', delta: { trust: 5 } }],
    memoryAdd: '追问诗签', nextScene: 'angels_share', companion: '迪卢克',
    itemAdd: '蒲公英苹果酿', questComplete: 'q_poem',
    switchSet: { found_poem_clue: true }, relDelta: { diluc: 6 }, slotNext: 'night',
  });
  const ok = parseRpTurnOutput('```json\n' + raw + '\n```');
  assert.equal(ok.ok, true);
  assert.equal(ok.nextScene, 'angels_share');
  assert.equal(ok.itemAdd, '蒲公英苹果酿');
  assert.equal(ok.questComplete, 'q_poem');
  assert.equal(ok.relDelta.diluc, 6);

  const s1 = applyRpTurn(s0, { playerAction: '追问诗签去酒馆', delta: { trust: 5 }, turnResult: ok, mode: 'llm_live' });
  assert.equal(s1.scene, 'angels_share');
  assert.equal(s1.companion, '迪卢克');
  assert.ok(s1.inventory.includes('蒲公英苹果酿'));
  assert.deepEqual(s1.history.at(-1).inventoryDelta, [{ op: 'add', item: '蒲公英苹果酿' }]);
  assert.equal(s1.quests.find((q) => q.id === 'q_poem').status, 'done');
  assert.equal(s1.switches.found_poem_clue, true);
  assert.equal(s1.relationships.diluc.trust, 48);
  assert.equal(s1.history.at(-1).mode, 'llm_live');

  // Verify live God's-Eye sim context injects into RP mainline prompt (three-stream linkage!)
  const linkedPrompt = buildRpPrompt(s1, '看看周围局势', {
    tick: 5,
    nodes: [{ label: '夜巡戒严动议', pressure: 76, deontic: ['forbid:夜闹'] }],
  });
  assert.ok(linkedPrompt[0].content.includes('夜巡戒严动议(76)'));
  assert.ok(linkedPrompt[0].content.includes('forbid:夜闹'));
});

test('RP-OPEN-2 free-text action parser drives open-world movement, items, NPCs & quests even offline', () => {
  const s0 = createRpWorldState();
  const sig = parseFreeActionSignals('我买一束风车菊去花语花店送完花顺便找芙萝拉答应明天见');
  assert.equal(sig.moveTo, 'floral_whisper');
  assert.equal(sig.speakTo, 'flora');
  assert.equal(sig.itemGain, '风车菊花束');
  assert.equal(sig.questDone, 'q_flower');
  assert.ok(sig.promiseAdd);

  const fb = synthesizeLocalFallbackTurn(s0, '我买一束风车菊去花语花店找芙萝拉');
  const s1 = applyRpTurn(s0, { playerAction: '我买一束风车菊去花语花店找芙萝拉', delta: { trust: 4 }, turnResult: fb });
  assert.equal(s0.turn, 0);
  assert.equal(s1.turn, 1);
  assert.equal(s1.scene, 'floral_whisper');
  assert.equal(s1.companion, '芙萝拉');
  assert.ok(s1.inventory.includes('风车菊花束'));
  assert.equal(s1.relationships.flora.trust, 54);
});
