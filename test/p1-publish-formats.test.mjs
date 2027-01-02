import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeBoard } from '../src/core/direction.mjs';
import { buildPublicFilmManifest } from '../src/core/film_export.mjs';
import { handleRenderOutputRoute } from '../src/ui/routes/render_output_routes.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = /\r?\n/;

function createFakeCtx() {
  const kv = new Map([['unified_studio_state', { studioRev: 7 }]]);
  const writes = [];
  let txCount = 0;
  return {
    kv,
    writes,
    getTxCount: () => txCount,
    getKv: (key, fallback = null) => (kv.has(key) ? structuredClone(kv.get(key)) : fallback),
    setKv: (key, val) => {
      writes.push(key);
      kv.set(key, structuredClone(val));
    },
    transaction: (fn) => {
      txCount += 1;
      return fn();
    },
    readBody: async (req) => req._body ?? {},
    sendJson: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
      return res;
    },
  };
}

function buildSampleManifest() {
  const board = makeBoard('旅人（挥手）：风起于青萍。[等待]\n海风吹过港口的灯塔。', {
    style: 'film',
    sceneId: 'scene_harbor',
    actorId: 'actor_traveler',
  });
  const resolver = (s) => [
    s.sceneId ? '/assets/bg_harbor.png' : '',
    s.actorId ? '/assets/actor_traveler.png' : '',
    '',
  ];
  const { manifest } = buildPublicFilmManifest(board, {
    title: '多形态发布测试片',
    credit: '测试夹具',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: resolver,
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return manifest;
}

async function callRoute(ctx, body, { method = 'POST', pathname = '/api/director/render-output' } = {}) {
  const request = { _body: body };
  const response = { status: 0, payload: null };
  const handled = await handleRenderOutputRoute({ method, pathname, request, response, ctx });
  return { handled, response };
}

test('render-output route renders all four formats read-only without KV writes', async () => {
  const ctx = createFakeCtx();
  const manifest = buildSampleManifest();
  const htmlById = new Map();

  for (const rendererId of ['theatre', 'storyboard', 'comic', 'interactive']) {
    const { handled, response } = await callRoute(ctx, { rendererId, manifest, embedded: [] });
    assert.equal(handled, true, `expected route to handle ${rendererId}`);
    assert.equal(response.status, 200, `expected 200 for ${rendererId}: ${JSON.stringify(response.payload)}`);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.requested, rendererId);
    assert.equal(typeof response.payload.fellBack, 'boolean');
    assert.equal(typeof response.payload.html, 'string');
    assert.ok(response.payload.html.length > 0, `expected non-empty html for ${rendererId}`);
    assert.ok(response.payload.artifact?.filename, `expected artifact filename for ${rendererId}`);
    htmlById.set(rendererId, response.payload.html);
  }

  assert.notEqual(
    htmlById.get('theatre'),
    htmlById.get('storyboard'),
    'theatre html must differ from storyboard html',
  );
  assert.equal(ctx.writes.length, 0, 'render-output must be strictly read-only');
  assert.equal(ctx.getTxCount(), 0, 'render-output must never run transactions');
});

test('render-output route validates unknown rendererId, missing manifest, and unrelated path', async () => {
  const ctx = createFakeCtx();
  const manifest = buildSampleManifest();

  const unrelated = await callRoute(ctx, {}, { pathname: '/api/other' });
  assert.equal(unrelated.handled, false);

  const badRenderer = await callRoute(ctx, { rendererId: 'unknown_fmt', manifest });
  assert.equal(badRenderer.handled, true);
  assert.equal(badRenderer.response.status, 400);
  assert.equal(badRenderer.response.payload.ok, false);
  assert.equal(badRenderer.response.payload.code, 'UNKNOWN_RENDERER');

  const missingManifest = await callRoute(ctx, { rendererId: 'storyboard' });
  assert.equal(missingManifest.handled, true);
  assert.equal(missingManifest.response.status, 400);
  assert.equal(missingManifest.response.payload.ok, false);

  const badManifest = await callRoute(ctx, { rendererId: 'comic', manifest: {} });
  assert.equal(badManifest.handled, true);
  assert.equal(badManifest.response.status, 400);
  assert.equal(badManifest.response.payload.ok, false);

  assert.equal(ctx.writes.length, 0);
});

test('UI wiring and whitelist include publish-format and renderer_outputs', () => {
  assert.ok(STATIC_ASSETS.has('/core/renderer_outputs.mjs'));
  assert.deepEqual(STATIC_ASSETS.get('/core/renderer_outputs.mjs'), [
    '../../core/renderer_outputs.mjs',
    'application/javascript',
  ]);

  const html = readFileSync(resolve(ROOT, 'src/ui/static/director.html'), 'utf8');
  assert.match(html, /id="publish-format"/);
  for (const val of ['interactive', 'storyboard', 'comic', 'theatre']) {
    assert.match(html, new RegExp(`<option value="${val}">`), `missing option value="${val}"`);
  }

  const js = readFileSync(resolve(ROOT, 'src/ui/static/director.js'), 'utf8');
  assert.ok(js.includes("'/core/renderer_outputs.mjs'"));
  assert.ok(js.includes('renderOutput'));
  assert.ok(js.includes("'/api/director/render-output'"));
  assert.ok(js.includes('publish-format'));
});

test('architecture constraints: server line limit and <=140 column width on touched lines', () => {
  const serverText = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  const serverLines = serverText.split(LINE_SPLIT);
  assert.ok(serverLines.length <= 1250, `server has ${serverLines.length} lines (>1250)`);

  const strictFiles = [
    'src/ui/routes/render_output_routes.mjs',
    'test/p1-publish-formats.test.mjs',
  ];
  for (const rel of strictFiles) {
    const lines = readFileSync(resolve(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }

  const whitelistLines = readFileSync(resolve(ROOT, 'src/ui/static_whitelist.mjs'), 'utf8').split(LINE_SPLIT);
  whitelistLines.forEach((line, idx) => {
    if (line.includes('renderer_outputs')) {
      assert.ok(line.length <= 140, `static_whitelist.mjs:${idx + 1} exceeds 140 cols (${line.length})`);
    }
  });

  const htmlLines = readFileSync(resolve(ROOT, 'src/ui/static/director.html'), 'utf8').split(LINE_SPLIT);
  htmlLines.forEach((line, idx) => {
    if (line.includes('publish-format') || line.includes('option value=')) {
      assert.ok(line.length <= 140, `director.html:${idx + 1} exceeds 140 cols (${line.length})`);
    }
  });

  // Note: director.js contains pre-existing long lines outside this task's scope.
  // Verify every line touched for publish-format / renderer_outputs / render-output stays <= 140 cols.
  const jsLines = readFileSync(resolve(ROOT, 'src/ui/static/director.js'), 'utf8').split(LINE_SPLIT);
  jsLines.forEach((line, idx) => {
    if (
      line.includes('publish-format')
      || line.includes('renderer_outputs')
      || line.includes('render-output')
      || line.includes('renderOutput')
    ) {
      assert.ok(line.length <= 140, `director.js:${idx + 1} exceeds 140 cols (${line.length})`);
    }
  });
});

test('mondstadt_rpg_server exports createMondstadtRpgServer cleanly', async () => {
  const mod = await import('../src/ui/mondstadt_rpg_server.mjs');
  assert.equal(typeof mod.createMondstadtRpgServer, 'function');
});
