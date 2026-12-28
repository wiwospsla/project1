import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStudioAction as act, createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { recordHistoryStep, stepUndo, stepRedo } from '../src/core/sharded_history.mjs';

const prediction = { id: 'forecast', kind: 'world_model', baseTick: 2 };
test('studio branches cannot evict, overwrite, load or delete forecasts', () => {
  let s = { ...createEmptyStudioState(), auBranches: [prediction] };
  for (const op of ['save_au_branch', 'load_au_branch', 'delete_au_branch']) {
    assert.equal(act(s, { op, id: prediction.id }).code, 'WRONG_BRANCH_KIND');
  }
  const ids = new Set();
  for (let i = 0; i < 12; i++) {
    const result = act(s, { op: 'save_au_branch', label: `第${i}次` });
    ids.add(result.branchId);
    s = result.state;
  }
  assert.equal(ids.size, 12);
  assert.equal(s.auBranches.length, 9);
  assert.ok(s.auBranches.includes(prediction));
});

test('undo and redo of a studio save preserve later changes to forecast branches', () => {
  const a = createEmptyStudioState();
  const b = act(a, { op: 'save_au_branch' }).state;
  const { history } = recordHistoryStep(null, a, b);
  const undo = stepUndo(history, { ...b, auBranches: [...b.auBranches, prediction] });
  assert.deepEqual(undo.state.auBranches, [prediction]);
  assert.deepEqual(stepRedo(undo.history, undo.state).state.auBranches, [...b.auBranches, prediction]);
});

test('restore the waiting iceberg and its queue at the same fork, then replay once', () => {
  let s = createEmptyStudioState();
  const go = body => { const r = act(s, body); assert.ok(r.ok, r.code); s = r.state; };
  go({ op: 'cube_upsert_iceberg', id: 'i', emergence: 74, ratePerTick: 2 });
  go({ op: 'cube_upsert_bundle', id: 'b', icebergRef: 'i', triggerFacet: { condition: { switchTrue: 'ready' } },
    effectFacet: { commands: [{ op: 'launch_gamelet', gameletType: 'wits_duel', title: '对质' }] } });
  go({ op: 'launch_gamelet', type: 'progress_clocks' });
  go({ op: 'cube_step_iceberg' });
  go({ op: 'save_au_branch', id: 'waiting' });
  const fire = () => {
    go({ op: 'run_vm', commands: [{ op: 'set_switch', key: 'ready', value: true }] });
    go({ op: 'cube_step_iceberg' });
    assert.deepEqual(s.pendingGamelets.map(g => g.title), ['对质']);
  };
  fire();
  go({ op: 'load_au_branch', id: 'waiting' });
  assert.deepEqual(s.pendingGamelets, []);
  assert.deepEqual(s.cube.emergenceProgress.i.pending, ['b']);
  fire();
});
