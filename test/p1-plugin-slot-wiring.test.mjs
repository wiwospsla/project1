import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  SLOT_CAPABILITIES,
  SLOT_PROVIDERS,
  negotiateSlot,
} from '../src/core/plugin_host.mjs';
import { handlePluginSlotRoute } from '../src/ui/routes/plugin_slot_routes.mjs';
import { makeBoard } from '../src/core/direction.mjs';
import { buildPublicFilmManifest } from '../src/core/film_export.mjs';
import {
  composeSceneData,
  renderOutputWithFallback,
} from '../src/core/renderer_outputs.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = /\r?\n/;

function createFakeCtx(initialState = undefined) {
  const kv = new Map();
  if (initialState !== undefined) kv.set('unified_studio_state', structuredClone(initialState));
  const writes = [];
  return {
    kv,
    writes,
    getKv: (key, fallback = null) => (kv.has(key) ? structuredClone(kv.get(key)) : fallback),
    setKv: (key, val) => {
      writes.push(key);
      kv.set(key, structuredClone(val));
    },
    readBody: async (req) => req._body ?? {},
    sendJson: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
      return res;
    },
  };
}

async function callSlotRoute(ctx, { method = 'GET', pathname = '/api/plugins/slot-report', body = {} } = {}) {
  const request = { _body: body };
  const response = { status: 0, payload: null };
  const handled = await handlePluginSlotRoute({ method, pathname, request, response, ctx });
  return { handled, response };
}

function buildSampleSceneData() {
  const board = makeBoard('旅人（挥手）：风起于青萍。[等待]\n海风吹过港口的灯塔。', {
    style: 'film',
    sceneId: 'scene_harbor',
    actorId: 'actor_traveler',
  });
  const resolver = (s) => [
    s.sceneId ? '/assets/bg_harbor.png' : '',
    s.actorId ? '/assets/actor_traveler.png' : '',
    '',
  ];
  const { manifest } = buildPublicFilmManifest(board, {
    title: '插件槽回退验证片',
    credit: '测试夹具',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return composeSceneData({ manifest, puppet: null, studioRev: 1 });
}

test('GET /api/plugins/slot-report returns all SLOT_CAPABILITIES read-only on empty state', async () => {
  const ctx = createFakeCtx();
  const { handled, response } = await callSlotRoute(ctx, {
    method: 'GET',
    pathname: '/api/plugins/slot-report',
  });
  assert.equal(handled, true);
  assert.equal(response.status, 200);
  assert.equal(response.payload.ok, true);
  const slots = response.payload.report?.slots || [];
  assert.equal(slots.length, SLOT_CAPABILITIES.length);
  for (const cap of SLOT_CAPABILITIES) {
    const found = slots.find((s) => s.capability === cap);
    assert.ok(found, `missing slot ${cap}`);
    assert.equal(typeof found.providerId, 'string');
    assert.ok(found.providerId.length > 0);
    assert.equal(typeof found.code, 'string');
    assert.ok(Array.isArray(found.candidates));
  }
  assert.equal(ctx.writes.length, 0);

  const unrelated = await callSlotRoute(ctx, { method: 'GET', pathname: '/api/unrelated' });
  assert.equal(unrelated.handled, false);
});

test('POST bind switches graph.render provider, stays idempotent on repeat, and binds back', async () => {
  const ctx = createFakeCtx({ studioRev: 3 });
  const candidates = SLOT_PROVIDERS['graph.render'].map((c) => c.id);
  assert.ok(candidates.length >= 2);
  const [firstId, secondId] = candidates;

  const swap1 = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'bind', capability: 'graph.render', providerId: secondId },
  });
  assert.equal(swap1.handled, true);
  assert.equal(swap1.response.status, 200);
  assert.equal(swap1.response.payload.ok, true);
  assert.equal(swap1.response.payload.studioRev, 4);
  const bound1 = swap1.response.payload.report.slots.find((s) => s.capability === 'graph.render');
  assert.equal(bound1.providerId, secondId);
  assert.equal(ctx.writes.length, 1);

  const repeat = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'bind', capability: 'graph.render', providerId: secondId },
  });
  assert.equal(repeat.response.status, 200);
  assert.equal(repeat.response.payload.ok, true);
  assert.equal(repeat.response.payload.unchanged, true);
  assert.equal(repeat.response.payload.studioRev, 4);
  assert.equal(ctx.writes.length, 1);

  const swapBack = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'bind', capability: 'graph.render', providerId: firstId },
  });
  assert.equal(swapBack.response.status, 200);
  assert.equal(swapBack.response.payload.studioRev, 5);
  const bound2 = swapBack.response.payload.report.slots.find((s) => s.capability === 'graph.render');
  assert.equal(bound2.providerId, firstId);
  assert.equal(ctx.writes.length, 2);
});

