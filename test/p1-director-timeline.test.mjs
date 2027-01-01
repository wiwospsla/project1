import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  makeBoard,
  editBoard,
  sampleBoard,
  playbackManifest,
  DIRECTOR_TIMELINE_SCHEMA,
  DIRECTOR_DEFAULT_TRACKS,
  hasEditableTimeline,
  validateTimeline,
  buildTimelineFromShots,
  timelineDuration,
  snapTime,
  detectTimelineOverlaps,
  sampleTimeline,
  editTimeline,
  timelinePlaybackManifest,
} from '../src/core/direction.mjs';
import { handleBoard } from '../src/ui/routes/board_routes.mjs';

function makeMockCtx(initial = {}) {
  const store = new Map(Object.entries(initial));
  let resStatus = 0;
  let resBody = null;
  return {
    getKv: (k, def = null) => (store.has(k) ? structuredClone(store.get(k)) : def),
    setKv: (k, v) => store.set(k, structuredClone(v)),
    transaction: (fn) => fn(),
    readBody: async (req) => req.body,
    sendJson: (_res, code, body) => { resStatus = code; resBody = structuredClone(body); return { code, body }; },
    last: () => ({ status: resStatus, body: resBody }),
    dump: () => Object.fromEntries(store.entries()),
  };
}

test('legacy board without timeline stays 100% compatible across editBoard, sampleBoard and playbackManifest', () => {
  const legacy = makeBoard('安：你好！\n风起。', { style: 'film', sceneId: 'sc1', actorId: 'ac1' });
  assert.equal(hasEditableTimeline(legacy), false);
  const edited = editBoard(legacy, { type: 'replay' });
  assert.equal(edited.ok, true);
  assert.equal(edited.board.timeline, undefined);
  assert.equal(sampleBoard(legacy, 0).shot.id, 'shot-1');
  const pub = playbackManifest(legacy, () => ['/assets/bg.png', '/assets/actor.png', '']);
  assert.equal(pub.work.shots.length, 2);
  assert.equal(pub.urls.length, 2);
});

test('buildTimelineFromShots creates versioned independent tracks with stable clip IDs and preserves shots', () => {
  const board = makeBoard('甲（笑）：早安。\n乙：再见。', { style: 'film', sceneId: 's_bg', actorId: 'a_hero' });
  const beforeShots = structuredClone(board.shots);
  const tl = buildTimelineFromShots(board);
  assert.equal(tl.schema, DIRECTOR_TIMELINE_SCHEMA);
  assert.deepEqual(tl.tracks.map(t => t.kind), ['background', 'portrait', 'subtitle', 'audio']);
  assert.equal(tl.tracks.length, DIRECTOR_DEFAULT_TRACKS.length);
  const v = validateTimeline(tl, board.shots);
  assert.equal(v.ok, true);
  // Shots remain untouched
  assert.deepEqual(board.shots, beforeShots);
  // Clips have unique stable IDs
  const ids = new Set(tl.clips.map(c => c.id));
  assert.equal(ids.size, tl.clips.length);
  assert.ok(tl.clips.some(c => c.trackId === 'trk-bg' && c.assetRef === 's_bg'));
  assert.ok(tl.clips.some(c => c.trackId === 'trk-actor' && c.assetRef === 'a_hero'));
  assert.ok(tl.clips.filter(c => c.trackId === 'trk-sub').length === 2);
});

