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

test('STUDIO-AUTH-4 saves, switches, and deletes AU branches without cross-branch leak', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_actor', name: '原著线角色' }).state;
  const saved = applyStudioAction(st, { op: 'save_au_branch', id: 'au_canon', label: '原著线' });
  assert.equal(saved.ok, true);
  st = saved.state;

  // Diverge live state by creating an extra scene and advancing time
  st = applyStudioAction(st, { op: 'create_scene', name: '改命咖啡馆' }).state;
  st = applyStudioAction(st, { op: 'tick_world', ticks: 3 }).state;
  assert.equal(Object.keys(st.scenes).length, 2);

  // Switch back to saved AU branch -> extra scene disappears cleanly
  const loaded = applyStudioAction(st, { op: 'load_au_branch', id: 'au_canon' });
  assert.equal(loaded.ok, true);
  assert.equal(Object.keys(loaded.state.scenes).length, 1);
  assert.equal(loaded.state.tick, 0);

  const del = applyStudioAction(loaded.state, { op: 'delete_au_branch', id: 'au_canon' });
  assert.equal(del.ok, true);
  assert.equal(del.state.auBranches.length, 0);
});

test('STUDIO-AUTH-5 supports multi-command pages and all/any/not condition trees', () => {
  let st = createEmptyStudioState();
  const up = applyStudioAction(st, {
    op: 'upsert_page',
    id: 'pg_combo',
    label: '复合条件页',
    priority: 80,
    trigger: 'autorun',
    condMode: 'all',
    condItems: [
      { scope: 'actor', key: 'arousal', op: '>=', value: 15 },
      { scope: 'scene', key: 'rumor', op: '>=', value: 10 },
    ],
    cmdOp: 'set_switch',
    cmdKey: 'combo_step1',
    cmdValue: true,
  });
  assert.equal(up.ok, true);
  st = up.state;

  const app = applyStudioAction(st, {
    op: 'append_page_cmd', id: 'pg_combo', cmdOp: 'add_trace', cmdText: '事件页留下的新痕',
  });
  assert.equal(app.ok, true);
  st = app.state;
  const pg = st.pages.find((p) => p.id === 'pg_combo');
  assert.equal(pg.condition.all.length, 2);
  assert.equal(pg.commands.length, 2);

  const run = applyStudioAction(st, { op: 'run_vm' });
  assert.equal(run.ok, true);
  assert.equal(run.state.switches.combo_step1, true);
  assert.ok(run.state.scenes.sc_1.traces.some((t) => t.text === '事件页留下的新痕'));

  const rm = applyStudioAction(run.state, { op: 'remove_page_cmd', id: 'pg_combo', index: 0 });
  assert.equal(rm.ok, true);
  assert.equal(rm.state.pages.find((p) => p.id === 'pg_combo').commands.length, 1);

  // Verify `not` condition wrapper works cleanly
  const neg = applyStudioAction(rm.state, {
    op: 'upsert_page', id: 'pg_not', label: '非高张力页', priority: 90,
    condMode: 'not', condScope: 'actor', condKey: 'arousal', condVal: 90,
  });
  assert.equal(neg.ok, true);
  assert.ok(neg.state.pages.find((p) => p.id === 'pg_not').condition.not);
  assert.equal(buildStudioSnapshot(neg.state).vmMatch.winner.id, 'pg_not');
});

test('STUDIO-AUTH-6 connects/disconnects bidirectional scene exits and toggles selfSwitches A-D', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_scene', id: 'sc_2', name: '钟楼' }).state;

  const link = applyStudioAction(st, {
    op: 'upsert_scene_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2',
    costTicks: 3, lockSwitch: 'door_locked', bidirectional: true,
  });
  assert.equal(link.ok, true);
  st = link.state;
  assert.equal(st.scenes.sc_1.exits.length, 1);
  assert.equal(st.scenes.sc_2.exits.length, 1);
  assert.equal(st.scenes.sc_1.exits[0].costTicks, 3);
  assert.equal(st.scenes.sc_1.exits[0].lockSwitch, 'door_locked');

  const sw = applyStudioAction(st, { op: 'toggle_self_switch', sceneId: 'sc_2', letter: 'C' });
  assert.equal(sw.ok, true);
  assert.equal(sw.state.scenes.sc_2.selfSwitches.C, true);

  const swOff = applyStudioAction(sw.state, { op: 'toggle_self_switch', sceneId: 'sc_2', letter: 'C' });
  assert.equal(swOff.state.scenes.sc_2.selfSwitches.C, false);

  const un = applyStudioAction(swOff.state, {
    op: 'remove_scene_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2', bidirectional: true,
  });
  assert.equal(un.ok, true);
  assert.equal(un.state.scenes.sc_1.exits.length, 0);
  assert.equal(un.state.scenes.sc_2.exits.length, 0);
});

test('STUDIO-AUTH-7 travels along exit respecting lockSwitch, ticking world, moving actor & waking traces', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_scene', id: 'sc_2', name: '钟楼' }).state;
  st = applyStudioAction(st, {
    op: 'add_trace', sceneId: 'sc_2', text: '钟楼旧痕', kind: 'clue', decayPerTick: 10,
  }).state;
  st = applyStudioAction(st, {
    op: 'upsert_scene_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2',
    costTicks: 2, lockSwitch: 'gate_locked', bidirectional: true,
  }).state;

  // Locked switch blocks travel
  const locked = { ...st, switches: { ...st.switches, gate_locked: true } };
  const blocked = applyStudioAction(locked, { op: 'travel_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'EXIT_LOCKED');

  // Unlocked travel moves actor, advances world clock by costTicks=2, and decays traces
  const moved = applyStudioAction(st, { op: 'travel_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2' });
  assert.equal(moved.ok, true);
  assert.equal(moved.state.activeSceneId, 'sc_2');
  assert.equal(moved.state.tick, 2);
  assert.equal(moved.state.scenes.sc_2.traces[0].freshness, 80);
  assert.ok(moved.state.scenes.sc_2.occupants.includes('oc_1'));
});
