import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTOR_TRANSITIONS,
  DIRECTOR_MOTIONS,
  DIRECTOR_SUBTITLE_MODES,
  makeBoard,
  editBoard,
  playbackManifest,
  buildTimelineFromShots,
  editTimeline,
  timelinePlaybackManifest,
} from '../src/core/direction.mjs';
import {
  buildPublicFilmManifest,
  renderOfflineFilmHtml,
  buildWebVttFromManifest,
} from '../src/core/film_export.mjs';
import { loadDefaultVendorBundlesNode } from '../src/infrastructure/film_vendor_loader.mjs';

const DEFAULT_VENDOR_OPTS = { loadVendorBundles: loadDefaultVendorBundlesNode };

const TINY_PNG_DATA_URL = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('direction allowlists and per-shot transition/motion/subtitleMode edits respect locks', () => {
  assert.deepEqual(DIRECTOR_TRANSITIONS, ['fade', 'cut', 'page', 'wipe']);
  assert.deepEqual(DIRECTOR_MOTIONS, ['none', 'ken_burns', 'zoom_out', 'drift']);
  assert.deepEqual(DIRECTOR_SUBTITLE_MODES, ['fade', 'instant']);

  let board = makeBoard('甲：第一句静止硬切。\n乙：第二句缓慢推近淡入。\n丙：第三句轻微漂移翻页。', {
    style: 'vn',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  assert.equal(board.shots.length, 3);
  assert.equal(board.shots[0].motion, 'none');
  assert.equal(board.shots[0].subtitleMode, 'fade');

  // Author sets explicit distinct presentation on each shot
  let r = editBoard(board, { type: 'patch', id: 'shot-1', patch: { transition: 'cut', motion: 'none', subtitleMode: 'instant' } });
  assert.equal(r.ok, true);
  board = r.board;

  r = editBoard(board, { type: 'patch', id: 'shot-2', patch: { transition: 'fade', motion: 'ken_burns', subtitleMode: 'fade' } });
  assert.equal(r.ok, true);
  board = r.board;

  r = editBoard(board, { type: 'patch', id: 'shot-3', patch: { transition: 'page', motion: 'drift', subtitleMode: 'instant' } });
  assert.equal(r.ok, true);
  board = r.board;

  // Reject invalid enum values
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { motion: 'spin_wildly' } }).code, 'invalid_patch');
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { transition: 'explode' } }).code, 'invalid_patch');
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { subtitleMode: 'blink' } }).code, 'invalid_patch');

  // Lock shot-1 and verify edits fail with 'locked'
  r = editBoard(board, { type: 'lock', id: 'shot-1', locked: true });
  assert.equal(r.ok, true);
  board = r.board;
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { motion: 'ken_burns' } }).code, 'locked');
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { transition: 'page' } }).code, 'locked');
  assert.equal(editBoard(board, { type: 'patch', id: 'shot-1', patch: { subtitleMode: 'fade' } }).code, 'locked');

  // Template skips locked shot-1 while updating unlocked shot-2 and shot-3
  r = editBoard(board, { type: 'template', template: { patch: { motion: 'zoom_out' } } });
  assert.equal(r.ok, true);
  assert.equal(r.board.shots[0].motion, 'none');
  assert.equal(r.board.shots[1].motion, 'zoom_out');
  assert.equal(r.board.shots[2].motion, 'zoom_out');

  // playbackManifest carries exact transition/motion/subtitleMode
  const pm = playbackManifest(board, () => ['/assets/bg.png', '/assets/ac.png', '']);
  assert.equal(pm.work.shots[0].transition, 'cut');
  assert.equal(pm.work.shots[0].motion, 'none');
  assert.equal(pm.work.shots[0].subtitleMode, 'instant');
  assert.equal(pm.work.shots[1].transition, 'fade');
  assert.equal(pm.work.shots[1].motion, 'ken_burns');
  assert.equal(pm.work.shots[1].subtitleMode, 'fade');
  assert.equal(pm.work.shots[2].transition, 'page');
  assert.equal(pm.work.shots[2].motion, 'drift');
  assert.equal(pm.work.shots[2].subtitleMode, 'instant');
});

