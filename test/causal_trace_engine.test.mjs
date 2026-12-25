// Tests for externalized causal trace & multi-function collision engine (src/core/causal_trace_engine.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectObservableSnapshot,
  computeCollisionAnchors,
  evaluateCausalStep,
  appendCausalTraceWriteback,
} from '../src/core/causal_trace_engine.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { createStoryProcessState } from '../src/core/story_process.mjs';
import { injectPulse, registerFlow, stepTimescale } from '../src/core/timescale_engine.mjs';
import { syncRpTurnIntoStudio } from '../src/core/studio_rp_bridge.mjs';

test('TRACE-1 cross-function collision detects delay_vs_lock_bottleneck from pure external state', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_scene', id: 'sc_tower', name: '钟楼' }).state;
  st = applyStudioAction(st, {
    op: 'upsert_scene_exit', fromSceneId: 'sc_1', toSceneId: 'sc_tower', costTicks: 2, lockSwitch: 'A',
  }).state;
  st = applyStudioAction(st, { op: 'toggle_self_switch', sceneId: 'sc_1', letter: 'A' }).state;
  // Register a delayed flow on scene sc_1 and inject pulse so inFlight signal is 1 tick away
  const fRes = registerFlow(st.scenes.sc_1.dynamics, {
    id: 'fl_rumor_alert', from: 'sc_1.rumor', to: 'sc_1.alertLevel', delay: 1, weight: 0.8, fidelity: 0.9,
  });
  const pDyn = injectPulse(fRes.state, { stockId: 'sc_1.rumor', delta: 30, reason: 'external_leak' }).state;
  st = {
    ...st,
    activeSceneId: 'sc_1',
    scenes: { ...st.scenes, sc_1: { ...st.scenes.sc_1, dynamics: pDyn } },
  };

  const obs = collectObservableSnapshot(st, '核查门口动静');
  assert.equal(obs.lockedExits.length, 1);
  // Default SceneCard already carries a rumor->alertLevel delayed flow, so 1 pulse emits 2 in-flight signals.
  assert.ok(obs.arrivingSoon.length >= 1);
  assert.ok(obs.arrivingSoon.some((s) => s.flowId === 'fl_rumor_alert'));

  const col = computeCollisionAnchors(obs);
  assert.equal(col.anchors[0].kind, 'delay_vs_lock_bottleneck');
  assert.ok(col.anchors[0].score >= 80);
});

test('TRACE-2 witness_evidence_collision fires when >=2 occupants share fresh observable traces', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_actor', id: 'oc_2', name: '渡鸦' }).state;
  st = applyStudioAction(st, {
    op: 'add_trace', sceneId: 'sc_1', text: '门槛湿脚印', kind: 'clue', decayPerTick: 5,
  }).state;
  st = {
    ...st,
    scenes: { ...st.scenes, sc_1: { ...st.scenes.sc_1, occupants: ['oc_1', 'oc_2'] } },
  };
  const step = evaluateCausalStep(st, { eventText: '查看门槛', sp: createStoryProcessState('windblume') });
  assert.ok(step.collisions.anchors.some((a) => a.kind === 'witness_evidence_collision'));
  assert.equal(step.traceSteps.length >= 3, true);
});

test('TRACE-3 zero-delta repeated steps trigger FLAT_BEAT_DRIFT and appendCausalTraceWriteback logs residue', () => {
  let st = createEmptyStudioState();
  const sp = createStoryProcessState('windblume');
  const s1 = evaluateCausalStep(st, { eventText: '原地等待', sp });
  assert.equal(s1.collisions.hasStateShift, false);
  st = appendCausalTraceWriteback(st, s1);

  const s2 = evaluateCausalStep(st, { eventText: '原地等待', sp });
  assert.equal(s2.collisions.isFlatDrift, true);
  assert.ok(s2.traceSteps.some((t) => t.layer === 'T3_DRIFT_ALERT'));
  assert.ok(s2.collisions.anchors.some((a) => a.kind === 'action_repetition_friction'));

  // syncRpTurnIntoStudio records causalTraceLog & updates lastCausalTrace automatically
  const synced = syncRpTurnIntoStudio(st, { playerAction: '追问证据并抬高戒备', delta: { tension: 10 } });
  assert.equal(synced.ok, true);
  assert.ok(Array.isArray(synced.causalTrace) && synced.causalTrace.length >= 3);
  assert.ok(Array.isArray(synced.state.causalTraceLog) && synced.state.causalTraceLog.length >= 2);
});

test('TRACE-4 switches cleanly across conflict_mckee_coyne, kishotenketsu & subvert_convention', () => {
  let st = createEmptyStudioState();
  const sp = createStoryProcessState('windblume');
  const m1 = evaluateCausalStep(st, { eventText: '核验', sp, metaMode: 'conflict_mckee_coyne' });
  const m2 = evaluateCausalStep(st, { eventText: '风吹窗台', sp, metaMode: 'kishotenketsu' });
  const m3 = evaluateCausalStep(st, { eventText: '主动退让', sp, metaMode: 'subvert_convention' });

  assert.equal(m1.metaMode, 'conflict_mckee_coyne');
  assert.ok(m1.modeDirective.includes('冲突'));
  assert.equal(m2.metaMode, 'kishotenketsu');
  assert.ok(m2.modeDirective.includes('起承转合'));
  assert.equal(m3.metaMode, 'subvert_convention');
  assert.ok(m3.modeDirective.includes('反预期偏离'));
  // Ensure stepTimescale integration keeps trace slope accurate
  const d1 = injectPulse(st.actors.oc_1.dynamics, { stockId: 'oc_1.arousal', delta: 25 }).state;
  const d2 = stepTimescale(d1, 1).state;
  st = { ...st, actors: { oc_1: { ...st.actors.oc_1, dynamics: d2 } } };
  const sGrad = evaluateCausalStep(st, { eventText: '继续观察', sp });
  assert.ok(sGrad.collisions.deltaNorm > 0);
});
