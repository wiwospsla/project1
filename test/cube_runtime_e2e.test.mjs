// End-to-end tests proving cube_runtime, keyframe_engine & plugin_host are NOT empty shells.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { upsertIcebergNode, upsertFacetBundle, placeOnTimeline, upsertComposite } from '../src/core/cube_architecture.mjs';
import { runCubeRuntimeTick, compileCubeSteeringLines } from '../src/core/cube_runtime.mjs';
import { evaluateFrameAtTick, lerp } from '../src/core/keyframe_engine.mjs';
import {
  createPluginRegistry,
  registerCustomPlugin,
  togglePluginEnabled,
  setPluginParam,
  collectPluginHookTrace,
} from '../src/core/plugin_host.mjs';

test('a long port chain resumes past the per-tick execution budget', () => {
  const s = createEmptyStudioState();
  s.cube = upsertIcebergNode(s.cube, { id: 'ice', emergence: 74, ratePerTick: 1 }).cube;
  const ids = Array.from({ length: 12 }, (_, i) => `b${i}`);
  ids.forEach((id, i) => {
    s.cube = upsertFacetBundle(s.cube, { id, icebergRef: i ? null : 'ice', ports: { out: ids.slice(i + 1, i + 2) } }).cube;
  });
  const a = runCubeRuntimeTick(s);
  assert.ok(a.state.cube.emergenceProgress.ice.pending.length);
  const b = runCubeRuntimeTick(a.state);
  assert.deepEqual([...a.emergedExecutions, ...b.emergedExecutions].map(e => e.bundleId), ids);
  assert.equal(b.state.cube.icebergNodes.ice.waterLevel, 'aftermath');
});

test('emerged conditions wait across serialized turns and overlapping ports run once', () => {
  const st = createEmptyStudioState();
  let cube = upsertIcebergNode(st.cube, { id: 'ice', emergence: 74, ratePerTick: 2 }).cube;
  for (const id of ['a', 'b']) {
    cube = upsertFacetBundle(cube, { id, icebergRef: 'ice', ports: { out: [id === 'a' ? 'b' : 'a'] },
      triggerFacet: { condition: { switchTrue: id } }, effectFacet: { commands: [{ op: 'add_trace', text: id }] } }).cube;
  }
  const first = applyStudioAction({ ...st, cube }, { op: 'cube_step_iceberg' }).state;
  assert.deepEqual(first.cube.emergenceProgress.ice.pending, ['a', 'b']);
  assert.equal(first.scenes.sc_1.traces.length, 0);
  const partial = runCubeRuntimeTick({ ...first, switches: { a: true } }).state;
  assert.deepEqual(partial.cube.emergenceProgress.ice.completed, ['a']);
  assert.equal(partial.cube.icebergNodes.ice.waterLevel, 'emerged');
  const restart = JSON.parse(JSON.stringify(partial));
  const done = runCubeRuntimeTick({ ...restart, switches: { a: true, b: true } }).state;
  assert.deepEqual(done.scenes.sc_1.traces.map(x => x.text), ['a', 'b']);
  assert.equal(done.cube.icebergNodes.ice.waterLevel, 'aftermath');
  assert.equal(runCubeRuntimeTick(done).state.scenes.sc_1.traces.length, 2);
});

test('RUNTIME-E2E-1 Iceberg passive factors mutate SceneCard, emerged bundle runs VM commands & chains ports.out', () => {
  let st = createEmptyStudioState();
  let cube = upsertIcebergNode(st.cube, {
    id: 'ice_door',
    label: '旧钟楼铁门',
    emergence: 35,
    ratePerTick: 25,
    surfaceAt: 40,
    emergeAt: 75,
    passiveFactors: [{ target: 'scene.rumor', delta: 6 }],
  }).cube;
  cube = upsertFacetBundle(cube, {
    id: 'bnd_open',
    label: '铁门打开',
    icebergRef: 'ice_door',
    effectFacet: {
      summary: '拨开开关 + 留脚印',
      commands: [
        { op: 'set_switch', key: 'door_opened', value: true },
        { op: 'add_trace', text: '湿脚印穿过门槛', kind: 'clue' },
      ],
    },
    ports: { in: [], out: ['bnd_after'] },
  }).cube;
  cube = upsertFacetBundle(cube, {
    id: 'bnd_after',
    label: '屋内惊动',
    effectFacet: {
      summary: '抬高戒备',
      commands: [{ op: 'pulse_stock', scope: 'actor', key: 'arousal', delta: 18 }],
    },
  }).cube;
  cube = upsertComposite(cube, {
    id: 'cmp_act', label: '钟楼开场', memberIds: ['bnd_open', 'bnd_after'],
    pacing: 'slow_burn', guardrails: ['严禁提前泄露钥匙来源'],
  }).cube;
  st = { ...st, cube };

  const beforeRumor = st.scenes.sc_1.dynamics.stocks['sc_1.rumor'].value;
  const beforeArousal = st.actors.oc_1.dynamics.stocks['oc_1.arousal'].value;

  // Tick 1: emergence 35 -> 60 (surfacing) -> passive factor ACTUALLY mutates scene.rumor!
  const t1 = runCubeRuntimeTick(st, 1);
  assert.ok(t1.state.scenes.sc_1.dynamics.stocks['sc_1.rumor'].value > beforeRumor, 'passive factor must mutate live rumor');
  assert.equal(t1.state.cube.icebergNodes.ice_door.waterLevel, 'surfacing');
  const steer1 = compileCubeSteeringLines(t1.state);
  assert.ok(steer1.includes('冰山征兆') && steer1.includes('严禁提前泄露钥匙来源'));

  // Tick 1 more: emergence 60 -> 85 (emerged) -> runs bnd_open AND chains ports.out -> bnd_after!
  const t2 = runCubeRuntimeTick(t1.state, 1);
  assert.equal(t2.state.switches.door_opened, true, 'effectFacet command must flip live switch');
  assert.ok(t2.state.scenes.sc_1.traces.some((tr) => tr.text === '湿脚印穿过门槛'), 'effectFacet must leave trace');
  assert.ok(
    t2.state.actors.oc_1.dynamics.stocks['oc_1.arousal'].value > beforeArousal,
    'ports.out downstream bundle must execute and raise actor arousal',
  );
  assert.equal(t2.state.cube.icebergNodes.ice_door.waterLevel, 'aftermath', 'linked iceberg must sink to aftermath');
});

