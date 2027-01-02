// Headless Edge CDP journey for multi-format exported HTML (zero deps).
// Verifies theatre vs storyboard render differently and legacy interactive plays.
// Uses temp dirs + ephemeral ports; never touches live data/ or ports 53292-53295.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { makeBoard } from '../src/core/direction.mjs';
import { buildPublicFilmManifest, renderOfflineFilmHtml } from '../src/core/film_export.mjs';
import { loadDefaultVendorBundlesNode } from '../src/infrastructure/film_vendor_loader.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  console.log('FAIL msedge.exe not found');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const byteLen = (s) => Buffer.byteLength(String(s ?? ''), 'utf8');

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

function buildTestManifest() {
  const script = [
    '旅人：第一镜风起于港湾。',
    '守灯人：第二镜潮声拍打堤岸。',
    '旅人：第三镜星光落在帆梢。',
  ].join('\n');
  const board = makeBoard(script, { style: 'film' });
  const { manifest } = buildPublicFilmManifest(board, {
    title: '多形态导出验收片',
    credit: '自动化验收夹具',
    aspectPresetId: '16:9-1080',
    includeTitleCard: true,
    includeEndCard: true,
    resolveShotMedia: () => ['', '', ''],
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return manifest;
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'p1-render-outputs-'));
  const consoleErrors = [];
  const pageExceptions = [];
  let app = null;
  let proc = null;
  let ws = null;
  let seq = 0;
  const pending = new Map();
  let exitCode = 1;

  const send = (method, params = {}, timeout = 30000) =>
    sendCdp(ws, pending, ++seq, method, params, timeout);

  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new Error(`eval error: ${msg}`);
    }
    return r.result.value;
  };

  const waitFor = async (expr, label, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = await ev(`Boolean(${expr})`).catch(() => false);
      if (hit) return;
      await sleep(150);
    }
    throw new Error(`timeout waiting for: ${label}`);
  };

  const resetErrors = () => {
    consoleErrors.length = 0;
    pageExceptions.length = 0;
  };

  const assertNoErrors = (label) => {
    if (consoleErrors.length > 0 || pageExceptions.length > 0) {
      const detail = { label, consoleErrors: [...consoleErrors], pageExceptions: [...pageExceptions] };
      throw new Error(`browser errors detected: ${JSON.stringify(detail)}`);
    }
  };

  try {
    // 1. Start temporary server on ephemeral port with temp dirs.
    app = createMondstadtRpgServer({
      port: 0,
      configDir: join(tmp, 'config'),
      configPath: join(tmp, 'config', 'app_config.json'),
      dataPath: join(tmp, 'data', 'user_data.json'),
      dbPath: join(tmp, 'data', 'rp_store.sqlite'),
      assetsDir: join(tmp, 'assets'),
    });
    const started = await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${started.port}`;

    // 2. Build minimal public film manifest (3 shots, captions, durations, no images).
    const manifest = buildTestManifest();
    const expectedTexts = (manifest.shots || []).map((s) => String(s.caption || '').trim()).filter(Boolean);
    if (expectedTexts.length < 2) {
      throw new Error(`manifest must have at least 2 caption shots, got ${expectedTexts.length}`);
    }
    const firstCaption = expectedTexts[0];

    // 3. Request theatre & storyboard HTML via POST /api/director/render-output.
    const thRes = await api(base, 'POST', '/api/director/render-output', {
      rendererId: 'theatre',
      manifest,
    });
    if (!thRes.ok || thRes.data?.ok !== true || !thRes.data?.html) {
      throw new Error(`theatre render failed: status=${thRes.status} body=${JSON.stringify(thRes.data)}`);
    }
    const sbRes = await api(base, 'POST', '/api/director/render-output', {
      rendererId: 'storyboard',
      manifest,
    });
    if (!sbRes.ok || sbRes.data?.ok !== true || !sbRes.data?.html) {
      throw new Error(`storyboard render failed: status=${sbRes.status} body=${JSON.stringify(sbRes.data)}`);
    }

    const thHtml = String(thRes.data.html);
    const sbHtml = String(sbRes.data.html);
    const thBytes = byteLen(thHtml);
    const sbBytes = byteLen(sbHtml);

    const thPath = join(tmp, 'theatre.html');
    const sbPath = join(tmp, 'storyboard.html');
    writeFileSync(thPath, thHtml, 'utf8');
    writeFileSync(sbPath, sbHtml, 'utf8');

    // Launch headless Edge over raw CDP.
    const cdpPort = await freePort();
    proc = spawn(
      edge,
      [
        '--headless=new',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${join(tmp, 'profile')}`,
        '--no-first-run',
        '--disable-gpu',
        '--window-size=1280,900',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const target = await findPage(cdpPort, proc);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await waitSocket(ws);
    ws.onclose = () => {
      for (const cb of pending.values()) cb.reject(new Error('CDP closed'));
    };
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) {
        const p = pending.get(d.id);
        pending.delete(d.id);
        if (d.error) p.reject(new Error(d.error.message));
        else p.resolve(d.result);
      } else if (d.method === 'Runtime.exceptionThrown') {
        const ex = d.params.exceptionDetails;
        pageExceptions.push(ex.exception?.description || ex.text || 'unknown exception');
      } else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
        const msg = (d.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleErrors.push(msg || 'console.error');
      } else if (d.method === 'Log.entryAdded' && d.params.entry?.level === 'error') {
        consoleErrors.push(d.params.entry.text || 'log.error');
      }
    };

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // 4. Open theatre and storyboard HTML via file:// and verify differences.
    const openAndCapture = async (filePath, label) => {
      resetErrors();
      await send('Page.navigate', { url: pathToFileURL(filePath).href });
      await waitFor(`document.readyState === 'complete'`, `${label} readyState complete`, 15000);
      await sleep(1200);
      const info = await ev(`(() => {
        const text = (document.body && document.body.innerText) ? document.body.innerText.trim() : '';
        const form = document.body ? (document.body.dataset.p1Form || '') : '';
        const thFrames = Array.isArray(window.__P1_THEATRE_FRAMES__) ? window.__P1_THEATRE_FRAMES__ : null;
        const thStage = document.getElementById('th-stage');
        const sbStage = document.getElementById('sb-stage');
        const thMetric = thStage ? {
          kfIndex: thStage.dataset.kfIndex || '',
          progress: thStage.dataset.kfProgress || '',
          tension: thStage.dataset.kfTension || '',
        } : null;
        const sbMetric = sbStage ? {
          frameIndex: sbStage.dataset.frameIndex || '',
          progressWidth: document.getElementById('sb-progress')?.style?.width || '',
        } : null;
        return { text, form, thFrames, thMetric, sbMetric };
      })()`);
      if (!info?.text) {
        throw new Error(`${label} rendered empty innerText`);
      }
      const hasCaption = expectedTexts.some((t) => info.text.includes(t)) || info.text.includes(firstCaption);
      if (!hasCaption) {
        throw new Error(`${label} missing manifest caption text; innerText=${info.text.slice(0, 120)}`);
      }
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      if (!shot?.data) {
        throw new Error(`${label} screenshot empty`);
      }
      assertNoErrors(label);
      return { ...info, pngBase64: shot.data };
    };

    const thView = await openAndCapture(thPath, 'theatre');
    const sbView = await openAndCapture(sbPath, 'storyboard');

    const screenshotsDiffer = thView.pngBase64 !== sbView.pngBase64;
    if (!screenshotsDiffer) {
      throw new Error('theatre and storyboard screenshots are identical');
    }

    // Verify frame/metric data differs (not just a swapped title).
    const thFrameSig = JSON.stringify({
      form: thView.form,
      frames: thView.thFrames,
      metric: thView.thMetric,
    });
    const sbFrameSig = JSON.stringify({
      form: sbView.form,
      frames: null,
      metric: sbView.sbMetric,
    });
    const framesDiffer = thFrameSig !== sbFrameSig &&
      Boolean(thView.thFrames && thView.thFrames.some((f) => Number(f.progress) > 0 || Number(f.tension) > 0)) &&
      thView.text !== sbView.text;
    if (!framesDiffer) {
      throw new Error(
        `theatre and storyboard frame data not sufficiently distinct: ` +
          `th=${thFrameSig.slice(0, 180)} sb=${sbFrameSig.slice(0, 180)}`,
      );
    }

    // 5. Verify legacy interactive offline film HTML still initializes and plays.
    let interactiveHtml = '';
    const intRes = await api(base, 'POST', '/api/director/render-output', {
      rendererId: 'interactive',
      manifest,
    });
    if (intRes.ok && intRes.data?.ok === true && intRes.data?.html) {
      interactiveHtml = String(intRes.data.html);
    }

    const tryInteractive = async (html, label) => {
      const filePath = join(tmp, `${label}.html`);
      writeFileSync(filePath, html, 'utf8');
      resetErrors();
      await send('Page.navigate', { url: pathToFileURL(filePath).href });
      await waitFor(`document.readyState === 'complete'`, `${label} readyState complete`, 15000);
      await waitFor(
        `document.querySelector('#play')?.disabled === false && +document.querySelector('#seek')?.max > 1`,
        `${label} player initialized`,
        15000,
      );
      const beforeSeek = await ev(`Number(document.querySelector('#seek').value) || 0`);
      await ev(`document.querySelector('#play').click()`);
      await sleep(1000);
      const afterSeek = await ev(`Number(document.querySelector('#seek').value) || 0`);
      assertNoErrors(label);
      if (!(afterSeek > beforeSeek)) {
        throw new Error(`${label} seek did not advance after play: before=${beforeSeek} after=${afterSeek}`);
      }
      return { beforeSeek, afterSeek };
    };

    let interactivePlayed = false;
    let routeErr = null;
    if (interactiveHtml) {
      try {
        await tryInteractive(interactiveHtml, 'interactive-route');
        interactivePlayed = true;
      } catch (err) {
        routeErr = err;
      }
    }
    if (!interactivePlayed) {
      const vendorBundles = loadDefaultVendorBundlesNode();
      const diskHtml = renderOfflineFilmHtml(manifest, [], vendorBundles);
      try {
        await tryInteractive(diskHtml, 'interactive-disk');
        interactivePlayed = true;
      } catch (err) {
        const prefix = routeErr ? `routeErr=${routeErr.message}; ` : '';
        throw new Error(`interactive playback failed: ${prefix}diskErr=${err.message}`);
      }
    }

    const cmp = screenshotsDiffer && framesDiffer ? 'different' : 'same';
    console.log(
      `RENDER_OUTPUTS_JOURNEY_PASS theatreVsStoryboard=${cmp} ` +
        `htmlBytes=${thBytes}/${sbBytes} interactivePlayed=${interactivePlayed}`,
    );
    exitCode = 0;
  } catch (err) {
    console.log(`FAIL ${err?.message || err}`);
    exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    await sleep(300);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* profile may be locked */ }
  }
  process.exit(exitCode);
}

main();
