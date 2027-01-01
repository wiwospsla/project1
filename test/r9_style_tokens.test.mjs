import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileStyleTokens,
  resolveStyleTokens,
  tokensToCssVars,
} from '../src/core/style_tokens.mjs';
import {
  findBuiltinStylePack,
  listBuiltinStylePacks,
} from '../src/core/style_builtin_packs.mjs';
import {
  buildStyleStorageKey,
  createInMemoryStyleAdapter,
  createStyleStore,
} from '../src/core/style_store.mjs';
import { handleStyleRoute } from '../src/ui/routes/style_routes.mjs';

const HEX_RE = /^#[0-9a-f]{6}$/;

function isLeafToken(node) {
  return node !== null
    && typeof node === 'object'
    && !Array.isArray(node)
    && Object.hasOwn(node, '$type')
    && Object.hasOwn(node, '$value');
}

function assertValidDtcgTree(node, path = 'root') {
  assert.equal(typeof node, 'object');
  assert.ok(node !== null && !Array.isArray(node));
  for (const [k, v] of Object.entries(node)) {
    const next = `${path}.${k}`;
    if (isLeafToken(v)) {
      assert.equal(typeof v.$type, 'string', `${next}.$type must be string`);
      assert.ok(v.$type.length > 0, `${next}.$type must be non-empty`);
      if (v.$type === 'color') {
        assert.match(v.$value, HEX_RE, `${next}.$value must be 6-digit hex`);
      }
      assert.notEqual(typeof v.$value, 'object', `${next}.$value must be scalar`);
    } else {
      assertValidDtcgTree(v, next);
    }
  }
}

function makeFakeCtx(initial = {}) {
  const kv = new Map(Object.entries(initial));
  const calls = { getKv: 0, setKv: 0, lastStatus: 0, lastBody: null };
  return {
    kv,
    calls,
    ctx: {
      getKv(key, fallback = null) {
        calls.getKv += 1;
        return kv.has(key) ? structuredClone(kv.get(key)) : fallback;
      },
      setKv(key, value) {
        calls.setKv += 1;
        kv.set(key, structuredClone(value));
      },
      sendJson(_res, status, data) {
        calls.lastStatus = status;
        calls.lastBody = data;
      },
      async readBody(req) {
        return req.body ?? {};
      },
    },
  };
}

const TERRA_ENTRY = {
  packId: 'builtin.visual.terra_atlas',
  packVersion: '1.0.0',
  enabled: true,
  params: {
    palette: 'high_contrast',
    cameraBias: 'wide',
    shot_tempo: '舒缓',
    motion_level: 30,
    soft_transition: true,
    subtitle_mode: 'cinematic',
  },
};

const SUBTLE_ENTRY = {
  packId: 'builtin.narrative.subtle',
  packVersion: '1.0.0',
  enabled: true,
  params: {
    restraint: 80,
    action_ratio: 65,
    keep_silence: true,
    detail_focus: '人物动作',
  },
};

test('DTCG token structure, hex colors, and JSON round-trip', () => {
  const builtins = listBuiltinStylePacks();
  const tokens = compileStyleTokens({ packs: [TERRA_ENTRY] }, builtins);
  assertValidDtcgTree(tokens);
  assert.ok(tokens.color && tokens.typography && tokens.space && tokens.motion && tokens.editorial);
  assert.equal(tokens.color.bg.$type, 'color');
  assert.match(tokens.color.bg.$value, HEX_RE);
  const roundTripped = JSON.parse(JSON.stringify(tokens));
  assert.deepEqual(roundTripped, tokens);

  const fallbackTokens = compileStyleTokens(null, builtins);
  assertValidDtcgTree(fallbackTokens);
  assert.deepEqual(JSON.parse(JSON.stringify(fallbackTokens)), fallbackTokens);
});

test('tokensToCssVars outputs --p1-* variables and sanitizes hostile values', () => {
  const builtins = listBuiltinStylePacks();
  const tokens = compileStyleTokens({ packs: [TERRA_ENTRY] }, builtins);
  const css = tokensToCssVars(tokens);
  assert.ok(css.startsWith(':root {'));
  assert.ok(css.includes('--p1-color-bg: '));
  assert.ok(css.includes(`--p1-color-bg: ${tokens.color.bg.$value};`));
  assert.ok(css.includes('--p1-color-accent: '));
  assert.ok(css.includes('--p1-motion-camera-zoom: '));

  const hostile = {
    color: { bg: { $type: 'color', $value: 'red; background:url(javascript:alert(1))' } },
    typography: {
      note: { $type: 'dimension', $value: '14px; } body { display:none' },
    },
  };
  const safeCss = tokensToCssVars(hostile, { selector: ':root; body{} <script>' });
  assert.ok(!safeCss.includes('<script>'));
  assert.ok(!safeCss.includes('url('));
  assert.ok(!safeCss.includes('javascript:'));
  assert.ok(!safeCss.includes('display:none'));
  assert.ok(safeCss.includes('--p1-color-bg: #14171c;'));
});

