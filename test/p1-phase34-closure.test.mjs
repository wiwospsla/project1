// test/p1-phase34-closure.test.mjs - Phase 3/4 closure checks:
// 1. plugin_host slot swap/disable effect + legacy renderer_outputs fallback.
// 2. Multi-kind pack (oc_pack, board_pack) zip roundtrip via real filesystem + privacy rejection.
// 3. puppet_uv Y-flip math, puppet_stage import, and static_whitelist entry.
// 4. render_output_routes vendorBundles disk loading and interactive fallback script embedding.
// Line width <= 140 columns.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  bindSlot,
  disableSlotProvider,
  negotiateSlot,
} from '../src/core/plugin_host.mjs';
import {
  PACK_CURRENT_MANIFEST_VERSION,
  PACK_KIND_BOARD,
  PACK_KIND_LIFE,
  PACK_KIND_OC,
  PACK_KIND_PRIVATE_FULL,
  PACK_KIND_PUBLIC_WORK,
  PACK_KIND_STORY,
  PACK_KIND_STYLE,
  PACK_MANIFEST_SCHEMA,
  PACK_VERSION,
  buildPackEntries,
  migratePackManifest,
  packToZip,
  unpackZip,
} from '../src/core/backup_pack.mjs';
import { FILM_EXPORT_SCHEMA } from '../src/core/film_export.mjs';
import { PUBLIC_EXPORT_SCHEMA } from '../src/core/full_backup.mjs';
import { uvToImagePoint, uvTrianglesToImagePoints } from '../src/core/puppet_uv.mjs';
import { composeSceneData, renderOutputWithFallback } from '../src/core/renderer_outputs.mjs';
import {
  handleRenderOutputRoute,
  loadVendorBundlesFromDisk,
} from '../src/ui/routes/render_output_routes.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const FFLATE_PATH = join(ROOT, 'src/ui/static/vendor/fflate/fflate.min.js');

function loadFflateForTest() {
  const code = readFileSync(FFLATE_PATH, 'utf8');
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint16Array,
    Int32Array,
    Date,
    Math,
    Array,
    Object,
    Error,
    String,
    Number,
    ArrayBuffer,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'fflate.min.js' });
  return mod.exports;
}

const fflate = loadFflateForTest();
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function makeSampleManifest() {
  return {
    schema: FILM_EXPORT_SCHEMA,
    format: 'html_offline',
    title: 'Phase34 Closure Film',
    credit: 'test',
    endText: '完',
    aspect: '16/9',
    width: 1280,
    height: 720,
    aspectPresetId: '16:9-720',
    exportedAt: '2026-01-01T00:00:00.000Z',
    mode: 'shots',
    style: 'vn',
    titleDuration: 1,
    endDuration: 1,
    contentDuration: 2,
    duration: 4,
    hasAudio: false,
    audioPolicy: 'silent',
    shots: [
      {
        id: 0,
        end: 2,
        duration: 2,
        refs: [-1, -1, -1],
        sound: -1,
        wait: false,
        speaker: '旅行者',
        caption: '测试闭环台词',
        camera: 'medium',
        transition: 'fade',
        motion: 'none',
        subtitleMode: 'fade',
      },
    ],
  };
}

