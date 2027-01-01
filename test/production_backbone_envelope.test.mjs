import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { PRODUCTION_MODULE_VERSION } from '../src/core/production_assistant.mjs';
import { PROVIDER_KEYS } from '../src/core/module_runtime.mjs';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';

const TINY_PNG = 'data:image/png;base64,'
  + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function readKv(dbPath, key) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  } finally {
    db.close();
  }
}

function writeKv(dbPath, key, value) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('INSERT INTO rp_kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  } finally {
    db.close();
  }
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-prod-bb-'));
  const dbPath = join(dir, 'test.sqlite');
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath, safeMode: true });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    await fn(req, dbPath);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seedAssetAndWork(req) {
  const st = await req('GET', '/api/production/status');
  assert.equal(st.status, 200);
  const { projectId, preset, epoch } = st.data;

  const imp = await req('POST', '/api/production/library/import', {
    dataUrl: TINY_PNG,
    filename: 'bb_cand.png',
    label: '背板测试图',
    origin: 'derived',
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.ok, true);

  const rawBoard = makeBoard('旁白：测试镜头。', { style: 'film' });
  const tl = buildTimelineFromShots(rawBoard);
  const board = { ...rawBoard, timeline: tl };
  const created = await req('POST', '/api/works', {
    op: 'copy',
    projectId,
    preset,
    title: '背板测试作品',
    board,
    text: '旁白：测试镜头。',
  });
  assert.equal(created.status, 200);
  const work = created.data;
  const shotId = work.board.shots[0].id;
  return {
    projectId, preset, epoch, assetId: imp.data.assetId, assetUrl: imp.data.url,
    workId: work.workId, workRev: work.rev, shotId,
  };
}

test('production backbone envelope: assistant/plan and adopt/preview are read-only with stable planId', async () => {
  await withServer(async (req, dbPath) => {
    const { projectId, preset, epoch, assetId, workId, workRev, shotId } = await seedAssetAndWork(req);
    const kvBefore = {
      jobs: readKv(dbPath, 'production_jobs_v1'),
      receipts: readKv(dbPath, 'production_module_receipts'),
      work: readKv(dbPath, `director_work_${workId}`),
      index: readKv(dbPath, 'director_work_index'),
    };

    const target = { targetType: 'shot', workId, workRev, shotId, field: 'sceneId', label: '测试镜头' };
    const ap1 = await req('POST', '/api/production/assistant/plan', {
      intent: '生成一张蒙德广场场景图',
      assetKind: 'scene',
      target,
      seed: 'prod-seed-1',
    });
    const ap2 = await req('POST', '/api/production/assistant/plan', {
      intent: '生成一张蒙德广场场景图',
      assetKind: 'scene',
      target,
      seed: 'prod-seed-1',
    });
    assert.equal(ap1.status, 200);
    assert.equal(ap1.data.ok, true);
    assert.equal(ap1.data.persisted, false);
    assert.equal(ap1.data.backbonePlan.schema, 'p1.backbone_plan.v1');
    assert.equal(ap1.data.backbonePlan.providerId, 'studio.production');
    assert.equal(ap1.data.backbonePlan.providerVersion, PRODUCTION_MODULE_VERSION);
    assert.equal(ap1.data.backbonePlan.ruleVersion, PRODUCTION_MODULE_VERSION);
    assert.equal(ap1.data.backbonePlan.scope, 'production');
    assert.equal(ap1.data.backbonePlan.seed, 'prod-seed-1');
    assert.equal(ap1.data.planId, ap1.data.backbonePlan.planId);
    assert.equal(ap1.data.planId, ap2.data.planId);
    assert.deepEqual(ap1.data.backbonePlan, ap2.data.backbonePlan);
    // Existing plan field stays untouched as parsed intent.
    assert.equal(ap1.data.plan.assetKind, 'scene');

    const snapshot = {
      projectId, preset, epoch, targetType: 'shot',
      workId, workRev, shotId, shotGeneration: '', shotLocked: false, clipId: null, field: 'sceneId',
    };
    const pr1 = await req('POST', '/api/production/adopt/preview', {
      assetId, targetSnapshot: snapshot, seed: 'adopt-seed-1',
    });
    const pr2 = await req('POST', '/api/production/adopt/preview', {
      assetId, targetSnapshot: snapshot, seed: 'adopt-seed-1',
    });
    assert.equal(pr1.status, 200);
    assert.equal(pr1.data.ok, true);
    assert.equal(pr1.data.persisted, false);
    assert.equal(pr1.data.canAdopt, true);
    assert.equal(pr1.data.plan.schema, 'p1.backbone_plan.v1');
    assert.equal(pr1.data.plan.providerId, 'studio.production');
    assert.equal(pr1.data.plan.providerVersion, PRODUCTION_MODULE_VERSION);
    assert.equal(pr1.data.plan.ruleVersion, PRODUCTION_MODULE_VERSION);
    assert.equal(pr1.data.plan.scope, 'production');
    assert.equal(pr1.data.plan.at, workRev);
    assert.equal(pr1.data.plan.seed, 'adopt-seed-1');
    assert.equal(pr1.data.planId, pr1.data.plan.planId);
    assert.equal(pr1.data.planId, pr2.data.planId);
    assert.deepEqual(pr1.data.plan, pr2.data.plan);
    assert.deepEqual(pr1.data.backbonePlan, pr1.data.plan);

    // Zero writes occurred during assistant/plan or adopt/preview.
    assert.deepEqual(readKv(dbPath, 'production_jobs_v1'), kvBefore.jobs);
    assert.deepEqual(readKv(dbPath, 'production_module_receipts'), kvBefore.receipts);
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), kvBefore.work);
    assert.deepEqual(readKv(dbPath, 'director_work_index'), kvBefore.index);
  });
});

