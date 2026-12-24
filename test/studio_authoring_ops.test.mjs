// Tests for Studio V3 live authoring ops (traces, pages, custom axes, memories, signal interception)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyStudioState,
  applyStudioAction,
  buildStudioSnapshot,
} from '../src/core/unified_studio_store.mjs';

test('STUDIO-AUTH-1 adds/removes traces, memories, custom axes, and event pages live', () => {
  let st = createEmptyStudioState();

  const tr = applyStudioAction(st, {
    op: 'add_trace', text: '窗台沾湿的蜡封', kind: 'clue', keywords: '蜡封,信', decayPerTick: 10,
  });
  assert.equal(tr.ok, true);
  st = tr.state;
  assert.equal(st.scenes.sc_1.traces.length, 1);

  const mem = applyStudioAction(st, {
    op: 'add_memory', event: '旧约失信', keywords: '旧约,蜡封', scar: '不信匿名消息', intensity: 85,
  });
  assert.equal(mem.ok, true);
  st = mem.state;
  assert.equal(st.actors.oc_1.memories.length, 1);

  const ax = applyStudioAction(st, {
    op: 'add_custom_axis', scope: 'actor', key: 'sanity', label: '理智', layer: 'L1', value: 75,
  });
  assert.equal(ax.ok, true);
  st = ax.state;
  assert.equal(st.actors.oc_1.dynamics.stocks['oc_1.sanity'].value, 75);

  const pg = applyStudioAction(st, {
    op: 'upsert_page', label: '理智告警页', priority: 60, trigger: 'autorun',
    condScope: 'actor', condKey: 'sanity', condOp: '>=', condVal: 70,
    cmdOp: 'set_switch', cmdKey: 'sanity_checked', cmdValue: true,
  });
  assert.equal(pg.ok, true);
  st = pg.state;
  const snap = buildStudioSnapshot(st);
  assert.equal(snap.lint.ok, true);
  assert.equal(snap.vmMatch.winner.label, '理智告警页');

  const run = applyStudioAction(st, { op: 'run_vm' });
  assert.equal(run.ok, true);
  assert.equal(run.state.switches.sanity_checked, true);

  const delPg = applyStudioAction(run.state, { op: 'delete_page', id: snap.vmMatch.winner.id });
  assert.equal(delPg.ok, true);
  assert.equal(delPg.state.pages.some((p) => p.label === '理智告警页'), false);

  const rmTr = applyStudioAction(delPg.state, { op: 'remove_trace', traceId: st.scenes.sc_1.traces[0].id });
  assert.equal(rmTr.ok, true);
  assert.equal(rmTr.state.scenes.sc_1.traces.length, 0);
});

test('STUDIO-AUTH-2 intercepts an in-flight delayed signal emitted by solo interaction', () => {
  let st = createEmptyStudioState();
  // Trigger heat on scene so heat_to_rumor (delay=1) enters inFlight
  const inter = applyStudioAction(st, { op: 'solo_interact', interactionId: 'probe_boundary', note: '追问' });
  assert.equal(inter.ok, true);
  st = inter.state;
  const snap = buildStudioSnapshot(st);
  assert.ok(snap.inFlight.length >= 1, 'scene heat->rumor flow should enqueue delayed signal');
  const sig = snap.inFlight[0];

  const drop = applyStudioAction(st, {
    op: 'intercept_signal', scope: sig.scope || 'scene', signalId: sig.id, action: 'drop',
  });
  assert.equal(drop.ok, true);
  const afterSnap = buildStudioSnapshot(drop.state);
  assert.equal(afterSnap.inFlight.some((s) => s.id === sig.id), false);
});

test('STUDIO-AUTH-3 exports & imports cross-AU Core Capsule cleanly without leaking beliefs', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'add_memory', event: '旧雪夜', keywords: '雪', scar: '怕失联', intensity: 90 }).state;
  const exp = applyStudioAction(st, { op: 'export_capsule' });
  assert.equal(exp.ok, true);
  assert.equal(exp.capsule.schema, 'p1.oc_core_capsule.v1');
  assert.equal(exp.capsule.beliefs, undefined);

  const imp = applyStudioAction(st, { op: 'import_capsule', capsule: exp.capsule, newId: 'oc_au_cafe' });
  assert.equal(imp.ok, true);
  assert.equal(imp.actorId, 'oc_au_cafe');
  assert.ok(imp.state.actors.oc_au_cafe);
  assert.equal(imp.state.actors.oc_au_cafe.memories.length, 1);
  assert.equal(imp.state.activeActorId, 'oc_au_cafe');
});
