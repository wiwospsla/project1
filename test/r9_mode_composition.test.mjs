import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  XSTATE_VERSION,
  MODE_LAYERS,
  MODE_ERROR_CODES,
  setModeEngineLoader,
  buildModeMachine,
  resolveModeContext,
  planModeComposition,
  applyModeComposition,
  detectModeCycle,
} from '../src/core/mode_composition.mjs';
import {
  createEmptyStudioState,
  normalizeStudioState,
  buildStudioSnapshot,
} from '../src/core/unified_studio_store.mjs';
import { handleSubjects } from '../src/ui/routes/subject_routes.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const XSTATE_DIR = resolve(ROOT, 'src/ui/static/vendor/xstate');
const XSTATE_ENTRY = resolve(XSTATE_DIR, 'xstate.esm.js');
const XSTATE_LICENSE = resolve(XSTATE_DIR, 'LICENSE');
const NOTICES_PATH = resolve(ROOT, 'src/ui/static/vendor/THIRD_PARTY_NOTICES.md');
const SERVER_PATH = resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs');

const vendoredXstate = await import(pathToFileURL(XSTATE_ENTRY).href);
const xstateLoader = () => ({
  createMachine: vendoredXstate.createMachine,
  createActor: vendoredXstate.createActor,
  version: XSTATE_VERSION,
});

function buildThreeTierModes() {
  return {
    m_base: {
      id: 'm_base',
      label: '基础层模式',
      enabled: true,
      layers: [
        { layer: 'param', subjectId: 'oc_1', ref: 'mood:calm', usage: 'scene', time: { from: 0, to: 100 } },
        { layer: 'asset', subjectId: 'oc_1', ref: 'portrait_neutral', usage: 'scene', time: { from: 0, to: 50 } },
      ],
      children: [],
    },
    m_mid: {
      id: 'm_mid',
      label: '中阶组合模式',
      enabled: true,
      layers: [
        { layer: 'memory', subjectId: 'oc_1', ref: 'mem_windblume', usage: 'scene', time: { from: 10, to: 80 } },
        { layer: 'relation', subjectId: 'oc_1', ref: 'rel_venti_trust', usage: 'default', time: { from: null, to: null } },
      ],
      children: ['m_base'],
    },
    m_high: {
      id: 'm_high',
      label: '高阶演出模式',
      enabled: true,
      layers: [
        { layer: 'timeline', subjectId: 'oc_1', ref: 'tl_act1', usage: 'scene', time: { from: 0, to: 100 } },
        { layer: 'stage', subjectId: 'oc_1', ref: 'stage_tavern', usage: 'scene', time: { from: 20, to: 40 } },
      ],
      children: ['m_mid'],
    },
  };
}

function makeMockCtx(initialStudio) {
  const store = new Map();
  if (initialStudio !== undefined) store.set('unified_studio_state', initialStudio);
  return {
    store,
    getKv: (key) => store.get(key),
    setKv: (key, val) => store.set(key, val),
    transaction: (fn) => fn(),
    readBody: async (req) => req._body,
    sendJson: (res, status, payload) => {
      res.statusCode = status;
      res.payload = payload;
      return payload;
    },
  };
}

test('vendored xstate 5.33.5 bundle, LICENSE, THIRD_PARTY_NOTICES section 9, and server whitelist exist', () => {
  const entryStat = statSync(XSTATE_ENTRY);
  const licStat = statSync(XSTATE_LICENSE);
  assert.ok(entryStat.isFile() && entryStat.size > 0);
  assert.ok(licStat.isFile() && licStat.size > 0);

  const entrySha = createHash('sha256').update(readFileSync(XSTATE_ENTRY)).digest('hex');
  const licBuf = readFileSync(XSTATE_LICENSE);
  const licSha = createHash('sha256').update(licBuf).digest('hex');
  assert.match(licBuf.toString('utf8'), /MIT License/);
  assert.match(licBuf.toString('utf8'), /David Khourshid/);

  const notices = readFileSync(NOTICES_PATH, 'utf8');
  const secStart = notices.indexOf('## 9. xstate');
  assert.ok(secStart >= 0, 'THIRD_PARTY_NOTICES.md missing section 9');
  const section = notices.slice(secStart);
  assert.ok(section.includes('https://github.com/statelyai/xstate'));
  assert.ok(section.includes('`5.33.5`'));
  assert.ok(section.includes('dist/xstate.esm.js'));
  assert.ok(section.includes(`\`${entryStat.size}\` bytes`));
  assert.ok(section.includes(`\`${entrySha}\``));
  assert.ok(section.includes(`\`${licStat.size}\` bytes`));
  assert.ok(section.includes(`\`${licSha}\``));
  assert.ok(section.includes('MIT License'));

  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  assert.ok(serverSrc.includes("from './static_whitelist.mjs'"));
  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/xstate/xstate.esm.js'),
    ['vendor/xstate/xstate.esm.js', 'application/javascript'],
  );
  assert.deepEqual(
    STATIC_ASSETS.get('/vendor/xstate/LICENSE'),
    ['vendor/xstate/LICENSE', 'text/plain'],
  );
  assert.ok(serverSrc.split(/\r?\n/).length <= 1250);
});

