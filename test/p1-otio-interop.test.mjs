import assert from 'node:assert/strict';
import test from 'node:test';
import { makeBoard, sampleBoard } from '../src/core/direction.mjs';
import { composeSceneData } from '../src/core/renderer_outputs.mjs';
import {
  OTIO_ERROR_INVALID,
  applyOtioExport,
  boardToOtio,
  normalizeSceneBoard,
  otioToBoard,
  planOtioExport,
} from '../src/core/otio_io.mjs';

test('boardToOtio -> otioToBoard round-trip preserves shots, durations, total, frames, caption and speaker', () => {
  const script = [
    '安（挥手）：码头起雾了。[wait]',
    '林：灯塔的光还在闪。',
    '风卷着细雨掠过石阶。',
  ].join('\n');
  const board = makeBoard(script, { style: 'film', sceneId: 'pier', actorId: 'actor_an' });
  assert.ok(board.shots.length >= 3);

  const fps = 24;
  const otio = boardToOtio(board, { fps, name: 'pier-scene' });
  assert.equal(otio.OTIO_SCHEMA, 'Timeline.1');
  assert.equal(otio.name, 'pier-scene');
  assert.equal(otio.global_start_time.OTIO_SCHEMA, 'RationalTime.1');
  assert.equal(otio.global_start_time.rate, fps);
  assert.equal(otio.global_start_time.value, 0);
  assert.equal(otio.tracks.OTIO_SCHEMA, 'Stack.1');
  assert.equal(otio.tracks.children[0].OTIO_SCHEMA, 'Track.1');
  assert.equal(otio.tracks.children[0].kind, 'Video');

  const clips = otio.tracks.children[0].children;
  assert.equal(clips.length, board.shots.length);
  for (const clip of clips) {
    assert.equal(clip.OTIO_SCHEMA, 'Clip.2');
    assert.equal(clip.source_range.OTIO_SCHEMA, 'TimeRange.1');
    assert.equal(clip.source_range.start_time.OTIO_SCHEMA, 'RationalTime.1');
    assert.equal(clip.source_range.duration.OTIO_SCHEMA, 'RationalTime.1');
    assert.equal(clip.source_range.duration.rate, fps);
    assert.equal(Number.isInteger(clip.source_range.duration.value), true);
    assert.equal(clip.media_reference.OTIO_SCHEMA, 'MissingReference.1');
  }

  const parsed = otioToBoard(otio);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.stats.shotCount, board.shots.length);
  assert.equal(parsed.stats.fps, fps);

  const expectedFrames = board.shots.reduce((sum, s) => sum + Math.round(s.duration * fps), 0);
  const expectedTotal = Math.round((expectedFrames / fps) * 1e6) / 1e6;
  assert.equal(parsed.stats.frameCount, expectedFrames);
  assert.equal(parsed.stats.totalDuration, expectedTotal);

  assert.equal(parsed.board.style, board.style);
  assert.deepEqual(parsed.board.resumed, board.resumed);
  assert.equal(parsed.board.shots.length, board.shots.length);

  for (let i = 0; i < board.shots.length; i += 1) {
    const src = board.shots[i];
    const dst = parsed.board.shots[i];
    assert.equal(dst.id, src.id);
    assert.equal(dst.duration, src.duration);
    assert.equal(dst.caption, src.caption);
    assert.equal(dst.speaker, src.speaker);
    assert.equal(dst.camera, src.camera);
    assert.equal(dst.transition, src.transition);
    assert.equal(dst.motion, src.motion);
    assert.equal(dst.subtitleMode, src.subtitleMode);
    assert.equal(dst.sceneId, src.sceneId);
    assert.equal(dst.actorId, src.actorId);
    assert.equal(dst.wait, src.wait);
  }

  const sampled = sampleBoard(parsed.board, 0.5);
  assert.equal(sampled.duration, expectedTotal);
});

test('boardToOtio rejects invalid fps and round-trips fractional durations via integer frames', () => {
  const board = makeBoard('甲：第一句。', { style: 'vn' });
  const badFps = boardToOtio(board, { fps: 0 });
  assert.equal(badFps.ok, false);
  assert.equal(badFps.code, OTIO_ERROR_INVALID);
  assert.ok(badFps.message.length > 0);

  const fracBoard = {
    style: 'vn',
    resumed: [],
    shots: [
      { id: 's1', text: '一', caption: '一', speaker: '甲', duration: 1.5, camera: 'wide', transition: 'cut' },
      { id: 's2', text: '二', caption: '二', speaker: '乙', duration: 2.25, camera: 'close', transition: 'fade' },
    ],
  };
  const otio = boardToOtio(fracBoard, { fps: 24 });
  const parsed = otioToBoard(otio);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.stats.frameCount, 36 + 54);
  assert.equal(parsed.stats.totalDuration, 3.75);
  assert.equal(parsed.board.shots[0].duration, 1.5);
  assert.equal(parsed.board.shots[1].duration, 2.25);
});

