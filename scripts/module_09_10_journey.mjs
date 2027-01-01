import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';

const TINY_GREEN_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_BLUE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
const shotDir = process.env.P1_SHOT_DIR || '';
const deliberateFail = process.env.P1_JOURNEY_EXPECT_FAIL === '1';

if (!edge) {
  console.log('SKIP MODULE_09_10_JOURNEY: msedge.exe not found');
  process.exitCode = 0;
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const freePort = () => new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

  async function capture(send, name) {
    if (!shotDir) return;
    mkdirSync(shotDir, { recursive: true });
    const res = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(shotDir, name), Buffer.from(res.data, 'base64'));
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

  async function runViewport(label, width, height) {
    const dir = mkdtempSync(join(tmpdir(), `p1-m09-10-${label}-`));
    const profile = mkdtempSync(join(tmpdir(), `p1-m09-10-edge-${label}-`));
    const configPath = join(dir, 'app_config.json');
    const dataPath = join(dir, 'user_data.json');
    const dbPath = join(dir, 'test.sqlite');
    const assetsDir = join(dir, 'assets');
    writeFileSync(configPath, JSON.stringify({ provider: 'offline', mode: 'test' }));
    writeFileSync(dataPath, JSON.stringify({}));
    const fixtureFile = join(dir, 'synthetic_orig.png');
    writeFileSync(fixtureFile, Buffer.from(TINY_GREEN_BASE64, 'base64'));

    const mockAdapter = async ({ outDir, name, n = 1 }) => {
      await sleep(30);
      const files = [];
      for (let i = 0; i < n; i += 1) {
        const p = join(outDir, `${name}_${i}.png`);
        writeFileSync(p, Buffer.from(TINY_BLUE_BASE64, 'base64'));
        files.push(p);
      }
      return { files };
    };

    const srv = createMondstadtRpgServer({
      configPath, dataPath, dbPath, assetsDir, imageGenerator: mockAdapter,
    });

    let proc = null;
    let ws = null;
    const pending = new Map();
    let seq = 0;
    const consoleErrors = [];
    const pageErrors = [];

    try {
      const { port } = await srv.start(0);
      const base = `http://127.0.0.1:${port}`;

      // Create an independent old work (must stay intact) and a target work exported from story.
      const oldBoard = makeBoard('旧作：静默的钟楼。', { style: 'film' });
      const oldWork = await reqJson(base, '/api/works', {
        method: 'POST',
        body: JSON.stringify({ op: 'copy', projectId: 'default', preset: 'windblume', title: '受保护旧作', board: oldBoard, text: '旧作：静默的钟楼。' }),
      });
      assert.equal(oldWork.status, 200);

      const rawBoard = makeBoard('旁白：雨夜风花广场，灯火初明。\n旅人：前方有人影。', { style: 'film' });
      const tl = buildTimelineFromShots(rawBoard);
      const targetBoard = { ...rawBoard, timeline: tl };
      const targetWork = await reqJson(base, '/api/works', {
        method: 'POST',
        body: JSON.stringify({ op: 'copy', projectId: 'default', preset: 'windblume', title: '模块09-10旅途作品', board: targetBoard, text: '旁白：雨夜风花广场，灯火初明。' }),
      });
      assert.equal(targetWork.status, 200);
      const workId = targetWork.data.workId;
      const rev1 = targetWork.data.rev;

      const cdpPort = await freePort();
      proc = spawn(edge, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
      ], { stdio: 'ignore' });

      const page = await findPage(cdpPort, proc);
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await waitSocket(ws);
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
        } else if (msg.method === 'Console.messageAdded' && msg.params?.message?.level === 'error') {
          consoleErrors.push(msg.params.message.text);
        }
      };
      const send = (method, params = {}) => sendCdp(ws, pending, ++seq, method, params);
      const evalJs = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'JS error');
        return r.result?.value;
      };
      const waitFor = async (expression, desc, timeoutMs = 8000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const ok = await evalJs(`Boolean(${expression})`).catch(() => false);
          if (ok) return;
          await sleep(80);
        }
        throw new Error(`Timeout waiting for ${desc}`);
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Console.enable');
      await send('DOM.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });

      // 1. Open actual director work UI
      await send('Page.navigate', { url: `${base}/director?workId=${encodeURIComponent(workId)}` });
      await waitFor("document.querySelector('#open-assets') && document.querySelector('#cards')?.children?.length > 0", 'director loaded');

      if (deliberateFail) {
        assert.equal(true, false, 'DELIBERATE_NEGATIVE_CONTROL_FAILURE');
      }

      // 2. Open module 09+10 drawer and exercise humane multi-file import queue:
      //    one valid original PNG, one duplicate PNG (deduplicated reuse), one invalid TXT (preflight rejected),
      //    verify previews, per-item metadata, aria-live announcements, partial success, reload persistence, no auto-binding.
      const dupFile = join(dir, 'synthetic_dup.png');
      const invalidFile = join(dir, 'synthetic_invalid.txt');
      writeFileSync(dupFile, Buffer.from(TINY_GREEN_BASE64, 'base64'));
      writeFileSync(invalidFile, 'not an image');
      const workBeforeImport = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
      assert.equal(workBeforeImport.status, 200);
      const revBeforeImport = workBeforeImport.data.rev;

      await evalJs("document.querySelector('#open-assets').click()");
      await waitFor("document.querySelector('#p1-production-dialog')?.open && document.querySelector('#pa-import-file')", 'drawer opened');
      // Capture empty state guidance + context pill before queuing files
      const emptyCheck = await evalJs(`(() => ({
        hasDropzone: Boolean(document.querySelector('#pa-import-dropzone')),
        hasContext: Boolean(document.querySelector('#pa-import-context')?.textContent?.includes('模块09-10旅途作品')),
        hasProjectName: Boolean(document.querySelector('#pa-import-context')?.textContent?.includes('默认工程')),
        hasAriaLive: Boolean(document.querySelector('#pa-import-live')?.getAttribute('aria-live') === 'polite'),
        isMultiple: Boolean(document.querySelector('#pa-import-file')?.multiple),
      }))()`);
      assert.equal(emptyCheck.hasDropzone, true, `${label}: import dropzone must exist`);
      assert.equal(emptyCheck.hasContext, true, `${label}: import context must name active work`);
      assert.equal(emptyCheck.hasProjectName, true, `${label}: import context must show stable project label`);
      assert.equal(emptyCheck.hasAriaLive, true, `${label}: import must expose aria-live status region`);
      assert.equal(emptyCheck.isMultiple, true, `${label}: file input must support multiple selection`);

      const doc = await send('DOM.getDocument');
      const fileNode = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#pa-import-file' });
      await send('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [fixtureFile, dupFile, invalidFile] });
      await waitFor("document.querySelectorAll('#pa-import-queue .pa-queue-item').length === 3", 'three queued items');
      const queueBefore = await evalJs(`(() => {
        const items = [...document.querySelectorAll('#pa-import-queue .pa-queue-item')];
        return {
          summary: document.querySelector('#pa-import-summary')?.textContent || '',
          statuses: items.map((el) => el.getAttribute('data-queue-status')),
          hasPreviewImg: items.some((el) => Boolean(el.querySelector('img.pa-queue-thumb'))),
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
          dialogOverflow: (() => {
            const d = document.querySelector('#p1-production-dialog');
            return !d || d.scrollWidth <= d.clientWidth + 2;
          })(),
        };
      })()`);
      assert.deepEqual(queueBefore.statuses, ['waiting', 'waiting', 'failed'], `${label}: invalid file must fail preflight while valid files wait`);
      assert.equal(queueBefore.hasPreviewImg, true, `${label}: valid image must show preview thumbnail`);
      assert.equal(queueBefore.summary.includes('队列共 3 个文件'), true, `${label}: queue summary must show total count`);
      assert.equal(queueBefore.overflow, true, `${label}: no page horizontal overflow with import queue`);
      assert.equal(queueBefore.dialogOverflow, true, `${label}: no dialog horizontal overflow with import queue`);

      // Edit per-item label on the first valid file (leaves duplicate and invalid unchanged)
      await evalJs(`(() => {
        const first = document.querySelector('#pa-import-queue .pa-queue-item');
        const input = first?.querySelector('input[aria-label*="synthetic_orig.png"]');
        if (input) {
          input.value = '本地原图夹具';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      })()`);
      await capture(send, `m09-10-${label}-1a-import-queue.png`);

      await evalJs("document.querySelector('#pa-import-submit').click()");
      await waitFor("document.querySelector('#pa-lib-grid')?.textContent?.includes('本地原图夹具')", 'local import listed');
      await waitFor("[...document.querySelectorAll('#pa-import-queue .pa-queue-item')].some(e => e.getAttribute('data-queue-status') === 'deduplicated')", 'duplicate item marked reused');
      const queueAfter = await evalJs(`(() => {
        const items = [...document.querySelectorAll('#pa-import-queue .pa-queue-item')];
        return {
          statuses: items.map((el) => el.getAttribute('data-queue-status')),
          liveText: document.querySelector('#pa-import-live')?.textContent || '',
          dupText: items[1]?.textContent || '',
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
        };
      })()`);
      assert.deepEqual(queueAfter.statuses, ['imported', 'deduplicated', 'failed'], `${label}: partial success must keep imported, deduplicated, and failed statuses distinct`);
      assert.equal(queueAfter.dupText.includes('已复用现有素材'), true, `${label}: duplicate must explain existing asset reuse`);
      assert.equal(queueAfter.liveText.includes('未自动绑定'), true, `${label}: aria-live summary must confirm no auto-binding`);
      assert.equal(queueAfter.overflow, true, `${label}: no horizontal overflow after import`);
      await capture(send, `m09-10-${label}-1-library.png`);

      // Verify import did NOT auto-adopt or mutate target work
      const workAfterImport = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
      assert.equal(workAfterImport.status, 200);
      assert.equal(workAfterImport.data.rev, revBeforeImport, `${label}: import must not auto-bind or bump work rev`);
      const libAfterImport = await reqJson(base, '/api/production/library');
      assert.equal(libAfterImport.status, 200);
      assert.equal(libAfterImport.data.items.length, 1, `${label}: deduplicated batch must store only 1 physical asset`);
      assert.equal(libAfterImport.data.items[0].usages.length, 0, `${label}: imported asset must have 0 usages before explicit adopt`);

      // 3. Switch to Assistant tab -> parse plan -> confirm -> submit local mock job
      await evalJs("document.querySelector('#pa-tab-assistant').click()");
      await waitFor("document.querySelector('#pa-assistant-intent')", 'assistant pane');
      await evalJs("(() => { const ta = document.querySelector('#pa-assistant-intent'); ta.value = '为雨夜风花广场生成 1 张夜景场景背景'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()");
      await evalJs("document.querySelector('#pa-assistant-plan-btn').click()");
      await waitFor("document.querySelector('#pa-plan-card') && document.querySelector('#pa-confirm-check')", 'plan card');
      await capture(send, `m09-10-${label}-2-assistant-plan.png`);
      await evalJs("document.querySelector('#pa-confirm-check').click()");
      await evalJs("document.querySelector('#pa-assistant-submit-btn').click()");
      await waitFor("document.querySelector('[data-adopt-candidate]')", 'candidate ready', 10000);
      // Verify job heading is human-readable (not raw job_ ID only) and technical details are collapsed
      const jobUiCheck = await evalJs(`(() => {
        const card = document.querySelector('[data-job-id]');
        if (!card) return { ok: false, reason: 'no-job-card' };
        const heading = card.querySelector('.pa-card-title')?.textContent?.trim() || '';
        const techDet = card.querySelector('details.pa-tech-details');
        const adoptBtn = card.querySelector('[data-adopt-candidate]');
        const describedBy = adoptBtn?.getAttribute('aria-describedby') || '';
        const reasonText = describedBy ? (document.getElementById(describedBy)?.textContent?.trim() || '') : '';
        return {
          ok: true,
          heading,
          isRawJobIdHeading: /^job_[a-z0-9]+$/i.test(heading),
          hasCollapsedTech: Boolean(techDet && !techDet.open),
          hasAdoptReason: Boolean(reasonText),
        };
      })()`);
      assert.equal(jobUiCheck.ok, true, `${label}: job card UI check`);
      assert.equal(jobUiCheck.isRawJobIdHeading, false, `${label}: job heading must not be raw job ID only (got ${jobUiCheck.heading})`);
      assert.equal(jobUiCheck.hasCollapsedTech, true, `${label}: job technical metadata must be collapsed in <details>`);
      assert.equal(jobUiCheck.hasAdoptReason, true, `${label}: candidate adopt control must have aria-describedby reason text`);
      await capture(send, `m09-10-${label}-3-job-candidate.png`);

      // 4. Reload page (simulate navigate away / reload), reopen drawer -> Jobs tab -> candidate persists
      await send('Page.reload', { ignoreCache: true });
      await waitFor("document.querySelector('#open-assets') && document.querySelector('#cards')?.children?.length > 0", 'director reloaded');
      await evalJs("document.querySelector('#open-assets').click()");
      await waitFor("document.querySelector('#pa-tab-jobs')", 'drawer reopened');
      await evalJs("document.querySelector('#pa-tab-jobs').click()");
      await waitFor("document.querySelector('[data-adopt-candidate]')", 'candidate survived reload');

      // 5. Mutate target externally (bump rev) -> attempt adopt -> must REFUSE stale and show fresh adopt confirm
      const bumpedBoard = {
        ...targetWork.data.board,
        shots: targetWork.data.board.shots.map((s, i) => (i === 0 ? { ...s, speaker: '改名旁白' } : s)),
      };
      const bump = await reqJson(base, '/api/works', {
        method: 'POST',
        body: JSON.stringify({ workId, projectId: 'default', preset: 'windblume', expectedRev: rev1, board: bumpedBoard, text: '旁白：雨夜风花广场，灯火初明。' }),
      });
      assert.equal(bump.status, 200);

      await evalJs("document.querySelector('[data-adopt-candidate]').click()");
      await waitFor("document.querySelector('#pa-fresh-adopt-confirm')", 'stale refusal & fresh confirm box');
      const staleCheck = await evalJs(`(() => {
        const box = document.querySelector('#pa-fresh-adopt-box');
        const notice = document.querySelector('#pa-notice');
        const pill = document.querySelector('#pa-context-pill');
        return {
          hasStaleNotice: Boolean(notice?.textContent?.includes('拒绝静默采用')),
          hasStaleClass: Boolean(box?.classList.contains('pa-stale-box')),
          hasContextPill: Boolean(pill?.textContent?.includes('模块09-10旅途作品')),
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
          dialogOverflow: (() => {
            const d = document.querySelector('#p1-production-dialog');
            return !d || d.scrollWidth <= d.clientWidth + 2;
          })(),
        };
      })()`);
      assert.equal(staleCheck.hasStaleNotice, true, `${label}: stale refusal notice must be visible`);
      assert.equal(staleCheck.hasStaleClass, true, `${label}: stale confirm card must use warm pa-stale-box styling`);
      assert.equal(staleCheck.hasContextPill, true, `${label}: selected work context pill must remain visible`);
      assert.equal(staleCheck.overflow, true, `${label}: page must not horizontally overflow on stale state`);
      assert.equal(staleCheck.dialogOverflow, true, `${label}: dialog must not horizontally overflow on stale state`);
      await capture(send, `m09-10-${label}-4-stale-refused.png`);

      // 6. Fresh explicit adopt succeeds and binds candidate into director work
      await evalJs("document.querySelector('#pa-fresh-adopt-confirm').click()");
      await waitFor("document.querySelector('#pa-notice')?.textContent?.includes('已按最新目标版本显式采用')", 'fresh adopt success');

      // 6b. Verify exact adopt retry (same commandId/projectId/epoch) replays idempotently without bumping rev,
      //     and conflicting payload with same commandId returns 409 COMMAND_CONFLICT.
      const afterAdopt = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
      assert.equal(afterAdopt.status, 200);
      const revAfterAdopt = afterAdopt.data.rev;
      const stInfo = await reqJson(base, '/api/production/status');
      const jobsInfo = await reqJson(base, '/api/production/jobs');
      const candJob = jobsInfo.data.jobs.find((j) => j.candidates?.length > 0);
      assert.ok(candJob, 'expected ready job with candidate');
      const candAssetId = candJob.candidates[0].assetId;

      const retryAdoptPayload = {
        assetId: candAssetId,
        jobId: candJob.jobId,
        freshConfirm: true,
        expectedRev: revAfterAdopt,
        commandId: `journey-adopt-retry-${label}`,
        projectId: 'default',
        epoch: stInfo.data.epoch,
        field: 'sceneId',
      };
      const firstRetryAdopt = await reqJson(base, '/api/production/adopt/apply', {
        method: 'POST',
        body: JSON.stringify(retryAdoptPayload),
      });
      assert.equal(firstRetryAdopt.status, 200);
      assert.equal(firstRetryAdopt.data.rev, revAfterAdopt + 1);

      const secondRetryAdopt = await reqJson(base, '/api/production/adopt/apply', {
        method: 'POST',
        body: JSON.stringify(retryAdoptPayload),
      });
      assert.equal(secondRetryAdopt.status, 200);
      assert.equal(secondRetryAdopt.data.replayed, true);
      assert.equal(secondRetryAdopt.data.rev, revAfterAdopt + 1);

      const conflictAdopt = await reqJson(base, '/api/production/adopt/apply', {
        method: 'POST',
        body: JSON.stringify({ ...retryAdoptPayload, field: 'actorId' }),
      });
      assert.equal(conflictAdopt.status, 409);
      assert.equal(conflictAdopt.data.code, 'COMMAND_CONFLICT');

      // 6c. Verify audio request in Assistant UI is honestly blocked (cannot submit)
      await evalJs("document.querySelector('#pa-tab-assistant').click()");
      await waitFor("document.querySelector('#pa-assistant-intent')", 'assistant pane for audio check');
      await evalJs("(() => { const ta = document.querySelector('#pa-assistant-intent'); ta.value = '为雨夜风花广场生成配乐 BGM'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()");
      await evalJs("document.querySelector('#pa-assistant-plan-btn').click()");
      await waitFor("document.querySelector('#pa-plan-card')?.textContent?.includes('不支持音乐')", 'audio block notice');
      const submitDisabled = await evalJs("(() => { const c = document.querySelector('#pa-confirm-check'); c.click(); const btn = document.querySelector('#pa-assistant-submit-btn'); const did = btn.getAttribute('aria-describedby') || ''; const reason = did ? (document.getElementById(did)?.textContent?.trim() || '') : ''; return { disabled: btn.disabled, hasReason: reason.length > 0 }; })()");
      assert.equal(submitDisabled.disabled, true, 'audio request must keep submit button disabled');
      assert.equal(submitDisabled.hasReason, true, 'disabled submit button must expose accessible reason text');

      // Verify library shows real usage link and original asset remains intact
      await evalJs("document.querySelector('#pa-tab-library').click()");
      await waitFor("document.querySelector('#pa-lib-grid')?.textContent?.includes('模块09-10旅途作品')", 'usage link visible');
      const origIntact = await evalJs("document.querySelector('#pa-lib-grid')?.textContent?.includes('本地原图夹具')");
      assert.equal(origIntact, true, 'original imported fixture must remain visible and intact');

      // Check zero horizontal overflow on 390px mobile & desktop
      const overflow = await evalJs("document.documentElement.scrollWidth <= window.innerWidth + 2");
      assert.equal(overflow, true, `Horizontal overflow detected at ${width}x${height}`);

      // Verify old work untouched
      const oldAfter = await reqJson(base, `/api/works?workId=${encodeURIComponent(oldWork.data.workId)}`);
      assert.equal(oldAfter.status, 200);
      assert.equal(oldAfter.data.rev, 1);
      assert.equal(oldAfter.data.text, '旧作：静默的钟楼。');

      // Verify target work has adopted /assets/ URL and persists on backend
      const targetAfter = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
      assert.equal(targetAfter.status, 200);
      assert.ok(String(targetAfter.data.board.shots[0].sceneId || '').startsWith('/assets/'));

      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);
      assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
      console.log(`PASS MODULE_09_10_JOURNEY ${label} ${width}x${height} work=${workId} rev=${targetAfter.data.rev}`);
    } finally {
      try { ws?.close(); } catch {}
      try { proc?.kill(); } catch {}
      await srv.stop();
      await sleep(120);
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    }
  }

  try {
    await runViewport('desktop', 1280, 860);
    if (!deliberateFail) await runViewport('mobile', 390, 844);
  } catch (err) {
    console.error('FAIL MODULE_09_10_JOURNEY:', err?.message || err);
    process.exitCode = 1;
  }
}
