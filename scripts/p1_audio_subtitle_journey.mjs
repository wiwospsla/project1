import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import http from 'node:http';
import vm from 'node:vm';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { unpackZip, PACK_KIND_PUBLIC_WORK } from '../src/core/backup_pack.mjs';
import {
  AUDIO_EXPORT_SUBTITLE_ENTRY,
  AUDIO_EXPORT_AUDIO_PREFIX,
} from '../src/core/audio_export.mjs';

const require = createRequire(import.meta.url);
const PW_CORE_PATH = process.env.P1_PW_CORE_PATH
  || 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const FFLATE_PATH = resolve(
  import.meta.dirname,
  '../src/ui/static/vendor/fflate/fflate.min.js',
);

function loadFflate() {
  const code = readFileSync(FFLATE_PATH, 'utf8');
  const mod = { exports: {} };
  const sandbox = {
    module: mod, exports: mod.exports, require: () => ({}),
    TextEncoder, TextDecoder, Uint8Array, Uint16Array, Int32Array,
    Date, Math, Array, Object, Error, String, Number, ArrayBuffer,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'fflate.min.js', timeout: 5000 });
  return mod.exports;
}

function makeMinimalWav(durationSec = 6, sampleRate = 8000, freqHz = 440) {
  const numSamples = Math.max(1, Math.floor(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

async function launchEdge(chromium) {
  const executablePath = EDGE_CANDIDATES.find((p) => existsSync(p));
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch (primaryErr) {
    if (!executablePath) throw primaryErr;
    return await chromium.launch({ executablePath, headless: true });
  }
}

async function readStudioRev(base) {
  const res = await fetch(`${base}/api/studio/state`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`/api/studio/state HTTP ${res.status}`);
  const data = await res.json();
  const rev = Number(data?.studioRev);
  if (!Number.isFinite(rev)) throw new Error('studioRev unavailable');
  return rev;
}

function startTempMediaServer(filesMap) {
  return new Promise((resolveServer) => {
    const srv = http.createServer((req, res) => {
      const pathKey = (req.url || '/').split('?')[0];
      const item = filesMap.get(pathKey);
      if (!item) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': item.mime,
        'Content-Length': item.bytes.byteLength,
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(item.bytes);
    });
    srv.listen(0, '127.0.0.1', () => {
      resolveServer({ server: srv, port: srv.address().port });
    });
  });
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'p1-audio-journey-'));
  const dataDir = join(tempRoot, 'data');
  const shotDir = join(tempRoot, 'shots');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(shotDir, { recursive: true });

  // Seed a real 6-second WAV into the temp server's public assets folder via /api/assets or temp static server.
  const wavBytes = makeMinimalWav(6.0, 8000, 440);
  const mediaFiles = new Map([
    ['/sample.wav', { mime: 'audio/wav', bytes: wavBytes }],
  ]);
  const mediaServer = await startTempMediaServer(mediaFiles);
  const sampleAudioUrl = `http://127.0.0.1:${mediaServer.port}/sample.wav`;

  const appServer = createMondstadtRpgServer({ dataDir, host: '127.0.0.1' });
  let browser = null;
  let page = null;
  let currentStep = 'setup';

  try {
    const started = await appServer.start(0);
    const base = `http://127.0.0.1:${started.port}`;

    const pw = require(PW_CORE_PATH);
    browser = await launchEdge(pw.chromium);
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 860 } });
    page = await context.newPage();

    currentStep = 'open-director';
    await page.goto(`${base}/director`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#example');
    await page.click('#example');
    await page.click('#generate');
    await page.waitForTimeout(300);

    currentStep = 'build-timeline-and-add-audio';
    await page.click('#tl-mode-multi');
    await page.waitForSelector('#tl-build');
    await page.click('#tl-build');
    await page.waitForSelector('#timeline-cta-confirm', { timeout: 5000 });
    await page.click('#timeline-cta-confirm');
    await page.waitForTimeout(300);

    // Add an audio clip on the audio track with 240s duration and bind our local WAV URL.
    await page.waitForFunction(() => {
      const sel = document.getElementById('tl-add-track');
      return sel && [...sel.options].some((o) => o.value === 'trk-audio');
    }, { timeout: 10000 });
    await page.selectOption('#tl-add-track', 'trk-audio');
    await page.click('#tl-add-clip');
    await page.waitForTimeout(300);

    const setupResult = await page.evaluate(({ audioUrl }) => {
      const api = window.__P1_AUDIO_EXPORT__;
      const board = api.getBoard();
      const audioClips = board.timeline.clips.filter((c) => c.trackId === 'trk-audio');
      const target = audioClips[audioClips.length - 1];
      if (!target) return { ok: false, reason: 'no audio clip created' };
      api.bindAudioClipUrlForTest(target.id, 'journey-bgm', 'journey.wav', audioUrl);
      api.setAudioClipFade(target.id, 1.0, 2.0);
      // Set initial duration to 240s using the real trim API
      api.commitAudioTrim(target.id, 0, 240);
      return {
        ok: true,
        clipId: target.id,
        durationBeforeMs: api.effectiveDurationMs(),
      };
    }, { audioUrl: sampleAudioUrl });
    if (!setupResult.ok) throw new Error(setupResult.reason || 'setup audio clip failed');

    currentStep = 'trim-audio-via-ui';
    // Select the audio clip in UI and change the real duration input to 90s + trigger change.
    await page.click(`.tl-clip[data-clip-id="${setupResult.clipId}"]`);
    await page.waitForSelector('#tl-clip-duration');
    const fadeInVisible = await page.isVisible('#tl-clip-fade-in');
    const fadeOutVisible = await page.isVisible('#tl-clip-fade-out');
    if (!fadeInVisible || !fadeOutVisible) {
      throw new Error('fadeIn/fadeOut controls not visible for selected audio clip');
    }
    await page.fill('#tl-clip-duration', '90');
    await page.dispatchEvent('#tl-clip-duration', 'change');
    await page.waitForTimeout(300);

    const durationAfterMs = await page.evaluate(() => window.__P1_AUDIO_EXPORT__.effectiveDurationMs());
    if (!(durationAfterMs < setupResult.durationBeforeMs) || durationAfterMs !== 90000) {
      throw new Error(`expected trimmed duration 90000ms < ${setupResult.durationBeforeMs}ms, got ${durationAfterMs}ms`);
    }

    currentStep = 'export-pack-and-check-studiorev';
    const revBefore = await readStudioRev(base);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.click('#export-audio-sub-pack'),
    ]);
    const zipPath = join(tempRoot, download.suggestedFilename() || 'exported.p1pack');
    await download.saveAs(zipPath);
    const revAfter = await readStudioRev(base);
    if (revAfter !== revBefore) {
      throw new Error(`studioRev changed during export: before=${revBefore}, after=${revAfter}`);
    }

    currentStep = 'unzip-and-verify-vtt-audio';
    const zipBytes = new Uint8Array(readFileSync(zipPath));
    const fflate = loadFflate();
    const unpacked = unpackZip(fflate, zipBytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
    if (!unpacked.ok) throw new Error(`unpackZip failed: ${unpacked.code} ${unpacked.error}`);

    const vttEntry = unpacked.entries.find((e) => e.path === AUDIO_EXPORT_SUBTITLE_ENTRY);
    const audEntry = unpacked.entries.find((e) => e.path.startsWith(AUDIO_EXPORT_AUDIO_PREFIX));
    if (!vttEntry) throw new Error(`missing ${AUDIO_EXPORT_SUBTITLE_ENTRY} in exported zip`);
    if (!audEntry) throw new Error(`missing ${AUDIO_EXPORT_AUDIO_PREFIX}* in exported zip`);

    const vttText = Buffer.from(vttEntry.bytes).toString('utf8');
    if (!vttText.startsWith('WEBVTT')) throw new Error('VTT does not start with WEBVTT');
    const cueRe = /^\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}$/gm;
    const cueMatches = vttText.match(cueRe) || [];
    if (cueMatches.length < 1) throw new Error('VTT contains no valid cue timestamps');

    const extractedAudioPath = join(tempRoot, 'extracted.wav');
    writeFileSync(extractedAudioPath, audEntry.bytes);
    mediaFiles.set('/extracted.wav', { mime: 'audio/wav', bytes: Buffer.from(audEntry.bytes) });

    currentStep = 'browser-audio-playback';
    const playPage = await context.newPage();
    await playPage.goto(`http://127.0.0.1:${mediaServer.port}/sample.wav`, { waitUntil: 'load' }).catch(() => {});
    const audioProbe = await playPage.evaluate(async (url) => {
      const a = document.createElement('audio');
      a.preload = 'auto';
      a.src = url;
      document.body.appendChild(a);
      await new Promise((resolveDone, rejectDone) => {
        const timer = setTimeout(() => rejectDone(new Error('audio load timeout')), 8000);
        a.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolveDone(); }, { once: true });
        a.addEventListener('error', () => { clearTimeout(timer); rejectDone(new Error(`audio error ${a.error?.code}`)); }, { once: true });
        a.load();
      });
      return { readyState: a.readyState, duration: a.duration };
    }, `http://127.0.0.1:${mediaServer.port}/extracted.wav`);
    await playPage.close();

    if (!(audioProbe.readyState >= 1) || !(audioProbe.duration > 0)) {
      throw new Error(`audio not playable: readyState=${audioProbe.readyState}, duration=${audioProbe.duration}`);
    }

    console.log(JSON.stringify({
      ok: true,
      step: 'done',
      packEntries: unpacked.entries.map((e) => e.path),
      durationBeforeMs: setupResult.durationBeforeMs,
      durationAfterMs,
      fadeInVisible,
      fadeOutVisible,
      vttCueCount: cueMatches.length,
      audioEntry: audEntry.path,
      audioReadyState: audioProbe.readyState,
      audioDuration: audioProbe.duration,
      studioRevBefore: revBefore,
      studioRevAfter: revAfter,
    }));
  } catch (err) {
    const shotPath = join(shotDir, `fail-${currentStep}.png`);
    if (page) {
      try { await page.screenshot({ path: shotPath, fullPage: false }); } catch { /* ignore */ }
    }
    console.log(JSON.stringify({
      ok: false,
      step: currentStep,
      url: page ? page.url() : '',
      reason: err?.message || String(err),
      screenshot: existsSync(shotPath) ? shotPath : '',
    }));
    process.exitCode = 1;
  } finally {
    if (browser) { try { await browser.close(); } catch { /* ignore */ } }
    try { await appServer.stop(); } catch { /* ignore */ }
    try { mediaServer.server.close(); } catch { /* ignore */ }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

await main();
