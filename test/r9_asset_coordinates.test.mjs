import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readAssetFacts,
  tokenizeFilename,
  setAssetFactProviders,
  classifyAssetCoordinate,
  coordinateToModeLayer,
  coordinatesToModeOps,
  planAssetClassification,
  applyAssetClassification,
  resolveAssetCoordinates,
  ASSET_CLASSIFIER_PROVIDER_ID,
} from '../src/core/asset_classifier.mjs';
import {
  MODE_LAYERS,
  planModeComposition,
  applyModeComposition,
  resolveModeContext,
} from '../src/core/mode_composition.mjs';
import {
  createEmptyStudioState,
  normalizeStudioState,
  buildStudioSnapshot,
} from '../src/core/unified_studio_store.mjs';
import { handleAssetRoute } from '../src/ui/routes/asset_routes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLASSIFIER_PATH = resolve(ROOT, 'src/core/asset_classifier.mjs');
const LINE_SPLIT = new RegExp('\\r?\\n');

function makeMockCtx(initialStudio, initialMeta = {}) {
  const store = new Map();
  if (initialStudio !== undefined) store.set('unified_studio_state', initialStudio);
  store.set('asset_meta_map', initialMeta);
  store.set('asset_slots', {});
  return {
    store,
    getKv: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
    setKv: (key, val) => store.set(key, val),
    transaction: (fn) => fn(),
    readBody: async (req) => req._body,
    getAssetSlots: () => store.get('asset_slots') || {},
    setAssetSlots: (val) => store.set('asset_slots', val),
    listAssets: () => [],
    assetRoot: '',
    allowedSlots: new Set(),
    sendJson: (res, status, payload) => {
      res.statusCode = status;
      res.payload = payload;
      return payload;
    },
  };
}

const SAMPLE_SUBJECTS = [
  { kind: 'actor', id: 'oc_wendy', name: '温迪' },
  { kind: 'actor', id: 'oc_jean', name: '琴' },
  { kind: 'scene', id: 'sc_tavern', name: '天使的馈赠' },
];

test('asset_classifier obeys <= 140 cols per line', () => {
  const lines = readFileSync(CLASSIFIER_PATH, 'utf8').split(LINE_SPLIT);
  lines.forEach((line, idx) => {
    assert.ok(line.length <= 140, `asset_classifier.mjs:${idx + 1} exceeds 140 cols (${line.length})`);
  });
});

test('step 1 readAssetFacts extracts image/audio/text facts and reports degraded reasons', () => {
  const tokens = tokenizeFilename('温迪_portrait_v2-smile01.png');
  assert.deepEqual(tokens, ['温迪', 'portrait', 'v', '2', 'smile', '01', 'png']);

  const imgOk = readAssetFacts(
    { assetId: 'a_img_1', mime: 'image/png', filename: '温迪_portrait_01.png', sizeBytes: 1024 },
    { imgMeta: { width: 512, height: 768, decodedBytes: 1572864 }, tags: ['standing'] },
  );
  assert.equal(imgOk.ok, true);
  assert.equal(imgOk.kind, 'image');
  assert.equal(imgOk.degraded, false);
  assert.deepEqual(imgOk.reasons, []);
  assert.equal(imgOk.facts.width, 512);
  assert.equal(imgOk.facts.height, 768);
  assert.equal(imgOk.facts.decodedBytes, 1572864);
  assert.ok(imgOk.facts.tokens.includes('温迪'));
  assert.ok(imgOk.facts.tags.includes('standing'));
  assert.deepEqual(JSON.parse(JSON.stringify(imgOk)), imgOk);

  const imgLegacy = readAssetFacts(
    { assetId: 'a_img_old', mime: 'image/png', filename: 'old_portrait.png', sizeBytes: 512 },
    {},
  );
  assert.equal(imgLegacy.ok, true);
  assert.equal(imgLegacy.kind, 'image');
  assert.equal(imgLegacy.degraded, true);
  assert.ok(imgLegacy.reasons.includes('missing_img_meta'));

  const audio = readAssetFacts(
    { assetId: 'a_bgm_1', mime: 'audio/mpeg', filename: '天使的馈赠_bgm_night.mp3', sizeBytes: 204800 },
    {},
  );
  assert.equal(audio.ok, true);
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.degraded, false);
  assert.ok(audio.facts.tokens.includes('bgm'));

  const longText = '风花节旧约'.repeat(60);
  const textFact = readAssetFacts(
    { assetId: 'a_txt_1', mime: 'text/plain', filename: '温迪_diary_01.txt', sizeBytes: 900, content: longText },
    {},
  );
  assert.equal(textFact.ok, true);
  assert.equal(textFact.kind, 'text');
  assert.equal(textFact.degraded, false);
  assert.equal(textFact.facts.excerpt.length, 200);

  // Injectable provider hook (future WD14 / CLIP).
  try {
    setAssetFactProviders([
      {
        id: 'mock_wd14',
        extract: () => ({ tags: ['bard', 'green_cape'], produced: ['tags'] }),
      },
    ]);
    const withHook = readAssetFacts(
      { assetId: 'a_hook', mime: 'image/png', filename: '温迪.png', sizeBytes: 100 },
      { imgMeta: { width: 64, height: 64, decodedBytes: 16384 } },
    );
    assert.ok(withHook.facts.tags.includes('bard'));
    assert.ok(withHook.providers.some((p) => p.id === 'mock_wd14'));
  } finally {
    setAssetFactProviders([]);
  }
});