test('xstate engine resolves 3-tier recursive Mode tree and matches JSON round-trip', () => {
  setModeEngineLoader(xstateLoader);
  const state = { ...createEmptyStudioState(), modes: buildThreeTierModes() };

  const built = buildModeMachine(state.modes, 'm_high', { loader: xstateLoader });
  assert.equal(built.ok, true);
  assert.equal(built.engine, 'xstate');
  assert.equal(built.xstateVersion, '5.33.5');
  assert.equal(typeof built.machine?.transition, 'function');

  const resolved = resolveModeContext(state, { subjectId: 'oc_1', at: 25, usage: 'scene' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.engine, 'xstate');
  assert.equal(resolved.xstateVersion, '5.33.5');
  assert.equal(resolved.rootId, 'm_high');
  assert.deepEqual(resolved.path, ['m_high', 'm_mid', 'm_base']);
  assert.equal(resolved.activeLayers.length, 6);
  const layerNames = new Set(resolved.activeLayers.map((l) => l.layer));
  for (const name of MODE_LAYERS) assert.ok(layerNames.has(name), `missing layer ${name}`);
  assert.deepEqual(resolved.missing, []);
  assert.deepEqual(JSON.parse(JSON.stringify(resolved)), resolved);

  const filtered = resolveModeContext(state, { subjectId: 'oc_1', at: 90, usage: 'scene' });
  const filteredRefs = filtered.activeLayers.map((l) => l.ref);
  assert.ok(!filteredRefs.includes('portrait_neutral'));
  assert.ok(!filteredRefs.includes('mem_windblume'));
  assert.ok(!filteredRefs.includes('stage_tavern'));
  assert.ok(filteredRefs.includes('mood:calm'));
  assert.ok(filteredRefs.includes('rel_venti_trust'));
  assert.ok(filteredRefs.includes('tl_act1'));
});

test('injecting unavailable loader falls back to pure JS evaluator with identical shape', () => {
  const state = { ...createEmptyStudioState(), modes: buildThreeTierModes() };
  const xRes = resolveModeContext(state, { subjectId: 'oc_1', at: 25, usage: 'scene' }, { loader: xstateLoader });
  const fbRes = resolveModeContext(state, { subjectId: 'oc_1', at: 25, usage: 'scene' }, {
    loader: () => {
      throw new Error('xstate disabled');
    },
  });
  assert.equal(xRes.engine, 'xstate');
  assert.equal(fbRes.engine, 'fallback');
  assert.equal(fbRes.xstateVersion, null);
  assert.deepEqual(Object.keys(fbRes).sort(), Object.keys(xRes).sort());
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.rootId, xRes.rootId);
  assert.deepEqual(fbRes.path, xRes.path);
  assert.deepEqual(fbRes.activeLayers, xRes.activeLayers);
  assert.deepEqual(fbRes.missing, xRes.missing);
  assert.deepEqual(JSON.parse(JSON.stringify(fbRes)), fbRes);
});

