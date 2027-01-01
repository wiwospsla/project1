import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  compileStoryFactors,
  GRAMMAR_ERROR_CODES,
  STORY_FACTOR_KINDS,
} from '../src/core/story_grammar.mjs';
import {
  createStoryProcessState,
  ensureStoryWorkbenchState,
  resolveStoryWorkbench,
  compileStorySteeringBlock,
  planStoryEdit,
  applyStoryPlan,
  storyProcessRevision,
} from '../src/core/story_process.mjs';
import { handleOcStoryRoute } from '../src/ui/routes/oc_story_routes.mjs';

const BUNDLE_PATH = resolve(process.cwd(), 'src/ui/static/vendor/story-grammar/story-grammar.bundle.js');

const loadVendoredStoryGrammar = () => {
  const src = readFileSync(BUNDLE_PATH, 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'vendor/story-grammar/story-grammar.bundle.js' });
  return sandbox.StoryGrammar;
};

const assertValidFactorRecord = (factor) => {
  assert.equal(typeof factor.id, 'string');
  assert.ok(factor.id.length > 0, 'factor.id must be non-empty');
  assert.ok(STORY_FACTOR_KINDS.includes(factor.kind), `unexpected factor kind: ${factor.kind}`);
  assert.equal(typeof factor.params, 'object');
  assert.notEqual(factor.params, null);
  assert.equal(Array.isArray(factor.params), false);
  assert.ok(Array.isArray(factor.preconditions), 'preconditions must be an array');
  assert.ok(Array.isArray(factor.postconditions), 'postconditions must be an array');
  assert.equal(typeof factor.styleWeight, 'number');
  assert.ok(factor.styleWeight >= 0 && factor.styleWeight <= 1, 'styleWeight must be in [0, 1]');
};

test('compileStoryFactors emits deterministic structured records with required schema', () => {
  const StoryGrammar = loadVendoredStoryGrammar();
  const input = { pacing: 'balanced', dialogueDensity: 'high', detailFocus: 'sensory' };
  const first = compileStoryFactors(input, StoryGrammar, { seed: 'det-seed-7', count: 3 });
  const second = compileStoryFactors(input, StoryGrammar, { seed: 'det-seed-7', count: 3 });

  assert.equal(first.ok, true);
  assert.equal(first.degraded, false);
  assert.equal(first.parserAvailable, true);
  assert.ok(Array.isArray(first.factors) && first.factors.length === 6);
  assert.ok(Array.isArray(first.beats) && first.beats.length === 3);

  const kinds = new Set();
  for (const factor of first.factors) {
    assertValidFactorRecord(factor);
    kinds.add(factor.kind);
  }
  for (const expectedKind of STORY_FACTOR_KINDS) {
    assert.ok(kinds.has(expectedKind), `missing factor kind: ${expectedKind}`);
  }

  assert.deepEqual(first.factors, second.factors, 'same input must produce identical factors');
  assert.deepEqual(first.beats, second.beats, 'same input must produce identical derived beats');
});

test('changing pacing density changes factor styleWeight and params (anti-shell)', () => {
  const StoryGrammar = loadVendoredStoryGrammar();
  const slow = compileStoryFactors({ pacing: 0.1, dialogueDensity: 0.5, detailFocus: 'balanced' }, StoryGrammar, {
    seed: 'pace-check',
    count: 2,
  });
  const fast = compileStoryFactors({ pacing: 0.9, dialogueDensity: 0.5, detailFocus: 'balanced' }, StoryGrammar, {
    seed: 'pace-check',
    count: 2,
  });

  const slowEvent = slow.factors.find((item) => item.kind === 'event');
  const fastEvent = fast.factors.find((item) => item.kind === 'event');
  const slowConflict = slow.factors.find((item) => item.kind === 'conflict');
  const fastConflict = fast.factors.find((item) => item.kind === 'conflict');

  assert.ok(slowEvent && fastEvent);
  assert.notEqual(slowEvent.styleWeight, fastEvent.styleWeight);
  assert.ok(fastEvent.styleWeight > slowEvent.styleWeight);
  assert.equal(slowEvent.params.tempo, 'slow');
  assert.equal(fastEvent.params.tempo, 'rapid');
  assert.ok(fastConflict.styleWeight > slowConflict.styleWeight);
  assert.notDeepEqual(slow.factors, fast.factors);
});

