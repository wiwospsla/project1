import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import {
  MODEL_PROVIDER_SCHEMA,
  MODEL_PROVIDER_RECEIPT_SCHEMA,
  PROVIDER_KINDS,
  DEFAULT_COST_CAP,
  FALLBACK_CHAIN,
  resolveModelProviders,
  negotiateProvider,
  planModelCall,
  applyModelCall,
  embedWithProvider,
  completeWithProvider,
} from '../src/core/model_providers.mjs';
import { createMemoryIndex, queryMemoryIndex } from '../src/core/memory_index.mjs';
import { redact } from '../src/infrastructure/llm_gateway.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function loadMiniSearch() {
  const path = resolve(ROOT, 'src/ui/static/vendor/minisearch/minisearch.min.js');
  const code = readFileSync(path, 'utf8');
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.runInNewContext(code, sandbox, { filename: 'minisearch.min.js', timeout: 2000 });
  return typeof sandbox.module.exports === 'function' ? sandbox.module.exports : sandbox.MiniSearch;
}

const SAMPLE_MEMORIES = [
  { id: 'm1', text: '风花节广场上彼此约定守望星图', kind: 'dialogue', sceneName: '蒙德广场', branch: 'windblume', witness: 'self' },
  { id: 'm2', text: '雨夜酒馆柜台下留了一把旧钥匙', kind: 'event', sceneName: '天使的馈赠', branch: 'windblume', witness: 'self' },
  { id: 'm3', text: '雪山遗迹壁画记载了远古星辰轨迹', kind: 'clue', sceneName: '龙脊雪山', branch: 'windblume', witness: 'self' },
  { id: 'm4', text: '晨曦酒庄木桶旁存放着葡萄汁密函', kind: 'event', sceneName: '晨曦酒庄', branch: 'windblume', witness: 'self' },
];

