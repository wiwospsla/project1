import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createRigFromTwoImages,
  applyBonePose,
  computeDeformedVertices,
  planPuppetRig,
  applyPuppetRig,
  resolvePuppetRig,
} from '../src/core/puppet_rig.mjs';
import {
  createEmptyStudioState,
  normalizeStudioState,
  buildStudioSnapshot,
} from '../src/core/unified_studio_store.mjs';
import { handleSubjects } from '../src/ui/routes/subject_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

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

test('createRigFromTwoImages builds two slots, three bones, and (cols+1)*(rows+1) vertices', () => {
  const rig = createRigFromTwoImages({
    puppetId: 'hero_1',
    baseRef: '/img/base.png',
    topRef: '/img/top.png',
    baseSize: { width: 200, height: 300 },
    topSize: { width: 160, height: 220 },
    cols: 4,
    rows: 4,
  });
  assert.equal(rig.schema, 'p1.puppet_rig.v2');
  assert.equal(rig.skeleton.slots.length, 2);
  assert.equal(rig.skeleton.bones.length, 3);
  const atts = rig.skeleton.skins[0].attachments;
  assert.equal(atts.base.base.uvs.length / 2, 25);
  assert.equal(atts.top.top.uvs.length / 2, 25);
  assert.equal(rig.images.base.ref, '/img/base.png');
  assert.equal(rig.images.top.ref, '/img/top.png');
});

test('applyBonePose is pure and computeDeformedVertices moves vertices with distance attenuation', () => {
  const rig = createRigFromTwoImages({
    puppetId: 'hero_2',
    baseRef: '/a.png',
    topRef: '/b.png',
    baseSize: { width: 200, height: 200 },
    topSize: { width: 200, height: 200 },
    cols: 4,
    rows: 4,
  });
  const before = structuredClone(rig);
  const rest = computeDeformedVertices(rig, 'base');
  const next = applyBonePose(rig, 'bone_base', { dx: 40, dy: -20, rot: 0.25 });
  assert.deepEqual(rig, before);
  assert.deepEqual(next.pose.bone_base, { dx: 40, dy: -20, rot: 0.25 });

  const moved = computeDeformedVertices(next, 'base');
  assert.equal(moved.length, rest.length);
  const deltas = moved.map((vt, i) => Math.hypot(vt.x - rest[i].x, vt.y - rest[i].y));
  assert.ok(deltas.some((d) => d > 5), 'expected at least one vertex to move significantly');
  const maxDelta = Math.max(...deltas);
  const minDelta = Math.min(...deltas);
  assert.ok(maxDelta > minDelta, 'expected influence attenuation across vertices');
});

