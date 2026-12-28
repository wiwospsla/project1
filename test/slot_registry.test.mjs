// Tests for slot_registry.mjs (plain-Chinese dictionary, unified slots, ref guard, safe remove)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listAllSlots,
  findSlotRefs,
  updateStockSlot,
  safeRemoveStockSlot,
  humanizeError,
  humanizeVmOp,
  VM_OP_CATALOG,
} from '../src/core/slot_registry.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';

test('SLOT-1 lists all atomic slots with plain-Chinese labels and covers required VM ops including audio', () => {
  const st = createEmptyStudioState();
  const slots = listAllSlots(st);
  assert.ok(slots.some((s) => s.kind === 'actor'));
  assert.ok(slots.some((s) => s.kind === 'scene'));
  assert.ok(slots.some((s) => s.kind === 'stock' && s.zhLabel === '当场张力' && s.layerZh === '几拍就散'));
  assert.ok(slots.some((s) => s.kind === 'switch' && s.zhLabel.includes('1号开关')));
  assert.ok(slots.some((s) => s.kind === 'rule' && s.zhLabel === '高张力防御介入'));
  const ops = VM_OP_CATALOG.map(x => x.op);
  assert.equal(new Set(ops).size, ops.length);
  for (const op of ['pulse_stock', 'register_custom_stock', 'set_switch', 'set_self_switch', 'add_belief',
    'add_trace', 'wake_memories', 'call_common', 'launch_gamelet', 'play_bgm']) assert.ok(ops.includes(op), op);
  assert.ok(humanizeVmOp({ op: 'wake_memories', text: '旧约' }).includes('勾起回忆'));
  assert.ok(humanizeError('EXIT_LOCKED').includes('锁住'));
});

test('SLOT-2 updates stock slot label/baseline/tau/decayMode and guards deletion with refs', () => {
  let st = createEmptyStudioState();
  const upd = updateStockSlot(st, {
    scope: 'actor',
    ownerId: 'oc_1',
    key: 'arousal',
    patch: { label: '紧张程度', value: 55, baseline: 35, tau: 5, decayMode: 'linear' },
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.stock.label, '紧张程度');
  assert.equal(upd.stock.value, 55);
  assert.equal(upd.stock.decayMode, 'linear');
  st = upd.state;

  // pg_high_tension references oc_1.arousal -> deleting without forceCascade must be blocked!
  const refs = findSlotRefs(st, 'stock:actor:oc_1:arousal');
  assert.ok(refs.some((r) => r.kind === 'rule' && r.label === '高张力防御介入'));

  const blocked = safeRemoveStockSlot(st, { scope: 'actor', ownerId: 'oc_1', key: 'arousal' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HAS_ACTIVE_REFS');
  assert.ok(blocked.refs.length >= 1);

  // Explicit cascade removes the slot and cleans rule reference cleanly
  const rm = safeRemoveStockSlot(st, { scope: 'actor', ownerId: 'oc_1', key: 'arousal', forceCascade: true });
  assert.equal(rm.ok, true);
  assert.equal(rm.state.actors.oc_1.dynamics.stocks['oc_1.arousal'], undefined);
  assert.equal(findSlotRefs(rm.state, 'stock:actor:oc_1:arousal').length, 0);
});

test('SLOT-3 finds switch references across rules and scene door locks', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_scene', id: 'sc_2', name: '钟楼' }).state;
  st = applyStudioAction(st, {
    op: 'upsert_scene_exit', fromSceneId: 'sc_1', toSceneId: 'sc_2', costTicks: 2, lockSwitch: 'A',
  }).state;
  const refs = findSlotRefs(st, 'self_switch:sc_1:A');
  assert.ok(refs.some((r) => r.kind === 'exit' && r.via === '门锁'));
});
