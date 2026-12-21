// test/live_ui_schema.test.mjs - Declarative Live Nested UI Schema & offline SVG visual generator tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLiveStageUi,
  sanitizeWidget,
  buildSceneBackdropSvg,
  buildPortraitSvg,
} from '../src/core/live_ui_schema.mjs';

test('LIVEUI-1 builds nested stat bars, badges, alerts & gun cards from live RP/Sim/Story state', () => {
  const ui = buildLiveStageUi({
    rpState: {
      scene: 'floral_whisper', slot: 'night', companion: '芙萝拉', turn: 3,
      variables: { trust: 62, tension: 74 },
      inventory: ['风花节徽章', '风车菊花束'],
      quests: [{ id: 'q1', title: '查诗签', status: 'active' }],
      relationships: { flora: { name: '芙萝拉', trust: 68, mood: '警惕' } },
    },
    simState: { nodes: [{ label: '夜巡戒严动议', pressure: 80, summary: '压力临界' }] },
    storyProcess: { foreshadows: [{ plant: '旧风车刻痕', status: 'planted' }] },
    turn: {
      uiWidgets: [
        { type: 'card', id: 'dyn_clue', tone: 'gold', title: '新线索', body: '旧风车刻痕' },
        { type: 'script_inject', title: 'xss' },
      ],
    },
  });
  assert.equal(ui.schema, 'p1.live_stage_ui.v1');
  assert.equal(ui.companion, '芙萝拉');
  assert.ok(ui.widgets.some((w) => w.type === 'stat_bar' && w.value === 68));
  assert.ok(ui.widgets.some((w) => w.type === 'alert' && w.tone === 'rose'));
  assert.ok(ui.widgets.some((w) => w.id === 'dyn_clue'));
  assert.equal(ui.widgets.some((w) => w.type === 'script_inject'), false);
  assert.equal(sanitizeWidget({ type: 'bad' }), null);

  const bg = buildSceneBackdropSvg('floral_whisper', 'night');
  const pt = buildPortraitSvg('芙萝拉', '警惕');
  assert.ok(bg.startsWith('data:image/svg+xml;charset=utf-8,'));
  assert.ok(pt.startsWith('data:image/svg+xml;charset=utf-8,'));
});
