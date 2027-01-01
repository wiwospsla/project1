import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  planPipelineRun,
  applyPipelineRun,
  resolvePipelineRun,
  AI_PIPELINE_PROVIDER_ID,
} from '../src/core/ai_pipeline.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { handleSubjects } from '../src/ui/routes/subject_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

const SUBJECTS = [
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

test('full pipeline: plan -> apply persists coordinates, mode layers, and two-layer puppet', () => {
  const state = createEmptyStudioState();
  const before = structuredClone(state);

  const planned = planPipelineRun(state, {
    subjectId: 'oc_wendy',
    subjects: SUBJECTS,
    assets: TWO_IMAGES,
    at: 20,
  });
  assert.equal(planned.ok, true);
  assert.ok(planned.planId.startsWith('pipe_'));
  assert.equal(planned.steps.coordinates.ok, true);
  assert.equal(planned.steps.modes.ok, true);
  assert.equal(planned.steps.puppet.ok, true);
  assert.equal(planned.steps.puppet.skipped, false);
  assert.equal(planned.preview.subjectId, 'oc_wendy');
  assert.equal(planned.preview.coordinateCount, 2);
  assert.equal(planned.preview.needsReviewCount, 0);
  assert.equal(planned.preview.layers, 2);
  assert.equal(planned.preview.puppetId, 'oc_wendy');
  assert.deepEqual(planned.blockers, []);
  assert.deepEqual(state, before, 'planPipelineRun must not mutate state');

  const applied = applyPipelineRun(state, planned, { commandId: 'cmd_pipe_1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(applied.receipt.providerId, AI_PIPELINE_PROVIDER_ID);
  assert.equal(applied.receipt.commandId, 'cmd_pipe_1');
  assert.equal(applied.receipt.planId, planned.planId);
  assert.equal(applied.receipt.steps.length, 3);
  assert.deepEqual(state, before, 'applyPipelineRun must not mutate input state');

  // Verify all three domains landed in unified_studio_state
  assert.equal(Object.keys(applied.state.assetCoordinates).length, 2);
  assert.ok(applied.state.assetCoordinates.img_wendy_1);
  assert.ok(applied.state.assetCoordinates.img_wendy_2);
  const modeId = planned.preview.modeId;
  assert.ok(applied.state.modes[modeId]);
  assert.equal(applied.state.modes[modeId].layers.length, 2);
  const puppet = applied.state.puppets.oc_wendy;
  assert.ok(puppet);
  // v2 schema: skeleton.slots has 2 (base, top); skeleton.bones has 3 (root + bone_base + bone_top)
  assert.equal(puppet.skeleton.slots.length, 2);
  assert.equal(puppet.skeleton.bones.length, 3);
  assert.equal(puppet.images.base.ref, '/assets/wendy_portrait.png');
  assert.equal(puppet.images.top.ref, '/assets/wendy_backdrop.png');
});

test('idempotency: replay returns replayed:true with same receipt; conflict returns COMMAND_CONFLICT', () => {
  const state = createEmptyStudioState();
  const plan1 = planPipelineRun(state, {
    subjectId: 'oc_wendy',
    subjects: SUBJECTS,
    assets: TWO_IMAGES,
  });
  const first = applyPipelineRun(state, plan1, { commandId: 'cmd_idem_1' });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const replay = applyPipelineRun(first.state, plan1, { commandId: 'cmd_idem_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);

  const plan2 = planPipelineRun(state, {
    subjectId: 'oc_jean',
    subjects: SUBJECTS,
    assets: [
      {
        assetId: 'img_jean_1',
        url: '/assets/jean_portrait.png',
        filename: '琴_portrait.png',
        mime: 'image/png',
      },
    ],
  });
  assert.equal(plan2.ok, true);
  const conflict = applyPipelineRun(first.state, plan2, { commandId: 'cmd_idem_1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('missing subject returns SUBJECT_NOT_FOUND and writes zero KV entries', async () => {
  const ctx = createFakeCtx();
  const planRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/plan',
    request: {
      url: '/api/subject/pipeline/plan',
      _body: {
        subjectId: 'oc_missing',
        subjects: SUBJECTS,
        assets: TWO_IMAGES,
      },
    },
    response: planRes,
    ctx,
  });
  assert.equal(planRes.status, 400);
  assert.equal(planRes.payload.ok, false);
  assert.equal(planRes.payload.code, 'SUBJECT_NOT_FOUND');
  assert.equal(ctx.writes.length, 0);

  const applyRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/apply',
    request: {
      url: '/api/subject/pipeline/apply',
      _body: {
        commandId: 'cmd_missing_subj',
        subjectId: 'oc_missing',
        subjects: SUBJECTS,
        assets: TWO_IMAGES,
      },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.status, 400);
  assert.equal(applyRes.payload.ok, false);
  assert.equal(applyRes.payload.code, 'SUBJECT_NOT_FOUND');
  assert.equal(ctx.writes.length, 0);
});

test('single image skips puppet step while persisting coordinates and mode', () => {
  const state = createEmptyStudioState();
  const planned = planPipelineRun(state, {
    subjectId: 'oc_wendy',
    subjects: SUBJECTS,
    assets: [TWO_IMAGES[0]],
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.steps.puppet.ok, true);
  assert.equal(planned.steps.puppet.skipped, true);
  assert.equal(planned.steps.puppet.reason, 'insufficient_images');
  assert.equal(planned.preview.puppetId, null);
  assert.equal(planned.preview.layers, 1);

  const applied = applyPipelineRun(state, planned, { commandId: 'cmd_single_1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.ok(applied.state.assetCoordinates.img_wendy_1);
  assert.equal(applied.state.modes[planned.preview.modeId].layers.length, 1);
  assert.equal(applied.state.puppets.oc_wendy, undefined);
  assert.equal(applied.receipt.steps[2].skipped, true);
});

test('needsReview coordinates are excluded from Mode layers and puppet selection', () => {
  const state = createEmptyStudioState();
  const planned = planPipelineRun(state, {
    subjectId: 'oc_wendy',
    subjects: SUBJECTS,
    assets: [
      TWO_IMAGES[0],
      {
        assetId: 'img_mystery',
        url: '/assets/mystery.png',
        filename: 'unknown_misc_09.png',
        mime: 'image/png',
      },
    ],
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.preview.coordinateCount, 1);
  assert.equal(planned.preview.needsReviewCount, 1);
  assert.equal(planned.preview.layers, 1);
  assert.equal(planned.steps.puppet.skipped, true);

  const applied = applyPipelineRun(state, planned, { commandId: 'cmd_review_1' });
  assert.equal(applied.ok, true);
  const layers = applied.state.modes[planned.preview.modeId].layers;
  assert.equal(layers.length, 1);
  assert.equal(layers[0].ref, '/assets/wendy_portrait.png');
  assert.equal(applied.state.assetCoordinates.img_mystery.needsReview, true);
});

test('HTTP routes: plan (no write), apply (idempotent), GET reads persisted doc, no new KV key', async () => {
  const ctx = createFakeCtx();
  const keysBefore = [...ctx.kv.keys()].sort();

  const planRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/plan',
    request: {
      url: '/api/subject/pipeline/plan',
      _body: {
        subjectId: 'oc_wendy',
        subjects: SUBJECTS,
        assets: TWO_IMAGES,
        puppetId: 'wendy_puppet',
      },
    },
    response: planRes,
    ctx,
  });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.payload.previewOnly, true);
  assert.equal(ctx.writes.length, 0);

  const applyRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/apply',
    request: {
      url: '/api/subject/pipeline/apply',
      _body: {
        commandId: 'http_pipe_1',
        plan: planRes.payload.plan,
      },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.payload.replayed, false);
  assert.equal(applyRes.payload.studioRev, 1);
  assert.equal(applyRes.payload.receipt.providerId, AI_PIPELINE_PROVIDER_ID);

  const getRes = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/pipeline',
    request: { url: '/api/subject/pipeline?subjectId=oc_wendy&puppetId=wendy_puppet' },
    response: getRes,
    ctx,
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.payload.ok, true);
  assert.equal(getRes.payload.coordinates.confirmedCount, 2);
  assert.equal(getRes.payload.mode.exists, true);
  assert.equal(getRes.payload.mode.layerCount, 2);
  assert.equal(getRes.payload.puppet.exists, true);
  assert.equal(getRes.payload.puppet.puppetId, 'wendy_puppet');
  assert.equal(getRes.payload.puppet.layerCount, 2);
  // v2 includes root bone alongside bone_base and bone_top
  assert.equal(getRes.payload.puppet.boneCount, 3);

  // Confirm resolvePipelineRun matches persisted document directly
  const fromDoc = resolvePipelineRun(ctx.getKv('unified_studio_state'), {
    subjectId: 'oc_wendy',
    puppetId: 'wendy_puppet',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(fromDoc)), fromDoc);
  assert.equal(fromDoc.puppet.exists, true);
  assert.equal(fromDoc.mode.exists, true);

  // Replay
  const replayRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/apply',
    request: {
      url: '/api/subject/pipeline/apply',
      _body: {
        commandId: 'http_pipe_1',
        plan: planRes.payload.plan,
      },
    },
    response: replayRes,
    ctx,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.payload.replayed, true);
  assert.deepEqual(replayRes.payload.receipt, applyRes.payload.receipt);

  // Conflict
  const conflictRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/pipeline/apply',
    request: {
      url: '/api/subject/pipeline/apply',
      _body: {
        commandId: 'http_pipe_1',
        subjectId: 'oc_jean',
        subjects: SUBJECTS,
        assets: [
          {
            assetId: 'img_jean_c',
            url: '/assets/jean.png',
            filename: '琴_portrait.png',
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

  // No new KV keys created
  const keysAfter = [...ctx.kv.keys()].sort();
  assert.deepEqual(keysAfter, keysBefore, 'must not create any new KV key');
});

test('all changed files obey <= 140 cols per line', () => {
  for (const rel of [
    'src/core/ai_pipeline.mjs',
    'src/ui/routes/subject_routes.mjs',
    'test/r9_ai_pipeline.test.mjs',
  ]) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