test('step 3 classifyAssetCoordinate matches subject, guards unknowns, and keeps layer in MODE_LAYERS', () => {
  const matched = classifyAssetCoordinate(
    { assetId: 'a_1', mime: 'image/png', filename: '温迪_portrait_01.png', sizeBytes: 1234 },
    { imgMeta: { width: 512, height: 512, decodedBytes: 1048576 } },
    { subjects: SAMPLE_SUBJECTS, at: 12 },
  );
  assert.deepEqual(matched.subject, { kind: 'actor', id: 'oc_wendy', name: '温迪' });
  assert.equal(matched.layer, 'asset');
  assert.equal(matched.usage, 'portrait');
  assert.deepEqual(matched.time, { slot: 'default', from: 12, to: null });
  assert.ok(matched.confidence > 0);
  assert.equal(matched.needsReview, false);
  assert.ok(MODE_LAYERS.includes(matched.layer));

  const unknown = classifyAssetCoordinate(
    { assetId: 'a_2', mime: 'image/png', filename: 'mystery_object_09.png', sizeBytes: 100 },
    {},
    { subjects: SAMPLE_SUBJECTS },
  );
  assert.equal(unknown.subject, null);
  assert.equal(unknown.needsReview, true);
  assert.deepEqual(unknown.time, { slot: 'default', from: null, to: null });
  assert.ok(Array.isArray(unknown.candidates));
  assert.ok(unknown.reasons.includes('no_subject_match'));
  assert.ok(MODE_LAYERS.includes(unknown.layer));

  const audioCoord = classifyAssetCoordinate(
    { assetId: 'a_3', mime: 'audio/mpeg', filename: '天使的馈赠_bgm.mp3', sizeBytes: 5000 },
    {},
    { subjects: SAMPLE_SUBJECTS },
  );
  assert.equal(audioCoord.layer, 'timeline');
  assert.ok(MODE_LAYERS.includes(audioCoord.layer));

  const textCoord = classifyAssetCoordinate(
    { assetId: 'a_4', mime: 'text/plain', filename: '温迪_memory_note.txt', sizeBytes: 300, content: '旧信' },
    {},
    { subjects: SAMPLE_SUBJECTS },
  );
  assert.equal(textCoord.layer, 'memory');
  assert.ok(MODE_LAYERS.includes(textCoord.layer));
});

