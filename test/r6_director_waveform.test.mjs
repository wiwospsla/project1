import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeBoard,
  buildTimelineFromShots,
  editTimeline,
  snapTime,
  timelineDuration,
} from '../src/core/direction.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WS_ROUTE = '/vendor/wavesurfer/wavesurfer.min.js';
const REG_ROUTE = '/vendor/wavesurfer/regions.min.js';
const WS_FILE = resolve(ROOT, 'src/ui/static/vendor/wavesurfer/wavesurfer.min.js');
const REG_FILE = resolve(ROOT, 'src/ui/static/vendor/wavesurfer/regions.min.js');
const DIRECTOR_HTML = resolve(ROOT, 'src/ui/static/director.html');
const DIRECTOR_JS = resolve(ROOT, 'src/ui/static/director.js');
const SERVER_PATH = resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs');
const NOTICES_PATH = resolve(ROOT, 'src/ui/static/vendor/THIRD_PARTY_NOTICES.md');

test('wavesurfer core and regions plugin bundles exist with notices and static routes', () => {
  const wsStat = statSync(WS_FILE);
  const regStat = statSync(REG_FILE);
  assert.ok(wsStat.isFile() && wsStat.size > 0, 'wavesurfer.min.js must exist and be non-empty');
  assert.ok(regStat.isFile() && regStat.size > 0, 'regions.min.js must exist and be non-empty');

  const regBuf = readFileSync(REG_FILE);
  const regSha = createHash('sha256').update(regBuf).digest('hex');
  const notices = readFileSync(NOTICES_PATH, 'utf8');
  assert.ok(notices.includes('src/ui/static/vendor/wavesurfer/regions.min.js'), 'notices must list regions.min.js');
  assert.ok(notices.includes(`\`${regStat.size}\` bytes`), 'notices must match regions.min.js byte size');
  assert.ok(notices.includes(`\`${regSha}\``), 'notices must match regions.min.js sha256');

  const serverSrc = readFileSync(SERVER_PATH, 'utf8');
  const lineCount = serverSrc.split(/\r?\n/).length;
  assert.ok(lineCount <= 1250, `server must remain <= 1250 lines (got ${lineCount})`);
  assert.ok(serverSrc.includes("from './static_whitelist.mjs'"), 'server must import static_whitelist.mjs');
  assert.deepEqual(
    STATIC_ASSETS.get(REG_ROUTE),
    ['vendor/wavesurfer/regions.min.js', 'application/javascript'],
    'STATIC_ASSETS Map must serve regions.min.js',
  );
});

