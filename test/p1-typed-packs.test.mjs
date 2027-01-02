// test/p1-typed-packs.test.mjs - Tests for R10 Phase 4 typed project packages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { FULL_BACKUP_PORTABLE_SCHEMA, PUBLIC_EXPORT_SCHEMA } from '../src/core/full_backup.mjs';
import {
  PACK_CURRENT_MANIFEST_VERSION,
  PACK_EXT,
  PACK_KIND_BOARD,
  PACK_KIND_LIFE,
  PACK_KIND_OC,
  PACK_KIND_PRIVATE_FULL,
  PACK_KIND_PUBLIC_WORK,
  PACK_KIND_STORY,
  PACK_KIND_STYLE,
  PACK_MANIFEST_SCHEMA,
  PACK_TYPES,
  PACK_VERSION,
  buildPackEntries,
  expectedSourceSchemaForKind,
  migratePackManifest,
  packExtForKind,
  packKindForExt,
  packToZip,
  packTypeForKind,
  unpackZip,
  validatePackKind,
  validatePackManifest,
} from '../src/core/backup_pack.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const FFLATE_PATH = join(ROOT, 'src/ui/static/vendor/fflate/fflate.min.js');
const LINE_SPLIT = new RegExp('\\r?\\n');

function loadFflateForTest() {
  const code = readFileSync(FFLATE_PATH, 'utf8');
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint16Array,
    Int32Array,
    Date,
    Math,
    Array,
    Object,
    Error,
    String,
    Number,
    ArrayBuffer,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'fflate.min.js' });
  return mod.exports;
}

const fflate = loadFflateForTest();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const TYPED_FIXTURES = [
  {
    kind: PACK_KIND_OC,
    ext: '.p1oc',
    sourceSchema: 'p1.oc_core_capsule.v1',
    entries: [
      {
        path: 'entries/oc/lynette.json',
        payload: { id: 'oc_lynette', name: '琳妮特', traits: ['冷静', '敏捷'], version: 1 },
      },
      {
        path: 'entries/assets/lynette_card.bin',
        bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22]),
      },
    ],
    badPrefixPath: 'entries/story/wrong_domain.json',
  },
  {
    kind: PACK_KIND_LIFE,
    ext: '.p1life',
    sourceSchema: 'p1.txt_draft.v1',
    entries: [
      {
        path: 'entries/life/2025-05-01.json',
        payload: { draftId: 'life_001', title: '风花节晨间散步', mood: 'calm', paragraphs: ['广场起风。'] },
      },
    ],
    badPrefixPath: 'entries/oc/wrong_domain.json',
  },
  {
    kind: PACK_KIND_STYLE,
    ext: '.p1style',
    sourceSchema: 'p1.style_pack.v1',
    entries: [
      {
        path: 'entries/style/warm_echo.json',
        payload: { id: 'style_warm_echo', label: '温润回声', tokens: { pacing: 'measured', tone: 'gentle' } },
      },
    ],
    badPrefixPath: 'entries/board/wrong_domain.json',
  },
  {
    kind: PACK_KIND_STORY,
    ext: '.p1story',
    sourceSchema: 'p1.story_cube.v1',
    entries: [
      {
        path: 'entries/story/cube_01.json',
        payload: { cubeId: 'cube_01', chapter: '序章', beats: ['相遇', '试探', '同行'] },
      },
      {
        path: 'entries/story/branch_a.json',
        payload: { branchId: 'br_a', target: 'cube_02', condition: 'trust>=2' },
      },
    ],
    badPrefixPath: 'entries/life/wrong_domain.json',
  },
  {
    kind: PACK_KIND_BOARD,
    ext: '.p1board',
    sourceSchema: 'p1.live_stage_ui.v1',
    entries: [
      {
        path: 'entries/board/main_stage.json',
        payload: { boardId: 'board_main', layout: 'split', widgets: ['timeline', 'stage', 'notes'] },
      },
    ],
    badPrefixPath: 'entries/style/wrong_domain.json',
  },
];

