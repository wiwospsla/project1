import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, sampleBoard, editBoard, settleTurn } from '../src/core/direction.mjs';

function apply(board, op) {
  const result = editBoard(board, op);
  assert.equal(result.ok, true, result.code);
  return result.board;
}

function reject(board, op, code) {
  const result = editBoard(board, op);
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  assert.equal(result.board, board);
}

test('line speakers and actions survive sentence splitting without inventing asset IDs', () => {
  const source = '安（挥手）：你好！“在吗？！”[等待]\r\n\n风起。\nBen: Wait 1.5 seconds. Go!';
  const options = Object.freeze({ style: '电影', actorId: 'a', sceneId: 'pier' });
  const board = makeBoard(source, options);
  assert.deepEqual(makeBoard(source, options), board);
  assert.deepEqual(board.shots.map(s => s.text), ['你好！', '“在吗？！”', '风起。', 'Wait 1.5 seconds.', 'Go!']);
  assert.deepEqual(board.shots.map(s => s.speaker), ['安', '安', '', 'Ben', 'Ben']);
  assert.equal(board.shots[0].action, '挥手');
  assert.equal(board.shots[1].wait, true);
  assert.equal(board.shots[1].expression, 'curious');
  assert.ok(board.shots.every(s => s.sceneId === 'pier' && s.actorId === 'a' && s.caption === s.text));
  assert.equal(new Set(board.shots.map(s => s.id)).size, 5);
});

test('timestamps and links remain narration, malformed board samples as empty', () => {
  const board = makeBoard('12:30 出发。\nhttps://example.org\n旁白：');
  assert.deepEqual(board.shots.map(shot => shot.text), ['12:30 出发。', 'https://example.org', '旁白：']);
  for (const shots of [[null], [{ duration: NaN }], [{ ...board.shots[0], duration: -2 }]]) {
    assert.equal(sampleBoard({ ...board, shots }, 10).index, -1);
  }
});

test('three presets, unknown preset fallback, empty script and clamped time', () => {
  const styles = ['视觉小说', 'film', '漫画'];
  const boards = styles.map(style => makeBoard('笑了。再见。', { style }));
  assert.deepEqual(boards.map(b => b.shots[0].camera), ['portrait', 'wide', 'panel']);
  assert.equal(makeBoard('a', { style: 'constructor' }).style, 'vn');
  assert.deepEqual(sampleBoard(makeBoard(' \n'), 1), {
    shot: null, index: -1, progress: 0, seconds: 0, duration: 0, waiting: false, done: true,
  });
  const [board] = boards;
  for (const time of [-1, NaN, Infinity]) assert.equal(sampleBoard(board, time).seconds, 0);
  assert.equal(sampleBoard(board, 1).progress, 0.5);
  assert.equal(sampleBoard(board, 2).index, 1);
  assert.equal(sampleBoard(board, 2).progress, 0);
  assert.equal(sampleBoard(board, 99).progress, 1);
  assert.equal(sampleBoard(board, 99).done, true);
});

test('seek stops at first unresolved wait, including final shot, resume in order and replay', () => {
  const board = makeBoard('问？[wait]答。[等待]');
  const [first, last] = board.shots;
  const stop = sampleBoard(board, 99);
  assert.deepEqual(stop, { shot: first, index: 0, progress: 1, seconds: 2, duration: 4, waiting: true, done: false });
  assert.equal(sampleBoard(board, 1).waiting, false);
  reject(board, { type: 'resume', id: last.id }, 'not_waiting');
  const next = apply(board, { type: 'resume', id: first.id });
  reject(next, { type: 'resume', id: first.id }, 'not_waiting');
  assert.equal(sampleBoard(next, stop.seconds).shot, last);
  assert.equal(sampleBoard(next, 4).waiting, true);
  const end = apply(next, { type: 'resume', id: last.id });
  assert.equal(sampleBoard(end, 4).done, true);
  assert.deepEqual(apply(end, { type: 'replay' }), board);
});