test('editTimeline supports addClipFromShot, move, trim left/right with sourceOffset, and snapping', () => {
  const board = makeBoard('甲：第一句。\n乙：第二句。', { style: 'vn' });
  let tl = buildTimelineFromShots(board);
  const sub1 = tl.clips.find(c => c.trackId === 'trk-sub' && c.shotId === 'shot-1');
  const sub2 = tl.clips.find(c => c.trackId === 'trk-sub' && c.shotId === 'shot-2');
  assert.ok(sub1 && sub2);
  const origDur = sub1.duration;

  // Add extra clip from shot-1 onto audio track
  const added = editTimeline(
    tl, { type: 'addClipFromShot', shotId: 'shot-1', trackId: 'trk-audio', start: 0.1, duration: 4, snap: true }, board.shots,
  );
  assert.equal(added.ok, true);
  assert.equal(added.snapped, true);
  assert.equal(added.snapTarget, 0);
  tl = added.timeline;
  const addedClip = tl.clips.find(c => c.id === added.clipId);
  assert.equal(addedClip.start, 0);

  // Move sub2 near sub1 end should snap to sub1 end
  const nearEnd = sub1.start + sub1.duration + 0.15;
  const moved = editTimeline(tl, { type: 'moveClip', clipId: sub2.id, start: nearEnd, snap: true }, board.shots);
  assert.equal(moved.ok, true);
  assert.equal(moved.snapped, true);
  assert.equal(moved.start, sub1.start + sub1.duration);
  tl = moved.timeline;

  // Trim left edge rightwards increases sourceOffset and decreases duration
  const trimmedL = editTimeline(tl, { type: 'trimClip', clipId: sub1.id, edge: 'left', delta: 0.5, snap: false }, board.shots);
  assert.equal(trimmedL.ok, true);
  assert.equal(trimmedL.start, 0.5);
  assert.equal(trimmedL.sourceOffset, 0.5);
  assert.equal(trimmedL.duration, Math.round((origDur - 0.5) * 1000) / 1000);
  tl = trimmedL.timeline;

  // Cannot trim left past sourceOffset < 0
  const badTrim = editTimeline(tl, { type: 'trimClip', clipId: sub1.id, edge: 'left', delta: -1, snap: false }, board.shots);
  assert.equal(badTrim.ok, false);
  assert.equal(badTrim.code, 'NEGATIVE_SOURCE_OFFSET');

  // Trim right edge extends duration
  const trimmedR = editTimeline(tl, { type: 'trimClip', clipId: sub1.id, edge: 'right', delta: 1.0, snap: false }, board.shots);
  assert.equal(trimmedR.ok, true);
  assert.equal(trimmedR.duration, Math.round((origDur + 0.5) * 1000) / 1000);
});

test('clip and track locks block move, trim, patch, remove and add onto locked track', () => {
  const board = makeBoard('甲：测试锁定。', { style: 'vn' });
  let tl = buildTimelineFromShots(board);
  const sub = tl.clips.find(c => c.trackId === 'trk-sub');

  // Lock clip
  let res = editTimeline(tl, { type: 'lockClip', clipId: sub.id, locked: true }, board.shots);
  assert.equal(res.ok, true);
  tl = res.timeline;
  assert.equal(editTimeline(tl, { type: 'moveClip', clipId: sub.id, start: 2 }, board.shots).code, 'CLIP_LOCKED');
  assert.equal(editTimeline(tl, { type: 'trimClip', clipId: sub.id, edge: 'right', delta: 1 }, board.shots).code, 'CLIP_LOCKED');
  assert.equal(editTimeline(tl, { type: 'patchClip', clipId: sub.id, patch: { text: '改' } }, board.shots).code, 'CLIP_LOCKED');
  assert.equal(editTimeline(tl, { type: 'removeClip', clipId: sub.id }, board.shots).code, 'CLIP_LOCKED');

  // Unlock clip, lock track
  tl = editTimeline(tl, { type: 'lockClip', clipId: sub.id, locked: false }, board.shots).timeline;
  tl = editTimeline(tl, { type: 'lockTrack', trackId: 'trk-sub', locked: true }, board.shots).timeline;
  assert.equal(editTimeline(tl, { type: 'moveClip', clipId: sub.id, start: 2 }, board.shots).code, 'TRACK_LOCKED');
  const lockedAdd = editTimeline(tl, { type: 'addClipFromShot', shotId: 'shot-1', trackId: 'trk-sub', start: 5 }, board.shots);
  assert.equal(lockedAdd.code, 'TRACK_LOCKED');
});

test('deterministic overlaps resolve by zIndex, then later start, then lexicographic id', () => {
  const board = makeBoard('甲：底。\n乙：顶。', { style: 'vn' });
  let tl = buildTimelineFromShots(board);
  const [c1, c2] = tl.clips.filter(c => c.trackId === 'trk-sub');
  tl = editTimeline(tl, { type: 'moveClip', clipId: c2.id, start: 0, snap: false }, board.shots).timeline;
  const overlaps = detectTimelineOverlaps(tl);
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].winner, c2.id); // higher zIndex

  const sample1 = sampleTimeline(tl, 0.5);
  assert.equal(sample1.layers.subtitle.clip.id, c2.id);

  // Bring c1 to front deterministically flips winner
  tl = editTimeline(tl, { type: 'bringToFront', clipId: c1.id }, board.shots).timeline;
  const sample2 = sampleTimeline(tl, 0.5);
  assert.equal(sample2.layers.subtitle.clip.id, c1.id);
});