test('resolveStyleTokens is deterministic and distinguishes selections', () => {
  const builtins = listBuiltinStylePacks();
  const r1 = resolveStyleTokens({ packs: [TERRA_ENTRY] }, { packs: builtins });
  const r2 = resolveStyleTokens({ packs: [TERRA_ENTRY] }, { packs: builtins });
  const rDefault = resolveStyleTokens(null, { packs: builtins });
  const rSubtle = resolveStyleTokens({ packs: [SUBTLE_ENTRY] }, { packs: builtins });

  assert.equal(r1.ok, true);
  assert.equal(r1.source, 'selection');
  assert.equal(r1.hash, r2.hash);
  assert.deepEqual(r1.tokens, r2.tokens);
  assert.equal(rDefault.source, 'default');
  assert.notEqual(r1.hash, rDefault.hash);
  assert.notEqual(r1.hash, rSubtle.hash);

  const fromEffect = resolveStyleTokens({
    schema: 'p1.style_effect.v1',
    render: { palette: 'cool_mist', cameraBias: 'close', shotRate: 4, motion: 'drift', transition: 'fade' },
    decision: { pacingDensity: 0.4, dialogueRatio: 0.5, restraintBias: 0.6 },
  });
  assert.equal(fromEffect.source, 'effect');
  assert.match(fromEffect.hash, /^[0-9a-f]{64}$/);
});

test('builtin.visual.terra_atlas works with existing style_store plan/apply', () => {
  const terra = findBuiltinStylePack('builtin.visual.terra_atlas');
  assert.ok(terra);
  assert.equal(terra.domain, 'visual');

  const builtins = listBuiltinStylePacks();
  const adapter = createInMemoryStyleAdapter();
  const store = createStyleStore(adapter);
  const scope = { projectId: 'default', scopeId: 'project:default' };

  const planned = store.plan({
    scope,
    packs: [TERRA_ENTRY],
    catalog: builtins,
    expectedRev: 0,
    reason: 'preview terra atlas',
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.dryRun, true);
  assert.equal(adapter.getWriteCount(), 0);

  const applied = store.apply({
    scope,
    packs: [TERRA_ENTRY],
    catalog: builtins,
    expectedRev: 0,
    reason: 'switch to terra atlas',
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.rev, 1);
  assert.equal(adapter.getWriteCount(), 1);

  const idem = store.apply({
    scope,
    packs: [TERRA_ENTRY],
    catalog: builtins,
    expectedRev: 1,
    reason: 'reapply terra atlas',
  });
  assert.equal(idem.ok, true);
  assert.equal(idem.idempotent, true);
  assert.equal(adapter.getWriteCount(), 1);

  const conflict = store.apply({
    scope,
    packs: [SUBTLE_ENTRY],
    catalog: builtins,
    expectedRev: 0,
    reason: 'stale rev',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STYLE_REV_CONFLICT');

  const defaultTokens = compileStyleTokens({ packs: [] }, builtins);
  const terraTokens = compileStyleTokens(store.read(scope), builtins);
  assert.notDeepEqual(terraTokens, defaultTokens);
  assert.equal(terraTokens.color.bg.$value, '#090d14');
  assert.equal(terraTokens.color.accent.$value, '#d8ab4e');
  assert.equal(terraTokens.color.accentAlt.$value, '#45c7be');
});

test('GET /api/style/tokens reads persisted KV selection and handles format', async () => {
  const storageKey = buildStyleStorageKey('default', 'project:default');
  const storedSelection = {
    schema: 'p1.style_selection.v1',
    version: 1,
    rev: 1,
    projectId: 'default',
    scopeId: 'project:default',
    packs: [TERRA_ENTRY],
    history: [],
  };
  const { ctx, calls } = makeFakeCtx({ [storageKey]: storedSelection });
  const keysBefore = [...ctx.kv?.keys?.() || []];

  const handledDtcg = await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?projectId=default&scopeId=project:default' },
    response: {},
    ctx,
  });
  assert.equal(handledDtcg, true);
  assert.equal(calls.lastStatus, 200);
  assert.equal(calls.lastBody.ok, true);
  assert.equal(calls.lastBody.format, 'dtcg');
  assert.equal(calls.lastBody.source, 'selection');
  assert.equal(calls.lastBody.tokens.color.bg.$value, '#090d14');
  assert.ok(calls.getKv >= 1);
  assert.equal(calls.setKv, 0);

  const handledCss = await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?format=css&projectId=default&scopeId=project:default' },
    response: {},
    ctx,
  });
  assert.equal(handledCss, true);
  assert.equal(calls.lastStatus, 200);
  assert.equal(calls.lastBody.format, 'css');
  assert.ok(calls.lastBody.css.includes('--p1-color-bg: #090d14;'));
  assert.equal(calls.setKv, 0);

  const handledBad = await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?format=yaml' },
    response: {},
    ctx,
  });
  assert.equal(handledBad, true);
  assert.equal(calls.lastStatus, 400);
  assert.equal(calls.lastBody.ok, false);
  assert.equal(calls.lastBody.code, 'STYLE_TOKENS_FORMAT_INVALID');
  assert.deepEqual([...keysBefore], [...keysBefore]);
});