test('cycle detection returns structured error without throwing', () => {
  const cyclic = {
    a: { id: 'a', label: 'A', enabled: true, layers: [], children: ['b'] },
    b: { id: 'b', label: 'B', enabled: true, layers: [], children: ['c'] },
    c: { id: 'c', label: 'C', enabled: true, layers: [], children: ['a'] },
  };
  assert.deepEqual(detectModeCycle(cyclic, 'a'), ['a', 'b', 'c', 'a']);

  const built = buildModeMachine(cyclic, 'a', { loader: xstateLoader });
  assert.equal(built.ok, false);
  assert.equal(built.code, MODE_ERROR_CODES.CYCLE_DETECTED);

  const res = resolveModeContext({ modes: cyclic }, { rootId: 'a' }, { loader: xstateLoader });
  assert.equal(res.ok, false);
  assert.equal(res.code, MODE_ERROR_CODES.CYCLE_DETECTED);

  const planned = planModeComposition({ modes: {} }, {
    ops: Object.values(cyclic).map((mode) => ({ op: 'upsert', mode })),
    rootId: 'a',
  });
  assert.equal(planned.ok, false);
  assert.equal(planned.code, MODE_ERROR_CODES.CYCLE_DETECTED);
});

test('planModeComposition does not mutate input state and applyModeComposition is idempotent', () => {
  setModeEngineLoader(xstateLoader);
  const state = createEmptyStudioState();
  const before = structuredClone(state);
  const modes = buildThreeTierModes();

  const plan = planModeComposition(state, {
    ops: Object.values(modes).map((mode) => ({ op: 'upsert', mode })),
    rootId: 'm_high',
    subjectId: 'oc_1',
    at: 25,
    usage: 'scene',
  });
  assert.equal(plan.ok, true);
  assert.ok(plan.planId.startsWith('mp_'));
  assert.deepEqual(state, before, 'plan/preview must not mutate input state');

  const applied1 = applyModeComposition(state, plan, { commandId: 'cmd_mode_1' });
  assert.equal(applied1.ok, true);
  assert.equal(applied1.replayed, false);
  assert.equal(applied1.receipt.commandId, 'cmd_mode_1');
  assert.equal(applied1.receipt.planId, plan.planId);
  assert.deepEqual(state, before, 'apply must return a new state object');

  const replay = applyModeComposition(applied1.state, plan, { commandId: 'cmd_mode_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, applied1.receipt);

  const otherPlan = planModeComposition(state, {
    op: 'upsert',
    mode: { id: 'm_other', label: 'Other', enabled: true, layers: [], children: [] },
  });
  const conflict = applyModeComposition(applied1.state, otherPlan, { commandId: 'cmd_mode_1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('old studio state without modes normalizes safely without losing existing fields', () => {
  const legacy = createEmptyStudioState();
  delete legacy.modes;
  const beforeActors = structuredClone(legacy.actors);
  const beforeScenes = structuredClone(legacy.scenes);
  const beforeCube = structuredClone(legacy.cube);

  const norm = normalizeStudioState(legacy);
  assert.equal(norm.ok, true);
  assert.deepEqual(norm.state.modes, {});
  assert.deepEqual(norm.state.actors, beforeActors);
  assert.deepEqual(norm.state.scenes, beforeScenes);
  assert.deepEqual(norm.state.cube, beforeCube);

  const snap = buildStudioSnapshot(norm.state);
  assert.equal(snap.ok, true);
  assert.ok(snap.modes && typeof snap.modes === 'object');
  assert.equal(snap.modes.count, 0);
  assert.deepEqual(snap.modes.ids, []);
  assert.equal(snap.modes.resolved.ok, true);
});

test('GET /api/subject/modes reads persisted unified_studio_state.modes and POST applies idempotently', async () => {
  const initial = createEmptyStudioState();
  const ctx = makeMockCtx(initial);
  const keysBefore = [...ctx.store.keys()];

  const previewRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/modes/apply',
    request: {
      url: '/api/subject/modes/apply',
      _body: {
        preview: true,
        ops: Object.values(buildThreeTierModes()).map((mode) => ({ op: 'upsert', mode })),
        rootId: 'm_high',
      },
    },
    response: previewRes,
    ctx,
  });
  assert.equal(previewRes.statusCode, 200);
  assert.equal(previewRes.payload.previewOnly, true);
  assert.deepEqual(ctx.getKv('unified_studio_state').modes, {});

  const applyRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/modes/apply',
    request: {
      url: '/api/subject/modes/apply',
      _body: {
        commandId: 'http_cmd_1',
        ops: Object.values(buildThreeTierModes()).map((mode) => ({ op: 'upsert', mode })),
        rootId: 'm_high',
      },
    },
    response: applyRes,
    ctx,
  });
  assert.equal(applyRes.statusCode, 200);
  assert.equal(applyRes.payload.replayed, false);
  assert.equal(applyRes.payload.studioRev, 1);

  const getRes = {};
  await handleSubjects({
    method: 'GET',
    pathname: '/api/subject/modes',
    request: { url: '/api/subject/modes?subjectId=oc_1&at=25&usage=scene' },
    response: getRes,
    ctx,
  });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.payload.ok, true);
  assert.equal(getRes.payload.engine, 'xstate');
  assert.equal(getRes.payload.xstateVersion, '5.33.5');
  assert.deepEqual(getRes.payload.path, ['m_high', 'm_mid', 'm_base']);
  assert.equal(getRes.payload.activeLayers.length, 6);

  const replayRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/modes/apply',
    request: {
      url: '/api/subject/modes/apply',
      _body: {
        commandId: 'http_cmd_1',
        ops: Object.values(buildThreeTierModes()).map((mode) => ({ op: 'upsert', mode })),
        rootId: 'm_high',
      },
    },
    response: replayRes,
    ctx,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.equal(replayRes.payload.replayed, true);
  assert.deepEqual(replayRes.payload.receipt, applyRes.payload.receipt);

  const conflictRes = {};
  await handleSubjects({
    method: 'POST',
    pathname: '/api/subject/modes/apply',
    request: {
      url: '/api/subject/modes/apply',
      _body: {
        commandId: 'http_cmd_1',
        op: 'upsert',
        mode: { id: 'm_conflict', label: 'Conflict', enabled: true, layers: [], children: [] },
      },
    },
    response: conflictRes,
    ctx,
  });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.payload.code, 'COMMAND_CONFLICT');

  const keysAfter = [...ctx.store.keys()].filter((k) => k !== 'unified_studio_history');
  assert.deepEqual(keysAfter, keysBefore, 'must not create a new KV key for modes');
});