test('playbackManifest rejects timeline board by default and timelinePlaybackManifest whitelists fields', () => {
  const board = makeBoard('甲：你好。', { style: 'film', sceneId: 'secret_scene', actorId: 'secret_actor' });
  let tl = buildTimelineFromShots(board);
  board.timeline = tl;

  // Default playbackManifest must NEVER silently drop tracks
  assert.throws(() => playbackManifest(board, () => ['', '', '']), (err) => err.code === 'TIMELINE_EXPORT_UNSUPPORTED');

  // Explicit timelinePlaybackManifest emits whitelisted fields only and preserves timing + sourceOffset
  const manifest = timelinePlaybackManifest(board, (clip, kind) => {
    if (kind === 'background' && clip.assetRef === 'secret_scene') return '/assets/bg_pub.png';
    if (kind === 'portrait' && clip.assetRef === 'secret_actor') return '/assets/actor_pub.png';
    return '';
  });
  assert.equal(manifest.work.mode, 'timeline');
  assert.equal(manifest.work.duration, timelineDuration(tl));
  assert.deepEqual(manifest.urls, ['/assets/bg_pub.png', '/assets/actor_pub.png']);
  for (const c of manifest.work.clips) {
    assert.equal(Object.hasOwn(c, 'shotId'), false);
    assert.equal(Object.hasOwn(c, 'assetRef'), false);
    assert.equal(Object.hasOwn(c, 'label'), false);
  }

  // Missing asset throws explicitly
  assert.throws(() => timelinePlaybackManifest(board, () => ''), (err) => err.code === 'MISSING_ASSET');
});

test('board_routes validates timeline, persists independently, protects provenance and sourceSnapshot', async () => {
  const preset = 'windblume';
  const projectId = 'proj-test';
  const ctx = makeMockCtx({
    rp_mainline_state: { preset },
    rp_projects_index: { activeId: projectId },
    story_process_state: { rev: 2, syuzhetMode: 'dramatic_irony', standaloneMode: true },
  });

  // Create independent work with storyDraftRef and valid timeline
  const board = makeBoard('甲：开场。\n乙：转折。', { style: 'vn' });
  board.timeline = buildTimelineFromShots(board);
  const copyRes = await handleBoard({
    method: 'POST',
    independent: true,
    ctx,
    request: {
      url: '/api/works',
      body: {
        op: 'copy',
        projectId,
        preset,
        title: '多轨作品测试',
        text: '甲：开场。\n乙：转折。',
        board,
        storyDraftRef: { storyRev: 'sr-2', rev: 2, syuzhetMode: 'dramatic_irony', standaloneMode: true, factIds: ['fact-1'] },
      },
    },
    response: {},
  });
  assert.equal(copyRes.code, 200);
  const workId = copyRes.body.workId;
  assert.equal(copyRes.body.storyDraftProvenance.storyRev, 'sr-2');
  assert.equal(copyRes.body.board.timeline.schema, DIRECTOR_TIMELINE_SCHEMA);

  // Reject invalid timeline (dangling shotId)
  const badBoard = structuredClone(board);
  badBoard.timeline.clips.push({
    id: 'bad-clip',
    trackId: 'trk-sub',
    shotId: 'non-existent-shot',
    start: 0,
    sourceOffset: 0,
    duration: 2,
    locked: false,
    text: 'bad',
  });
  const badSave = await handleBoard({
    method: 'POST',
    independent: true,
    ctx,
    request: {
      url: '/api/works',
      body: { workId, projectId, preset, expectedRev: 1, title: '多轨作品测试', text: '甲：开场。\n乙：转折。', board: badBoard },
    },
    response: {},
  });
  assert.equal(badSave.code, 400);
  assert.equal(badSave.body.code, 'INVALID_BOARD');

  // Read back and verify original valid timeline and provenance are preserved intact
  const readRes = await handleBoard({
    method: 'GET',
    independent: true,
    ctx,
    request: { url: `/api/works?workId=${workId}` },
    response: {},
  });
  assert.equal(readRes.code, 200);
  assert.equal(readRes.body.rev, 1);
  assert.equal(readRes.body.board.timeline.clips.length, board.timeline.clips.length);
  assert.equal(readRes.body.storyDraftProvenance.factIds[0], 'fact-1');

  // Reject invalid timeline on legacy /api/board endpoint with explicit code
  const legacyBad = await handleBoard({
    method: 'POST',
    independent: false,
    ctx,
    request: {
      url: '/api/board',
      body: { preset, expectedRev: 0, text: '甲：开场。', board: badBoard },
    },
    response: {},
  });
  assert.equal(legacyBad.code, 400);
  assert.equal(legacyBad.body.code, 'UNKNOWN_SHOT_REF');
});

