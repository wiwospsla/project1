import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createProductionController } from '../src/ui/routes/production_routes.mjs';
import { CANCEL_BILLING_NOTICE } from '../src/core/production_assistant.mjs';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';

// Tiny 1x1 synthetic PNG (blue pixel) — no external or copyrighted fixtures.
const TINY_BLUE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';
const TINY_BLUE_BYTES = Buffer.from(TINY_BLUE_BASE64, 'base64');

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeIsolatedEnv(prefix = 'p1-prod-cancel-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const configPath = join(dir, 'app_config.json');
  const dataPath = join(dir, 'user_data.json');
  const dbPath = join(dir, 'rp_store.sqlite');
  const assetsDir = join(dir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ provider: 'offline', mode: 'test' }));
  writeFileSync(dataPath, JSON.stringify({}));
  return {
    dir,
    configPath,
    dataPath,
    dbPath,
    assetsDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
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

async function createTargetWork(base, { title = '取消测试作品', text = '旁白：清晨风花广场，测试镜头。' } = {}) {
  const rawBoard = makeBoard(text, { style: 'film', actorId: 'venti' });
  const board = { ...rawBoard, timeline: buildTimelineFromShots(rawBoard) };
  const created = await reqJson(base, '/api/works', {
    method: 'POST',
    body: JSON.stringify({
      op: 'copy',
      projectId: 'default',
      preset: 'windblume',
      title,
      board,
      text,
    }),
  });
  assert.equal(created.status, 200);
  assert.ok(created.data?.workId);
  const shotId = created.data.board.shots[0].id;
  const clipId = created.data.board.timeline.clips[0].id;
  return { workId: created.data.workId, shotId, clipId, rev: created.data.rev, board: created.data.board };
}

async function waitUntil(predicate, { timeoutMs = 4000, intervalMs = 10, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeStubRouteCtx({ assetRoot, onAssetMetaInsert } = {}) {
  const kv = new Map();
  const assets = [];
  const assetExtensions = new Map([
    ['image/png', '.png'],
    ['image/jpeg', '.jpg'],
    ['image/webp', '.webp'],
    ['image/gif', '.gif'],
  ]);
  let lastResponse = null;

  const routeCtx = {
    assetRoot,
    assetExtensions,
    maxAssetBytes: 2 * 1024 * 1024,
    maxBodyBytes: 4 * 1024 * 1024,
    db: {
      prepare() {
        return {
          run(key, rawValue) {
            kv.set(key, JSON.parse(rawValue));
          },
        };
      },
    },
    getKv(key, fallback = null) {
      return kv.has(key) ? structuredClone(kv.get(key)) : fallback;
    },
    setKv(key, value) {
      kv.set(key, structuredClone(value));
      if (key === 'asset_meta_map' && typeof onAssetMetaInsert === 'function') {
        onAssetMetaInsert(value);
      }
    },
    transaction(fn) {
      return fn();
    },
    insertAsset: {
      run(assetId, slot, filename, mime, storedName, createdAt) {
        assets.push({
          assetId,
          slot,
          filename,
          mime,
          storedName,
          url: `/assets/${storedName}`,
          createdAt,
        });
      },
    },
    listAssets() {
      return assets.map((a) => ({ ...a }));
    },
    getAssetSlots() {
      return {};
    },
    inactiveReferences() {
      return [];
    },
    portraitSlotFor(id) {
      return id;
    },
    readBody: async (req) => req?.body ?? {},
    sendJson(res, status, data) {
      lastResponse = { status, data: structuredClone(data) };
      if (res && typeof res.capture === 'function') {
        res.capture(status, lastResponse.data);
      }
    },
    getLastResponse() {
      return lastResponse;
    },
  };

  return { routeCtx, kv, assets };
}

async function invokeController(controller, { method, pathname, body = {}, url = pathname }) {
  let captured = null;
  const handled = await controller.handle({
    method,
    pathname,
    request: { url, body },
    response: {
      capture(status, data) {
        captured = { status, data };
      },
    },
  });
  assert.equal(handled, true);
  assert.ok(captured, `Expected JSON response for ${method} ${pathname}`);
  return captured;
}

test(
  'running job cancel before adapter file return aborts signal, discloses billing, '
  + 'ignores late result, leaves assets/candidates/work unchanged, and never restarts adapter',
  async () => {
  const env = makeIsolatedEnv('p1-prod-cancel-late-');
  const entered = createDeferred();
  const release = createDeferred();
  const adapterDone = createDeferred();
  let calls = 0;
  let abortEvents = 0;
  let capturedSignal = null;
  let capturedOutDir = null;
  let capturedName = null;

  // Simulates an adapter that does NOT reject on abort and resolves late with a valid PNG.
  const imageGenerator = async ({ outDir, name, signal }) => {
    calls += 1;
    capturedSignal = signal;
    capturedOutDir = outDir;
    capturedName = name;
    signal.addEventListener('abort', () => {
      abortEvents += 1;
    }, { once: true });
    entered.resolve({ signal });
    try {
      return await release.promise;
    } finally {
      adapterDone.resolve();
    }
  };

  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
    imageGenerator,
  });

  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;

    const work = await createTargetWork(base);
    const baseStatus = await reqJson(base, '/api/production/status');
    assert.equal(baseStatus.status, 200);
    const baseLib = await reqJson(base, '/api/production/library');
    assert.equal(baseLib.status, 200);
    const baseWork = await reqJson(base, `/api/works?workId=${encodeURIComponent(work.workId)}`);
    assert.equal(baseWork.status, 200);

    const createRes = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        commandId: 'cmd-cancel-late-resolve-1',
        projectId: baseStatus.data.projectId,
        epoch: baseStatus.data.epoch,
        prompt: '为雨夜广场生成 1 张背景场景',
        assetKind: 'scene',
        target: { workId: work.workId, shotId: work.shotId, clipId: work.clipId, field: 'sceneId' },
      }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.ok, true);
    assert.equal(createRes.data.replayed, false);
    const jobId = createRes.data.job.jobId;

    // Wait until the adapter has actually been invoked while the job is running.
    await entered.promise;
    const beforeCancel = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(beforeCancel.status, 200);
    assert.equal(beforeCancel.data.job.status, 'running');

    // Cancel the running job before the adapter returns any files.
    const cancelRes = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.ok, true);
    assert.equal(cancelRes.data.job.status, 'cancelled');
    assert.equal(cancelRes.data.disclosure, CANCEL_BILLING_NOTICE);
    assert.ok(cancelRes.data.disclosure.includes('计费'));
    assert.equal(cancelRes.data.job.cancelDisclosure, CANCEL_BILLING_NOTICE);
    assert.equal(capturedSignal.aborted, true);
    assert.equal(abortEvents, 1);

    // Late resolution despite abort: write a valid PNG and resolve with it.
    const latePngPath = join(capturedOutDir, `${capturedName}_late.png`);
    writeFileSync(latePngPath, TINY_BLUE_BYTES);
    release.resolve({ files: [latePngPath] });
    await adapterDone.promise;

    // Wait for runOneJob's post-await guard and finally block (runningCount -> 0) to complete.
    const finalStatus = await waitUntil(async () => {
      const r = await reqJson(base, '/api/production/status');
      return r.status === 200 && r.data.runningCount === 0 && r.data.activeJobs === 0 ? r.data : null;
    }, { label: 'status runningCount===0 after late resolve' });
    assert.equal(finalStatus.runningCount, 0);
    assert.equal(finalStatus.activeJobs, 0);
    assert.equal(finalStatus.totalJobs, 1);

    // Job must stay cancelled with zero candidates and billing disclosure intact.
    const afterJob = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(afterJob.status, 200);
    assert.equal(afterJob.data.job.status, 'cancelled');
    assert.equal(afterJob.data.job.candidates.length, 0);
    assert.equal(afterJob.data.job.cancelDisclosure, CANCEL_BILLING_NOTICE);

    // Library asset count and target work must remain untouched.
    const afterLib = await reqJson(base, '/api/production/library');
    assert.equal(afterLib.status, 200);
    assert.equal(afterLib.data.totalCount, baseLib.data.totalCount);

    const afterWork = await reqJson(base, `/api/works?workId=${encodeURIComponent(work.workId)}`);
    assert.equal(afterWork.status, 200);
    assert.equal(afterWork.data.rev, baseWork.data.rev);
    assert.deepEqual(afterWork.data.board, baseWork.data.board);

    // Adapter must never be restarted automatically.
    assert.equal(calls, 1);
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test(
  'running job cancel while adapter rejects on abort keeps cancelled status (never flipped to failed), '
  + 'preserves zero assets/candidates/work, and never restarts adapter',
  async () => {
  const env = makeIsolatedEnv('p1-prod-cancel-reject-');
  const entered = createDeferred();
  const adapterSettled = createDeferred();
  let calls = 0;
  let abortEvents = 0;
  let capturedSignal = null;

  // Simulates a cooperative adapter that rejects with AbortError when signal aborts.
  const imageGenerator = async ({ signal }) => {
    calls += 1;
    capturedSignal = signal;
    try {
      await new Promise((_, reject) => {
        const onAbort = () => {
          abortEvents += 1;
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        entered.resolve({ signal });
      });
    } finally {
      adapterSettled.resolve();
    }
  };

  const srv = createMondstadtRpgServer({
    configPath: env.configPath,
    dataPath: env.dataPath,
    dbPath: env.dbPath,
    assetsDir: env.assetsDir,
    imageGenerator,
  });

  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;

    const work = await createTargetWork(base, { title: '中止拒绝测试作品' });
    const baseStatus = await reqJson(base, '/api/production/status');
    assert.equal(baseStatus.status, 200);
    const baseLib = await reqJson(base, '/api/production/library');
    assert.equal(baseLib.status, 200);
    const baseWork = await reqJson(base, `/api/works?workId=${encodeURIComponent(work.workId)}`);
    assert.equal(baseWork.status, 200);

    const createRes = await reqJson(base, '/api/production/jobs', {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        commandId: 'cmd-cancel-abort-reject-1',
        projectId: baseStatus.data.projectId,
        epoch: baseStatus.data.epoch,
        prompt: '为雨夜广场生成 1 张背景场景',
        assetKind: 'scene',
        target: { workId: work.workId, shotId: work.shotId, clipId: work.clipId, field: 'sceneId' },
      }),
    });
    assert.equal(createRes.status, 201);
    const jobId = createRes.data.job.jobId;

    await entered.promise;
    const beforeCancel = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(beforeCancel.status, 200);
    assert.equal(beforeCancel.data.job.status, 'running');

    const cancelRes = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.ok, true);
    assert.equal(cancelRes.data.job.status, 'cancelled');
    assert.equal(cancelRes.data.disclosure, CANCEL_BILLING_NOTICE);
    assert.equal(capturedSignal.aborted, true);
    assert.equal(abortEvents, 1);

    await adapterSettled.promise;

    const finalStatus = await waitUntil(async () => {
      const r = await reqJson(base, '/api/production/status');
      return r.status === 200 && r.data.runningCount === 0 && r.data.activeJobs === 0 ? r.data : null;
    }, { label: 'status runningCount===0 after abort rejection' });
    assert.equal(finalStatus.totalJobs, 1);

    // Must remain cancelled (never overwritten to failed or populated with errorCode).
    const afterJob = await reqJson(base, `/api/production/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(afterJob.status, 200);
    assert.equal(afterJob.data.job.status, 'cancelled');
    assert.equal(afterJob.data.job.errorCode, null);
    assert.equal(afterJob.data.job.candidates.length, 0);
    assert.equal(afterJob.data.job.cancelDisclosure, CANCEL_BILLING_NOTICE);

    const afterLib = await reqJson(base, '/api/production/library');
    assert.equal(afterLib.status, 200);
    assert.equal(afterLib.data.totalCount, baseLib.data.totalCount);

    const afterWork = await reqJson(base, `/api/works?workId=${encodeURIComponent(work.workId)}`);
    assert.equal(afterWork.status, 200);
    assert.equal(afterWork.data.rev, baseWork.data.rev);
    assert.deepEqual(afterWork.data.board, baseWork.data.board);

    assert.equal(calls, 1);
  } finally {
    await srv.stop();
    env.cleanup();
  }
});

test('concurrent cancel landing after asset registration preserves candidate on cancelled job without auto-adoption', async () => {
  // Exact behavior in src/ui/routes/production_routes.mjs lines 552-607:
  // - Lines 553-554: after `await run(...)`, if `!latest || latest.status === 'cancelled'`,
  //   runOneJob returns immediately — no registerImmutableBytes call and zero candidates.
  // - Lines 595-599: ONLY if cancel arrives AFTER line 554 has passed (during or right after
  //   the registerImmutableBytes loop, before updateJob runs), updateJob keeps the already-
  //   registered candidate on the cancelled job so nothing generated/paid is silently lost.
  const env = makeIsolatedEnv('p1-prod-cancel-mid-reg-');
  const entered = createDeferred();
  const release = createDeferred();
  const workBefore = { rev: 1, shots: [{ id: 'shot_1', text: '测试镜头' }] };
  let calls = 0;
  let cancelTriggered = false;
  let controller;
  let targetJobId = null;

  const { routeCtx, kv, assets } = makeStubRouteCtx({
    assetRoot: env.assetsDir,
    onAssetMetaInsert() {
      if (cancelTriggered || !targetJobId) return;
      cancelTriggered = true;
      // Synchronously inject the cancel state right after registerImmutableBytes writes asset_meta_map
      // and right before runOneJob executes updateJob at lines 595-607.
      const jobs = routeCtx.getKv('production_jobs_v1', {});
      const current = jobs[targetJobId];
      if (current && current.status !== 'cancelled') {
        routeCtx.setKv('production_jobs_v1', {
          ...jobs,
          [targetJobId]: {
            ...current,
            status: 'cancelled',
            cancelledAt: Date.now(),
            updatedAt: Date.now(),
            cancelDisclosure: CANCEL_BILLING_NOTICE,
          },
        });
      }
    },
  });

  // Seed a minimal work snapshot in KV to verify it is never auto-adopted or mutated.
  kv.set('director_work_index', {
    work_test_1: {
      workId: 'work_test_1',
      projectId: 'default',
      preset: 'windblume',
      title: '竞态测试作品',
      rev: workBefore.rev,
      assetRefs: [],
    },
  });
  kv.set('director_boards', {
    work_test_1: structuredClone(workBefore),
  });

  controller = createProductionController({
    routeCtx,
    imageGenerator: async ({ outDir, name }) => {
      calls += 1;
      entered.resolve();
      await release.promise;
      const p = join(outDir, `${name}_cand.png`);
      writeFileSync(p, TINY_BLUE_BYTES);
      return { files: [p] };
    },
  });

  try {
    const statusBefore = await invokeController(controller, {
      method: 'GET',
      pathname: '/api/production/status',
    });
    assert.equal(statusBefore.status, 200);
    const { projectId, epoch } = statusBefore.data;

    const createRes = await invokeController(controller, {
      method: 'POST',
      pathname: '/api/production/jobs',
      body: {
        confirmed: true,
        commandId: 'cmd-cancel-mid-reg-1',
        projectId,
        epoch,
        prompt: '为雨夜广场生成 1 张背景场景',
        assetKind: 'scene',
        target: { targetType: 'library', label: '竞态测试' },
      },
    });
    assert.equal(createRes.status, 201);
    targetJobId = createRes.data.job.jobId;

    await entered.promise;
    // Let the adapter resolve cleanly so line 554 passes while status is still 'running'.
    // The onAssetMetaInsert hook transitions the job to 'cancelled' right after asset insert.
    release.resolve();

    const finalStatus = await waitUntil(async () => {
      const s = await invokeController(controller, {
        method: 'GET',
        pathname: '/api/production/status',
      });
      return s.data.runningCount === 0 && s.data.activeJobs === 0 ? s.data : null;
    }, { label: 'controller runningCount===0 after mid-registration cancel' });
    assert.equal(finalStatus.totalJobs, 1);
    assert.equal(cancelTriggered, true);

    const jobRes = await invokeController(controller, {
      method: 'GET',
      pathname: `/api/production/jobs/${encodeURIComponent(targetJobId)}`,
    });
    assert.equal(jobRes.status, 200);
    assert.equal(jobRes.data.job.status, 'cancelled');
    assert.equal(jobRes.data.job.cancelDisclosure, CANCEL_BILLING_NOTICE);
    assert.equal(jobRes.data.job.candidates.length, 1);
    assert.equal(assets.length, 1);
    assert.equal(jobRes.data.job.candidates[0].assetId, assets[0].assetId);

    // Work record must remain untouched (no auto-adoption).
    assert.deepEqual(kv.get('director_boards').work_test_1, workBefore);
    assert.deepEqual(kv.get('director_work_index').work_test_1.assetRefs, []);

    assert.equal(calls, 1);
  } finally {
    env.cleanup();
  }
});