function materializeEntries(fixture) {
  return fixture.entries.map((item) => {
    const bytes = item.bytes
      ? new Uint8Array(item.bytes)
      : new Uint8Array(Buffer.from(JSON.stringify(item.payload), 'utf8'));
    return { path: item.path, bytes, payload: item.payload ?? null };
  });
}

async function startTempServer(dir) {
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app_config.json'),
    dataPath: join(dir, 'data', 'user_data.json'),
    dbPath: join(dir, 'data', 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    lifeTestInterval: 0,
  });
  const { port } = await srv.start(0, '127.0.0.1');
  return { srv, base: `http://127.0.0.1:${port}` };
}

test('PACK_TYPES metadata, extension mapping, and validatePackKind stay consistent', () => {
  assert.equal(Object.isFrozen(PACK_TYPES), true);
  for (const f of TYPED_FIXTURES) {
    assert.equal(packExtForKind(f.kind), f.ext);
    assert.equal(packKindForExt(f.ext), f.kind);
    assert.equal(packKindForExt(f.ext.toUpperCase()), f.kind);
    assert.equal(expectedSourceSchemaForKind(f.kind), f.sourceSchema);
    assert.equal(packTypeForKind(f.kind).ext, f.ext);
    assert.deepEqual(validatePackKind(f.kind), { ok: true, code: 'OK', ext: f.ext });
  }
  assert.equal(packExtForKind(PACK_KIND_PUBLIC_WORK), PACK_EXT);
  assert.equal(packExtForKind(PACK_KIND_PRIVATE_FULL), PACK_EXT);
  assert.equal(expectedSourceSchemaForKind(PACK_KIND_PUBLIC_WORK), PUBLIC_EXPORT_SCHEMA);
  assert.equal(expectedSourceSchemaForKind(PACK_KIND_PRIVATE_FULL), FULL_BACKUP_PORTABLE_SCHEMA);
  assert.deepEqual(validatePackKind('unknown_kind'), { ok: false, code: 'UNKNOWN_PACK_KIND', ext: null });
  assert.equal(packKindForExt('.unknown'), null);
});