test('r13 p1: offline no-key chain degrades visibly across LLM, embedding, and RRF memory recall', async () => {
  const registry = resolveModelProviders({});
  assert.equal(registry.schema, MODEL_PROVIDER_SCHEMA);
  assert.deepEqual(PROVIDER_KINDS, ['llm', 'embedding']);
  assert.deepEqual(FALLBACK_CHAIN.llm, ['remote_env', 'local']);
  assert.deepEqual(FALLBACK_CHAIN.embedding, ['local_transformers', 'local_hash']);
  assert.equal(registry.providers.remote_env.available, false);
  assert.equal(registry.providers.remote_env.hasKey, false);
  assert.equal(registry.providers.local_transformers.available, false);
  assert.equal(registry.providers.local_hash.available, true);

  let calledRemote = false;
  const res = await completeWithProvider(registry, {
    prompt: '描述风花节广场的夜景',
    commandId: 'cmd_offline_1',
  }, {
    callStructuredLlm: async () => {
      calledRemote = true;
      throw new Error('ECONNREFUSED network down');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.equal(res.providerId, 'local');
  assert.equal(res.receipt.schema, MODEL_PROVIDER_RECEIPT_SCHEMA);
  assert.equal(res.receipt.action, 'model_call');
  assert.equal(res.receipt.provider.id, 'local');
  assert.equal(calledRemote, false);

  // Even if remote_env appears configured, a throwing network call must degrade cleanly to local.
  const remoteReg = resolveModelProviders({
    P1_LLM_BASE_URL: 'http://127.0.0.1:9999',
    P1_LLM_API_KEY: 'test-key-not-real',
  });
  const thrownRes = await completeWithProvider(remoteReg, {
    prompt: '描述风花节广场的夜景',
    commandId: 'cmd_net_err_1',
  }, {
    callStructuredLlm: async () => {
      throw new Error('ECONNREFUSED upstream unreachable');
    },
  });
  assert.equal(thrownRes.ok, true);
  assert.equal(thrownRes.degraded, true);
  assert.equal(thrownRes.receipt.provider.id, 'local');
  assert.match(thrownRes.reason, /ECONNREFUSED/);

  const embRes = embedWithProvider(registry, '星图 约定');
  assert.equal(embRes.ok, true);
  assert.equal(embRes.providerId, 'local_hash');
  assert.equal(embRes.degraded, true);
  assert.ok(Array.isArray(embRes.vector) && embRes.vector.length === 256);

  const MiniSearch = loadMiniSearch();
  const idx = createMemoryIndex(SAMPLE_MEMORIES, {
    MiniSearch,
    embed: (t) => embedWithProvider(registry, t).vector,
    embedProvider: { id: embRes.providerId, version: embRes.providerVersion, degraded: embRes.degraded },
  });
  const recalled = queryMemoryIndex(idx, { query: '星图 约定', limit: 3 });
  assert.equal(recalled.hybrid, true);
  assert.ok(recalled.items.some((it) => it.id === 'm1'));
  assert.equal(recalled.embedProvider.id, 'local_hash');
  assert.equal(recalled.embedProvider.degraded, true);
});

test('r13 p1: same input produces distinct outputs across remote_env and local with provider receipts', async () => {
  const input = { prompt: '请用一句话描写雨夜酒馆的灯火', commandId: 'cmd_diff_remote' };
  const remoteReg = resolveModelProviders({
    P1_LLM_BASE_URL: 'http://127.0.0.1:18911',
    P1_LLM_API_KEY: 'test-key-not-real',
    P1_LLM_MODEL: 'test-model',
  });
  const localReg = resolveModelProviders({});

  const remoteRes = await completeWithProvider(remoteReg, input, {
    callStructuredLlm: async () => ({
      ok: true,
      status: 200,
      content: 'REMOTE_MARKER: 琥珀灯火在雨幕中轻轻摇晃。',
      latencyMs: 12,
    }),
  });
  const localRes = await completeWithProvider(localReg, { ...input, commandId: 'cmd_diff_local' });

  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.degraded, false);
  assert.equal(remoteRes.receipt.provider.id, 'remote_env');
  assert.equal(localRes.ok, true);
  assert.equal(localRes.degraded, true);
  assert.equal(localRes.receipt.provider.id, 'local');
  assert.notEqual(remoteRes.result.content, localRes.result.content);
});

test('r13 p1: cost cap rejects over-budget calls before execution and replays same commandId once', async () => {
  const registry = resolveModelProviders({
    P1_LLM_BASE_URL: 'http://127.0.0.1:18911',
    P1_LLM_API_KEY: 'test-key-not-real',
  }, {
    costCap: { maxUnitsPerCall: 20, unit: 'tokens' },
  });
  assert.equal(DEFAULT_COST_CAP.maxUnitsPerCall, 8000);

  const bigPrompt = '长文本'.repeat(100);
  const badPlan = planModelCall(registry, { kind: 'llm', input: bigPrompt });
  assert.equal(badPlan.ok, false);
  assert.equal(badPlan.code, 'COST_LIMIT_EXCEEDED');
  assert.ok(badPlan.estimatedUnits > badPlan.cap);

  const refusedApply = applyModelCall(registry, badPlan, { result: 'should-not-run' }, { commandId: 'cmd_bad_1' });
  assert.equal(refusedApply.ok, false);
  assert.equal(refusedApply.code, 'COST_LIMIT_EXCEEDED');

  let remoteInvoked = false;
  const refusedCall = await completeWithProvider(registry, {
    prompt: bigPrompt,
    commandId: 'cmd_over_cap',
  }, {
    callStructuredLlm: async () => {
      remoteInvoked = true;
      return { ok: true, content: 'should not happen' };
    },
  });
  assert.equal(refusedCall.ok, false);
  assert.equal(refusedCall.code, 'COST_LIMIT_EXCEEDED');
  assert.equal(remoteInvoked, false);

  const okPrompt = '短文本';
  const okPlan = planModelCall(registry, { kind: 'llm', input: okPrompt });
  assert.equal(okPlan.ok, true);
  assert.ok(okPlan.estimatedUnits <= okPlan.cap);

  const first = applyModelCall(registry, okPlan, { result: { content: 'ok' } }, { commandId: 'cmd_replay_1' });
  const second = applyModelCall(registry, okPlan, { result: { content: 'changed' } }, { commandId: 'cmd_replay_1' });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);
  assert.equal(first.receipt.units, okPlan.estimatedUnits);
  assert.equal(first.receipt.cap, 20);
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.receipt.replayed, true);
  assert.deepEqual(second.result, first.result);
});

test('r13 p1: secret keys never appear in registry, receipts, or redacted error messages', async () => {
  const secret = 'sk-very-secret-value';
  const registry = resolveModelProviders({
    P1_LLM_BASE_URL: 'http://127.0.0.1:18911',
    P1_LLM_API_KEY: secret,
  });
  assert.equal(registry.providers.remote_env.hasKey, true);
  assert.equal(JSON.stringify(registry).includes(secret), false);

  const res = await completeWithProvider(registry, {
    prompt: '测试脱敏',
    commandId: 'cmd_secret_test',
  }, {
    apiKey: secret,
    callStructuredLlm: async () => ({
      ok: false,
      status: 401,
      errorCode: 'HTTP_401',
      errorMessage: `Unauthorized Bearer ${secret} key=${secret}`,
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.degraded, true);
  assert.equal(JSON.stringify(res).includes(secret), false);
  assert.equal(redact(`err ${secret}`, secret).includes(secret), false);
});

test('r13 p1: version negotiation degrades cleanly when required major version is unavailable', () => {
  const registry = resolveModelProviders({});
  const neg = negotiateProvider(registry, { kind: 'llm', required: { major: 2 } });
  assert.equal(neg.ok, true);
  assert.equal(neg.degraded, true);
  assert.equal(neg.provider.id, 'local');
  assert.match(neg.reason, /incompatible_major/);

  const embNeg = negotiateProvider(registry, { kind: 'embedding', required: { major: 2 } });
  assert.equal(embNeg.ok, true);
  assert.equal(embNeg.degraded, true);
  assert.equal(embNeg.provider.id, 'local_hash');
  assert.match(embNeg.reason, /incompatible_major/);
});