test('planOtioExport is read-only and applyOtioExport keeps studioRev unchanged with idempotent replay', () => {
  const board = makeBoard('安：出发吧。\n林：好，我跟你走。', { style: 'vn', sceneId: 'gate', actorId: 'an' });
  const state = {
    studioRev: 12,
    board,
    otioExportReceipts: {},
  };
  const before = structuredClone(state);

  const plan = planOtioExport(state, { fps: 24, name: 'gate-cut' });
  assert.equal(plan.ok, true);
  assert.ok(plan.planId.startsWith('otio_'));
  assert.deepEqual(state, before);

  const first = applyOtioExport(state, { ...plan, commandId: 'cmd_otio_01' });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.state.studioRev, 12);
  assert.equal(first.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(first.receipt.action, 'export_otio');
  assert.equal(first.receipt.planId, plan.planId);
  assert.equal(first.receipt.commandId, 'cmd_otio_01');
  assert.equal(first.receipt.artifact.mime, 'application/json');
  assert.equal(first.receipt.artifact.shotCount, board.shots.length);
  assert.equal(first.receipt.artifact.fps, 24);
  assert.ok(first.receipt.artifact.bytes > 0);
  assert.deepEqual(state, before);

  const replay = applyOtioExport(first.state, { ...plan, commandId: 'cmd_otio_01' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.state.studioRev, 12);
  assert.deepEqual(replay.receipt, first.receipt);
  assert.deepEqual(replay.state, first.state);

  const otherPlan = planOtioExport(state, { fps: 30, name: 'gate-cut' });
  const conflict = applyOtioExport(first.state, { ...otherPlan, commandId: 'cmd_otio_01' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('otioToBoard rejects 5 invalid OTIO payloads with INVALID_OTIO and readable messages without throwing', () => {
  const baseBoard = makeBoard('安：测试镜头。', { style: 'vn' });
  const valid = boardToOtio(baseBoard, { fps: 24 });

  const missingTrack = structuredClone(valid);
  delete missingTrack.tracks;

  const wrongTrackKind = structuredClone(valid);
  wrongTrackKind.tracks.children[0].kind = 'Audio';

  const missingSourceRange = structuredClone(valid);
  delete missingSourceRange.tracks.children[0].children[0].source_range;

  const badRate = structuredClone(valid);
  badRate.tracks.children[0].children[0].source_range.duration.rate = 0;

  const cases = [
    ['non-object', 'not-an-object'],
    ['missing tracks', missingTrack],
    ['non-Video track', wrongTrackKind],
    ['clip missing source_range', missingSourceRange],
    ['RationalTime rate <= 0', badRate],
  ];

  for (const [label, payload] of cases) {
    const res = otioToBoard(payload);
    assert.equal(res.ok, false, label);
    assert.equal(res.code, OTIO_ERROR_INVALID, label);
    assert.equal(typeof res.message, 'string', label);
    assert.ok(res.message.trim().length > 0, label);
    assert.equal(typeof res.path, 'string', label);
  }
});

test('composeSceneData v2 payload normalizes, exports and preserves studioRev=7', () => {
  const board = makeBoard('安：暮色降临。\n林：灯火初上。', { style: 'comic', sceneId: 'alley', actorId: 'lin' });
  const sceneData = composeSceneData({ manifest: board, studioRev: 7 });
  assert.equal(sceneData.schema, 'p1.scene_data.v2');
  assert.equal(sceneData.studioRev, 7);

  const norm = normalizeSceneBoard(sceneData);
  assert.equal(norm.ok, true);
  assert.equal(norm.studioRev, 7);
  assert.equal(norm.board.shots.length, board.shots.length);

  const state = { studioRev: 7, sceneData };
  const plan = planOtioExport(state, { fps: 24, name: 'alley-v2' });
  assert.equal(plan.ok, true);
  assert.equal(plan.plan.studioRev, 7);

  const applied = applyOtioExport(state, { ...plan, commandId: 'cmd_scene_v2_1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.state.studioRev, 7);
  assert.equal(applied.receipt.studioRev, 7);
  assert.equal(applied.receipt.artifact.shotCount, board.shots.length);

  const roundTrip = otioToBoard(applied.otio);
  assert.equal(roundTrip.ok, true);
  assert.equal(roundTrip.stats.shotCount, board.shots.length);
  for (let i = 0; i < board.shots.length; i += 1) {
    assert.equal(roundTrip.board.shots[i].caption, board.shots[i].caption);
    assert.equal(roundTrip.board.shots[i].speaker, board.shots[i].speaker);
    assert.equal(roundTrip.board.shots[i].duration, board.shots[i].duration);
  }

  const badNorm = normalizeSceneBoard({ schema: 'p1.scene_data.v2', manifest: null, studioRev: 7 });
  assert.equal(badNorm.ok, false);
  assert.equal(badNorm.code, OTIO_ERROR_INVALID);
});
