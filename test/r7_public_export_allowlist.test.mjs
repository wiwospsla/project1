import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBoard, buildTimelineFromShots } from '../src/core/direction.mjs';
import {
  PUBLIC_FILM_ALLOWED_KEYS,
  PUBLIC_FILM_SHOT_ALLOWED_KEYS,
  PUBLIC_FILM_TRACK_ALLOWED_KEYS,
  PUBLIC_FILM_CLIP_ALLOWED_KEYS,
  filterPublicFilmManifest,
  buildPublicFilmManifest,
  renderOfflineFilmHtml,
} from '../src/core/film_export.mjs';
import { loadDefaultVendorBundlesNode } from '../src/infrastructure/film_vendor_loader.mjs';

const DEFAULT_VENDOR_OPTS = { loadVendorBundles: loadDefaultVendorBundlesNode };
const TINY_PNG_DATA_URL = 'data:image/png;base64,' +
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('filterPublicFilmManifest drops undeclared top-level and nested keys and returns count only', () => {
  const board = makeBoard('旅人：海风很轻。\n旁白：灯塔亮了。', {
    style: 'film',
    sceneId: 'sc_harbor',
    actorId: 'ac_traveler',
  });
  const { manifest, droppedKeyCount } = buildPublicFilmManifest(board, {
    title: '白名单测试片',
    credit: '公开署名',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: () => ['/assets/bg.png', '/assets/ac.png', ''],
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(droppedKeyCount, 0);

  const original = structuredClone(manifest);
  const polluted = structuredClone(manifest);
  polluted.brandNewInternalField = 'should_not_export_top';
  polluted.experimentalFlag = { nested: 'hidden_value' };
  polluted.shots[0].futurePrivateMeta = 'should_not_export_shot';
  polluted.shots[1].authorMoodTrace = 'should_not_export_shot_2';

  const filtered = filterPublicFilmManifest(polluted);
  assert.equal(filtered.droppedKeyCount, 4);
  assert.deepEqual(filtered.manifest, original);
  assert.equal('brandNewInternalField' in filtered.manifest, false);
  assert.equal('experimentalFlag' in filtered.manifest, false);
  assert.equal('futurePrivateMeta' in filtered.manifest.shots[0], false);
  assert.equal('authorMoodTrace' in filtered.manifest.shots[1], false);
  assert.doesNotMatch(JSON.stringify(filtered), /should_not_export|hidden_value|brandNewInternalField|futurePrivateMeta/);

  const html = renderOfflineFilmHtml(polluted, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.doesNotMatch(html, /brandNewInternalField|experimentalFlag|futurePrivateMeta|authorMoodTrace|should_not_export|hidden_value/);
  assert.match(html, /白名单测试片/);
  assert.match(html, /海风很轻。/);
});

test('filterPublicFilmManifest strips undeclared nested keys in timeline tracks and clips', () => {
  const board = makeBoard('甲：第一句。\n乙：第二句。', {
    style: 'vn',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  const tl = buildTimelineFromShots(board);
  const tlBoard = { ...board, timeline: tl };
  const { manifest, droppedKeyCount } = buildPublicFilmManifest(tlBoard, {
    title: '多轨白名单测试',
    resolveTimelineAsset: (_clip, kind) => (kind === 'background' ? '/assets/bg.png' : '/assets/ac.png'),
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(droppedKeyCount, 0);

  const original = structuredClone(manifest);
  const polluted = structuredClone(manifest);
  polluted.internalRevisionTag = 'rev_999';
  polluted.tracks[0].editorOnlyColor = '#ff00ff';
  polluted.clips[0].internalOriginHash = 'hash_xyz';

  const filtered = filterPublicFilmManifest(polluted);
  assert.equal(filtered.droppedKeyCount, 3);
  assert.deepEqual(filtered.manifest, original);
  assert.equal('editorOnlyColor' in filtered.manifest.tracks[0], false);
  assert.equal('internalOriginHash' in filtered.manifest.clips[0], false);

  const html = renderOfflineFilmHtml(polluted, [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL], DEFAULT_VENDOR_OPTS);
  assert.doesNotMatch(html, /internalRevisionTag|editorOnlyColor|internalOriginHash|rev_999|hash_xyz/);
  assert.match(html, /多轨白名单测试/);
});

test('declared allowlist keys remain intact and existing export values do not change', () => {
  const board = makeBoard('甲：旧作导出不变。', {
    style: 'vn',
    sceneId: 'sc1',
    actorId: 'ac1',
  });
  const { manifest } = buildPublicFilmManifest(board, {
    title: '既有字段保留验证',
    credit: '测试署名',
    endText: '终',
    aspectPresetId: '4:3-1440',
    resolveShotMedia: () => ['/assets/bg.png', '/assets/ac.png', ''],
    exportedAt: '2027-02-03T04:05:06.000Z',
  });
  const topAllowed = new Set(PUBLIC_FILM_ALLOWED_KEYS);
  const shotAllowed = new Set(PUBLIC_FILM_SHOT_ALLOWED_KEYS);
  const trackAllowed = new Set(PUBLIC_FILM_TRACK_ALLOWED_KEYS);
  const clipAllowed = new Set(PUBLIC_FILM_CLIP_ALLOWED_KEYS);

  for (const k of Object.keys(manifest)) {
    assert.ok(topAllowed.has(k), `unexpected top-level key: ${k}`);
  }
  for (const s of manifest.shots) {
    for (const k of Object.keys(s)) {
      assert.ok(shotAllowed.has(k), `unexpected shot key: ${k}`);
    }
  }
  assert.ok(trackAllowed.has('id') && trackAllowed.has('kind') && trackAllowed.has('order'));
  assert.ok(clipAllowed.has('id') && clipAllowed.has('trackId') && clipAllowed.has('kind'));

  assert.equal(manifest.title, '既有字段保留验证');
  assert.equal(manifest.credit, '测试署名');
  assert.equal(manifest.endText, '终');
  assert.equal(manifest.aspect, '4/3');
  assert.equal(manifest.width, 1440);
  assert.equal(manifest.height, 1080);
  assert.equal(manifest.exportedAt, '2027-02-03T04:05:06.000Z');
  assert.equal(manifest.shots[0].speaker, '甲');
  assert.equal(manifest.shots[0].caption, '旧作导出不变。');
});

test('blacklist and sensitive value scan remain active as second defense layer', () => {
  const board = makeBoard('甲：正常台词。', { style: 'vn' });
  const { manifest } = buildPublicFilmManifest(board, {
    title: '双层防线测试',
    resolveShotMedia: () => ['', '', ''],
  });

  // 1) sk- secret inside an allowed public field must still be rejected by buildPublicFilmManifest.
  assert.throws(() => buildPublicFilmManifest(board, {
    title: '泄露测试',
    credit: 'sk-1234567890abcdefghijklmnop',
    resolveShotMedia: () => ['', '', ''],
  }), err => err.code === 'PRIVACY_GUARD_BLOCKED');

  // 2) sk- secret inside an allowed public field must still be rejected by renderOfflineFilmHtml.
  const secretAllowed = structuredClone(manifest);
  secretAllowed.credit = 'sk-abcdefghijklmnopqrstuvwxyz';
  assert.throws(
    () => renderOfflineFilmHtml(secretAllowed, [], DEFAULT_VENDOR_OPTS),
    err => err.code === 'PRIVACY_GUARD_BLOCKED',
  );

  // 3) Forbidden internal key on input must still be rejected by renderOfflineFilmHtml.
  const forbiddenKeyInput = structuredClone(manifest);
  forbiddenKeyInput.apiKey = 'not_allowed';
  assert.throws(
    () => renderOfflineFilmHtml(forbiddenKeyInput, [], DEFAULT_VENDOR_OPTS),
    err => err.code === 'PRIVACY_GUARD_BLOCKED',
  );

  // 4) sk- secret tucked inside an undeclared extra field must still be rejected by renderOfflineFilmHtml.
  const secretExtra = structuredClone(manifest);
  secretExtra.undeclaredDebugPayload = 'sk-9876543210zyxwvutsrqponmlk';
  assert.throws(
    () => renderOfflineFilmHtml(secretExtra, [], DEFAULT_VENDOR_OPTS),
    err => err.code === 'PRIVACY_GUARD_BLOCKED',
  );
});
