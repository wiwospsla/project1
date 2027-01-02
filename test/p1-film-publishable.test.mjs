import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import {
  makeBoard,
  buildTimelineFromShots,
  editTimeline,
  timelineDuration,
} from '../src/core/direction.mjs';
import {
  FILM_EXPORT_SCHEMA,
  FILM_EXPORT_FORMAT,
  FILM_ASPECT_PRESETS,
  preflightFilmExport,
  buildPublicFilmManifest,
  renderOfflineFilmHtml,
  sanitizeExportFilename,
  isAllowedLocalAssetUrl,
} from '../src/core/film_export.mjs';
import { loadDefaultVendorBundlesNode } from '../src/infrastructure/film_vendor_loader.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const DEFAULT_VENDOR_OPTS = { loadVendorBundles: loadDefaultVendorBundlesNode };

const TINY_PNG_DATA_URL = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_WAV_DATA_URL = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

test('silent sequential board exports honest offline HTML film package with strict public allowlist', () => {
  const board = makeBoard('旅人（挥手）：风起于青萍。[等待]\n海风吹过港口的灯塔。', {
    style: 'film',
    sceneId: 'scene_harbor',
    actorId: 'actor_traveler',
  });
  board.privateNote = '作者私有备注';
  board.dbPath = 'C:\\secret\\db.sqlite';
  board.shots[0].statementId = 'stmt_private_99';
  board.shots[0].locked = true;
  const before = structuredClone(board);

  const resolver = s => [
    s.sceneId ? '/assets/bg_harbor.png' : '',
    s.actorId ? '/assets/actor_traveler.png' : '',
    '',
  ];

  const pf = preflightFilmExport(board, {
    title: '港风测试片',
    credit: '原创测试夹具',
    aspectPresetId: '16:9-1080',
    includeTitleCard: true,
    includeEndCard: true,
    resolveShotMedia: resolver,
  });

  assert.equal(pf.ok, true);
  assert.equal(pf.mode, 'shots');
  assert.equal(pf.format, FILM_EXPORT_FORMAT);
  assert.equal(pf.hasAudio, false);
  assert.equal(pf.audioPolicy, 'silent');
  assert.equal(pf.imageCount, 2);
  assert.equal(pf.audioCount, 0);
  assert.ok(pf.warnings.some(w => w.code === 'SILENT_EXPORT'));
  assert.ok(pf.warnings.some(w => w.code === 'INTERACTIVE_WAIT_PRESERVED'));
  assert.equal(pf.duration, Math.round((pf.titleDuration + pf.contentDuration + pf.endDuration) * 1000) / 1000);

  const { manifest, urls } = buildPublicFilmManifest(board, {
    title: '港风测试片',
    credit: '原创测试夹具',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });

  assert.deepEqual(board, before, 'export must never mutate source board');
  assert.equal(manifest.schema, FILM_EXPORT_SCHEMA);
  assert.equal(manifest.format, 'html_offline');
  assert.equal(manifest.hasAudio, false);
  assert.equal(manifest.audioPolicy, 'silent');
  assert.equal(urls.length, 2);

  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(
    serialized,
    /作者私有备注|db\.sqlite|stmt_private_99|scene_harbor|actor_traveler|"locked"|"shotId"|"actorId"|"sceneId"|"assetRef"/,
  );

  assert.equal(pf.formatLabel, '独立离线 HTML 影像作品');
  assert.doesNotMatch(pf.formatLabel, /ffmpeg|MP4|伪装/i);

  const html = renderOfflineFilmHtml(manifest, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.match(html, /Content-Security-Policy.*default-src 'none'/);
  assert.match(html, /独立离线 HTML 影像作品/);
  assert.match(html, /静音版本/);
  assert.doesNotMatch(html, /ffmpeg|非 MP4 视频文件|伪装为 MP4/i);
  assert.match(html, /开源许可声明 \(OSS Licenses\)/);
  assert.match(html, /anime\.js 5\.1\.0/);
  assert.match(html, /271ec6787976305647d63cb4d406a8b3ca4fe447/);
  assert.match(html, /9df840054841d06180fd6c745210647316baaef08b63b066497c38c4590defd2/);
  assert.match(html, /d80378fa00a06bdcc6ed858653ac699cf28ac308/);
  assert.match(html, /mozilla\/vtt\.js/);
  assert.match(html, /42ca104e8845bfc4485e8579d62cac6feaa00de9/);
  assert.match(html, /71d142bfd4757ba43cca64d2846b59628751d04e6140f68984cd51f39179b1fb/);
  assert.match(html, /8a501172badf48e9b22305d2e70b2246450add04/);
  assert.match(html, /v0\.12\.1 built on 03-12-2015/);
  assert.match(html, /Copyright \(c\) 2025 Julian Garnier/);
  assert.match(html, /Apache License/);
  assert.match(html, /WEBVTT/);
  assert.match(html, /\\u003cv 旅人\\u003e风起于青萍。/);
  // Ensure zero external network URLs outside the static OSS license <pre> blocks.
  const withoutLicensePre = html.replace(/<details class="oss-licenses"[\s\S]*?<\/details>/, '');
  const withoutVttLicenseComment = withoutLicensePre.replace(/\/\* vtt\.js[^*]*\*\//, '');
  assert.doesNotMatch(withoutVttLicenseComment, /<(script|link|img|audio|video|iframe|source)[^>]+(?:src|href)=["']https?:\/\//i);
  assert.doesNotMatch(withoutVttLicenseComment, /fetch\(["']https?:\/\//i);
  assert.doesNotMatch(html, /作者私有备注|stmt_private_99|scene_harbor|actor_traveler/);

  // Repeat export produces identical deterministic payload and never overwrites source.
  const html2 = renderOfflineFilmHtml(manifest, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.equal(html, html2);
  assert.deepEqual(board, before);
});

test('multitrack timeline export preserves overlaps, timing, and authorized local audio only', () => {
  const board = makeBoard('甲：第一幕。\n乙：第二幕。', {
    style: 'vn',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  let tl = buildTimelineFromShots(board);
  const addedAudio = editTimeline(tl, {
    type: 'addClipFromShot',
    shotId: 'shot-1',
    trackId: 'trk-audio',
    start: 0,
    duration: 3,
    assetRef: 'local_bgm_user',
    snap: false,
  }, board.shots);
  assert.equal(addedAudio.ok, true);
  tl = addedAudio.timeline;
  const tlBoard = { ...board, timeline: tl };
  const before = structuredClone(tlBoard);

  const resolver = (clip, kind) => {
    if (kind === 'background' && clip.assetRef === 'sc1') return '/assets/bg_1.png';
    if (kind === 'portrait' && clip.assetRef === 'ac1') return '/assets/ac_1.png';
    if (kind === 'audio' && clip.assetRef === 'local_bgm_user') return '/assets/user_own.wav';
    return '';
  };

  const { manifest, urls } = buildPublicFilmManifest(tlBoard, {
    title: '多轨测试片',
    aspectPresetId: '9:16-1080',
    includeTitleCard: false,
    includeEndCard: true,
    resolveTimelineAsset: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });

  assert.deepEqual(tlBoard, before);
  assert.equal(manifest.mode, 'timeline');
  assert.equal(manifest.aspect, '9/16');
  assert.equal(manifest.width, 1080);
  assert.equal(manifest.height, 1920);
  assert.equal(manifest.titleDuration, 0);
  assert.equal(manifest.contentDuration, timelineDuration(tl));
  assert.equal(manifest.hasAudio, true);
  assert.equal(manifest.audioPolicy, 'user_local_only');
  assert.equal(urls.length, 3);
  assert.doesNotMatch(JSON.stringify(manifest), /local_bgm_user|shot-1|"assetRef"|"sc1"|"ac1"/);

  const html = renderOfflineFilmHtml(manifest, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_WAV_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.match(html, /含已授权本地配乐/);
  assert.match(html, /id="mute"/);
});

test('missing local assets and external URLs produce actionable preflight errors and block export', () => {
  const board = makeBoard('甲：缺素材测试。', {
    style: 'vn',
    sceneId: 'missing_bg',
    actorId: 'ext_actor',
  });
  const pf = preflightFilmExport(board, {
    title: '缺失测试',
    resolveShotMedia: () => ['', 'https://cdn.example.com/illegal.png', ''],
  });
  assert.equal(pf.ok, false);
  assert.equal(pf.missingAssets.length, 2);
  assert.equal(pf.missingAssets[0].reason, 'MISSING_LOCAL_ASSET');
  assert.match(pf.missingAssets[0].actionHint, /第 1 镜/);
  assert.equal(pf.missingAssets[1].reason, 'UNSUPPORTED_OR_EXTERNAL_URL');
  assert.throws(() => buildPublicFilmManifest(board, {
    resolveShotMedia: () => ['', 'https://cdn.example.com/illegal.png', ''],
  }), err => err.code === 'MISSING_ASSET');

  assert.equal(isAllowedLocalAssetUrl('https://evil.example/a.png'), false);
  assert.equal(isAllowedLocalAssetUrl('//evil.example/a.png'), false);
  assert.equal(isAllowedLocalAssetUrl('/assets/../secret.png'), false);
  assert.equal(isAllowedLocalAssetUrl('/assets/ok_1.png'), true);
  assert.equal(isAllowedLocalAssetUrl(TINY_PNG_DATA_URL), true);
});

test('privacy guard rejects sensitive paths or credentials inside public caption or credit', () => {
  const board = makeBoard('甲：正常台词。', { style: 'vn' });
  assert.throws(() => buildPublicFilmManifest(board, {
    title: '隐私拦截测试',
    credit: 'C:\\Users\\admin\\secret\\db.sqlite',
    resolveShotMedia: () => ['', '', ''],
  }), err => err.code === 'PRIVACY_GUARD_BLOCKED');

  assert.throws(() => buildPublicFilmManifest(board, {
    title: '隐私拦截测试2',
    credit: 'sk-1234567890abcdefghijklmnop',
    resolveShotMedia: () => ['', '', ''],
  }), err => err.code === 'PRIVACY_GUARD_BLOCKED');
});

test('filename sanitization and aspect presets are valid; invalid embedded assets are rejected', () => {
  assert.equal(sanitizeExportFilename('  我的作品:/?*<>  ', 'html'), '我的作品______.html');
  assert.equal(sanitizeExportFilename('', 'html'), '演出成品.html');
  assert.ok(FILM_ASPECT_PRESETS.length >= 4);
  for (const p of FILM_ASPECT_PRESETS) {
    assert.ok(p.width > 0 && p.height > 0);
  }
  const board = makeBoard('甲：单镜。', { style: 'vn' });
  const { manifest } = buildPublicFilmManifest(board, { resolveShotMedia: () => ['', '', ''] });
  assert.throws(() => renderOfflineFilmHtml(manifest, ['https://cdn.example.com/a.png']), err => err.code === 'INVALID_EMBEDDED_ASSET');
});

test('director HTML/JS/CSS and server static route wire publish dialog cleanly', () => {
  const html = readFileSync('src/ui/static/director.html', 'utf8');
  const js = readFileSync('src/ui/static/director.js', 'utf8');
  const css = readFileSync('src/ui/static/director.css', 'utf8');
  const srv = readFileSync('src/ui/mondstadt_rpg_server.mjs', 'utf8');
  const routes = readFileSync('src/ui/page_routes.mjs', 'utf8');
  const scope = readFileSync('src/ui/page_scope.mjs', 'utf8');

  assert.match(html, /id="share"[^>]*>发布离线作品</);
  assert.match(html, /id="publish-dialog"/);
  assert.match(html, /id="publish-aspect"/);
  assert.match(html, /id="publish-confirm-rights"/);
  assert.match(html, /id="publish-abort"/);
  assert.match(html, /id="publish-preview-open"/);
  assert.match(html, /id="publish-return-edit"/);
  assert.match(html, /独立离线 HTML 影像作品/);
  assert.doesNotMatch(html, /ffmpeg|MP4|伪装为 MP4/i);

  assert.match(js, new RegExp('fro' + "m '/core/film_export\\.mjs'"));
  assert.match(js, /new AbortController\(\)/);
  assert.match(js, /EXPORT_TIMEOUT/);
  assert.match(js, /locateMissingAsset/);
  assert.match(js, /openPublishDialog/);
  assert.match(js, /loadVendorBundlesBrowser/);
  assert.match(css, /#publish-dialog/);
  assert.equal(STATIC_ASSETS.has('/core/film_export.mjs'), true);
  assert.equal(STATIC_ASSETS.has('/vendor/animejs/anime.umd.min.js'), true);
  assert.equal(STATIC_ASSETS.has('/vendor/vttjs/vtt.min.js'), true);
  assert.match(srv, new RegExp("fro" + "m '\\./page_routes\\.mjs'"));
  assert.match(srv, /handlePageRoute\(/);
  assert.match(routes, /LEGACY_ROUTE_ALIASES\.has\(pathname\)/);
  assert.match(scope, /\['\/storymap',\s*'\/story-map'\]/);
  assert.match(scope, /\['\/starmap',\s*'\/story-map'\]/);
  assert.match(srv, /PRAGMA journal_size_limit = 8388608;/);
});

test('vendored OSS routes, root landing vs studioCat routing, /storymap & /starmap aliases, and temp DB WAL limit', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { createMondstadtRpgServer } = await import('../src/ui/mondstadt_rpg_server.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'p1-oss-closure-test-'));
  const dbPath = join(dir, 'db.sqlite');
  const app = createMondstadtRpgServer({
    configPath: join(dir, 'config/app.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'data/user.json'),
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  // Root '/' serves start_here landing; '/?studioCat=play' serves workbench.
  const homeRes = await fetch(`${base}/`, { signal: AbortSignal.timeout(10000) });
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /序幕工作室/);
  assert.match(homeHtml, /待一会儿/);
  assert.match(homeHtml, /建个人物/);
  assert.match(homeHtml, /做一段戏/);

  const wbRes = await fetch(`${base}/?studioCat=play`, { signal: AbortSignal.timeout(10000) });
  assert.equal(wbRes.status, 200);
  const wbHtml = await wbRes.text();
  assert.match(wbHtml, /oc_gallery\.js/);

  // /storymap and /starmap redirect to dedicated /story-map route, rejecting unsafe returnTo.
  for (const alias of ['/storymap', '/starmap']) {
    const r = await fetch(`${base}${alias}?workId=w1&returnTo=${encodeURIComponent('https://evil.example')}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(r.status, 302);
    const loc = r.headers.get('location') || '';
    const u = new URL(loc, base);
    assert.equal(u.pathname, '/story-map', alias);
    assert.equal(u.searchParams.get('workId'), 'w1', alias);
    assert.equal(u.searchParams.get('returnTo'), null, alias);
    assert.doesNotMatch(loc, /evil\.example/);
  }

  // Vendored OSS assets serve locally with HTTP 200.
  for (const url of [
    '/vendor/animejs/anime.umd.min.js',
    '/vendor/animejs/LICENSE.md',
    '/vendor/vttjs/vtt.min.js',
    '/vendor/vttjs/LICENSE',
  ]) {
    const r = await fetch(`${base}${url}`, { signal: AbortSignal.timeout(10000) });
    assert.equal(r.status, 200, url);
    const text = await r.text();
    assert.ok(text.length > 500, `${url} should be non-empty`);
  }

  // Temp SQLite DB integrity check.
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  const ic = ro.prepare('PRAGMA integrity_check').get();
  ro.close();
  assert.equal(ic.integrity_check, 'ok');
});