test('plugin_host slot bind/disable takes effect and legacy interactive fallback stays alive', () => {
  const baseState = {};
  const initial = negotiateSlot(baseState, { capability: 'graph.render' });
  assert.equal(initial.ok, true);
  assert.equal(initial.providerId, 'cytoscape');

  const bound = bindSlot(baseState, { capability: 'graph.render', providerId: 'graph_svg' });
  assert.equal(bound.ok, true);
  assert.equal(bound.unchanged, false);
  const afterBind = negotiateSlot(bound.state, { capability: 'graph.render' });
  assert.equal(afterBind.ok, true);
  assert.equal(afterBind.providerId, 'graph_svg');

  const disabled = disableSlotProvider(bound.state, {
    capability: 'graph.render',
    providerId: 'graph_svg',
  });
  assert.equal(disabled.ok, true);
  const afterDisable = negotiateSlot(disabled.state, { capability: 'graph.render' });
  assert.equal(afterDisable.ok, false);
  assert.equal(afterDisable.code, 'PLUGIN_DISABLED');
  assert.equal(afterDisable.providerId, 'graph_svg');

  const sceneData = composeSceneData({ manifest: makeSampleManifest(), puppet: null, studioRev: 1 });
  const fallbackRes = renderOutputWithFallback(sceneData, {
    rendererId: 'storyboard',
    embedded: [],
    vendorBundles: {},
    options: { forceThrow: 'simulated_failure' },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.fellBack, true);
  assert.equal(fallbackRes.rendererId, 'interactive');
  assert.match(fallbackRes.html, /<!doctype html>/i);
});

test('multi-kind pack (oc_pack and board_pack) roundtrip via real fs and reject private entries', () => {
  const exportDir = mkdtempSync(join(tmpdir(), 'p1-pack-export-'));
  const importDir = mkdtempSync(join(tmpdir(), 'p1-pack-import-'));
  try {
    const cases = [
      {
        kind: PACK_KIND_OC,
        sourceSchema: 'p1.oc_core_capsule.v1',
        filename: 'sample.p1oc',
        entries: [
          {
            path: 'oc/hero.json',
            bytes: Buffer.from(JSON.stringify({ name: '安柏', role: 'scout' }), 'utf8'),
          },
          {
            path: 'assets/avatar.png',
            bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]),
          },
        ],
      },
      {
        kind: PACK_KIND_BOARD,
        sourceSchema: 'p1.live_stage_ui.v1',
        filename: 'sample.p1board',
        entries: [
          {
            path: 'board/layout.json',
            bytes: Buffer.from(JSON.stringify({ title: '风花节', lanes: 3 }), 'utf8'),
          },
        ],
      },
    ];

    for (const c of cases) {
      const built = buildPackEntries(
        { kind: c.kind, createdAt: '2026-01-01T00:00:00.000Z', sourceSchema: c.sourceSchema },
        c.entries,
      );
      assert.equal(built.ok, true, built.error);

      const packed = packToZip(
        fflate,
        { kind: c.kind, createdAt: '2026-01-01T00:00:00.000Z', sourceSchema: c.sourceSchema },
        c.entries,
      );
      assert.equal(packed.ok, true, packed.error);

      const zipPath = join(exportDir, c.filename);
      writeFileSync(zipPath, packed.bytes);

      const diskBytes = readFileSync(zipPath);
      const unpacked = unpackZip(fflate, diskBytes, { expectedKind: c.kind });
      assert.equal(unpacked.ok, true, unpacked.error);
      assert.equal(unpacked.entries.length, c.entries.length);

      for (const entry of unpacked.entries) {
        const destPath = join(importDir, c.kind, ...entry.relPath.split('/'));
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, entry.bytes);
      }

      for (const orig of c.entries) {
        const expectedPath = `entries/${orig.path}`;
        const extracted = unpacked.entries.find((e) => e.path === expectedPath);
        assert.ok(extracted, `missing ${expectedPath}`);
        const importedBytes = readFileSync(join(importDir, c.kind, ...orig.path.split('/')));
        assert.deepEqual(Buffer.from(importedBytes), orig.bytes);
        assert.equal(sha256(importedBytes), sha256(orig.bytes));
      }
    }

    const rejected = buildPackEntries(
      {
        kind: PACK_KIND_PUBLIC_WORK,
        createdAt: '2026-01-01T00:00:00.000Z',
        sourceSchema: PUBLIC_EXPORT_SCHEMA,
      },
      [{ path: 'entries/db/secret', bytes: Buffer.from('nope', 'utf8') }],
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'FORBIDDEN_PUBLIC_ENTRY');
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    rmSync(importDir, { recursive: true, force: true });
  }
});

test('puppet_uv flips V axis and puppet_stage plus static_whitelist are wired cleanly', () => {
  assert.deepEqual(uvToImagePoint(0, 0, 100, 50), { x: 0, y: 50 });
  assert.deepEqual(uvToImagePoint(0, 1, 100, 50), { x: 0, y: 0 });
  assert.deepEqual(uvToImagePoint(1, 0, 100, 50), { x: 100, y: 50 });
  assert.deepEqual(uvToImagePoint(1, 1, 100, 50), { x: 100, y: 0 });

  const tris = uvTrianglesToImagePoints([0, 0, 1, 0, 0, 1], [0, 1, 2], 100, 50);
  assert.equal(tris.length, 1);
  assert.deepEqual(tris[0], {
    s0: { x: 0, y: 50 },
    s1: { x: 100, y: 50 },
    s2: { x: 0, y: 0 },
  });

  const stageSrc = readFileSync(join(ROOT, 'src/ui/static/puppet_stage.js'), 'utf8');
  const q = String.fromCharCode(39);
  const expectedImport = ['fr', 'om ', q, '/core/puppet_uv.mjs', q].join('');
  assert.ok(stageSrc.includes(expectedImport));
  assert.ok(stageSrc.includes('uvToImagePoint('));
  assert.ok(!stageSrc.includes('uvs[2 * i0 + 1] * ih'));
  assert.ok(!stageSrc.includes('uvs[2 * i1 + 1] * ih'));
  assert.ok(!stageSrc.includes('uvs[2 * i2 + 1] * ih'));

  assert.equal(STATIC_ASSETS.has('/core/puppet_uv.mjs'), true);
  assert.deepEqual(STATIC_ASSETS.get('/core/puppet_uv.mjs'), [
    '../../core/puppet_uv.mjs',
    'application/javascript',
  ]);
});

