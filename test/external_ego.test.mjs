import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction, buildStudioSnapshot } from '../src/core/unified_studio_store.mjs';
import {
  syncExternalEgoFromStudio,
  propagateEgoSignal,
  auditExternalEgo,
  upsertEgoNode,
  upsertEgoEdge,
  confirmEgoItem,
  confirmAllDraftEgo,
  removeEgoItem,
} from '../src/core/external_ego.mjs';
import { resolveStoryProcess } from '../src/core/narrative_gear.mjs';
import { syncRpTurnIntoStudio, compileStudioSteeringForRp } from '../src/core/studio_rp_bridge.mjs';

test('EGO-1 harvests unified point-line-plane graph and preserves user edits', () => {
  const st = createEmptyStudioState();
  const sp = resolveStoryProcess(st);
  const ego1 = syncExternalEgoFromStudio(st, { sp });
  assert.equal(ego1.schema, 'p1.external_ego.v1');
  assert.ok(ego1.lastAudit.planeCount >= 6);
  assert.ok(ego1.lastAudit.nodeCount >= 12);
  assert.ok(ego1.lastAudit.edgeCount >= 6);
  assert.ok(ego1.nodes.n_inst_inst_law_vs_custom, 'institution node harvested');
  assert.ok(ego1.nodes.n_gun_gun_poem, 'foreshadow node harvested');
  assert.ok(ego1.edges.e_core_alert_safety, 'cross-plane alert->safety edge wired');

  // Edit edge weight & confirm it, re-sync must preserve user customization
  const edited = upsertEgoEdge(ego1, {
    id: 'e_core_alert_safety',
    from: ego1.edges.e_core_alert_safety.from,
    to: ego1.edges.e_core_alert_safety.to,
    weight: -0.5,
    status: 'confirmed',
  });
  assert.equal(edited.ok, true);
  const ego2 = syncExternalEgoFromStudio({ ...st, ego: edited.ego }, { sp });
  assert.equal(ego2.edges.e_core_alert_safety.weight, -0.5);
  assert.equal(ego2.edges.e_core_alert_safety.status, 'confirmed');
});

test('EGO-2 propagates signals with delay queue, gateSwitch, cycle guard and stock syncBack', () => {
  const st = createEmptyStudioState();
  const sp = resolveStoryProcess(st);
  let ego = syncExternalEgoFromStudio(st, { sp });

  // Add a custom gated + delayed edge: scene alert -> actor arousal (delay=1, gate=alarm_on)
  const addEdge = upsertEgoEdge(ego, {
    id: 'e_test_delay_gate',
    from: 'n_stock_sc_1_alertLevel',
    to: 'n_stock_oc_1_arousal',
    weight: 0.5,
    delayTicks: 1,
    gateSwitch: 'alarm_on',
    status: 'confirmed',
  });
  assert.equal(addEdge.ok, true);
  ego = addEdge.ego;

  const beforeSafety = st.actors.oc_1.dynamics.stocks['oc_1.safety'].value;
  // Gate closed -> custom edge blocked, direct alert->safety still fires & syncs back
  const r1 = propagateEgoSignal({ ...st, ego }, {
    sourceNodeId: 'n_stock_sc_1_alertLevel',
    signal: 20,
    ticks: 0,
    syncBack: true,
    commit: true,
  });
  assert.equal(r1.ok, true);
  assert.ok(r1.blocked.some((b) => b.edgeId === 'e_test_delay_gate' && b.reason.startsWith('gate_closed:')));
  const afterSafety = r1.state.actors.oc_1.dynamics.stocks['oc_1.safety'].value;
  assert.ok(afterSafety < beforeSafety, `expected safety drop: ${beforeSafety} -> ${afterSafety}`);

  // Open gate, pulse again -> delayed edge queues for tick 1, then lands on tick 1
  const gatedState = { ...r1.state, switches: { ...r1.state.switches, alarm_on: true } };
  const r2 = propagateEgoSignal(gatedState, {
    sourceNodeId: 'n_stock_sc_1_alertLevel',
    signal: 20,
    ticks: 0,
    syncBack: true,
    commit: true,
  });
  assert.ok(r2.queuedCount >= 1);
  assert.ok(r2.fired.some((f) => f.edgeId === 'e_test_delay_gate' && f.queuedForTick === 1));

  const r3 = propagateEgoSignal(r2.state, { ticks: 1, syncBack: true, commit: true });
  assert.ok(r3.tick === 1);
  // Original delayed edge (sc_1.alertLevel -> oc_1.arousal) landed on tick 1;
  // cascaded delayed actor edge (oc_1.exposure -> oc_1.safety, delay=1) is now queued for tick 2.
  assert.ok(r3.fired.some((f) => f.from === 'n_stock_oc_1_arousal' && f.to === 'n_stock_oc_1_alertness'));
  assert.ok(r3.fired.some((f) => f.from === 'n_stock_oc_1_exposure' && f.to === 'n_stock_oc_1_safety' && f.queuedForTick === 2));

  const r4 = propagateEgoSignal(r3.state, { ticks: 1, syncBack: true, commit: true });
  assert.equal(r4.tick, 2);
  assert.equal(r4.queuedCount, 0);
});

