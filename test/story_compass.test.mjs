import test from 'node:test';
import assert from 'node:assert/strict';
import { guardScene, planScene, renderLocal } from '../src/core/story_compass.mjs';

const turn = Object.freeze({ narration: '原有句子。', choices: [], memoryAdd: '', promiseAdd: '', switchSet: {}, ok: true });
const plan = (action, view = {}, style = 'auto') => planScene({ view, action, style });
const witnessed = (content, role = 'narrator') => ({ history: [{ role, content }] });

test('只改变历史有效性，已揭露才转后果', () => {
  const view = witnessed('结果已经揭晓。');
  const after = plan('接下来呢？', view);
  assert.equal(after.phase, 'consequence');
  assert.match(after.steering, /后果/);
  assert.equal(plan('接下来呢？', witnessed('结果还没揭晓。')).phase, 'dialogue');
  view.history[0].obsolete = true;
  const before = plan('接下来呢？', view);
  assert.equal(before.phase, 'dialogue');
  assert.doesNotMatch(before.steering, /结果已经揭晓/);
});

test('同一行动，仅可见承诺能提供约定回响，日常无需介入', () => {
  const view = { promises: ['明早见面'] };
  assert.equal(plan('还记得约定吗？').phase, 'dialogue');
  assert.equal(plan('还记得约定吗？', view).phase, 'promise');
  assert.match(plan('还记得约定吗？', view).steering, /明早见面/);
  assert.equal(plan('我去散步', view).phase, 'daily');
});

test('只改变落款主体，方向随之改变', () => {
  assert.equal(plan('我写下自己的名字').phase, 'realName');
  assert.equal(plan('我写下别人的名字').phase, 'forgery');
  assert.equal(plan('继续', witnessed('我写下别人的名字', 'player')).phase, 'forgery');
});

test('自动模式原样返回，指定风格只增加局部表达，回响取自可见文本', () => {
  const view = witnessed('桌面有一道划痕。');
  assert.equal(renderLocal(plan('我坐下', view), turn), turn);
  const lines = new Set();
  for (const style of ['subtle', 'direct', 'echo']) {
    const p = plan('我坐下', view, style);
    assert.deepEqual(p.choices.map(c => c.id), ['subtle', 'direct', 'echo']);
    assert.equal(p.selected, style);
    const result = renderLocal(structuredClone(p), turn);
    assert.deepEqual({ ...result, narration: turn.narration }, turn);
    assert.ok(result.narration.startsWith(turn.narration));
    if (style === 'echo') assert.match(result.narration, /划痕/);
    lines.add(result.narration);
  }
  assert.equal(lines.size, 3);
});

test('拒绝后允许日常，保留行动边界，普通地名与收藏不触发保密', () => {
  const p = plan('我去散步',witnessed('拒绝参与','player'));
  assert.equal(p.phase,'daily');
  assert.equal(guardScene(p,{narration:'你被迫答应了。'}),false);
  for (const input of ['看收藏品','去西藏旅行']) assert.notEqual(plan(input).phase,'hidden');
});

test('拒绝优先于风格，恢复参与需明确改变选择', () => {
  const view = witnessed('我拒绝参与', 'player');
  for (const style of ['auto', 'direct', 'echo', 'subtle']) {
    const p = plan('我只是坐下', view, style);
    assert.equal(p.phase, 'refusal');
    assert.equal(guardScene(p, { narration: '你被迫答应了。' }), false);
    assert.equal(guardScene(p, { narration: '他没有强迫你。' }), true);
    const result = renderLocal(p, { ...turn, choices: [{ label: '你必须参加' }, { label: '离开' }] });
    assert.deepEqual(result.choices, [{ label: '离开' }]);
    assert.ok(guardScene(p, result));
  }
  assert.notEqual(plan('我改主意了，同意参与', view).phase, 'refusal');
});

test('背包和未过滤的世界书不进入计划，隐藏跨回合约束回响和对话', () => {
  const action = '我把甲号物品藏进口袋。';
  const view = { ...witnessed(action, 'player'), inventory: ['乙号物品'], lorebook: [{ content: '丙号物品' }] };
  for (const text of ['我点头', '我拒绝参与']) {
    const p = plan(text, view, 'echo');
    assert.doesNotMatch(JSON.stringify(p), /号物品/);
    assert.equal(guardScene(p, { narration: '对方发现了你藏在口袋里的甲号物品。' }), false);
    assert.equal(guardScene(p, { narration: '对方没有看到口袋里的东西。' }), true);
    assert.doesNotMatch(renderLocal(p, turn).narration, /号物品/);
  }
  assert.equal(plan(action).phase, 'hidden');
  assert.notEqual(plan('我主动出示甲号物品', view).phase, 'hidden');
});
