import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  parseIntent,
  planIntentRun,
  applyIntentRun,
  undoIntentRun,
  resolveIntentRun,
  INTENT_ORCHESTRATOR_PROVIDER_ID,
} from '../src/core/intent_orchestrator.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { handleSubjects } from '../src/ui/routes/subject_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

const SUBJECTS = [
  { kind: 'actor', id: 'oc_wendy', name: '温迪' },
  { kind: 'actor', id: 'oc_jean', name: '琴' },
  { kind: 'actor', id: 'oc_wendy_alt', name: '温迪影' },
];

const UNIQUE_SUBJECTS = [
  { kind: 'actor', id: 'oc_wendy', name: '温迪' },
  { kind: 'actor', id: 'oc_jean', name: '琴' },
];

const TWO_IMAGES = [
  {
    assetId: 'img_wendy_1',
    url: '/assets/wendy_portrait.png',
    filename: '温迪_portrait_01.png',
    mime: 'image/png',
    meta: { imgMeta: { width: 512, height: 768, decodedBytes: 1572864 } },
  },
  {
    assetId: 'img_wendy_2',
    url: '/assets/wendy_backdrop.png',
    filename: '温迪_backdrop_02.png',
    mime: 'image/png',
    meta: { imgMeta: { width: 1024, height: 576, decodedBytes: 2359296 } },
  },
];

function createFakeCtx(initialState = createEmptyStudioState()) {
  const kv = new Map([
    ['unified_studio_state', structuredClone(initialState)],
    ['unified_studio_history', { steps: [] }],
  ]);
  const writes = [];
  let txCount = 0;
  return {
    kv,
    writes,
    getTxCount: () => txCount,
    getKv: (key) => (kv.has(key) ? structuredClone(kv.get(key)) : undefined),
    setKv: (key, val) => {
      writes.push(key);
      kv.set(key, structuredClone(val));
    },
    transaction: (fn) => {
      txCount += 1;
      return fn();
    },
    readBody: async (req) => req._body ?? {},
    sendJson: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
      return res;
    },
    getAssetSlots: () => ({}),
    portraitSlotFor: (id) => `portrait_${id}`,
  };
}

test('parseIntent: unique subject, ambiguous/missing subject, usage/slot closed sets, empty text', () => {
  const hit = parseIntent('把温迪黄昏的立绘组合成木偶', { subjects: UNIQUE_SUBJECTS });
  assert.equal(hit.ok, true);
  assert.equal(hit.needsClarify, false);
  assert.equal(hit.intent.subjectId, 'oc_wendy');
  assert.equal(hit.intent.usage, 'portrait');
  assert.equal(hit.intent.slot, 'dusk');
  assert.equal(hit.intent.action, 'compose');

  // Ambiguous: both oc_wendy ('温迪') and oc_wendy_alt ('温迪影') match
  const ambig = parseIntent('把温迪影黄昏的立绘打包', { subjects: SUBJECTS });
  assert.equal(ambig.ok, true);
  assert.equal(ambig.needsClarify, true);
  assert.equal(ambig.intent.subjectId, null);
  assert.equal(ambig.candidates.length, 2);

  // Missing subject: must not fabricate an ID
  const miss = parseIntent('帮我整理一张夜晚的未知图', { subjects: UNIQUE_SUBJECTS });
  assert.equal(miss.ok, true);
  assert.equal(miss.needsClarify, true);
  assert.equal(miss.intent.subjectId, null);
  assert.equal(miss.intent.usage, null);
  assert.equal(miss.intent.slot, 'night');

  // Empty / non-string text -> INVALID_TEXT
  const empty = parseIntent('   ', { subjects: UNIQUE_SUBJECTS });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'INVALID_TEXT');
  const nonStr = parseIntent(null, { subjects: UNIQUE_SUBJECTS });
  assert.equal(nonStr.ok, false);
  assert.equal(nonStr.code, 'INVALID_TEXT');
});