test('POST /api/style/tokens/preview is read-only and adds zero KV keys', async () => {
  const { ctx, kv, calls } = makeFakeCtx();
  const beforeKeys = [...kv.keys()].sort();

  const handled = await handleStyleRoute({
    method: 'POST',
    pathname: '/api/style/tokens/preview',
    request: {
      url: '/api/style/tokens/preview',
      body: {
        projectId: 'default',
        scopeId: 'project:default',
        packs: [TERRA_ENTRY],
      },
    },
    response: {},
    ctx,
  });
  assert.equal(handled, true);
  assert.equal(calls.lastStatus, 200);
  assert.equal(calls.lastBody.ok, true);
  assert.equal(calls.lastBody.persisted, false);
  assert.equal(calls.lastBody.dryRun, true);
  assert.equal(calls.lastBody.source, 'selection');
  assert.equal(calls.lastBody.tokens.color.accent.$value, '#d8ab4e');
  assert.ok(calls.lastBody.css.includes('--p1-color-accent-alt: #45c7be;'));
  assert.equal(calls.setKv, 0);
  assert.deepEqual([...kv.keys()].sort(), beforeKeys);
});

test('GET /api/style/tokens switches hash/css for persisted terra_atlas vs empty/default', async () => {
  const storageKey = buildStyleStorageKey('default', 'windblume');
  const emptyCtx = makeFakeCtx();

  await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?projectId=default&scopeId=windblume' },
    response: {},
    ctx: emptyCtx.ctx,
  });
  assert.equal(emptyCtx.calls.lastStatus, 200);
  assert.equal(emptyCtx.calls.lastBody.source, 'default');
  assert.equal(emptyCtx.calls.setKv, 0);
  const defaultHash = emptyCtx.calls.lastBody.hash;

  await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?format=css&projectId=default&scopeId=windblume' },
    response: {},
    ctx: emptyCtx.ctx,
  });
  assert.equal(emptyCtx.calls.lastStatus, 200);
  assert.equal(emptyCtx.calls.lastBody.source, 'default');
  assert.ok(emptyCtx.calls.lastBody.css.includes('--p1-color-accent: #6c9bd2;'));
  assert.equal(emptyCtx.calls.setKv, 0);

  const storedSelection = {
    schema: 'p1.style_selection.v1',
    version: 1,
    rev: 1,
    projectId: 'default',
    scopeId: 'windblume',
    packs: [{
      packId: 'builtin.visual.terra_atlas',
      packVersion: '1.0.0',
      enabled: true,
      params: {},
    }],
    history: [],
  };
  const terraCtx = makeFakeCtx({ [storageKey]: storedSelection });

  await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?projectId=default&scope=windblume' },
    response: {},
    ctx: terraCtx.ctx,
  });
  assert.equal(terraCtx.calls.lastStatus, 200);
  assert.notEqual(terraCtx.calls.lastBody.source, 'default');
  assert.notEqual(terraCtx.calls.lastBody.hash, defaultHash);
  assert.equal(terraCtx.calls.setKv, 0);

  await handleStyleRoute({
    method: 'GET',
    pathname: '/api/style/tokens',
    request: { url: '/api/style/tokens?format=css&projectId=default&scopeId=windblume' },
    response: {},
    ctx: terraCtx.ctx,
  });
  assert.equal(terraCtx.calls.lastStatus, 200);
  assert.notEqual(terraCtx.calls.lastBody.source, 'default');
  assert.notEqual(terraCtx.calls.lastBody.hash, defaultHash);
  assert.ok(!terraCtx.calls.lastBody.css.includes('--p1-color-accent: #6c9bd2;'));
  assert.ok(terraCtx.calls.lastBody.css.includes('--p1-color-accent: #d8ab4e;'));
  assert.equal(terraCtx.calls.setKv, 0);

  const wrapped = resolveStyleTokens({ ok: true, rev: 1, selection: storedSelection }, {
    packs: listBuiltinStylePacks(),
  });
  assert.equal(wrapped.source, 'selection');
  assert.equal(wrapped.hash, terraCtx.calls.lastBody.hash);
});