test('child Mode layer change propagates to parent resolve after apply', () => {
  setModeEngineLoader(xstateLoader);
  const base = createEmptyStudioState();
  const initialModes = [
    {
      id: 'm_low',
      label: '子模式',
      enabled: true,
      layers: [{ layer: 'asset', subjectId: 'oc_1', ref: 'portrait_v1', usage: 'scene', time: { from: 0, to: 100 } }],
      children: [],
    },
    {
      id: 'm_parent',
      label: '父模式',
      enabled: true,
      layers: [{ layer: 'stage', subjectId: 'oc_1', ref: 'stage_main', usage: 'scene', time: { from: 0, to: 100 } }],
      children: ['m_low'],
    },
  ];
  const plan1 = planModeComposition(base, {
    ops: initialModes.map((mode) => ({ op: 'upsert', mode })),
    rootId: 'm_parent',
  });
  assert.equal(plan1.ok, true);
  const applied1 = applyModeComposition(base, plan1, { commandId: 'cmd_prop_1' });
  assert.equal(applied1.ok, true);

  const beforeRes = resolveModeContext(applied1.state, { rootId: 'm_parent', subjectId: 'oc_1', at: 20, usage: 'scene' });
  assert.equal(beforeRes.ok, true);
  assert.deepEqual(beforeRes.path, ['m_parent', 'm_low']);
  const beforeRefs = beforeRes.activeLayers.map((l) => `${l.layer}:${l.ref}`);
  assert.deepEqual(beforeRefs, ['stage:stage_main', 'asset:portrait_v1']);

  const plan2 = planModeComposition(applied1.state, {
    ops: [
      {
        op: 'upsert',
        mode: {
          id: 'm_low',
          label: '子模式',
          enabled: true,
          layers: [
            { layer: 'asset', subjectId: 'oc_1', ref: 'portrait_v2', usage: 'scene', time: { from: 0, to: 100 } },
            { layer: 'memory', subjectId: 'oc_1', ref: 'mem_new', usage: 'scene', time: { from: 0, to: 100 } },
          ],
          children: [],
        },
      },
    ],
    rootId: 'm_parent',
  });
  assert.equal(plan2.ok, true);
  const applied2 = applyModeComposition(applied1.state, plan2, { commandId: 'cmd_prop_2' });
  assert.equal(applied2.ok, true);

  const afterRes = resolveModeContext(applied2.state, { rootId: 'm_parent', subjectId: 'oc_1', at: 20, usage: 'scene' });
  assert.equal(afterRes.ok, true);
  assert.deepEqual(afterRes.path, ['m_parent', 'm_low']);
  const afterRefs = afterRes.activeLayers.map((l) => `${l.layer}:${l.ref}`);
  assert.notDeepEqual(afterRefs, beforeRefs);
  assert.ok(!afterRefs.includes('asset:portrait_v1'));
  assert.ok(afterRefs.includes('asset:portrait_v2'));
  assert.ok(afterRefs.includes('memory:mem_new'));
  assert.ok(afterRefs.includes('stage:stage_main'));

  const plan3 = planModeComposition(applied2.state, {
    ops: [
      {
        op: 'upsert',
        mode: {
          id: 'm_low',
          label: '子模式',
          enabled: true,
          layers: [
            { layer: 'asset', subjectId: 'oc_1', ref: 'portrait_v2', usage: 'scene', time: { from: 0, to: 100 } },
          ],
          children: ['m_leaf'],
        },
      },
      {
        op: 'upsert',
        mode: {
          id: 'm_leaf',
          label: '孙模式',
          enabled: true,
          layers: [
            { layer: 'param', subjectId: 'oc_1', ref: 'mood:joy', usage: 'scene', time: { from: 0, to: 100 } },
          ],
          children: [],
        },
      },
    ],
    rootId: 'm_parent',
  });
  assert.equal(plan3.ok, true);
  const applied3 = applyModeComposition(applied2.state, plan3, { commandId: 'cmd_prop_3' });
  assert.equal(applied3.ok, true);

  const afterChildRes = resolveModeContext(applied3.state, { rootId: 'm_parent', subjectId: 'oc_1', at: 20, usage: 'scene' });
  assert.equal(afterChildRes.ok, true);
  assert.deepEqual(afterChildRes.path, ['m_parent', 'm_low', 'm_leaf']);
  assert.notDeepEqual(afterChildRes.path, beforeRes.path);
  const afterChildRefs = afterChildRes.activeLayers.map((l) => `${l.layer}:${l.ref}`);
  assert.ok(afterChildRefs.includes('param:mood:joy'));
  assert.ok(!afterChildRefs.includes('memory:mem_new'));
});

