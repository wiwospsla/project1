import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';
import { buildPublicFilmManifest } from '../src/core/film_export.mjs';
import { createRigFromTwoImages } from '../src/core/puppet_rig.mjs';
import {
  composeSceneData,
  listOutputRenderers,
  listRegisteredRenderers,
  registerOutputRenderer,
  renderOutput,
  renderOutputWithFallback,
} from '../src/core/renderer_outputs.mjs';
import {
  THEATRE_ENGINE,
  THEATRE_RENDERER_ID,
  buildTheatreState,
  evaluateTheatreFrames,
  registerTheatreRenderer,
  theatreEngineInfo,
} from '../src/core/theatre_renderer.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = /\r?\n/;
const TINY_PNG = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeManifest(lines = 5) {
  const sampleLines = [
    '旅人（低声）：雾从海上漫过来了。',
    '灯塔的光柱缓缓扫过堤岸。',
    '旧木船在浪尖上轻颤。',
    '远处的钟声敲响了三下。',
    '一切又归于沉静。',
  ];
  const text = sampleLines.slice(0, lines).join('\n');
  const board = makeBoard(text, {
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
    title: 'Theatre 双渲染器测试片',
    credit: '测试夹具',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return { manifest, embedded: urls.map(() => TINY_PNG) };
}

function makeTimelineManifest() {
  const board = makeBoard('晨光。\n微风。\n启程。\n归途。', {
    style: 'film',
    sceneId: 'scene_room',
    actorId: 'actor_traveler',
  });
  const timeline = buildTimelineFromShots(board);
  const tlBoard = { ...board, timeline };
  const { manifest, urls } = buildPublicFilmManifest(tlBoard, {
    title: 'Theatre 时间线测试',
    aspectPresetId: '16:9-1080',
    resolveTimelineAsset: (_clip, kind) => {
      if (kind === 'background') return '/assets/bg_room.png';
      if (kind === 'portrait') return '/assets/actor_traveler.png';
      return '';
    },
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return { manifest, embedded: urls.map(() => TINY_PNG) };
}

function walkFiles(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      acc.push({ path: full, isDir: true });
      walkFiles(full, acc);
    } else {
      acc.push({ path: full, isDir: false });
    }
  }
  return acc;
}

test('license compliance and strict exclusion of @theatre/studio', () => {
  const vendorDir = join(ROOT, 'src/core/vendor/theatre');
  const corePkgPath = join(vendorDir, 'node_modules/@theatre/core/package.json');
  const dvPkgPath = join(vendorDir, 'node_modules/@theatre/dataverse/package.json');
  const corePkg = JSON.parse(readFileSync(corePkgPath, 'utf8'));
  const dvPkg = JSON.parse(readFileSync(dvPkgPath, 'utf8'));
  assert.equal(corePkg.version, '0.7.2');
  assert.equal(corePkg.license, 'Apache-2.0');
  assert.equal(dvPkg.version, '0.7.2');
  assert.equal(dvPkg.license, 'Apache-2.0');

  const coreLic = readFileSync(join(vendorDir, 'node_modules/@theatre/core/LICENSE'), 'utf8');
  const dvLic = readFileSync(join(vendorDir, 'node_modules/@theatre/dataverse/LICENSE'), 'utf8');
  assert.match(coreLic, /Apache License/);
  assert.match(dvLic, /Apache License/);

  const noticesPath = join(ROOT, 'src/ui/static/vendor/THIRD_PARTY_NOTICES.md');
  const notices = readFileSync(noticesPath, 'utf8');
  assert.match(notices, /@theatre\/core/);
  assert.match(notices, /@theatre\/dataverse/);
  assert.match(notices, /AGPL/);

  const entries = walkFiles(vendorDir);
  for (const entry of entries) {
    const lower = entry.path.toLowerCase().replace(/\\/g, '/');
    assert.ok(!lower.includes('@theatre/studio'), `forbidden studio path: ${entry.path}`);
    assert.ok(!lower.includes('/studio/'), `forbidden studio dir: ${entry.path}`);
    assert.ok(!lower.endsWith('studio.js'), `forbidden studio file: ${entry.path}`);
  }
  assert.equal(existsSync(join(vendorDir, 'node_modules/@theatre/studio')), false);
  assert.equal(existsSync(join(vendorDir, 'node_modules/lodash-es')), false);
  assert.equal(THEATRE_ENGINE.studioExcluded, true);
  assert.equal(THEATRE_ENGINE.license, 'Apache-2.0');
});

test('theatre engine evaluates bezier keyframes (non-linear progress and rising-falling tension)', () => {
  const info = theatreEngineInfo();
  assert.equal(info.available, true);
  assert.equal(info.name, '@theatre/core');
  assert.equal(info.version, '0.7.2');

  const { manifest } = makeManifest(5);
  const emptyState = buildTheatreState({ mode: 'shots', shots: [] });
  assert.equal(emptyState.definitionVersion, '0.4.0');
  assert.ok(emptyState.sheetsById.film.sequence.length >= 1);

  const frames = evaluateTheatreFrames(manifest);
  assert.equal(frames.length, manifest.shots.length);
  assert.ok(Math.abs(frames[0].progress - 0) <= 1e-6);
  assert.ok(Math.abs(frames[frames.length - 1].progress - 1) <= 1e-6);
  assert.ok(Math.abs(frames[0].tension - 0) <= 1e-6);
  assert.ok(Math.abs(frames[frames.length - 1].tension - 0) <= 1e-6);

  const peakIdx = Math.floor((frames.length - 1) / 2);
  for (let i = 1; i <= peakIdx; i += 1) {
    assert.ok(frames[i].tension >= frames[i - 1].tension, `tension should rise at ${i}`);
  }
  for (let i = peakIdx + 1; i < frames.length; i += 1) {
    assert.ok(frames[i].tension <= frames[i - 1].tension, `tension should fall at ${i}`);
  }
  assert.ok(frames[peakIdx].tension > 0.5, 'peak tension should be clearly above 0.5');

  const totalT = frames[frames.length - 1].time;
  let nonLinearFound = false;
  for (let i = 1; i < frames.length - 1; i += 1) {
    const linear = frames[i].time / totalT;
    if (Math.abs(frames[i].progress - linear) > 1e-3) {
      nonLinearFound = true;
    }
  }
  assert.equal(nonLinearFound, true, 'bezier easing must differ from pure linear interpolation');

  const tl = makeTimelineManifest();
  const tlFrames = evaluateTheatreFrames(tl.manifest);
  assert.equal(tlFrames.length, tl.manifest.clips.length);
});

test('registerTheatreRenderer registers cleanly and rejects duplicate id', () => {
  const before = listRegisteredRenderers();
  if (!before.includes(THEATRE_RENDERER_ID)) {
    registerTheatreRenderer();
  }
  const ids = listRegisteredRenderers();
  assert.deepEqual(ids.slice(0, 4), ['interactive', 'storyboard', 'comic', 'portrait']);
  assert.ok(ids.includes('theatre'));

  const list = listOutputRenderers();
  const meta = list.find((r) => r.id === 'theatre');
  assert.ok(meta);
  assert.equal(meta.license, 'Apache-2.0');
  assert.equal(meta.legacy, false);
  assert.equal(meta.artifact, 'html_offline');
  assert.deepEqual(meta.needs, ['manifest']);

  assert.throws(() => registerTheatreRenderer(), /RENDERER_ALREADY_REGISTERED:theatre/);
});

test('same sceneData yields genuinely different html for theatre vs storyboard', () => {
  if (!listRegisteredRenderers().includes(THEATRE_RENDERER_ID)) {
    registerTheatreRenderer();
  }
  const { manifest, embedded } = makeManifest(5);
  const puppet = createRigFromTwoImages({
    puppetId: 'hero_p',
    baseRef: '/img/b.png',
    topRef: '/img/t.png',
    baseSize: { width: 100, height: 100 },
    topSize: { width: 80, height: 80 },
  });
  const sceneData = composeSceneData({ manifest, puppet, studioRev: 9 });
  const sceneSnap = structuredClone(sceneData);
  const manifestSnap = structuredClone(manifest);

  const th = renderOutput(sceneData, { rendererId: 'theatre', embedded });
  const sb = renderOutput(sceneData, { rendererId: 'storyboard', embedded });
  assert.equal(th.ok, true);
  assert.equal(sb.ok, true);
  assert.notEqual(th.html, sb.html);
  assert.match(th.html, /data-p1-form="theatre-keyframe"/);
  assert.match(sb.html, /data-p1-form="storyboard"/);
  assert.notDeepEqual(th.summary, sb.summary);
  assert.equal(th.summary.form, 'theatre-keyframe');
  assert.equal(th.summary.license, 'Apache-2.0');

  const frames = evaluateTheatreFrames(manifest);
  const mid = frames[1];
  assert.ok(th.html.includes(String(mid.progress)), 'theatre html must embed evaluated progress value');
  assert.ok(th.html.includes(String(mid.tension)), 'theatre html must embed evaluated tension value');

  // Read-only guarantee: sceneData, manifest, studioRev unchanged.
  assert.deepEqual(sceneData, sceneSnap);
  assert.deepEqual(manifest, manifestSnap);
  assert.equal(sceneData.studioRev, 9);
});

test('renderOutputWithFallback falls back to interactive when theatre or custom renderer fails', () => {
  if (!listRegisteredRenderers().includes(THEATRE_RENDERER_ID)) {
    registerTheatreRenderer();
  }
  const { manifest, embedded } = makeManifest(3);
  const sceneNoManifest = composeSceneData({ manifest: null, studioRev: 4 });
  const miss = renderOutput(sceneNoManifest, { rendererId: 'theatre' });
  assert.equal(miss.ok, false);
  assert.equal(miss.code, 'RENDERER_INPUT_MISSING');

  const sceneData = composeSceneData({ manifest, studioRev: 6 });
  const fbThrow = renderOutputWithFallback(sceneData, {
    rendererId: 'theatre',
    embedded,
    options: { forceThrow: 'theatre crash' },
  });
  assert.equal(fbThrow.ok, true);
  assert.equal(fbThrow.requested, 'theatre');
  assert.equal(fbThrow.rendererId, 'interactive');
  assert.equal(fbThrow.fellBack, true);
  assert.ok(fbThrow.html.length > 100);
  assert.match(fbThrow.reason, /theatre crash/);

  const boomId = 'boom_test_r';
  if (!listRegisteredRenderers().includes(boomId)) {
    registerOutputRenderer(
      boomId,
      { label: 'Boom', artifact: 'html_offline', needs: ['manifest'], legacy: false, license: 'MIT' },
      () => {
        throw new Error('custom renderer exploded');
      },
    );
  }
  const fbCustom = renderOutputWithFallback(sceneData, { rendererId: boomId, embedded });
  assert.equal(fbCustom.ok, true);
  assert.equal(fbCustom.requested, boomId);
  assert.equal(fbCustom.rendererId, 'interactive');
  assert.equal(fbCustom.fellBack, true);
  assert.ok(fbCustom.html.length > 100);
  assert.match(fbCustom.reason, /custom renderer exploded/);
});

test('line width <= 140 and browser-safe modules have zero node: imports or requires', () => {
  const widthFiles = [
    'src/core/renderer_outputs.mjs',
    'src/core/theatre_renderer.mjs',
    'test/p1-theatre-renderer.test.mjs',
  ];
  for (const rel of widthFiles) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    for (let i = 0; i < lines.length; i += 1) {
      assert.ok(lines[i].length <= 140, `${rel}:${i + 1} exceeds 140 cols (${lines[i].length})`);
    }
  }

  const browserSafeFiles = [
    'src/core/renderer_outputs.mjs',
    'src/core/renderer_delegate.mjs',
    'src/core/theatre_renderer.mjs',
  ];
  for (const rel of browserSafeFiles) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `${rel} must not import node:*`);
    assert.doesNotMatch(src, /require\s*\(/, `${rel} must not call require()`);
  }
});
