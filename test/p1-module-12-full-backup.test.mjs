// test/p1-module-12-full-backup.test.mjs - Module 12 full local backup & isolated recovery tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createKvPartsStore, readKvJsonForAnyKey } from '../src/infrastructure/kv_parts_store.mjs';
import {
  FULL_BACKUP_SCHEMA,
  PUBLIC_EXPORT_SCHEMA,
  validateArchiveRelPath,
  validateManifestStructure,
  validatePortableEnvelope,
  findSecretKeysInObject,
  scanSqliteKvForSecrets,
} from '../src/core/full_backup.mjs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

async function startTempServer(dir, extraOpts = {}) {
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app_config.json'),
    dataPath: join(dir, 'data', 'user_data.json'),
    dbPath: join(dir, 'data', 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    lifeTestInterval: 0,
    ...extraOpts,
  });
  const { port } = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  return { srv, base, port };
}

async function postJson(base, path, body = {}, timeoutMs = 15000) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function getJson(base, path, timeoutMs = 15000) {
  const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await res.json();
  return { status: res.status, data };
}

function seedIsolatedSourceDb(dir) {
  const dbPath = join(dir, 'data', 'rp_store.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    // OC >24 memories
    const nodes = [{
      id: 'oc_test_main',
      name: '测试角色',
      memories: Array.from({ length: 28 }, (_, i) => ({
        id: `mem_${i + 1}`,
        text: `第 ${i + 1} 条关键记忆`,
        tick: i + 1,
      })),
    }];
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'oc_mind_graph_state',
      JSON.stringify({ nodes, edges: [] }),
    );
    // Story edit & life & world
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'story_process_state',
      JSON.stringify({ chapter: 'chapter_backup_test', editedBeat: '钟声停在第十一下' }),
    );
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'life_clock',
      JSON.stringify({ day: 12, slot: 'dusk', revision: 7 }),
    );
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'rp_projects_index',
      JSON.stringify({
        activeId: 'proj_alpha',
        projects: [
          { id: 'proj_alpha', name: '主工程 Alpha' },
          { id: 'proj_beta', name: '停泊工程 Beta' },
        ],
      }),
    );
    // Second parked project in project_runtime_v1
    db.exec(
      'CREATE TABLE IF NOT EXISTS project_runtime_v1('
        + 'project TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(project,key))',
    );
    db.prepare('INSERT OR REPLACE INTO project_runtime_v1 VALUES(?, ?, ?)').run(
      'proj_beta',
      'story_process_state',
      JSON.stringify({ chapter: 'parked_beta_story' }),
    );
    db.prepare('INSERT OR REPLACE INTO project_runtime_v1 VALUES(?, ?, ?)').run(
      'proj_beta',
      'rp_run_epoch',
      JSON.stringify('epoch-parked-beta-old'),
    );
    // Interrupted queued + running production jobs (MUST NOT auto-retry after restore)
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'production_jobs_v1',
      JSON.stringify({
        job_queued_1: {
          jobId: 'job_queued_1',
          projectId: 'proj_alpha',
          status: 'queued',
          prompt: 'paid scene test',
          candidates: [],
          createdAt: 1700000000000,
        },
        job_running_1: {
          jobId: 'job_running_1',
          projectId: 'proj_alpha',
          status: 'running',
          prompt: 'paid portrait test',
          candidates: [],
          createdAt: 1700000001000,
        },
      }),
    );
    // Run epoch & receipt
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      'rp_run_epoch',
      JSON.stringify('epoch-source-001'),
    );
    db.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
      JSON.stringify(['turn-receipt-v1', 'proj_alpha', 'cmd_orig_1']),
      JSON.stringify({
        fingerprint: 'abc',
        receipt: { commandId: 'cmd_orig_1', epoch: 'epoch-source-001', projectId: 'proj_alpha', turn: 3 },
      }),
    );
  } finally {
    db.close();
  }
}

test('full_backup pure validation guards path traversal, duplicates, future schema, public share, secrets', () => {
  assert.equal(validateArchiveRelPath('../secret.sqlite', 'db').ok, false);
  assert.equal(validateArchiveRelPath('assets/../../etc/passwd', 'assets').ok, false);
  assert.equal(validateArchiveRelPath('/abs/file.png', 'assets').ok, false);
  assert.equal(validateArchiveRelPath('assets\\evil.png', 'assets').ok, false);
  assert.equal(validateArchiveRelPath('assets/ok_file.png', 'assets').ok, true);

  const sha = 'a'.repeat(64);
  const validManifest = {
    schema: FULL_BACKUP_SCHEMA,
    schemaVersion: 1,
    backupId: 'fbk_test_001',
    createdAt: 1700000000000,
    sqlite: { path: 'db/rp_store.sqlite', sha256: sha, sizeBytes: 1024 },
    assets: [{
      assetId: 'asset_1',
      storedName: 'asset_1.png',
      path: 'assets/asset_1.png',
      sha256: sha,
      sizeBytes: 68,
    }],
  };
  assert.equal(validateManifestStructure(validManifest).ok, true);

  // Future schema rejected
  const futureRes = validateManifestStructure({ ...validManifest, schemaVersion: 99 });
  assert.equal(futureRes.ok, false);
  assert.equal(futureRes.code, 'FUTURE_SCHEMA');

  // Public share rejected
  const pubRes = validateManifestStructure({ schema: PUBLIC_EXPORT_SCHEMA });
  assert.equal(pubRes.ok, false);
  assert.equal(pubRes.code, 'NOT_A_FULL_BACKUP');

  // Duplicate asset path rejected
  const dupRes = validateManifestStructure({
    ...validManifest,
    assets: [
      ...validManifest.assets,
      { assetId: 'asset_2', storedName: 'asset_1.png', path: 'assets/asset_1.png', sha256: sha, sizeBytes: 68 },
    ],
  });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.code, 'DUPLICATE_ENTRY');

  // Secret detection
  const secretHits = findSecretKeysInObject({ nested: { apiKey: 'sk-1234567890abcdef' } });
  assert.ok(secretHits.length >= 1);

  // Portable envelope rejects future schema & public share
  assert.equal(validatePortableEnvelope({ schema: PUBLIC_EXPORT_SCHEMA }).code, 'NOT_A_FULL_BACKUP');
  assert.equal(
    validatePortableEnvelope({
      schema: 'p1.full_backup_portable.v1',
      schemaVersion: 5,
      sqliteBase64: 'AA==',
      assetPayloads: [],
      manifest: validManifest,
    }).code,
    'FUTURE_SCHEMA',
  );
});