test('production backbone envelope: adopt/apply idempotency, conflict, and tamper rejection', async () => {
  await withServer(async (req, dbPath) => {
    const { projectId, preset, epoch, assetId, assetUrl, workId, workRev, shotId } = await seedAssetAndWork(req);
    const snapshot = {
      projectId, preset, epoch, targetType: 'shot',
      workId, workRev, shotId, shotGeneration: '', shotLocked: false, clipId: null, field: 'sceneId',
    };
    const preview = await req('POST', '/api/production/adopt/preview', {
      assetId, targetSnapshot: snapshot, seed: 'adopt-apply-seed',
    });
    assert.equal(preview.status, 200);
    const plan = preview.data.plan;

    const workBefore = readKv(dbPath, `director_work_${workId}`);
    const indexBefore = readKv(dbPath, 'director_work_index');
    const receiptsBefore = readKv(dbPath, 'production_module_receipts');

    const tamperedCases = [
      ['invalid_plan_envelope', { schema: 'wrong.v1', planId: '' }],
      ['provider_mismatch', { ...plan, providerId: 'evil.production' }],
      ['version_mismatch', { ...plan, ruleVersion: '9.9.9' }],
      ['version_mismatch', { ...plan, providerVersion: '2.0.0' }],
      ['scope_mismatch', { ...plan, scope: 'other_scope' }],
      ['base_rev_mismatch', { ...plan, at: workRev + 5 }],
      ['seed_invalid', { ...plan, seed: 123 }],
      ['canonical_plan_mismatch', { ...plan, planId: '0'.repeat(64) }],
      ['canonical_plan_mismatch', { ...plan, input: { ...plan.input, field: 'actorId' } }],
    ];
    for (let i = 0; i < tamperedCases.length; i += 1) {
      const [reason, badPlan] = tamperedCases[i];
      const rej = await req('POST', '/api/production/adopt/apply', {
        commandId: `prod_bb_tamper_${i}`,
        projectId,
        epoch,
        assetId,
        targetSnapshot: snapshot,
        plan: badPlan,
        authorization: { observer: 'author' },
      });
      assert.equal(rej.status, 409, `expected 409 for ${reason}`);
      assert.equal(rej.data.code, 'PLAN_TAMPERED');
      assert.equal(rej.data.reason, reason);
    }

    // Authoritative state deeply unchanged after every tampered rejection.
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), workBefore);
    assert.deepEqual(readKv(dbPath, 'director_work_index'), indexBefore);
    assert.deepEqual(readKv(dbPath, 'production_module_receipts'), receiptsBefore);

    // Valid apply settles once.
    const apply1 = await req('POST', '/api/production/adopt/apply', {
      commandId: 'prod_bb_ok_1',
      projectId,
      epoch,
      assetId,
      targetSnapshot: snapshot,
      plan,
      authorization: { observer: 'author' },
    });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.data.ok, true);
    assert.equal(apply1.data.replayed, false);
    assert.equal(apply1.data.assetUrl, assetUrl);
    assert.equal(apply1.data.receipt.schema, 'p1.backbone_receipt.v1');
    assert.equal(apply1.data.receipt.planId, plan.planId);
    assert.equal(apply1.data.receipt.committed, true);
    const revAfterApply = apply1.data.rev;
    assert.equal(revAfterApply, workRev + 1);

    const workAfter = readKv(dbPath, `director_work_${workId}`);
    const indexAfter = readKv(dbPath, 'director_work_index');

    // Exact replay returns replayed:true without settling again.
    const replay = await req('POST', '/api/production/adopt/apply', {
      commandId: 'prod_bb_ok_1',
      projectId,
      epoch,
      assetId,
      targetSnapshot: snapshot,
      plan,
      authorization: { observer: 'author' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.ok, true);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.receipt.planId, plan.planId);
    assert.equal(replay.data.rev, revAfterApply);
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), workAfter);
    assert.deepEqual(readKv(dbPath, 'director_work_index'), indexAfter);

    // Reusing commandId with a different plan returns 409 COMMAND_CONFLICT.
    const otherPreview = await req('POST', '/api/production/adopt/preview', {
      assetId, targetSnapshot: snapshot, seed: 'adopt-apply-seed-2',
    });
    assert.equal(otherPreview.status, 200);
    assert.notEqual(otherPreview.data.planId, plan.planId);
    const conflict = await req('POST', '/api/production/adopt/apply', {
      commandId: 'prod_bb_ok_1',
      projectId,
      epoch,
      assetId,
      targetSnapshot: snapshot,
      plan: otherPreview.data.plan,
      authorization: { observer: 'author' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'COMMAND_CONFLICT');
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), workAfter);
    assert.deepEqual(readKv(dbPath, 'director_work_index'), indexAfter);
  });
});

