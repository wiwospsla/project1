// test/p1-t24-candidate-supply-honesty.test.mjs
// Negative-result honesty locks for T24: deterministic candidate supply carries no readable draft text,
// policy comparison reranks the same candidate set, and blind eval records are not snapshot-bound.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { planScene } from '../src/core/story_compass.mjs';

const FORBIDDEN_PORTS = new Set([53292, 53293, 53294, 53295]);
const PROSE_KEY_RE = /text|draft|content|prose|narration/i;
const BINDING_KEY_RE = /candidate|snapshot|contentHash|factsHash|workRev|workVersion|unblind|mapping/i;
const EXPECTED_RANKED_KEYS = [
  'baseScore',
  'factsHash',
  'hiddenFactsExposed',
  'id',
  'label',
  'reasons',
  'score',
  'style',
  'summary',
  'tags',
];

async function startGuardedServer(dir) {
  const configPath = join(dir, 'config', 'app_config.json');
  const dataPath = join(dir, 'data', 'user_data.json');
  const dbPath = join(dir, 'p1.sqlite');
  const assetsDir = join(dir, 'assets');
  const maxAttempts = 12;
  let lastPort = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const srv = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
    const { port } = await srv.start(0, '127.0.0.1');
    lastPort = port;
    if (!FORBIDDEN_PORTS.has(port)) {
      const base = `http://127.0.0.1:${port}`;
      const req = async (method, path, body = null) => {
        const opts = { method, headers: {} };
        if (body !== null) {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        const r = await fetch(`${base}${path}`, opts);
        const data = await r.json();
        return { status: r.status, ok: r.ok, data };
      };
      assert.ok(!FORBIDDEN_PORTS.has(port), `Allocated forbidden port ${port}`);
      return { srv, port, base, req };
    }
    await srv.stop();
  }
  throw new Error(`Failed to allocate port outside 53292..53295 (last port: ${lastPort})`);
}

function makeCommandId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

test('pure core: candidate supply has no readable draft content (negative result lock)', () => {
  const view = {
    history: [
      { role: 'player', content: '我记得上次在石阶前说过会来赴约。' },
      { role: 'assistant', content: '对方停在石阶边，没有先开口。' },
    ],
    memories: ['曾在风花节听过一段旧歌'],
  };
  const actions = [
    '继续观察眼前的情况',
    '问问她今天过得怎么样？',
    '散步去广场晒太阳',
  ];

  const results = actions.map((action) => planScene({ view, action, style: 'auto' }));
  assert.deepEqual(results[1].choices, results[0].choices);
  assert.deepEqual(results[2].choices, results[0].choices);

  for (const res of results) {
    assert.equal(res.choices.length, 3);
    for (const choice of res.choices) {
      assert.deepEqual(Object.keys(choice).sort(), ['id', 'label', 'reason']);
      assert.equal(typeof choice.reason, 'string');
      assert.ok(choice.reason.length <= 60, `Expected short reason (<=60), got ${choice.reason.length}`);
      for (const key of Object.keys(choice)) {
        assert.ok(!PROSE_KEY_RE.test(key), `Unexpected prose-like key on choice: ${key}`);
      }
    }
  }
});

