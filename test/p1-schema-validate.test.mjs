// test/p1-schema-validate.test.mjs - Tests for vendored ajv schema validation layer.
// Zero network, zero package.json deps, <= 140 cols per line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  SCHEMA_VALIDATION_CODE,
  UNKNOWN_SCHEMA_CODE,
  getSchema,
  isSchemaValidatorReady,
  listSchemas,
  resetSchemaValidator,
  validateWithSchema,
} from '../src/core/schema_validate.mjs';
import {
  PACK_KIND_OC,
  PACK_KIND_PUBLIC_WORK,
  PACK_MANIFEST_SCHEMA,
  PACK_VERSION,
  validatePackManifest,
} from '../src/core/backup_pack.mjs';
import {
  BUILTIN_PLUGINS,
  createPluginRegistry,
  registerCustomPlugin,
} from '../src/core/plugin_host.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function makeValidPackManifest(overrides = {}) {
  return {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_OC,
    packVersion: PACK_VERSION,
    createdAt: '2025-05-01T08:00:00.000Z',
    generator: 'p1 1.0',
    entryCount: 1,
    sourceSchema: 'p1.oc_core_capsule.v1',
    entries: [
      {
        path: 'entries/oc/lynette.json',
        bytes: 42,
        sha256: sha256('lynette'),
      },
    ],
    ...overrides,
  };
}

function makeValidPublicPackManifest() {
  return {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: PACK_VERSION,
    createdAt: '2025-05-01T08:00:00.000Z',
    generator: 'p1 1.0',
    entryCount: 1,
    sourceSchema: 'p1.public_share.v1',
    entries: [
      {
        path: 'entries/work.json',
        bytes: 128,
        sha256: sha256('work'),
      },
    ],
  };
}

test('ajv validator initializes lazily and exposes registered schemas', () => {
  resetSchemaValidator();
  assert.equal(isSchemaValidatorReady(), true);
  const kinds = listSchemas();
  assert.deepEqual(
    kinds,
    ['pack', 'plugin_manifest', 'patch_undo_group', 'video_export_plan'],
  );
  assert.ok(getSchema('pack'));
  assert.ok(getSchema('plugin_manifest'));
  assert.ok(getSchema('patch_undo_group'));
  assert.ok(getSchema('video_export_plan'));
  assert.equal(getSchema('does_not_exist'), null);
});

test('valid pack, plugin_manifest, patch_undo_group, and video_export_plan pass', () => {
  resetSchemaValidator();
  assert.deepEqual(validateWithSchema('pack', makeValidPackManifest()), { ok: true });
  assert.deepEqual(validateWithSchema('pack', makeValidPublicPackManifest()), { ok: true });

  for (const builtin of BUILTIN_PLUGINS) {
    assert.deepEqual(validateWithSchema('plugin_manifest', builtin), { ok: true });
  }

  const patchGroup = {
    schema: 'p1.patch_undo.v1',
    groupId: 'pg_1',
    label: 'move actor',
    commandId: 'cmd_1',
    at: '2025-05-01T08:00:00.000Z',
    domains: ['actors'],
    status: 'applied',
    patches: [{ op: 'replace', path: '/actors/a1/name', value: 'Lynette' }],
    inverse: [{ op: 'replace', path: '/actors/a1/name', value: 'Anon' }],
    beforeKeys: ['actors'],
  };
  assert.deepEqual(validateWithSchema('patch_undo_group', patchGroup), { ok: true });

  const exportPlan = {
    schema: 'p1.video_export_plan.v1',
    planId: 'vexp_0123456789abcdef',
    container: 'mp4',
    mime: 'video/mp4',
    fps: 24,
    width: 640,
    height: 368,
    shotCount: 2,
    frameCount: 48,
    durationMs: 2000,
    durationSec: 2,
    title: 'demo',
    filename: 'demo.mp4',
    codec: 'vp09.00.10.08',
    muxerCodec: 'vp9',
    studioRev: 1,
  };
  assert.deepEqual(validateWithSchema('video_export_plan', exportPlan), { ok: true });
});