test('coordinate bridges directly into mode_composition plan and resolve', () => {
  const coord = classifyAssetCoordinate(
    { assetId: 'a_bridge', mime: 'image/png', filename: '温迪_portrait.png', sizeBytes: 100 },
    { imgMeta: { width: 128, height: 128, decodedBytes: 65536 } },
    { subjects: SAMPLE_SUBJECTS, at: { from: 10, to: 50 } },
  );
  const layerEntry = coordinateToModeLayer(coord, { ref: '/assets/a_bridge.png' });
  assert.deepEqual(layerEntry, {
    layer: 'asset',
    subjectId: 'oc_wendy',
    ref: '/assets/a_bridge.png',
    usage: 'portrait',
    time: { slot: 'default', from: 10, to: 50 },
  });

  const base = createEmptyStudioState();
  const cPlan = planAssetClassification(base, {
    subjects: SAMPLE_SUBJECTS,
    at: { from: 10, to: 50 },
    items: [
      {
        asset: {
          assetId: 'a_bridge',
          mime: 'image/png',
          filename: '温迪_portrait.png',
          url: '/assets/a_bridge.png',
          sizeBytes: 100,
        },
        meta: { imgMeta: { width: 128, height: 128, decodedBytes: 65536 } },
      },
    ],
  });
  assert.equal(cPlan.ok, true);
  const cApplied = applyAssetClassification(base, cPlan, { commandId: 'cmd_bridge_1' });
  assert.equal(cApplied.ok, true);

  const ops = coordinatesToModeOps(cApplied.state, { modeId: 'm_assets', label: '素材层' });
  const mPlan = planModeComposition(cApplied.state, { ops, rootId: 'm_assets' });
  assert.equal(mPlan.ok, true);
  const mApplied = applyModeComposition(cApplied.state, mPlan, { commandId: 'cmd_mode_bridge_1' });
  assert.equal(mApplied.ok, true);

  const resolved = resolveModeContext(mApplied.state, { rootId: 'm_assets', subjectId: 'oc_wendy', at: 20, usage: 'portrait' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.activeLayers.length, 1);
  assert.equal(resolved.activeLayers[0].layer, 'asset');
  assert.equal(resolved.activeLayers[0].ref, '/assets/a_bridge.png');
});

test('planAssetClassification is pure and applyAssetClassification is idempotent', () => {
  const state = createEmptyStudioState();
  const before = structuredClone(state);
  const plan = planAssetClassification(state, {
    subjects: SAMPLE_SUBJECTS,
    items: [
      {
        asset: { assetId: 'a_idem_1', mime: 'image/png', filename: '温迪_portrait.png', sizeBytes: 42 },
        meta: { imgMeta: { width: 64, height: 64, decodedBytes: 16384 } },
      },
    ],
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(state, before, 'plan must not mutate input state');

  const first = applyAssetClassification(state, plan, { commandId: 'cmd_ac_1' });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.receipt.providerId, ASSET_CLASSIFIER_PROVIDER_ID);
  assert.equal(first.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(first.receipt.committed, true);
  assert.deepEqual(state, before, 'apply must not mutate input state');

  const replay = applyAssetClassification(first.state, plan, { commandId: 'cmd_ac_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, first.receipt);

  const otherPlan = planAssetClassification(state, {
    subjects: SAMPLE_SUBJECTS,
    items: [
      {
        asset: { assetId: 'a_idem_2', mime: 'audio/mpeg', filename: '天使的馈赠_bgm.mp3', sizeBytes: 88 },
      },
    ],
  });
  const conflict = applyAssetClassification(first.state, otherPlan, { commandId: 'cmd_ac_1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('legacy studio state without assetCoordinates normalizes safely', () => {
  const legacy = createEmptyStudioState();
  delete legacy.assetCoordinates;
  const beforeActors = structuredClone(legacy.actors);
  const beforeScenes = structuredClone(legacy.scenes);
  const beforeModes = structuredClone(legacy.modes);

  const norm = normalizeStudioState(legacy);
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.state.assetCoordinates, {});
  assert.deepEqual(norm.state.actors, beforeActors);
  assert.deepEqual(norm.state.scenes, beforeScenes);
  assert.deepEqual(norm.state.modes, beforeModes);

  const snap = buildStudioSnapshot(norm.state);
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.assetCoordinates, { count: 0, needsReviewCount: 0, assignedCount: 0 });
});

test('HTTP asset coordinate routes resolve persisted doc, keep idempotency, and add no KV key', async () => {
  const initial = createEmptyStudioState();
  const ctx = makeMockCtx(initial, {
    a_http_1: { sizeBytes: 1200, imgMeta: { width: 512, height: 512, decodedBytes: 1048576 }, url: '/assets/a_http_1.png' },
  });
  const keysBefore = [...ctx.store.keys()].sort();

  const planRes = {};
  const planHandled = await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/plan',
    request: {
      url: '/api/assets/coordinates/plan',
      _body: {
        subjects: SAMPLE_SUBJECTS,
        at: 30,
        items: [
          { asset: { assetId: 'a_http_1', mime: 'image/png', filename: '温迪_portrait.png', url: '/assets/a_http_1.png' } },
          { asset: { assetId: 'a_http_2', mime: 'image/png', filename: 'unknown_misc.png', url: '/assets/a_http_2.png' } },
        ],
      },
    },
    response: planRes,
    ctx,
  });
  assert.equal(planHandled, true);
  assert.equal(planRes.statusCode, 200);
  assert.equal(planRes.payload.ok, true);
  assert.deepEqual(ctx.getKv('unified_studio_state').assetCoordinates, {});

  const applyRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'http_ac_1',
        plan: planRes.payload.plan,
      },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.statusCode, 200);
  assert.equal(applyRes.payload.replayed, false);
  assert.equal(applyRes.payload.studioRev, 1);

  const getRes = {};
  await handleAssetRoute({
    method: 'GET',
    pathname: '/api/assets/coordinates',
    request: { url: '/api/assets/coordinates?subjectId=oc_wendy&layer=asset&usage=portrait&at=30' },
    response: getRes,
    ctx,
  });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.payload.ok, true);
  assert.equal(getRes.payload.total, 2);
  assert.equal(getRes.payload.matched.length, 1);
  assert.equal(getRes.payload.matched[0].assetId, 'a_http_1');
  assert.equal(getRes.payload.needsReview.length, 1);
  assert.equal(getRes.payload.needsReview[0].assetId, 'a_http_2');

  const resolvedFromDoc = resolveAssetCoordinates(ctx.getKv('unified_studio_state'), { includeReview: false });
  assert.equal(resolvedFromDoc.matched.length, 1);

  const replayRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'http_ac_1',
        plan: planRes.payload.plan,
      },
    },
    response: replayRes,
    ctx,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.equal(replayRes.payload.replayed, true);
  assert.deepEqual(replayRes.payload.receipt, applyRes.payload.receipt);

  const conflictRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'http_ac_1',
        subjects: SAMPLE_SUBJECTS,
        items: [{ asset: { assetId: 'a_http_diff', mime: 'audio/mpeg', filename: '天使的馈赠_bgm.mp3' } }],
      },
    },
    response: conflictRes,
    ctx,
  });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.payload.code, 'COMMAND_CONFLICT');

  const keysAfter = [...ctx.store.keys()].filter((k) => k !== 'unified_studio_history').sort();
  assert.deepEqual(keysAfter, keysBefore, 'must not create a new KV key for assetCoordinates');
});

