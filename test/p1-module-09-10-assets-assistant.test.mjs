import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  normalizeAssetMeta,
  filterAssetCatalog,
  parseProductionIntent,
  buildTargetSnapshot,
  evaluateTargetValidity,
  recoverJobsOnBoot,
  canTransitionJob,
} from '../src/core/production_assistant.mjs';
import { planOrphanGc } from '../src/core/asset_pipeline.mjs';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';

// Tiny 1x1 synthetic PNG (green pixel) — no copyrighted or external fixtures.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64');
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

// Distinct tiny 1x1 synthetic PNG (blue pixel)
const TINY_BLUE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';
const TINY_BLUE_DATA_URL = `data:image/png;base64,${TINY_BLUE_BASE64}`;

function makeIsolatedEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m09-10-'));
  const configPath = join(dir, 'app_config.json');
  const dataPath = join(dir, 'user_data.json');
  const dbPath = join(dir, 'rp_store.sqlite');
  const assetsDir = join(dir, 'assets');
  writeFileSync(configPath, JSON.stringify({ provider: 'offline', mode: 'test' }));
  writeFileSync(dataPath, JSON.stringify({}));
  return { dir, configPath, dataPath, dbPath, assetsDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function reqJson(base, path, opts = {}) {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: {
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function makeMockAdapter({ delayMs = 20, failOnce = false, pngBytes = TINY_BLUE_DATA_URL.split(',')[1] } = {}) {
  let calls = 0;
  const fn = async ({ outDir, name, n = 1, signal }) => {
    calls += 1;
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
          }, { once: true });
        }
      });
    }
    if (failOnce && calls === 1) throw new Error('MOCK_ADAPTER_BOOM');
    const files = [];
    for (let i = 0; i < n; i += 1) {
      const p = join(outDir, `${name}_${i}.png`);
      writeFileSync(p, Buffer.from(pngBytes, 'base64'));
      files.push(p);
    }
    return { files };
  };
  fn.getCalls = () => calls;
  return fn;
}

async function waitForJob(base, jobId, statuses = ['ready', 'failed', 'cancelled'], timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    if (r.status === 200 && statuses.includes(r.data?.job?.status)) return r.data.job;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`Job ${jobId} did not reach ${statuses.join('/')} in time`);
}

test('pure core: deterministic intent parser explains understood & unknowns honestly', () => {
  const plan = parseProductionIntent('为当前雨夜广场生成 6 张场景背景，横构图，保留原图', {
    providerMode: 'local_mock',
    costCap: 0.2,
    allowedReferences: [
      { assetId: 'a1', url: '/assets/a1.png', label: '参考图1' },
      { assetId: 's1', url: '/assets/secret.png', visibility: 'secret' },
    ],
  });
  assert.equal(plan.parserMode, 'deterministic');
  assert.equal(plan.assetKind, 'scene');
  assert.equal(plan.count, 4); // clamped
  assert.equal(plan.allowedReferences.length, 1); // secret filtered out
  assert.ok(plan.constraints.some((c) => c.includes('雨天')));
  assert.equal(plan.costEstimate.priceKnown, true);
  assert.equal(plan.costEstimate.total, 0);
  assert.equal(plan.costEstimate.currency, 'LOCAL_MOCK');
  assert.equal(plan.canExecute, true);

  // Audio requests must be explicitly rejected, never silently generate unrelated images
  const audioPlan = parseProductionIntent('为当前雨夜广场配乐 BGM', {
    providerMode: 'local_mock',
    costCap: 0.2,
  });
  assert.equal(audioPlan.audioRequested, true);
  assert.equal(audioPlan.canExecute, false);
  assert.ok(audioPlan.unknowns.some((u) => u.includes('音乐') || u.includes('音频')));

  const offline = parseProductionIntent('画一张人物立绘', { providerMode: 'offline' });
  assert.equal(offline.canExecute, false);
  assert.equal(offline.assetKind, 'actor');

  // External with NO trusted adapter pricing contract => UNKNOWN price (never fabricated $0.04)
  const extUnknown = parseProductionIntent('生成 2 张场景背景', { providerMode: 'external', costCap: 0.05 });
  assert.equal(extUnknown.costEstimate.priceKnown, false);
  assert.equal(extUnknown.costEstimate.total, null);
  assert.equal(extUnknown.costEstimate.perImage, null);
  assert.equal(extUnknown.costEstimate.currency, 'UNKNOWN');
  assert.equal(extUnknown.costEstimate.capEnforced, false);
  assert.equal(extUnknown.costEstimate.requiresUnknownPriceAck, true);

  // External with trusted adapter pricing contract => uses exact contract pricing
  const extKnown = parseProductionIntent('生成 4 张场景背景', {
    providerMode: 'external',
    costCap: 0.05,
    pricing: { perImage: 0.02, currency: 'USD', source: 'trusted_adapter_v1', capEnforced: false },
  });
  assert.equal(extKnown.costEstimate.priceKnown, true);
  assert.equal(extKnown.costEstimate.total, 0.08);
  assert.equal(extKnown.costEstimate.overCap, true);
  assert.equal(extKnown.costEstimate.capEnforced, false);
  assert.equal(extKnown.canExecute, false);
});