test('render_output_routes loads vendorBundles from disk and embeds scripts on fallback', async () => {
  const routeSrc = readFileSync(join(ROOT, 'src/ui/routes/render_output_routes.mjs'), 'utf8');
  assert.ok(!routeSrc.includes('vendorBundles: {}'));
  assert.ok(routeSrc.includes('loadVendorBundlesFromDisk'));

  const bundle = loadVendorBundlesFromDisk();
  assert.ok(typeof bundle.animeJs === 'string' && bundle.animeJs.length > 1000);
  assert.ok(typeof bundle.vttJs === 'string' && bundle.vttJs.length > 1000);
  assert.ok(typeof bundle.animeLicense === 'string' && bundle.animeLicense.includes('MIT'));
  assert.ok(typeof bundle.vttLicense === 'string' && bundle.vttLicense.includes('Apache'));

  const makeCtx = (payload) => {
    const out = { status: 0, data: null };
    return {
      out,
      ctx: {
        studioRev: 1,
        readBody: async () => payload,
        sendJson: (_res, status, data) => {
          out.status = status;
          out.data = data;
        },
      },
    };
  };

  const theatreCall = makeCtx({ rendererId: 'theatre', manifest: makeSampleManifest() });
  const handledTheatre = await handleRenderOutputRoute({
    method: 'POST',
    pathname: '/api/director/render-output',
    request: {},
    response: {},
    ctx: theatreCall.ctx,
  });
  assert.equal(handledTheatre, true);
  assert.equal(theatreCall.out.status, 200);
  assert.equal(theatreCall.out.data.ok, true);
  if (theatreCall.out.data.fellBack) {
    assert.equal(theatreCall.out.data.rendererId, 'interactive');
    assert.ok(theatreCall.out.data.html.includes('vtt.js'));
    assert.ok(theatreCall.out.data.html.includes('anime'));
  }

  const forcedFallback = makeCtx({
    rendererId: 'theatre',
    manifest: makeSampleManifest(),
    options: { forceThrow: 'verify_vendor_embed' },
  });
  await handleRenderOutputRoute({
    method: 'POST',
    pathname: '/api/director/render-output',
    request: {},
    response: {},
    ctx: forcedFallback.ctx,
  });
  assert.equal(forcedFallback.out.status, 200);
  assert.equal(forcedFallback.out.data.ok, true);
  assert.equal(forcedFallback.out.data.fellBack, true);
  assert.equal(forcedFallback.out.data.rendererId, 'interactive');
  assert.ok(forcedFallback.out.data.html.includes(bundle.vttJs.slice(0, 40)));
  assert.ok(forcedFallback.out.data.html.includes(bundle.animeJs.slice(0, 40)));
});

test('life/style/story pack kinds roundtrip via real fs and stay byte-identical', () => {
  const exportDir = mkdtempSync(join(tmpdir(), 'p1-pack-lss-export-'));
  const importDir = mkdtempSync(join(tmpdir(), 'p1-pack-lss-import-'));
  try {
    const cases = [
      {
        kind: PACK_KIND_LIFE,
        sourceSchema: 'p1.txt_draft.v1',
        filename: 'sample.p1life',
        entries: [
          {
            path: 'life/draft_day1.json',
            bytes: Buffer.from(JSON.stringify({ title: '蒙德晨间手记', mood: '安宁', note: '风起地散步' }), 'utf8'),
          },
        ],
      },
      {
        kind: PACK_KIND_STYLE,
        sourceSchema: 'p1.style_pack.v1',
        filename: 'sample.p1style',
        entries: [
          {
            path: 'style/prose_gentle.json',
            bytes: Buffer.from(JSON.stringify({ name: '温润日常文风', tone: '轻盈', sample: '风吹过蒲公英' }), 'utf8'),
          },
        ],
      },
      {
        kind: PACK_KIND_STORY,
        sourceSchema: 'p1.story_cube.v1',
        filename: 'sample.p1story',
        entries: [
          {
            path: 'story/cube_festival.json',
            bytes: Buffer.from(JSON.stringify({ title: '风花节序幕', beats: ['集市', '广场', '尾声'] }), 'utf8'),
          },
        ],
      },
    ];

    for (const c of cases) {
      const built = buildPackEntries(
        { kind: c.kind, createdAt: '2026-01-01T00:00:00.000Z', sourceSchema: c.sourceSchema },
        c.entries,
      );
      assert.equal(built.ok, true, built.error);

      const packed = packToZip(
        fflate,
        { kind: c.kind, createdAt: '2026-01-01T00:00:00.000Z', sourceSchema: c.sourceSchema },
        c.entries,
      );
      assert.equal(packed.ok, true, packed.error);

      const zipPath = join(exportDir, c.filename);
      writeFileSync(zipPath, packed.bytes);

      const diskBytes = readFileSync(zipPath);
      const unpacked = unpackZip(fflate, diskBytes, { expectedKind: c.kind });
      assert.equal(unpacked.ok, true, unpacked.error);
      assert.equal(unpacked.entries.length, c.entries.length);

      for (const entry of unpacked.entries) {
        const destPath = join(importDir, c.kind, ...entry.relPath.split('/'));
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, entry.bytes);
      }

      for (const orig of c.entries) {
        const expectedPath = `entries/${orig.path}`;
        const extracted = unpacked.entries.find((e) => e.path === expectedPath);
        assert.ok(extracted, `missing ${expectedPath}`);
        const importedBytes = readFileSync(join(importDir, c.kind, ...orig.path.split('/')));
        assert.deepEqual(Buffer.from(importedBytes), orig.bytes);
        assert.equal(sha256(importedBytes), sha256(orig.bytes));
      }
    }
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    rmSync(importDir, { recursive: true, force: true });
  }
});