test('JSON stringify/parse round-trip preserves parent-child composition and resolve output', () => {
  setModeEngineLoader(xstateLoader);
  const base = createEmptyStudioState();
  const modes = buildThreeTierModes();
  const plan = planModeComposition(base, {
    ops: Object.values(modes).map((mode) => ({ op: 'upsert', mode })),
    rootId: 'm_high',
  });
  assert.equal(plan.ok, true);
  const applied = applyModeComposition(base, plan, { commandId: 'cmd_rt_1' });
  assert.equal(applied.ok, true);

  const query = { rootId: 'm_high', subjectId: 'oc_1', at: 25, usage: 'scene' };
  const before = resolveModeContext(applied.state, query);
  const reloaded = JSON.parse(JSON.stringify(applied.state));
  const after = resolveModeContext(reloaded, query);

  assert.equal(after.ok, true);
  assert.deepEqual(reloaded.modes, applied.state.modes);
  assert.deepEqual(after.path, before.path);
  assert.deepEqual(after.activeLayers, before.activeLayers);
  assert.deepEqual(after.missing, before.missing);
  assert.equal(after.rootId, before.rootId);
});

test('two-node cycle A<->B is rejected by planModeComposition without mutating state', () => {
  const state = {
    ...createEmptyStudioState(),
    modes: {
      m_a: { id: 'm_a', label: 'A', enabled: true, layers: [], children: ['m_b'] },
    },
  };
  const snapshot = structuredClone(state);

  const planned = planModeComposition(state, {
    ops: [
      { op: 'upsert', mode: { id: 'm_b', label: 'B', enabled: true, layers: [], children: ['m_a'] } },
    ],
    rootId: 'm_a',
  });

  assert.equal(planned.ok, false);
  assert.equal(planned.code, MODE_ERROR_CODES.CYCLE_DETECTED);
  assert.ok(Array.isArray(planned.cycle) && planned.cycle.includes('m_a') && planned.cycle.includes('m_b'));
  assert.deepEqual(state, snapshot);
});
