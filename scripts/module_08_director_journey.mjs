import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const shotDir = process.env.P1_SHOT_DIR || resolve(process.cwd(), 'data', 'review-8c112e06', `t21-director-${stamp}`);
const deliberateFail = process.env.P1_JOURNEY_EXPECT_FAIL === '1';

function fileHash(relPath) {
  const full = resolve(process.cwd(), relPath);
  if (!existsSync(full)) return null;
  return crypto.createHash('sha256').update(readFileSync(full)).digest('hex');
}

function sourceFingerprint() {
  let gitHead = 'unknown';
  try {
    gitHead = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {}
  const tracked = [
    'src/ui/static/director.html',
    'src/ui/static/director.js',
    'src/ui/static/director.css',
    'src/ui/routes/board_routes.mjs',
    'test/p1-director-timeline.test.mjs',
    'scripts/module_08_director_journey.mjs',
  ];
  const hashes = {};
  for (const rel of tracked) hashes[rel] = fileHash(rel);
  return { gitHead, hashes };
}

if (!edge) {
  console.log('SKIP MODULE_08_DIRECTOR_JOURNEY: msedge.exe not found');
  process.exitCode = 0;
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const freePort = () => new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

  function pngInfo(buf) {
    const isPng = buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    return {
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      bytes: buf.length,
      width: isPng ? buf.readUInt32BE(16) : null,
      height: isPng ? buf.readUInt32BE(20) : null,
    };
  }

  async function capture(send, name) {
    mkdirSync(shotDir, { recursive: true });
    const res = await send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(res.data, 'base64');
    writeFileSync(join(shotDir, name), buf);
    return { file: name, ...pngInfo(buf) };
  }

  async function runViewport(label, width, height) {
    const dir = mkdtempSync(join(tmpdir(), `p1-m08-${label}-`));
    const profile = mkdtempSync(join(tmpdir(), `p1-m08-edge-${label}-`));
    const srv = createMondstadtRpgServer({
      configPath: join(dir, 'app_config.json'),
      dataPath: join(dir, 'user_data.json'),
      dbPath: join(dir, 'test.sqlite'),
      assetsDir: join(dir, 'assets'),
    });
    let proc = null;
    let ws = null;
    const pending = new Map();
    let seq = 0;
    const consoleErrors = [];
    const pageErrors = [];
    const screenshots = {};

    try {
      const { port } = await srv.start(0);
      const base = `http://127.0.0.1:${port}`;
      const cdpPort = await freePort();
      proc = spawn(edge, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
      ], { stdio: 'ignore' });

      const send = (m, p = {}) => sendCdp(ws, pending, ++seq, m, p);
      const ev = async (expression) => {
        const r = await sendCdp(ws, pending, ++seq, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 30000);
        if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
      };
      const waitFor = async (expr, lbl, ms = 20000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await ev(`Boolean(${expr})`).catch(() => false)) return;
          await sleep(150);
        }
        throw new Error(`timeout (${label}): ${lbl}`);
      };
      const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.scrollIntoView({ block: 'center', inline: 'center' }); e.click(); return true; })()`);

      const page = await findPage(cdpPort, proc, 20000);
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await waitSocket(ws, 15000);
      await sendCdp(ws, pending, ++seq, 'Runtime.enable', {}, 5000).catch(() => {});
      ws.addEventListener('message', (evt) => {
        let msg;
        try { msg = JSON.parse(evt.data); } catch { return; }
        if (msg.id && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          consoleErrors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
        }
      });

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 500 });

      // 1. Seed world tick & create a 4-shot independent work with storyDraftProvenance & NO timeline
      const initialWorld = await fetch(`${base}/api/studio/state`).then(r => r.json());
      const worldTickBefore = initialWorld?.state?.tick ?? initialWorld?.tick ?? 0;

      const cat = await fetch(`${base}/api/works?catalog=1`).then(r => r.json());
      const projectId = cat.projectId;
      const preset = cat.preset;
      const initialShots = [
        { id: 'shot-1', text: '第十一下钟声之后，广场安静下来。', caption: '第十一下钟声之后，广场安静下来。', speaker: '修钟师', actorId: 'example:awei', sceneId: '', sound: '', action: 'speak', expression: 'neutral', environment: '', camera: 'wide', transition: 'cut', duration: 3, wait: false, locked: false },
        { id: 'shot-2', text: '你还在等那一拍吗？', caption: '你还在等那一拍吗？', speaker: '旅人', actorId: '', sceneId: '', sound: '', action: 'speak', expression: 'curious', environment: '', camera: 'medium', transition: 'cut', duration: 3, wait: false, locked: false },
        { id: 'shot-3', text: '钟楼阴影拉得很长。', caption: '钟楼阴影拉得很长。', speaker: '旁白', actorId: '', sceneId: '', sound: '', action: 'speak', expression: 'neutral', environment: '', camera: 'wide', transition: 'cut', duration: 3, wait: false, locked: false },
        { id: 'shot-4', text: '他把怀表扣回掌心。', caption: '他把怀表扣回掌心。', speaker: '修钟师', actorId: 'example:awei', sceneId: '', sound: '', action: 'speak', expression: 'neutral', environment: '', camera: 'close', transition: 'cut', duration: 3, wait: false, locked: false },
      ];
      const created = await fetch(`${base}/api/works`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'copy',
          projectId,
          preset,
          title: `多轨验收-${label}`,
          text: '',
          board: { style: 'film', shots: initialShots, resumed: [] },
          storyDraftRef: { storyRev: 'sr-m08', rev: 1, syuzhetMode: 'dramatic_irony', standaloneMode: true, factIds: ['fact-clock'] },
        }),
      }).then(r => r.json());
      assert.equal(created.ok, true, 'work creation failed');
      const workId = created.workId;

      if (deliberateFail) {
        await send('Page.navigate', { url: `${base}/director?workId=${encodeURIComponent(workId)}` });
        await waitFor(`document.querySelector('#tl-mode-multi')`, 'director loaded');
        const missingBtn = await click('#definitely-missing-control-for-deliberate-fail');
        assert.equal(missingBtn, true, 'DELIBERATE_FAIL_TRIGGERED: missing control assertion fired truthfully');
      }

      // 2. Navigate to director with returnTo context & verify prompt visible on load
      const returnTo = '/?studioCat=story_process';
      const workUrl = `${base}/director?workId=${encodeURIComponent(workId)}&returnTo=${encodeURIComponent(returnTo)}`;
      await send('Page.navigate', { url: workUrl });
      await waitFor(`document.querySelector('#status')?.textContent.includes('版本 1')`, 'work loaded');

      const hasReturnLink = await ev(`(() => { const a = document.querySelector('#return-studio'); return a && !a.hidden && a.getAttribute('href') === ${JSON.stringify(returnTo)}; })()`);
      assert.equal(hasReturnLink, true, 'return-studio link missing');

      const ctaVisible = await ev(`(() => { const el = document.querySelector('#timeline-cta'); return el && !el.hidden && el.textContent.includes('从这些镜头生成可编辑多轨'); })()`);
      assert.equal(ctaVisible, true, 'prominent multitrack CTA should be visible on load');

      const scriptNote = await ev(`document.querySelector('#script-source-note')?.textContent || ''`);
      assert.ok(scriptNote.includes('4 个镜头'), `expected script source note to explain 4 shots, got: ${scriptNote}`);

      // Verify humanized provenance banner hides raw dramatic_irony and fact-clock in collapsed details
      const bannerCheck = await ev(`(() => {
        const b = document.querySelector('#source-banner');
        const d = b?.querySelector('details.source-tech');
        const visibleText = Array.from(b?.childNodes || []).filter(n => n !== d).map(n => n.textContent || '').join(' ');
        return {
          hasDetails: Boolean(d),
          detailsOpen: Boolean(d?.open),
          detailsText: d?.textContent || '',
          visibleText,
        };
      })()`);
      assert.equal(bannerCheck.hasDetails, true, 'source-tech collapsed details missing');
      assert.equal(bannerCheck.detailsOpen, false, 'source-tech details should be collapsed by default');
      assert.ok(bannerCheck.visibleText.includes('戏剧反讽'), `expected humanized syuzhet label, got: ${bannerCheck.visibleText}`);
      assert.equal(bannerCheck.visibleText.includes('dramatic_irony'), false, 'raw dramatic_irony should not appear outside collapsed details');
      assert.equal(bannerCheck.visibleText.includes('fact-clock'), false, 'raw fact ID should not appear outside collapsed details');
      assert.ok(bannerCheck.detailsText.includes('sr-m08'), 'collapsed technical details missing storyRev');
      assert.ok(bannerCheck.detailsText.includes('dramatic_irony'), 'collapsed technical details missing raw syuzhetMode');
      assert.ok(bannerCheck.detailsText.includes('fact-clock'), 'collapsed technical details missing raw factId');

      // On 1280px desktop, assert 4th shot card edge is not clipped
      if (width >= 1200) {
        const cardClip = await ev(`(() => {
          const box = document.querySelector('#cards');
          const fourth = box?.children?.[3];
          if (!box || !fourth) return { ok: false, reason: 'missing' };
          const br = box.getBoundingClientRect();
          const fr = fourth.getBoundingClientRect();
          return { ok: fr.right <= br.right + 1.5, boxRight: br.right, fourthRight: fr.right, scrollW: box.scrollWidth, clientW: box.clientWidth };
        })()`);
        assert.equal(cardClip.ok, true, `1280px fourth-shot card clipped: ${JSON.stringify(cardClip)}`);
      }

      screenshots.before = await capture(send, `module08-${label}-before.png`);

      // 3. Cancel flow: open confirmation dialog -> cancel -> server rev/content/no timeline unchanged
      await click('#timeline-cta-create');
      await waitFor(`document.querySelector('#timeline-cta-dialog')?.open === true`, 'confirm dialog opened');
      await click('#timeline-cta-cancel');
      await waitFor(`document.querySelector('#timeline-cta-dialog')?.open === false`, 'confirm dialog closed');
      await sleep(150);

      const afterCancel = await fetch(`${base}/api/works?workId=${encodeURIComponent(workId)}`).then(r => r.json());
      assert.equal(afterCancel.rev, 1, 'cancel must not change server rev');
      assert.equal(afterCancel.board.timeline, undefined, 'cancel must not create timeline on server');
      assert.deepEqual(afterCancel.board.shots.map(s => s.id), initialShots.map(s => s.id), 'cancel must preserve shot order');
      const stillVisibleAfterCancel = await ev(`!document.querySelector('#timeline-cta').hidden`);
      assert.equal(stillVisibleAfterCancel, true, 'CTA should stay visible after cancel');

      screenshots.cancelled = await capture(send, `module08-${label}-cancelled.png`);

      // 4. Explicit create flow: open dialog -> confirm -> enters multi mode with visible tracks & clips
      await click('#timeline-cta-create');
      await waitFor(`document.querySelector('#timeline-cta-dialog')?.open === true`, 'confirm dialog reopened');
      await click('#timeline-cta-confirm');
      await waitFor(`!document.querySelector('#tl-multi-view').hidden`, 'multi view entered');
      await waitFor(`document.querySelectorAll('.tl-clip').length >= 4`, 'multitrack clips generated');

      const ctaHiddenAfterCreate = await ev(`document.querySelector('#timeline-cta').hidden`);
      assert.equal(ctaHiddenAfterCreate, true, 'CTA should hide once editable timeline exists');

      // On 1280px desktop, assert 4th shot clip fits inside multitrack scroll viewport without clipping
      if (width >= 1200) {
        const clipBounds = await ev(`(() => {
          const scroll = document.querySelector('#tl-multi-scroll');
          const subs = [...document.querySelectorAll('.tl-clip[data-kind="subtitle"]')];
          const fourth = subs[3];
          if (!scroll || !fourth) return { ok: false, reason: 'missing', count: subs.length };
          const sr = scroll.getBoundingClientRect();
          const fr = fourth.getBoundingClientRect();
          return { ok: fr.right <= sr.right + 1.5, scrollRight: sr.right, fourthRight: fr.right, scrollW: scroll.scrollWidth, clientW: scroll.clientWidth };
        })()`);
        assert.equal(clipBounds.ok, true, `1280px fourth-shot clip clipped: ${JSON.stringify(clipBounds)}`);
      }

      screenshots.created = await capture(send, `module08-${label}-created.png`);

      // 5. Undo/redo the creation, then edit a clip & test playback seek
      await click('#tl-undo');
      await waitFor(`document.querySelectorAll('.tl-clip').length === 0`, 'undo reverted timeline creation');
      await click('#tl-redo');
      await waitFor(`document.querySelectorAll('.tl-clip').length >= 4`, 'redo restored timeline');

      // Edit first clip duration, undo/redo, lock/unlock
      await click('.tl-clip[data-kind="subtitle"]');
      await waitFor(`!document.querySelector('#tl-clip-inspector').hidden`, 'clip inspector shown');
      const beforeClipDur = await ev(`Number(document.querySelector('#tl-clip-duration').value)`);
      await click('#tl-trim-right-out');
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) > ${beforeClipDur}`, 'clip trimmed right');
      await click('#tl-undo');
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) === ${beforeClipDur}`, 'undo reverted trim');
      await click('#tl-redo');
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) > ${beforeClipDur}`, 'redo reapplied trim');

      // Lock/unlock guard
      await click('#tl-clip-lock');
      await waitFor(`document.querySelector('#tl-move-right').disabled === true`, 'locked clip disabled move');
      await click('#tl-clip-lock');
      await waitFor(`document.querySelector('#tl-move-right').disabled === false`, 'unlocked clip enabled move');

      // Preview seek shouldn't advance world time
      await ev(`(() => { const s = document.querySelector('#seek'); s.value = '1.5'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(150);
      const clockText = await ev(`document.querySelector('#clock')?.textContent || ''`);
      assert.ok(clockText.includes('1.5'), `expected clock at 1.5s, got ${clockText}`);

      // Verify no horizontal document overflow (especially 390px phone)
      const overflowCheck = await ev(`({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, ok: document.documentElement.scrollWidth <= window.innerWidth + 2 })`);
      assert.equal(overflowCheck.ok, true, `${label} horizontal overflow detected: ${JSON.stringify(overflowCheck)}`);

      // 6. Save work -> verify server state persisted
      await click('#save');
      await waitFor(`document.querySelector('#status')?.textContent.includes('已保存 · 版本 2')`, 'work saved rev 2');
      const savedServer = await fetch(`${base}/api/works?workId=${encodeURIComponent(workId)}`).then(r => r.json());
      assert.equal(savedServer.rev, 2, 'server rev should be 2 after save');
      assert.ok(savedServer.board.timeline && savedServer.board.timeline.clips.length >= 4, 'server missing saved timeline');
      assert.deepEqual(savedServer.board.shots.map(s => s.text), initialShots.map(s => s.text), 'server lost original shot content/order');
      assert.equal(savedServer.storyDraftProvenance?.storyRev, 'sr-m08', 'server lost provenance');

      screenshots.saved = await capture(send, `module08-${label}-saved.png`);

      // 7. Reload -> assert reopened server state & UI match
      await send('Page.reload', { ignoreCache: true });
      await waitFor(`document.querySelector('#status')?.textContent.includes('版本 2')`, 'reloaded rev 2');
      await waitFor(`!document.querySelector('#tl-multi-view').hidden && document.querySelectorAll('.tl-clip').length >= 4`, 'reloaded timeline clips persisted');
      const reloadedBanner = await ev(`document.querySelector('#source-banner')?.textContent || ''`);
      assert.ok(reloadedBanner.includes('戏剧反讽'), 'humanized provenance lost after reload');
      assert.ok(reloadedBanner.includes('sr-m08'), 'raw provenance lost from details after reload');

      screenshots.reopened = await capture(send, `module08-${label}-reopened.png`);

      // 8. Verify world time didn't advance during preview/edit/save
      const afterWorld = await fetch(`${base}/api/studio/state`).then(r => r.json());
      const worldTickAfter = afterWorld?.state?.tick ?? afterWorld?.tick ?? 0;
      assert.equal(worldTickAfter, worldTickBefore, 'preview/timeline editing must never advance world time');

      assert.equal(pageErrors.length, 0, `pageErrors: ${pageErrors.join('; ')}`);
      assert.equal(consoleErrors.filter(e => !/favicon/i.test(e)).length, 0, `consoleErrors: ${consoleErrors.join('; ')}`);

      console.log(`PASS MODULE_08_DIRECTOR_JOURNEY (${label} ${width}x${height}): workId=${workId} rev=2 clips>=4 worldTick=${worldTickAfter}`);
      return { label, width, height, workId, workUrl, screenshots, overflowCheck };
    } finally {
      try { ws?.close(); } catch {}
      try { proc?.kill(); } catch {}
      try { await srv.stop?.(); } catch {}
      try { await srv.close?.(); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  const runs = [];
  runs.push(await runViewport('desktop', 1280, 900));
  if (!deliberateFail) {
    runs.push(await runViewport('mobile390', 390, 844));
  }
  mkdirSync(shotDir, { recursive: true });
  const manifest = {
    acceptance: '8c112e06-7a5a-4463-afc2-2c41e6e98a1d',
    task: 'round19',
    createdAt: new Date().toISOString(),
    shotDir,
    sourceFingerprint: sourceFingerprint(),
    runs,
  };
  writeFileSync(join(shotDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`MANIFEST: ${join(shotDir, 'manifest.json')}`);
  process.exit(0);
}
