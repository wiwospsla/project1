import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { WORLD_MODULE_VERSION } from '../src/core/world_sim_plus.mjs';

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-world-bb-'));
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath: join(dir, 'test.sqlite'), safeMode: true });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    await fn(req);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('world backbone envelope: resolve has no write, plan returns stable p1.backbone_plan.v1', async () => {
  await withServer(async (req) => {
    const r1 = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.ok, true);
    assert.equal(r1.data.backbone.ok, true);
    assert.equal(r1.data.backbone.providerId, 'studio.world');
    assert.equal(r1.data.backbone.version, WORLD_MODULE_VERSION);
    assert.equal(r1.data.backbone.scope, 'world_sim');
    assert.equal(r1.data.backbone.observer, 'author');
    assert.equal(r1.data.backbone.ref.id, 'inst_knights');

    const r2 = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(r2.data.simRev, r1.data.simRev);

    const edit = {
      op: 'upsert_edge',
      from: 'inst_knights',
      to: 'act_diluc',
      kind: 'tensions',
      weight: 14,
      label: 'backbone-test',
    };
    const p1 = await req('POST', '/api/world-model/plan', {
      edit,
      expectedSimRev: r1.data.simRev,
      previewTicks: 2,
      observer: 'author',
      seed: 'seed-a',
    });
    const p2 = await req('POST', '/api/world-model/plan', {
      edit,
      expectedSimRev: r1.data.simRev,
      previewTicks: 2,
      observer: 'author',
      seed: 'seed-a',
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.data.writeOccurred, false);
    assert.equal(p1.data.plan.schema, 'p1.backbone_plan.v1');
    assert.equal(p1.data.plan.providerId, 'studio.world');
    assert.equal(p1.data.plan.providerVersion, WORLD_MODULE_VERSION);
    assert.equal(p1.data.plan.ruleVersion, WORLD_MODULE_VERSION);
    assert.equal(p1.data.plan.scope, 'world_sim');
    assert.equal(p1.data.plan.at, 0);
    assert.equal(p1.data.plan.seed, 'seed-a');
    assert.equal(p1.data.planId, p1.data.plan.planId);
    assert.equal(p1.data.planId, p2.data.planId);
    assert.deepEqual(p1.data.plan, p2.data.plan);
    assert.equal(p1.data.domainPlan.schema, 'p1.world_plan.v1');

    // Confirm plan never wrote to authoritative state.
    const afterPlan = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(afterPlan.data.simRev, r1.data.simRev);
    assert.deepEqual(afterPlan.data.relations, r1.data.relations);
  });
});

