import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  DIRECTOR_TIMELINE_SCHEMA,
  DIRECTOR_DEFAULT_TRACKS,
  editTimeline,
} from '../src/core/direction.mjs';
import {
  buildVttFromBoardOrTimeline,
  resolveAudioClips,
  effectiveTimelineDuration,
  buildAudioPlan,
  buildOptionalMediaPackEntries,
  AUDIO_EXPORT_SUBTITLE_ENTRY,
  AUDIO_EXPORT_AUDIO_PREFIX,
} from '../src/core/audio_export.mjs';
import {
  PACK_KIND_PUBLIC_WORK,
  packToZip,
  unpackZip,
  validatePackManifest,
  validatePackEntryPath,
} from '../src/core/backup_pack.mjs';
import { PUBLIC_EXPORT_SCHEMA } from '../src/core/full_backup.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const FFLATE_PATH = resolve(import.meta.dirname, '../src/ui/static/vendor/fflate/fflate.min.js');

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

function makeMinimalWav(durationSec = 1, sampleRate = 8000, freqHz = 440) {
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

function makeTimelineWithAudio(audioDuration = 240) {
  return {
    schema: DIRECTOR_TIMELINE_SCHEMA,
    version: 1,
    tracks: DIRECTOR_DEFAULT_TRACKS.map((t) => ({ ...t })),
    clips: [
      {
        id: 'sub-1',
        trackId: 'trk-sub',
        shotId: null,
        start: 0,
        sourceOffset: 0,
        duration: 4,
        locked: false,
        zIndex: 1,
        speaker: '舟',
        text: '测试字幕 --> 箭头转义',
      },
      {
        id: 'sub-2',
        trackId: 'trk-sub',
        shotId: null,
        start: 5,
        sourceOffset: 0,
        duration: 3.5,
        locked: false,
        zIndex: 2,
        speaker: '安',
        text: '第二条字幕',
      },
      {
        id: 'aud-1',
        trackId: 'trk-audio',
        shotId: null,
        start: 0,
        sourceOffset: 0,
        duration: audioDuration,
        inPoint: 0,
        outPoint: audioDuration,
        fadeIn: 1.5,
        fadeOut: 2.0,
        locked: false,
        zIndex: 3,
        assetRef: 'bgm-1',
      },
    ],
    snap: { enabled: true, threshold: 0.25 },
    nextSeq: 4,
  };
}

test('buildVttFromBoardOrTimeline emits valid WebVTT with escaped arrows and matching cues', () => {
  const tl = makeTimelineWithAudio(12);
  const vtt = buildVttFromBoardOrTimeline(tl);
  assert.ok(vtt.startsWith('WEBVTT\n'));
  const cueTimeRe = /^\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}$/;
  const lines = vtt.split(/\r?\n/);
  const timeLines = lines.filter((l) => cueTimeRe.test(l));
  assert.equal(timeLines.length, 2);
  assert.equal(timeLines[0], '00:00:00.000 --> 00:00:04.000');
  assert.equal(timeLines[1], '00:00:05.000 --> 00:00:08.500');
  assert.ok(vtt.includes('--\\> 箭头转义'));
  assert.ok(!vtt.includes('测试字幕 --> 箭头转义'));
});

test('trimming audio clip from 240s to 90s changes effectiveTimelineDuration and totalDurationMs', () => {
  const tlBefore = makeTimelineWithAudio(240);
  assert.equal(effectiveTimelineDuration(tlBefore), 240);
  const planBefore = buildAudioPlan(tlBefore);
  assert.equal(planBefore.totalDurationMs, 240000);
  assert.equal(planBefore.clips.length, 1);
  assert.equal(planBefore.clips[0].fadeIn, 1.5);
  assert.equal(planBefore.clips[0].fadeOut, 2.0);

  const trimRes = editTimeline(tlBefore, {
    type: 'trimClip',
    clipId: 'aud-1',
    edge: 'right',
    newDuration: 90,
    snap: false,
  });
  assert.equal(trimRes.ok, true);
  assert.equal(effectiveTimelineDuration(trimRes.timeline), 90);
  const planAfter = buildAudioPlan(trimRes.timeline);
  assert.equal(planAfter.totalDurationMs, 90000);
  assert.equal(planAfter.clips[0].duration, 90);
  assert.equal(planAfter.clips[0].outPoint, 90);

  // Also test resolveAudioClips with inPoint/outPoint trim directly.
  const customTrim = {
    ...tlBefore,
    clips: tlBefore.clips.map((c) => (
      c.id === 'aud-1' ? { ...c, inPoint: 10, outPoint: 100, duration: 240 } : c
    )),
  };
  assert.equal(resolveAudioClips(customTrim)[0].duration, 90);
  assert.equal(effectiveTimelineDuration(customTrim), 90);
});