test('EGO-3 audits broken lines, orphan points, drafts, dead planes and supports confirm/remove', () => {
  const st = createEmptyStudioState();
  let ego = syncExternalEgoFromStudio(st, { sp: resolveStoryProcess(st) });

  // Add an orphan node and a broken edge
  const nRes = upsertEgoNode(ego, { id: 'n_orphan_test', label: '孤立测试点', planeId: 'plane_governance' });
  ego = nRes.ego;
  const eRes = upsertEgoEdge(ego, { id: 'e_broken_test', from: 'n_orphan_test', to: 'n_missing_xyz' });
  ego = eRes.ego;

  const audit1 = auditExternalEgo(ego);
  assert.ok(audit1.brokenEdges.some((e) => e.id === 'e_broken_test'));
  assert.ok(audit1.orphanNodes.some((n) => n.id === 'n_orphan_test'));
  assert.ok(audit1.draftEdges.length > 0);
  assert.ok(audit1.healthScore < 95);

  const confirmed = confirmAllDraftEgo(ego);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.ego.lastAudit.draftEdges.length, 0);

  const removed = removeEgoItem(confirmed.ego, 'edge', 'e_broken_test');
  assert.equal(removed.ok, true);
  assert.equal(removed.ego.lastAudit.brokenEdges.length, 0);

  const singleConfirm = confirmEgoItem(removed.ego, 'node', 'n_orphan_test', 'disabled');
  assert.equal(singleConfirm.ok, true);
  assert.equal(singleConfirm.ego.nodes.n_orphan_test.status, 'disabled');
});

test('EGO-4 integrates into store actions, RP turn sync, steering block and snapshot', () => {
  const st = createEmptyStudioState();
  const synced = applyStudioAction(st, { op: 'ego_sync' });
  assert.equal(synced.ok, true);
  assert.ok(synced.egoAudit.nodeCount >= 12);

  const pulsed = applyStudioAction(synced.state, {
    op: 'ego_pulse',
    sourceNodeId: 'n_inst_inst_law_vs_custom',
    signal: 10,
  });
  assert.equal(pulsed.ok, true);
  assert.ok(pulsed.egoPulse.fired.length >= 1);

  const ticked = applyStudioAction(pulsed.state, { op: 'tick_world', ticks: 1 });
  assert.equal(ticked.ok, true);
  assert.ok(ticked.state.ego.tick >= 1);

  const rpTurn = syncRpTurnIntoStudio(ticked.state, {
    playerAction: '追问无名诗签与戒严令背后的旧约',
    delta: { tension: 4 },
  });
  assert.equal(rpTurn.ok, true);
  assert.ok(rpTurn.state.ego.signalLog.length >= 1);

  const steer = compileStudioSteeringForRp(rpTurn.state);
  assert.ok(steer.includes('外置 Ego 点线面框架'));

  const snap = buildStudioSnapshot(rpTurn.state);
  assert.equal(snap.ego.schema, 'p1.external_ego.v1');
  assert.ok(snap.ego.lastAudit.nodeCount >= 12);
});
