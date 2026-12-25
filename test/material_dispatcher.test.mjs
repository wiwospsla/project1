// Tests for V4-B TXT+Assets material dispatcher (src/core/material_dispatcher.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDispatchDraft, applyDispatchDraft } from '../src/core/material_dispatcher.mjs';
import { createEmptyCube, sampleCubeAtTick } from '../src/core/cube_architecture.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';

test('V4-B1 parses raw TXT + door assets into strictly separated 6-column preview draft', () => {
  const txt = [
    '角色：阿岚、渡鸦',
    '地方：旧钟楼',
    '一扇被锁住的旧钟楼铁门在雨夜慢慢传出谣言，钥匙藏在密信里。',
    '推门过场动画：拿到钥匙时靠近门打开，冷风惊动屋内人并留下湿脚印。',
  ].join('\n');
  const assets = '铁门_关.png\n铁门_半开.png\n铁门_全开.png';

  const draft = buildDispatchDraft({ text: txt, assets });
  assert.equal(draft.ok, true);
  assert.equal(draft.schema, 'p1.dispatch_draft.v1');
  assert.ok(draft.columns.actors.length === 2, 'should split 阿岚、渡鸦 into 2 separate actors');
  assert.ok(draft.columns.actors.some((a) => a.name === '阿岚'));
  assert.ok(draft.columns.actors.some((a) => a.name === '渡鸦'));
  assert.ok(draft.columns.scenes.length === 1 && draft.columns.scenes[0].name === '旧钟楼');
  assert.ok(draft.columns.icebergs.length >= 1, 'should detect submerged lock/rumor iceberg');
  assert.equal(draft.columns.bundles.length, 2, 'must NOT turn 角色/地方 header lines into bundles');
  const cut = draft.columns.bundles.find((b) => b.form === 'cutscene');
  assert.ok(cut, 'door animation line must be classified as cutscene');
  assert.ok(cut.artFacet.frames.some((f) => f.state === 'closed'));
  assert.ok(cut.artFacet.frames.some((f) => f.state === 'ajar'));
  assert.ok(cut.artFacet.frames.some((f) => f.state === 'open'));
  assert.ok(draft.columns.timeline.length === draft.columns.bundles.length);
  assert.equal(draft.columns.timeline[0].triggerFacet, undefined, 'timeline placements must stay pure');
  assert.equal(draft.columns.timeline[0].effectFacet, undefined, 'timeline placements must stay pure');
});

test('V4-B2 applyDispatchDraft respects user deselection and preserves existing Studio state', () => {
  const baseState = {
    schema: 'p1.studio_state.v1',
    actors: { oc_keep: createActorCard({ id: 'oc_keep', name: '原有角色' }) },
    scenes: { sc_keep: createSceneCard({ id: 'sc_keep', name: '原有场景' }) },
    cube: createEmptyCube(),
  };
  const draft = buildDispatchDraft({
    text: '角色：新角色甲\n地方：雨夜茶屋\n开门过场：推开木门发现密信。',
    assets: '木门_关.png,木门_开.png',
  });
  // Uncheck first actor row so only checked rows get imported
  draft.columns.actors[0].selected = false;

  const applied = applyDispatchDraft(baseState, draft);
  assert.equal(applied.ok, true);
  assert.ok(applied.state.actors.oc_keep, 'must preserve existing actor');
  assert.equal(Object.keys(applied.state.actors).length, 1, 'unchecked actor must NOT be added');
  assert.ok(Object.keys(applied.state.cube.icebergNodes).length >= 1);
  assert.ok(Object.keys(applied.state.cube.facetBundles).length >= 1);
  assert.ok(applied.state.cube.timelinePlacements.length >= 1);
  assert.ok(sampleCubeAtTick(applied.state.cube, 0.5).activeCount >= 1);
});