test('production backbone envelope: module gate 503 disabled and 409 version mismatch preserve state', async () => {
  await withServer(async (req, dbPath) => {
    const { projectId, preset, epoch, assetId, workId, workRev, shotId } = await seedAssetAndWork(req);
    const snapshot = {
      projectId, preset, epoch, targetType: 'shot',
      workId, workRev, shotId, shotGeneration: '', shotLocked: false, clipId: null, field: 'sceneId',
    };
    const preview = await req('POST', '/api/production/adopt/preview', {
      assetId, targetSnapshot: snapshot, seed: 'gate-seed',
    });
    assert.equal(preview.status, 200);
    const workBefore = readKv(dbPath, `director_work_${workId}`);

    writeKv(dbPath, PROVIDER_KEYS.production, {
      enabled: false,
      providerId: 'studio.production',
      version: PRODUCTION_MODULE_VERSION,
      label: 'disabled test',
    });
    const disabled = await req('POST', '/api/production/adopt/apply', {
      commandId: 'prod_bb_gate_503',
      projectId,
      epoch,
      assetId,
      targetSnapshot: snapshot,
      plan: preview.data.plan,
      authorization: { observer: 'author' },
    });
    assert.equal(disabled.status, 503);
    assert.equal(disabled.data.code, 'PROVIDER_DISABLED');
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), workBefore);

    writeKv(dbPath, PROVIDER_KEYS.production, {
      enabled: true,
      providerId: 'studio.production',
      version: '2.0.0',
      label: 'mismatch test',
    });
    const mismatch = await req('POST', '/api/production/adopt/apply', {
      commandId: 'prod_bb_gate_409',
      projectId,
      epoch,
      assetId,
      targetSnapshot: snapshot,
      plan: preview.data.plan,
      authorization: { observer: 'author' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.data.code, 'PROVIDER_VERSION_MISMATCH');
    assert.deepEqual(readKv(dbPath, `director_work_${workId}`), workBefore);
  });
});
