// Tests for studio_rp_bridge.mjs connecting /api/rp/turn <-> unified Studio V3 state.
import { test } from 'node:test';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';

test('RP targets the companion and scene, independent of editor selection', () => {
  const state = createEmptyStudioState();
  state.actors.b = createActorCard({ id: 'b', name: '乙' });
  state.scenes.loc = createSceneCard({ id: 'loc', name: '小径' });
  const rpState = { companion: '乙', scene: 'loc', relationships: { b: { name: '乙' } } };
  const original = structuredClone(state);
  const next = syncRpTurnIntoStudio(state, { rpState, playerAction: '追问真相' }).state;
  assert.equal(next.activeActorId, 'oc_1');
  assert.equal(next.activeSceneId, 'sc_1');
  assert.deepEqual(next.actors.oc_1, original.actors.oc_1);
  assert.deepEqual(next.scenes.sc_1, original.scenes.sc_1);
  assert.notDeepEqual(next.actors.b, original.actors.b);
  assert.equal(next.scenes.loc.traces.length, 1);
  const unknown = syncRpTurnIntoStudio(state, { rpState: { scene: 'other', companion: '未知' }, playerAction: '追问' });
  assert.deepEqual(unknown.state.actors, original.actors);
  assert.equal(unknown.state.tick, state.tick + 1);
});
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { compileStudioSteeringForRp, syncRpTurnIntoStudio } from '../src/core/studio_rp_bridge.mjs';

test('RP-BRIDGE-1 compiles live Studio V3 state (defense/vibe/traces/gamelet/beats) into steering', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, {
    op: 'add_trace', text: '门口沾湿的蜡封', kind: 'clue', keywords: '蜡封', decayPerTick: 5,
  }).state;
  st = applyStudioAction(st, { op: 'launch_gamelet', type: 'progress_clocks' }).state;
  st = applyStudioAction(st, { op: 'step_gamelet', move: 'devils_bargain' }).state;

  const block = compileStudioSteeringForRp(st);
  assert.ok(block.includes('Studio V3 实时动态约束'), 'must emit steering header');
  assert.ok(block.includes('门口沾湿的蜡封'), 'must surface visible scene trace');
  assert.ok(block.includes('多重局势时钟'), 'must surface active gamelet');
});

test('RP-BRIDGE-2 syncs player RP action back into ActorCard memories, stocks & SceneCard traces', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, {
    op: 'add_memory', event: '雪夜失信', keywords: '密信,雪夜', scar: '对匿名来信高度戒备', intensity: 90,
  }).state;

  const beforeArousal = st.actors.oc_1.dynamics.stocks['oc_1.arousal'].value;
  const beforeTraces = st.scenes.sc_1.traces.length;

  const res = syncRpTurnIntoStudio(st, {
    playerAction: '追问那封密信到底是谁寄来的',
    delta: { tension: 6 },
  });
  assert.equal(res.ok, true);
  assert.equal(res.interactionId, 'probe_boundary');
  assert.ok(res.triggered.length >= 1, 'keyword 密信 must wake actor memory');
  assert.ok(res.state.actors.oc_1.dynamics.stocks['oc_1.arousal'].value > beforeArousal);
  assert.equal(res.state.scenes.sc_1.traces.length, beforeTraces + 1);
});

test('RP-BRIDGE-3 passive action ticks scene background clock and handles null state gracefully', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, {
    op: 'add_trace', text: '微温茶杯', kind: 'ambient', keywords: '茶', decayPerTick: 8,
  }).state;
  const res = syncRpTurnIntoStudio(st, { playerAction: '站在窗边静静观察', delta: {} });
  assert.equal(res.ok, true);
  assert.equal(res.interactionId, null);
  assert.equal(res.state.scenes.sc_1.traces[0].freshness, 92);

  const empty = syncRpTurnIntoStudio(null, { playerAction: 'hi' });
  assert.equal(empty.ok, false);
  assert.equal(compileStudioSteeringForRp(null), '');
});
