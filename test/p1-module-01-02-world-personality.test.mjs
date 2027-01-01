import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDefaultWorldSim,
  worldSimRevision,
  resolveWorldSubject,
  planWorldEdit,
  applyWorldPlan,
} from '../src/core/world_sim_plus.mjs';
import {
  createDefaultOcGraph,
  ocGraphRevision,
  resolveOcSubject,
  planOcEdit,
  applyOcPlan,
} from '../src/core/oc_mind_engine.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('01-02 world resolve/plan/apply: observer permissions, preview without writes, idempotent receipt, stale & provider faults', () => {
  const sim = createDefaultWorldSim();
  const baseRev = worldSimRevision(sim);

  const authorRes = resolveWorldSubject(sim, { nodeId: 'act_jean', observer: 'author' });
  assert.equal(authorRes.ok, true);
  assert.equal(authorRes.permissions.canEditRule, true);
  assert.equal(authorRes.permissions.canEditRelation, true);
  assert.ok(authorRes.inheritedRules.length > 0);
  assert.ok(authorRes.sources.some((s) => s.type === 'institution_rule' && s.id === 'inst_knights'));

  const rivalRes = resolveWorldSubject(sim, { nodeId: 'act_jean', observer: 'rival' });
  assert.equal(rivalRes.ok, true);
  assert.equal(rivalRes.permissions.canEditRule, false);
  assert.equal(rivalRes.permissions.canApply, false);

  const edit = { op: 'upsert_edge', from: 'inst_knights', to: 'act_diluc', kind: 'tensions', weight: 16, label: '夜间稽查' };
  const forbiddenPlan = planWorldEdit(sim, edit, { expectedSimRev: baseRev, observer: 'ally' });
  assert.equal(forbiddenPlan.ok, false);
  assert.equal(forbiddenPlan.code, 'FORBIDDEN_OBSERVER');

  const planned = planWorldEdit(sim, edit, { expectedSimRev: baseRev, previewTicks: 2, observer: 'author' });
  assert.equal(planned.ok, true);
  assert.equal(planned.writeOccurred, false);
  assert.equal(worldSimRevision(sim), baseRev);
  assert.ok(planned.consequences.immediate.edgeDiffs.some((e) => e.from === 'inst_knights' && e.to === 'act_diluc'));

  const noAuth = applyWorldPlan(sim, { plan: planned.plan, commandId: 'cmd_w_1', authorization: null });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.code, 'AUTHORIZATION_REQUIRED');

  const applied = applyWorldPlan(sim, {
    plan: planned.plan,
    commandId: 'cmd_w_1',
    expectedSimRev: baseRev,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.equal(applied.receipt.committed, true);
  assert.notEqual(worldSimRevision(applied.sim), baseRev);

  const replay = applyWorldPlan(applied.sim, {
    plan: planned.plan,
    commandId: 'cmd_w_1',
    receipts: applied.receipts,
    authorization: { observer: 'author' },
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.commandId, 'cmd_w_1');

  const otherPlan = planWorldEdit(applied.sim, { op: 'update_node_rule', nodeId: 'inst_knights', pressure: 55 });
  const conflict = applyWorldPlan(applied.sim, {
    plan: otherPlan.plan,
    commandId: 'cmd_w_1',
    receipts: applied.receipts,
    authorization: { observer: 'author' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');

  const stale = planWorldEdit(applied.sim, edit, { expectedSimRev: baseRev });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_WORLD_REV');
  assert.deepEqual(stale.preservedDraft, edit);

  const disabled = resolveWorldSubject(sim, { nodeId: 'inst_knights', providerState: { enabled: false, version: '1.0.0' } });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'PROVIDER_DISABLED');
  assert.equal(disabled.preserved.draftsPreserved, true);

  const mismatch = planWorldEdit(sim, edit, { providerState: { enabled: true, version: '2.0.0' } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'PROVIDER_VERSION_MISMATCH');
});

test('01-02 personality resolve/plan/apply: beliefs visibility, dry-run preview, receipt replay & provider isolation', () => {
  const graph = createDefaultOcGraph('windblume');
  const firstOc = graph.nodes.find((n) => n.kind === 'oc');
  const otherOc = graph.nodes.find((n) => n.kind === 'oc' && n.id !== firstOc.id);
  const baseRev = ocGraphRevision(graph);

  const authorRes = resolveOcSubject(graph, { nodeId: firstOc.id, observer: 'author' });
  assert.equal(authorRes.ok, true);
  assert.equal(authorRes.permissions.canInspectPrivateBeliefs, true);

  const allyRes = resolveOcSubject(graph, { nodeId: firstOc.id, observer: 'ally' });
  assert.equal(allyRes.ok, true);
  assert.equal(allyRes.permissions.canInspectPrivateBeliefs, false);
  assert.deepEqual(allyRes.beliefs.suspects, []);

  const patch = {
    op: 'upsert_edge',
    from: firstOc.id,
    to: otherOc.id,
    kind: 'suspicion',
    weight: 0.9,
    channel: '密信',
    propagate: true,
  };
  const planned = planOcEdit(graph, patch, { expectedOcRev: baseRev, observer: 'author' });
  assert.equal(planned.ok, true);
  assert.equal(planned.writeOccurred, false);
  assert.equal(ocGraphRevision(graph), baseRev);
  assert.ok(planned.consequences.diff.edgeDiffs.length > 0);

  const applied = applyOcPlan(graph, {
    plan: planned.plan,
    commandId: 'cmd_oc_1',
    expectedOcRev: baseRev,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.notEqual(ocGraphRevision(applied.graph), baseRev);

  const replay = applyOcPlan(applied.graph, {
    plan: planned.plan,
    commandId: 'cmd_oc_1',
    receipts: applied.receipts,
    authorization: { observer: 'author' },
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);

  const mismatch = resolveOcSubject(graph, { nodeId: firstOc.id, providerState: { enabled: true, version: '3.0.0' } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'PROVIDER_VERSION_MISMATCH');
});

test('01-02 HTTP routes: standalone world/personality editing survives peer disable/replace and recovers cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m0102-'));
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
    // Disable world provider: world plan blocked (503), standalone personality still resolves/plans/applies!
    await req('POST', '/api/world-model/provider', { op: 'disable' });
    const wBlocked = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(wBlocked.status, 503);
    assert.equal(wBlocked.data.code, 'PROVIDER_DISABLED');

    const ocRes = await req('POST', '/api/oc-sim/resolve', { observer: 'author' });
    assert.equal(ocRes.status, 200);
    assert.equal(ocRes.data.ok, true);
    const ocPlan = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: ocRes.data.ref.id, values: { autonomy: 72 }, propagate: false },
      expectedOcGraphRev: ocRes.data.ocGraphRev,
    });
    assert.equal(ocPlan.status, 200);
    assert.equal(ocPlan.data.writeOccurred, false);
    const ocApplyNoAuth = await req('POST', '/api/oc-sim/apply', {
      plan: ocPlan.data.plan,
      commandId: 'http_oc_cmd_noauth',
      expectedOcGraphRev: ocPlan.data.currentRev,
    });
    assert.equal(ocApplyNoAuth.status, 403);
    assert.equal(ocApplyNoAuth.data.code, 'AUTHORIZATION_REQUIRED');

    const ocApply = await req('POST', '/api/oc-sim/apply', {
      plan: ocPlan.data.plan,
      commandId: 'http_oc_cmd_1',
      expectedOcGraphRev: ocPlan.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(ocApply.status, 200);
    assert.equal(ocApply.data.replayed, false);

    // Replace world with incompatible v2.0.0 -> 409, then recover -> 200 and full plan/apply/replay!
    await req('POST', '/api/world-model/provider', { op: 'replace', providerId: 'studio.world.v2', version: '2.0.0' });
    const wMismatch = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights' });
    assert.equal(wMismatch.status, 409);
    assert.equal(wMismatch.data.code, 'PROVIDER_VERSION_MISMATCH');

    await req('POST', '/api/world-model/provider', { op: 'recover' });
    const wOk = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(wOk.status, 200);
    const wPlan = await req('POST', '/api/world-model/plan', {
      edit: { op: 'update_node_rule', nodeId: 'inst_knights', deontic: ['obliged:巡防', 'forbid:夜闹', 'permit:白昼集市'] },
      expectedSimRev: wOk.data.simRev,
      previewTicks: 2,
    });
    assert.equal(wPlan.status, 200);
    const wAfterPreview = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(wAfterPreview.data.simRev, wOk.data.simRev, 'preview must not mutate world state');

    const wApplyNoAuth = await req('POST', '/api/world-model/apply', {
      plan: wPlan.data.plan,
      commandId: 'http_w_cmd_noauth',
      expectedSimRev: wPlan.data.currentRev,
    });
    assert.equal(wApplyNoAuth.status, 403);
    assert.equal(wApplyNoAuth.data.code, 'AUTHORIZATION_REQUIRED');

    const wApply1 = await req('POST', '/api/world-model/apply', {
      plan: wPlan.data.plan,
      commandId: 'http_w_cmd_1',
      expectedSimRev: wPlan.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(wApply1.status, 200);
    assert.equal(wApply1.data.replayed, false);
    const wApply2 = await req('POST', '/api/world-model/apply', {
      plan: wPlan.data.plan,
      commandId: 'http_w_cmd_1',
      expectedSimRev: wPlan.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(wApply2.status, 200);
    assert.equal(wApply2.data.replayed, true);
    assert.equal(wApply2.data.receipt.commandId, wApply1.data.receipt.commandId);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('01-02 HTTP routes: bound OC plan/apply reject stale binding after unlink or rebind in another tab', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m0102-bound-'));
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
    // 1. Bind oc_1 -> diluc
    const linkDiluc = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'diluc' });
    assert.equal(linkDiluc.status, 200);
    const revDiluc = linkDiluc.data.studioRev;

    // 2. Preview bound edit for diluc succeeds
    const ocRes = await req('POST', '/api/oc-sim/resolve', { nodeId: 'diluc', observer: 'author' });
    assert.equal(ocRes.status, 200);
    assert.equal(ocRes.data.ref.id, 'diluc');
    const dilucBefore = ocRes.data.values.autonomy;
    const planOk = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: 'diluc', values: { autonomy: dilucBefore === 81 ? 62 : 81 }, propagate: false },
      expectedOcGraphRev: ocRes.data.ocGraphRev,
      observer: 'author',
      linkedActorId: 'oc_1',
      expectedRev: revDiluc,
    });
    assert.equal(planOk.status, 200);
    assert.equal(planOk.data.writeOccurred, false);

    // 3. Another tab unlinks oc_1 -> stale plan apply MUST fail with 409 STALE_OC_BINDING
    const unlinked = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: null });
    assert.equal(unlinked.status, 200);
    const staleApplyUnlinked = await req('POST', '/api/oc-sim/apply', {
      plan: planOk.data.plan,
      commandId: 'bound_stale_unlink',
      expectedOcGraphRev: planOk.data.currentRev,
      authorization: { observer: 'author' },
      linkedActorId: 'oc_1',
      expectedRev: revDiluc,
    });
    assert.equal(staleApplyUnlinked.status, 409);
    assert.equal(staleApplyUnlinked.data.code, 'STALE_OC_BINDING');

    // 4. Another tab rebinds oc_1 -> jean -> stale plan & stale target plan MUST fail with 409 STALE_OC_BINDING
    const linkJean = await req('POST', '/api/studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'jean' });
    assert.equal(linkJean.status, 200);
    const staleApplyRebound = await req('POST', '/api/oc-sim/apply', {
      plan: planOk.data.plan,
      commandId: 'bound_stale_rebind',
      expectedOcGraphRev: planOk.data.currentRev,
      authorization: { observer: 'author' },
      linkedActorId: 'oc_1',
      expectedRev: linkJean.data.studioRev,
    });
    assert.equal(staleApplyRebound.status, 409);
    assert.equal(staleApplyRebound.data.code, 'STALE_OC_BINDING');

    const stalePlanWrongTarget = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: 'diluc', values: { autonomy: 77 }, propagate: false },
      expectedOcGraphRev: ocRes.data.ocGraphRev,
      observer: 'author',
      linkedActorId: 'oc_1',
      expectedRev: linkJean.data.studioRev,
    });
    assert.equal(stalePlanWrongTarget.status, 409);
    assert.equal(stalePlanWrongTarget.data.code, 'STALE_OC_BINDING');

    // Confirm diluc was never mutated by rejected calls
    const dilucCheck = await req('POST', '/api/oc-sim/resolve', { nodeId: 'diluc', observer: 'author' });
    assert.equal(dilucCheck.data.values.autonomy, dilucBefore);

    // 5. Standalone (no linkedActorId) preview/apply still works normally
    const standalonePlan = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: 'diluc', values: { autonomy: dilucBefore === 81 ? 62 : 81 }, propagate: false },
      expectedOcGraphRev: dilucCheck.data.ocGraphRev,
      observer: 'author',
    });
    assert.equal(standalonePlan.status, 200);
    const standaloneApply = await req('POST', '/api/oc-sim/apply', {
      plan: standalonePlan.data.plan,
      commandId: 'standalone_after_stale_ok',
      expectedOcGraphRev: standalonePlan.data.currentRev,
      authorization: { observer: 'author' },
    });
    assert.equal(standaloneApply.status, 200);
    assert.equal(standaloneApply.data.replayed, false);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
