// Regression tests for production-hardening fixes (monotonic IDs, plugin gating, passive warnings, multi-bundle sink).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyCube,
  upsertIcebergNode,
  upsertFacetBundle,
  placeOnTimeline,
  removeTimelinePlacement,
} from '../src/core/cube_architecture.mjs';
import { runCubeRuntimeTick } from '../src/core/cube_runtime.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { togglePluginEnabled, ensurePluginRegistry } from '../src/core/plugin_host.mjs';

test('PROD-1 monotonic IDs never collide or overwrite surviving placements after deletion', () => {
  let cube = createEmptyCube();
  const p1 = placeOnTimeline(cube, { refKind: 'bundle', refId: 'bnd_a', trackId: 'trk_event', startTick: 0, duration: 2 });
  cube = p1.cube;
  const p2 = placeOnTimeline(cube, { refKind: 'bundle', refId: 'bnd_a', trackId: 'trk_event', startTick: 3, duration: 2 });
  cube = p2.cube;
  assert.notEqual(p1.id, p2.id);

  // Delete FIRST placement, then add a third one — must NOT overwrite p2.id!
  cube = removeTimelinePlacement(cube, p1.id).cube;
  const p3 = placeOnTimeline(cube, { refKind: 'bundle', refId: 'bnd_a', trackId: 'trk_event', startTick: 6, duration: 2 });
  cube = p3.cube;
  assert.notEqual(p3.id, p2.id);
  assert.equal(cube.timelinePlacements.length, 2);
  assert.ok(cube.timelinePlacements.some((x) => x.id === p2.id));
  assert.ok(cube.timelinePlacements.some((x) => x.id === p3.id));
});

test('PROD-2 core_iceberg_sim plugin toggle ACTUALLY stops iceberg ticks and passive warnings report bad targets', () => {
  let st = createEmptyStudioState();
  let cube = upsertIcebergNode(st.cube, {
    id: 'ice_bad', label: '坏目标暗线', emergence: 20, ratePerTick: 20,
    passiveFactors: [{ target: 'nonexistent.foo', delta: 5 }],
  }).cube;
  st = { ...st, cube };

  // Enabled: advances emergence and emits explicit passiveWarnings (no silent drop!)
  const r1 = runCubeRuntimeTick(st, 1);
  assert.equal(r1.state.cube.icebergNodes.ice_bad.emergence, 40);
  assert.equal(r1.passiveWarnings.length, 1);
  assert.equal(r1.passiveWarnings[0].code, 'UNRESOLVED_PASSIVE_TARGET');

  // Disabled via pluginRegistry: must NOT advance emergence or mutate anything
  const regOff = togglePluginEnabled(ensurePluginRegistry(r1.state), 'core_iceberg_sim', false).registry;
  const stOff = { ...r1.state, pluginRegistry: regOff };
  const r2 = runCubeRuntimeTick(stOff, 1);
  assert.equal(r2.disabledByPlugin, true);
  assert.equal(r2.state.cube.icebergNodes.ice_bad.emergence, 40);
});

test('PROD-3 multiple facetBundles linked to the SAME iceberg all execute before sinking to aftermath', () => {
  let st = createEmptyStudioState();
  let cube = upsertIcebergNode(st.cube, {
    id: 'ice_shared', label: '共享铁门', emergence: 55, ratePerTick: 30, surfaceAt: 40, emergeAt: 75,
  }).cube;
  cube = upsertFacetBundle(cube, {
    id: 'bnd_1', label: '动作一', icebergRef: 'ice_shared',
    effectFacet: { summary: '开关一', commands: [{ op: 'set_switch', key: 'sw_one', value: true }] },
  }).cube;
  cube = upsertFacetBundle(cube, {
    id: 'bnd_2', label: '动作二', icebergRef: 'ice_shared',
    effectFacet: { summary: '开关二', commands: [{ op: 'set_switch', key: 'sw_two', value: true }] },
  }).cube;
  st = { ...st, cube };

  const rt = runCubeRuntimeTick(st, 1);
  assert.equal(rt.state.switches.sw_one, true);
  assert.equal(rt.state.switches.sw_two, true);
  assert.equal(rt.state.cube.icebergNodes.ice_shared.waterLevel, 'aftermath');
  assert.ok(rt.state.cube.icebergNodes.ice_shared.aftermathNote.includes('动作一'));
  assert.ok(rt.state.cube.icebergNodes.ice_shared.aftermathNote.includes('动作二'));

  // Verify store tick_world honors plugin off too
  const off = applyStudioAction(st, { op: 'plugin_toggle', pluginId: 'core_iceberg_sim', enabled: false }).state;
  const frozen = applyStudioAction(off, { op: 'tick_world', ticks: 1 });
  assert.equal(frozen.state.cube.icebergNodes.ice_shared.emergence, 55);
});