test('invalid pack manifests are rejected with readable SCHEMA_INVALID errors', () => {
  resetSchemaValidator();

  // 1) Missing required field (createdAt)
  const missing = makeValidPackManifest();
  delete missing.createdAt;
  const rMissing = validateWithSchema('pack', missing);
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.code, SCHEMA_VALIDATION_CODE);
  assert.equal(rMissing.kind, 'pack');
  assert.equal(rMissing.errors[0].instancePath, '');
  assert.equal(rMissing.errors[0].keyword, 'required');
  assert.equal(rMissing.errors[0].message, "must have required property 'createdAt'");
  assert.ok(rMissing.summary.length <= 120);

  // 2) Wrong type (entryCount as string)
  const badType = makeValidPackManifest({ entryCount: '1' });
  const rType = validateWithSchema('pack', badType);
  assert.equal(rType.ok, false);
  assert.equal(rType.code, SCHEMA_VALIDATION_CODE);
  assert.equal(rType.errors[0].instancePath, '/entryCount');
  assert.equal(rType.errors[0].keyword, 'type');
  assert.equal(rType.errors[0].message, 'must be integer');

  // 3) Invalid enum value (kind)
  const badEnum = makeValidPackManifest({ kind: 'unknown_pack' });
  const rEnum = validateWithSchema('pack', badEnum);
  assert.equal(rEnum.ok, false);
  assert.equal(rEnum.code, SCHEMA_VALIDATION_CODE);
  assert.equal(rEnum.errors[0].instancePath, '/kind');
  assert.equal(rEnum.errors[0].keyword, 'enum');
  assert.equal(rEnum.errors[0].message, 'must be equal to one of the allowed values');
});

test('unknown schema kind returns UNKNOWN_SCHEMA', () => {
  resetSchemaValidator();
  assert.deepEqual(validateWithSchema('nope_kind', {}), {
    ok: false,
    code: UNKNOWN_SCHEMA_CODE,
    kind: 'nope_kind',
  });
});

test('backup_pack validatePackManifest surfaces schemaCode and errors on bad entry shape', () => {
  resetSchemaValidator();
  const badManifest = makeValidPackManifest({
    entries: [{ path: 'entries/oc/a.json', bytes: 'not-a-number', sha256: sha256('a') }],
  });
  const res = validatePackManifest(badManifest);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_MANIFEST');
  assert.equal(res.schemaCode, SCHEMA_VALIDATION_CODE);
  assert.equal(res.errors[0].instancePath, '/entries/0/bytes');
  assert.equal(res.errors[0].message, 'must be number');
});

test('plugin_host registerCustomPlugin rejects invalid manifest and accepts valid one', () => {
  resetSchemaValidator();
  const reg = createPluginRegistry();

  const bad = registerCustomPlugin(reg, {
    id: 'my_plugin',
    version: 'not-semver',
    hooks: ['onTick'],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, SCHEMA_VALIDATION_CODE);
  assert.equal(bad.errors[0].instancePath, '/version');
  assert.equal(bad.errors[0].keyword, 'pattern');

  const ok = registerCustomPlugin(reg, {
    id: 'my_plugin',
    name: 'Test Plugin',
    version: '1.2.3',
    hooks: ['onTick'],
    commands: [{ id: 'ping', label: 'Ping' }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.id, 'my_plugin');
});

test('degraded mode never throws and does not reject valid data', () => {
  // Option-level null injection
  const optRes = validateWithSchema('pack', makeValidPackManifest(), { ajv: null });
  assert.equal(optRes.ok, true);
  assert.equal(optRes.degraded, true);
  assert.equal(typeof optRes.reason, 'string');

  // Module-level reset to disabled
  try {
    resetSchemaValidator(null);
    assert.equal(isSchemaValidatorReady(), false);
    const packRes = validateWithSchema('pack', makeValidPackManifest());
    assert.equal(packRes.ok, true);
    assert.equal(packRes.degraded, true);

    const manifestRes = validatePackManifest(makeValidPackManifest());
    assert.equal(manifestRes.ok, true);

    const reg = createPluginRegistry();
    const pluginRes = registerCustomPlugin(reg, { id: 'degraded_ok', version: 'bad' });
    assert.equal(pluginRes.ok, true);
  } finally {
    resetSchemaValidator();
  }
  assert.equal(isSchemaValidatorReady(), true);
});

test('modified and added source/test files keep lines <= 140 cols and package.json stays empty', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});

  for (const rel of [
    'src/core/schema_validate.mjs',
    'src/core/backup_pack.mjs',
    'src/core/plugin_host.mjs',
    'test/p1-schema-validate.test.mjs',
  ]) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
});
