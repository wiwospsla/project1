// Backup scope: the portable project bundle must keep a private life note across JSON
// serialization, must roundtrip state and plugin params unchanged yet detached, and the private
// note must stay out of playbackManifest for unrelated work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { lifeWorld, lifeAction } from '../src/core/life.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { exportProjectBundle, importProjectBundle } from '../src/core/plugin_slots.mjs';
import { makeBoard, playbackManifest, settleTurn } from '../src/core/direction.mjs';

// Two markers: QUIET is written with publishNote off (life log only), SHARED with publishNote on.
const QUIET = '安静陪坐的私密便签9Q3';
const SHARED = '安静陪坐的公开便签9Q3';
const PARAMS = {
  core_compositor: { vignetteStrength: 0.6 },
  ext_wardrobe: { layers: ['base', 'expression', 'scar'] },
};

const json = value => JSON.parse(JSON.stringify(value));
const logLines = state => state.actors.venti.life.log.map(entry => String(entry.text));
const traces = state => Object.values(state.scenes)
  .flatMap(scene => (scene.traces || []).map(trace => String(trace.text)));

function worldWithNotes() {
  const base = lifeWorld(createEmptyStudioState(), createRpWorldState());
  const quiet = lifeAction(base, {
    op: 'interact', actorId: 'venti', interactionId: 'tend_quiet', note: QUIET,
  });
  assert.equal(quiet.ok, true, quiet.code);
  const shared = lifeAction(quiet.state, {
    op: 'interact', actorId: 'venti', interactionId: 'tend_quiet', note: SHARED, publishNote: true,
  });
  assert.equal(shared.ok, true, shared.code);
  return shared.state;
}

test('a private life note survives the portable project bundle JSON roundtrip', () => {
  const state = worldWithNotes();
  assert.ok(logLines(state).some(text => text.includes(QUIET)), 'quiet note starts in the life log');
  assert.ok(!traces(state).some(text => text.includes(QUIET)), 'quiet note is not public before export');
  assert.ok(traces(state).some(text => text.includes(SHARED)), 'published note is a scene trace');

  const bundle = exportProjectBundle(state, PARAMS);
  assert.deepEqual(json(bundle), bundle, 'the bundle is plain JSON');
  const imported = importProjectBundle(json(bundle));
  assert.equal(imported.ok, true);
  assert.equal(imported.state.schema, 'p1.studio_state.v1');
  assert.ok(logLines(imported.state).some(text => text.includes(QUIET)), 'quiet note survives the JSON bundle');
  assert.ok(!traces(imported.state).some(text => text.includes(QUIET)), 'the import does not publish the quiet note');
  assert.ok(traces(imported.state).some(text => text.includes(SHARED)), 'published note stays public');
  assert.equal(imported.state.tick, state.tick, 'bundle tick and state tick agree');
  assert.equal(bundle.tick, state.tick);
});

test('state and plugin params roundtrip unchanged and detached', () => {
  const state = worldWithNotes();
  const params = json(PARAMS);
  const bundle = exportProjectBundle(state, params);
  assert.notEqual(bundle.studioState, state, 'export copies the state');
  assert.notEqual(bundle.pluginParams, params, 'export copies the plugin params');
  assert.notEqual(importProjectBundle(bundle).pluginParams,bundle.pluginParams,'import detaches the backup');

  const imported = importProjectBundle(json(bundle));
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.state, state, 'state is unchanged by the roundtrip');
  assert.deepEqual(imported.pluginParams, params, 'plugin params are unchanged by the roundtrip');
  assert.notEqual(imported.state, state, 'restored state is a detached copy');
  assert.notEqual(imported.pluginParams, params, 'restored params are a detached copy');

  const stateSnapshot = json(state);
  const paramsSnapshot = json(params);
  imported.state.tick = 99;
  imported.state.actors.venti.life.log.push({ tick: 1, text: '改过的备份手记' });
  imported.state.scenes.windblume_plaza.occupants.length = 0;
  imported.pluginParams.core_compositor.vignetteStrength = 0;
  imported.pluginParams.ext_wardrobe.layers.push('base');
  assert.deepEqual(state, stateSnapshot, 'editing the restore leaves the original state alone');
  assert.deepEqual(params, paramsSnapshot, 'editing the restore leaves the original params alone');
});

test('an unrelated work publishes no private life note through playbackManifest', () => {
  const state = worldWithNotes();
  const imported = importProjectBundle(json(exportProjectBundle(state, PARAMS)));
  assert.equal(imported.ok, true);
  assert.ok(JSON.stringify(imported.state).includes(QUIET), 'the backup really holds the quiet note');

  const board = makeBoard('旅人：风把灰尘吹过石板路。\n远处有人在调弦。', {
    style: 'film', sceneId: 'windblume_plaza',
  });
  const before = json(board);
  const { work, urls } = playbackManifest(board, () => ['/assets/风车广场.png', '', '']);
  assert.deepEqual(board, before, 'building the manifest leaves the board alone');
  assert.deepEqual(urls, ['/assets/风车广场.png'], 'only the referenced media is published');
  const published = JSON.stringify(work);
  assert.ok(!published.includes(QUIET), 'the quiet note is absent from the unrelated manifest');
  assert.ok(!published.includes(SHARED), 'a published trace is not part of this work either');
  assert.deepEqual(work.shots.map(shot => shot.caption), ['风把灰尘吹过石板路。', '远处有人在调弦。']);

  const settled = settleTurn({ mode: 'story' }, {}, { turn: 1 }, {
    story: () => ({ state: { step: 1 }, text: '守夜人：街灯还亮着。' }),
  });
  assert.equal(settled.ok, true, settled.code);
  const turnManifest = playbackManifest(settled.board, () => ['', '', '']);
  assert.ok(!JSON.stringify(turnManifest.work).includes(QUIET), 'a fresh story turn never carries the note');
  assert.deepEqual(turnManifest.work.shots.map(shot => shot.caption), ['街灯还亮着。']);
});
