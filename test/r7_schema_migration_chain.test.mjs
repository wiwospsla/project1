import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_CONTRACTS,
  SCHEMA_MIGRATIONS,
  getContract,
  validateContractEnvelope,
  runSchemaMigrations,
} from '../src/core/contract_registry.mjs';

test('r7: p1.style_selection.v1 registers real 0->1 up() migration step', () => {
  const steps = SCHEMA_MIGRATIONS['p1.style_selection.v1'];
  assert.ok(Array.isArray(steps) && steps.length >= 1);
  assert.equal(steps[0].from, 0);
  assert.equal(steps[0].to, 1);
  assert.equal(typeof steps[0].up, 'function');

  // Existing 22 contract entries remain registered with version 1.
  assert.equal(SCHEMA_CONTRACTS.length, 22);
  assert.equal(getContract('p1.style_selection.v1').version, 1);
});

test('r7: migrates legacy v0 p1.style_selection.v1 doc to v1 preserving original fields', () => {
  const legacyDoc = {
    schema: 'p1.style_selection.v1',
    version: 0,
    projectId: 'proj_legacy_01',
    selectedPack: 'pack.calm',
    userNote: 'preserve me',
    customMeta: { tag: 'r7', weight: 0.7 },
  };

  const res = runSchemaMigrations(legacyDoc, 'p1.style_selection.v1');
  assert.equal(res.ok, true);
  assert.equal(res.migrated, true);
  assert.equal(res.fromVersion, 0);
  assert.equal(res.toVersion, 1);
  assert.equal(res.error, null);

  // Version upgraded and missing v1 fields backfilled.
  assert.equal(res.doc.schema, 'p1.style_selection.v1');
  assert.equal(res.doc.version, 1);
  assert.equal(res.doc.projectId, 'proj_legacy_01');
  assert.equal(res.doc.scopeId, 'proj_legacy_01');
  assert.equal(res.doc.rev, 0);
  assert.deepEqual(res.doc.packs, []);
  assert.deepEqual(res.doc.history, []);

  // Original fields preserved without loss.
  assert.equal(res.doc.selectedPack, 'pack.calm');
  assert.equal(res.doc.userNote, 'preserve me');
  assert.deepEqual(res.doc.customMeta, { tag: 'r7', weight: 0.7 });

  // Original input doc was not mutated.
  assert.equal(legacyDoc.version, 0);
  assert.equal(legacyDoc.scopeId, undefined);
  assert.deepEqual(validateContractEnvelope('p1.style_selection.v1', res.doc), { ok: true, errors: [] });
});

test('r7: explicit built-in steps migrate v0 doc without losing existing valid v1 fields', () => {
  const legacyDoc = {
    schema: 'p1.style_selection.v1',
    version: 0,
    projectId: 'proj_alpha',
    scopeId: 'scene_02',
    rev: 4,
    packs: [{ packId: 'test.pack', packVersion: '1.0.0', enabled: true }],
    history: [{ rev: 4, action: 'init' }],
    extraFlag: true,
  };

  const res = runSchemaMigrations(
    legacyDoc,
    'p1.style_selection.v1',
    SCHEMA_MIGRATIONS['p1.style_selection.v1'],
  );
  assert.equal(res.ok, true);
  assert.equal(res.migrated, true);
  assert.equal(res.doc.version, 1);
  assert.equal(res.doc.scopeId, 'scene_02');
  assert.equal(res.doc.rev, 4);
  assert.deepEqual(res.doc.packs, [{ packId: 'test.pack', packVersion: '1.0.0', enabled: true }]);
  assert.deepEqual(res.doc.history, [{ rev: 4, action: 'init' }]);
  assert.equal(res.doc.extraFlag, true);
});

test('r7: already-latest v1 document returns migrated:false', () => {
  const latestDoc = {
    schema: 'p1.style_selection.v1',
    version: 1,
    projectId: 'proj_latest',
    scopeId: 'proj_latest',
    rev: 2,
    packs: [],
    history: [],
  };

  const res = runSchemaMigrations(latestDoc, 'p1.style_selection.v1');
  assert.equal(res.ok, true);
  assert.equal(res.migrated, false);
  assert.equal(res.fromVersion, 1);
  assert.equal(res.toVersion, 1);
  assert.equal(res.error, null);
  assert.deepEqual(res.doc, latestDoc);
});

test('r7: unknown schema returns explicit unknown_schema error', () => {
  const doc = { schema: 'p1.does_not_exist.v1', version: 0, keep: 1 };
  const res = runSchemaMigrations(doc, 'p1.does_not_exist.v1');
  assert.equal(res.ok, false);
  assert.equal(res.migrated, false);
  assert.equal(res.fromVersion, null);
  assert.equal(res.toVersion, null);
  assert.equal(res.error, 'unknown_schema');
  assert.equal(res.doc, doc);
});
