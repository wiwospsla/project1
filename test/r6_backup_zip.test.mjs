// test/r6_backup_zip.test.mjs - Tests for R6 T3 .p1pack ZIP container, boundaries, and routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  FULL_BACKUP_PORTABLE_SCHEMA,
  PUBLIC_EXPORT_SCHEMA,
  findSecretKeysInObject,
  validateArchiveRelPath,
} from '../src/core/full_backup.mjs';
import {
  PACK_KIND_PRIVATE_FULL,
  PACK_KIND_PUBLIC_WORK,
  PACK_MANIFEST_SCHEMA,
  PUBLIC_PACK_ALLOWED_PREFIXES,
  buildPackEntries,
  packToZip,
  unpackZip,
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

async function startTempServer(dir) {
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app_config.json'),
    dataPath: join(dir, 'data', 'user_data.json'),
    dbPath: join(dir, 'data', 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    lifeTestInterval: 0,
  });
  const { port } = await srv.start(0, '127.0.0.1');
  return { srv, base: `http://127.0.0.1:${port}`, dbPath: join(dir, 'data', 'rp_store.sqlite') };
}

test('backup_pack byte-level ZIP roundtrip matches manifest bytes, sha256, and checksums.sha256', () => {
  const workBytes = Buffer.from(JSON.stringify({ title: '风花节', chapters: [1, 2] }), 'utf8');
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const packed = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2025-05-01T00:00:00.000Z',
    generator: 'p1 test',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'work.json', bytes: workBytes },
    { path: 'assets/cover.png', bytes: imgBytes },
  ]);
  assert.equal(packed.ok, true, packed.error);
  assert.ok(packed.bytes instanceof Uint8Array);
  assert.equal(packed.manifest.schema, PACK_MANIFEST_SCHEMA);
  assert.equal(packed.manifest.kind, PACK_KIND_PUBLIC_WORK);
  assert.equal(packed.manifest.sourceSchema, PUBLIC_EXPORT_SCHEMA);
  assert.equal(packed.manifest.entryCount, 2);

  // Verify raw zip structure contains manifest.json, entries/*, checksums.sha256.
  const raw = fflate.unzipSync(packed.bytes);
  assert.ok(Object.hasOwn(raw, 'manifest.json'));
  assert.ok(Object.hasOwn(raw, 'checksums.sha256'));
  assert.ok(Object.hasOwn(raw, 'entries/assets/cover.png'));
  assert.ok(Object.hasOwn(raw, 'entries/work.json'));

  const unpacked = unpackZip(fflate, packed.bytes);
  assert.equal(unpacked.ok, true, unpacked.error);
  assert.equal(unpacked.entries.length, 2);
  const byRel = new Map(unpacked.entries.map((e) => [e.relPath, e]));
  assert.deepEqual(Buffer.from(byRel.get('work.json').bytes), workBytes);
  assert.deepEqual(Buffer.from(byRel.get('assets/cover.png').bytes), imgBytes);
  assert.equal(byRel.get('work.json').sha256, sha256(workBytes));
  assert.equal(byRel.get('assets/cover.png').sha256, sha256(imgBytes));

  const checksumLines = Buffer.from(raw['checksums.sha256']).toString('utf8').trim().split(LINE_SPLIT);
  assert.equal(checksumLines.length, 2);
  for (const mEntry of unpacked.manifest.entries) {
    assert.ok(checksumLines.includes(`${mEntry.sha256}  ${mEntry.path}`));
  }
});