test('public_work pack with optional VTT and audio passes existing validation and unpacks; legacy pack still passes', () => {
  const fflate = loadFflate();
  const tl = makeTimelineWithAudio(90);
  const plan = buildAudioPlan(tl);
  const wav = makeMinimalWav(0.5);

  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, AUDIO_EXPORT_SUBTITLE_ENTRY).ok, true);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, `${AUDIO_EXPORT_AUDIO_PREFIX}bgm.wav`).ok, true);
  assert.equal(validatePackEntryPath(PACK_KIND_PUBLIC_WORK, 'entries/db/app.sqlite').ok, false);

  const optionalEntries = buildOptionalMediaPackEntries({
    vttText: plan.vttText,
    audioFiles: [{ name: 'bgm.wav', bytes: wav }],
  });
  const workBytes = Buffer.from(JSON.stringify({
    schema: PUBLIC_EXPORT_SCHEMA,
    kind: 'public_share',
    title: 'audio-sub-test',
    work: { totalDurationMs: plan.totalDurationMs },
  }), 'utf8');

  const packed = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'p1 test',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [{ path: 'work.json', bytes: workBytes }, ...optionalEntries]);
  assert.equal(packed.ok, true);
  assert.equal(validatePackManifest(packed.manifest, { expectedKind: PACK_KIND_PUBLIC_WORK }).ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'p1-audio-pack-'));
  try {
    const unpacked = unpackZip(fflate, packed.bytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
    assert.equal(unpacked.ok, true);
    const vttEntry = unpacked.entries.find((e) => e.path === AUDIO_EXPORT_SUBTITLE_ENTRY);
    const audEntry = unpacked.entries.find((e) => e.path === `${AUDIO_EXPORT_AUDIO_PREFIX}bgm.wav`);
    assert.ok(vttEntry, 'missing subtitles.vtt entry');
    assert.ok(audEntry, 'missing audio/bgm.wav entry');
    const vttPath = join(dir, 'subtitles.vtt');
    const wavPath = join(dir, 'bgm.wav');
    writeFileSync(vttPath, vttEntry.bytes);
    writeFileSync(wavPath, audEntry.bytes);
    assert.equal(existsSync(vttPath), true);
    assert.equal(existsSync(wavPath), true);
    assert.ok(Buffer.from(vttEntry.bytes).toString('utf8').startsWith('WEBVTT'));
    assert.equal(Buffer.from(audEntry.bytes).subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Legacy pack without VTT/audio must still pass unchanged.
  const legacyPacked = packToZip(fflate, {
    kind: PACK_KIND_PUBLIC_WORK,
    createdAt: '2026-01-01T00:00:00.000Z',
    generator: 'p1 legacy test',
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
  }, [{ path: 'work.json', bytes: workBytes }]);
  assert.equal(legacyPacked.ok, true);
  assert.equal(validatePackManifest(legacyPacked.manifest, { expectedKind: PACK_KIND_PUBLIC_WORK }).ok, true);
  const legacyUnpacked = unpackZip(fflate, legacyPacked.bytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
  assert.equal(legacyUnpacked.ok, true);
  assert.deepEqual(legacyUnpacked.entries.map((e) => e.path), ['entries/work.json']);
});

test('exporting public pack with audio and subtitles leaves studioRev unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-audio-rev-'));
  const server = createMondstadtRpgServer({
    dataDir: dir,
    host: '127.0.0.1',
  });
  try {
    const started = await server.start(0);
    const base = `http://127.0.0.1:${started.port}`;
    const sBefore = await (await fetch(`${base}/api/studio/state`)).json();
    const revBefore = Number(sBefore.studioRev);
    assert.equal(Number.isFinite(revBefore), true);

    const tl = makeTimelineWithAudio(90);
    const plan = buildAudioPlan(tl);
    const wav = makeMinimalWav(0.5);
    const exportResp = await fetch(`${base}/api/ops/public-pack/export-zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'rev_check',
        title: 'rev_check',
        work: { totalDurationMs: plan.totalDurationMs, title: 'rev_check' },
        assets: buildOptionalMediaPackEntries({
          vttText: plan.vttText,
          audioFiles: [{ name: 'tone.wav', dataBase64: wav.toString('base64') }],
        }),
      }),
    });
    assert.equal(exportResp.status, 200);
    const zipBytes = new Uint8Array(await exportResp.arrayBuffer());
    const fflate = loadFflate();
    const unpacked = unpackZip(fflate, zipBytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
    assert.equal(unpacked.ok, true);
    assert.ok(unpacked.entries.some((e) => e.path === AUDIO_EXPORT_SUBTITLE_ENTRY));
    assert.ok(unpacked.entries.some((e) => e.path === `${AUDIO_EXPORT_AUDIO_PREFIX}tone.wav`));

    const sAfter = await (await fetch(`${base}/api/studio/state`)).json();
    const revAfter = Number(sAfter.studioRev);
    assert.equal(revAfter, revBefore);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
