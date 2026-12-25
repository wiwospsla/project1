// Tests for sharded incremental Undo/Redo stack (src/core/sharded_history.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHistory,
  diffStateSlices,
  recordHistoryStep,
  stepUndo,
  stepRedo,
  normalizeHistory,
} from '../src/core/sharded_history.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';

test('SHARD-1 diffStateSlices stores ONLY dirty top-level slices, not full state clones', () => {
  const s0 = createEmptyStudioState();
  const s1 = applyStudioAction(s0, { op: 'toggle_global_switch', key: 'door_locked', value: true }).state;
  const diff = diffStateSlices(s0, s1);
  assert.ok(diff);
  assert.ok(diff.slices.includes('switches'));
  assert.equal(diff.slices.includes('actors'), false, 'unchanged actors slice must NOT be duplicated');
  assert.equal(diff.slices.includes('scenes'), false, 'unchanged scenes slice must NOT be duplicated');
  assert.equal(diff.slices.includes('cube'), false, 'unchanged cube slice must NOT be duplicated');
  assert.equal(diffStateSlices(s0, s0), null, 'identical state produces no-op null diff');
});

test('SHARD-2 recordHistoryStep / stepUndo / stepRedo round-trip cleanly without cross-slice loss', () => {
  let h = createHistory();
  const s0 = createEmptyStudioState();
  const s1 = applyStudioAction(s0, { op: 'create_actor', name: '阿岚' }).state;
  const r1 = recordHistoryStep(h, s0, s1, { label: 'create_actor' });
  assert.equal(r1.recorded, true);
  h = r1.history;

  const s2 = applyStudioAction(s1, { op: 'toggle_global_switch', key: 'rain', value: true }).state;
  const r2 = recordHistoryStep(h, s1, s2, { label: 'toggle_switch' });
  assert.equal(r2.recorded, true);
  h = r2.history;
  assert.equal(h.undo.length, 2);

  // Undo switch toggle -> actor 阿岚 must STILL exist
  const u1 = stepUndo(h, s2);
  assert.equal(u1.ok, true);
  assert.equal(Boolean(u1.state.switches.rain), false);
  assert.ok(Object.values(u1.state.actors).some((a) => a.name === '阿岚'));

  // Undo actor creation -> back to single unnamed actor
  const u2 = stepUndo(u1.history, u1.state);
  assert.equal(u2.ok, true);
  assert.equal(Object.keys(u2.state.actors).length, 1);

  // Redo actor creation -> 阿岚 restored
  const rd1 = stepRedo(u2.history, u2.state);
  assert.equal(rd1.ok, true);
  assert.ok(Object.values(rd1.state.actors).some((a) => a.name === '阿岚'));

  // Legacy history format migrates cleanly without crashing
  const mig = normalizeHistory({ undo: [{ fake: true }], redo: [] });
  assert.equal(mig.schema, 'p1.sharded_history.v1');
  assert.equal(mig.undo.length, 0);
});
