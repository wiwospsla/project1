// test/studio_schema_upcast.test.mjs - Verify studio state schema versioning, upcasting, and safe rejection.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STUDIO_STATE_SCHEMA,
  STUDIO_STATE_VERSION,
  createEmptyStudioState,
  normalizeStudioState,
  buildStudioSnapshot,
  applyStudioAction,
} from '../src/core/unified_studio_store.mjs';

test('createEmptyStudioState includes schema and integer version 1', () => {
  const st = createEmptyStudioState();
  assert.equal(st.schema, STUDIO_STATE_SCHEMA);
  assert.equal(st.schema, 'p1.studio_state.v1');
  assert.equal(st.version, 1);
  assert.equal(st.version, STUDIO_STATE_VERSION);
  assert.equal(Number.isInteger(st.version), true);
});

test('legacy v1 state without version field is upcast to version 1 without losing data', () => {
  const legacy = createEmptyStudioState();
  delete legacy.version;
  legacy.tick = 42;
  legacy.switches = { lantern_lit: true };
  legacy.actors.oc_1.name = '旧档角色';
  const before = structuredClone(legacy);

  const norm = normalizeStudioState(legacy);
  assert.equal(norm.ok, true);
  assert.equal(norm.migrated, true);
  assert.equal(norm.fromSchema, 'p1.studio_state.v1');
  assert.equal(norm.fromVersion, 0);
  assert.equal(norm.toVersion, 1);
  assert.equal(norm.state.schema, 'p1.studio_state.v1');
  assert.equal(norm.state.version, 1);
  assert.equal(norm.state.tick, 42);
  assert.deepEqual(norm.state.switches, { lantern_lit: true });
  assert.equal(norm.state.actors.oc_1.name, '旧档角色');
  assert.deepEqual(legacy, before);

  const snap = buildStudioSnapshot(legacy);
  assert.equal(snap.ok, true);
  assert.equal(snap.schema, 'p1.studio_state.v1');
  assert.equal(snap.version, 1);
  assert.equal(snap.tick, 42);
  assert.deepEqual(snap.switches, { lantern_lit: true });
  assert.equal(snap.actors[0].name, '旧档角色');
  assert.deepEqual(legacy, before);

  const res = applyStudioAction(legacy, { op: 'toggle_switch', key: 'door_open', value: true });
  assert.equal(res.ok, true);
  assert.equal(res.state.version, 1);
  assert.equal(res.state.tick, 42);
  assert.deepEqual(res.state.switches, { lantern_lit: true, door_open: true });
  assert.equal(res.state.actors.oc_1.name, '旧档角色');
  assert.deepEqual(legacy, before);
});