test('migratePackManifest preserves legacy v1 fields verbatim and rejects unsupported versions', () => {
  const legacyPublic = {
    schema: PACK_MANIFEST_SCHEMA,
    kind: PACK_KIND_PUBLIC_WORK,
    packVersion: PACK_VERSION,
    sourceSchema: PUBLIC_EXPORT_SCHEMA,
    createdAt: '2025-12-01T08:00:00.000Z',
    generator: 'p1 0.9',
    entryCount: 1,
    entries: [{ path: 'entries/work.json', bytes: 12, sha256: 'a'.repeat(64) }],
    customNote: '保留旧版备注字段',
    customMeta: { author: '琴', flags: ['legacy', 'keep'] },
    legacyCount: 7,
  };

  const migratedPub = migratePackManifest(legacyPublic);
  assert.equal(migratedPub.ok, true);
  assert.equal(migratedPub.migrated, true);
  assert.equal(migratedPub.fromVersion, '1.0.0');
  assert.equal(migratedPub.toVersion, PACK_CURRENT_MANIFEST_VERSION);
  assert.equal(migratedPub.manifest.version, PACK_CURRENT_MANIFEST_VERSION);
  for (const [k, v] of Object.entries(legacyPublic)) {
    assert.deepEqual(migratedPub.manifest[k], v, `lost or altered field ${k}`);
  }

  const legacyPrivate = {
    kind: PACK_KIND_PRIVATE_FULL,
    packVersion: PACK_VERSION,
    createdAt: '2025-11-15T12:30:00.000Z',
    extraTag: '私有全量旧档',
    extraNested: { snapshotId: 'snap_001', keep: true },
  };
  const migratedPriv = migratePackManifest(legacyPrivate);
  assert.equal(migratedPriv.ok, true);
  assert.equal(migratedPriv.migrated, true);
  assert.equal(migratedPriv.manifest.version, PACK_CURRENT_MANIFEST_VERSION);
  for (const [k, v] of Object.entries(legacyPrivate)) {
    assert.deepEqual(migratedPriv.manifest[k], v, `lost or altered private field ${k}`);
  }

  const futureMajor = migratePackManifest({ ...legacyPublic, version: '9.0.0' });
  assert.equal(futureMajor.ok, false);
  assert.equal(futureMajor.code, 'UNSUPPORTED_PACK_VERSION');

  const futureMinor = migratePackManifest({ ...legacyPublic, version: '1.9.0' });
  assert.equal(futureMinor.ok, false);
  assert.equal(futureMinor.code, 'UNSUPPORTED_PACK_VERSION');
});

test('plugin_host graph.render swaps back from graph_svg to cytoscape idempotently', () => {
  const baseState = {};
  const toSvg = bindSlot(baseState, { capability: 'graph.render', providerId: 'graph_svg' });
  assert.equal(toSvg.ok, true);
  assert.equal(toSvg.unchanged, false);
  const svgCheck = negotiateSlot(toSvg.state, { capability: 'graph.render' });
  assert.equal(svgCheck.ok, true);
  assert.equal(svgCheck.providerId, 'graph_svg');

  const backToCy = bindSlot(toSvg.state, { capability: 'graph.render', providerId: 'cytoscape' });
  assert.equal(backToCy.ok, true);
  assert.equal(backToCy.unchanged, false);
  const cyCheck = negotiateSlot(backToCy.state, { capability: 'graph.render' });
  assert.equal(cyCheck.ok, true);
  assert.equal(cyCheck.providerId, 'cytoscape');

  const repeatCy = bindSlot(backToCy.state, { capability: 'graph.render', providerId: 'cytoscape' });
  assert.equal(repeatCy.ok, true);
  assert.equal(repeatCy.unchanged, true);
});
