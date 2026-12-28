// test/rp_action_parser.test.mjs - Group B regression tests for preset-aware offline action recognition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LOCATIONS,
  DEFAULT_NPCS,
  createRpWorldState,
  parseFreeActionSignals,
  synthesizeLocalFallbackTurn,
  applyRpTurn,
} from '../src/core/rp_engine.mjs';
import { DSMP_LOCATIONS, DSMP_NPCS, createDsmpRpState } from '../src/core/presets.mjs';

test('RP-B-1 Windblume explicit intents reach all 5 locations and all 5 NPCs offline', () => {
  const locationCases = [
    ['前往花语花店看看', 'floral_whisper'],
    ['推开天使的馈赠酒馆木门', 'angels_share'],
    ['走上西风大教堂台阶', 'favonius_plaza'],
    ['前往果酒湖栈桥吹风', 'cider_lake_dock'],
    ['回到风花广场喷泉边', 'windblume_plaza'],
  ];
  for (const [action, expectedScene] of locationCases) {
    const s0 = createRpWorldState({ scene: expectedScene === 'windblume_plaza' ? 'angels_share' : 'windblume_plaza' });
    const sig = parseFreeActionSignals(action, s0);
    assert.equal(sig.moveTo, expectedScene, `Expected moveTo=${expectedScene} for: ${action}`);
    const fb = synthesizeLocalFallbackTurn(s0, action);
    const s1 = applyRpTurn(s0, { playerAction: action, turnResult: fb });
    assert.equal(s1.scene, expectedScene);
    const locMeta = DEFAULT_LOCATIONS.find((l) => l.id === expectedScene);
    assert.ok(fb.narration.includes(locMeta.name));
  }

  const npcCases = [
    ['去找温迪打听诗签', 'venti'],
    ['向安柏询问巡逻情况', 'amber'],
    ['跟芙萝拉聊聊花束', 'flora'],
    ['去问琴关于骑士团的安排', 'jean'],
    ['找迪卢克要一杯果酒', 'diluc'],
  ];
  for (const [action, expectedNpc] of npcCases) {
    const s0 = createRpWorldState();
    const sig = parseFreeActionSignals(action, s0);
    assert.equal(sig.speakTo, expectedNpc, `Expected speakTo=${expectedNpc} for: ${action}`);
    const fb = synthesizeLocalFallbackTurn(s0, action);
    assert.equal(fb.speaker, DEFAULT_NPCS[expectedNpc].name);
  }
});

test('RP-B-2 DSMP preset explicit intents reach all 5 locations and all 5 NPCs offline', () => {
  const dsmpLocationCases = [
    ['回到北境雪屋烤火', 'snow_cabin'],
    ['前往辛迪加议事厅听取传闻', 'syndicate_hall'],
    ['走向旧城废墟查看痕迹', 'new_lmanberg_ruins'],
    ['去公共屋十字路口打探动向', 'community_house'],
    ['登上雪岭瞭望台俯瞰远方', 'watchtower_ridge'],
  ];
  for (const [action, expectedScene] of dsmpLocationCases) {
    const s0 = createDsmpRpState();
    const sig = parseFreeActionSignals(action, s0);
    assert.equal(sig.moveTo, expectedScene, `Expected DSMP moveTo=${expectedScene} for: ${action}`);
    const fb = synthesizeLocalFallbackTurn(s0, action);
    const s1 = applyRpTurn(s0, { playerAction: action, turnResult: fb });
    assert.equal(s1.scene, expectedScene);
    const locMeta = DSMP_LOCATIONS.find((l) => l.id === expectedScene);
    assert.ok(fb.narration.includes(locMeta.name) || s1.history.at(-1).scene === expectedScene);
  }

  const dsmpNpcCases = [
    ['找 Technoblade 商量对策', 'techno'],
    ['去问 Philza 蜡封的事', 'philza'],
    ['跟 Tommy 核对门口脚印', 'tommy'],
    ['向 Ranboo 询问议会消息', 'ranboo'],
    ['去试探 Dream 的真正意图', 'dream'],
  ];
  for (const [action, expectedNpc] of dsmpNpcCases) {
    const s0 = createDsmpRpState();
    const sig = parseFreeActionSignals(action, s0);
    assert.equal(sig.speakTo, expectedNpc, `Expected DSMP speakTo=${expectedNpc} for: ${action}`);
    const fb = synthesizeLocalFallbackTurn(s0, action);
    assert.equal(fb.speaker, DSMP_NPCS[expectedNpc].name);
  }
});