test('public_work forbids db/ prefix entries and detects secrets in JSON', () => {
  const dbRes = buildPackEntries({
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2025-05-01T00:00:00.000Z',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'db/rp_store.sqlite', bytes: Buffer.from('sqlite') },
  ]);
  assert.equal(dbRes.ok, false);
  assert.equal(dbRes.code, 'FORBIDDEN_PUBLIC_ENTRY');

  const privRes = buildPackEntries({
    kind: PACK_KIND_PRIVATE_FULL,
    createdAt: '2025-05-01T00:00:00.000Z',
    sourceSchema: FULL_BACKUP_PORTABLE_SCHEMA,
  }, [
    { path: 'db/rp_store.sqlite', bytes: Buffer.from('sqlite') },
  ]);
  assert.equal(privRes.ok, true);

  const secretRes = buildPackEntries({
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2025-05-01T00:00:00.000Z',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'work.json', bytes: Buffer.from(JSON.stringify({ apiKey: 'sk-1234567890abcdef' }), 'utf8') },
  ]);
  assert.equal(secretRes.ok, false);
  assert.equal(secretRes.code, 'SECRET_DETECTED');
});

test('unpackZip rejects manually injected ../../evil with validateArchiveRelPath error code', () => {
  const evilPath = '../../evil';
  const expected = validateArchiveRelPath(evilPath);
  assert.equal(expected.ok, false);

  const cleanManifest = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: 1,
    createdAt: '2025-05-01T00:00:00.000Z',
    generator: 'p1 test',
    entryCount: 0,
    entries: [],
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  };
  const crafted = fflate.zipSync({
    'manifest.json': fflate.strToU8(JSON.stringify(cleanManifest)),
    [`entries/${evilPath}`]: fflate.strToU8('pwned'),
  }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });

  const res = unpackZip(fflate, crafted);
  assert.equal(res.ok, false);
  assert.equal(res.code, expected.code);
});

test('unpackZip rejects tampered entry bytes and public_work with db/ entry inside zip', () => {
  const payload = Buffer.from('hello world', 'utf8');
  const packed = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2025-05-01T00:00:00.000Z',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'work/note.txt', bytes: payload },
  ]);
  assert.equal(packed.ok, true);

  const raw = fflate.unzipSync(packed.bytes);
  raw['entries/work/note.txt'] = fflate.strToU8('hello worlX');
  const tampered = fflate.zipSync(raw, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
  const tRes = unpackZip(fflate, tampered);
  assert.equal(tRes.ok, false);
  assert.equal(tRes.code, 'HASH_MISMATCH');

  const dbPayload = fflate.strToU8('fake-sqlite');
  const dbManifest = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: 1,
    createdAt: '2025-05-01T00:00:00.000Z',
    generator: 'p1 test',
    entryCount: 1,
    entries: [{ path: 'entries/db/rp_store.sqlite', bytes: dbPayload.byteLength, sha256: sha256(dbPayload) }],
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  };
  const dbZip = fflate.zipSync({
    'manifest.json': fflate.strToU8(JSON.stringify(dbManifest)),
    'entries/db/rp_store.sqlite': dbPayload,
  }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
  const dbRes = unpackZip(fflate, dbZip);
  assert.equal(dbRes.ok, false);
  assert.equal(dbRes.code, 'FORBIDDEN_PUBLIC_ENTRY');
});

