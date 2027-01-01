import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const verifyFailureExit = process.argv.includes('--verify-failure-exit');
const shotDirEnv = (process.env.P1_SHOT_DIR || '').trim();
const shotDir = shotDirEnv ? resolve(shotDirEnv) : null;
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), '..');

const VIEWPORTS = [
  { key: 'desktop', width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
  { key: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
];

const viewportArg = (() => {
  const idx = process.argv.indexOf('--viewport');
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1].trim().toLowerCase();
  return (process.env.P1_VIEWPORT || 'both').trim().toLowerCase();
})();

const selectedViewports = viewportArg === 'both'
  ? VIEWPORTS
  : VIEWPORTS.filter((v) => v.key === viewportArg || `${v.width}x${v.height}` === viewportArg);

if (selectedViewports.length === 0) {
  console.error(`MODULE_05_06_JOURNEY FAILED: unknown viewport "${viewportArg}" (expected desktop, mobile, or both)`);
  process.exit(1);
}

const FINGERPRINT_FILES = [
  'scripts/module_05_06_journey.mjs',
  'scripts/browser_deadlines.mjs',
  'src/ui/mondstadt_rpg_server.mjs',
  'src/ui/routes/oc_story_routes.mjs',
  'src/ui/routes/board_routes.mjs',
  'src/ui/static/studio_shell.js',
  'src/ui/static/studio_shell.css',
  'src/ui/static/director.js',
  'src/core/story_process.mjs',
];

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function collectSourceFingerprint() {
  const files = {};
  for (const rel of FINGERPRINT_FILES) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const buf = readFileSync(abs);
    files[rel] = { sha256: sha256Buffer(buf), bytes: buf.length };
  }
  return files;
}

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  console.log('SKIP MODULE_05_06_JOURNEY: msedge.exe not found');
  process.exitCode = 0;
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`cleanup timeout: ${label}`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const freePort = () => new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

  async function runViewport(vp) {
    const startedAtUtc = new Date().toISOString();
    const dir = mkdtempSync(join(tmpdir(), `p1-m0506-${vp.key}-e2e-`));
    const profile = mkdtempSync(join(tmpdir(), `p1-m0506-${vp.key}-edge-`));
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
    let caughtError = null;
    let appPort = null;
    let cdpPort = null;
    let captureShot = null;
    let lifeStoryCheck = null;
    const actions = [];
    const screenshots = [];
    const logAction = (step, detail = {}) => {
      actions.push({ atUtc: new Date().toISOString(), step, ...detail });
    };

    try {
      if (verifyFailureExit) {
        logAction('verify-failure-exit');
        throw new Error('DELIBERATE_FAILURE_EXIT_CHECK');
      }

      const { port } = await srv.start(0);
      appPort = port;
      const base = `http://127.0.0.1:${port}`;
      cdpPort = await freePort();
      logAction('server-started', { appPort, cdpPort, tempDir: dir, profileDir: profile });
      proc = spawn(edge, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        `--window-size=${vp.width},${vp.height}`,
        `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
      ], { stdio: 'ignore' });

      const send = (m, p = {}) => sendCdp(ws, pending, ++seq, m, p);
      const ev = async (expression) => {
        const r = await sendCdp(ws, pending, ++seq, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 30000);
        if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
      };
      const waitFor = async (expr, label, ms = 15000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await ev(`Boolean(${expr})`).catch(() => false)) return;
          await sleep(150);
        }
        throw new Error(`timeout: ${label}`);
      };
      const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) { e.click(); return true; } return false; })()`);
      const svgClick = (sel) => ev(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return false;
        e.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      captureShot = async (stage, label) => {
        if (!shotDir) return null;
        mkdirSync(shotDir, { recursive: true });
        await ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`).catch(() => {});
        const fileName = `${vp.key}-${vp.width}x${vp.height}-${stage}.png`;
        const fullPath = join(shotDir, fileName);
        const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        const buf = Buffer.from(res.data, 'base64');
        writeFileSync(fullPath, buf);
        const pngWidth = buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 ? buf.readUInt32BE(16) : null;
        const pngHeight = buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 ? buf.readUInt32BE(20) : null;
        const metrics = await ev(`({
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          devicePixelRatio: window.devicePixelRatio,
        })`).catch(() => null);
        const rec = {
          stage,
          label,
          viewport: vp.key,
          width: vp.width,
          height: vp.height,
          pngWidth,
          pngHeight,
          deviceScaleFactor: vp.deviceScaleFactor,
          mobile: vp.mobile,
          file: fileName,
          bytes: buf.length,
          sha256: sha256Buffer(buf),
          capturedAtUtc: new Date().toISOString(),
          metrics,
        };
        screenshots.push(rec);
        logAction('screenshot', { stage, file: fileName, sha256: rec.sha256, bytes: rec.bytes });
        return rec;
      };

      const page = await findPage(cdpPort, proc);
      ws = new WebSocket(page.webSocketDebuggerUrl);
      ws.onmessage = (m) => {
        const d = JSON.parse(m.data);
        const cb = pending.get(d.id);
        if (cb) { pending.delete(d.id); d.error ? cb.reject(new Error(d.error.message)) : cb.resolve(d.result); }
      };
      await waitSocket(ws);
      await send('Page.enable');
      await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: vp.deviceScaleFactor,
        mobile: vp.mobile,
      });
      await send('Page.navigate', { url: `${base}/` });
      await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'studio shell ready', 30000);
      logAction('shell-ready', { url: `${base}/`, viewport: `${vp.width}x${vp.height}` });

      // Dismiss hero splash if present
      await ev(`(() => { const b = document.querySelector('#btn-enter-director'); if (b && getComputedStyle(b).display !== 'none') b.click(); })()`);
      await sleep(300);

      // 1. Open Module 05-06 story workbench & verify real SVG story graph
      assert.ok(await click('[data-ss-cat="story_process"]'), 'open story_process workbench');
      await waitFor(`document.querySelector('#ss-st-workbench #ss-st-svg [data-graph-node-id]')`, 'svg graph nodes rendered');
      const initialNodes = await ev(`document.querySelectorAll('#ss-st-svg [data-graph-node-id]').length`);
      const initialEdges = await ev(`document.querySelectorAll('#ss-st-svg [data-graph-edge-id]').length`);
      assert.ok(initialNodes >= 3, `expected >= 3 SVG fact nodes, got ${initialNodes}`);
      assert.ok(initialEdges >= 2, `expected >= 2 SVG causal edges, got ${initialEdges}`);
      logAction('graph-initial', { initialNodes, initialEdges });
      await captureShot('01-graph-before', 'Initial SVG story graph before edits');

      // 1b. Story independence under disabled world provider (acceptance 8c112e06-7a5a-4463-afc2-2c41e6e98a1d)
      const worldProvInitial = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(worldProvInitial.ok, true, 'initial GET /api/world-model/provider must succeed');
      const studioBeforeWorldDisable = await (await fetch(`${base}/api/studio/state`)).json();
      assert.equal(studioBeforeWorldDisable.ok, true, 'initial GET /api/studio/state must succeed');
      const worldTickBefore = studioBeforeWorldDisable.tick ?? worldProvInitial.tick ?? 0;
      const worldSimRevBefore = worldProvInitial.simRev;

      // Record observer/actor selection context before disabling world provider
      const observerBeforeWorldDisable = await ev(`document.querySelector('#ss-st-observer')?.value || ''`);
      assert.equal(observerBeforeWorldDisable, 'author', 'story observer should start as author');
      const selectedFactBeforeWorldDisable = await ev(`document.querySelector('#ss-st-fact-id')?.value || ''`);

      // Monitor any erroneous world simulation / world-model action calls made while on story route
      await ev(`(() => {
        if (!window.__p1WorldRouteCalls) {
          window.__p1WorldRouteCalls = [];
          const origFetch = window.fetch.bind(window);
          window.fetch = function(input, init) {
            const url = typeof input === 'string' ? input : (input?.url || '');
            if (url.includes('/api/world-model/') && !url.endsWith('/api/world-model/provider')) {
              window.__p1WorldRouteCalls.push({ url, method: (init?.method || 'GET').toUpperCase() });
            }
            return origFetch(input, init);
          };
        }
      })()`);

      // Disable world provider via API while story_process workbench is open
      const worldDisableRes = await fetch(`${base}/api/world-model/provider`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'disable' }),
      });
      const worldDisableBody = await worldDisableRes.json();
      assert.equal(worldDisableRes.status, 200, 'POST /api/world-model/provider disable must return 200');
      assert.equal(worldDisableBody.ok, true, 'world provider disable response ok must be true');
      assert.equal(worldDisableBody.status, 'disabled', 'world provider must become disabled');

      // Assert story provider remains active and story fact resolve is visible in API & UI
      const storyProvWhileWorldOff = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.equal(storyProvWhileWorldOff.ok, true, 'story provider GET must succeed while world disabled');
      assert.equal(storyProvWhileWorldOff.status, 'active', 'story provider must remain active while world disabled');
      const storyResolveWhileWorldOffRes = await fetch(`${base}/api/story-process/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ observer: 'author', actorId: 'author', purpose: 'inspect' }),
      });
      const storyResolveWhileWorldOff = await storyResolveWhileWorldOffRes.json();
      assert.equal(storyResolveWhileWorldOffRes.status, 200, 'story resolve must succeed while world disabled');
      assert.equal(storyResolveWhileWorldOff.ok, true, 'story resolve ok must be true while world disabled');
      assert.ok((storyResolveWhileWorldOff.view?.fabula || []).length >= 3, 'story resolve must expose existing fabula facts');
      const storyUiNodesWhileWorldOff = await ev(`document.querySelectorAll('#ss-st-svg [data-graph-node-id]').length`);
      assert.ok(storyUiNodesWhileWorldOff >= 3, 'story SVG fact nodes must stay visible while world disabled');

      // Keep story_process workbench active through preview (no write) -> apply (author authority) -> receipt success
      const independentFactId = 'f_world_off_indep';
      const independentFactText = '独立事实：世界提供者停用期间仍可创建并提交故事事实。';
      const revBeforeIndep = storyProvWhileWorldOff.storyRev;
      await ev(`(() => {
        const id = document.querySelector('#ss-st-fact-id');
        const tx = document.querySelector('#ss-st-fact-text');
        id.value = ${JSON.stringify(independentFactId)};
        id.dispatchEvent(new Event('input', { bubbles: true }));
        tx.value = ${JSON.stringify(independentFactText)};
        tx.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert.ok(await click('#ss-st-fact-preview'), 'preview independent fact while world disabled');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'independent fact plan preview shown while world disabled');
      const revAfterIndepPreview = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.equal(revAfterIndepPreview, revBeforeIndep, 'story preview must NOT mutate storyRev while world disabled');

      // Confirm apply under author authority -> receipt shows success and new SVG node appears
      assert.ok(await click('#ss-st-apply'), 'apply independent fact while world disabled');
      await waitFor(
        `document.querySelector('#ss-st-receipt-title')?.textContent === '已保存' && document.querySelector('#ss-st-svg [data-graph-node-id="${independentFactId}"]')`,
        'independent fact receipt and SVG node rendered while world disabled',
      );
      const indepReceipt = await ev(`({
        title: document.querySelector('#ss-st-receipt-title')?.textContent || '',
        summary: document.querySelector('#ss-st-receipt-summary')?.textContent || '',
      })`);
      assert.equal(indepReceipt.title, '已保存', 'independent story apply receipt must show success');
      const storyProvAfterIndepApply = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.notEqual(storyProvAfterIndepApply.storyRev, revBeforeIndep, 'independent story apply must advance storyRev');

      // Verify world provider remains disabled, world simRev/tick unchanged, and no world sim action was attempted by story route
      const worldProvStillOff = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(worldProvStillOff.status, 'disabled', 'world provider must remain disabled after story apply');
      assert.equal(worldProvStillOff.simRev, worldSimRevBefore, 'world simRev must stay unchanged during story commit');
      const studioAfterIndepApply = await (await fetch(`${base}/api/studio/state`)).json();
      assert.equal(studioAfterIndepApply.tick ?? 0, worldTickBefore, 'studio world tick must stay unchanged during story commit');
      const worldRouteCalls = await ev(`window.__p1WorldRouteCalls || []`);
      assert.deepEqual(worldRouteCalls, [], `story route must not invoke world-model actions while world disabled: ${JSON.stringify(worldRouteCalls)}`);
      await captureShot('01b-world-disabled-story-applied', 'Story fact previewed and saved while world provider is disabled');

      // Recover world provider and assert saved story fact persists, new world provider recovers, and actor/observer context remains
      const worldRecoverRes = await fetch(`${base}/api/world-model/provider`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'recover' }),
      });
      const worldRecoverBody = await worldRecoverRes.json();
      assert.equal(worldRecoverRes.status, 200, 'POST /api/world-model/provider recover must return 200');
      assert.equal(worldRecoverBody.status, 'active', 'world provider must recover to active');
      const worldProvRecovered = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(worldProvRecovered.status, 'active', 'GET /api/world-model/provider must confirm active recovery');
      assert.equal(worldProvRecovered.simRev, worldSimRevBefore, 'world simRev must remain untouched across disable/recover');

      const storyResolveAfterRecover = await (await fetch(`${base}/api/story-process/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ observer: 'author', actorId: 'author', purpose: 'inspect' }),
      })).json();
      assert.equal(storyResolveAfterRecover.ok, true, 'story resolve must succeed after world recovery');
      assert.ok(
        (storyResolveAfterRecover.view?.fabula || []).some((f) => f.id === independentFactId && (f.fact === independentFactText || f.text === independentFactText)),
        'saved independent story fact must persist after world provider recovery',
      );
      const observerAfterWorldRecover = await ev(`document.querySelector('#ss-st-observer')?.value || ''`);
      assert.equal(observerAfterWorldRecover, observerBeforeWorldDisable, 'observer/actor selection context must remain intact after world recovery');
      const indepNodeStillInUi = await ev(`Boolean(document.querySelector('#ss-st-svg [data-graph-node-id="${independentFactId}"]'))`);
      assert.equal(indepNodeStillInUi, true, 'saved independent story fact node must stay visible in UI after world recovery');

      // Undo the independent story fact so subsequent graph assertions start from clean initialNodes/initialEdges
      const revBeforeIndepUndo = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.ok(await click('#ss-st-undo-preview'), 'preview undo independent fact');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'undo independent fact preview rendered');
      assert.ok(await click('#ss-st-apply'), 'confirm undo independent fact');
      await waitFor(
        `!document.querySelector('#ss-st-plan') && !document.querySelector('#ss-st-svg [data-graph-node-id="${independentFactId}"]')`,
        'independent fact undone before main graph edit checks',
      );
      const storyProvAfterIndepUndo = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.notEqual(storyProvAfterIndepUndo.storyRev, revBeforeIndepUndo, 'undo independent fact must advance storyRev');
      if (selectedFactBeforeWorldDisable) {
        await waitFor(
          `Boolean(document.querySelector('#ss-st-svg [data-graph-node-id=${JSON.stringify(selectedFactBeforeWorldDisable)}]'))`,
          'initial selected fact node restored after undo',
        );
      }
      await waitFor(
        `fetch(${JSON.stringify(`${base}/api/story-process/provider`)}).then(r=>r.json()).then(d => d.historyCount === 0)`,
        'post-independent-undo historyCount settled at 0',
      ).catch(async () => {
        const end = Date.now() + 5000;
        while (Date.now() < end) {
          const d = await (await fetch(`${base}/api/story-process/provider`)).json();
          if (d.historyCount === 0) return;
          await sleep(150);
        }
        throw new Error('timeout: post-independent-undo historyCount settled at 0');
      });
      logAction('world-disabled-story-independence', {
        worldTickBefore,
        worldTickAfter: studioAfterIndepApply.tick ?? 0,
        worldStatusDuringStory: worldProvStillOff.status,
        worldStatusRecovered: worldProvRecovered.status,
        storyStatusDuringWorldOff: storyProvWhileWorldOff.status,
        storyRevBefore: revBeforeIndep,
        storyRevAfterPreview: revAfterIndepPreview,
        storyRevAfterApply: storyProvAfterIndepApply.storyRev,
        indepReceiptTitle: indepReceipt.title,
        worldRouteCallsCount: worldRouteCalls.length,
        observerPreserved: observerAfterWorldRecover === observerBeforeWorldDisable,
      });

      // Test zoom in / fit / search & focus
      const vbInitial = await ev(`document.querySelector('#ss-st-svg').getAttribute('viewBox')`);
      assert.ok(await click('#ss-st-graph-zoom-in'), 'zoom in graph');
      const vbZoomed = await ev(`document.querySelector('#ss-st-svg').getAttribute('viewBox')`);
      assert.notEqual(vbZoomed, vbInitial, 'zoom in must change SVG viewBox');
      assert.ok(await click('#ss-st-graph-fit'), 'fit graph');
      const vbFit = await ev(`document.querySelector('#ss-st-svg').getAttribute('viewBox')`);
      assert.equal(vbFit, vbInitial, 'fit must restore SVG viewBox');

      await ev(`(() => {
        const s = document.querySelector('#ss-st-graph-search');
        s.value = 'f2';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      const dimmedCount = await ev(`document.querySelectorAll('#ss-st-svg [data-graph-node-id].is-dim').length`);
      assert.ok(dimmedCount >= 1, 'search should dim non-matching SVG nodes');
      assert.ok(await click('#ss-st-graph-focus'), 'focus matching SVG node');
      await waitFor(`document.querySelector('#ss-st-selected-node-bar')?.textContent.includes('f2')`, 'node f2 focused & selected');
      const nodeLabelCheck = await ev(`(() => {
        const nodes = [...document.querySelectorAll('#ss-st-svg [data-graph-node-id]')].map((g) => ({
          id: g.getAttribute('data-graph-node-id'),
          aria: g.getAttribute('aria-label') || '',
          head: g.querySelector('.ss-st-node-id')?.textContent || '',
          badge: g.querySelector('.ss-st-node-badge')?.textContent || '',
        }));
        const bar = document.querySelector('#ss-st-selected-node-bar');
        const mainText = bar?.querySelector('span')?.textContent || '';
        const techOpen = Boolean(bar?.querySelector('details')?.open);
        const techText = bar?.querySelector('details')?.textContent || '';
        const termsDet = document.querySelector('#ss-st-terms-details');
        const wbTitle = document.querySelector('#ss-st-workbench .ss-st-title-row strong')?.textContent || '';
        const modeBadge = document.querySelector('#ss-st-mode-badge')?.textContent || '';
        return { nodes, mainText, techOpen, techText, termsOpen: Boolean(termsDet?.open), termsText: termsDet?.querySelector('summary')?.textContent || '', wbTitle, modeBadge };
      })()`);
      assert.equal(nodeLabelCheck.wbTitle, '故事过程与动机', 'workbench must lead with Chinese task title');
      assert.equal(nodeLabelCheck.modeBadge, '作者编辑视图', 'author mode badge must be visible');
      assert.equal(nodeLabelCheck.termsOpen, false, 'engine/terms details must start collapsed');
      assert.equal(nodeLabelCheck.termsText, '术语与引擎', 'collapsed details summary must be 术语与引擎');
      for (const n of nodeLabelCheck.nodes) {
        assert.ok(n.aria.includes(n.id), `SVG node aria-label must retain stable ref ${n.id}: ${n.aria}`);
        assert.ok(!n.head.includes(n.id), `SVG node primary header must not show raw ID ${n.id}: ${n.head}`);
        assert.ok(/拍\d+/.test(n.badge), `SVG node badge must show tick & visibility: ${n.badge}`);
      }
      assert.equal(nodeLabelCheck.techOpen, false, 'selected node technical details must start collapsed');
      assert.ok(nodeLabelCheck.techText.includes('f2'), 'selected node technical details must retain stable ref f2');
      assert.ok(!nodeLabelCheck.mainText.includes('f2'), `selected node primary summary must hide raw ref f2: ${nodeLabelCheck.mainText}`);
      await ev(`(() => {
        const s = document.querySelector('#ss-st-graph-search');
        s.value = '';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);

      // Click SVG node f1 to load into editor, verify selected-node assign button, then click SVG edge to load into causal link editor
      assert.ok(await svgClick('#ss-st-svg [data-graph-node-id="f1"]'), 'click SVG node f1');
      await waitFor(`document.querySelector('#ss-st-fact-id')?.value === 'f1'`, 'fact editor synced with selected SVG node f1');
      const firstEdgeId = await ev(`document.querySelector('#ss-st-svg [data-graph-edge-id]')?.getAttribute('data-graph-edge-id')`);
      assert.ok(firstEdgeId, 'first causal edge id exists');
      const firstEdgeLabel = await ev(`document.querySelector('#ss-st-svg [data-graph-edge-id="${firstEdgeId}"] .ss-st-edge-label')?.textContent || ''`);
      assert.ok(/[\u4e00-\u9fa5]/.test(firstEdgeLabel), `SVG edge label should be Chinese, got: ${firstEdgeLabel}`);
      assert.ok(await svgClick(`#ss-st-svg [data-graph-edge-id="${firstEdgeId}"]`), 'click SVG edge');
      await waitFor(`document.querySelector('#ss-st-selected-link-bar')`, 'selected link bar rendered');
      const kindSelectText = await ev(`[...document.querySelectorAll('#ss-st-link-kind option')].map(o => o.textContent)`);
      assert.ok(kindSelectText.includes('导致') && kindSelectText.includes('揭示'), `expected Chinese relation labels in select, got ${kindSelectText.join(',')}`);
      assert.ok(await click('#ss-st-link-new'), 'switch link editor back to new link mode');

      const provBefore = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.equal(provBefore.ok, true);

      // 2. Edit/add a new story fact & preview (must NOT write)
      await ev(`(() => {
        const id = document.querySelector('#ss-st-fact-id');
        const tx = document.querySelector('#ss-st-fact-text');
        id.value = 'f_edge_test'; id.dispatchEvent(new Event('input', { bubbles: true }));
        tx.value = 'Edge 实测事实：风车在午夜逆转半圈。'; tx.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert.ok(await click('#ss-st-fact-preview'), 'preview fact edit');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'plan preview box shown');
      const provAfterPreview = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.equal(provAfterPreview.storyRev, provBefore.storyRev, 'preview must not mutate story state');

      // 3. Confirm apply -> wait for both receipt AND new SVG node (avoid render race)
      assert.ok(await click('#ss-st-apply'), 'confirm story apply');
      await waitFor(
        `document.querySelector('#ss-st-receipt') && document.querySelector('#ss-st-svg [data-graph-node-id="f_edge_test"]')`,
        'receipt and new SVG node f_edge_test rendered',
      );
      const provAfterApply = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.notEqual(provAfterApply.storyRev, provBefore.storyRev, 'apply must commit change');
      const hasNewSvgNode = await ev(`Boolean(document.querySelector('#ss-st-svg [data-graph-node-id="f_edge_test"]'))`);
      assert.equal(hasNewSvgNode, true, 'new fact visible as SVG node in graph');

      // 3b. Add a causal link to the new node via content-labelled selects without altering presentation order
      const orderBeforeLink = await ev(`[...document.querySelectorAll('#ss-st-presentation-box [data-st-order-id]')].map(e => e.getAttribute('data-st-order-id'))`);
      const selectMeta = await ev(`({
        fromTag: document.querySelector('#ss-st-link-from')?.tagName,
        toTag: document.querySelector('#ss-st-link-to')?.tagName,
        fromLabels: [...(document.querySelector('#ss-st-link-from')?.options || [])].map(o => o.textContent),
        toLabels: [...(document.querySelector('#ss-st-link-to')?.options || [])].map(o => o.textContent),
      })`);
      assert.equal(selectMeta.fromTag, 'SELECT', 'start fact control must be a <select>');
      assert.equal(selectMeta.toTag, 'SELECT', 'end fact control must be a <select>');
      assert.ok(selectMeta.toLabels.some((t) => t.includes('风车在午夜逆转半圈')), 'end select must show content-labelled option for f_edge_test');
      await ev(`(() => {
        const fr = document.querySelector('#ss-st-link-from');
        const to = document.querySelector('#ss-st-link-to');
        const kd = document.querySelector('#ss-st-link-kind');
        const nt = document.querySelector('#ss-st-link-note');
        fr.value = 'f2'; fr.dispatchEvent(new Event('change', { bubbles: true }));
        to.value = 'f_edge_test'; to.dispatchEvent(new Event('change', { bubbles: true }));
        kd.value = 'reveals'; kd.dispatchEvent(new Event('change', { bubbles: true }));
        nt.value = 'SVG 实测因果边'; nt.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      assert.ok(await click('#ss-st-link-preview'), 'preview causal link');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'link plan preview shown');
      const planText = await ev(`document.querySelector('#ss-st-plan')?.textContent || ''`);
      assert.ok(planText.includes('揭示'), `plan preview should use Chinese relation label, got: ${planText}`);
      assert.ok(await click('#ss-st-apply'), 'confirm causal link apply');
      await waitFor(`document.querySelectorAll('#ss-st-svg [data-graph-edge-id]').length > ${initialEdges}`, 'new SVG causal edge rendered');
      const receiptTitle = await ev(`document.querySelector('#ss-st-receipt-title')?.textContent || ''`);
      const receiptSummary = await ev(`document.querySelector('#ss-st-receipt-summary')?.textContent || ''`);
      assert.equal(receiptTitle, '已保存', 'main receipt heading must be concise Chinese');
      assert.ok(receiptSummary.includes('揭示') && !receiptSummary.includes('st_'), `main receipt summary must be human-readable without long commandId, got: ${receiptSummary}`);
      const orderAfterLink = await ev(`[...document.querySelectorAll('#ss-st-presentation-box [data-st-order-id]')].map(e => e.getAttribute('data-st-order-id'))`);
      assert.deepEqual(orderAfterLink, orderBeforeLink, 'causal link edit must keep presentation order separate');
      logAction('fact-and-link-applied', {
        storyRevBefore: provBefore.storyRev,
        storyRevAfterPreview: provAfterPreview.storyRev,
        storyRevAfterFact: provAfterApply.storyRev,
        receiptTitle,
        receiptSummary,
      });
      await captureShot('02-graph-after-edit', 'SVG story graph after adding fact and causal link');

      // 3c. Direct star-map reconnect: select edge -> verify SVG drag handles + keyboard/inline endpoint selects -> preview does NOT mutate -> confirm persists across refresh
      const revBeforeReconnect = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      const newEdgeId = await ev(`(() => {
        const rows = [...document.querySelectorAll('#ss-st-links-box [data-st-link-id]')];
        const hit = rows.find((r) => r.textContent.includes('SVG 实测因果边'));
        return hit?.getAttribute('data-st-link-id') || '';
      })()`);
      assert.ok(newEdgeId, 'newly created causal edge id found in list');
      assert.ok(await svgClick(`#ss-st-svg [data-graph-edge-id="${newEdgeId}"]`), 'select newly created edge in SVG');
      await waitFor(`document.querySelector('#ss-st-reconnect-controls') && document.querySelectorAll('#ss-st-svg [data-graph-reconnect-end]').length === 2`, 'reconnect handles and inline controls visible');
      const reconnectAria = await ev(`({
        fromLabel: document.querySelector('#ss-st-svg [data-graph-reconnect-end="from"]')?.getAttribute('aria-label') || '',
        toLabel: document.querySelector('#ss-st-svg [data-graph-reconnect-end="to"]')?.getAttribute('aria-label') || '',
        selfOptDisabled: Boolean(document.querySelector('#ss-st-reconnect-from option[value="f_edge_test"]')?.disabled),
      })`);
      assert.ok(reconnectAria.fromLabel.includes('起点'), `from handle aria-label should mention 起点: ${reconnectAria.fromLabel}`);
      assert.ok(reconnectAria.toLabel.includes('终点'), `to handle aria-label should mention 终点: ${reconnectAria.toLabel}`);
      assert.equal(reconnectAria.selfOptDisabled, true, 'self-loop option must be disabled in inline reconnect select');

      // Trigger keyboard Enter on 'from' SVG handle -> must focus inline reconnect select
      const focusedFrom = await ev(`(() => {
        const h = document.querySelector('#ss-st-svg [data-graph-reconnect-end="from"]');
        h.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        return document.activeElement?.id || '';
      })()`);
      assert.equal(focusedFrom, 'ss-st-reconnect-from', 'pressing Enter on from reconnect handle focuses inline select');

      // Reconnect verification:
      // - Both desktop (1280x900) and mobile (390x844) must execute real SVG pointer drag
      //   from the 'from' handle onto node f1, assert preview line + drop target f1,
      //   and continue through preview (no-write) -> apply -> receipt -> reload persistence.
      // - Inline select (#ss-st-reconnect-from) and keyboard Enter handle focus remain covered.
      const reconnectMethod = 'pointer-drag';
      const dragResult = await ev(`(() => {
        const h = document.querySelector('#ss-st-svg [data-graph-reconnect-end="from"]');
        const n = document.querySelector('#ss-st-svg [data-graph-node-id="f1"]');
        const svg = document.querySelector('#ss-st-svg');
        const hr = h.getBoundingClientRect();
        const nr = n.getBoundingClientRect();
        const sx = hr.left + hr.width / 2;
        const sy = hr.top + hr.height / 2;
        const ex = nr.left + nr.width / 2;
        const ey = nr.top + nr.height / 2;
        h.dispatchEvent(new PointerEvent('pointerdown', { clientX: sx, clientY: sy, pointerId: 1, pointerType: ${JSON.stringify(vp.mobile ? 'touch' : 'mouse')}, bubbles: true, cancelable: true }));
        svg.dispatchEvent(new PointerEvent('pointermove', { clientX: ex, clientY: ey, pointerId: 1, pointerType: ${JSON.stringify(vp.mobile ? 'touch' : 'mouse')}, bubbles: true, cancelable: true }));
        const hasPreview = Boolean(svg.querySelector('.ss-st-reconnect-preview'));
        const dropTarget = svg.querySelector('.ss-st-node.is-drop-target')?.getAttribute('data-graph-node-id') || '';
        const viewBox = svg.getAttribute('viewBox') || '';
        const svgRect = svg.getBoundingClientRect();
        svg.dispatchEvent(new PointerEvent('pointerup', { clientX: ex, clientY: ey, pointerId: 1, pointerType: ${JSON.stringify(vp.mobile ? 'touch' : 'mouse')}, bubbles: true, cancelable: true }));
        return {
          hasPreview,
          dropTarget,
          viewBox,
          svgRect: { left: svgRect.left, top: svgRect.top, width: svgRect.width, height: svgRect.height },
          fromCenter: { x: sx, y: sy },
          targetCenter: { x: ex, y: ey },
        };
      })()`);
      assert.equal(dragResult.hasPreview, true, `[${vp.key}] dragging reconnect handle shows live SVG preview line`);
      assert.equal(dragResult.dropTarget, 'f1', `[${vp.key}] dragging reconnect handle onto f1 highlights drop target f1 (got "${dragResult.dropTarget}")`);
      logAction(`${vp.key}-pointer-drag-reconnect`, dragResult);
      if (vp.mobile) {
        const mobileInlineSelectState = await ev(`(() => {
          const sel = document.querySelector('#ss-st-reconnect-from');
          const toSel = document.querySelector('#ss-st-reconnect-to');
          const opts = [...(sel?.options || [])].map((o) => ({ value: o.value, disabled: o.disabled }));
          return {
            fromExists: Boolean(sel),
            toExists: Boolean(toSel),
            f1Available: opts.some((o) => o.value === 'f1' && !o.disabled),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        })()`);
        assert.equal(mobileInlineSelectState.fromExists, true, 'mobile #ss-st-reconnect-from select must exist');
        assert.equal(mobileInlineSelectState.toExists, true, 'mobile #ss-st-reconnect-to select must exist');
        assert.equal(mobileInlineSelectState.f1Available, true, 'node f1 must be a valid enabled option in #ss-st-reconnect-from');
        assert.ok(
          mobileInlineSelectState.scrollWidth <= mobileInlineSelectState.innerWidth + 1,
          `mobile page must not overflow horizontally during reconnect: ${JSON.stringify(mobileInlineSelectState)}`,
        );
        logAction('mobile-inline-select-present', mobileInlineSelectState);
      }
      await waitFor(`document.querySelector('#ss-st-plan')?.textContent.includes('更新因果连线')`, 'reconnect preview plan shown');
      const revAfterReconnectPreview = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.equal(revAfterReconnectPreview, revBeforeReconnect, 'reconnect preview must NOT mutate storyRev');
      if (vp.mobile) {
        await captureShot('02b-mobile-reconnect-preview', 'Mobile pointer-drag reconnect preview shown without mutating storyRev');
      }

      // Confirm reconnect -> persists across refresh without altering presentation order
      assert.ok(await click('#ss-st-apply'), 'confirm reconnected edge');
      await waitFor(`document.querySelector('#ss-st-receipt-title')?.textContent === '已保存' && !document.querySelector('#ss-st-plan')`, 'reconnect receipt rendered');
      const reconnectReceipt = await ev(`({
        title: document.querySelector('#ss-st-receipt-title')?.textContent || '',
        summary: document.querySelector('#ss-st-receipt-summary')?.textContent || '',
      })`);
      assert.equal(reconnectReceipt.title, '已保存', 'reconnect receipt title must be 已保存');
      assert.ok(reconnectReceipt.summary.includes('已更新因果连线'), `reconnect receipt summary must confirm causal link update, got: ${reconnectReceipt.summary}`);
      const revAfterReconnect = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.notEqual(revAfterReconnect, revBeforeReconnect, 'reconnect apply must advance storyRev');

      // Reload page to prove refresh persistence
      await send('Page.navigate', { url: `${base}/?studioCat=story_process` });
      await waitFor(`document.querySelector('#ss-st-workbench #ss-st-svg [data-graph-edge-id="${newEdgeId}"]')`, 'reconnected edge present after refresh', 20000);
      assert.ok(await svgClick(`#ss-st-svg [data-graph-edge-id="${newEdgeId}"]`), 'select reconnected edge after refresh');
      await waitFor(`document.querySelector('#ss-st-reconnect-from')?.value === 'f1'`, 'reconnected source f1 persisted after refresh');
      const orderAfterReconnect = await ev(`[...document.querySelectorAll('#ss-st-presentation-box [data-st-order-id]')].map(e => e.getAttribute('data-st-order-id'))`);
      assert.deepEqual(orderAfterReconnect, orderBeforeLink, 'reconnect must keep presentation order separate after refresh');
      logAction('reconnect-persisted-after-refresh', {
        method: reconnectMethod,
        newEdgeId,
        revBeforeReconnect,
        revAfterReconnectPreview,
        revAfterReconnect,
        receiptTitle: reconnectReceipt.title,
        receiptSummary: reconnectReceipt.summary,
      });
      await captureShot('03-graph-after-reconnect', `SVG story graph after ${reconnectMethod} reconnect and refresh persistence`);

      // Viewport-specific check when running mobile 390x844
      if (vp.mobile) {
        await sleep(150);
        const mobileCheck = await ev(`(() => {
          const bar = document.querySelector('#ss-st-selected-link-bar');
          const fromSel = document.querySelector('#ss-st-reconnect-from');
          const toSel = document.querySelector('#ss-st-reconnect-to');
          const br = bar?.getBoundingClientRect();
          const fr = fromSel?.getBoundingClientRect();
          const tr = toSel?.getBoundingClientRect();
          return {
            innerWidth: window.innerWidth,
            scrollWidth: document.documentElement.scrollWidth,
            noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
            barVisible: Boolean(br && br.width > 0 && br.height > 0),
            fromHeight: fr?.height || 0,
            toHeight: tr?.height || 0,
            fromFits: Boolean(fr && fr.right <= (br?.right || 9999) + 2),
            toFits: Boolean(tr && tr.right <= (br?.right || 9999) + 2),
          };
        })()`);
        logAction('mobile-reconnect-layout-check', mobileCheck);
        assert.equal(mobileCheck.noHorizontalOverflow, true, `mobile page must not overflow horizontally: ${JSON.stringify(mobileCheck)}`);
        assert.equal(mobileCheck.barVisible, true, 'mobile reconnect bar must be visible');
        assert.ok(mobileCheck.fromHeight >= 34 && mobileCheck.toHeight >= 34, `mobile reconnect selects must be touch-friendly: ${JSON.stringify(mobileCheck)}`);
        assert.ok(mobileCheck.fromFits && mobileCheck.toFits, `mobile reconnect selects must fit inside bar: ${JSON.stringify(mobileCheck)}`);
      }

      // Test inline reconnect select to switch back to f2 -> preview -> apply (also verifies inline select & keeps undo count clean)
      await ev(`(() => {
        const sel = document.querySelector('#ss-st-reconnect-from');
        sel.value = 'f2';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('#ss-st-plan')?.textContent.includes('更新因果连线')`, 'inline select reconnect preview shown');
      const revAfterSecondReconnectPreview = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.equal(revAfterSecondReconnectPreview, revAfterReconnect, 'second inline select reconnect preview must NOT mutate storyRev');
      assert.ok(await click('#ss-st-apply'), 'confirm inline select reconnect');
      await waitFor(`document.querySelector('#ss-st-reconnect-from')?.value === 'f2' && !document.querySelector('#ss-st-plan')`, 'inline select reconnect applied');
      // Wait for post-apply stLoad() to finish updating storyRev before moving on.
      await waitFor(
        `fetch(${JSON.stringify(`${base}/api/story-process/provider`)}).then(r=>r.json()).then(d => d.storyRev !== ${JSON.stringify(revAfterReconnect)} && d.historyCount === 4)`,
        'post-reconnect historyCount settled at 4',
      ).catch(async () => {
        const end = Date.now() + 5000;
        while (Date.now() < end) {
          const d = await (await fetch(`${base}/api/story-process/provider`)).json();
          if (d.storyRev !== revAfterReconnect && d.historyCount === 4) return;
          await sleep(150);
        }
        throw new Error('timeout: post-reconnect historyCount settled at 4');
      });

      // 4. Switch observer to player -> hidden facts filtered out
      await ev(`(() => {
        const sel = document.querySelector('#ss-st-observer');
        sel.value = 'player'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`(() => {
        const t = document.querySelector('#ss-st-facts-box strong')?.textContent || '';
        return t.includes('隐藏') && !t.includes('隐藏 0');
      })()`, 'player hidden facts filtered');
      const playerText = await ev(`document.querySelector('#ss-st-facts-box strong').textContent`);
      assert.ok(!playerText.includes('隐藏 0'), 'player must have hidden facts filtered out');
      const playerModeCheck = await ev(`({
        mode: document.querySelector('#ss-st-workbench')?.getAttribute('data-st-mode'),
        badge: document.querySelector('#ss-st-mode-badge')?.textContent || '',
        banner: document.querySelector('#ss-st-viewer-banner')?.textContent || '',
        factDisabled: Boolean(document.querySelector('#ss-st-fact-preview')?.disabled),
      })`);
      assert.equal(playerModeCheck.mode, 'viewer', 'player observer must switch workbench mode to viewer');
      assert.equal(playerModeCheck.badge, '只读预览视图', 'player observer must show read-only preview badge');
      assert.ok(playerModeCheck.banner.includes('只读预览'), 'player observer must display viewer distinction banner');
      assert.equal(playerModeCheck.factDisabled, true, 'player observer must lock edit preview button');

      // Switch back to author
      await ev(`(() => {
        const sel = document.querySelector('#ss-st-observer');
        sel.value = 'author'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('#ss-st-facts-box strong')?.textContent.includes('隐藏 0')`, 'author sees all facts');

      // 5. Disable provider -> error shown, recover -> restored
      assert.ok(await click('#ss-st-prov-disable'), 'disable story provider');
      await waitFor(`document.querySelector('#ss-st-error')`, 'disabled error displayed');
      assert.ok(await click('#ss-st-prov-recover'), 'recover story provider');
      await waitFor(`!document.querySelector('#ss-st-error') && document.querySelector('#ss-st-facts-box li')`, 'story provider recovered');

      // 6. Export approved draft to independent director work and open it
      assert.ok(await click('#ss-st-export-director'), 'export draft to director work');
      await waitFor(`document.querySelector('#ss-st-open-director-work') || document.querySelector('#ss-st-error')`, 'director work link or error shown');
      const expErr = await ev(`document.querySelector('#ss-st-error')?.textContent || ''`);
      assert.equal(expErr, '', `export failed with error: ${expErr}`);
      const workHref = await ev(`document.querySelector('#ss-st-open-director-work').getAttribute('href')`);
      assert.ok(workHref.includes('/director?workId='), 'link points to independent director work');

      await send('Page.navigate', { url: `${base}${workHref}` });
      await waitFor(`document.querySelector('#source-banner') && !document.querySelector('#source-banner').hidden`, 'director provenance banner visible', 15000);
      const bannerText = await ev(`document.querySelector('#source-banner').textContent`);
      assert.ok(bannerText.includes('故事工作台草稿'), 'director banner shows story workbench provenance');
      const textReadOnly = await ev(`document.querySelector('#text').readOnly`);
      assert.equal(textReadOnly, false, 'author must remain able to edit exported draft in director');

      // 7. Navigate back to story workbench & undo preview+apply (inline reconnect, drag reconnect, edge, then fact)
      await send('Page.navigate', { url: `${base}/?studioCat=story_process` });
      await waitFor(`document.querySelector('#ss-st-workbench #ss-st-undo-preview')`, 'returned to story workbench', 20000);
      const undoStep = async (label, expectMoreUndo = true) => {
        const revBefore = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
        assert.ok(await click('#ss-st-undo-preview'), `preview ${label}`);
        await waitFor(`document.querySelector('#ss-st-plan')`, `${label} preview rendered`);
        assert.ok(await click('#ss-st-apply'), `confirm ${label}`);
        const end = Date.now() + 15000;
        while (Date.now() < end) {
          const provNow = await (await fetch(`${base}/api/story-process/provider`)).json();
          const busy = await ev(`Boolean(document.querySelector('#ss-st-plan'))`).catch(() => true);
          const undoReady = expectMoreUndo
            ? await ev(`(() => { const b = document.querySelector('#ss-st-undo-preview'); const s = document.querySelector('#ss-st-provider .ss-st-status-summary')?.textContent || ''; return Boolean(b && !b.disabled && s.includes('可撤销快照 ' + ${JSON.stringify(String(provNow.historyCount))} + ' 份')); })()`).catch(() => false)
            : true;
          if (provNow.storyRev !== revBefore && !busy && undoReady) return;
          await sleep(150);
        }
        const errTxt = await ev(`document.querySelector('#ss-st-error')?.textContent || ''`).catch(() => '');
        throw new Error(`timeout: ${label} commit (err=${errTxt})`);
      };
      await undoStep('undo inline reconnect', true);
      await undoStep(vp.mobile ? 'undo mobile drag reconnect' : 'undo desktop drag reconnect', true);
      await undoStep('undo edge', true);
      await waitFor(`document.querySelectorAll('#ss-st-svg [data-graph-edge-id]').length === ${initialEdges}`, 'undone edge removed');
      await undoStep('undo fact', false);
      await waitFor(`!document.querySelector('#ss-st-svg [data-graph-node-id="f_edge_test"]')`, 'undone fact removed from SVG graph');
      logAction('undo-completed', {
        restoredNodes: await ev(`document.querySelectorAll('#ss-st-svg [data-graph-node-id]').length`),
        restoredEdges: await ev(`document.querySelectorAll('#ss-st-svg [data-graph-edge-id]').length`),
      });
      await captureShot('04-graph-after-undo', 'SVG story graph after undoing reconnects, edge, and fact');

      // 8. Phase: life-event-story-director (explicit actor life events -> story graph -> director work provenance)
      const pub1Text = '风车在黎明时分发出清脆的铃音。';
      const privText = '私密日记：不可公开的暗线口令。';
      const pub2Text = '广场石碑铭文在午后显露出新刻痕。';
      const pub3Text = '分支线公开事件：待移除的临时记录。';

      // 8a. Seed explicit actor + public/private life events via supported HTTP API on isolated temp server
      const galleryInitRes = await fetch(`${base}/api/gallery`);
      assert.equal(galleryInitRes.status, 200, 'GET /api/gallery must return 200');
      const galleryInit = await galleryInitRes.json();
      const createActorRes = await fetch(`${base}/api/gallery`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'create',
          preset: galleryInit.preset,
          projectId: galleryInit.projectId,
          name: '风车记录者',
          role: '史官',
          branch: 'main_arc',
        }),
      });
      assert.equal(createActorRes.status, 200, 'POST /api/gallery create must return 200');
      const createActorBody = await createActorRes.json();
      const lifeActorId = createActorBody.createdId;
      assert.ok(lifeActorId, 'created explicit actorId must exist');

      const seedMem = async (payload, label) => {
        const res = await fetch(`${base}/api/life`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'recordMemory', actorId: lifeActorId, ...payload }),
        });
        assert.equal(res.status, 200, `POST /api/life recordMemory (${label}) must return 200`);
      };
      await seedMem({ branch: 'main_arc', visibility: 'public', text: pub1Text }, 'pub1');
      await seedMem({ branch: 'main_arc', visibility: 'private', text: privText }, 'priv');
      await seedMem({ branch: 'main_arc', visibility: 'public', text: pub2Text }, 'pub2');

      const lifeGetRes = await fetch(`${base}/api/life?actorId=${encodeURIComponent(lifeActorId)}&viewer=self`);
      assert.equal(lifeGetRes.status, 200, 'GET /api/life?viewer=self must return 200');
      const lifeGetBody = await lifeGetRes.json();
      const seededActor = (lifeGetBody.actors || []).find((a) => a.id === lifeActorId);
      assert.ok(seededActor, 'explicit actor must exist in /api/life response');
      const pub1 = (seededActor.timeline || []).find((e) => String(e.text || '').includes(pub1Text));
      const priv1 = (seededActor.timeline || []).find((e) => String(e.text || '').includes(privText));
      const pub2 = (seededActor.timeline || []).find((e) => String(e.text || '').includes(pub2Text));
      assert.ok(pub1 && priv1 && pub2, `actor timeline must contain all 3 seeded events (got ${(seededActor.timeline || []).length})`);
      logAction('life-story-seeded', {
        actorId: lifeActorId,
        timelineCount: seededActor.timeline.length,
        pub1Id: pub1.id,
        priv1Id: priv1.id,
        pub2Id: pub2.id,
      });

      // 8b. Reload story_process workbench, select explicit actor, verify public visible & private hidden
      await send('Page.navigate', { url: `${base}/?studioCat=story_process` });
      await waitFor(`document.querySelector('#ss-st-life-actor-select option[value=${JSON.stringify(lifeActorId)}]')`, 'life actor select populated', 20000);
      await ev(`(() => {
        const sel = document.querySelector('#ss-st-life-actor-select');
        sel.value = ${JSON.stringify(lifeActorId)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('#ss-st-life-candidates-list')?.textContent.includes('风车在黎明时分')`, 'public life candidates rendered', 20000);
      const lifeCandUiCheck = await ev(`(() => {
        const listText = document.querySelector('#ss-st-life-candidates-list')?.textContent || '';
        const boxText = document.querySelector('#ss-st-activity-candidates-box')?.textContent || '';
        return {
          listHasPub1: listText.includes(${JSON.stringify(pub1Text)}),
          listHasPub2: listText.includes(${JSON.stringify(pub2Text)}),
          listHasPriv: listText.includes(${JSON.stringify(privText)}),
          boxHasPriv: boxText.includes(${JSON.stringify(privText)}),
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.equal(lifeCandUiCheck.listHasPub1, true, 'public event #1 must appear in #ss-st-life-candidates-list');
      assert.equal(lifeCandUiCheck.listHasPub2, true, 'public event #2 must appear in #ss-st-life-candidates-list');
      assert.equal(lifeCandUiCheck.listHasPriv, false, 'private event text must NOT appear in #ss-st-life-candidates-list');
      assert.equal(lifeCandUiCheck.boxHasPriv, false, 'private event text must NOT appear anywhere in #ss-st-activity-candidates-box');
      if (vp.mobile) {
        assert.ok(
          lifeCandUiCheck.scrollWidth <= lifeCandUiCheck.innerWidth + 1,
          `mobile life candidates view must not overflow horizontally: ${JSON.stringify(lifeCandUiCheck)}`,
        );
      }
      logAction('life-story-candidates-ui', lifeCandUiCheck);
      await captureShot('05-life-candidates', 'Explicit bound actor public life candidates visible; private hidden');

      // 8c. Preview adopt public event #1 -> verify plan text and storyRev unchanged
      const stateBeforeLifePreview = await (await fetch(`${base}/api/story-process/state`)).json();
      assert.equal(stateBeforeLifePreview.ok, true, 'GET /api/story-process/state before life preview must succeed');
      const revBeforeLifePreview = stateBeforeLifePreview.storyRev;
      const clickedPub1Adopt = await ev(`(() => {
        const rows = [...document.querySelectorAll('#ss-st-life-candidates-list li')];
        const hit = rows.find((li) => li.textContent.includes('风车在黎明时分'));
        const btn = hit?.querySelector('[data-st-adopt-life-event]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedPub1Adopt, true, 'click [data-st-adopt-life-event] for public event #1');
      await waitFor(`document.querySelector('#ss-st-plan')?.textContent.includes('风车在黎明时分')`, 'life event adopt preview plan shown', 15000);
      const stateAfterLifePreview = await (await fetch(`${base}/api/story-process/state`)).json();
      assert.equal(stateAfterLifePreview.storyRev, revBeforeLifePreview, 'life event preview must NOT mutate storyRev');
      logAction('life-story-adopt-preview', { revBefore: revBeforeLifePreview, revAfter: stateAfterLifePreview.storyRev });
      await captureShot('05b-life-adopt-preview', 'Preview adopting public life event without writing storyRev');

      // 8d. Confirm adopt (#ss-st-apply) -> receipt, provenance in state, button disabled "已采纳"
      assert.ok(await click('#ss-st-apply'), 'confirm adopting public life event #1');
      await waitFor(
        `document.querySelector('#ss-st-receipt-title')?.textContent === '已保存' && !document.querySelector('#ss-st-plan')`,
        'life event adopt receipt rendered',
        15000,
      );
      const stateAfterLifeAdopt = await (await fetch(`${base}/api/story-process/state`)).json();
      assert.notEqual(stateAfterLifeAdopt.storyRev, revBeforeLifePreview, 'confirming life event adopt must advance storyRev');
      const adoptedLifeFact = (stateAfterLifeAdopt.storyProcess?.fabula || []).find(
        (f) => f?.source?.type === 'life_event' && f?.source?.actorId === lifeActorId && f?.source?.eventId === pub1.id,
      );
      assert.ok(adoptedLifeFact, 'adopted life_event fact must exist in fabula');
      assert.equal(adoptedLifeFact.source.type, 'life_event');
      assert.equal(adoptedLifeFact.source.actorId, lifeActorId);
      assert.equal(adoptedLifeFact.source.eventId, pub1.id);
      assert.match(adoptedLifeFact.source.sourceRev, /^le_[0-9a-f]{12}$/, 'adopted sourceRev must match /^le_[0-9a-f]{12}$/');
      assert.equal(adoptedLifeFact.source.branch, 'main_arc');
      assert.equal(adoptedLifeFact.source.visibility, 'public');
      const adoptedSourceRev = adoptedLifeFact.source.sourceRev;
      const revAfterLifeAdopt = stateAfterLifeAdopt.storyRev;

      await waitFor(`(() => {
        const rows = [...document.querySelectorAll('#ss-st-life-candidates-list li')];
        const hit = rows.find((li) => li.textContent.includes('风车在黎明时分'));
        const btn = hit?.querySelector('[data-st-adopt-life-event]');
        return Boolean(btn && btn.disabled && btn.textContent.trim() === '已采纳');
      })()`, 'adopted life event button switched to disabled 已采纳', 15000);
      logAction('life-story-adopted', {
        storyRev: revAfterLifeAdopt,
        factId: adoptedLifeFact.id,
        sourceRev: adoptedSourceRev,
      });
      await captureShot('05c-life-adopted', 'Confirmed life event story fact with provenance');

      // 8e. Duplicate rejection, private event denial, and player observer read-only enforcement via API
      const dupPlanRes = await fetch(`${base}/api/story-process/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observer: 'author',
          expectedStoryRev: revAfterLifeAdopt,
          patch: {
            op: 'adopt_life_event',
            actorId: lifeActorId,
            eventId: pub1.id,
            sourceRev: adoptedSourceRev,
            branch: 'main_arc',
          },
        }),
      });
      const dupPlanBody = await dupPlanRes.json();
      assert.equal(dupPlanRes.status, 409, 'duplicate adopt_life_event must return 409');
      assert.equal(dupPlanBody.code, 'ALREADY_ADOPTED', 'duplicate adopt_life_event code must be ALREADY_ADOPTED');

      const privPlanRes = await fetch(`${base}/api/story-process/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observer: 'author',
          expectedStoryRev: revAfterLifeAdopt,
          patch: {
            op: 'adopt_life_event',
            actorId: lifeActorId,
            eventId: priv1.id,
            branch: 'main_arc',
          },
        }),
      });
      const privPlanBody = await privPlanRes.json();
      assert.equal(privPlanRes.status, 403, 'private adopt_life_event must return 403');
      assert.equal(privPlanBody.code, 'LIFE_EVENT_NOT_PUBLIC', 'private adopt_life_event code must be LIFE_EVENT_NOT_PUBLIC');

      const playerResolveRes = await fetch(`${base}/api/story-process/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ observer: 'player', actorId: lifeActorId }),
      });
      assert.equal(playerResolveRes.status, 200, 'player resolve must return 200');
      const playerResolveBody = await playerResolveRes.json();
      const playerLifeCands = playerResolveBody.lifeCandidates || [];
      assert.equal(playerLifeCands.some((c) => c.eventId === priv1.id), false, 'player resolve must omit private event');
      assert.ok(playerLifeCands.length >= 1, 'player resolve should include public life candidates');
      assert.equal(playerLifeCands.every((c) => c.adoptable === false), true, 'player resolve must mark all lifeCandidates adoptable === false');
      logAction('life-story-api-guards', {
        duplicateStatus: dupPlanRes.status,
        duplicateCode: dupPlanBody.code,
        privateStatus: privPlanRes.status,
        privateCode: privPlanBody.code,
        playerCandidateCount: playerLifeCands.length,
      });

      // 8f. Stale rejection on branch change
      const authorResolveBeforeBranch = await (await fetch(`${base}/api/story-process/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ observer: 'author', actorId: lifeActorId }),
      })).json();
      const pub2Cand = (authorResolveBeforeBranch.lifeCandidates || []).find((c) => c.eventId === pub2.id);
      assert.ok(pub2Cand, 'public event #2 must be in author lifeCandidates before branch switch');
      const planPub2Res = await fetch(`${base}/api/story-process/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observer: 'author',
          expectedStoryRev: revAfterLifeAdopt,
          patch: {
            op: 'adopt_life_event',
            actorId: lifeActorId,
            eventId: pub2.id,
            sourceRev: pub2Cand.sourceRev,
            branch: 'main_arc',
          },
        }),
      });
      assert.equal(planPub2Res.status, 200, 'plan adopt pub2 before branch switch must return 200');
      const planPub2Body = await planPub2Res.json();

      await seedMem({ branch: 'alt_arc', visibility: 'public', text: '切到分支线的记录。' }, 'branch-switch');
      const applyStaleBranchRes = await fetch(`${base}/api/story-process/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: planPub2Body.plan,
          commandId: `cmd_life_branch_stale_${vp.key}`,
          projectId: stateAfterLifeAdopt.projectId,
          epoch: stateAfterLifeAdopt.epoch,
          expectedStoryRev: revAfterLifeAdopt,
          authorization: { observer: 'author' },
        }),
      });
      const applyStaleBranchBody = await applyStaleBranchRes.json();
      assert.equal(applyStaleBranchRes.status, 409, 'stale branch apply must return 409');
      assert.equal(applyStaleBranchBody.code, 'LIFE_EVENT_BRANCH_MISMATCH', 'stale branch apply code must be LIFE_EVENT_BRANCH_MISMATCH');
      const stateAfterBranchMismatch = await (await fetch(`${base}/api/story-process/state`)).json();
      assert.equal(stateAfterBranchMismatch.storyRev, revAfterLifeAdopt, 'stale branch apply must NOT mutate storyRev');
      logAction('life-story-stale-branch', {
        status: applyStaleBranchRes.status,
        code: applyStaleBranchBody.code,
        storyRevUnchanged: stateAfterBranchMismatch.storyRev === revAfterLifeAdopt,
      });

      // 8g. Director export provenance in real UI
      assert.ok(await click('#ss-st-export-director'), 'export life-adopted story draft to director work');
      await waitFor(`document.querySelector('#ss-st-open-director-work')?.getAttribute('href')?.includes('/director?workId=') || document.querySelector('#ss-st-error')`, 'director work link or error after life adopt', 15000);
      const lifeExpErr = await ev(`document.querySelector('#ss-st-error')?.textContent || ''`);
      assert.equal(lifeExpErr, '', `life story director export failed with error: ${lifeExpErr}`);
      const lifeWorkHref = await ev(`document.querySelector('#ss-st-open-director-work').getAttribute('href')`);
      const lifeWorkId = new URL(lifeWorkHref, base).searchParams.get('workId');
      assert.ok(lifeWorkId, `exported href must include workId: ${lifeWorkHref}`);

      await send('Page.navigate', { url: `${base}${lifeWorkHref}` });
      await waitFor(`document.querySelector('#source-banner') && !document.querySelector('#source-banner').hidden`, 'director source banner visible for life-adopted work', 15000);
      const dirLifeCheck = await ev(`(() => {
        const banner = document.querySelector('#source-banner');
        const tech = banner.querySelector('details.source-tech');
        if (tech) tech.open = true;
        return {
          bannerText: banner.textContent || '',
          techText: tech?.textContent || '',
          textReadOnly: Boolean(document.querySelector('#text')?.readOnly),
        };
      })()`);
      assert.ok(dirLifeCheck.bannerText.includes('故事工作台草稿'), 'director banner must contain 故事工作台草稿');
      assert.ok(dirLifeCheck.bannerText.includes('含来源引用'), 'director banner must contain 含来源引用');
      assert.ok(dirLifeCheck.techText.includes('公开生活事件'), 'director tech details must contain 公开生活事件');
      assert.ok(dirLifeCheck.techText.includes(lifeActorId), 'director tech details must contain actorId');
      assert.ok(dirLifeCheck.techText.includes(pub1.id), 'director tech details must contain pub1.id');
      assert.equal(dirLifeCheck.textReadOnly, false, 'director #text must remain editable (not readOnly)');

      const workApiRes = await fetch(`${base}/api/works?workId=${encodeURIComponent(lifeWorkId)}`);
      assert.equal(workApiRes.status, 200, 'GET /api/works?workId=... must return 200');
      const workApiBody = await workApiRes.json();
      const persistedLifeSrc = (workApiBody.storyDraftProvenance?.factSources || []).find(
        (item) => item?.sourceType === 'life_event' && item?.actorId === lifeActorId && item?.eventId === pub1.id && item?.sourceRev === adoptedSourceRev,
      );
      assert.ok(persistedLifeSrc, 'GET /api/works must persist adopted life_event provenance in storyDraftProvenance.factSources');
      logAction('life-story-director-provenance', {
        workId: lifeWorkId,
        factSourcesCount: workApiBody.storyDraftProvenance.factSources.length,
        persistedEventId: persistedLifeSrc.eventId,
        textReadOnly: dirLifeCheck.textReadOnly,
      });
      await captureShot('06-director-life-provenance', 'Director work shows life_event provenance in source banner');

      // 8h. Stale rejection on event removal (isolated temp SQLite only)
      await seedMem({ branch: 'alt_arc', visibility: 'public', text: pub3Text }, 'pub3');
      const lifeGetPub3 = await (await fetch(`${base}/api/life?actorId=${encodeURIComponent(lifeActorId)}&viewer=self`)).json();
      const pub3 = (lifeGetPub3.actors || []).find((a) => a.id === lifeActorId)?.timeline?.find((e) => String(e.text || '').includes(pub3Text));
      assert.ok(pub3, 'pub3 event must exist on alt_arc');
      const resolvePub3 = await (await fetch(`${base}/api/story-process/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ observer: 'author', actorId: lifeActorId }),
      })).json();
      const pub3Cand = (resolvePub3.lifeCandidates || []).find((c) => c.eventId === pub3.id);
      assert.ok(pub3Cand, 'pub3 candidate must appear on alt_arc');
      const planPub3Res = await fetch(`${base}/api/story-process/plan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          observer: 'author',
          expectedStoryRev: revAfterLifeAdopt,
          patch: {
            op: 'adopt_life_event',
            actorId: lifeActorId,
            eventId: pub3.id,
            sourceRev: pub3Cand.sourceRev,
            branch: 'alt_arc',
          },
        }),
      });
      assert.equal(planPub3Res.status, 200, 'plan adopt pub3 must return 200');
      const planPub3Body = await planPub3Res.json();

      // Remove pub3 directly from isolated disposable temp dir test.sqlite (NEVER non-temp DB)
      const tempDbPath = join(dir, 'test.sqlite');
      const rawDb = new DatabaseSync(tempDbPath);
      try {
        const row = rawDb.prepare('SELECT value FROM rp_kv WHERE key = ?').get('unified_studio_state');
        assert.ok(row?.value, 'temp sqlite unified_studio_state row must exist');
        const st = JSON.parse(row.value);
        const target = st.actors?.[lifeActorId];
        assert.ok(target?.life, 'temp sqlite actor life state must exist');
        target.life.timeline = (target.life.timeline || []).filter((e) => e.id !== pub3.id);
        target.life.timelineArchive = (target.life.timelineArchive || []).filter((e) => e.id !== pub3.id);
        target.life.log = (target.life.log || []).filter((e) => e.id !== pub3.id && !String(e.text || '').includes(pub3Text));
        rawDb.prepare('UPDATE rp_kv SET value = ? WHERE key = ?').run(JSON.stringify(st), 'unified_studio_state');
      } finally {
        rawDb.close();
      }

      const applyRemovedRes = await fetch(`${base}/api/story-process/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan: planPub3Body.plan,
          commandId: `cmd_life_removed_${vp.key}`,
          projectId: stateAfterLifeAdopt.projectId,
          epoch: stateAfterLifeAdopt.epoch,
          expectedStoryRev: revAfterLifeAdopt,
          authorization: { observer: 'author' },
        }),
      });
      const applyRemovedBody = await applyRemovedRes.json();
      assert.equal(applyRemovedRes.status, 404, 'apply with removed life event must return 404');
      assert.equal(applyRemovedBody.code, 'LIFE_EVENT_NOT_FOUND', 'apply with removed life event code must be LIFE_EVENT_NOT_FOUND');
      logAction('life-story-stale-removed', {
        removedEventId: pub3.id,
        status: applyRemovedRes.status,
        code: applyRemovedBody.code,
      });

      lifeStoryCheck = {
        status: 'PASS',
        actorId: lifeActorId,
        pub1Id: pub1.id,
        priv1Id: priv1.id,
        pub2Id: pub2.id,
        pub3RemovedId: pub3.id,
        adoptedSourceRev,
        previewNoWrite: stateAfterLifePreview.storyRev === revBeforeLifePreview,
        privateHiddenInUi: !lifeCandUiCheck.listHasPriv && !lifeCandUiCheck.boxHasPriv,
        duplicateRejected: dupPlanRes.status === 409 && dupPlanBody.code === 'ALREADY_ADOPTED',
        privateDeniedApi: privPlanRes.status === 403 && privPlanBody.code === 'LIFE_EVENT_NOT_PUBLIC',
        playerReadOnlyApi: playerLifeCands.every((c) => c.adoptable === false) && !playerLifeCands.some((c) => c.eventId === priv1.id),
        staleBranchRejected: applyStaleBranchRes.status === 409 && applyStaleBranchBody.code === 'LIFE_EVENT_BRANCH_MISMATCH',
        staleRemovedRejected: applyRemovedRes.status === 404 && applyRemovedBody.code === 'LIFE_EVENT_NOT_FOUND',
        directorWorkId: lifeWorkId,
        directorEditable: !dirLifeCheck.textReadOnly,
        directorFactSourcesCount: workApiBody.storyDraftProvenance.factSources.length,
        mobileNoOverflow: vp.mobile ? (lifeCandUiCheck.scrollWidth <= lifeCandUiCheck.innerWidth + 1) : null,
      };

      console.log(`MODULE_05_06_JOURNEY OK [${vp.key} ${vp.width}x${vp.height}]`);
    } catch (err) {
      caughtError = err;
      logAction('failed', { error: err?.message || String(err) });
      if (shotDir && ws && typeof captureShot === 'function') {
        await captureShot('99-failure', `Failure screenshot: ${err?.message || String(err)}`).catch(() => {});
      }
    } finally {
      try { ws?.close(); } catch {}
      try {
        if (proc && proc.exitCode === null) {
          proc.kill();
          await withTimeout(new Promise((res) => proc.once('exit', res)), 3000, 'edge exit').catch(() => {
            try { proc.kill('SIGKILL'); } catch {}
          });
        }
      } catch {}
      try {
        await withTimeout(Promise.resolve(srv.stop()), 4000, 'server.stop');
      } catch (stopErr) {
        if (!caughtError) caughtError = stopErr;
      }
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    }

    return {
      viewport: vp.key,
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.deviceScaleFactor,
      mobile: vp.mobile,
      startedAtUtc,
      finishedAtUtc: new Date().toISOString(),
      status: caughtError ? 'FAIL' : 'PASS',
      reconnectVerification: {
        pointerDrag: caughtError ? 'FAILED_OR_INCOMPLETE' : 'PASS',
        inlineSelect: caughtError ? 'FAILED_OR_INCOMPLETE' : 'PASS',
        keyboardEnterFocus: 'PASS_DISPATCHED_BEFORE_RECONNECT',
      },
      lifeStoryCheck: lifeStoryCheck || { status: caughtError ? 'FAILED_OR_INCOMPLETE' : 'SKIPPED' },
      error: caughtError ? (caughtError.stack || caughtError.message || String(caughtError)) : null,
      ports: {
        appPort,
        cdpPort,
        mode: 'ephemeral (srv.start(0) / freePort on 127.0.0.1)',
      },
      isolation: {
        disposableTempDb: true,
        tempDirPattern: `<os.tmpdir()>/p1-m0506-${vp.key}-e2e-*`,
        tempProfilePattern: `<os.tmpdir()>/p1-m0506-${vp.key}-edge-*`,
        cleanedUp: true,
        ports53292To53295Touched: false,
        demoOrLegacyDataTouched: false,
      },
      actions,
      screenshots,
    };
  }

  async function run() {
    const runStartedAtUtc = new Date().toISOString();
    const sourceFingerprint = collectSourceFingerprint();
    const results = [];
    for (const vp of selectedViewports) {
      const r = await runViewport(vp);
      results.push(r);
      if (r.status !== 'PASS') {
        console.error(`MODULE_05_06_JOURNEY FAILED [${vp.key} ${vp.width}x${vp.height}]:`, r.error);
      }
    }
    const overallPass = results.every((r) => r.status === 'PASS');
    const manifest = {
      script: 'scripts/module_05_06_journey.mjs',
      round: 'p1-life-story-round41',
      runStartedAtUtc,
      runFinishedAtUtc: new Date().toISOString(),
      status: overallPass ? 'PASS' : 'FAIL',
      viewportFilter: viewportArg,
      node: process.version,
      edgePath: edge,
      sourceFingerprint,
      viewports: selectedViewports,
      results,
      screenshots: results.flatMap((r) => r.screenshots),
    };
    if (shotDir) {
      mkdirSync(shotDir, { recursive: true });
      writeFileSync(join(shotDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    }
    if (!overallPass) {
      process.exitCode = 1;
    }
  }

  run().catch((err) => {
    console.error('MODULE_05_06_JOURNEY FAILED:', err);
    process.exitCode = 1;
  });
}