test('Hard acceptance 1: all 5 typed packs roundtrip verbatim with matching SHA256', () => {
  for (const f of TYPED_FIXTURES) {
    const sourceEntries = materializeEntries(f);
    const built = buildPackEntries({
      kind: f.kind,
      createdAt: '2025-06-01T00:00:00.000Z',
      generator: 'p1 typed-test',
    }, sourceEntries);
    assert.equal(built.ok, true, `${f.kind} buildPackEntries failed: ${built.error}`);

    const packed = packToZip(fflate, {
      kind: f.kind,
      createdAt: '2025-06-01T00:00:00.000Z',
      generator: 'p1 typed-test',
    }, sourceEntries, { expectedKind: f.kind });
    assert.equal(packed.ok, true, `${f.kind} packToZip failed: ${packed.error}`);

    const unpacked = unpackZip(fflate, packed.bytes, { expectedKind: f.kind });
    assert.equal(unpacked.ok, true, `${f.kind} unpackZip failed: ${unpacked.error}`);
    assert.equal(unpacked.manifest.kind, f.kind);
    assert.equal(unpacked.manifest.sourceSchema, f.sourceSchema);

    const exportedSorted = built.entries
      .map((e) => ({ path: e.path, sha256: e.sha256, bytes: Array.from(e.bytes) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const importedSorted = unpacked.entries
      .map((e) => ({ path: e.path, sha256: e.sha256, bytes: Array.from(e.bytes) }))
      .sort((a, b) => a.path.localeCompare(b.path));

    assert.deepEqual(structuredClone(importedSorted), structuredClone(exportedSorted), `${f.kind} entries mismatch`);
    for (const src of sourceEntries) {
      const hit = unpacked.entries.find((e) => e.path === src.path);
      assert.ok(hit, `${f.kind} missing ${src.path}`);
      assert.equal(hit.sha256, sha256(src.bytes), `${f.kind} sha256 mismatch for ${src.path}`);
      assert.equal(sha256(hit.bytes), sha256(src.bytes), `${f.kind} bytes sha256 mismatch for ${src.path}`);
      if (src.payload) {
        assert.deepEqual(JSON.parse(Buffer.from(hit.bytes).toString('utf8')), src.payload);
      }
    }
  }
});

test('Hard acceptance 2: typed packs reject db/, out-of-allowlist, and secret entries', () => {
  for (const f of TYPED_FIXTURES) {
    const dbBuild = buildPackEntries({
      kind: f.kind,
      createdAt: '2025-06-01T00:00:00.000Z',
    }, [{ path: 'entries/db/secret.sqlite', bytes: Buffer.from('sqlite') }]);
    assert.equal(dbBuild.ok, false, `${f.kind} should reject entries/db/secret.sqlite`);
    assert.equal(dbBuild.code, 'ENTRY_NOT_IN_ALLOWLIST');

    const crossBuild = buildPackEntries({
      kind: f.kind,
      createdAt: '2025-06-01T00:00:00.000Z',
    }, [{ path: f.badPrefixPath, bytes: Buffer.from('{"ok":true}') }]);
    assert.equal(crossBuild.ok, false, `${f.kind} should reject ${f.badPrefixPath}`);
    assert.equal(crossBuild.code, 'ENTRY_NOT_IN_ALLOWLIST');

    const allowPrefix = packTypeForKind(f.kind).allowedPrefixes[0];
    const secretEntryPath = `${allowPrefix}leak.json`;
    const secretBytes = Buffer.from(JSON.stringify({ apiKey: 'sk-1234567890abcdef' }), 'utf8');
    const secretBuild = buildPackEntries({
      kind: f.kind,
      createdAt: '2025-06-01T00:00:00.000Z',
    }, [{ path: secretEntryPath, bytes: secretBytes }]);
    assert.equal(secretBuild.ok, false, `${f.kind} should reject secret key`);
    assert.equal(secretBuild.code, 'SECRET_DETECTED');

    // Crafted ZIP bypassing buildPackEntries must still be rejected by unpackZip.
    const craftedDb = fflate.strToU8('fake-sqlite');
    const craftedManifest = {
      schema: PACK_MANIFEST_SCHEMA,
      kind: f.kind,
      packVersion: PACK_VERSION,
      createdAt: '2025-06-01T00:00:00.000Z',
      generator: 'attacker',
      entryCount: 1,
      entries: [{ path: 'entries/db/secret.sqlite', bytes: craftedDb.byteLength, sha256: sha256(craftedDb) }],
      sourceSchema: f.sourceSchema,
    };
    const craftedZip = fflate.zipSync({
      'manifest.json': fflate.strToU8(JSON.stringify(craftedManifest)),
      'entries/db/secret.sqlite': craftedDb,
    }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
    const unpackDb = unpackZip(fflate, craftedZip, { expectedKind: f.kind });
    assert.equal(unpackDb.ok, false);
    assert.equal(unpackDb.code, 'ENTRY_NOT_IN_ALLOWLIST');

    const craftedSecret = fflate.strToU8(JSON.stringify({ apiKey: 'sk-1234567890abcdef' }));
    const secretManifest = {
      schema: PACK_MANIFEST_SCHEMA,
      kind: f.kind,
      packVersion: PACK_VERSION,
      createdAt: '2025-06-01T00:00:00.000Z',
      generator: 'attacker',
      entryCount: 1,
      entries: [{ path: secretEntryPath, bytes: craftedSecret.byteLength, sha256: sha256(craftedSecret) }],
      sourceSchema: f.sourceSchema,
    };
    const secretZip = fflate.zipSync({
      'manifest.json': fflate.strToU8(JSON.stringify(secretManifest)),
      [secretEntryPath]: craftedSecret,
    }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
    const unpackSecret = unpackZip(fflate, secretZip, { expectedKind: f.kind });
    assert.equal(unpackSecret.ok, false);
    assert.equal(unpackSecret.code, 'SECRET_DETECTED');
  }
});

test('Hard acceptance 3: legacy .p1pack manifest migrates without losing any fields', () => {
  const legacyPublic = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: PACK_VERSION,
    createdAt: '2025-04-01T08:00:00.000Z',
    generator: 'p1 0.9',
    entryCount: 1,
    entries: [{ path: 'entries/work.json', bytes: 12, sha256: sha256(Buffer.from('{"ok":true}\n')) }],
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
    customAuthor: 'alice',
    customNested: { tags: ['mondstadt', 'legacy'], revision: 7 },
  };
  const snapshot = structuredClone(legacyPublic);
  const migrated = migratePackManifest(legacyPublic);
  assert.equal(migrated.ok, true, migrated.error);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.fromVersion, '1.0.0');
  assert.equal(migrated.toVersion, PACK_CURRENT_MANIFEST_VERSION);
  assert.equal(migrated.manifest.version, PACK_CURRENT_MANIFEST_VERSION);
  for (const [k, v] of Object.entries(snapshot)) {
    assert.deepEqual(migrated.manifest[k], v, `field ${k} changed during migration`);
  }

  // Migrating an already-current manifest is a no-op with migrated: false.
  const again = migratePackManifest(migrated.manifest);
  assert.equal(again.ok, true);
  assert.equal(again.migrated, false);
  assert.equal(again.fromVersion, PACK_CURRENT_MANIFEST_VERSION);
  assert.equal(again.toVersion, PACK_CURRENT_MANIFEST_VERSION);

  // Legacy private_full also preserves custom fields.
  const legacyPrivate = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PRIVATE_FULL,
    packVersion: 1,
    createdAt: '2025-03-01T00:00:00.000Z',
    generator: 'p1 0.8',
    entryCount: 0,
    entries: [],
    sourceSchema: FULL_BACKUP_PORTABLE_SCHEMA,
    customFlag: true,
  };
  const privMig = migratePackManifest(legacyPrivate);
  assert.equal(privMig.ok, true);
  assert.equal(privMig.migrated, true);
  assert.equal(privMig.manifest.customFlag, true);
  assert.equal(privMig.manifest.formatExt, PACK_EXT);

  // Unknown major version must be rejected.
  const futureMajor = migratePackManifest({ ...legacyPublic, version: '2.0.0', packVersion: 2 });
  assert.equal(futureMajor.ok, false);
  assert.equal(futureMajor.code, 'UNSUPPORTED_PACK_VERSION');
});

test('Strong kind validation rejects mismatched expectedKind with PACK_KIND_MISMATCH', () => {
  const ocFixture = TYPED_FIXTURES.find((f) => f.kind === PACK_KIND_OC);
  const ocEntries = materializeEntries(ocFixture);
  const packed = packToZip(fflate, {
    kind: PACK_KIND_OC,
    createdAt: '2025-06-01T00:00:00.000Z',
    generator: 'p1 test',
  }, ocEntries, { expectedKind: PACK_KIND_OC });
  assert.equal(packed.ok, true);

  const mismatch = unpackZip(fflate, packed.bytes, { expectedKind: PACK_KIND_BOARD });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'PACK_KIND_MISMATCH');

  const manifestMismatch = validatePackManifest(packed.manifest, { expectedKind: PACK_KIND_BOARD });
  assert.equal(manifestMismatch.ok, false);
  assert.equal(manifestMismatch.code, 'PACK_KIND_MISMATCH');
});

test('ops_routes typed-pack export-zip and import-zip enforce kind and preserve legacy .p1pack', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r10-typed-'));
  const { srv, base } = await startTempServer(dir);
  try {
    // Unknown kind -> 400 UNKNOWN_PACK_KIND.
    const badExport = await fetch(`${base}/api/ops/typed-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'unknown_pack', entries: [] }),
    });
    assert.equal(badExport.status, 400);
    assert.equal((await badExport.json()).code, 'UNKNOWN_PACK_KIND');

    // Valid oc_pack export-zip.
    const exportRes = await fetch(`${base}/api/ops/typed-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: PACK_KIND_OC,
        name: 'lynette_oc',
        manifest: { title: 'Lynette', createdAt: '2025-06-01T00:00:00.000Z' },
        entries: [{ path: 'entries/oc/lynette.json', data: { id: 'oc_lynette', name: '琳妮特' } }],
      }),
    });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.headers.get('x-p1-pack-kind'), PACK_KIND_OC);
    assert.equal(exportRes.headers.get('x-p1-pack-ext'), '.p1oc');
    const ocZipBytes = new Uint8Array(await exportRes.arrayBuffer());

    // Wrong expectedKind -> 400 PACK_KIND_MISMATCH.
    const badImport = await fetch(`${base}/api/ops/typed-pack/import-zip?expectedKind=${PACK_KIND_BOARD}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: ocZipBytes,
    });
    assert.equal(badImport.status, 400);
    assert.equal((await badImport.json()).code, 'PACK_KIND_MISMATCH');

    // Matching expectedKind via JSON body -> 200 OK.
    const okImport = await fetch(`${base}/api/ops/typed-pack/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedKind: PACK_KIND_OC,
        zipBase64: Buffer.from(ocZipBytes).toString('base64'),
      }),
    });
    const okJson = await okImport.json();
    assert.equal(okImport.status, 200);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.kind, PACK_KIND_OC);
    assert.equal(okJson.ext, '.p1oc');
    assert.equal(okJson.migration.migrated, true);
    assert.equal(okJson.entries.length, 1);

    // Legacy public_work .p1pack imports cleanly through typed-pack endpoint with migration.
    const legacyWork = Buffer.from(JSON.stringify({ title: '旧版作品' }), 'utf8');
    const legacyPacked = packToZip(fflate, {
      kind: PACK_KIND_PUBLIC_WORK,
      createdAt: '2025-04-01T00:00:00.000Z',
      sourceSchema: PUBLIC_EXPORT_SCHEMA,
    }, [{ path: 'work.json', bytes: legacyWork }]);
    assert.equal(legacyPacked.ok, true);

    const rawLegacy = fflate.unzipSync(legacyPacked.bytes);
    const parsedManifest = JSON.parse(Buffer.from(rawLegacy['manifest.json']).toString('utf8'));
    parsedManifest.customTag = 'keep-me';
    rawLegacy['manifest.json'] = fflate.strToU8(JSON.stringify(parsedManifest));
    const legacyZip = fflate.zipSync(rawLegacy, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });

    const legRes = await fetch(`${base}/api/ops/typed-pack/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: legacyZip,
    });
    const legJson = await legRes.json();
    assert.equal(legRes.status, 200);
    assert.equal(legJson.ok, true);
    assert.equal(legJson.kind, PACK_KIND_PUBLIC_WORK);
    assert.equal(legJson.manifest.customTag, 'keep-me');
    assert.equal(legJson.migration.migrated, true);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Changed files satisfy <= 140 column line width rule', () => {
  const targets = [
    'src/core/backup_pack.mjs',
    'src/ui/routes/ops_routes.mjs',
    'test/p1-typed-packs.test.mjs',
  ];
  for (const rel of targets) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    const tooLong = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].length > 140) tooLong.push(`${rel}:${i + 1} (${lines[i].length})`);
    }
    assert.deepEqual(tooLong, [], `lines exceed 140 columns: ${tooLong.join(', ')}`);
  }
});