test('pure core: target validity keeps moved/renamed shots valid and refuses stale/locked/deleted/recreated', () => {
  const snap = buildTargetSnapshot({
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    targetType: 'shot', workId: 'w1', workRev: 2, shotId: 's1', shotGeneration: 'g1', shotIndex: 0, shotLabel: '旧名',
  });
  // Moved/renamed shot with same id/gen/rev remains valid
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: true, shotGeneration: 'g1', workRev: 2, locked: false,
  }).ok, true);

  // Stale workRev
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: true, shotGeneration: 'g1', workRev: 3, locked: false,
  }).status, 'stale');

  // Locked target
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: true, shotGeneration: 'g1', workRev: 2, locked: true,
  }).status, 'locked');

  // Deleted shot
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: false, workRev: 2,
  }).status, 'deleted');

  // Recreated generation
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'default', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: true, shotGeneration: 'g2', workRev: 2,
  }).status, 'recreated');

  // Scope mismatch
  assert.equal(evaluateTargetValidity(snap, {
    projectId: 'other', preset: 'windblume', epoch: 'ep1',
    workExists: true, shotExists: true, workRev: 2,
  }).status, 'scope_mismatch');
});

test('pure core: job transitions & restart recovery never auto-retry paid work', () => {
  assert.equal(canTransitionJob('queued', 'running'), true);
  assert.equal(canTransitionJob('ready', 'running'), false);
  const { jobs, recoveredCount } = recoverJobsOnBoot({
    j1: { jobId: 'j1', status: 'running', candidates: [{ assetId: 'a1', url: '/assets/a1.png' }] },
    j2: { jobId: 'j2', status: 'queued', candidates: [] },
    j3: { jobId: 'j3', status: 'ready', candidates: [{ assetId: 'a2', url: '/assets/a2.png' }] },
  }, 12345);
  assert.equal(recoveredCount, 2);
  assert.equal(jobs.j1.status, 'failed');
  assert.equal(jobs.j1.errorCode, 'SERVER_RESTARTED');
  assert.equal(jobs.j1.candidates.length, 1); // preserved
  assert.equal(jobs.j2.status, 'failed');
  assert.equal(jobs.j3.status, 'ready');
});

test('pure core: GC protection preserves originals, job candidates, and job refs', () => {
  const stored = [
    { assetId: 'orig1', url: '/assets/orig1.png', sizeBytes: 10 },
    { assetId: 'cand1', url: '/assets/cand1.png', sizeBytes: 20 },
    { assetId: 'orph1', url: '/assets/orph1.png', sizeBytes: 30 },
  ];
  const studioState = {
    assetMeta: { orig1: { url: '/assets/orig1.png', origin: 'original', protected: true } },
    productionJobs: {
      job_abc: { jobId: 'job_abc', candidates: [{ assetId: 'cand1', url: '/assets/cand1.png' }], allowedReferences: [] },
    },
  };
  const plan = planOrphanGc(stored, studioState, {});
  assert.deepEqual(plan.referencedIds, ['cand1', 'orig1']);
  assert.deepEqual(plan.deletableIds, ['orph1']);
});

test('pure core: normalizeAssetMeta & filterAssetCatalog', () => {
  const m = normalizeAssetMeta(
    { origin: 'original', label: '主图', license: 'CC0', tags: ['雨夜'] },
    { assetId: 'a1', mime: 'image/png', url: '/assets/a1.png' },
  );
  assert.equal(m.protected, true);
  assert.equal(m.immutable, true);
  const m2 = normalizeAssetMeta(
    { origin: 'imported', label: '闲置' },
    { assetId: 'a2', mime: 'image/png', url: '/assets/a2.png' },
  );
  const filtered = filterAssetCatalog([
    { assetId: 'a1', filename: 'a1.png', url: '/assets/a1.png', mime: 'image/png', refCount: 1, protected: true, meta: m },
    { assetId: 'a2', filename: 'a2.png', url: '/assets/a2.png', mime: 'image/png', refCount: 0, protected: false, meta: m2 },
  ], { q: '雨夜', origin: 'original' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].assetId, 'a1');
});