test('multitrack timeline carries clip-level transition/motion/subtitleMode and enforces locks', () => {
  let board = makeBoard('甲：开场。\n乙：推进。', {
    style: 'film',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  board = editBoard(board, { type: 'patch', id: 'shot-1', patch: { transition: 'cut', motion: 'none', subtitleMode: 'instant' } }).board;
  board = editBoard(board, { type: 'patch', id: 'shot-2', patch: { transition: 'page', motion: 'ken_burns', subtitleMode: 'fade' } }).board;

  let tl = buildTimelineFromShots(board);
  const bg1 = tl.clips.find(c => c.trackId === 'trk-bg' && c.shotId === 'shot-1');
  const bg2 = tl.clips.find(c => c.trackId === 'trk-bg' && c.shotId === 'shot-2');
  const sub1 = tl.clips.find(c => c.trackId === 'trk-sub' && c.shotId === 'shot-1');
  const sub2 = tl.clips.find(c => c.trackId === 'trk-sub' && c.shotId === 'shot-2');

  assert.equal(bg1.transition, 'cut');
  assert.equal(bg1.motion, 'none');
  assert.equal(bg2.transition, 'page');
  assert.equal(bg2.motion, 'ken_burns');
  assert.equal(sub1.subtitleMode, 'instant');
  assert.equal(sub2.subtitleMode, 'fade');

  // Edit unlocked clip motion & transition
  let res = editTimeline(tl, { type: 'patchClip', clipId: bg2.id, patch: { motion: 'zoom_out', transition: 'fade' } }, board.shots);
  assert.equal(res.ok, true);
  tl = res.timeline;

  // Reject invalid values
  assert.equal(editTimeline(tl, { type: 'patchClip', clipId: bg2.id, patch: { motion: 'invalid' } }, board.shots).code, 'INVALID_MOTION');
  assert.equal(
    editTimeline(tl, { type: 'patchClip', clipId: sub1.id, patch: { subtitleMode: 'invalid' } }, board.shots).code,
    'INVALID_SUBTITLE_MODE',
  );

  // Lock clip and verify rejection
  tl = editTimeline(tl, { type: 'lockClip', clipId: bg1.id, locked: true }, board.shots).timeline;
  assert.equal(editTimeline(tl, { type: 'patchClip', clipId: bg1.id, patch: { motion: 'drift' } }, board.shots).code, 'CLIP_LOCKED');

  // Lock track and verify rejection
  tl = editTimeline(tl, { type: 'lockTrack', trackId: 'trk-sub', locked: true }, board.shots).timeline;
  assert.equal(
    editTimeline(tl, { type: 'patchClip', clipId: sub2.id, patch: { subtitleMode: 'instant' } }, board.shots).code,
    'TRACK_LOCKED',
  );

  // Survives JSON save/reopen round-trip and manifest projection
  const reopened = JSON.parse(JSON.stringify({ ...board, timeline: tl }));
  const tpm = timelinePlaybackManifest(reopened, () => '/assets/ok.png');
  const outBg1 = tpm.work.clips.find(c => c.id === bg1.id);
  const outBg2 = tpm.work.clips.find(c => c.id === bg2.id);
  const outSub1 = tpm.work.clips.find(c => c.id === sub1.id);
  assert.equal(outBg1.transition, 'cut');
  assert.equal(outBg1.motion, 'none');
  assert.equal(outBg2.transition, 'fade');
  assert.equal(outBg2.motion, 'zoom_out');
  assert.equal(outSub1.subtitleMode, 'instant');
});

test('buildPublicFilmManifest and offline HTML preserve parity fields without internal leaks', () => {
  let board = makeBoard('甲：第一镜静止。\n乙：第二镜推近。', {
    style: 'vn',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  board.shots[0].transition = 'cut';
  board.shots[0].motion = 'none';
  board.shots[0].subtitleMode = 'instant';
  board.shots[0].locked = true;
  board.shots[1].transition = 'fade';
  board.shots[1].motion = 'ken_burns';
  board.shots[1].subtitleMode = 'fade';
  board.dbPath = 'D:\\secret\\db.sqlite';
  board.workId = 'work_secret_1';

  const { manifest, urls } = buildPublicFilmManifest(board, {
    title: '合成测试片 · 对齐验证',
    resolveShotMedia: () => ['/assets/bg.png', '/assets/ac.png', ''],
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(urls.length, 2);
  assert.equal(manifest.shots[0].transition, 'cut');
  assert.equal(manifest.shots[0].motion, 'none');
  assert.equal(manifest.shots[0].subtitleMode, 'instant');
  assert.equal(manifest.shots[1].transition, 'fade');
  assert.equal(manifest.shots[1].motion, 'ken_burns');
  assert.equal(manifest.shots[1].subtitleMode, 'fade');

  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(serialized, /"locked"|"shotId"|"workId"|"actorId"|"sceneId"|db\.sqlite/);

  const vtt = buildWebVttFromManifest(manifest, { offsetByTitleCard: true });
  assert.match(vtt, /<v 甲>第一镜静止。/);
  assert.match(vtt, /<v 乙>第二镜推近。/);

  const html = renderOfflineFilmHtml(manifest, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.match(html, /data-motion-engine|dataset\.motionEngine/);
  assert.match(html, /dataset\.motion/);
  assert.match(html, /dataset\.transition/);
  assert.match(html, /dataset\.subtitleMode/);
  assert.match(html, /MIT License/);
  assert.match(html, /Apache License/);
  assert.match(html, /271ec6787976305647d63cb4d406a8b3ca4fe447/);
  assert.match(html, /42ca104e8845bfc4485e8579d62cac6feaa00de9/);
});

test('backward compatibility: legacy boards lacking motion/subtitleMode validate and export cleanly', () => {
  const legacyBoard = {
    style: 'vn',
    resumed: [],
    shots: [
      {
        id: 'legacy-1',
        text: '旧版本台词。',
        caption: '旧版本台词。',
        speaker: '旁白',
        actorId: '',
        sceneId: 'sc1',
        action: 'speak',
        expression: 'neutral',
        environment: '',
        sound: '',
        duration: 3,
        camera: 'medium',
        wait: false,
        locked: false,
      },
    ],
  };

  const { manifest } = buildPublicFilmManifest(legacyBoard, {
    title: '旧版兼容夹具',
    resolveShotMedia: () => ['/assets/bg.png', '', ''],
  });
  assert.equal(manifest.shots.length, 1);
  assert.equal(manifest.shots[0].motion, 'none');
  assert.equal(manifest.shots[0].transition, 'fade');
  assert.equal(manifest.shots[0].subtitleMode, 'fade');

  const html = renderOfflineFilmHtml(manifest, [TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.match(html, /旧版本台词。/);
});