test('planPuppetRig does not mutate state and applyPuppetRig is idempotent with COMMAND_CONFLICT', () => {
  const state = createEmptyStudioState();
  const snapBefore = structuredClone(state);
  const plan1 = planPuppetRig(state, {
    puppetId: 'p_idem',
    baseRef: '/a.png',
    topRef: '/b.png',
    baseSize: { width: 200, height: 200 },
    topSize: { width: 200, height: 200 },
  });
  assert.equal(plan1.ok, true);
  assert.deepEqual(state, snapBefore);

  const app1 = applyPuppetRig(state, plan1, { commandId: 'cmd_puppet_1' });
  assert.equal(app1.ok, true);
  assert.equal(app1.replayed, false);
  assert.equal(app1.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(app1.receipt.providerId, 'puppet_rig');
  assert.equal(app1.receipt.committed, true);

  const replay = applyPuppetRig(app1.state, plan1, { commandId: 'cmd_puppet_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, app1.receipt);

  const plan2 = planPuppetRig(app1.state, {
    puppetId: 'p_idem',
    boneId: 'bone_base',
    pose: { dx: 30, dy: 10, rot: 0 },
  });
  assert.equal(plan2.ok, true);
  const conflict = applyPuppetRig(app1.state, plan2, { commandId: 'cmd_puppet_1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('resolvePuppetRig returns stored rig and deformed vertices, or structured empty when missing', () => {
  const state = createEmptyStudioState();
  const emptyRes = resolvePuppetRig(state, { puppetId: 'missing_p' });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.empty, true);
  assert.equal(emptyRes.rig, null);
  assert.ok(emptyRes.missing.length > 0);

  const plan = planPuppetRig(state, {
    puppetId: 'p_res',
    baseRef: '/base.png',
    topRef: '/top.png',
    boneId: 'bone_top',
    pose: { dx: 18, dy: -6, rot: 0.1 },
  });
  const applied = applyPuppetRig(state, plan, { commandId: 'cmd_res_1' });
  const resolved = resolvePuppetRig(applied.state, { puppetId: 'p_res' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.empty, false);
  assert.equal(resolved.puppetId, 'p_res');
  assert.deepEqual(resolved.missing, []);
  assert.equal(resolved.deformed.base.length, 25);
  assert.equal(resolved.deformed.top.length, 25);
});

test('HTTP puppet routes: GET, plan (read-only), apply (idempotent), and 400 without KV writes', async () => {
  const ctx = createFakeCtx();
  const getEmpty = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/puppet/rig',
    request: { url: '/api/subject/puppet/rig?puppetId=http_p1' },
    response: getEmpty,
    ctx,
  });
  assert.equal(getEmpty.status, 200);
  assert.equal(getEmpty.payload.empty, true);

  const planRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/puppet/rig/plan',
    request: {
      url: '/api/subject/puppet/rig/plan',
      _body: { puppetId: 'http_p1', baseRef: '/a.png', topRef: '/b.png' },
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
    pathname: '/api/subject/puppet/rig/apply',
    request: {
      url: '/api/subject/puppet/rig/apply',
      _body: { plan: planRes.payload.plan, commandId: 'cmd_http_1' },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.payload.replayed, false);
  assert.equal(applyRes.payload.receipt.providerId, 'puppet_rig');
  assert.deepEqual([...ctx.kv.keys()].sort(), ['unified_studio_history', 'unified_studio_state']);

  const replayRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/puppet/rig/apply',
    request: {
      url: '/api/subject/puppet/rig/apply',
      _body: { plan: planRes.payload.plan, commandId: 'cmd_http_1' },
    },
    response: replayRes,
    ctx,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.payload.replayed, true);

  const writesBeforeBad = ctx.writes.length;
  const badCases = [
    { name: 'missing puppetId', body: { boneId: 'bone_base', pose: { dx: 1, dy: 0, rot: 0 } } },
    { name: 'unknown boneId', body: { puppetId: 'http_p1', boneId: 'no_such_bone', pose: { dx: 1, dy: 0, rot: 0 } } },
    { name: 'invalid pose', body: { puppetId: 'http_p1', boneId: 'bone_base', pose: { dx: 'bad', dy: 0, rot: 0 } } },
  ];
  for (const tc of badCases) {
    const res = {};
    await handleSubjects({
      method: 'POST',
      pathname: '/api/subject/puppet/rig/apply',
      request: { url: '/api/subject/puppet/rig/apply', _body: { ...tc.body, commandId: 'cmd_bad' } },
      response: res,
      ctx,
    });
    assert.equal(res.status, 400, tc.name);
  }
  assert.equal(ctx.writes.length, writesBeforeBad);
});

test('normalizeStudioState adds puppets:{} to legacy saves without dropping fields', () => {
  const legacy = {
    schema: 'p1.studio_state.v1',
    version: 1,
    tick: 5,
    customField: 'keep_me',
    actors: {},
    scenes: {},
  };
  const norm = normalizeStudioState(legacy);
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.state.puppets, {});
  assert.equal(norm.state.customField, 'keep_me');
  assert.equal(norm.state.tick, 5);

  const snap = buildStudioSnapshot(norm.state);
  assert.equal(snap.ok, true);
  assert.equal(snap.puppets.count, 0);
  assert.deepEqual(snap.puppets.ids, []);
});

test('architecture guard: line lengths <= 140 and server <= 1250 lines', () => {
  for (const rel of ['src/core/puppet_rig.mjs', 'src/ui/routes/subject_routes.mjs']) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols`);
    });
  }
  const serverLines = readFileSync(join(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1250, `server has ${serverLines} lines, limit 1250`);
});