test('unmatched subject produces pendingClaim 待认领 and claims assign or reject without KV write', async () => {
  const initial = createEmptyStudioState();
  let writes = 0;
  const ctx = makeMockCtx(initial, {});
  const origSetKv = ctx.setKv;
  ctx.setKv = (key, val) => {
    writes += 1;
    return origSetKv(key, val);
  };

  const applyUnmatched = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'cmd_pending_1',
        subjects: SAMPLE_SUBJECTS,
        items: [{ asset: { assetId: 'a_claim_1', mime: 'image/png', filename: 'diluc_portrait.png' } }],
      },
    },
    response: applyUnmatched,
    ctx,
  });
  assert.equal(applyUnmatched.statusCode, 200);
  const unmatched = applyUnmatched.payload.assetCoordinates.a_claim_1;
  assert.equal(unmatched.subject, null);
  assert.equal(unmatched.needsReview, true);
  assert.equal(unmatched.pendingClaim?.status, '待认领');
  assert.ok(typeof unmatched.pendingClaim?.name === 'string' && unmatched.pendingClaim.name.length > 0);
  assert.deepEqual(unmatched.time, { slot: 'default', from: null, to: null });

  const writesBeforeReject = writes;
  const missingSubjRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'cmd_claim_bad',
        subjects: SAMPLE_SUBJECTS,
        claims: [{ assetId: 'a_claim_1', subjectId: 'oc_nonexistent' }],
      },
    },
    response: missingSubjRes,
    ctx,
  });
  assert.equal(missingSubjRes.statusCode, 400);
  assert.equal(missingSubjRes.payload.code, 'SUBJECT_NOT_FOUND');
  assert.equal(writes, writesBeforeReject);

  const claimRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'cmd_claim_ok',
        subjects: SAMPLE_SUBJECTS,
        claims: [{ assetId: 'a_claim_1', subjectId: 'oc_jean' }],
      },
    },
    response: claimRes,
    ctx,
  });
  assert.equal(claimRes.statusCode, 200);
  const claimed = claimRes.payload.assetCoordinates.a_claim_1;
  assert.equal(claimed.subject?.id, 'oc_jean');
  assert.equal(claimed.needsReview, false);
  assert.equal(claimed.pendingClaim, null);
});