test('planIntentRun is read-only and refuses needsClarify', () => {
  const state = createEmptyStudioState();
  const before = structuredClone(state);

  const clarify = planIntentRun(state, {
    text: '把不存在的角色立绘组合成模式',
    subjects: UNIQUE_SUBJECTS,
    assets: TWO_IMAGES,
  });
  assert.equal(clarify.ok, false);
  assert.equal(clarify.code, 'NEEDS_CLARIFY');
  assert.equal(clarify.needsClarify, true);
  assert.equal(clarify.intent.subjectId, null);
  assert.equal(clarify.steps, null);
  assert.deepEqual(state, before);

  // Passing a clarify result to applyIntentRun must fail
  const blocked = applyIntentRun(state, clarify, { commandId: 'cmd_blocked_1' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'INVALID_PLAN');

  const okPlan = planIntentRun(state, {
    text: '把温迪黄昏的立绘组合成木偶',
    subjects: UNIQUE_SUBJECTS,
    assets: TWO_IMAGES,
  });
  assert.equal(okPlan.ok, true);
  assert.ok(okPlan.planId.startsWith('int_'));
  assert.equal(okPlan.needsClarify, false);
  assert.equal(okPlan.intent.subjectId, 'oc_wendy');
  assert.equal(okPlan.intent.slot, 'dusk');
  assert.deepEqual(state, before, 'planIntentRun must not mutate input state');
});

test('applyIntentRun writes all three domains with step receipts; undoIntentRun restores exact state', () => {
  const state = createEmptyStudioState();
  state.assetCoordinates = {
    img_existing: {
      schema: 'p1.asset_coordinate.v1',
      assetId: 'img_existing',
      url: '/assets/keep.png',
      filename: 'keep.png',
      subject: { kind: 'actor', id: 'oc_jean', name: '琴' },
      pendingClaim: null,
      layer: 'asset',
      usage: 'portrait',
      time: { slot: 'morning', from: null, to: null },
      confidence: 0.9,
      reasons: [],
      candidates: [],
      needsReview: false,
    },
  };
  const beforeCoords = structuredClone(state.assetCoordinates);
  const beforeModes = structuredClone(state.modes || {});
  const beforePuppets = structuredClone(state.puppets || {});

  const planned = planIntentRun(state, {
    text: '把温迪黄昏的立绘组合成木偶',
    subjects: UNIQUE_SUBJECTS,
    assets: TWO_IMAGES,
    puppetId: 'oc_wendy',
  });
  assert.equal(planned.ok, true);

  const applied = applyIntentRun(state, planned, { commandId: 'cmd_int_1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.receipt.providerId, INTENT_ORCHESTRATOR_PROVIDER_ID);
  assert.equal(applied.receipt.steps.length, 3);
  assert.equal(applied.receipt.steps[0].step, 'coordinates');
  assert.equal(applied.receipt.steps[1].step, 'modes');
  assert.equal(applied.receipt.steps[2].step, 'puppet');

  // All three domains updated
  assert.ok(applied.state.assetCoordinates.img_wendy_1);
  assert.ok(applied.state.assetCoordinates.img_wendy_2);
  assert.ok(applied.state.assetCoordinates.img_existing);
  const modeId = planned.preview.modeId;
  assert.ok(applied.state.modes[modeId]);
  assert.ok(applied.state.puppets.oc_wendy);

  // Replay is idempotent
  const replay = applyIntentRun(applied.state, planned, { commandId: 'cmd_int_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, applied.receipt);

  // Different plan with same commandId -> COMMAND_CONFLICT
  const otherPlan = planIntentRun(state, {
    text: '把琴夜晚的背景组合成模式',
    subjects: UNIQUE_SUBJECTS,
    assets: [
      {
        assetId: 'img_jean_1',
        url: '/assets/jean.png',
        filename: '琴_backdrop.png',
        mime: 'image/png',
      },
    ],
  });
  assert.equal(otherPlan.ok, true);
  const conflict = applyIntentRun(applied.state, otherPlan, { commandId: 'cmd_int_1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');

  // Inspect before undo
  const summary = resolveIntentRun(applied.state, { commandId: 'cmd_int_1' });
  assert.equal(summary.ok, true);
  assert.equal(summary.exists, true);
  assert.equal(summary.undoable, true);
  assert.equal(summary.steps.length, 3);

  // Undo restores exact pre-apply state (keys that didn't exist are deleted)
  const undone = undoIntentRun(applied.state, { commandId: 'cmd_int_1' });
  assert.equal(undone.ok, true);
  assert.deepEqual(undone.state.assetCoordinates, beforeCoords);
  assert.deepEqual(undone.state.modes, beforeModes);
  assert.deepEqual(undone.state.puppets, beforePuppets);
  assert.equal(undone.state.intentRuns.cmd_int_1, undefined);

  // Resolving or undoing again -> RUN_NOT_FOUND
  const afterUndo = resolveIntentRun(undone.state, { commandId: 'cmd_int_1' });
  assert.equal(afterUndo.ok, false);
  assert.equal(afterUndo.code, 'RUN_NOT_FOUND');
  const undoAgain = undoIntentRun(undone.state, { commandId: 'cmd_int_1' });
  assert.equal(undoAgain.ok, false);
  assert.equal(undoAgain.code, 'RUN_NOT_FOUND');
});

test('HTTP routes: plan zero writes, apply, GET, conflict, undo, zero new KV keys', async () => {
  const ctx = createFakeCtx();
  const keysBefore = [...ctx.kv.keys()].sort();
  const stateBefore = ctx.getKv('unified_studio_state');

  // Plan (read-only)
  const planRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/intent/plan',
    request: {
      url: '/api/subject/intent/plan',
      _body: {
        text: '把温迪黄昏的立绘组合成木偶',
        subjects: UNIQUE_SUBJECTS,
        assets: TWO_IMAGES,
        puppetId: 'oc_wendy',
      },
    },
    response: planRes,
    ctx,
  });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.payload.previewOnly, true);
  assert.equal(ctx.writes.length, 0);
  assert.deepEqual(ctx.getKv('unified_studio_state'), stateBefore);

  // Apply
  const applyRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/intent/apply',
    request: {
      url: '/api/subject/intent/apply',
      _body: {
        commandId: 'http_int_1',
        plan: planRes.payload.plan,
      },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.payload.replayed, false);
  assert.equal(applyRes.payload.studioRev, 1);

  // GET
  const getRes = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/intent',
    request: { url: '/api/subject/intent?commandId=http_int_1' },
    response: getRes,
    ctx,
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.payload.exists, true);
  assert.equal(getRes.payload.undoable, true);
  assert.equal(getRes.payload.steps.length, 3);

  // Conflict returns 409 and does not write
  const writesBeforeConflict = ctx.writes.length;
  const conflictRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/intent/apply',
    request: {
      url: '/api/subject/intent/apply',
      _body: {
        commandId: 'http_int_1',
        text: '把琴夜晚的背景组合成模式',
        subjects: UNIQUE_SUBJECTS,
        assets: [
          {
            assetId: 'img_jean_x',
            url: '/assets/jean_x.png',
            filename: '琴_backdrop.png',
            mime: 'image/png',
          },
        ],
      },
    },
    response: conflictRes,
    ctx,
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.payload.code, 'COMMAND_CONFLICT');
  assert.equal(ctx.writes.length, writesBeforeConflict);

  // Undo
  const undoRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/intent/undo',
    request: {
      url: '/api/subject/intent/undo',
      _body: { commandId: 'http_int_1' },
    },
    response: undoRes,
    ctx,
  });
  assert.equal(undoRes.status, 200);
  assert.equal(undoRes.payload.receipt.undone, true);

  const afterState = ctx.getKv('unified_studio_state');
  assert.deepEqual(afterState.assetCoordinates, stateBefore.assetCoordinates || {});
  assert.deepEqual(afterState.modes, stateBefore.modes || {});
  assert.deepEqual(afterState.puppets, stateBefore.puppets || {});
  assert.equal(afterState.intentRuns.http_int_1, undefined);

  // Undo missing -> 400 RUN_NOT_FOUND, zero writes
  const writesBeforeMiss = ctx.writes.length;
  const missUndoRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/intent/undo',
    request: {
      url: '/api/subject/intent/undo',
      _body: { commandId: 'http_int_1' },
    },
    response: missUndoRes,
    ctx,
  });
  assert.equal(missUndoRes.status, 400);
  assert.equal(missUndoRes.payload.code, 'RUN_NOT_FOUND');
  assert.equal(ctx.writes.length, writesBeforeMiss);

  // No new KV keys created
  const keysAfter = [...ctx.kv.keys()].sort();
  assert.deepEqual(keysAfter, keysBefore);
});

