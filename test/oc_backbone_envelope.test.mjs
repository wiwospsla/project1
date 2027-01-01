import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createDefaultOcGraph, ocGraphRevision, planOcEdit } from '../src/core/oc_mind_engine.mjs';

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-oc-bb-'));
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

test('oc backbone: resolve is read-only and returns unified backbone metadata', async () => {
  await withServer(async (req) => {
    const before = await req('GET', '/api/oc-sim/state');
    const beforeRev = before.data.ocRev;
    const res = await req('POST', '/api/oc-sim/resolve', { observer: 'author', purpose: 'inspect' });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.backbone.ok, true);
    assert.equal(res.data.backbone.providerId, 'studio.personality');
    assert.equal(res.data.backbone.scope, 'oc_mind_graph');
    assert.equal(res.data.backbone.observer, 'author');
    assert.equal(res.data.backbone.purpose, 'inspect');
    assert.equal(res.data.backbone.ref.id, res.data.ref.id);
    const after = await req('GET', '/api/oc-sim/state');
    assert.equal(after.data.ocRev, beforeRev);
    assert.deepEqual(after.data.graph, before.data.graph);
  });
});

test('oc backbone: plan produces p1.backbone_plan.v1 envelope without writing state', async () => {
  await withServer(async (req) => {
    const resolved = await req('POST', '/api/oc-sim/resolve', { observer: 'author' });
    const nodeId = resolved.data.ref.id;
    const beforeGraphRev = resolved.data.ocGraphRev;
    const beforeAutonomy = resolved.data.values.autonomy;
    const targetAutonomy = beforeAutonomy === 88 ? 66 : 88;
    const patch = { op: 'update_node', nodeId, values: { autonomy: targetAutonomy }, propagate: false };
    const planned = await req('POST', '/api/oc-sim/plan', {
      patch,
      expectedOcGraphRev: beforeGraphRev,
      observer: 'author',
      seed: 'seed-oc-preview-1',
    });
    assert.equal(planned.status, 200);
    assert.equal(planned.data.writeOccurred, false);
    const plan = planned.data.plan;
    assert.equal(plan.schema, 'p1.backbone_plan.v1');
    assert.equal(plan.planId, planned.data.planId);
    assert.equal(plan.providerId, 'studio.personality');
    assert.equal(plan.providerVersion, '1.0.0');
    assert.equal(plan.ruleVersion, '1.0.0');
    assert.equal(plan.scope, 'oc_mind_graph');
    assert.equal(plan.at, resolved.data.tick);
    assert.equal(plan.seed, 'seed-oc-preview-1');
    assert.equal(planned.data.backbonePlan.planId, plan.planId);
    assert.equal(planned.data.domainPlan.schema, 'p1.oc_plan.v1');
    const after = await req('POST', '/api/oc-sim/resolve', { nodeId, observer: 'author' });
    assert.equal(after.data.ocGraphRev, beforeGraphRev);
    assert.equal(after.data.values.autonomy, beforeAutonomy);
  });
});

test('oc backbone: apply settles once and replays idempotently; command conflict returns 409', async () => {
  await withServer(async (req) => {
    const resolved = await req('POST', '/api/oc-sim/resolve', { observer: 'author' });
    const nodeId = resolved.data.ref.id;
    const nextAutonomy = resolved.data.values.autonomy === 73 ? 59 : 73;
    const planned = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId, values: { autonomy: nextAutonomy }, propagate: false },
      expectedOcGraphRev: resolved.data.ocGraphRev,
      observer: 'author',
      seed: 'seed-oc-apply-1',
    });
    assert.equal(planned.status, 200);

    const first = await req('POST', '/api/oc-sim/apply', {
      plan: planned.data.plan,
      commandId: 'cmd_oc_bb_1',
      expectedOcGraphRev: planned.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.ok, true);
    assert.equal(first.data.replayed, false);
    assert.equal(first.data.receipt.schema, 'p1.backbone_receipt.v1');
    assert.equal(first.data.receipt.planId, planned.data.planId);
    assert.equal(first.data.receipt.committed, true);
    const settledRev = first.data.ocGraphRev;
    assert.notEqual(settledRev, resolved.data.ocGraphRev);

    const replay = await req('POST', '/api/oc-sim/apply', {
      plan: planned.data.plan,
      commandId: 'cmd_oc_bb_1',
      expectedOcGraphRev: planned.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.ok, true);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.receipt.commandId, 'cmd_oc_bb_1');
    assert.equal(replay.data.receipt.planId, planned.data.planId);
    assert.equal(replay.data.ocGraphRev, settledRev);

    const secondPlan = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId, values: { autonomy: 42 }, propagate: false },
      expectedOcGraphRev: settledRev,
      observer: 'author',
      seed: 'seed-oc-apply-2',
    });
    assert.equal(secondPlan.status, 200);
    const conflict = await req('POST', '/api/oc-sim/apply', {
      plan: secondPlan.data.plan,
      commandId: 'cmd_oc_bb_1',
      expectedOcGraphRev: settledRev,
      authorization: { observer: 'author' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'COMMAND_CONFLICT');
    const check = await req('POST', '/api/oc-sim/resolve', { nodeId, observer: 'author' });
    assert.equal(check.data.values.autonomy, nextAutonomy);
    assert.equal(check.data.ocGraphRev, settledRev);
  });
});

