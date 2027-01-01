import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_KEYS,
  BACKBONE_MODULE_SPECS,
  getBackboneModuleSpec,
  resolveModuleProviderState,
  evaluateModuleGate,
  buildBackboneRuntimeStatus,
} from '../src/core/module_runtime.mjs';

test('W2: preference spec exposes style ops and /api/style without altering operations', () => {
  const pref = getBackboneModuleSpec('preference');
  assert.ok(pref, 'preference spec must exist');
  assert.ok(pref.affectedOps.includes('style_resolve'));
  assert.ok(pref.affectedOps.includes('style_plan'));
  assert.ok(pref.affectedOps.includes('style_apply'));
  assert.ok(pref.routePrefixes.includes('/api/style'));
  assert.deepEqual([...pref.operations], ['resolve', 'plan', 'apply']);
});

test('W2: PROVIDER_KEYS and buildBackboneRuntimeStatus keep exactly 12 modules', () => {
  assert.equal(Object.keys(PROVIDER_KEYS).length, 12);
  assert.equal(BACKBONE_MODULE_SPECS.length, 12);

  const getKv = () => null;
  const status = buildBackboneRuntimeStatus(getKv);
  assert.equal(status.ok, true);
  assert.equal(status.summary.total, 12);
  assert.equal(status.modules.length, 12);
  assert.equal(status.summary.fullContract, 2);
  assert.equal(status.summary.domainPlanContract, 5);
  assert.equal(status.summary.partialContract, 4);
  assert.equal(status.summary.readonlyContract, 1);
});

test('W2: evaluateModuleGate matches preference style_apply across active, disabled, and mismatch', () => {
  const activeKv = () => null;
  const activeGate = evaluateModuleGate(activeKv, 'preference', ['style_apply']);
  assert.equal(activeGate.ok, true);
  assert.equal(activeGate.status, 200);
  assert.equal(activeGate.code, 'OK');
  assert.equal(activeGate.providerId, 'studio.preference');

  const disabledMap = {
    [PROVIDER_KEYS.preference]: {
      enabled: false,
      providerId: 'studio.preference',
      version: '1.0.0',
      label: '内置偏好与质量诊断',
    },
  };
  const disabledGate = evaluateModuleGate(
    (k, fb) => (k in disabledMap ? disabledMap[k] : fb),
    'preference',
    ['style_apply'],
  );
  assert.equal(disabledGate.ok, false);
  assert.equal(disabledGate.status, 503);
  assert.equal(disabledGate.code, 'PROVIDER_DISABLED');
  assert.deepEqual(disabledGate.affectedOperations, ['style_apply']);

  const mismatchMap = {
    [PROVIDER_KEYS.preference]: {
      enabled: true,
      providerId: 'studio.alt.preference',
      version: '2.0.0',
      label: '替换偏好提供者',
    },
  };
  const mismatchGate = evaluateModuleGate(
    (k, fb) => (k in mismatchMap ? mismatchMap[k] : fb),
    'preference',
    ['style_apply'],
  );
  assert.equal(mismatchGate.ok, false);
  assert.equal(mismatchGate.status, 409);
  assert.equal(mismatchGate.code, 'PROVIDER_VERSION_MISMATCH');
  assert.deepEqual(mismatchGate.affectedOperations, ['style_apply']);
});

test('W2: preference writes are locked to today baseline with no unexpected additions', () => {
  const pref = getBackboneModuleSpec('preference');
  assert.ok(pref, 'preference spec must exist');
  assert.deepEqual(
    [...pref.writes],
    ['author_preferences_v1', 'story_style', 'style_selection_v1'],
  );
  assert.equal(pref.writes.length, 3);
  assert.equal(Object.isFrozen(pref.writes), true);
  assert.equal(pref.writes.includes('rp_mainline_state'), false);
  assert.equal(pref.writes.includes('world_sim_plus_state'), false);
  assert.equal(pref.writes.includes('unified_studio_state'), false);
  assert.equal(pref.writes.includes('story_process_state'), false);
  assert.equal(pref.writes.includes('rp_projects_index'), false);
});

test('R2R3 K4-K11: module specs classify fields, modules, tables, paths, and complete write sets', () => {
  assert.deepEqual([...getBackboneModuleSpec('world').reads], [
    'world_sim_plus_state',
    'field:unified_studio_state.actors',
    'field:unified_studio_state.scenes',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('oc').reads], [
    'oc_mind_graph_state',
    'module:actor_identity',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('rp').writes], [
    'rp_mainline_state',
    'world_sim_plus_state',
    'unified_studio_state',
    'story_process_state',
    'oc_mind_graph_state',
    'emergence_state',
    'director_state',
    'director_trust',
    'gear_bus_state',
    'festival_state',
    'duel_state',
    'last_settlement',
    'daily_rhythm_state',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('story').writes], [
    'story_process_state',
    'world_sim_plus_state',
    'unified_studio_state',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('gamelet').reads], [
    'field:unified_studio_state.activeGamelet',
    'field:unified_studio_state.actors',
    'unified_studio_state',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('activity').reads], [
    'unified_studio_state',
    'world_sim_plus_state',
    'field:unified_studio_state.actors',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('director').reads], [
    'director_boards',
    'director_work_index',
    'table:uploaded_assets',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('asset').reads], [
    'table:uploaded_assets',
    'asset_slots',
    'asset_meta_map',
    'director_work_index',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('asset').writes], [
    'table:uploaded_assets',
    'asset_slots',
    'asset_meta_map',
    'unified_studio_state',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('backup').reads], [
    'path:db.sqlite',
    'path:assets',
  ]);
  assert.deepEqual([...getBackboneModuleSpec('backup').writes], ['path:backups']);
  assert.deepEqual([...getBackboneModuleSpec('terra_atlas').reads], [
    'module:subject_index',
    'story_process_state',
    'world_sim_plus_state',
    'director_work_index',
  ]);
});

test('R2R3 K12: story plugin registry fallback reads unified_studio_state.pluginRegistry', () => {
  const fromStudio = resolveModuleProviderState(
    (k, fb) => (k === 'unified_studio_state'
      ? { pluginRegistry: { plugins: { core_story_workbench: { enabled: false } } } }
      : fb),
    'story',
  );
  assert.equal(fromStudio.enabled, false);
  assert.equal(fromStudio.source, 'plugin_registry');

  // Dead legacy top-level plugin_registry KV key must no longer be consulted.
  const deadKv = resolveModuleProviderState(
    (k, fb) => (k === 'plugin_registry' ? { story_process: { enabled: false } } : fb),
    'story',
  );
  assert.equal(deadKv.enabled, true);
  assert.equal(deadKv.source, 'default');
});