test('committed factors via backbone plan/apply are read back by resolveStoryWorkbench and steering block', () => {
  const StoryGrammar = loadVendoredStoryGrammar();
  const compiled = compileStoryFactors({ pacing: 'fast', dialogueDensity: 'low', detailFocus: 'action' }, StoryGrammar, {
    seed: 'apply-seed',
    count: 2,
  });
  const baseState = ensureStoryWorkbenchState(createStoryProcessState('windblume'), 'windblume');
  assert.deepEqual(baseState.storyFactors, []);
  const beforeRev = storyProcessRevision(baseState);

  const planned = planStoryEdit(baseState, { op: 'set_story_factors', factors: compiled.factors }, {
    expectedStoryRev: beforeRev,
    observer: 'author',
    seed: 'factor-plan-seed',
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.schema, 'p1.backbone_plan.v1');

  const applied = applyStoryPlan(baseState, {
    plan: planned.plan,
    commandId: 'cmd-factors-1',
    expectedStoryRev: beforeRev,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);

  const resolved = resolveStoryWorkbench(applied.state, { observer: 'author' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.storyFactors.length, compiled.factors.length);
  assert.equal(resolved.storyFactorSummary.count, compiled.factors.length);
  assert.equal(resolved.storyFactorSummary.byKind.event, 1);
  assert.deepEqual(resolved.storyFactors, compiled.factors);

  const steering = compileStorySteeringBlock(applied.state, { activeActorId: 'jean' });
  assert.ok(steering.includes('结构化故事因子(StoryGrammar)'));
  assert.ok(steering.includes(`共 ${compiled.factors.length} 条`));
});

test('legacy save without storyFactors normalizes to empty array with unchanged behavior', () => {
  const legacyRaw = {
    ...createStoryProcessState('windblume'),
  };
  delete legacyRaw.storyFactors;

  const normalized = ensureStoryWorkbenchState(legacyRaw, 'windblume');
  assert.deepEqual(normalized.storyFactors, []);

  const resolved = resolveStoryWorkbench(legacyRaw, { observer: 'author' });
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.storyFactors, []);
  assert.equal(resolved.storyFactorSummary.count, 0);
  assert.equal(resolved.storyFactorSummary.avgStyleWeight, 0);

  const steering = compileStorySteeringBlock(legacyRaw, { activeActorId: 'jean' });
  assert.equal(steering.includes('结构化故事因子(StoryGrammar)'), false);
});

test('missing vendor StoryGrammar degrades cleanly without throwing uncaught errors', () => {
  const degraded = compileStoryFactors({ pacing: 0.8, dialogueDensity: 0.4, detailFocus: 'emotion' }, null, {
    seed: 'no-vendor',
    count: 3,
  });

  assert.equal(degraded.ok, true);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.parserAvailable, false);
  assert.equal(degraded.degradedCode, GRAMMAR_ERROR_CODES.MISSING_PARSER);
  assert.ok(Array.isArray(degraded.factors) && degraded.factors.length === 6);
  for (const factor of degraded.factors) {
    assertValidFactorRecord(factor);
  }
  assert.deepEqual(degraded.beats, []);
  assert.ok(typeof degraded.message === 'string' && degraded.message.length > 0);
});

test('HTTP routes expose factors+beats preview and commit factors through existing backbone envelope with replay', async () => {
  const kv = new Map();
  const ctx = {
    db: {
      prepare(sql) {
        if (sql.includes('INSERT INTO rp_kv')) {
          return {
            run(key, value) {
              kv.set(key, JSON.parse(value));
            },
          };
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    },
    getKv: (k, fallback = null) => (kv.has(k) ? structuredClone(kv.get(k)) : fallback),
    setKv: (k, v) => {
      kv.set(k, structuredClone(v));
    },
    getOcGraph: () => ({ nodes: [], edges: [], tick: 0 }),
    transaction: (fn) => fn(),
    readBody: async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    },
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
    const base = `http://127.0.0.1:${port}`;

    const previewResp = await fetch(`${base}/api/story/grammar-preview?seed=http-1&count=2&pacing=fast`);
    assert.equal(previewResp.status, 200);
    const preview = await previewResp.json();
    assert.equal(preview.ok, true);
    assert.equal(preview.readOnly, true);
    assert.ok(Array.isArray(preview.factors) && preview.factors.length === 6);
    assert.ok(Array.isArray(preview.beats) && preview.beats.length === 2);
    assert.equal(kv.size, 0, 'preview must remain strictly read-only');

    const resolveResp0 = await fetch(`${base}/api/story-process/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observer: 'author' }),
    });
    const resolved0 = await resolveResp0.json();
    assert.equal(resolved0.ok, true);

    const planResp = await fetch(`${base}/api/story-process/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        observer: 'author',
        expectedStoryRev: resolved0.storyRev,
        patch: { op: 'set_story_factors', styleEffect: { pacing: 'fast', dialogueDensity: 'high' }, seed: 'http-1' },
      }),
    });
    assert.equal(planResp.status, 200);
    const planBody = await planResp.json();
    assert.equal(planBody.ok, true);
    assert.equal(planBody.plan.schema, 'p1.backbone_plan.v1');

    const applyPayload = {
      commandId: 'http-factors-cmd-1',
      projectId: resolved0.projectId,
      epoch: resolved0.epoch,
      expectedStoryRev: resolved0.storyRev,
      authorization: { observer: 'author' },
      plan: planBody.plan,
    };

    const applyResp1 = await fetch(`${base}/api/story-process/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(applyPayload),
    });
    assert.equal(applyResp1.status, 200);
    const apply1 = await applyResp1.json();
    assert.equal(apply1.ok, true);
    assert.equal(apply1.replayed, false);

    const applyResp2 = await fetch(`${base}/api/story-process/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(applyPayload),
    });
    assert.equal(applyResp2.status, 200);
    const apply2 = await applyResp2.json();
    assert.equal(apply2.ok, true);
    assert.equal(apply2.replayed, true);

    const resolveResp1 = await fetch(`${base}/api/story-process/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ observer: 'author' }),
    });
    const resolved1 = await resolveResp1.json();
    assert.equal(resolved1.ok, true);
    assert.equal(resolved1.storyFactorSummary.count, 6);
    assert.deepEqual(resolved1.storyFactors, planBody.plan.input.patch.factors);
  } finally {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
  }
});
