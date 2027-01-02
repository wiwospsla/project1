// Headless Edge CDP journey for R12 Phase 3 step 2: real mp4/webm video export & independent playback.
// Uses temp dirs + ephemeral ports; never touches live data/ or ports 53292-53295.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { makeBoard, sampleBoard } from '../src/core/direction.mjs';
import { parseVideoContainer } from '../src/core/video_export.mjs';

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

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function waitForExpr(ev, expr, label, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const ok = await ev(`Boolean(${expr})`).catch(() => false);
    if (ok) return;
    await sleep(150);
  }
  const diag = await ev('document.getElementById("ve-status")?.textContent || ""').catch(() => '');
  throw new Error(`timeout: ${label}; status=${diag}`);
}

async function verifyVideoPlayback(ev, send, baseUrl, artifactUrl, expected) {
  const playHtmlUrl = `${baseUrl}/video-export`;
  await send('Page.navigate', { url: playHtmlUrl });
  await waitForExpr(ev, 'document.readyState === "complete"', 'playback host page ready', 15000);

  const probe = await ev(`(async () => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = ${JSON.stringify(artifactUrl)};
    document.body.appendChild(v);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('loadedmetadata timeout')), 15000);
      v.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(); }, { once: true });
      v.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('video error code=' + (v.error ? v.error.code : 'unknown')));
      }, { once: true });
    });
    const meta = {
      width: v.videoWidth,
      height: v.videoHeight,
      duration: v.duration,
      readyState: v.readyState,
    };
    const t0 = v.currentTime;
    try {
      await v.play();
    } catch (e) {
      return { ok: false, error: 'play failed: ' + String(e?.message || e), meta };
    }
    await new Promise((r) => setTimeout(r, 600));
    const t1 = v.currentTime;
    v.pause();
    return { ok: true, meta, t0, t1 };
  })()`);

  if (!probe || !probe.ok) {
    throw new Error(`Independent <video> playback failed: ${JSON.stringify(probe)}`);
  }
  const { width, height, duration, readyState } = probe.meta;
  const durMs = Math.round(duration * 1000);
  const tolMs = Math.ceil(1000 / expected.fps) + 60;
  if (width !== expected.width || height !== expected.height) {
    throw new Error(`video dims mismatch: got ${width}x${height}, expected ${expected.width}x${expected.height}`);
  }
  if (readyState < 1) {
    throw new Error(`video readyState < 1: ${readyState}`);
  }
  if (Math.abs(durMs - expected.durationMs) > tolMs) {
    throw new Error(`video duration mismatch: got ${durMs}ms, expected ${expected.durationMs}ms (tol ${tolMs}ms)`);
  }
  if (!(probe.t1 > probe.t0)) {
    throw new Error(`video currentTime did not advance: t0=${probe.t0} t1=${probe.t1}`);
  }
  return probe;
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'p1-video-export-journey-'));
  let app = null;
  let proc = null;
  let ws = null;
  let seq = 0;
  const pending = new Map();
  let exitCode = 1;

  const send = (method, params = {}, timeout = 30000) =>
    sendCdp(ws, pending, ++seq, method, params, timeout);
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result.value;
  };

  try {
    const debugPort = await freePort();
    app = createMondstadtRpgServer({
      configPath: join(tmp, 'config', 'app_config.json'),
      dataPath: join(tmp, 'data', 'user_data.json'),
      dbPath: join(tmp, 'data', 'rp_store.sqlite'),
      assetsDir: join(tmp, 'assets'),
    });
    const started = await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${started.port}`;

    const board = makeBoard('旅人：夜风起。\n守灯人：灯塔亮了。', { style: 'film' });
    const fps = 12;
    const width = 640;
    const height = 368;
    const totalSec = sampleBoard(board, 0).duration;
    const expectedFrames = Math.max(1, Math.round(totalSec * fps));
    const expectedDurationMs = Math.round((expectedFrames / fps) * 1000);
    const expected = { width, height, fps, frameCount: expectedFrames, durationMs: expectedDurationMs };

    const userDir = join(tmp, 'edge-profile');
    proc = spawn(edge, [
      '--headless=new',
      '--disable-gpu-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDir}`,
      `--remote-debugging-port=${debugPort}`,
      'about:blank',
    ], { stdio: 'ignore' });

    const page = await findPage(debugPort, proc);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await waitSocket(ws);
    ws.onclose = () => {
      for (const cb of pending.values()) cb.reject(new Error('CDP connection closed'));
    };
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
    await send('Page.enable');
    await send('Runtime.enable');

    const exportUrl = `${base}/video-export`
      + `?width=${width}&height=${height}&fps=${fps}`
      + `&title=journey_test&board=${encodeURIComponent(JSON.stringify(board))}`;

    const results = [];
    for (const container of ['mp4', 'webm']) {
      await send('Page.navigate', { url: exportUrl });
      await waitForExpr(ev, 'window.__P1_LAST_VIDEO_EXPORT__ === undefined', 'clean page', 15000);
      await waitForExpr(
        ev,
        `document.getElementById("btn-export-${container}") && !document.getElementById("btn-export-${container}").disabled`,
        'export button ready',
        15000,
      );
      await waitForExpr(
        ev,
        'document.getElementById("ve-status")?.dataset.kind === "ok"',
        'video export page booted',
        15000,
      );
      await ev(`document.getElementById("btn-export-${container}").click()`);
      await waitForExpr(ev, 'window.__P1_LAST_VIDEO_EXPORT__ !== undefined', `${container} export done`, 45000);

      const exportRes = await ev('window.__P1_LAST_VIDEO_EXPORT__');
      if (!exportRes || !exportRes.ok) {
        throw new Error(`${container} export failed: ${JSON.stringify(exportRes)}`);
      }
      const { artifact, receipt, studioRev } = exportRes;
      if (receipt?.schema !== 'p1.backbone_receipt.v1') {
        throw new Error(`${container} receipt schema invalid: ${receipt?.schema}`);
      }
      const fileResp = await fetch(`${base}${artifact.url}`);
      if (!fileResp.ok) {
        throw new Error(`${container} artifact GET failed: HTTP ${fileResp.status}`);
      }
      const fileBytes = Buffer.from(await fileResp.arrayBuffer());
      const diskPath = join(tmp, 'artifacts', artifact.exportId, artifact.filename);
      const diskExists = existsSync(diskPath);
      if (diskExists) {
        const diskBytes = readFileSync(diskPath);
        if (diskBytes.length !== fileBytes.length) {
          throw new Error(`${container} disk vs HTTP length mismatch`);
        }
      }

      const parsed = parseVideoContainer(fileBytes);
      if (!parsed.ok) {
        throw new Error(`${container} parseVideoContainer failed: ${JSON.stringify(parsed)}`);
      }
      const tolMs = Math.ceil(1000 / fps) + 5;
      if (parsed.container !== container) {
        throw new Error(`parsed container mismatch: ${parsed.container} != ${container}`);
      }
      if (parsed.width !== width || parsed.height !== height) {
        throw new Error(`parsed dims mismatch: ${parsed.width}x${parsed.height} != ${width}x${height}`);
      }
      if (Math.abs(parsed.durationMs - expectedDurationMs) > tolMs) {
        throw new Error(`parsed duration mismatch: ${parsed.durationMs}ms vs ${expectedDurationMs}ms`);
      }

      const playback = await verifyVideoPlayback(ev, send, base, artifact.url, expected);
      const line = {
        container,
        bytes: fileBytes.length,
        studioRev,
        parsed,
        videoMeta: playback.meta,
        t0: playback.t0,
        t1: playback.t1,
      };
      results.push(line);
      console.log(`PASS ${container.toUpperCase()} ${JSON.stringify(line)}`);
    }

    console.log(`VIDEO_EXPORT_JOURNEY_PASS containers=${results.map((r) => r.container).join(',')}`);
    exitCode = 0;
  } catch (err) {
    console.error(`VIDEO_EXPORT_JOURNEY_FAIL ${err?.stack || err}`);
    exitCode = 1;
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    await sleep(300);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(exitCode);
  }
}

main();
