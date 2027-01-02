import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  PACK_KIND_PUBLIC_WORK,
  buildPackEntries,
  packToZip,
  unpackZip,
} from '../src/core/backup_pack.mjs';
import {
  applyPackImport,
  planPackImport,
  readImportedEntry,
} from '../src/core/pack_import.mjs';
import { PUBLIC_EXPORT_SCHEMA } from '../src/core/full_backup.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const FFLATE_PATH = resolve(import.meta.dirname, '../src/ui/static/vendor/fflate/fflate.min.js');

function loadFflate() {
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
  vm.runInContext(code, sandbox, { filename: 'fflate.min.js', timeout: 5000 });
  return mod.exports;
}

test('pack_import: export -> plan -> apply isolated -> byte-for-byte readback', () => {
  const fflate = loadFflate();
  const workBytes = new TextEncoder().encode(JSON.stringify({ title: 'Windblume', chapter: 1 }));
  const assetBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x99]);
  const packed = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'p1 test',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'work.json', bytes: workBytes },
    { path: 'assets/cover.png', bytes: assetBytes },
  ], { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(packed.ok, true);

  const unpacked = unpackZip(fflate, packed.bytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(unpacked.ok, true);

  const bytesByPath = new Map(unpacked.entries.map((e) => [e.path, e.bytes]));
  const planned = planPackImport({
    manifest: unpacked.manifest,
    entries: unpacked.entries.map((e) => ({ path: e.path, bytes: e.sizeBytes, sha256: e.sha256 })),
    bytesByPath,
    targetKind: PACK_KIND_PUBLIC_WORK,
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.entryCount, 2);
  assert.equal(planned.plan.preview.checksumOk, true);
  assert.equal(planned.plan.targetNamespace, `imports/${planned.importId}`);

  // Ensure plan is JSON-serializable and does not embed raw entry contents.
  const planJson = JSON.stringify(planned.plan);
  assert.ok(!planJson.includes('Windblume'));

  // Seed unrelated live key to prove isolated import never touches non-imports/ keys.
  const store = new Map([['rp_kv/unified_studio_state', '{"live":true}']]);
  const applied = applyPackImport(planned.plan, { bytesByPath, store }, { commandId: 'cmd-iso-1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(applied.receipt.action, 'pack_import');
  assert.equal(applied.receipt.isolated, true);
  assert.equal(applied.receipt.commandId, 'cmd-iso-1');
  assert.equal(applied.receipt.planId, planned.plan.planId);

  const backWork = readImportedEntry(store, planned.importId, 'entries/work.json');
  const backAsset = readImportedEntry(store, planned.importId, 'entries/assets/cover.png');
  assert.deepEqual(Buffer.from(backWork), Buffer.from(workBytes));
  assert.deepEqual(Buffer.from(backAsset), Buffer.from(assetBytes));

  assert.equal(store.get('rp_kv/unified_studio_state'), '{"live":true}');
  for (const k of store.keys()) {
    if (k === 'rp_kv/unified_studio_state') continue;
    assert.ok(k.startsWith('imports/'), `unexpected non-isolated key written: ${k}`);
  }

  // Idempotent replay with same commandId.
  const replayed = applyPackImport(planned.plan, { bytesByPath, store }, { commandId: 'cmd-iso-1' });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.importId, planned.importId);
});

test('pack_import: rejects public_work pack containing private or non-allowlisted entry', () => {
  const built = buildPackEntries({
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'p1 test',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'work.json', bytes: new TextEncoder().encode('{"ok":true}') },
  ]);
  assert.equal(built.ok, true);

  const privateBytes = new TextEncoder().encode('{"note":"internal"}');
  const manifestWithPrivate = {
    ...built.manifest,
    entryCount: 2,
    entries: [
      ...built.manifest.entries,
      { path: 'entries/private/secret.json', bytes: privateBytes.byteLength, sha256: '0'.repeat(64) },
    ],
  };
  const rejected = planPackImport({
    manifest: manifestWithPrivate,
    entries: manifestWithPrivate.entries,
    bytesByPath: { 'entries/private/secret.json': privateBytes },
    targetKind: PACK_KIND_PUBLIC_WORK,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'PRIVATE_ENTRY_IN_PUBLIC_PACK');
  assert.ok(Array.isArray(rejected.offenders));
  assert.ok(rejected.offenders.includes('entries/private/secret.json'));

  const badRoot = planPackImport({
    manifest: {
      ...built.manifest,
      entryCount: 2,
      entries: [
        ...built.manifest.entries,
        { path: 'local_settings.json', bytes: 2, sha256: '0'.repeat(64) },
      ],
    },
    targetKind: PACK_KIND_PUBLIC_WORK,
  });
  assert.equal(badRoot.ok, false);
  assert.equal(badRoot.code, 'PRIVATE_ENTRY_IN_PUBLIC_PACK');
  assert.ok(badRoot.offenders.includes('local_settings.json'));
});

test('pack_import: preserves backup_pack validation error code on invalid manifest', () => {
  const bad = planPackImport({ manifest: { schema: 'wrong.schema' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'UNSUPPORTED_SCHEMA');
  assert.deepEqual(STATIC_ASSETS.get('/import'), ['import_wizard.html', 'text/html']);
  assert.deepEqual(STATIC_ASSETS.get('/import_wizard.js'), ['import_wizard.js', 'application/javascript']);
});
