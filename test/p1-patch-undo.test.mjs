// R12 Phase 2 step 1 acceptance: Unified RFC 6902 patch undo/redo across three domains.
// Uses vendored fast-json-patch; verifies exact before/after deep equality, replay idempotency,
// and read-only plan preview. Line width <= 140 columns.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PATCH_UNDO_RECEIPT_SCHEMA,
  appendPatch,
  applyPatchUndo,
  beginPatchGroup,
  commitPatchGroup,
  planPatchUndo,
  produceInverse,
  recordIntentRunAsPatchGroup,
  redoPatchGroup,
  resolvePatchUndo,
  undoPatchGroup,
} from '../src/core/patch_undo.mjs';
import {
  applyIntentRun,
  planIntentRun,
} from '../src/core/intent_orchestrator.mjs';

function makeThreeDomainState() {
  return {
    studioRev: 3,
    actors: {
      oc_lin: { id: 'oc_lin', name: '琳' },
    },
    scenes: {
      scene_winery: { id: 'scene_winery', name: '晨曦酒庄' },
    },
    assetCoordinates: {
      'asset_1': { usage: 'portrait', time: { slot: 'morning', from: null, to: null }, layer: 'asset' },
    },
    modes: {
      'mode_day': { label: '白昼', active: true, layers: { asset: ['asset_1'] } },
    },
    puppets: {
      'pup_lin': { name: '琳·木偶', mood: 'calm', pose: 'stand' },
    },
  };
}

function stripUndo(state) {
  const copy = structuredClone(state);
  delete copy.patchUndo;
  return copy;
}

test('cross-domain batch undo restores exact before and redo restores exact after', () => {
  const before = makeThreeDomainState();
  const after = structuredClone(before);
  after.studioRev = 4;
  after.assetCoordinates.asset_1 = { usage: 'portrait', time: { slot: 'night', from: 18, to: 6 }, layer: 'asset' };
  after.assetCoordinates.asset_2 = { usage: 'bgm', time: { slot: 'night', from: null, to: null }, layer: 'timeline' };
  after.modes.mode_night = { label: '夜幕', active: true, layers: { asset: ['asset_2'] } };
  after.modes.mode_day.active = false;
  after.puppets.pup_lin.mood = 'melancholy';
  after.puppets.pup_shadow = { name: '影', mood: 'quiet', pose: 'sit' };

  const g0 = beginPatchGroup(before, {
    groupId: 'grp_three_domains',
    label: '批量切换夜幕场景',
    domains: ['assetCoordinates', 'modes', 'puppets'],
    at: '2026-12-31T00:00:00Z',
  });
  const g1 = appendPatch(g0, after);
  assert.ok(g1.patches.length > 0);
  const inv = produceInverse(g1);
  assert.ok(inv.length > 0);

  const committed = commitPatchGroup(after, g1);
  const snap = resolvePatchUndo(committed);
  assert.equal(snap.count, 1);
  assert.equal(snap.groups[0].groupId, 'grp_three_domains');
  assert.equal(snap.groups[0].status, 'applied');

  // Plan preview must not mutate committed state.
  const committedCopy = structuredClone(committed);
  const undoPlan = planPatchUndo(committed, { groupId: 'grp_three_domains', dir: 'undo', at: '2026-12-31T00:01:00Z' });
  assert.equal(undoPlan.ok, true);
  assert.equal(undoPlan.replayed, false);
  assert.deepEqual(committed, committedCopy);

  // Apply undo -> body deep-equals before verbatim.
  const undone = applyPatchUndo(committed, undoPlan);
  assert.equal(undone.ok, true);
  assert.equal(undone.replayed, false);
  assert.equal(undone.receipt.schema, PATCH_UNDO_RECEIPT_SCHEMA);
  assert.equal(undone.receipt.action, 'undo');
  assert.equal(undone.receipt.committed, true);
  assert.deepEqual(stripUndo(undone.state), before);

  // Replaying same groupId+undo must not settle twice.
  const undoReplay = undoPatchGroup(undone.state, 'grp_three_domains');
  assert.equal(undoReplay.ok, true);
  assert.equal(undoReplay.replayed, true);
  assert.deepEqual(stripUndo(undoReplay.state), before);

  // Redo -> body deep-equals after verbatim.
  const redone = redoPatchGroup(undone.state, 'grp_three_domains', { at: '2026-12-31T00:02:00Z' });
  assert.equal(redone.ok, true);
  assert.equal(redone.replayed, false);
  assert.equal(redone.receipt.action, 'redo');
  assert.deepEqual(stripUndo(redone.state), after);

  // Replaying same groupId+redo must not settle twice.
  const redoReplay = redoPatchGroup(redone.state, 'grp_three_domains');
  assert.equal(redoReplay.ok, true);
  assert.equal(redoReplay.replayed, true);
  assert.deepEqual(stripUndo(redoReplay.state), after);
});

test('recordIntentRunAsPatchGroup bridges existing intentRuns without changing intent_orchestrator', () => {
  const base = {
    studioRev: 0,
    actors: { oc_lin: { id: 'oc_lin', name: '琳' } },
    scenes: {},
    assetCoordinates: {},
    modes: {},
    puppets: {},
  };
  const plan = planIntentRun(base, {
    text: '为琳组合黄昏立绘模式',
    subjects: [{ kind: 'actor', id: 'oc_lin', name: '琳' }],
    assets: [{
      assetId: 'a_dusk_1',
      url: '/assets/dusk_portrait.png',
      filename: 'dusk_portrait.png',
      mime: 'image/png',
      meta: { imgMeta: { width: 512, height: 768, decodedBytes: 1572864 } },
    }],
    puppetId: 'pup_lin_dusk',
    modeId: 'mode_lin_dusk',
  });
  assert.equal(plan.ok, true);

  const applied = applyIntentRun(base, plan, { commandId: 'cmd_bridge_1', at: '2026-12-31T01:00:00Z' });
  assert.equal(applied.ok, true);

  const bridged = recordIntentRunAsPatchGroup(applied.state, 'cmd_bridge_1');
  assert.equal(bridged.ok, true);
  assert.equal(bridged.groupId, 'intent:cmd_bridge_1');

  const undone = undoPatchGroup(bridged.state, bridged.groupId);
  assert.equal(undone.ok, true);
  assert.deepEqual(undone.state.assetCoordinates, base.assetCoordinates);
  assert.deepEqual(undone.state.modes, base.modes);
  assert.deepEqual(undone.state.puppets, base.puppets);

  const redone = redoPatchGroup(undone.state, bridged.groupId);
  assert.equal(redone.ok, true);
  assert.deepEqual(redone.state.assetCoordinates, applied.state.assetCoordinates);
  assert.deepEqual(redone.state.modes, applied.state.modes);
  assert.deepEqual(redone.state.puppets, applied.state.puppets);
});