test('ops_routes ZIP endpoints: public/private separation, secret refusal, and 503 gate on POST while GET still works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r6-zip-'));
  const { srv, base, dbPath } = await startTempServer(dir);
  try {
    // 1. Create a real private full backup via existing API.
    const createRes = await fetch(`${base}/api/ops/full-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'ziptest' }),
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 200);
    assert.equal(created.ok, true);
    const backupId = created.backupId;

    // 2. Download private full backup as ZIP (.p1pack).
    const dlRes = await fetch(`${base}/api/ops/full-backup/download-zip?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-p1-pack-kind'), PACK_KIND_PRIVATE_FULL);
    assert.equal(dlRes.headers.get('x-p1-source-schema'), FULL_BACKUP_PORTABLE_SCHEMA);
    const privZipBytes = new Uint8Array(await dlRes.arrayBuffer());
    const privUnpacked = unpackZip(fflate, privZipBytes);
    assert.equal(privUnpacked.ok, true, privUnpacked.error);
    assert.ok(privUnpacked.entries.some((e) => e.relPath.startsWith('db/')));

    // 3. Export public work ZIP: zero db/ entries and zero secrets across all JSON entries.
    const pubRes = await fetch(`${base}/api/ops/public-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'demo_work',
        createdAt: '2025-05-01T00:00:00.000Z',
        work: { title: 'Demo Story', caption: '风吹过风车广场。' },
        assets: [{ path: 'assets/note.txt', content: 'scene-note' }],
      }),
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.headers.get('x-p1-pack-kind'), PACK_KIND_PUBLIC_WORK);
    assert.equal(pubRes.headers.get('x-p1-source-schema'), PUBLIC_EXPORT_SCHEMA);
    const pubZipBytes = new Uint8Array(await pubRes.arrayBuffer());
    const pubUnpacked = unpackZip(fflate, pubZipBytes);
    assert.equal(pubUnpacked.ok, true, pubUnpacked.error);
    assert.equal(pubUnpacked.entries.filter((e) => e.relPath.startsWith('db/')).length, 0);
    assert.deepEqual(findSecretKeysInObject(pubUnpacked.manifest), []);
    for (const e of pubUnpacked.entries) {
      if (e.relPath.endsWith('.json')) {
        const obj = JSON.parse(Buffer.from(e.bytes).toString('utf8'));
        assert.deepEqual(findSecretKeysInObject(obj), []);
      }
    }

    // 4. Secret in public export is refused (not silently redacted).
    const secretPubRes = await fetch(`${base}/api/ops/public-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        work: { title: 'Leak', apiKey: 'sk-1234567890abcdef' },
      }),
    });
    const secretPub = await secretPubRes.json();
    assert.equal(secretPubRes.status, 400);
    assert.equal(secretPub.code, 'SECRET_DETECTED');

    // 5. Public pack cannot be imported into private backup endpoint.
    const crossRes = await fetch(`${base}/api/ops/full-backup/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: pubZipBytes,
    });
    const cross = await crossRes.json();
    assert.equal(crossRes.status, 400);
    assert.equal(cross.code, 'NOT_A_FULL_BACKUP');

    // 6. Disable backup provider -> POST ZIP endpoints return 503 PROVIDER_DISABLED while GET download still works.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
        'backup_module_provider_state',
        JSON.stringify({ enabled: false, mode: 'disabled', reason: 'test_disabled' }),
      );
    } finally {
      db.close();
    }

    const blockedImport = await fetch(`${base}/api/ops/full-backup/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: privZipBytes,
    });
    const blockedImportJson = await blockedImport.json();
    assert.equal(blockedImport.status, 503);
    assert.equal(blockedImportJson.code, 'PROVIDER_DISABLED');

    const blockedPublic = await fetch(`${base}/api/ops/public-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ work: { title: 'Blocked' } }),
    });
    const blockedPublicJson = await blockedPublic.json();
    assert.equal(blockedPublic.status, 503);
    assert.equal(blockedPublicJson.code, 'PROVIDER_DISABLED');

    const stillGetZip = await fetch(`${base}/api/ops/full-backup/download-zip?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(stillGetZip.status, 200);
    const stillGetEnvelope = await fetch(`${base}/api/ops/full-backup/download?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(stillGetEnvelope.status, 200);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('public_work allowlist rejects non-allowlisted entries with ENTRY_NOT_IN_PUBLIC_ALLOWLIST', () => {
  assert.ok(PUBLIC_PACK_ALLOWED_PREFIXES.includes('entries/assets/'));
  assert.ok(PUBLIC_PACK_ALLOWED_PREFIXES.includes('entries/work/'));
  assert.ok(PUBLIC_PACK_ALLOWED_PREFIXES.includes('manifest.json'));
  assert.ok(PUBLIC_PACK_ALLOWED_PREFIXES.includes('checksums.sha256'));

  // buildPackEntries rejects entries outside allowlist.
  const buildRes = buildPackEntries({
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2025-05-01T00:00:00.000Z',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [
    { path: 'entries/private/secret.json', bytes: Buffer.from(JSON.stringify({ note: 'hidden' }), 'utf8') },
  ]);
  assert.equal(buildRes.ok, false);
  assert.equal(buildRes.code, 'ENTRY_NOT_IN_PUBLIC_ALLOWLIST');

  // unpackZip rejects manifest-declared entry outside allowlist.
  const secretBytes = fflate.strToU8(JSON.stringify({ note: 'hidden' }));
  const craftedManifest = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: 1,
    createdAt: '2025-05-01T00:00:00.000Z',
    generator: 'p1 test',
    entryCount: 1,
    entries: [{ path: 'entries/private/secret.json', bytes: secretBytes.byteLength, sha256: sha256(secretBytes) }],
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  };
  const craftedZip = fflate.zipSync({
    'manifest.json': fflate.strToU8(JSON.stringify(craftedManifest)),
    'entries/private/secret.json': secretBytes,
  }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
  const unpackRes = unpackZip(fflate, craftedZip, { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(unpackRes.ok, false);
  assert.equal(unpackRes.code, 'ENTRY_NOT_IN_PUBLIC_ALLOWLIST');

  // unpackZip rejects private_full package forged as public_work on public endpoint.
  const dbBytes = fflate.strToU8('fake-sqlite');
  const forgedZip = fflate.zipSync({
    'manifest.json': fflate.strToU8(JSON.stringify({
      schema: PACK_MANIFEST_SCHEMA,
      kind: PACK_KIND_PUBLIC_WORK,
      packVersion: 1,
      createdAt: '2025-05-01T00:00:00.000Z',
      generator: 'p1 test',
      entryCount: 1,
      entries: [{ path: 'entries/db/rp_store.sqlite', bytes: dbBytes.byteLength, sha256: sha256(dbBytes) }],
      sourceSchema: FULL_BACKUP_PORTABLE_SCHEMA,
    })),
    'entries/db/rp_store.sqlite': dbBytes,
  }, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });
  const forgedUnpack = unpackZip(fflate, forgedZip, { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(forgedUnpack.ok, false);
  assert.equal(forgedUnpack.code, 'SCHEMA_KIND_MISMATCH');
});

test('public-pack import-zip rejects forged private_full pack and leaves state unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r6-forge-'));
  const { srv, base, dbPath } = await startTempServer(dir);
  try {
    // 1. Create a real private full backup and download its ZIP.
    const createRes = await fetch(`${base}/api/ops/full-backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'orig' }),
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 200);
    assert.equal(created.ok, true);

    const dlRes = await fetch(`${base}/api/ops/full-backup/download-zip?backupId=${encodeURIComponent(created.backupId)}`);
    assert.equal(dlRes.status, 200);
    const privZipBytes = new Uint8Array(await dlRes.arrayBuffer());

    // Snapshot backup list and kv row count before attack.
    const beforeList = await (await fetch(`${base}/api/ops/full-backups`)).json();
    const dbBefore = new DatabaseSync(dbPath, { readOnly: true });
    let kvCountBefore = 0;
    try {
      kvCountBefore = dbBefore.prepare('SELECT COUNT(*) AS c FROM rp_kv').get().c;
    } finally {
      dbBefore.close();
    }

    // 2. Forge manifest.kind = 'public_work' (keeping private sourceSchema & entries).
    const rawA = fflate.unzipSync(privZipBytes);
    const manifestA = JSON.parse(Buffer.from(rawA['manifest.json']).toString('utf8'));
    manifestA.kind = PACK_KIND_PUBLIC_WORK;
    rawA['manifest.json'] = fflate.strToU8(JSON.stringify(manifestA));
    const forgedA = fflate.zipSync(rawA, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });

    const resA = await fetch(`${base}/api/ops/public-pack/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: forgedA,
    });
    const jsonA = await resA.json();
    assert.equal(resA.status, 400);
    assert.equal(jsonA.ok, false);
    assert.equal(jsonA.code, 'SCHEMA_KIND_MISMATCH');

    // 3. Even if attacker also forges sourceSchema to PUBLIC_EXPORT_SCHEMA, allowlist rejects db/ & backup_manifest.
    const rawB = fflate.unzipSync(privZipBytes);
    const manifestB = JSON.parse(Buffer.from(rawB['manifest.json']).toString('utf8'));
    manifestB.kind = PACK_KIND_PUBLIC_WORK;
    manifestB.sourceSchema = PUBLIC_EXPORT_SCHEMA;
    rawB['manifest.json'] = fflate.strToU8(JSON.stringify(manifestB));
    const forgedB = fflate.zipSync(rawB, { level: 0, mtime: new Date(Date.UTC(2025, 0, 1)) });

    const resB = await fetch(`${base}/api/ops/public-pack/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: forgedB,
    });
    const jsonB = await resB.json();
    assert.equal(resB.status, 400);
    assert.equal(jsonB.ok, false);
    assert.ok(['FORBIDDEN_PUBLIC_ENTRY', 'ENTRY_NOT_IN_PUBLIC_ALLOWLIST'].includes(jsonB.code));

    // 4. Genuine unmodified private pack sent to public endpoint fails with NOT_A_PUBLIC_PACK.
    const resC = await fetch(`${base}/api/ops/public-pack/import-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: privZipBytes,
    });
    const jsonC = await resC.json();
    assert.equal(resC.status, 400);
    assert.equal(jsonC.ok, false);
    assert.equal(jsonC.code, 'NOT_A_PUBLIC_PACK');

    // 5. Client trying to override kind on public export endpoint is ignored; exported pack kind stays public_work.
    const exportOverride = await fetch(`${base}/api/ops/public-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: PACK_KIND_PRIVATE_FULL,
        sourceSchema: FULL_BACKUP_PORTABLE_SCHEMA,
        createdAt: '2025-05-01T00:00:00.000Z',
        work: { title: 'Override Test' },
      }),
    });
    assert.equal(exportOverride.status, 200);
    assert.equal(exportOverride.headers.get('x-p1-pack-kind'), PACK_KIND_PUBLIC_WORK);
    const overrideZip = new Uint8Array(await exportOverride.arrayBuffer());
    const overrideUnpacked = unpackZip(fflate, overrideZip, { expectedKind: PACK_KIND_PUBLIC_WORK });
    assert.equal(overrideUnpacked.ok, true, overrideUnpacked.error);
    assert.equal(overrideUnpacked.manifest.kind, PACK_KIND_PUBLIC_WORK);

    // 6. Client passing kind=public_work query param to private download-zip is ignored.
    const dlOverride = await fetch(
      `${base}/api/ops/full-backup/download-zip?backupId=${encodeURIComponent(created.backupId)}&kind=${PACK_KIND_PUBLIC_WORK}`,
    );
    assert.equal(dlOverride.status, 200);
    assert.equal(dlOverride.headers.get('x-p1-pack-kind'), PACK_KIND_PRIVATE_FULL);
    const dlOverrideZip = new Uint8Array(await dlOverride.arrayBuffer());
    const dlOverrideUnpacked = unpackZip(fflate, dlOverrideZip, { expectedKind: PACK_KIND_PRIVATE_FULL });
    assert.equal(dlOverrideUnpacked.ok, true, dlOverrideUnpacked.error);
    assert.equal(dlOverrideUnpacked.manifest.kind, PACK_KIND_PRIVATE_FULL);

    // 7. Verify state remained completely unchanged.
    const afterList = await (await fetch(`${base}/api/ops/full-backups`)).json();
    assert.equal(afterList.backups.length, beforeList.backups.length);
    assert.equal(afterList.recoveries.length, beforeList.recoveries.length);
    const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const kvCountAfter = dbAfter.prepare('SELECT COUNT(*) AS c FROM rp_kv').get().c;
      assert.equal(kvCountAfter, kvCountBefore);
    } finally {
      dbAfter.close();
    }
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