test('real API: preview candidates carry only label+reason, never a readable draft', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-t24-preview-'));
  const { srv, req } = await startGuardedServer(dir);
  try {
    const initial = await req('GET', '/api/preferences');
    assert.equal(initial.status, 200);
    const epoch = initial.data.epoch;

    const setRes = await req('POST', '/api/preferences', {
      commandId: makeCommandId('t24-set-subtle'),
      projectId: 'default',
      epoch,
      op: 'set_preference',
      scopeType: 'project',
      scopeRef: 'default',
      dimension: 'style',
      value: 'subtle',
      explanations: ['author_choice'],
    });
    assert.equal(setRes.status, 200);

    const preview = await req('POST', '/api/preferences/preview', {
      action: '继续观察眼前的情况',
    });
    assert.equal(preview.status, 200);
    const { data } = preview;
    assert.equal(data.ranked.length, 3);
    assert.equal(data.persisted, false);
    assert.equal(data.offlineDeterministic, true);

    for (const item of data.ranked) {
      const keys = Object.keys(item).sort();
      assert.deepEqual(keys, EXPECTED_RANKED_KEYS);
      for (const key of keys) {
        assert.ok(!PROSE_KEY_RE.test(key), `Unexpected prose-like key on ranked item: ${key}`);
      }
      assert.equal(item.factsHash, data.factsSnapshotHash);
    }
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real API: compare reranks the same candidate set rather than producing two drafts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-t24-compare-'));
  const { srv, req } = await startGuardedServer(dir);
  try {
    const initial = await req('GET', '/api/preferences');
    assert.equal(initial.status, 200);
    const epoch = initial.data.epoch;

    const setRes = await req('POST', '/api/preferences', {
      commandId: makeCommandId('t24-cmp-subtle'),
      projectId: 'default',
      epoch,
      op: 'set_preference',
      scopeType: 'project',
      scopeRef: 'default',
      dimension: 'style',
      value: 'subtle',
      explanations: ['author_choice'],
    });
    assert.equal(setRes.status, 200);

    const cmp = await req('POST', '/api/preferences/compare', {
      action: '继续观察眼前的情况',
      policyA: { mode: 'current' },
      policyB: { mode: 'override', style: 'direct' },
    });
    assert.equal(cmp.status, 200);
    const { data } = cmp;
    assert.equal(data.sameFactsHash, true);

    const idsA = data.policyA.ranked.map((item) => item.id).sort();
    const idsB = data.policyB.ranked.map((item) => item.id).sort();
    assert.deepEqual(idsA, idsB);
    assert.notEqual(data.policyA.topCandidateId, data.policyB.topCandidateId);

    const labelsA = data.policyA.ranked.map((item) => item.label).sort();
    const labelsB = data.policyB.ranked.map((item) => item.label).sort();
    assert.deepEqual(labelsA, labelsB);

    for (const item of [...data.policyA.ranked, ...data.policyB.ranked]) {
      for (const key of Object.keys(item)) {
        assert.ok(!PROSE_KEY_RE.test(key), `Unexpected prose-like key on compare item: ${key}`);
      }
    }
    assert.ok(typeof data.qualityClaimNotice === 'string' && data.qualityClaimNotice.includes('盲测'));
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// PINS the current documented gap: blind_evidence records are not bound to any candidate snapshot,
// content hash, facts hash, work revision, or unblinding map. Replace this test with real binding
// assertions once a dual-draft generator plus snapshot binding exists.
test("real API: record_eval blind evidence isn't bound to any candidate snapshot (documented gap)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-t24-eval-gap-'));
  const { srv, req } = await startGuardedServer(dir);
  try {
    const initial = await req('GET', '/api/preferences');
    assert.equal(initial.status, 200);
    const epoch = initial.data.epoch;

    const evalRes = await req('POST', '/api/preferences', {
      commandId: makeCommandId('t24-eval-gap'),
      projectId: 'default',
      epoch,
      op: 'record_eval',
      kind: 'blind_evidence',
      blind: true,
      label: 't24 gap probe',
      note: 'no candidate snapshot bound',
      scopeType: 'project',
      scopeRef: 'default',
    });
    assert.equal(evalRes.status, 200);

    const after = await req('GET', '/api/preferences');
    assert.equal(after.status, 200);
    const record = after.data.evalRecords.at(-1);
    assert.ok(record, 'Expected a stored eval record');
    assert.equal(record.kind, 'blind_evidence');
    assert.equal(record.blind, true);
    for (const key of Object.keys(record)) {
      assert.ok(!BINDING_KEY_RE.test(key), `Unexpected snapshot-binding key on eval record: ${key}`);
    }
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
