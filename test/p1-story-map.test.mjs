import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, storyLinks, unreachableShots, editBoard, playbackManifest } from '../src/core/direction.mjs';

const FILM = { style: 'film', sceneId: 'pier' };
const media = s => [s.sceneId && `/s/${s.sceneId}`, s.actorId && `/a/${s.actorId}`, s.sound && `/m/${s.sound}`];
const seconds = board => board.shots.reduce((total, shot) => total + shot.duration, 0);

function accept(board, from, to, remove = false) {
  const result = editBoard(board, { type: 'story-link', from, to, remove });
  assert.equal(result.ok, true, result.code);
  return result.board;
}

function refuse(board, from, to, code, remove = false) {
  const result = editBoard(board, { type: 'story-link', from, to, remove });
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  assert.equal(result.board, board);
}

test('legacy boards keep the default cut order without writing links', () => {
  const board = makeBoard('甲。乙。丙。', FILM);
  assert.equal(board.storyLinks, undefined);
  assert.deepEqual(storyLinks(board), [{ from: 'shot-1', to: 'shot-2' }, { from: 'shot-2', to: 'shot-3' }]);
  assert.deepEqual(storyLinks(makeBoard('甲。', FILM)), []);
});

test('rewiring links leaves timings and the playback manifest intact', () => {
  const board = makeBoard('甲。乙。丙。', FILM);
  const before = playbackManifest(board, media);
  const added = accept(board, 'shot-1', 'shot-3');
  const rewired = accept(added, 'shot-1', 'shot-2', true);
  assert.deepEqual(storyLinks(rewired), [{ from: 'shot-2', to: 'shot-3' }, { from: 'shot-1', to: 'shot-3' }]);
  assert.deepEqual(rewired.shots.map(s => s.duration), board.shots.map(s => s.duration));
  assert.equal(seconds(rewired), seconds(board));
  assert.deepEqual(playbackManifest(rewired, media), before);
  assert.equal(board.storyLinks, undefined);
});

test('locked endpoints refuse added and removed links', () => {
  const board = makeBoard('甲。乙。丙。', FILM);
  const { ok, board: pinned } = editBoard(board, { type: 'lock', id: 'shot-2', locked: true });
  assert.equal(ok, true);
  const bypass=accept(pinned,'shot-1','shot-3');
  assert.deepEqual(bypass.shots,pinned.shots);
  assert.deepEqual(playbackManifest(bypass,media),playbackManifest(pinned,media));
  refuse(pinned, 'shot-2', 'shot-3', 'locked');
  refuse(pinned, 'shot-1', 'shot-2', 'locked', true);
  assert.deepEqual(storyLinks(pinned), storyLinks(board));
});

test('cycles terminate and reconnecting a cut restores reachability',()=>{
  const b=makeBoard('甲。乙。丙。丁。');
  const loop=accept(b,'shot-4','shot-2');
  assert.deepEqual(unreachableShots(loop),[]);
  const cut=accept(loop,'shot-1','shot-2',true);
  assert.deepEqual(unreachableShots(cut),['shot-2','shot-3','shot-4']);
  assert.deepEqual(unreachableShots(accept(cut,'shot-1','shot-4')),[]);
});

test('malformed links are refused on import and on edit', () => {
  const base = makeBoard('甲。乙。', FILM);
  const malformed = ['shot-1', [{ from: 'shot-1', to: 'shot-9' }], [{ from: 'shot-1', to: 'shot-1' }],
    [{ from: 'shot-1', to: 'shot-2' }, { from: 'shot-1', to: 'shot-2' }], [{ from: 'shot-1' }]];
  for (const links of malformed) {
    const board = { ...base, storyLinks: links };
    refuse(board, 'shot-1', 'shot-2', 'invalid_board');
    assert.equal(editBoard(board, { type: 'replay' }).code, 'invalid_board');
  }
  refuse(base, 'shot-1', 'shot-1', 'invalid_link');
  refuse(base, 'shot-1', 'missing', 'invalid_link');
  refuse(base, 'shot-1', 'shot-2', 'duplicate');
  refuse(base, 'shot-2', 'shot-1', 'not_found', true);
  assert.deepEqual(storyLinks(base), [{ from: 'shot-1', to: 'shot-2' }]);
});