test('invalid usage/time/query params return structured 400 codes without writing KV', async () => {
  const initial = createEmptyStudioState();
  let writes = 0;
  const ctx = makeMockCtx(initial, {});
  const origSetKv = ctx.setKv;
  ctx.setKv = (key, val) => {
    writes += 1;
    return origSetKv(key, val);
  };

  const badUsageRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'cmd_bad_usage',
        subjects: SAMPLE_SUBJECTS,
        usage: '随手写自由文本',
        items: [{ asset: { assetId: 'a_bad_u', mime: 'image/png', filename: '温迪.png' } }],
      },
    },
    response: badUsageRes,
    ctx,
  });
  assert.equal(badUsageRes.statusCode, 400);
  assert.equal(badUsageRes.payload.code, 'INVALID_USAGE');
  assert.equal(writes, 0);

  const badTimeStrRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/apply',
    request: {
      url: '/api/assets/coordinates/apply',
      _body: {
        commandId: 'cmd_bad_time_str',
        subjects: SAMPLE_SUBJECTS,
        time: 'morning',
        items: [{ asset: { assetId: 'a_bad_t1', mime: 'image/png', filename: '温迪.png' } }],
      },
    },
    response: badTimeStrRes,
    ctx,
  });
  assert.equal(badTimeStrRes.statusCode, 400);
  assert.equal(badTimeStrRes.payload.code, 'INVALID_TIME');
  assert.equal(writes, 0);

  const badTimeSlotRes = {};
  await handleAssetRoute({
    method: 'POST',
    pathname: '/api/assets/coordinates/plan',
    request: {
      url: '/api/assets/coordinates/plan',
      _body: {
        subjects: SAMPLE_SUBJECTS,
        time: { slot: 'midnight_unknown', from: 0, to: 10 },
        items: [{ asset: { assetId: 'a_bad_t2', mime: 'image/png', filename: '温迪.png' } }],
      },
    },
    response: badTimeSlotRes,
    ctx,
  });
  assert.equal(badTimeSlotRes.statusCode, 400);
  assert.equal(badTimeSlotRes.payload.code, 'INVALID_TIME');
  assert.equal(writes, 0);

  for (const [qs, code] of [
    ['usage=invalid_usage', 'INVALID_USAGE'],
    ['layer=invalid_layer', 'INVALID_LAYER'],
    ['slot=invalid_slot', 'INVALID_TIME'],
    ['usage=', 'INVALID_USAGE'],
    ['layer=', 'INVALID_LAYER'],
    ['slot=', 'INVALID_TIME'],
  ]) {
    const getBad = {};
    await handleAssetRoute({
      method: 'GET',
      pathname: '/api/assets/coordinates',
      request: { url: `/api/assets/coordinates?${qs}` },
      response: getBad,
      ctx,
    });
    assert.equal(getBad.statusCode, 400, `expected 400 for ${qs}`);
    assert.equal(getBad.payload.code, code, `expected ${code} for ${qs}`);
  }
  assert.equal(writes, 0);

  const slotCoord = classifyAssetCoordinate(
    { assetId: 'a_slot', mime: 'image/png', filename: '温迪_portrait.png' },
    {},
    { subjects: SAMPLE_SUBJECTS, time: { slot: 'dusk', from: 5, to: 20 } },
  );
  assert.deepEqual(slotCoord.time, { slot: 'dusk', from: 5, to: 20 });
  const layerEntry = coordinateToModeLayer(slotCoord, { ref: '/assets/a_slot.png' });
  const mPlan = planModeComposition(initial, {
    ops: [{ op: 'upsert', mode: { id: 'm_slot_test', label: 'Slot Test', enabled: true, layers: [layerEntry], children: [] } }],
    rootId: 'm_slot_test',
  });
  assert.equal(mPlan.ok, true);
});