test('patch and move preserve identity and hand-authored caption without mutating frozen input', () => {
  const board = makeBoard('一。二。三。');
  board.shots.forEach(Object.freeze);
  Object.freeze(board.shots);
  Object.freeze(board);
  const id = board.shots[0].id;
  const patch = { actorId: 'a', action: 'walk', expression: 'smile', sound: 'step', environment: 'rain', duration: 1.5 };
  const edited = apply(board, { type: 'patch', id, patch: { ...patch, text: '四。' } });
  assert.equal(edited.shots[0].caption, '四。');
  const captioned = apply(edited, { type: 'patch', id, patch: { caption: '' } });
  const changed = apply(captioned, { type: 'patch', id, patch: { text: '五。' } });
  const moved = apply(changed, { type: 'move', id, to: 2 });
  assert.deepEqual(moved.shots[2], { ...board.shots[0], ...patch, text: '五。', caption: '' });
  assert.equal(moved.shots[0], board.shots[1]);
  assert.equal(board.shots[0].text, '一。');
});

test('locks pin position and all fields during reflow and template application', () => {
  const board = makeBoard('甲。乙。丙。');
  const id = board.shots[1].id;
  const locked = apply(board, { type: 'lock', id, locked: true });
  reject(locked, { type: 'move', id: board.shots[0].id, to: 2 }, 'locked');
  reject(locked, { type: 'patch', id, patch: { camera: 'zoom' } }, 'locked');
  const film = apply(locked, { type: 'reflow', style: 'film' });
  assert.deepEqual(film.shots.map(s => s.camera), ['wide', 'portrait', 'close']);
  const template = { style: 'comic', patch: { transition: 'wipe', sound: 'bell' } };
  const comic = apply(film, { type: 'template', template });
  assert.equal(comic.shots[1], locked.shots[1]);
  assert.equal(comic.shots[2].transition, 'wipe');
  assert.equal(comic.shots[0].sound, 'bell');
  assert.deepEqual(apply(comic, { type: 'lock', id, locked: false }).shots[1], board.shots[1]);
});

test('invalid edits fail atomically, including reserved fields and malformed templates', () => {
  const board = makeBoard('甲。乙。');
  const id = board.shots[0].id;
  for (const duration of [0, -1, NaN, Infinity, '3']) reject(board, { type: 'patch', id, patch: { duration } }, 'invalid_patch');
  for (const patch of [{ locked: true }, { id: 'x' }, { wait: 1 }, { camera: '' }, { constructor: 'x' }, {}]) {
    reject(board, { type: 'patch', id, patch }, 'invalid_patch');
  }
  reject(board, { type: 'lock', id, locked: 'true' }, 'invalid_lock');
  reject(board, { type: 'patch', id: 'missing' }, 'not_found');
  reject(board, { type: 'move', id, to: 2 }, 'invalid_index');
  reject(board, { type: 'reflow', style: '__proto__' }, 'invalid_style');
  reject(board, { type: 'template', template: { patch: { text: 'overwrite' } } }, 'invalid_patch');
  reject(board, { type: 'template', template: {} }, 'invalid_template');
  reject(board, { type: 'unknown' }, 'invalid_op');
  reject({ ...board, shots: [board.shots[0], board.shots[0]] }, { type: 'replay' }, 'invalid_board');
  assert.deepEqual(board, makeBoard('甲。乙。'));
});

for (const mode of ['simulation', 'story', 'game']) {
  test(`${mode} settles one ordered turn, without leaking private state or settling on playback`, () => {
    const settings = Object.freeze({ mode, requireInput: true, style: 'comic' });
    const run = Object.freeze({ state: Object.freeze({ secret: 'hidden', score: 1 }) });
    const calls = [];
    const rules = { [mode](state, input) {
      calls.push(input);
      return { state: { ...state, score: state.score + input }, text: '停。[wait]', private: 'hidden' };
    } };
    assert.equal(settleTurn(settings, run, { turn: 1 }, rules).waiting, true);
    assert.equal(settleTurn(settings, run, { turn: 2, input: 5 }, rules).code, 'invalid_turn');
    const event = { turn: 1, input: 0 };
    const result = settleTurn(settings, run, event, rules);
    assert.equal(result.ok, true);
    assert.equal(result.run.turn, 1);
    assert.equal(result.board.style, 'comic');
    assert.ok(!JSON.stringify(result.board).includes('hidden'));
    const at = sampleBoard(result.board, 100);
    apply(result.board, { type: 'resume', id: at.shot.id });
    assert.equal(settleTurn(settings, result.run, event, rules).code, 'invalid_turn');
    assert.deepEqual(calls, [0]);
    assert.equal(settleTurn(settings, result.run, { turn: 2, input: 3 }, rules).run.state.score, 4);
    assert.equal(run.state.score, 1);
  });
}