test('oc backbone: tampered plan fields are rejected with 409 PLAN_TAMPERED and state stays unchanged', async () => {
  await withServer(async (req) => {
    const resolved = await req('POST', '/api/oc-sim/resolve', { observer: 'author' });
    const nodeId = resolved.data.ref.id;
    const beforeRev = resolved.data.ocGraphRev;
    const beforeVal = resolved.data.values.autonomy;
    const planned = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId, values: { autonomy: beforeVal === 64 ? 71 : 64 }, propagate: false },
      expectedOcGraphRev: beforeRev,
      observer: 'author',
      seed: 'seed-tamper-1',
    });
    const basePlan = planned.data.plan;
    const cases = [
      ['planId', { ...basePlan, planId: 'deadbeef00000000' }],
      ['providerId', { ...basePlan, providerId: 'studio.evil' }],
      ['providerVersion', { ...basePlan, providerVersion: '9.9.9' }],
      ['ruleVersion', { ...basePlan, ruleVersion: '9.9.9' }],
      ['scope', { ...basePlan, scope: 'story_process' }],
      ['at', { ...basePlan, at: basePlan.at + 1 }],
      ['seed', { ...basePlan, seed: 'other-seed' }],
      ['patch', { ...basePlan, input: { ...basePlan.input, patch: { ...basePlan.input.patch, values: { autonomy: 1 } } } }],
    ];
    for (const [label, forged] of cases) {
      const res = await req('POST', '/api/oc-sim/apply', {
        plan: forged,
        commandId: `cmd_tamper_${label}`,
        expectedOcGraphRev: beforeRev,
        authorization: { observer: 'author' },
      });
      assert.equal(res.status, 409, `${label} should return 409`);
      assert.equal(res.data.code, 'PLAN_TAMPERED', `${label} should return PLAN_TAMPERED`);
    }
    const after = await req('POST', '/api/oc-sim/resolve', { nodeId, observer: 'author' });
    assert.equal(after.data.ocGraphRev, beforeRev);
    assert.equal(after.data.values.autonomy, beforeVal);
  });
});

test('oc backbone: bound OC identity CAS still rejects stale unlink or rebind with 409 STALE_OC_BINDING', async () => {
  await withServer(async (req) => {
    const linkDiluc = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'diluc' });
    assert.equal(linkDiluc.status, 200);
    const revDiluc = linkDiluc.data.studioRev;
    const ocRes = await req('POST', '/api/oc-sim/resolve', { nodeId: 'diluc', observer: 'author' });
    const dilucBefore = ocRes.data.values.autonomy;
    const planned = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: 'diluc', values: { autonomy: dilucBefore === 81 ? 62 : 81 }, propagate: false },
      expectedOcGraphRev: ocRes.data.ocGraphRev,
      observer: 'author',
      linkedActorId: 'oc_1',
      expectedRev: revDiluc,
    });
    assert.equal(planned.status, 200);
    assert.equal(planned.data.plan.schema, 'p1.backbone_plan.v1');

    const unlinked = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: null });
    assert.equal(unlinked.status, 200);
    const staleUnlink = await req('POST', '/api/oc-sim/apply', {
      plan: planned.data.plan,
      commandId: 'cmd_bb_stale_unlink',
      expectedOcGraphRev: planned.data.currentRev,
      authorization: { observer: 'author' },
      linkedActorId: 'oc_1',
      expectedRev: revDiluc,
    });
    assert.equal(staleUnlink.status, 409);
    assert.equal(staleUnlink.data.code, 'STALE_OC_BINDING');

    const linkJean = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'jean' });
    assert.equal(linkJean.status, 200);
    const staleRebind = await req('POST', '/api/oc-sim/apply', {
      plan: planned.data.plan,
      commandId: 'cmd_bb_stale_rebind',
      expectedOcGraphRev: planned.data.currentRev,
      authorization: { observer: 'author' },
      linkedActorId: 'oc_1',
      expectedRev: linkJean.data.studioRev,
    });
    assert.equal(staleRebind.status, 409);
    assert.equal(staleRebind.data.code, 'STALE_OC_BINDING');

    const check = await req('POST', '/api/oc-sim/resolve', { nodeId: 'diluc', observer: 'author' });
    assert.equal(check.data.values.autonomy, dilucBefore);
  });
});

test('oc backbone: legacy p1.oc_plan.v1 apply path stays intact without altering old state shape', async () => {
  await withServer(async (req) => {
    const stateRes = await req('GET', '/api/oc-sim/state');
    const graph = stateRes.data.graph;
    const baseRev = ocGraphRevision(graph);
    const nodeId = graph.nodes[0].id;
    const nextVal = graph.nodes[0].values.autonomy === 77 ? 63 : 77;
    const legacy = planOcEdit(graph, { op: 'update_node', nodeId, values: { autonomy: nextVal }, propagate: false }, {
      expectedOcRev: baseRev,
      observer: 'author',
    });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.plan.schema, 'p1.oc_plan.v1');

    const applied = await req('POST', '/api/oc-sim/apply', {
      plan: legacy.plan,
      commandId: 'cmd_legacy_oc_1',
      expectedOcGraphRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.replayed, false);
    assert.equal(applied.data.receipt.schema, 'p1.oc_receipt.v1');

    const replay = await req('POST', '/api/oc-sim/apply', {
      plan: legacy.plan,
      commandId: 'cmd_legacy_oc_1',
      expectedOcGraphRev: baseRev,
      authorization: { observer: 'author' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    const freshDefault = createDefaultOcGraph(graph.preset);
    assert.deepEqual(Object.keys(applied.data.graph).sort(), Object.keys(freshDefault).sort());
  });
});