test('regions UMD plugin attaches window.WaveSurfer.Regions in isolated vm', () => {
  const wsSrc = readFileSync(WS_FILE, 'utf8');
  const regSrc = readFileSync(REG_FILE, 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(wsSrc, sandbox, { filename: 'wavesurfer.min.js' });
  vm.runInContext(regSrc, sandbox, { filename: 'regions.min.js' });
  assert.equal(typeof sandbox.WaveSurfer, 'function');
  assert.equal(typeof sandbox.WaveSurfer.create, 'function');
  assert.equal(typeof sandbox.WaveSurfer.Regions, 'function');
  assert.equal(typeof sandbox.WaveSurfer.Regions.create, 'function');
});

test('director.html loads wavesurfer and regions defer scripts after anime/vtt and before module scripts', () => {
  const html = readFileSync(DIRECTOR_HTML, 'utf8');
  const animeTag = '<script src="/vendor/animejs/anime.umd.min.js" defer></script>';
  const vttTag = '<script src="/vendor/vttjs/vtt.min.js" defer></script>';
  const wsTag = `<script src="${WS_ROUTE}" defer></script>`;
  const regTag = `<script src="${REG_ROUTE}" defer></script>`;
  const animeIdx = html.indexOf(animeTag);
  const vttIdx = html.indexOf(vttTag);
  const wsIdx = html.indexOf(wsTag);
  const regIdx = html.indexOf(regTag);
  const moduleIdx = html.indexOf('<script type="module"');

  assert.ok(animeIdx >= 0 && vttIdx > animeIdx, 'existing anime/vtt order must stay intact');
  assert.ok(wsIdx > vttIdx, 'wavesurfer defer script must follow vtt.js');
  assert.ok(regIdx > wsIdx, 'regions defer script must follow wavesurfer core');
  assert.ok(moduleIdx > regIdx, 'wavesurfer and regions scripts must precede module scripts');
});

test('director.js wires window.WaveSurfer + Regions with snapTime/editTimeline and keeps new Audio fallback', () => {
  const js = readFileSync(DIRECTOR_JS, 'utf8');
  assert.match(js, /new Audio\(\)/, 'existing new Audio() fallback path must remain');
  assert.match(js, /window\.WaveSurfer/, 'director.js must reference window.WaveSurfer');
  assert.match(js, /WS\.create\(/, 'director.js must invoke WaveSurfer.create');
  assert.match(js, /ws\.Regions/, 'director.js must check WaveSurfer.Regions');
  assert.match(js, /Regions\.create\(/, 'director.js must instantiate Regions plugin');
  assert.match(js, /region-updated/, 'director.js must handle region-updated events');
  assert.match(js, /snapTime\(/, 'director.js must route region endpoints through snapTime');
  assert.match(js, /type:\s*'trimClip'/, 'director.js must commit trims via editTimeline trimClip');
  assert.match(js, /engine:\s*'fallback'/, 'director.js must expose fallback branch when WaveSurfer is missing/fails');
});

test('regions endpoints snap via snapTime and match editTimeline trimClip timelineDuration within 1/fps', () => {
  const fps = 30;
  const board = makeBoard('旁白：第一句。\n旁白：第二句。', { style: 'film' });
  board.shots[0].sound = 'bgm_test';
  board.shots[0].duration = 3;
  board.shots[1].duration = 3;
  const tl = buildTimelineFromShots(board);
  const audioTrack = tl.tracks.find(t => t.kind === 'audio');
  assert.ok(audioTrack, 'timeline should include audio track');
  const audioClip = tl.clips.find(c => c.trackId === audioTrack.id);
  assert.ok(audioClip, 'timeline should include an audio clip');

  const js = readFileSync(DIRECTOR_JS, 'utf8');
  const fnMatch = js.match(/function computeSnappedAudioRegionTrim\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'director.js should define computeSnappedAudioRegionTrim');

  const sandbox = { snapTime, Number };
  vm.createContext(sandbox);
  const computeSnapped = vm.runInContext(`(${fnMatch[0]})`, sandbox);

  // Raw start near 0.12 snaps to anchor 0; raw end near 2.88 snaps to anchor 3.
  const rawStart = 0.12;
  const rawEnd = 2.88;
  const range = computeSnapped(tl, audioClip.id, rawStart, rawEnd, { playhead: 3 });
  assert.ok(range, 'computeSnapped should return a range object');

  const expectedStart = snapTime(tl, rawStart, { excludeClipId: audioClip.id, playhead: 3 });
  const expectedEnd = snapTime(tl, rawEnd, { excludeClipId: audioClip.id, playhead: 3 });
  assert.equal(range.start, expectedStart.time, 'region start must equal snapTime output');
  assert.equal(range.end, expectedEnd.time, 'region end must equal snapTime output');
  assert.equal(range.startSnapped, true, 'start should snap to 0');
  assert.equal(range.endSnapped, true, 'end should snap to 3');

  // Trim every other clip to zero effect? Instead isolate an audio-only timeline to assert timelineDuration directly.
  const audioOnlyTl = {
    ...tl,
    clips: [audioClip],
  };
  const trimmed = editTimeline(
    audioOnlyTl,
    { type: 'trimClip', clipId: audioClip.id, edge: 'right', newEnd: range.end, playhead: 3 },
    board.shots,
  );
  assert.equal(trimmed.ok, true, 'editTimeline trimClip should succeed');
  const actualDuration = timelineDuration(trimmed.timeline);
  const regionDuration = range.end - range.start;
  assert.ok(
    Math.abs(actualDuration - regionDuration) < 1 / fps,
    `timelineDuration (${actualDuration}) must match region duration (${regionDuration}) within 1/fps`,
  );
});

test('missing or throwing WaveSurfer falls back cleanly without uncaught errors', () => {
  const js = readFileSync(DIRECTOR_JS, 'utf8');
  const fnNames = [
    'getWaveSurferCtor',
    'getWaveSurferRegionsPlugin',
    'destroyAudioWaveform',
    'ensureAudioWaveformHost',
    'renderAudioWaveformForClip',
  ];
  const snippets = fnNames.map(name => {
    const re = new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`);
    const m = js.match(re);
    assert.ok(m, `missing helper ${name}`);
    return m[0];
  });

  const makeHost = () => ({ id: 'tl-audio-waveform', hidden: false, setAttribute() {} });
  const elements = new Map([['tl-audio-waveform', makeHost()]]);
  const sandbox = {
    window: {},
    document: { createElement: () => makeHost() },
    $: id => elements.get(id) || null,
    audioWaveState: { ws: null, regions: null, url: '', clipId: '' },
    tlResolveUrl: () => '/assets/test.wav',
    commitAudioRegionTrim: () => true,
    transport: { time: () => 0 },
  };
  vm.createContext(sandbox);
  vm.runInContext(snippets.join('\n'), sandbox);

  const missingRes = sandbox.renderAudioWaveformForClip({ id: 'c1', assetRef: 'bgm1', start: 0, duration: 2 });
  assert.equal(missingRes.engine, 'fallback');
  assert.equal(missingRes.reason, 'missing-wavesurfer');
  assert.equal(elements.get('tl-audio-waveform').hidden, true);

  sandbox.window.WaveSurfer = {
    create() {
      throw new Error('simulated init failure');
    },
  };
  const failRes = sandbox.renderAudioWaveformForClip({ id: 'c1', assetRef: 'bgm1', start: 0, duration: 2 });
  assert.equal(failRes.engine, 'fallback');
  assert.equal(failRes.reason, 'init-error');
  assert.equal(elements.get('tl-audio-waveform').hidden, true);
});