test('undo clears sub-receipts so re-applying the same commandId succeeds cleanly', () => {
  const state = createEmptyStudioState();
  const planned = planIntentRun(state, {
    text: '把温迪黄昏的立绘组合成木偶',
    subjects: UNIQUE_SUBJECTS,
    assets: TWO_IMAGES,
    puppetId: 'oc_wendy',
  });
  assert.equal(planned.ok, true);

  const cmdId = 'cmd_reuse_1';
  const first = applyIntentRun(state, planned, { commandId: cmdId });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const rec = first.state.intentRuns[cmdId];
  const coordKeys = Object.keys(rec.after.assetCoordinateReceipts || {});
  const modeKeys = Object.keys(rec.after.modeReceipts || {});
  const puppetKeys = Object.keys(rec.after.puppetReceipts || {});
  const pipeKeys = Object.keys(rec.after.pipelineReceipts || {});
  assert.ok(coordKeys.length > 0);
  assert.ok(modeKeys.length > 0);
  assert.ok(puppetKeys.length > 0);
  assert.ok(pipeKeys.length > 0);
  for (const k of coordKeys) assert.equal(rec.before.assetCoordinateReceipts[k], null);
  for (const k of modeKeys) assert.equal(rec.before.modeReceipts[k], null);
  for (const k of puppetKeys) assert.equal(rec.before.puppetReceipts[k], null);
  for (const k of pipeKeys) assert.equal(rec.before.pipelineReceipts[k], null);

  const undone = undoIntentRun(first.state, { commandId: cmdId });
  assert.equal(undone.ok, true);
  for (const k of coordKeys) assert.equal(Object.hasOwn(undone.state.assetCoordinateReceipts || {}, k), false);
  for (const k of modeKeys) assert.equal(Object.hasOwn(undone.state.modeReceipts || {}, k), false);
  for (const k of puppetKeys) assert.equal(Object.hasOwn(undone.state.puppetReceipts || {}, k), false);
  for (const k of pipeKeys) assert.equal(Object.hasOwn(undone.state.pipelineReceipts || {}, k), false);

  const second = applyIntentRun(undone.state, planned, { commandId: cmdId });
  assert.equal(second.ok, true);
  assert.equal(second.replayed, false);
  assert.deepEqual(second.state.assetCoordinates, first.state.assetCoordinates);
  assert.deepEqual(second.state.modes, first.state.modes);
  assert.deepEqual(second.state.puppets, first.state.puppets);
});

test('all changed files obey <= 140 cols per line', () => {
  for (const rel of [
    'src/core/intent_orchestrator.mjs',
    'src/ui/routes/subject_routes.mjs',
    'test/r9_intent_orchestrator.test.mjs',
  ]) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
