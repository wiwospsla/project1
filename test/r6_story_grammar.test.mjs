import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GRAMMAR_ERROR_CODES,
  buildStoryGrammarRules,
  generateStoryBeats,
  createSeededRng,
} from '../src/core/story_grammar.mjs';
import { handleOcStoryRoute } from '../src/ui/routes/oc_story_routes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_PATH = resolve(ROOT, 'src/core/story_grammar.mjs');
const BUNDLE_PATH = resolve(ROOT, 'src/ui/static/vendor/story-grammar/story-grammar.bundle.js');
const LINE_SPLIT = new RegExp('\\r?\\n');
const BAD_SPLIT = '.split(' + "'" + '\\' + 'n' + "'" + ')';

function loadVendoredStoryGrammar() {
  const src = readFileSync(BUNDLE_PATH, 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'vendor/story-grammar/story-grammar.bundle.js' });
  return sandbox.StoryGrammar;
}

test('story_grammar core purity, no bare newline split, and <= 140 cols', () => {
  const text = readFileSync(CORE_PATH, 'utf8');
  const forbidden = ['globalThis', 'Date' + '.now', 'Math' + '.random', 'node:' + 'fs', 'node:' + 'sqlite'];
  for (const word of forbidden) {
    assert.equal(text.includes(word), false, `src/core/story_grammar.mjs must not contain ${word}`);
  }
  assert.equal(text.includes(BAD_SPLIT), false, 'src/core/story_grammar.mjs must not use bare newline split');
  const lines = text.split(LINE_SPLIT);
  lines.forEach((line, idx) => {
    assert.ok(line.length <= 140, `story_grammar.mjs:${idx + 1} exceeds 140 cols (${line.length})`);
  });
});

test('end-to-end node:vm vendored bundle runs buildStoryGrammarRules and generateStoryBeats deterministically', () => {
  const StoryGrammar = loadVendoredStoryGrammar();
  const compiled = buildStoryGrammarRules({
    pacing: 'balanced',
    dialogueDensity: 'medium',
    detailFocus: 'sensory',
  });
  const first = generateStoryBeats(StoryGrammar, {
    seed: 'same-seed-42',
    count: 4,
    rng: createSeededRng('same-seed-42'),
    rules: compiled.rules,
    template: compiled.template,
    factors: compiled.factors,
    signature: compiled.signature,
  });
  const second = generateStoryBeats(StoryGrammar, {
    seed: 'same-seed-42',
    count: 4,
    rng: createSeededRng('same-seed-42'),
    rules: compiled.rules,
    template: compiled.template,
    factors: compiled.factors,
    signature: compiled.signature,
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.beats.length, 4);
  for (const beat of first.beats) {
    assert.equal(beat.includes('%'), false, `unresolved placeholder in beat: ${beat}`);
    assert.ok(beat.length > 10, `beat too short: ${beat}`);
  }
  assert.deepEqual(first.beats, second.beats, 'same seed and inputs must yield identical beats');
});

test('changing pacing density changes generated beats (anti-shell)', () => {
  const StoryGrammar = loadVendoredStoryGrammar();
  const slow = buildStoryGrammarRules({ pacing: 0.1, dialogueDensity: 0.5, detailFocus: 'balanced' });
  const fast = buildStoryGrammarRules({ pacing: 0.9, dialogueDensity: 0.5, detailFocus: 'balanced' });
  const slowRes = generateStoryBeats(StoryGrammar, {
    seed: 1001,
    count: 3,
    rules: slow.rules,
    template: slow.template,
    factors: slow.factors,
    signature: slow.signature,
  });
  const fastRes = generateStoryBeats(StoryGrammar, {
    seed: 1001,
    count: 3,
    rules: fast.rules,
    template: fast.template,
    factors: fast.factors,
    signature: fast.signature,
    baseline: slowRes,
  });
  assert.equal(slowRes.ok, true);
  assert.equal(fastRes.ok, true);
  assert.notDeepEqual(slowRes.beats, fastRes.beats, 'different pacing density must change output beats');
  assert.ok(slowRes.beats[0].startsWith('[slow]'));
  assert.ok(fastRes.beats[0].startsWith('[rapid]'));
});

test('changed factors with identical generated output return GRAMMAR_PARAM_INERT', () => {
  const staticParser = {
    addRule() {},
    addRules() {},
    parse() {
      return 'constant beat unchanged';
    },
  };
  const baseFactors = { pacing: 0.2, dialogueDensity: 0.3, detailFocus: 'action' };
  const nextFactors = { pacing: 0.9, dialogueDensity: 0.8, detailFocus: 'sensory' };
  const baseRes = generateStoryBeats(staticParser, { seed: 7, count: 2, factors: baseFactors });
  assert.equal(baseRes.ok, true);
  const inertRes = generateStoryBeats(staticParser, {
    seed: 7,
    count: 2,
    factors: nextFactors,
    baseline: baseRes,
  });
  assert.equal(inertRes.ok, false);
  assert.equal(inertRes.code, GRAMMAR_ERROR_CODES.PARAM_INERT);
});

test('real HTTP server serves read-only GET /api/story/grammar-preview with non-empty beats', async () => {
  let kvWrites = 0;
  const ctx = {
    getKv: () => null,
    setKv: () => {
      kvWrites += 1;
    },
    getOcGraph: () => ({ nodes: [], edges: [], tick: 0 }),
    transaction: (fn) => fn(),
    readBody: async () => ({}),
    sendJson: (res, status, payload) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await handleOcStoryRoute({
      method: req.method,
      pathname: url.pathname,
      request: req,
      response: res,
      ctx,
    });
    if (!handled) {
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }));
    }
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const { port } = server.address();
    const resp = await fetch(`http://127.0.0.1:${port}/api/story/grammar-preview?seed=demo-99&count=3&pacing=fast`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.readOnly, true);
    assert.equal(data.provider, 'story-grammar');
    assert.ok(Array.isArray(data.beats) && data.beats.length === 3);
    assert.equal(kvWrites, 0, 'GET /api/story/grammar-preview must not write state');
  } finally {
    await new Promise((res) => server.close(res));
  }
});