test('POST rejects invalid op, capability, provider, and negotiateSlot reports INCOMPATIBLE_MAJOR', async () => {
  const ctx = createFakeCtx({ studioRev: 1 });

  const badOp = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'noop', capability: 'graph.render', providerId: 'cytoscape' },
  });
  assert.equal(badOp.response.status, 400);
  assert.equal(badOp.response.payload.ok, false);
  assert.equal(badOp.response.payload.code, 'UNKNOWN_SLOT_OP');

  const badCap = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'bind', capability: 'missing.slot', providerId: 'cytoscape' },
  });
  assert.equal(badCap.response.status, 400);
  assert.equal(badCap.response.payload.ok, false);
  assert.equal(badCap.response.payload.code, 'UNKNOWN_CAPABILITY');

  const badProvider = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'bind', capability: 'graph.render', providerId: 'no_such_provider' },
  });
  assert.equal(badProvider.response.status, 400);
  assert.equal(badProvider.response.payload.ok, false);
  assert.equal(badProvider.response.payload.code, 'UNKNOWN_PROVIDER');
  assert.equal(ctx.writes.length, 0);

  const incompat = negotiateSlot({}, {
    capability: 'graph.render',
    required: { major: 9, minor: null },
  });
  assert.equal(incompat.ok, false);
  assert.equal(incompat.code, 'INCOMPATIBLE_MAJOR');
});

test('disable/enable slot provider updates report and fallback renderer still succeeds', async () => {
  const ctx = createFakeCtx({ studioRev: 2 });

  const disabled = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'disable', capability: 'render.keyframe', providerId: 'theatre' },
  });
  assert.equal(disabled.response.status, 200);
  assert.equal(disabled.response.payload.ok, true);

  const reportAfterDisable = await callSlotRoute(ctx, {
    method: 'GET',
    pathname: '/api/plugins/slot-report',
  });
  const keyframeAfterDisable = reportAfterDisable.response.payload.report.slots.find(
    (s) => s.capability === 'render.keyframe',
  );
  assert.equal(keyframeAfterDisable.ok, false);
  assert.equal(keyframeAfterDisable.code, 'PLUGIN_DISABLED');

  const sceneData = buildSampleSceneData();
  const fallback = renderOutputWithFallback(sceneData, {
    rendererId: 'theatre',
    embedded: [],
    vendorBundles: {},
  });
  assert.equal(fallback.ok, true);
  assert.ok(fallback.rendererId === 'interactive' || fallback.rendererId === 'theatre');
  assert.equal(typeof fallback.html, 'string');
  assert.ok(fallback.html.length > 0);

  const enabled = await callSlotRoute(ctx, {
    method: 'POST',
    pathname: '/api/plugins/slot-action',
    body: { op: 'enable', capability: 'render.keyframe', providerId: 'theatre' },
  });
  assert.equal(enabled.response.status, 200);
  assert.equal(enabled.response.payload.ok, true);

  const reportAfterEnable = await callSlotRoute(ctx, {
    method: 'GET',
    pathname: '/api/plugins/slot-report',
  });
  const keyframeAfterEnable = reportAfterEnable.response.payload.report.slots.find(
    (s) => s.capability === 'render.keyframe',
  );
  assert.equal(keyframeAfterEnable.ok, true);
  assert.equal(keyframeAfterEnable.code, 'OK');
});

test('panel, snapshot, server line cap, column cap, and route layer guard hold', () => {
  const panelsSrc = readFileSync(resolve(ROOT, 'src/ui/static/studio_shell_panels.js'), 'utf8');
  assert.ok(panelsSrc.includes('pluginSlotReport'));
  assert.ok(panelsSrc.includes('/api/plugins/slot-action'));

  const storeSrc = readFileSync(resolve(ROOT, 'src/core/unified_studio_store.mjs'), 'utf8');
  assert.ok(storeSrc.includes('pluginSlotReport'));

  const serverSrc = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  const serverLines = serverSrc.split(LINE_SPLIT).length;
  assert.ok(serverLines <= 1180, `mondstadt_rpg_server.mjs lines=${serverLines} > 1180`);

  const routeSrc = readFileSync(resolve(ROOT, 'src/ui/routes/plugin_slot_routes.mjs'), 'utf8');
  assert.equal(/ui\/static/.test(routeSrc), false, 'route must not import ui/static');

  for (const rel of [
    'src/ui/routes/plugin_slot_routes.mjs',
    'test/p1-plugin-slot-wiring.test.mjs',
  ]) {
    const src = readFileSync(resolve(ROOT, rel), 'utf8');
    const lines = src.split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