test('full_backup end-to-end: export, mutate/delete source, verify, import, restore to new isolated server', async () => {
  const srcDir = mkdtempSync(join(tmpdir(), 'p1-m12-src-'));
  const dstDir = mkdtempSync(join(tmpdir(), 'p1-m12-dst-'));
  let srcSrv;
  let dstSrv;
  let restoredSrv;
  let paidCallCount = 0;

  try {
    srcSrv = await startTempServer(srcDir);

    // Upload tiny local PNG asset via real API
    const up = await postJson(srcSrv.base, '/api/assets/upload', {
      slot: 'bg',
      filename: 'tiny_backup.png',
      dataUrl: TINY_PNG_DATA_URL,
    });
    assert.equal(up.status, 200);
    assert.equal(up.data.ok, true);
    const uploadedUrl = up.data.url;
    const uploadedFile = uploadedUrl.slice('/assets/'.length);

    // Save an independent director timeline work referencing the uploaded image
    const boardSave = await postJson(srcSrv.base, '/api/board', {
      preset: 'windblume',
      expectedRev: 0,
      text: '备份作品 · 第十一响\n测试对白',
      board: {
        style: 'film',
        shots: [{ id: 'shot_1', duration: 2, sceneId: uploadedUrl, speaker: '温迪', text: '你听' }],
        timeline: {
          schema: 'p1.director.timeline.v1',
          version: 1,
          tracks: [{ id: 'trk-bg', kind: 'background', label: '背景轨', order: 0, locked: false }],
          clips: [{
            id: 'clip-1', trackId: 'trk-bg', shotId: 'shot_1',
            start: 0, duration: 2, sourceOffset: 0, locked: false, zIndex: 0,
            assetRef: uploadedUrl,
          }],
        },
      },
    });
    assert.equal(boardSave.status, 200, JSON.stringify(boardSave.data));
    assert.equal(boardSave.data.ok, true);

    // Stop briefly to seed OC >24 memories, parked project, interrupted jobs, epoch
    // Note: keep source server stopped while simulating a crash snapshot with queued/running jobs,
    // because starting the server intentionally calls production.recoverOnBoot() on live boot.
    await srcSrv.srv.stop();
    seedIsolatedSourceDb(srcDir);
    const { createFullBackupStore } = await import('../src/infrastructure/full_backup_store.mjs');
    const crashDb = new DatabaseSync(join(srcDir, 'data', 'rp_store.sqlite'));
    let crashBackup;
    try {
      const store = createFullBackupStore({
        db: crashDb,
        backupDir: join(srcDir, 'data', 'backups'),
        assetRoot: join(srcDir, 'assets'),
        getAppVersion: () => 'test',
      });
      crashBackup = store.createFullBackup({ label: 'e2e_snap' });
    } finally {
      crashDb.close();
    }
    assert.equal(crashBackup.ok, true);
    assert.equal(crashBackup.manifest.counts.interruptedJobs, 2);

    // Now start srcSrv back up to test legacy API + live HTTP routes
    srcSrv = await startTempServer(srcDir);

    // Legacy SQLite backup API still works
    const legacyBk = await postJson(srcSrv.base, '/api/ops/backup', {});
    assert.equal(legacyBk.status, 200);
    assert.equal(legacyBk.data.ok, true);
    const legacyList = await getJson(srcSrv.base, '/api/ops/backups');
    assert.equal(legacyList.status, 200);
    assert.ok(legacyList.data.backups.length >= 1);

    const backupId = crashBackup.backupId;
    assert.ok(crashBackup.manifest.counts.assets >= 1);
    assert.ok(crashBackup.manifest.counts.memories > 24);
    assert.equal(crashBackup.manifest.counts.parkedProjects, 1);
    assert.equal(crashBackup.manifest.coverage.media.complete, true);
    assert.equal(crashBackup.manifest.publicShareSeparate, true);

    // Reject client-supplied arbitrary filesystem paths
    const badPathCreate = await postJson(srcSrv.base, '/api/ops/full-backup', {
      label: 'evil',
      targetDir: 'C:\\Windows\\Temp',
    });
    assert.equal(badPathCreate.status, 400);
    assert.equal(badPathCreate.data.code, 'CLIENT_PATH_FORBIDDEN');

    // Verify + preview backup
    const verified = await postJson(srcSrv.base, '/api/ops/full-backup/verify', { backupId });
    assert.equal(verified.status, 200);
    assert.equal(verified.data.ok, true);
    assert.equal(verified.data.assetsVerified, verified.data.assetsTotal);
    const preview = await getJson(srcSrv.base, `/api/ops/full-backup/preview?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.verified, true);
    assert.equal(preview.data.summary.willOverwriteLiveData, false);

    // Download portable JSON envelope
    const dlRes = await fetch(`${srcSrv.base}/api/ops/full-backup/download?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-p1-backup-kind'), 'private_full_portable');
    const portableBundle = await dlRes.json();

    // Mutate and delete the isolated source asset + story copy AFTER backup
    unlinkSync(join(srcDir, 'assets', uploadedFile));
    const afterDelCheck = await fetch(`${srcSrv.base}${uploadedUrl}`);
    assert.equal(afterDelCheck.status, 404);
    const mutateRes = await postJson(srcSrv.base, '/api/board', {
      preset: 'windblume',
      expectedRev: boardSave.data.rev,
      text: '已篡改的新内容',
      board: { style: 'film', shots: [] },
    });
    assert.equal(mutateRes.status, 200, JSON.stringify(mutateRes.data));

    // Import portable bundle into a completely fresh destination server
    dstSrv = await startTempServer(dstDir);
    const imported = await postJson(dstSrv.base, '/api/ops/full-backup/import', { bundle: portableBundle });
    assert.equal(imported.status, 200);
    assert.equal(imported.data.ok, true);

    // Restore without explicit confirm is rejected
    const noConfirm = await postJson(dstSrv.base, '/api/ops/full-backup/restore', { backupId });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.data.code, 'CONFIRM_REQUIRED');

    // Restore with client-supplied target path is rejected
    const pathRestore = await postJson(dstSrv.base, '/api/ops/full-backup/restore', {
      backupId,
      confirm: true,
      recoveryDir: srcDir,
    });
    assert.equal(pathRestore.status, 400);
    assert.equal(pathRestore.data.code, 'CLIENT_PATH_FORBIDDEN');

    // Restore with explicit confirmation creates NEW isolated directory
    const restored = await postJson(dstSrv.base, '/api/ops/full-backup/restore', {
      backupId,
      confirm: true,
      label: 'isolated_run',
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.ok, true);
    const receipt = restored.data.receipt;
    assert.equal(receipt.isolatedCopy, true);
    assert.equal(receipt.overwroteLiveData, false);
    assert.equal(receipt.epochRotated, true);
    assert.notEqual(receipt.newEpoch, 'epoch-source-001');
    assert.equal(receipt.recoveredJobsCount, 2);
    assert.equal(receipt.autoRetryPaidJobs, false);
    assert.ok(existsSync(receipt.recoveryDbPath));
    assert.ok(existsSync(join(receipt.recoveryAssetsDir, uploadedFile)));

    // Start separate TEST server from the restored isolated copy on ephemeral port
    // Provide a spy imageGenerator that MUST NOT be called automatically
    restoredSrv = createMondstadtRpgServer({
      configPath: join(receipt.recoveryDir, 'config', 'app_config.json'),
      dataPath: join(receipt.recoveryDir, 'data', 'user_data.json'),
      dbPath: receipt.recoveryDbPath,
      assetsDir: receipt.recoveryAssetsDir,
      lifeTestInterval: 0,
      imageGenerator: async () => {
        paidCallCount += 1;
        throw new Error('PAID_GENERATION_MUST_NOT_AUTO_RETRY');
      },
    });
    const rAddr = await restoredSrv.start(0, '127.0.0.1');
    const rBase = `http://127.0.0.1:${rAddr.port}`;

    // Offline image is intact and byte-identical in restored server
    const imgRes = await fetch(`${rBase}${uploadedUrl}`);
    assert.equal(imgRes.status, 200);
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(imgBuf, Buffer.from(TINY_PNG_B64, 'base64'));

    // Director work / timeline restored intact
    const rBoard = await getJson(rBase, '/api/board');
    assert.equal(rBoard.status, 200);
    assert.match(rBoard.data.text, /备份作品 · 第十一响/);

    // Verify DB contents directly (memories >24, parked project, jobs failed/needsAttention, active & parked epochs rotated)
    const rDb = new DatabaseSync(receipt.recoveryDbPath, { readOnly: true });
    try {
      const oc = JSON.parse(rDb.prepare("SELECT value FROM rp_kv WHERE key = 'oc_mind_graph_state'").get().value);
      assert.equal(oc.nodes[0].memories.length, 28);
      const parked = rDb.prepare("SELECT value FROM project_runtime_v1 WHERE project = 'proj_beta' AND key = 'story_process_state'").get();
      assert.ok(parked && parked.value.includes('parked_beta_story'));
      const parkedEpochRow = rDb.prepare("SELECT value FROM project_runtime_v1 WHERE project = 'proj_beta' AND key = 'rp_run_epoch'").get();
      assert.ok(parkedEpochRow, 'parked project must have rp_run_epoch row rotated');
      const parkedEpoch = JSON.parse(parkedEpochRow.value);
      assert.notEqual(parkedEpoch, 'epoch-parked-beta-old', 'parked project epoch must not stay pre-backup value');
      assert.notEqual(parkedEpoch, 'epoch-source-001');
      assert.equal(receipt.parkedEpochsRotated, 1);
      assert.equal(receipt.rotatedParkedProjects[0].previousEpoch, 'epoch-parked-beta-old');
      assert.equal(receipt.rotatedParkedProjects[0].newEpoch, parkedEpoch);
      const jobs = JSON.parse(rDb.prepare("SELECT value FROM rp_kv WHERE key = 'production_jobs_v1'").get().value);
      assert.equal(jobs.job_queued_1.status, 'failed');
      assert.equal(jobs.job_running_1.status, 'failed');
      assert.equal(jobs.job_queued_1.needsAttention, true);
      assert.equal(jobs.job_running_1.autoRetried, false);
      const epoch = JSON.parse(rDb.prepare("SELECT value FROM rp_kv WHERE key = 'rp_run_epoch'").get().value);
      assert.equal(epoch, receipt.newEpoch);
      assert.notEqual(epoch, 'epoch-source-001');
    } finally {
      rDb.close();
    }

    // No paid generation auto-retry happened
    assert.equal(paidCallCount, 0);

    // Original mutated source still intact & separate (not overwritten by restore)
    const srcBoard = await getJson(srcSrv.base, '/api/board');
    assert.match(srcBoard.data.text, /已篡改的新内容/);
  } finally {
    if (restoredSrv) await restoredSrv.stop();
    if (dstSrv) await dstSrv.srv.stop();
    if (srcSrv) await srcSrv.srv.stop();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});

test('full_backup rejects tampered hash, missing asset, path traversal, future schema with zero partial restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m12-neg-'));
  let srv;
  try {
    srv = await startTempServer(dir);
    await postJson(srv.base, '/api/assets/upload', {
      slot: 'bg',
      filename: 'guard.png',
      dataUrl: TINY_PNG_DATA_URL,
    });
    const created = await postJson(srv.base, '/api/ops/full-backup', { label: 'neg_base' });
    assert.equal(created.status, 200);
    const backupId = created.data.backupId;
    const backupDir = created.data.backupDir;
    const assetRel = created.data.manifest.assets[0].path;

    // 1. Hash tamper on asset file
    const assetPath = join(backupDir, assetRel);
    const origBytes = readFileSync(assetPath);
    const tampered = Buffer.from(origBytes);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(assetPath, tampered);

    const verifyTamper = await postJson(srv.base, '/api/ops/full-backup/verify', { backupId });
    assert.equal(verifyTamper.status, 400);
    assert.equal(verifyTamper.data.code, 'HASH_MISMATCH');

    const restoreTamper = await postJson(srv.base, '/api/ops/full-backup/restore', { backupId, confirm: true });
    assert.equal(restoreTamper.status, 400);
    assert.equal(restoreTamper.data.code, 'HASH_MISMATCH');

    // No partial recovery directory created
    const listAfterTamper = await getJson(srv.base, '/api/ops/full-backups');
    assert.equal(listAfterTamper.data.recoveries.length, 0);

    // 2. Missing asset file inside backup
    unlinkSync(assetPath);
    const verifyMissing = await postJson(srv.base, '/api/ops/full-backup/verify', { backupId });
    assert.equal(verifyMissing.status, 400);
    assert.equal(verifyMissing.data.code, 'MISSING_ASSET');
    assert.ok(verifyMissing.data.missingDependencies.length >= 1);

    // Restore file and test import rejection for path traversal & future schema
    writeFileSync(assetPath, origBytes);
    const dl = await (await fetch(`${srv.base}/api/ops/full-backup/download?backupId=${encodeURIComponent(backupId)}`)).json();

    const traversalBundle = structuredClone(dl);
    traversalBundle.manifest.backupId = 'fbk_traversal_01';
    traversalBundle.manifest.assets[0].path = 'assets/../evil.png';
    const travRes = await postJson(srv.base, '/api/ops/full-backup/import', { bundle: traversalBundle });
    assert.equal(travRes.status, 400);
    assert.equal(travRes.data.code, 'PATH_TRAVERSAL');

    const futureBundle = structuredClone(dl);
    futureBundle.manifest.backupId = 'fbk_future_01';
    futureBundle.manifest.schemaVersion = 99;
    const futRes = await postJson(srv.base, '/api/ops/full-backup/import', { bundle: futureBundle });
    assert.equal(futRes.status, 400);
    assert.equal(futRes.data.code, 'FUTURE_SCHEMA');

    // Ensure sha256 mismatch on sqlite rejected
    const badSqBundle = structuredClone(dl);
    badSqBundle.manifest.backupId = 'fbk_badsq_01';
    badSqBundle.manifest.sqlite.sha256 = crypto.createHash('sha256').update('wrong').digest('hex');
    const badSqRes = await postJson(srv.base, '/api/ops/full-backup/import', { bundle: badSqBundle });
    assert.equal(badSqRes.status, 400);
    assert.equal(badSqRes.data.code, 'HASH_MISMATCH');
  } finally {
    if (srv) await srv.srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full_backup supports empty media library cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m12-empty-'));
  let srv;
  try {
    srv = await startTempServer(dir);
    const created = await postJson(srv.base, '/api/ops/full-backup', { label: 'empty_media' });
    assert.equal(created.status, 200);
    assert.equal(created.data.ok, true);
    assert.equal(created.data.manifest.counts.assets, 0);
    assert.equal(created.data.manifest.coverage.media.complete, true);

    const restored = await postJson(srv.base, '/api/ops/full-backup/restore', {
      backupId: created.data.backupId,
      confirm: true,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.receipt.restoredAssetCount, 0);
    assert.ok(existsSync(restored.data.receipt.recoveryDbPath));
  } finally {
    if (srv) await srv.srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full_backup rejects explicit synthetic credential config keys in SQLite while preserving narrative prose', async () => {
  // Pure scanner check: ordinary story prose containing words like token/secret/password must NOT trigger
  const safeProse = [
    ['story_process_state', JSON.stringify({
      chapter: 'The secret token of the belltower',
      editedBeat: '她低声说起关于 secret 与 token 和 password 的旧事。',
      secrets: ['钟声第十一下其实没有停'],
      switches: { secret_seen: true },
    })],
  ];
  assert.equal(scanSqliteKvForSecrets(safeProse).length, 0);

  // Explicit credential config keys MUST be detected
  const secretKv = [
    ['llm_config_test', JSON.stringify({ apiKey: 'synthetic-test-key-value-12345', baseUrl: 'https://example.invalid' })],
  ];
  const hits = scanSqliteKvForSecrets(secretKv);
  assert.ok(hits.length >= 1, 'expected explicit apiKey config field to be caught');
  assert.equal(hits[0].reason, 'secret_config_key');

  // End-to-end server check: safe prose succeeds, explicit secret config key in KV rejects whole backup cleanly
  const dir = mkdtempSync(join(tmpdir(), 'p1-m12-secret-'));
  let srv;
  try {
    srv = await startTempServer(dir);
    await srv.srv.stop();

    // 1. Safe narrative prose only -> backup succeeds and preserves prose verbatim
    const db1 = new DatabaseSync(join(dir, 'data', 'rp_store.sqlite'));
    try {
      db1.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
        'story_process_state',
        JSON.stringify({
          chapter: 'secret_letter',
          editedBeat: '她把象征承诺的 token 与 secret 纸条放回抽屉，没提及任何 password。',
          secrets: ['inv_dusk_secret_letter'],
        }),
      );
    } finally {
      db1.close();
    }
    srv = await startTempServer(dir);
    const okRes = await postJson(srv.base, '/api/ops/full-backup', { label: 'prose_safe' });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.data));
    assert.equal(okRes.data.ok, true);

    // 2. Inject explicit synthetic credential config key into SQLite rp_kv -> backup MUST be rejected with SECRET_DETECTED
    await srv.srv.stop();
    const db2 = new DatabaseSync(join(dir, 'data', 'rp_store.sqlite'));
    try {
      db2.prepare('INSERT OR REPLACE INTO rp_kv(key, value) VALUES(?, ?)').run(
        'synthetic_provider_cfg',
        JSON.stringify({ apiKey: 'test-synthetic-not-real-key-9999', accessToken: 'tok-synthetic-8888' }),
      );
    } finally {
      db2.close();
    }
    srv = await startTempServer(dir);
    const rejRes = await postJson(srv.base, '/api/ops/full-backup', { label: 'should_reject' });
    assert.equal(rejRes.status, 400);
    assert.equal(rejRes.data.ok, false);
    assert.equal(rejRes.data.code, 'SECRET_DETECTED');
    assert.match(rejRes.data.error, /凭证/);
  } finally {
    if (srv) await srv.srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full_backup flags missing media as incomplete in list, preview, and recovery receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m12-incomplete-'));
  let srv;
  try {
    srv = await startTempServer(dir);
    const up = await postJson(srv.base, '/api/assets/upload', {
      slot: 'bg',
      filename: 'vanish.png',
      dataUrl: TINY_PNG_DATA_URL,
    });
    assert.equal(up.status, 200);
    const uploadedFile = up.data.url.slice('/assets/'.length);
    // Delete live asset file before backup so backup records missingAssets
    unlinkSync(join(dir, 'assets', uploadedFile));

    const created = await postJson(srv.base, '/api/ops/full-backup', { label: 'incomplete_media' });
    assert.equal(created.status, 200);
    assert.equal(created.data.manifest.coverage.media.complete, false);
    assert.equal(created.data.manifest.counts.missingAssets, 1);

    const listed = await getJson(srv.base, '/api/ops/full-backups');
    const item = listed.data.backups.find((b) => b.backupId === created.data.backupId);
    assert.equal(item.mediaComplete, false);
    assert.equal(item.missingAssetsCount, 1);

    const preview = await getJson(srv.base, `/api/ops/full-backup/preview?backupId=${encodeURIComponent(created.data.backupId)}`);
    assert.equal(preview.data.summary.media.complete, false);
    assert.equal(preview.data.missingDependencies.length, 1);

    const restored = await postJson(srv.base, '/api/ops/full-backup/restore', {
      backupId: created.data.backupId,
      confirm: true,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.receipt.verify.mediaComplete, false);
    assert.equal(restored.data.receipt.missingDependencies.length, 1);
  } finally {
    if (srv) await srv.srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'full_backup round46 restore preserves storyDraftProvenance.factSources, '
  + 'story fact provenance, sourceRef/sourceSnapshot, and assets',
  { timeout: 60000 },
  async () => {
  const srcDir = mkdtempSync(join(tmpdir(), 'p1-m12-prov-src-'));
  const dstDir = mkdtempSync(join(tmpdir(), 'p1-m12-prov-dst-'));
  let srcSrv;
  let dstSrv;
  let restoredSrv;

  try {
    srcSrv = await startTempServer(srcDir);

    // 1. Upload an offline asset on source server
    const up = await postJson(srcSrv.base, '/api/assets/upload', {
      slot: 'bg',
      filename: 'prov_scene.png',
      dataUrl: TINY_PNG_DATA_URL,
    });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.ok, true);
    const uploadedUrl = up.data.url;
    const uploadedFile = uploadedUrl.slice('/assets/'.length);

    // 2. Create an actor via /api/gallery and record a public life event via /api/life
    const galleryInit = await getJson(srcSrv.base, '/api/gallery');
    assert.equal(galleryInit.status, 200);
    const preset = galleryInit.data.preset;
    const projectId = galleryInit.data.projectId;
    const actorRes = await postJson(srcSrv.base, '/api/gallery', {
      op: 'create',
      preset,
      projectId,
      name: '备份溯源测试角色',
      role: '旅人',
      branch: preset,
    });
    assert.equal(actorRes.status, 200, JSON.stringify(actorRes.data));
    const actorId = actorRes.data.createdId;
    assert.ok(actorId);

    const lifeAdd = await postJson(srcSrv.base, '/api/life', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：在风车高处记录下钟声与誓言。',
      visibility: 'public',
      branch: preset,
    });
    assert.equal(lifeAdd.status, 200, JSON.stringify(lifeAdd.data));

    const lifeState = await getJson(srcSrv.base, `/api/life?actorId=${encodeURIComponent(actorId)}&viewer=self`);
    assert.equal(lifeState.status, 200);
    const targetActor = lifeState.data.actors.find((a) => a.id === actorId);
    assert.ok(targetActor);
    const pubEv = targetActor.timeline.find((e) => e.text.includes('风车高处记录下钟声与誓言'));
    assert.ok(pubEv, 'expected public life event in actor timeline');

    // 3. Real route flow: resolve -> plan -> apply life_event into story_process_state
    const resolved = await postJson(srcSrv.base, '/api/story-process/resolve', {
      observer: 'author',
      actorId,
    });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
    const cand = resolved.data.lifeCandidates.find((c) => c.eventId === pubEv.id);
    assert.ok(cand && cand.adoptable === true, 'expected adoptable life_event candidate');
    assert.equal(resolved.data.projectId, projectId);

    const planned = await postJson(srcSrv.base, '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: resolved.data.storyRev,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEv.id,
        sourceRev: cand.sourceRev,
        branch: preset,
      },
    });
    assert.equal(planned.status, 200, JSON.stringify(planned.data));

    const applied = await postJson(srcSrv.base, '/api/story-process/apply', {
      plan: planned.data.plan,
      commandId: 'cmd_m12_prov_adopt_1',
      projectId,
      epoch: resolved.data.epoch,
      expectedStoryRev: resolved.data.storyRev,
      authorization: { observer: 'author' },
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    const adoptedFact = applied.data.storyProcess.fabula.find(
      (f) => f?.source?.type === 'life_event' && f?.source?.eventId === pubEv.id,
    );
    assert.ok(adoptedFact, 'adopted fact with life_event provenance must exist');

    // 4. Export director draft from story via real POST /api/story-process/export-draft
    const exported = await postJson(srcSrv.base, '/api/story-process/export-draft', {
      observer: 'author',
      exportMode: 'author_draft',
      title: '备份溯源分镜作品',
      factIds: [adoptedFact.id],
    });
    assert.equal(exported.status, 200, JSON.stringify(exported.data));
    assert.ok(Array.isArray(exported.data.sourceMeta?.factIds));
    assert.ok(exported.data.sourceMeta.factIds.includes(adoptedFact.id));
    assert.ok(Array.isArray(exported.data.sourceMeta?.factSources));

    // 5. Save independent director work with storyDraftRef (including factIds & factSources)
    const storyWorkRes = await postJson(srcSrv.base, '/api/works', {
      op: 'copy',
      projectId: exported.data.projectId,
      preset: exported.data.preset,
      title: exported.data.title,
      text: exported.data.text,
      board: {
        version: 1,
        style: 'film',
        shots: [{
          id: 'shot_prov_1',
          text: '风车高处的钟声',
          caption: '风车高处的钟声',
          speaker: '备份溯源测试角色',
          camera: 'medium',
          duration: 3,
          wait: false,
          lock: false,
          sceneId: uploadedUrl,
          actorId: '',
          sound: '',
        }],
        resumed: [],
      },
      storyDraftRef: exported.data.sourceMeta,
    });
    assert.equal(storyWorkRes.status, 200, JSON.stringify(storyWorkRes.data));
    const storyWorkId = storyWorkRes.data.workId;
    assert.ok(storyWorkId);
    const expectedProv = structuredClone(storyWorkRes.data.storyDraftProvenance);
    assert.ok(expectedProv && Array.isArray(expectedProv.factSources) && expectedProv.factSources.length >= 1);
    const expectedLifeSource = expectedProv.factSources.find(
      (item) => item.sourceType === 'life_event' && item.eventId === pubEv.id,
    );
    assert.ok(expectedLifeSource, 'expected life_event entry in storyDraftProvenance.factSources');
    assert.equal(expectedLifeSource.actorId, actorId);
    assert.equal(expectedLifeSource.sourceRev, cand.sourceRev);
    assert.equal(expectedLifeSource.branch, preset);
    assert.equal(typeof expectedLifeSource.tick, 'number');
    assert.equal(expectedLifeSource.visibility, 'public');

    // 6. Also create a public gamelet-sourced independent director work (sourceRef + sourceSnapshot)
    await srcSrv.srv.stop();
    const { makeBoard } = await import('../src/core/direction.mjs');
    const publicEventText = '公开小游戏快照：风花广场众人鼓掌致意。';
    const srcDb = new DatabaseSync(join(srcDir, 'data', 'rp_store.sqlite'));
    try {
      const found = readKvJsonForAnyKey(srcDb, 'unified_studio_state');
      assert.ok(found.hit && found.value);
      const studio = found.value;
      studio.scenes = studio.scenes || {};
      studio.scenes.sc_pub_m12 = {
        id: 'sc_pub_m12',
        name: '风花广场',
        visibility: 'public',
        traces: [{ id: 'tr_pub_m12', kind: 'activity_outcome', text: '公开活动余韵' }],
      };
      studio.gameletEvents = Array.isArray(studio.gameletEvents) ? studio.gameletEvents : [];
      studio.gameletEvents.push({
        id: 'ge_pub_m12',
        version: 1,
        kind: 'gamelet_result',
        instanceId: 'inst_m12_1',
        actorId,
        witness: actorId,
        sceneId: 'sc_pub_m12',
        traceId: 'tr_pub_m12',
        preset,
        tick: 9,
        visibility: 'public',
        title: '风花小游戏公开记录',
        summary: '风花广场众人鼓掌致意',
        publicText: publicEventText,
      });
      createKvPartsStore(srcDb).write('unified_studio_state', studio, {
        selectKv: srcDb.prepare('SELECT value FROM rp_kv WHERE key = ?'),
        selectKvShardKeys: srcDb.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
        deleteKv: srcDb.prepare('DELETE FROM rp_kv WHERE key = ?'),
      });
    } finally {
      srcDb.close();
    }

    srcSrv = await startTempServer(srcDir);
    const pubWorkRes = await postJson(srcSrv.base, '/api/works', {
      op: 'copy',
      projectId,
      preset,
      title: '公开快照溯源作品',
      text: publicEventText,
      board: makeBoard(publicEventText, { style: 'film' }),
      sourceEventId: 'ge_pub_m12',
      sourceVersion: 1,
    });
    assert.equal(pubWorkRes.status, 200, JSON.stringify(pubWorkRes.data));
    const pubWorkId = pubWorkRes.data.workId;
    const expectedSourceRef = structuredClone(pubWorkRes.data.sourceRef);
    const expectedSourceSnapshot = structuredClone(pubWorkRes.data.sourceSnapshot);
    assert.equal(expectedSourceRef.eventId, 'ge_pub_m12');
    assert.equal(expectedSourceRef.visibility, 'public');
    assert.equal(expectedSourceSnapshot.publicText, publicEventText);

    // 7. Create full backup via API and verify + download portable bundle
    const bkCreate = await postJson(srcSrv.base, '/api/ops/full-backup', { label: 'round46_prov' });
    assert.equal(bkCreate.status, 200, JSON.stringify(bkCreate.data));
    assert.equal(bkCreate.data.ok, true);
    const backupId = bkCreate.data.backupId;

    const bkVerify = await postJson(srcSrv.base, '/api/ops/full-backup/verify', { backupId });
    assert.equal(bkVerify.status, 200, JSON.stringify(bkVerify.data));
    assert.equal(bkVerify.data.ok, true);

    const dlRes = await fetch(`${srcSrv.base}/api/ops/full-backup/download?backupId=${encodeURIComponent(backupId)}`);
    assert.equal(dlRes.status, 200);
    const portableBundle = await dlRes.json();

    // 8. Mutate/delete work, story provenance, and asset on source server AFTER backup
    unlinkSync(join(srcDir, 'assets', uploadedFile));
    assert.equal((await fetch(`${srcSrv.base}${uploadedUrl}`)).status, 404);
    await srcSrv.srv.stop();
    const mutDb = new DatabaseSync(join(srcDir, 'data', 'rp_store.sqlite'));
    try {
      const idxRow = mutDb.prepare("SELECT value FROM rp_kv WHERE key = 'director_work_index'").get();
      const idx = idxRow?.value ? JSON.parse(idxRow.value) : {};
      delete idx[storyWorkId];
      delete idx[pubWorkId];
      mutDb.prepare("UPDATE rp_kv SET value = ? WHERE key = 'director_work_index'").run(JSON.stringify(idx));
      mutDb.prepare('DELETE FROM rp_kv WHERE key = ?').run(`director_work_${storyWorkId}`);
      mutDb.prepare('DELETE FROM rp_kv WHERE key = ?').run(`director_work_${pubWorkId}`);
      mutDb.prepare("UPDATE rp_kv SET value = ? WHERE key = 'story_process_state'").run(
        JSON.stringify({ preset, rev: 99, fabula: [] }),
      );
    } finally {
      mutDb.close();
    }
    srcSrv = await startTempServer(srcDir);
    assert.equal((await getJson(srcSrv.base, `/api/works?workId=${encodeURIComponent(storyWorkId)}`)).status, 404);
    assert.equal((await getJson(srcSrv.base, `/api/works?workId=${encodeURIComponent(pubWorkId)}`)).status, 404);

    // 9. Import portable bundle into fresh destination server & perform confirmed isolated restore
    dstSrv = await startTempServer(dstDir);
    const imported = await postJson(dstSrv.base, '/api/ops/full-backup/import', { bundle: portableBundle });
    assert.equal(imported.status, 200, JSON.stringify(imported.data));
    assert.equal(imported.data.ok, true);

    const restored = await postJson(dstSrv.base, '/api/ops/full-backup/restore', {
      backupId,
      confirm: true,
      label: 'round46_prov_isolated',
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
    assert.equal(restored.data.ok, true);
    const receipt = restored.data.receipt;
    assert.equal(receipt.isolatedCopy, true);
    assert.equal(receipt.overwroteLiveData, false);
    assert.equal(receipt.verify.mediaComplete, true);

    // 10. Boot target server from recovered DB on ephemeral port
    restoredSrv = createMondstadtRpgServer({
      configPath: join(receipt.recoveryDir, 'config', 'app_config.json'),
      dataPath: join(receipt.recoveryDir, 'data', 'user_data.json'),
      dbPath: receipt.recoveryDbPath,
      assetsDir: receipt.recoveryAssetsDir,
      lifeTestInterval: 0,
    });
    const rAddr = await restoredSrv.start(0, '127.0.0.1');
    const rBase = `http://127.0.0.1:${rAddr.port}`;

    // Verify story-backed director work & exact storyDraftProvenance.factSources
    const rStoryWork = await getJson(rBase, `/api/works?workId=${encodeURIComponent(storyWorkId)}`);
    assert.equal(rStoryWork.status, 200, JSON.stringify(rStoryWork.data));
    assert.equal(rStoryWork.data.projectId, projectId);
    assert.equal(rStoryWork.data.preset, preset);
    assert.deepEqual(rStoryWork.data.storyDraftProvenance, expectedProv);
    const rLifeSrc = rStoryWork.data.storyDraftProvenance.factSources.find(
      (item) => item.sourceType === 'life_event' && item.eventId === pubEv.id,
    );
    assert.ok(rLifeSrc);
    assert.equal(rLifeSrc.actorId, actorId);
    assert.equal(rLifeSrc.sourceRev, cand.sourceRev);
    assert.equal(rLifeSrc.branch, preset);
    assert.equal(rLifeSrc.tick, expectedLifeSource.tick);
    assert.equal(rLifeSrc.visibility, 'public');

    // Verify restored story_process_state retains the adopted fact and exact life_event provenance
    const rStoryState = await getJson(rBase, '/api/story-process/state');
    assert.equal(rStoryState.status, 200);
    const rFact = rStoryState.data.storyProcess.fabula.find((f) => f.id === adoptedFact.id);
    assert.ok(rFact, 'restored story_process_state must keep adopted fact');
    assert.deepEqual(rFact.source, adoptedFact.source);
    assert.equal(rFact.source.type, 'life_event');
    assert.equal(rFact.source.actorId, actorId);
    assert.equal(rFact.source.eventId, pubEv.id);
    assert.equal(rFact.source.sourceRev, cand.sourceRev);
    assert.equal(rFact.source.branch, preset);
    assert.equal(rFact.source.tick, adoptedFact.source.tick);

    // Verify public gamelet-sourced director work retains exact sourceRef & sourceSnapshot
    const rPubWork = await getJson(rBase, `/api/works?workId=${encodeURIComponent(pubWorkId)}`);
    assert.equal(rPubWork.status, 200, JSON.stringify(rPubWork.data));
    assert.deepEqual(rPubWork.data.sourceRef, expectedSourceRef);
    assert.deepEqual(rPubWork.data.sourceSnapshot, expectedSourceSnapshot);

    // Verify catalog lists both restored works under same project/preset
    const rCatalog = await getJson(rBase, '/api/works?catalog=1');
    assert.equal(rCatalog.status, 200);
    assert.equal(rCatalog.data.projectId, projectId);
    const rWorkIds = new Set(rCatalog.data.works.map((w) => w.workId));
    assert.ok(rWorkIds.has(storyWorkId));
    assert.ok(rWorkIds.has(pubWorkId));

    // Verify offline asset byte-identical
    const rImgRes = await fetch(`${rBase}${uploadedUrl}`);
    assert.equal(rImgRes.status, 200);
    assert.deepEqual(Buffer.from(await rImgRes.arrayBuffer()), Buffer.from(TINY_PNG_B64, 'base64'));

    // Verify SQLite integrity_check ok on recovery DB
    const rDb = new DatabaseSync(receipt.recoveryDbPath, { readOnly: true });
    try {
      const integ = rDb.prepare('PRAGMA integrity_check').get();
      assert.equal(integ.integrity_check, 'ok');
    } finally {
      rDb.close();
    }

    // Verify original mutated source server remains unaffected by isolated restore
    assert.equal((await getJson(srcSrv.base, `/api/works?workId=${encodeURIComponent(storyWorkId)}`)).status, 404);
    assert.equal((await getJson(srcSrv.base, `/api/works?workId=${encodeURIComponent(pubWorkId)}`)).status, 404);
    assert.equal((await fetch(`${srcSrv.base}${uploadedUrl}`)).status, 404);
    const srcStoryAfter = await getJson(srcSrv.base, '/api/story-process/state');
    assert.equal(srcStoryAfter.status, 200, JSON.stringify(srcStoryAfter.data));
    assert.equal(srcStoryAfter.data.storyProcess.fabula.length, 0);
  } finally {
    if (restoredSrv) await restoredSrv.stop();
    if (dstSrv) await dstSrv.srv.stop();
    if (srcSrv) await srcSrv.srv.stop();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(dstDir, { recursive: true, force: true });
  }
});