test('RUNTIME-E2E-2 tick_world & applyStudioAction actually drive cube runtime inside store', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, {
    op: 'cube_upsert_iceberg', id: 'ice_live', label: '暗流', emergence: 20, ratePerTick: 15,
    passiveFactors: [{ target: 'scene.alertLevel', delta: 4 }],
  }).state;
  const before = st.scenes.sc_1.dynamics.stocks['sc_1.alertLevel'].value;
  const ticked = applyStudioAction(st, { op: 'tick_world', ticks: 1 });
  assert.equal(ticked.ok, true);
  assert.equal(ticked.state.cube.icebergNodes.ice_live.emergence, 35, 'tick_world must advance iceberg');
  assert.ok(ticked.state.scenes.sc_1.dynamics.stocks['sc_1.alertLevel'].value > before, 'tick_world must apply passive factors');
});

test('KEYFRAME-1 continuous easing interpolation smoothly drives camera/door/light mask at fractional ticks', () => {
  let st = createEmptyStudioState();
  let cube = upsertFacetBundle(st.cube, {
    id: 'bnd_door',
    label: '铁门推开过场',
    form: 'cutscene',
    artFacet: {
      label: '铁门序列',
      intro: '吱呀声先入',
      outro: '冷风定格',
      maskFilter: '暗角压迫',
      frames: [
        { state: 'closed', label: '铁门关', url: '/assets/asset_closed.png' },
        { state: 'ajar', label: '铁门半开', url: '/assets/asset_ajar.png' },
        { state: 'open', label: '铁门开', url: '/assets/asset_open.png' },
      ],
    },
  }).cube;
  cube = placeOnTimeline(cube, {
    id: 'pl_door', refKind: 'bundle', refId: 'bnd_door', trackId: 'trk_visual', startTick: 1, duration: 3,
  }).cube;
  st = { ...st, cube };

  assert.equal(lerp(0, 100, 0.5, 'linear'), 50);
  const fStart = evaluateFrameAtTick(st, 1.0);
  const fMid = evaluateFrameAtTick(st, 2.5);
  const fEnd = evaluateFrameAtTick(st, 3.9);
  assert.ok(fMid.mask.doorOpenRatio > fStart.mask.doorOpenRatio);
  assert.ok(fEnd.mask.doorOpenRatio > fMid.mask.doorOpenRatio);
  assert.ok(fMid.camera.zoom > 1.0);
  assert.equal(fMid.activeImageUrl, '/assets/asset_ajar.png');
  assert.ok(fMid.mask.lightBeamAlpha > 0.5);
});

test('PLUGIN-1 RM-style plugin host supports manifest, typed params, toggle & lifecycle hooks', () => {
  let reg = createPluginRegistry();
  assert.ok(Object.keys(reg.plugins).length >= 6);

  const custom = registerCustomPlugin(reg, {
    id: 'ext_film_grain',
    name: '胶片颗粒滤镜',
    category: '渲染与画面',
    hooks: ['onRenderFrame'],
    params: { grain: { type: 'number', label: '颗粒度', value: 0.2, min: 0, max: 1 } },
  });
  assert.equal(custom.ok, true);
  reg = custom.registry;

  const pSet = setPluginParam(reg, 'ext_film_grain', 'grain', 0.8);
  assert.equal(pSet.ok, true);
  assert.equal(pSet.value, 0.8);
  reg = pSet.registry;

  assert.ok(collectPluginHookTrace(reg, 'onRenderFrame').some((h) => h.pluginId === 'ext_film_grain'));

  reg = togglePluginEnabled(reg, 'ext_film_grain', false).registry;
  assert.equal(collectPluginHookTrace(reg, 'onRenderFrame').some((h) => h.pluginId === 'ext_film_grain'), false);
});