test('serialized offline player runs standalone without director closure variables', () => {
  const src = readFileSync(new URL('../src/ui/static/director.js', import.meta.url), 'utf8');
  const extractFn = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing function ${name}`);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`unterminated function ${name}`);
  };
  const playerSrc = extractFn('player');
  const sampleSrc = extractFn('offlineSample');
  const makeEl = () => ({
    textContent: '',
    hidden: false,
    disabled: false,
    max: '',
    value: '',
    scrollTop: 0,
    dataset: {},
    style: {},
    getAttribute() { return this.src ?? null; },
    removeAttribute(k) { delete this[k]; },
  });
  const elements = new Map(['stage', 'back', 'person', 'slate', 'name', 'line', 'subtitle', 'play', 'resume', 'seek', 'replay', 'clock']
    .map(id => [id, makeEl()]));
  const sandbox = {
    work: {
      style: 'vn',
      resumed: [],
      shots: [
        { id: 0, end: 4, refs: [-1, -1, -1], sound: -1, duration: 4, wait: false, speaker: '', caption: '开场', camera: 'portrait' },
        { id: 1, end: 7, refs: [-1, 0, -1], sound: -1, duration: 3, wait: true, speaker: '甲', caption: '等待', camera: 'portrait' },
      ],
    },
    files: ['data:image/png;base64,AAAA'],
    document: {
      getElementById: (id) => elements.get(id),
      addEventListener() {},
      hidden: false,
    },
    Audio: class {
      constructor() {
        this.loop = false;
        this.duration = 0;
      }
      pause() {}
      play() { return Promise.resolve(); }
      removeAttribute() {}
    },
    cancelAnimationFrame() {},
    requestAnimationFrame() { return 1; },
    performance: { now: () => 0 },
    alert: (m) => { throw new Error(`unexpected alert: ${m}`); },
  };
  vm.runInNewContext(`(${playerSrc})(()=>work,${sampleSrc},b=>work=b,s=>s.refs.map(i=>files[i]||''),()=>{},alert);`, sandbox);
  assert.equal(elements.get('seek').max, 7);
  assert.equal(elements.get('play').disabled, false);
  assert.equal(elements.get('line').textContent, '开场');
  assert.equal(elements.get('clock').textContent, '0.0 / 7.0 秒');
  elements.get('seek').oninput({ target: { value: '7' } });
  assert.equal(elements.get('line').textContent, '等待');
  assert.equal(elements.get('resume').hidden, false);
});

test(
  'T21: director UI exposes non-destructive multitrack CTA, humanizes provenance, and server blocks sourceSnapshot mutation',
  async () => {
  const html = readFileSync(new URL('../src/ui/static/director.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/ui/static/director.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/ui/static/director.css', import.meta.url), 'utf8');

  assert.ok(html.includes('id="timeline-cta"'));
  assert.ok(html.includes('id="timeline-cta-create"'));
  assert.ok(html.includes('从这些镜头生成可编辑多轨'));
  assert.ok(html.includes('id="timeline-cta-dialog"'));
  assert.ok(html.includes('id="timeline-cta-cancel"'));
  assert.ok(html.includes('id="timeline-cta-confirm"'));
  assert.ok(html.includes('id="script-source-note"'));

  assert.ok(js.includes('shouldOfferMultitrackCta'));
  assert.ok(js.includes('dramatic_irony: \'戏剧反讽\''));
  assert.ok(js.includes('source-tech'));
  assert.ok(js.includes('技术细节（原始出处标识）'));
  assert.ok(js.includes('tlCurrentPxPerSec'));
  assert.ok(css.includes('grid-auto-columns:minmax(132px,1fr)'));

  // 4-shot work with storyDraftProvenance and no timeline preserves shots/provenance on save
  const preset = 'windblume';
  const projectId = 'proj-t21';
  const ctx = makeMockCtx({
    rp_mainline_state: { preset },
    rp_projects_index: { activeId: projectId },
    story_process_state: { rev: 3, syuzhetMode: 'dramatic_irony', standaloneMode: true },
  });
  const fourShotBoard = makeBoard('甲：第一镜。\n乙：第二镜。\n甲：第三镜。\n乙：第四镜。', { style: 'film' });
  assert.equal(fourShotBoard.shots.length, 4);
  assert.equal(hasEditableTimeline(fourShotBoard), false);

  const created = await handleBoard({
    method: 'POST',
    independent: true,
    ctx,
    request: {
      url: '/api/works',
      body: {
        op: 'copy',
        projectId,
        preset,
        title: '四镜导出测试',
        text: '',
        board: fourShotBoard,
        storyDraftRef: { storyRev: 'sr-t21', rev: 3, syuzhetMode: 'dramatic_irony', standaloneMode: true, factIds: ['fact-123'] },
      },
    },
    response: {},
  });
  assert.equal(created.code, 200);
  const workId = created.body.workId;
  const beforeShots = structuredClone(created.body.board.shots);
  assert.equal(created.body.board.timeline, undefined);

  // Build timeline and save
  const nextBoard = { ...created.body.board, timeline: buildTimelineFromShots(created.body.board) };
  const saved = await handleBoard({
    method: 'POST',
    independent: true,
    ctx,
    request: {
      url: '/api/works',
      body: { workId, projectId, preset, expectedRev: 1, title: '四镜导出测试', text: '', board: nextBoard },
    },
    response: {},
  });
  assert.equal(saved.code, 200);
  assert.equal(saved.body.rev, 2);
  assert.deepEqual(saved.body.board.shots, beforeShots);
  assert.equal(hasEditableTimeline(saved.body.board), true);
  assert.equal(saved.body.storyDraftProvenance.storyRev, 'sr-t21');
  assert.equal(saved.body.storyDraftProvenance.factIds[0], 'fact-123');

  // Read-only sourceSnapshot work must reject timeline mutation
  const snapCtx = makeMockCtx({
    rp_mainline_state: { preset },
    rp_projects_index: { activeId: projectId },
    unified_studio_state: {
      scenes: { sc_pub: { visibility: 'public', traces: [{ id: 'tr_1' }] } },
      gameletEvents: [{
        id: 'evt_pub_1', version: 1, preset, visibility: 'public',
        sceneId: 'sc_pub', traceId: 'tr_1', publicText: '广场钟声响起。', tick: 1,
      }],
    },
  });
  const snapCreated = await handleBoard({
    method: 'POST',
    independent: true,
    ctx: snapCtx,
    request: {
      url: '/api/works',
      body: {
        op: 'copy',
        projectId,
        preset,
        title: '只读快照测试',
        sourceEventId: 'evt_pub_1',
        sourceVersion: 1,
        text: '广场钟声响起。',
      },
    },
    response: {},
  });
  assert.equal(snapCreated.code, 200);
  const mutatedBoard = structuredClone(snapCreated.body.board);
  mutatedBoard.timeline = buildTimelineFromShots(mutatedBoard);
  const blocked = await handleBoard({
    method: 'POST',
    independent: true,
    ctx: snapCtx,
    request: {
      url: '/api/works',
      body: {
        workId: snapCreated.body.workId,
        projectId,
        preset,
        expectedRev: 1,
        title: '只读快照测试',
        text: '广场钟声响起。',
        board: mutatedBoard,
      },
    },
    response: {},
  });
  assert.equal(blocked.code, 409);
  assert.equal(blocked.body.code, 'SOURCE_TEXT_MISMATCH');
});
