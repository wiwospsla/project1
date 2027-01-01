import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeBoard,
  buildTimelineFromShots,
  editTimeline,
  validateTimeline,
} from '../src/core/direction.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIRECTOR_JS = resolve(ROOT, 'src/ui/static/director.js');

function readDirector() {
  return readFileSync(DIRECTOR_JS, 'utf8');
}

function loadDragHelpers(js) {
  const fnNames = [
    'buildTlPointerDragOp',
    'detectTlClipDragMode',
    'triggerExistingDirectorSave',
  ];
  const snippets = fnNames.map(name => {
    const re = new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`);
    const m = js.match(re);
    assert.ok(m, `missing helper ${name}`);
    return m[0];
  });
  return snippets.join('\n');
}

test('director.js adds pointerdown/pointermove/pointerup with setPointerCapture and keeps button controls', () => {
  const js = readDirector();
  assert.match(js, /addEventListener\('pointerdown'/, 'must bind pointerdown handler');
  assert.match(js, /addEventListener\('pointermove'/, 'must bind pointermove handler');
  assert.match(js, /addEventListener\('pointerup'/, 'must bind pointerup handler');
  assert.match(js, /setPointerCapture\(/, 'must call setPointerCapture on drag start');
  assert.match(js, /releasePointerCapture\(/, 'must release pointer capture on drag end');
  assert.match(js, /applyTlOp\(op,/, 'drag commit must reuse existing applyTlOp path');
  assert.match(js, /triggerExistingDirectorSave\(\)/, 'drag commit must invoke existing save path');

  for (const id of [
    'tl-move-left',
    'tl-move-right',
    'tl-trim-left-in',
    'tl-trim-left-out',
    'tl-trim-right-in',
    'tl-trim-right-out',
  ]) {
    assert.ok(js.includes(`$('${id}')`), `existing button control ${id} must remain intact`);
  }
});

test('pointer drag op shapes match existing button op shapes for identical inputs', () => {
  const js = readDirector();
  const helpers = loadDragHelpers(js);
  const sandbox = {
    TL_DRAG_EDGE_PX: 8,
    demo: false,
    sourceSnapshot: null,
    $: () => null,
    Number,
    Math,
  };
  vm.createContext(sandbox);
  vm.runInContext(helpers, sandbox);

  const pxPerSec = 56;
  const playhead = 1.25;
  const clipId = 'clip_1';
  const origStart = 2.0;

  const moveRightOp = sandbox.buildTlPointerDragOp(
    { mode: 'move', clipId, origStart },
    0.5 * pxPerSec,
    pxPerSec,
    playhead,
  );
  const btnMoveRightOp = { type: 'moveClip', clipId, start: origStart + 0.5, playhead };
  assert.deepEqual({ ...moveRightOp }, btnMoveRightOp);

  const moveLeftOp = sandbox.buildTlPointerDragOp(
    { mode: 'move', clipId, origStart },
    -0.5 * pxPerSec,
    pxPerSec,
    playhead,
  );
  const btnMoveLeftOp = { type: 'moveClip', clipId, start: Math.max(0, origStart - 0.5), playhead };
  assert.deepEqual({ ...moveLeftOp }, btnMoveLeftOp);

  const trimLeftInOp = sandbox.buildTlPointerDragOp(
    { mode: 'trim-left', clipId, origStart },
    0.5 * pxPerSec,
    pxPerSec,
    playhead,
  );
  const btnTrimLeftInOp = { type: 'trimClip', clipId, edge: 'left', delta: 0.5, playhead };
  assert.deepEqual({ ...trimLeftInOp }, btnTrimLeftInOp);

  const trimRightOutOp = sandbox.buildTlPointerDragOp(
    { mode: 'trim-right', clipId, origStart },
    0.5 * pxPerSec,
    pxPerSec,
    playhead,
  );
  const btnTrimRightOutOp = { type: 'trimClip', clipId, edge: 'right', delta: 0.5, playhead };
  assert.deepEqual({ ...trimRightOutOp }, btnTrimRightOutOp);

  const rect = { left: 100, width: 120 };
  const mockBtn = { getBoundingClientRect: () => rect };
  assert.equal(sandbox.detectTlClipDragMode(mockBtn, 102), 'trim-left');
  assert.equal(sandbox.detectTlClipDragMode(mockBtn, 218), 'trim-right');
  assert.equal(sandbox.detectTlClipDragMode(mockBtn, 160), 'move');
});

test('triggerExistingDirectorSave invokes existing save handler and respects demo/readonly guards', () => {
  const js = readDirector();
  const helpers = loadDragHelpers(js);
  let saveCalls = 0;
  const saveBtn = {
    hidden: false,
    disabled: false,
    onclick: () => { saveCalls += 1; },
  };
  const sandbox = {
    TL_DRAG_EDGE_PX: 8,
    demo: false,
    sourceSnapshot: null,
    $: id => (id === 'save' ? saveBtn : null),
    Number,
    Math,
  };
  vm.createContext(sandbox);
  vm.runInContext(helpers, sandbox);

  assert.equal(sandbox.triggerExistingDirectorSave(), true);
  assert.equal(saveCalls, 1);

  sandbox.demo = true;
  assert.equal(sandbox.triggerExistingDirectorSave(), false);
  assert.equal(saveCalls, 1);

  sandbox.demo = false;
  sandbox.sourceSnapshot = { eventId: 'evt_1' };
  assert.equal(sandbox.triggerExistingDirectorSave(), false);
  assert.equal(saveCalls, 1);

  sandbox.sourceSnapshot = null;
  saveBtn.disabled = true;
  assert.equal(sandbox.triggerExistingDirectorSave(), false);
  assert.equal(saveCalls, 1);
});

test('pointer drag op sequence keeps validateTimeline ok and rejects locked clip/track', () => {
  const board = makeBoard('旁白：第一句。\n旁白：第二句。', { style: 'film' });
  board.shots[0].duration = 3;
  board.shots[1].duration = 3;
  let tl = buildTimelineFromShots(board);
  const clip = tl.clips[0];
  assert.ok(clip, 'timeline should have at least one clip');

  const ops = [
    { type: 'moveClip', clipId: clip.id, start: clip.start + 0.5, playhead: 0 },
    { type: 'trimClip', clipId: clip.id, edge: 'right', delta: 0.5, playhead: 0 },
    { type: 'trimClip', clipId: clip.id, edge: 'left', delta: 0.25, playhead: 0 },
  ];
  for (const op of ops) {
    const res = editTimeline(tl, op, board.shots);
    assert.equal(res.ok, true, `op ${op.type} should succeed`);
    tl = res.timeline;
    const valid = validateTimeline(tl, board.shots);
    assert.equal(valid.ok, true, `timeline must stay valid after ${op.type}`);
  }

  const lockClipRes = editTimeline(tl, { type: 'lockClip', clipId: clip.id, locked: true }, board.shots);
  assert.equal(lockClipRes.ok, true);
  const blockedClipDrag = editTimeline(
    lockClipRes.timeline,
    { type: 'moveClip', clipId: clip.id, start: clip.start + 1, playhead: 0 },
    board.shots,
  );
  assert.equal(blockedClipDrag.ok, false);
  assert.equal(blockedClipDrag.code, 'CLIP_LOCKED');

  const lockTrackRes = editTimeline(tl, { type: 'lockTrack', trackId: clip.trackId, locked: true }, board.shots);
  assert.equal(lockTrackRes.ok, true);
  const blockedTrackDrag = editTimeline(
    lockTrackRes.timeline,
    { type: 'trimClip', clipId: clip.id, edge: 'right', delta: 0.5, playhead: 0 },
    board.shots,
  );
  assert.equal(blockedTrackDrag.ok, false);
  assert.equal(blockedTrackDrag.code, 'TRACK_LOCKED');
});

test('director.js new lines stay <= 140 columns and have no bare newline split issues', () => {
  const js = readDirector();
  const marker = '// R6-Batch1 T5: Pointer drag and edge-trim';
  const idx = js.indexOf(marker);
  assert.ok(idx >= 0, 'T5 section marker must exist');
  const added = js.slice(idx);
  const lines = added.split(String.fromCharCode(10));
  lines.forEach((line, i) => {
    assert.ok(line.length <= 140, `T5 line ${i + 1} exceeds 140 columns (${line.length}): ${line}`);
  });
  assert.ok(!added.includes('\r'), 'T5 block must use LF line endings');
});