test('world backbone envelope: apply is idempotent, rejects tampered plans, preserves old state', async () => {
  await withServer(async (req) => {
    const initial = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    const baseRev = initial.data.simRev;
    const baseNode = structuredClone(initial.data.node);

    const edit = { op: 'update_node_rule', nodeId: 'inst_knights', pressure: 63, summary: '规则测试摘要' };
    const planned = await req('POST', '/api/world-model/plan', {
      edit,
      expectedSimRev: baseRev,
      previewTicks: 1,
      observer: 'author',
      seed: 'seed-tamper',
    });
    assert.equal(planned.status, 200);
    const plan = planned.data.plan;

    // 1. Tampered edit with original planId must be rejected with 409 PLAN_TAMPERED.
    const tamperedEdit = {
      ...plan,
      input: { ...plan.input, edit: { ...edit, pressure: 99 } },
    };
    const rejEdit = await req('POST', '/api/world-model/apply', {
      plan: tamperedEdit,
      commandId: 'bb_cmd_tamper_edit',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(rejEdit.status, 409);
    assert.equal(rejEdit.data.code, 'PLAN_TAMPERED');
    assert.equal(rejEdit.data.reason, 'canonical_plan_mismatch');

    // 2. Tampered scope / provider / version / at / seed must be rejected.
    const badScope = await req('POST', '/api/world-model/apply', {
      plan: { ...plan, scope: 'other_scope' },
      commandId: 'bb_cmd_bad_scope',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(badScope.status, 409);
    assert.equal(badScope.data.code, 'PLAN_TAMPERED');
    assert.equal(badScope.data.reason, 'scope_mismatch');

    const badProvider = await req('POST', '/api/world-model/apply', {
      plan: { ...plan, providerId: 'evil.world' },
      commandId: 'bb_cmd_bad_prov',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(badProvider.status, 409);
    assert.equal(badProvider.data.code, 'PLAN_TAMPERED');
    assert.equal(badProvider.data.reason, 'provider_mismatch');

    const badVersion = await req('POST', '/api/world-model/apply', {
      plan: { ...plan, ruleVersion: '9.9.9' },
      commandId: 'bb_cmd_bad_ver',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(badVersion.status, 409);
    assert.equal(badVersion.data.code, 'PLAN_TAMPERED');
    assert.equal(badVersion.data.reason, 'version_mismatch');

    const badAt = await req('POST', '/api/world-model/apply', {
      plan: { ...plan, at: 7 },
      commandId: 'bb_cmd_bad_at',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(badAt.status, 409);
    assert.equal(badAt.data.code, 'PLAN_TAMPERED');
    assert.equal(badAt.data.reason, 'base_rev_mismatch');

    const badSeed = await req('POST', '/api/world-model/apply', {
      plan: { ...plan, seed: 123 },
      commandId: 'bb_cmd_bad_seed',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(badSeed.status, 409);
    assert.equal(badSeed.data.code, 'PLAN_TAMPERED');
    assert.equal(badSeed.data.reason, 'seed_invalid');

    // Old authoritative state must remain deeply unchanged after every rejected attempt.
    const stillOld = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(stillOld.data.simRev, baseRev);
    assert.deepEqual(stillOld.data.node, baseNode);

    // 3. Authorization gate still fails closed with 403.
    const noAuth = await req('POST', '/api/world-model/apply', {
      plan,
      commandId: 'bb_cmd_noauth',
      expectedSimRev: baseRev,
    });
    assert.equal(noAuth.status, 403);
    assert.equal(noAuth.data.code, 'AUTHORIZATION_REQUIRED');

    // 4. Valid apply commits once; replaying the same commandId returns replayed:true.
    const apply1 = await req('POST', '/api/world-model/apply', {
      plan,
      commandId: 'bb_cmd_ok_1',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.data.replayed, false);
    assert.equal(apply1.data.receipt.schema, 'p1.backbone_receipt.v1');
    assert.equal(apply1.data.receipt.planId, plan.planId);
    assert.equal(apply1.data.receipt.committed, true);
    const afterRev = apply1.data.simRev;
    assert.notEqual(afterRev, baseRev);

    const replay = await req('POST', '/api/world-model/apply', {
      plan,
      commandId: 'bb_cmd_ok_1',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.receipt.planId, plan.planId);
    assert.equal(replay.data.receipt.commandId, 'bb_cmd_ok_1');
    assert.equal(replay.data.simRev, afterRev);

    // Reusing commandId with a different planId returns 409 COMMAND_CONFLICT.
    const otherPlan = await req('POST', '/api/world-model/plan', {
      edit: { op: 'update_node_rule', nodeId: 'inst_knights', pressure: 70 },
      expectedSimRev: afterRev,
      previewTicks: 1,
      observer: 'author',
    });
    const conflict = await req('POST', '/api/world-model/apply', {
      plan: otherPlan.data.plan,
      commandId: 'bb_cmd_ok_1',
      expectedSimRev: afterRev,
      authorization: { observer: 'author' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'COMMAND_CONFLICT');
    const finalNode = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(finalNode.data.simRev, afterRev);
    assert.equal(finalNode.data.node.pressure, 63);

    // 5. Legacy domain plan (p1.world_plan.v1) stays accepted for backward compatibility.
    const legacyApply = await req('POST', '/api/world-model/apply', {
      plan: otherPlan.data.domainPlan,
      commandId: 'bb_cmd_legacy_1',
      expectedSimRev: afterRev,
      authorization: { observer: 'author' },
    });
    assert.equal(legacyApply.status, 200);
    assert.equal(legacyApply.data.replayed, false);
    assert.equal(legacyApply.data.receipt.schema, 'p1.world_receipt.v1');
  });
});

test('world backbone envelope: tampered planId with unchanged content and provider disable/mismatch gates', async () => {
  await withServer(async (req) => {
    const initial = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    const baseRev = initial.data.simRev;
    const planned = await req('POST', '/api/world-model/plan', {
      edit: { op: 'update_node_rule', nodeId: 'inst_knights', pressure: 52 },
      expectedSimRev: baseRev,
      previewTicks: 0,
      observer: 'author',
    });
    assert.equal(planned.status, 200);

    // Forged planId with identical body.
    const forgedId = await req('POST', '/api/world-model/apply', {
      plan: { ...planned.data.plan, planId: '0'.repeat(64) },
      commandId: 'bb_cmd_forged_id',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(forgedId.status, 409);
    assert.equal(forgedId.data.code, 'PLAN_TAMPERED');
    assert.equal(forgedId.data.reason, 'canonical_plan_mismatch');

    // Disabled provider blocks apply with 503.
    await req('POST', '/api/world-model/provider', { op: 'disable' });
    const disabled = await req('POST', '/api/world-model/apply', {
      plan: planned.data.plan,
      commandId: 'bb_cmd_disabled',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(disabled.status, 503);
    assert.equal(disabled.data.code, 'PROVIDER_DISABLED');

    // Incompatible version blocks apply with 409.
    await req('POST', '/api/world-model/provider', { op: 'replace', providerId: 'studio.world.v2', version: '2.0.0' });
    const mismatch = await req('POST', '/api/world-model/apply', {
      plan: planned.data.plan,
      commandId: 'bb_cmd_mismatch',
      expectedSimRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.data.code, 'PROVIDER_VERSION_MISMATCH');

    // Recover keeps original state untouched.
    await req('POST', '/api/world-model/provider', { op: 'recover' });
    const check = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(check.data.simRev, baseRev);
  });
});