test('server integration: offline import -> plan honesty -> GC protection & project mismatch', async () => {
  const env = makeIsolatedEnv();
  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Offline provider honestly disclosed
    const st = await reqJson(base, '/api/production/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.provider.configured, false);
    assert.equal(st.data.provider.mode, 'offline');

    // Submitting a job offline returns 503
    const denied = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({ confirmed: true, prompt: '生成场景图', assetKind: 'scene' }),
    });
    assert.equal(denied.status, 503);
    assert.equal(denied.data.code, 'PROVIDER_UNAVAILABLE');

    // Standalone local import works without model
    const imp = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({ filename: 'orig.png', dataUrl: TINY_PNG_DATA_URL, origin: 'original', label: '合成原图', license: 'CC0-test' }),
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.data.meta.origin, 'original');
    assert.equal(imp.data.meta.protected, true);

    // Search library finds it
    const lib = await reqJson(base, '/api/production/library?q=合成原图&origin=original');
    assert.equal(lib.status, 200);
    assert.equal(lib.data.filteredCount, 1);
    assert.equal(lib.data.items[0].assetId, imp.data.assetId);

    // GC refuses deleting protected original
    const gcOrig = await reqJson(base, '/api/assets/gc', {
      method: 'POST',
      body: JSON.stringify({ dryRun: false, assetIds: [imp.data.assetId] }),
    });
    assert.equal(gcOrig.status, 409);
    assert.equal(gcOrig.data.code, 'ASSET_REFERENCED');

    // GC refuses project mismatch
    const gcMismatch = await reqJson(base, '/api/assets/gc', {
      method: 'POST',
      body: JSON.stringify({ dryRun: false, projectId: 'foreign-project', assetIds: [] }),
    });
    assert.equal(gcMismatch.status, 409);
    assert.equal(gcMismatch.data.code, 'PROJECT_MISMATCH');
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test('server integration: full local mock job -> cancel/retry -> stale/locked refusal -> receipt adopt -> restart survival', async () => {
  const env = makeIsolatedEnv();
  const mock = makeMockAdapter({ delayMs: 40, failOnce: true });
  let srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
    imageGenerator: mock,
  });
  let port = (await srv.start(0)).port;
  let base = `http://127.0.0.1:${port}`;
  let workId;
  let shotId;
  let clipId;
  let candAssetId;
  let candUrl;
  let jobId;
  try {
    // 1. Create an independent work with multitrack timeline
    const rawBoard = makeBoard('旁白：雨夜风花广场，灯火初明。\n旅人：等等，前面有人！', { style: 'film' });
    const tl = buildTimelineFromShots(rawBoard);
    const board = { ...rawBoard, timeline: tl };
    const createdWork = await reqJson(base, '/api/works', {
      method: 'POST',
      body: JSON.stringify({ op: 'copy', projectId: 'default', preset: 'windblume', title: '测试演出', board, text: '旁白：雨夜风花广场，灯火初明。' }),
    });
    assert.equal(createdWork.status, 200);
    workId = createdWork.data.workId;
    shotId = createdWork.data.board.shots[0].id;
    clipId = createdWork.data.board.timeline.clips[0].id;
    const rev1 = createdWork.data.rev;

    // 2. Plan rejects unconfirmed job submission & audio requests
    const st = await reqJson(base, '/api/production/status');
    assert.equal(st.status, 200);
    const epoch = st.data.epoch;

    const noConfirm = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({ prompt: '为雨夜广场生成 1 张背景', assetKind: 'scene', target: { workId, shotId, clipId } }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.data.code, 'CONFIRM_REQUIRED');

    const audioRejected = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        commandId: 'cmd-audio-reject-1',
        projectId: 'default',
        epoch,
        prompt: '为雨夜广场生成配乐 BGM',
        assetKind: 'scene',
        target: { workId, shotId, clipId },
      }),
    });
    assert.equal(audioRejected.status, 400);
    assert.equal(audioRejected.data.code, 'UNSUPPORTED_AUDIO_REQUEST');
    assert.equal(mock.getCalls(), 0);

    // 3. Submit job with stable commandId/projectId/epoch (mock fails once -> NO auto retry)
    const j1Payload = {
      confirmed: true,
      commandId: 'cmd-job-create-1',
      projectId: 'default',
      epoch,
      prompt: '为雨夜广场生成 1 张背景场景',
      assetKind: 'scene',
      target: { workId, shotId, clipId, field: 'sceneId' },
    };
    const j1Res = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify(j1Payload),
    });
    assert.equal(j1Res.status, 201);
    const failedJob = await waitForJob(base, j1Res.data.job.jobId);
    assert.equal(failedJob.status, 'failed');
    assert.equal(mock.getCalls(), 1); // no auto retry!

    // 3b. Idempotent replay of exact job creation payload returns same jobId & zero extra adapter calls
    const j1Replay = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify(j1Payload),
    });
    assert.equal(j1Replay.status, 200);
    assert.equal(j1Replay.data.replayed, true);
    assert.equal(j1Replay.data.job.jobId, failedJob.jobId);
    assert.equal(mock.getCalls(), 1);

    // 3c. Reusing same commandId with alternate payload returns 409 COMMAND_CONFLICT
    const j1Conflict = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({ ...j1Payload, prompt: '完全不同的另一个提示词' }),
    });
    assert.equal(j1Conflict.status, 409);
    assert.equal(j1Conflict.data.code, 'COMMAND_CONFLICT');
    assert.equal(mock.getCalls(), 1);

    // 4. Explicit retry succeeds and registers candidate protected from GC
    const retryRes = await reqJson(base, `/api/production/jobs/${failedJob.jobId}/retry`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true, commandId: 'cmd-job-retry-1', projectId: 'default', epoch }),
    });
    assert.equal(retryRes.status, 201);
    const readyJob = await waitForJob(base, retryRes.data.job.jobId);
    assert.equal(readyJob.status, 'ready');
    assert.equal(readyJob.candidates.length, 1);
    jobId = readyJob.jobId;
    candAssetId = readyJob.candidates[0].assetId;
    candUrl = readyJob.candidates[0].url;

    // Candidate is protected from orphan GC
    const gcCand = await reqJson(base, '/api/assets/gc', {
      method: 'POST',
      body: JSON.stringify({ dryRun: false, assetIds: [candAssetId] }),
    });
    assert.equal(gcCand.status, 409);
    assert.equal(gcCand.data.code, 'ASSET_REFERENCED');

    // 5. Mutate target (lock shot) -> adopt is refused
    const lockedBoard = {
      ...createdWork.data.board,
      shots: createdWork.data.board.shots.map((s, i) => (i === 0 ? { ...s, locked: true } : s)),
    };
    const lockSave = await reqJson(base, '/api/works', {
      method: 'POST',
      body: JSON.stringify({
        workId, projectId: 'default', preset: 'windblume', expectedRev: rev1,
        board: lockedBoard, text: '旁白：雨夜风花广场，灯火初明。',
      }),
    });
    assert.equal(lockSave.status, 200);
    const rev2 = lockSave.data.rev;

    const refusedLock = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify({
        assetId: candAssetId, jobId, freshConfirm: true, expectedRev: rev2,
        commandId: 'cmd-adopt-lock', projectId: 'default', epoch,
      }),
    });
    assert.equal(refusedLock.status, 409);
    assert.equal(refusedLock.data.code, 'TARGET_LOCKED');

    // 6. Unlock target -> stale adopt (without freshConfirm) is refused
    const unlockedBoard = {
      ...lockSave.data.board,
      shots: lockSave.data.board.shots.map((s, i) => (i === 0 ? { ...s, locked: false } : s)),
    };
    const unlockSave = await reqJson(base, '/api/works', {
      method: 'POST',
      body: JSON.stringify({
        workId, projectId: 'default', preset: 'windblume', expectedRev: rev2,
        board: unlockedBoard, text: '旁白：雨夜风花广场，灯火初明。',
      }),
    });
    assert.equal(unlockSave.status, 200);
    const rev3 = unlockSave.data.rev;

    const refusedStale = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify({ assetId: candAssetId, jobId, commandId: 'cmd-adopt-stale', projectId: 'default', epoch }),
    });
    assert.equal(refusedStale.status, 409);
    assert.equal(refusedStale.data.code, 'TARGET_STALE');

    // 6b. Missing explicit commandId/projectId/epoch is refused (no random minting)
    const missingCmd = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify({ assetId: candAssetId, jobId, freshConfirm: true, expectedRev: rev3, field: 'sceneId' }),
    });
    assert.equal(missingCmd.status, 400);
    assert.equal(missingCmd.data.code, 'INVALID_COMMAND_ID');

    // 7. Fresh explicit adopt succeeds with command receipt and idempotent replay BEFORE version check
    const commandId = 'cmd-adopt-001';
    const adoptPayload = {
      assetId: candAssetId, jobId, freshConfirm: true, expectedRev: rev3,
      commandId, projectId: 'default', epoch, field: 'sceneId',
    };
    const adopted = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify(adoptPayload),
    });
    assert.equal(adopted.status, 200);
    assert.equal(adopted.data.ok, true);
    assert.equal(adopted.data.rev, rev3 + 1);
    assert.ok(adopted.data.receipt?.commandId === commandId);
    assert.equal(adopted.data.board.shots[0].sceneId, candUrl);

    // Exact replay returns same receipt without bumping rev (even though work rev has moved forward!)
    const replayed = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify(adoptPayload),
    });
    assert.equal(replayed.status, 200);
    assert.equal(replayed.data.replayed, true);
    assert.equal(replayed.data.rev, rev3 + 1);

    // Alternate payload with same commandId returns 409 COMMAND_CONFLICT
    const adoptConflict = await reqJson(base, '/api/production/adopt/apply', {
      method: 'POST',
      body: JSON.stringify({ ...adoptPayload, field: 'actorId' }),
    });
    assert.equal(adoptConflict.status, 409);
    assert.equal(adoptConflict.data.code, 'COMMAND_CONFLICT');

    // 8. Cancel queued/running job discloses billing note
    const slowJobRes = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true, commandId: 'cmd-job-slow-cancel', projectId: 'default', epoch,
        prompt: '生成慢速背景图', assetKind: 'scene', target: { workId, shotId },
      }),
    });
    assert.equal(slowJobRes.status, 201);
    const cancelRes = await reqJson(base, `/api/production/jobs/${slowJobRes.data.job.jobId}/cancel`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.job.status, 'cancelled');
    assert.ok(String(cancelRes.data.disclosure || '').includes('计费'));
  } finally {
    await srv.stop();
  }

  // 9. Restart server and verify durability (job, candidate, adopted work all survive)
  srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
  });
  port = (await srv.start(0)).port;
  base = `http://127.0.0.1:${port}`;
  try {
    const workAfter = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
    assert.equal(workAfter.status, 200);
    assert.equal(workAfter.data.board.shots[0].sceneId, candUrl);

    const jobAfter = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(jobAfter.status, 200);
    assert.equal(jobAfter.data.job.status, 'ready');
    assert.equal(jobAfter.data.job.candidates[0].assetId, candAssetId);

    const libAfter = await reqJson(base, `/api/production/library?q=${encodeURIComponent(candAssetId)}`);
    assert.equal(libAfter.status, 200);
    assert.equal(libAfter.data.items.length, 1);
    assert.ok(libAfter.data.items[0].usages.some((u) => u.kind === 'work' && u.id === workId));
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test('server integration: delayed mock job survives project switch A -> B -> A without cross-project disclosure', async () => {
  const env = makeIsolatedEnv();
  const mock = makeMockAdapter({ delayMs: 250 });
  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
    imageGenerator: mock,
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. In project A (default), read epoch and start delayed job
    const stA = await reqJson(base, '/api/production/status');
    assert.equal(stA.status, 200);
    assert.equal(stA.data.projectId, 'default');
    const jobRes = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        commandId: 'cmd-switch-job-a',
        projectId: 'default',
        epoch: stA.data.epoch,
        prompt: '为工程 A 生成 1 张场景背景',
        assetKind: 'scene',
      }),
    });
    assert.equal(jobRes.status, 201);
    const jobIdA = jobRes.data.job.jobId;

    // 2. Import & switch to project B while A's job is still running
    const importB = await reqJson(base, '/api/projects/import', {
      method: 'POST',
      body: JSON.stringify({ id: 'proj_b', name: '工程 B' }),
    });
    assert.equal(importB.status, 200);
    assert.equal(importB.data.activeId, 'proj_b');

    // 3. Project B must NOT see A's job or read its details
    const listB = await reqJson(base, '/api/production/jobs');
    assert.equal(listB.status, 200);
    assert.equal(listB.data.projectId, 'proj_b');
    assert.equal(listB.data.jobs.length, 0);

    const getAFromB = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobIdA)}`);
    assert.equal(getAFromB.status, 404);

    // Wait long enough for A's delayed job to complete while B is active
    await new Promise((r) => setTimeout(r, 380));

    // B still must NOT see A's completed job or candidates
    const listBAfter = await reqJson(base, '/api/production/jobs');
    assert.equal(listBAfter.data.jobs.length, 0);

    // 4. Switch back to project A -> A's job & candidate remain intact and ready!
    const switchA = await reqJson(base, '/api/projects/switch', {
      method: 'POST',
      body: JSON.stringify({ id: 'default' }),
    });
    assert.equal(switchA.status, 200);
    assert.equal(switchA.data.activeId, 'default');

    const jobA = await waitForJob(base, jobIdA, ['ready']);
    assert.equal(jobA.projectId, 'default');
    assert.equal(jobA.status, 'ready');
    assert.equal(jobA.candidates.length, 1);
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test('server integration: asset dedup preserves immutable provenance across projects A and B', async () => {
  const env = makeIsolatedEnv();
  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Project A imports PNG as protected original
    const impA = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'hero_a.png',
        dataUrl: TINY_PNG_DATA_URL,
        origin: 'original',
        source: 'project_a_author',
        license: 'CC-BY-A',
        label: 'A工程原图',
      }),
    });
    assert.equal(impA.status, 200);
    assert.equal(impA.data.deduplicated, false);
    const assetId = impA.data.assetId;

    // 2. Switch to Project B and import identical bytes with different metadata
    const importB = await reqJson(base, '/api/projects/import', {
      method: 'POST',
      body: JSON.stringify({ id: 'proj_dedup_b', name: '去重工程 B' }),
    });
    assert.equal(importB.status, 200);

    const impB = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'copy_b.png',
        dataUrl: TINY_PNG_DATA_URL,
        origin: 'imported',
        source: 'project_b_import',
        license: 'MIT-B',
        label: 'B工程副本',
      }),
    });
    assert.equal(impB.status, 200);
    assert.equal(impB.data.deduplicated, true);
    assert.equal(impB.data.assetId, assetId);
    assert.equal(impB.data.meta.projectId, 'proj_dedup_b');
    assert.equal(impB.data.meta.label, 'B工程副本');
    assert.equal(impB.data.meta.license, 'MIT-B');
    // Must not leak owner project's provenance dictionary
    assert.equal(impB.data.meta.projectAssociations, undefined);

    // B's library sees B's scoped metadata
    const libB = await reqJson(base, `/api/production/library?q=${encodeURIComponent(assetId)}`);
    assert.equal(libB.status, 200);
    assert.equal(libB.data.items.length, 1);
    assert.equal(libB.data.items[0].meta.label, 'B工程副本');
    assert.equal(libB.data.items[0].meta.license, 'MIT-B');
    assert.equal(libB.data.items[0].meta.source, 'project_b_import');

    // 3. Switch back to Project A -> A's original metadata & protection remain completely untouched!
    await reqJson(base, '/api/projects/switch', {
      method: 'POST',
      body: JSON.stringify({ id: 'default' }),
    });
    const libA = await reqJson(base, `/api/production/library?q=${encodeURIComponent(assetId)}`);
    assert.equal(libA.status, 200);
    assert.equal(libA.data.items.length, 1);
    assert.equal(libA.data.items[0].meta.projectId, 'default');
    assert.equal(libA.data.items[0].meta.origin, 'original');
    assert.equal(libA.data.items[0].meta.protected, true);
    assert.equal(libA.data.items[0].meta.source, 'project_a_author');
    assert.equal(libA.data.items[0].meta.license, 'CC-BY-A');
    assert.equal(libA.data.items[0].meta.label, 'A工程原图');
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test('server integration: external adapter without pricing contract reports unknown price & requires explicit ack', async () => {
  const env = makeIsolatedEnv();
  const fakeAdapterPath = join(env.dir, 'fake_external_adapter.mjs');
  writeFileSync(fakeAdapterPath, 'export async function generateImage() { throw new Error("MUST_NOT_CALL"); }\n');
  const prevAdapter = process.env.P1_IMAGE_ADAPTER;
  process.env.P1_IMAGE_ADAPTER = fakeAdapterPath;
  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const st = await reqJson(base, '/api/production/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.provider.mode, 'external');
    assert.equal(st.data.provider.pricing.known, false);
    assert.equal(st.data.provider.pricing.perImage, null);

    const plan = await reqJson(base, '/api/production/assistant/plan', {
      method: 'POST',
      body: JSON.stringify({ intent: '生成 2 张场景背景', assetKind: 'scene', costCap: 0.05 }),
    });
    assert.equal(plan.status, 200);
    assert.equal(plan.data.plan.costEstimate.priceKnown, false);
    assert.equal(plan.data.plan.costEstimate.total, null);
    assert.equal(plan.data.plan.costEstimate.capEnforced, false);
    assert.equal(plan.data.plan.costEstimate.requiresUnknownPriceAck, true);

    // Submitting without unknown price ack & user cap disclaimer must fail 400 (zero adapter calls)
    const refused = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        commandId: 'cmd-ext-no-ack',
        projectId: 'default',
        epoch: st.data.epoch,
        prompt: '生成 1 张场景背景',
        assetKind: 'scene',
        costCap: 0.05,
      }),
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.code, 'UNKNOWN_PRICE_ACK_REQUIRED');
  } finally {
    if (prevAdapter === undefined) delete process.env.P1_IMAGE_ADAPTER;
    else process.env.P1_IMAGE_ADAPTER = prevAdapter;
    await srv.stop();
    env.cleanup();
  }
});

test('server integration: library import status limits and actionable validation errors', async () => {
  const env = makeIsolatedEnv();
  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
  });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const st = await reqJson(base, '/api/production/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.projectLabel, '默认工程');
    assert.equal(st.data.importLimits.maxAssetBytes, 2 * 1024 * 1024);
    assert.equal(st.data.importLimits.maxBodyBytes, 4 * 1024 * 1024);
    assert.equal(st.data.importLimits.mode, 'sequential_single_file');
    assert.ok(st.data.importLimits.acceptMimes.includes('image/png'));

    // 1. Valid import works with trimmed metadata and leaves no work/actor auto-binding
    const ok1 = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'batch_valid.png',
        dataUrl: TINY_PNG_DATA_URL,
        label: '  批量有效图  ',
        license: '  local-cc0  ',
        origin: 'original',
      }),
    });
    assert.equal(ok1.status, 200);
    assert.equal(ok1.data.deduplicated, false);
    assert.equal(ok1.data.meta.label, '批量有效图');
    assert.equal(ok1.data.meta.license, 'local-cc0');
    assert.equal(ok1.data.meta.origin, 'original');
    assert.equal(ok1.data.meta.protected, true);

    // 2. Duplicate reuses existing assetId without creating a second asset
    const dup1 = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'batch_dup.png',
        dataUrl: TINY_PNG_DATA_URL,
        label: '重复副本',
        origin: 'imported',
      }),
    });
    assert.equal(dup1.status, 200);
    assert.equal(dup1.data.deduplicated, true);
    assert.equal(dup1.data.assetId, ok1.data.assetId);

    // 3. Invalid MIME rejected with actionable message
    const badMime = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'bad.svg',
        dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`,
      }),
    });
    assert.equal(badMime.status, 400);
    assert.equal(badMime.data.code, 'INVALID_MIME');
    assert.ok(badMime.data.message.includes('不支持'));

    // 4. Oversized payload (> maxAssetBytes 2 MiB) rejected clearly with ASSET_TOO_LARGE
    const tooBigBytes = Buffer.alloc(2 * 1024 * 1024 + 1024, 0x41);
    const tooBig = await reqJson(base, '/api/production/library/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'too_big.png',
        dataUrl: `data:image/png;base64,${tooBigBytes.toString('base64')}`,
      }),
    });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.data.code, 'ASSET_TOO_LARGE');
    assert.ok(tooBig.data.message.includes('上限'));

    // 5. Existing valid import remains intact and unreferenced after failures
    const lib = await reqJson(base, '/api/production/library');
    assert.equal(lib.status, 200);
    assert.equal(lib.data.projectLabel, '默认工程');
    assert.equal(lib.data.items.length, 1);
    assert.equal(lib.data.items[0].assetId, ok1.data.assetId);
    assert.equal(lib.data.items[0].usages.length, 0);
  } finally {
    await srv.stop();
    env.cleanup();
  }
});
