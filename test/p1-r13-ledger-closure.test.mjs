import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { PACK_KIND_PUBLIC_WORK, packToZip, unpackZip } from '../src/core/backup_pack.mjs';
import { PUBLIC_EXPORT_SCHEMA } from '../src/core/full_backup.mjs';
import { applyPackImport, planPackImport } from '../src/core/pack_import.mjs';
import { completeWithProvider, resolveModelProviders } from '../src/core/model_providers.mjs';
import { applyBigRowRewriteToDb, planBigRowRewrite, readRowValue } from '../src/core/kv_compact.mjs';
import { handleOpsRoute } from '../src/ui/routes/ops_routes.mjs';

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

test('R14 applyPackImport rejects tampered manifest sha256 and leaves store clean', () => {
  const fflate = loadFflate();
  const workBytes = new TextEncoder().encode(JSON.stringify({ title: 'Teyvat', chapter: 2 }));
  const assetBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const packed = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'p1 r14 test',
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
  assert.ok(planned.plan.preview.entries.every((e) => typeof e.sha256 === 'string' && e.sha256.length === 64));

  const tamperedManifest = structuredClone(unpacked.manifest);
  tamperedManifest.entries[0].sha256 = 'f'.repeat(64);

  const store = new Map();
  const resManifest = applyPackImport(
    planned.plan,
    { bytesByPath, store, manifest: tamperedManifest },
    { commandId: 'cmd-tamper-manifest' },
  );
  assert.equal(resManifest.ok, false);
  assert.equal(resManifest.code, 'HASH_MISMATCH');
  assert.equal(store.size, 0);

  // Tamper entry bytes directly after plan (valid first entry, tampered second entry) must reject whole batch.
  const tamperedBytes = new Map(bytesByPath);
  const badAsset = new Uint8Array(assetBytes);
  badAsset[badAsset.length - 1] ^= 0xff;
  tamperedBytes.set('entries/assets/cover.png', badAsset);
  const resBytes = applyPackImport(
    planned.plan,
    { bytesByPath: tamperedBytes, store },
    { commandId: 'cmd-tamper-bytes' },
  );
  assert.equal(resBytes.ok, false);
  assert.equal(resBytes.code, 'HASH_MISMATCH');
  assert.equal(store.size, 0);

  // Inject secret key after plan must be rejected with SECRET_DETECTED and leave store empty.
  const secretBytesMap = new Map(bytesByPath);
  secretBytesMap.set('entries/work.json', new TextEncoder().encode(JSON.stringify({ apiKey: 'sk-1234567890' })));
  const resSecret = applyPackImport(
    planned.plan,
    { bytesByPath: secretBytesMap, store },
    { commandId: 'cmd-tamper-secret' },
  );
  assert.equal(resSecret.ok, false);
  assert.equal(resSecret.code, 'SECRET_DETECTED');
  assert.equal(store.size, 0);
});

test('R14 model receipts always include provider.model for local and remote paths', async () => {
  const localReg = resolveModelProviders({});
  const localOut = await completeWithProvider(localReg, {
    prompt: 'hello local receipt',
    commandId: 'cmd-r14-local',
  });
  assert.equal(localOut.ok, true);
  assert.equal(typeof localOut.receipt.provider.model, 'string');
  assert.ok(localOut.receipt.provider.model.length > 0);
  assert.equal(localOut.receipt.provider.model, 'p1-local-deterministic');

  const remoteReg = resolveModelProviders({
    P1_LLM_BASE_URL: 'http://127.0.0.1:9999',
    P1_LLM_API_KEY: 'sk-unit-test-only',
    P1_LLM_MODEL: 'unit-test-model',
  });
  const remoteOut = await completeWithProvider(remoteReg, {
    prompt: 'hello remote receipt',
    commandId: 'cmd-r14-remote',
  }, {
    callStructuredLlm: async () => ({ ok: true, status: 200, content: 'ok', latencyMs: 5, units: 12 }),
  });
  assert.equal(remoteOut.ok, true);
  assert.equal(remoteOut.receipt.provider.id, 'remote_env');
  assert.equal(typeof remoteOut.receipt.provider.model, 'string');
  assert.equal(remoteOut.receipt.provider.model, 'unit-test-model');
});

test('R14 kv_compact applies real sqlite rewrite in temp copy with exact readback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-r14-kv-'));
  const dbPath = join(dir, 'copy.sqlite');
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE rp_kv (key TEXT PRIMARY KEY, value TEXT)');
    const bigPayload = JSON.stringify({
      title: '风花节长存档',
      note: '测试中文与🚀边界'.repeat(12000),
      body: 'A'.repeat(1_500_000),
    });
    assert.ok(Buffer.byteLength(bigPayload, 'utf8') > 1_800_000);
    const smallValue = JSON.stringify({ ok: true, label: 'keep-me' });
    const ins = db.prepare('INSERT INTO rp_kv (key, value) VALUES (?, ?)');
    ins.run('rp_quicksave_0', bigPayload);
    ins.run('small_key', smallValue);

    const beforeRows = db.prepare('SELECT key, value FROM rp_kv').all();
    const plan = planBigRowRewrite(beforeRows);
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.candidates.map((c) => c.key), ['rp_quicksave_0']);

    const applied = applyBigRowRewriteToDb(db, plan, { commandId: 'cmd-r14-kv-1' });
    assert.equal(applied.ok, true);
    assert.equal(applied.receipt.action, 'kv_compact');
    assert.equal(applied.rewritten.length, 1);
    assert.equal(applied.rewritten[0].key, 'rp_quicksave_0');
    db.close();
    db = null;

    // Reopen fresh handle and verify byte-for-byte logical equality.
    db = new DatabaseSync(dbPath);
    const afterRows = db.prepare('SELECT key, value FROM rp_kv').all();
    const readBackBig = readRowValue(afterRows, 'rp_quicksave_0');
    const readBackSmall = readRowValue(afterRows, 'small_key');
    assert.equal(readBackBig, bigPayload);
    assert.equal(readBackSmall, smallValue);

    // Re-plan must not select already-sharded key again.
    const secondPlan = planBigRowRewrite(afterRows);
    assert.equal(secondPlan.ok, true);
    assert.equal(secondPlan.candidates.length, 0);
    assert.ok(secondPlan.skippedShardRows.some((s) => s.key === 'rp_quicksave_0' && s.reason === 'shard_header'));
  } finally {
    if (db) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R14 POST /api/ops/kv-compact/apply stays 501 without targetDbPath', async () => {
  let statusCode = 0;
  let payload = null;
  const handled = await handleOpsRoute({
    method: 'POST',
    pathname: '/api/ops/kv-compact/apply',
    request: { method: 'POST', url: '/api/ops/kv-compact/apply' },
    response: {},
    ctx: {
      sendJson: (_res, code, body) => {
        statusCode = code;
        payload = body;
      },
      readBody: async () => ({}),
      db: null,
      diag: { counts: () => ({}), list: () => [], exportBundle: () => ({}) },
      healthReport: () => ({}),
    },
  });
  assert.equal(handled, true);
  assert.equal(statusCode, 501);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'PLAN_ONLY');
  assert.equal(payload.mode, 'plan-only');
});