test('RP-B-3 Negations, hypotheticals, hearsay, and homonyms do not mutate world state', () => {
  const w0 = createRpWorldState({ scene: 'windblume_plaza', companion: '温迪' });
  const wNegativeInputs = [
    '不去花语花店，先留在原地观察',
    '我才不买风车菊，也不找芙萝拉',
    '如果去天使的馈赠打听传闻会怎样？',
    '假如我答应明天见温迪，他会信吗',
    '听说安柏去了西风大教堂台阶',
    '广场上有人在弹琴，琴声很好听',
    '我没拆开无名诗签，也没有送完花束',
  ];
  for (const action of wNegativeInputs) {
    const sig = parseFreeActionSignals(action, w0);
    assert.equal(sig.moveTo, null, `Should not move on: ${action}`);
    assert.equal(sig.speakTo, null, `Should not speakTo on: ${action}`);
    assert.equal(sig.itemGain, null, `Should not gain item on: ${action}`);
    assert.equal(sig.questDone, null, `Should not complete quest on: ${action}`);
    assert.equal(sig.promiseAdd, null, `Should not add promise on: ${action}`);
    const fb = synthesizeLocalFallbackTurn(w0, action);
    const w1 = applyRpTurn(w0, { playerAction: action, turnResult: fb });
    assert.equal(w1.scene, 'windblume_plaza');
    assert.equal(w1.inventory.length, w0.inventory.length);
    assert.deepEqual(w1.quests, w0.quests);
    assert.deepEqual(w1.promises, w0.promises);
  }

  const d0 = createDsmpRpState();
  const dNegativeInputs = [
    '不去辛迪加议事厅，留在雪屋',
    '如果登上雪岭瞭望台会不会太显眼？',
    'I had a dream about snow and potatoes',
    '听说 Dream 在旧城废墟出现过',
    '我没有拆开圆桌密信，也还没召开紧急圆桌',
  ];
  for (const action of dNegativeInputs) {
    const sig = parseFreeActionSignals(action, d0);
    assert.equal(sig.moveTo, null, `DSMP should not move on: ${action}`);
    assert.equal(sig.speakTo, null, `DSMP should not speakTo on: ${action}`);
    assert.equal(sig.questDone, null, `DSMP should not complete quest on: ${action}`);
    const fb = synthesizeLocalFallbackTurn(d0, action);
    const d1 = applyRpTurn(d0, { playerAction: action, turnResult: fb });
    assert.equal(d1.scene, 'snow_cabin');
    assert.deepEqual(d1.quests, d0.quests);
  }
});

test('RP-B-4 Contrastive clauses and preset isolation work cleanly', () => {
  const w0 = createRpWorldState({ scene: 'windblume_plaza' });
  const contrastSig = parseFreeActionSignals('不去花语花店，改去天使的馈赠找迪卢克', w0);
  assert.equal(contrastSig.moveTo, 'angels_share');
  assert.equal(contrastSig.speakTo, 'diluc');

  // Windblume state should not match DSMP locations; DSMP state should not match Windblume locations.
  const crossW = parseFreeActionSignals('前往辛迪加议事厅找 Philza', w0);
  assert.equal(crossW.moveTo, null);
  assert.equal(crossW.speakTo, null);

  const d0 = createDsmpRpState();
  const crossD = parseFreeActionSignals('前往花语花店找芙萝拉', d0);
  assert.equal(crossD.moveTo, null);
  assert.equal(crossD.speakTo, null);
});
