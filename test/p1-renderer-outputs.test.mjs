import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';
import { buildPublicFilmManifest } from '../src/core/film_export.mjs';
import { createRigFromTwoImages } from '../src/core/puppet_rig.mjs';
import {
  RENDERER_OUTPUT_SCHEMA,
  OUTPUT_RENDERER_IDS,
  listRenderers,
  listOutputRenderers,
  composeSceneData,
  renderOutput,
  renderOutputWithFallback,
} from '../src/core/renderer_delegate.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = /\r?\n/;
const TINY_PNG = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeSampleManifest() {
  const board = makeBoard('旅人（挥手）：风起于青萍。\n海风吹过港口的灯塔。', {
    style: 'film',
    sceneId: 'scene_harbor',
    actorId: 'actor_traveler',
  });
  const resolver = (s) => [
    s.sceneId ? '/assets/bg_harbor.png' : '',
    s.actorId ? '/assets/actor_traveler.png' : '',
    '',
  ];
  const { manifest, urls } = buildPublicFilmManifest(board, {
    title: '多形态测试片',
    credit: '测试夹具',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return { manifest, embedded: urls.map(() => TINY_PNG) };
}

function makeTimelineManifest() {
  const board = makeBoard('晨光落在窗台。\n旅人缓缓起身。', {
    style: 'film',
    sceneId: 'scene_room',
    actorId: 'actor_traveler',
  });
  const timeline = buildTimelineFromShots(board);
  const tlBoard = { ...board, timeline };
  const { manifest, urls } = buildPublicFilmManifest(tlBoard, {
    title: '时间线分镜测试',
    aspectPresetId: '16:9-1080',
    resolveTimelineAsset: (clip, kind) => {
      if (kind === 'background') return '/assets/bg_room.png';
      if (kind === 'portrait') return '/assets/actor_traveler.png';
      return '';
    },
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return { manifest, embedded: urls.map(() => TINY_PNG) };
}

function makeSamplePuppet() {
  return createRigFromTwoImages({
    puppetId: 'hero_portrait',
    baseRef: '/img/base.png',
    topRef: '/img/top.png',
    baseSize: { width: 200, height: 260 },
    topSize: { width: 160, height: 220 },
  });
}

test('metadata re-exported cleanly from renderer_delegate', () => {
  assert.equal(RENDERER_OUTPUT_SCHEMA, 'p1.renderer_output.v1');
  assert.deepEqual(OUTPUT_RENDERER_IDS, ['interactive', 'storyboard', 'comic', 'portrait']);
  const outs = listOutputRenderers();
  assert.equal(outs.length, 4);
  const legacyItems = outs.filter((r) => r.legacy);
  assert.equal(legacyItems.length, 1);
  assert.equal(legacyItems[0].id, 'interactive');
  for (const r of outs) {
    assert.equal(r.license, 'MIT(项目自有)');
    assert.ok(Array.isArray(r.needs) && r.needs.length > 0);
  }
  const coreRenderers = listRenderers();
  assert.deepEqual(coreRenderers[0].outputForms, OUTPUT_RENDERER_IDS);
});

test('same sceneData yields genuinely distinct artifacts across all four renderers', () => {
  const { manifest, embedded } = makeSampleManifest();
  const puppet = makeSamplePuppet();
  const sceneData = composeSceneData({ manifest, puppet, studioRev: 7 });
  assert.equal(sceneData.schema, 'p1.scene_data.v2');
  assert.deepEqual(sceneData.missing, []);

  const inter = renderOutput(sceneData, { rendererId: 'interactive', embedded });
  const story = renderOutput(sceneData, { rendererId: 'storyboard', embedded });
  const comic = renderOutput(sceneData, { rendererId: 'comic', embedded });
  const port = renderOutput(sceneData, { rendererId: 'portrait', embedded });

  for (const res of [inter, story, comic, port]) {
    assert.equal(res.ok, true, `${res.rendererId} should succeed`);
    assert.equal(res.artifact.kind, 'html_offline');
    assert.equal(res.artifact.mime, 'text/html');
    assert.ok(res.html.length > 100);
    assert.ok(res.summary.bytes > 0);
  }

  assert.match(inter.html, /独立离线 HTML 影像作品/);
  assert.match(story.html, /data-p1-form="storyboard"/);
  assert.match(story.html, /AUTOPLAY/);
  assert.equal(story.summary.autoplay, true);
  assert.equal(typeof story.summary.shots, 'number');

  assert.match(comic.html, /data-p1-form="comic"/);
  assert.equal(comic.summary.autoplay, false);
  assert.equal(typeof comic.summary.panels, 'number');
  assert.doesNotMatch(comic.html, /setTimeout|setInterval/);
  assert.notEqual(story.html, comic.html);

  assert.match(port.html, /data-p1-form="portrait"/);
  assert.equal(port.summary.degraded, true);
  assert.equal(port.summary.rigby2dEmbedded, false);
  assert.ok(port.summary.bones > 0);
});

test('storyboard and comic support timeline mode manifests', () => {
  const { manifest, embedded } = makeTimelineManifest();
  const sceneData = composeSceneData({ manifest, studioRev: 2 });
  const story = renderOutput(sceneData, { rendererId: 'storyboard', embedded });
  const comic = renderOutput(sceneData, { rendererId: 'comic', embedded });
  assert.equal(story.ok, true);
  assert.equal(comic.ok, true);
  assert.equal(story.summary.mode, 'timeline');
  assert.equal(comic.summary.mode, 'timeline');
  assert.match(story.html, /data-p1-form="storyboard"/);
  assert.match(comic.html, /data-p1-form="comic"/);
});

test('portrait embeds inline rigby2d module script when sources provided', () => {
  const puppet = makeSamplePuppet();
  const sceneData = composeSceneData({ puppet, studioRev: 3 });
  const fakeSources = {
    'math.js': 'export const add = (a, b) => a + b;',
    'draw.js': "import { add } from './math.js'; export const sum = add(1, 2);",
  };
  const port = renderOutput(sceneData, { rendererId: 'portrait', rigby2dSources: fakeSources });
  assert.equal(port.ok, true);
  assert.equal(port.summary.degraded, false);
  assert.equal(port.summary.rigby2dEmbedded, true);
  assert.match(port.html, /<script type="module">/);
  assert.match(port.html, /data-p1-degraded="false"/);
});

test('renderOutputWithFallback recovers to interactive when renderer fails or misses input', () => {
  const { manifest, embedded } = makeSampleManifest();
  const sceneNoPuppet = composeSceneData({ manifest, puppet: null, studioRev: 5 });
  assert.deepEqual(sceneNoPuppet.missing, ['puppet']);

  const missingRes = renderOutput(sceneNoPuppet, { rendererId: 'portrait', embedded });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.code, 'RENDERER_INPUT_MISSING');
  assert.deepEqual(missingRes.missing, ['puppet']);

  const fbMissing = renderOutputWithFallback(sceneNoPuppet, { rendererId: 'portrait', embedded });
  assert.equal(fbMissing.ok, true);
  assert.equal(fbMissing.requested, 'portrait');
  assert.equal(fbMissing.rendererId, 'interactive');
  assert.equal(fbMissing.fellBack, true);
  assert.match(fbMissing.html, /独立离线 HTML 影像作品/);

  const fbThrow = renderOutputWithFallback(sceneNoPuppet, {
    rendererId: 'storyboard',
    embedded,
    options: { forceThrow: 'simulated crash' },
  });
  assert.equal(fbThrow.ok, true);
  assert.equal(fbThrow.fellBack, true);
  assert.equal(fbThrow.rendererId, 'interactive');
  assert.match(fbThrow.reason, /simulated crash/);
});

test('render outputs are pure and never mutate caller inputs or studioRev', () => {
  const { manifest, embedded } = makeSampleManifest();
  const puppet = makeSamplePuppet();
  const manifestSnap = structuredClone(manifest);
  const puppetSnap = structuredClone(puppet);
  const sceneData = composeSceneData({ manifest, puppet, studioRev: 11 });
  const sceneSnap = structuredClone(sceneData);

  manifest.title = 'MUTATED_CALLER';
  assert.equal(sceneData.manifest.title, manifestSnap.title);

  for (const id of OUTPUT_RENDERER_IDS) {
    const res = renderOutput(sceneData, { rendererId: id, embedded });
    assert.equal(res.ok, true);
  }
  assert.deepEqual(sceneData, sceneSnap);
  assert.equal(sceneData.studioRev, 11);
  assert.deepEqual(puppet, puppetSnap);
});

test('invalid rendererId and sceneData return structured errors without throwing', () => {
  const { manifest } = makeSampleManifest();
  const sceneData = composeSceneData({ manifest });
  const badId = renderOutput(sceneData, { rendererId: 'nope' });
  assert.equal(badId.ok, false);
  assert.equal(badId.code, 'UNKNOWN_RENDERER');

  const badScene = renderOutput(null, { rendererId: 'storyboard' });
  assert.equal(badScene.ok, false);
  assert.equal(badScene.code, 'INVALID_SCENE_DATA');

  const fbAllBad = renderOutputWithFallback(null, { rendererId: 'comic' });
  assert.equal(fbAllBad.ok, false);
  assert.equal(fbAllBad.code, 'ALL_RENDERERS_FAILED');
});

test('all touched files stay within 140 columns per line', () => {
  const files = [
    'src/core/renderer_outputs.mjs',
    'src/core/renderer_delegate.mjs',
    'test/p1-renderer-outputs.test.mjs',
  ];
  for (const rel of files) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    for (let i = 0; i < lines.length; i += 1) {
      assert.ok(lines[i].length <= 140, `${rel}:${i + 1} exceeds 140 cols (${lines[i].length})`);
    }
  }
});