test('older schema family version (v0) is upcast through chain to v1 without dropping payload', () => {
  const v0 = createEmptyStudioState();
  v0.schema = 'p1.studio_state.v0';
  delete v0.version;
  v0.tick = 17;
  v0.actors.oc_1.name = 'V0档案';
  const before = structuredClone(v0);

  const norm = normalizeStudioState(v0);
  assert.equal(norm.ok, true);
  assert.equal(norm.migrated, true);
  assert.equal(norm.fromSchema, 'p1.studio_state.v0');
  assert.equal(norm.fromVersion, 0);
  assert.equal(norm.toVersion, 1);
  assert.equal(norm.state.schema, 'p1.studio_state.v1');
  assert.equal(norm.state.version, 1);
  assert.equal(norm.state.tick, 17);
  assert.equal(norm.state.actors.oc_1.name, 'V0档案');
  assert.deepEqual(v0, before);

  const snap = buildStudioSnapshot(v0);
  assert.equal(snap.ok, true);
  assert.equal(snap.version, 1);
  assert.equal(snap.tick, 17);
  assert.equal(snap.actors[0].name, 'V0档案');

  const res = applyStudioAction(v0, { op: 'tick_world', ticks: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.state.schema, 'p1.studio_state.v1');
  assert.equal(res.state.version, 1);
  assert.equal(res.state.tick, 19);
  assert.equal(res.state.actors.oc_1.name, 'V0档案');
  assert.deepEqual(v0, before);
});

test('unrecognized schema is preserved read-only and returns STUDIO_SCHEMA_UNSUPPORTED', () => {
  const unknown = {
    schema: 'other.custom_project.v9',
    version: 9,
    tick: 99,
    importantNote: '不得被静默清空',
    actors: { oc_keep: { id: 'oc_keep', name: '保留角色' } },
  };
  const before = structuredClone(unknown);

  const norm = normalizeStudioState(unknown);
  assert.equal(norm.ok, false);
  assert.equal(norm.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(norm.readOnly, true);
  assert.equal(norm.rawState, unknown);
  assert.deepEqual(norm.rawState, before);
  assert.deepEqual(norm.state, before);

  const snap = buildStudioSnapshot(unknown);
  assert.equal(snap.ok, false);
  assert.equal(snap.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(snap.readOnly, true);
  assert.equal(snap.fromSchema, 'other.custom_project.v9');
  assert.equal(snap.rawState, unknown);
  assert.deepEqual(snap.rawState, before);
  assert.equal(snap.rawState.importantNote, '不得被静默清空');

  const res = applyStudioAction(unknown, { op: 'reset_empty' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(res.readOnly, true);
  assert.equal(res.rawState, unknown);
  assert.deepEqual(unknown, before);
});

test('newer future schema version is preserved read-only and not downgraded or wiped', () => {
  const future = {
    schema: 'p1.studio_state.v99',
    version: 99,
    tick: 123,
    futureField: 'preserve-me',
  };
  const before = structuredClone(future);

  const snap = buildStudioSnapshot(future);
  assert.equal(snap.ok, false);
  assert.equal(snap.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(snap.readOnly, true);
  assert.equal(snap.fromSchema, 'p1.studio_state.v99');
  assert.deepEqual(snap.rawState, before);

  const act = applyStudioAction(future, { op: 'tick_world', ticks: 1 });
  assert.equal(act.ok, false);
  assert.equal(act.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(act.readOnly, true);
  assert.deepEqual(future, before);
});

test('invalid or future version on current schema returns explicit error and keeps raw state', () => {
  const badVer = { ...createEmptyStudioState(), version: 'invalid', marker: 'keep' };
  const beforeBad = structuredClone(badVer);
  const resBad = buildStudioSnapshot(badVer);
  assert.equal(resBad.ok, false);
  assert.equal(resBad.code, 'STUDIO_SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(resBad.readOnly, true);
  assert.deepEqual(resBad.rawState, beforeBad);

  const futureVer = { ...createEmptyStudioState(), version: 5, marker: 'future' };
  const beforeFuture = structuredClone(futureVer);
  const resFuture = applyStudioAction(futureVer, { op: 'toggle_switch', key: 'x', value: true });
  assert.equal(resFuture.ok, false);
  assert.equal(resFuture.code, 'STUDIO_SCHEMA_VERSION_UNSUPPORTED');
  assert.equal(resFuture.readOnly, true);
  assert.deepEqual(resFuture.rawState, beforeFuture);
  assert.deepEqual(futureVer, beforeFuture);
});

test('current v1 state behavior matches regression expectations and null creates empty v1', () => {
  const emptyFromNull = normalizeStudioState(null);
  assert.equal(emptyFromNull.ok, true);
  assert.equal(emptyFromNull.createdEmpty, true);
  assert.equal(emptyFromNull.state.schema, 'p1.studio_state.v1');
  assert.equal(emptyFromNull.state.version, 1);

  const st = createEmptyStudioState();
  const norm = normalizeStudioState(st);
  assert.equal(norm.ok, true);
  assert.equal(norm.migrated, false);
  assert.equal(norm.state, st);

  const snap = buildStudioSnapshot(st);
  assert.equal(snap.ok, true);
  assert.equal(snap.schema, 'p1.studio_state.v1');
  assert.equal(snap.version, 1);
  assert.equal(snap.activeActorId, 'oc_1');
  assert.equal(snap.activeSceneId, 'sc_1');
  assert.equal(snap.tick, 0);

  const stepped = applyStudioAction(st, { op: 'tick_world', ticks: 3 });
  assert.equal(stepped.ok, true);
  assert.equal(stepped.state.schema, 'p1.studio_state.v1');
  assert.equal(stepped.state.version, 1);
  assert.equal(stepped.state.tick, 3);
});

test('custom multi-step upcast chain migrates sequentially and keeps data intact', () => {
  const old = { schema: 'p1.studio_state.v0', tick: 5, payload: 'ok' };
  const up = normalizeStudioState(old, {
    targetVersion: 2,
    upcasters: [
      { from: 0, to: 1, up: (d) => ({ ...d, step1: true }) },
      { from: 1, to: 2, up: (d) => ({ ...d, step2: true }) },
    ],
  });
  assert.equal(up.ok, true);
  assert.equal(up.migrated, true);
  assert.equal(up.fromVersion, 0);
  assert.equal(up.toVersion, 2);
  assert.equal(up.state.schema, 'p1.studio_state.v2');
  assert.equal(up.state.version, 2);
  assert.equal(up.state.step1, true);
  assert.equal(up.state.step2, true);
  assert.equal(up.state.payload, 'ok');
});

test('non-object truthy state is rejected read-only instead of silently cleared', () => {
  const bad = 'corrupted-raw-string';
  const snap = buildStudioSnapshot(bad);
  assert.equal(snap.ok, false);
  assert.equal(snap.code, 'STUDIO_SCHEMA_UNSUPPORTED');
  assert.equal(snap.readOnly, true);
  assert.equal(snap.rawState, bad);
});
