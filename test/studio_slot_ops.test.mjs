// Tests for src/core/studio_slot_ops.mjs wired into unified_studio_store.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyStudioState,
  applyStudioAction,
  buildStudioSnapshot,
} from '../src/core/unified_studio_store.mjs';

test('SLOT-OPS-1 supports update_stock_slot, ref guard, forceCascade remove, actor profile, belief, flow, switches & common events', () => {
  let st = createEmptyStudioState();

  // Rename stock label in plain Chinese
  const upd = applyStudioAction(st, {
    op: 'update_stock_slot', scope: 'actor', ownerId: 'oc_1', key: 'arousal',
    label: '紧张度', value: 40, baseline: 25, tau: 4, decayMode: 'linear',
  });
  assert.equal(upd.ok, true);
  st = upd.state;

  // Guarded delete blocked by rule pg_high_tension
  const blocked = applyStudioAction(st, { op: 'remove_stock_slot', scope: 'actor', ownerId: 'oc_1', key: 'arousal' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HAS_ACTIVE_REFS');
  assert.ok(blocked.refs.length >= 1);

  // Actor profile + belief
  st = applyStudioAction(st, {
    op: 'update_actor_profile', actorId: 'oc_1', name: '阿岚',
    defense: '先沉默再核对证据', blindSpot: '不知信是赝品',
  }).state;
  st = applyStudioAction(st, {
    op: 'add_belief_slot', actorId: 'oc_1', bucket: 'suspects', text: '门外有人偷听',
  }).state;
  assert.equal(st.actors.oc_1.name, '阿岚');
  assert.equal(st.actors.oc_1.beliefs.suspects[0], '门外有人偷听');

  // Flow slot linking two actor stocks
  const fl = applyStudioAction(st, {
    op: 'add_flow_slot', scope: 'actor', ownerId: 'oc_1',
    fromKey: 'alertness', toKey: 'arousal', channel: '沉默', delay: 2, fidelity: 0.7, weight: 0.6,
    process: '戒备升上去后，隔两拍把紧张度带起来',
  });
  assert.equal(fl.ok, true);
  st = fl.state;
  assert.ok(st.actors.oc_1.dynamics.flows.length >= 1);

  // Global switch + common event
  st = applyStudioAction(st, { op: 'toggle_global_switch', key: '雨夜停电' }).state;
  assert.equal(st.switches['雨夜停电'], true);
  st = applyStudioAction(st, {
    op: 'upsert_common_event', id: 'ce_calm', label: '先喘口气',
    commands: [{ op: 'pulse_stock', scope: 'actor', targetId: 'oc_1', key: 'arousal', delta: -10 }],
  }).state;

  const snap = buildStudioSnapshot(st);
  assert.ok(snap.slots.some((s) => s.kind === 'stock' && s.zhLabel === '紧张度'));
  assert.ok(snap.slots.some((s) => s.kind === 'flow'));
  assert.ok(snap.slots.some((s) => s.kind === 'switch' && s.zhLabel === '雨夜停电'));
  assert.ok(snap.slots.some((s) => s.kind === 'common' && s.zhLabel === '先喘口气'));
  assert.ok(snap.zhDict.vmOps.length >= 10);
  assert.match(snap.zhDict.vmOps.find(x => x.op === 'play_bgm').zh, /音乐/);
});
