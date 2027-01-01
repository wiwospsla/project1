import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCHEMA_CONTRACTS,
  normalizeContractVersion,
  runSchemaMigrations,
} from '../src/core/contract_registry.mjs';
import {
  VERSION_UNSUPPORTED_CODE,
  normalizePreferenceSchemaVersion,
} from '../src/core/style_legacy_migration.mjs';

test('normalizePreferenceSchemaVersion accepts 1.0.0 and integer 1 identically', () => {
  const fromStr = normalizePreferenceSchemaVersion('1.0.0');
  const fromInt = normalizePreferenceSchemaVersion(1);
  assert.equal(fromStr, 1);
  assert.equal(fromInt, 1);
  assert.equal(fromStr, fromInt);
});

test('normalizePreferenceSchemaVersion rejects invalid versions with VERSION_UNSUPPORTED', () => {
  for (const invalid of [null, '', 'abc', 2]) {
    assert.deepEqual(normalizePreferenceSchemaVersion(invalid), {
      ok: false,
      code: VERSION_UNSUPPORTED_CODE,
    });
  }
});

test('normalizeContractVersion parses semver/v-prefixed versions and rejects invalid strings', () => {
  assert.equal(normalizeContractVersion('1.0.0'), 1);
  assert.equal(normalizeContractVersion('v1'), 1);
  assert.equal(normalizeContractVersion('abc'), null);
});

test('runSchemaMigrations normalizes parseable string version and rejects unparseable string', () => {
  const validDoc = { schema: 'p1.style_pack.v1', version: '1.0.0', id: 'test.pack' };
  const okRes = runSchemaMigrations(validDoc, 'p1.style_pack.v1', []);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.fromVersion, 1);
  assert.equal(okRes.migrated, false);
  assert.equal(okRes.error, null);

  const invalidDoc = { schema: 'p1.style_pack.v1', version: 'abc', id: 'test.pack' };
  const errRes = runSchemaMigrations(invalidDoc, 'p1.style_pack.v1', []);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, 'version_missing');
});

test('p1.author_preference.v1 is currently absent from SCHEMA_CONTRACTS', () => {
  const found = SCHEMA_CONTRACTS.some((entry) => entry.schema === 'p1.author_preference.v1');
  assert.equal(found, false);
});
