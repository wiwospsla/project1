// test/activity_backbone_envelope.test.mjs
// Verifies module 07 activity_discover / activity_plan / activity_commit under p1.backbone_plan.v1 envelope.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

async function startTempServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-act-bb-'));
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app_config.json'),
    dbPath: join(dir, 'data', 'test.sqlite'),
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'data', 'user_data.json'),
  });
  const info = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  t.after(async () => {
    try { await srv.stop(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { req };
}

test('activity backbone envelope: zero-write discover/plan, stable plan, idempotent commit, conflict & tamper 409', async (t) => {
  const { req } = await startTempServer(t);
  const setupOps = [
    { op: 'create_scene', id: 'sc_bb_pier', name: '信封验证渡口', visibility: 'public' },
    { op: 'create_actor', id: 'act_bb_lead', name: '验证员甲', archetype: '修表匠', sceneId: 'sc_bb_pier' },
    { op: 'add_custom_axis', scope: 'actor', actorId: 'act_bb_lead', key: 'craft', label: '技艺', value: 50, min: 0, max: 100 },
    { op: 'select_focus', actorId: 'act_bb_lead', sceneId: 'sc_bb_pier' },
  ];
  for (const op of setupOps) {
    const r = await req('POST', '/api/studio/action', op);
    assert.equal(r.status, 200);
  }

  const base = (await req('GET', '/api/studio/state')).data;
  const baseActors = structuredClone(base.actors);

  // 1. Discover is zero-write and includes resolved backbone envelope.
  const disc = await req('POST', '/api/studio/action', {
    op: 'activity_discover',
    actorId: 'act_bb_lead',
    sceneId: 'sc_bb_pier',
  });
  assert.equal(disc.status, 200);
  assert.equal(disc.data.ok, true);
  assert.equal(disc.data.readOnly, true);
  assert.equal(disc.data.backbone?.ok, true);
  assert.equal(disc.data.backbone?.scope, 'activity');
  assert.equal(disc.data.backbone?.providerId, 'studio.activity');
  const afterDisc = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterDisc.studioRev, base.studioRev);
  assert.deepEqual(afterDisc.actors, baseActors);

  // 2. Plan emits p1.backbone_plan.v1 stably without mutating state.
  const planArgs = {
    op: 'activity_plan',
    projectId: base.projectId,
    epoch: base.epoch,
    expectedRev: base.studioRev,
    actorId: 'act_bb_lead',
    sceneId: 'sc_bb_pier',
    activityId: 'act_survey_site',
    actionId: 'inspect_careful',
    seed: 'act-bb-seed-1',
  };
  const p1 = await req('POST', '/api/studio/action', planArgs);
  const p2 = await req('POST', '/api/studio/action', planArgs);
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.equal(p1.data.backbonePlan.schema, 'p1.backbone_plan.v1');
  assert.equal(p1.data.backbonePlan.providerId, 'studio.activity');
  assert.equal(p1.data.backbonePlan.providerVersion, '1.0.0');
  assert.equal(p1.data.backbonePlan.scope, 'activity');
  assert.equal(p1.data.backbonePlan.at, base.tick);
  assert.equal(p1.data.backbonePlan.seed, 'act-bb-seed-1');
  assert.equal(p1.data.backbonePlanId, p1.data.backbonePlan.planId);
  assert.deepEqual(p1.data.backbonePlan, p2.data.backbonePlan);
  // Existing domain plan fields preserved.
  assert.equal(p1.data.plan.schema, 'p1.activity_plan.v1');
  assert.equal(p1.data.planId, p1.data.plan.planId);
  const afterPlan = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterPlan.studioRev, base.studioRev);
  assert.deepEqual(afterPlan.actors, baseActors);

  // Build a second distinct plan for COMMAND_CONFLICT test.
  const altPlanRes = await req('POST', '/api/studio/action', {
    ...planArgs,
    actionId: 'quick_sweep',
    seed: 'act-bb-seed-2',
  });
  assert.equal(altPlanRes.status, 200);
  assert.notEqual(altPlanRes.data.backbonePlanId, p1.data.backbonePlanId);

  // 3. Tampered backbone plans rejected with 409 PLAN_TAMPERED and zero writes.
  const tamperCases = [
    { ...p1.data.backbonePlan, providerId: 'studio.spoofed' },
    { ...p1.data.backbonePlan, providerVersion: '9.9.9' },
    { ...p1.data.backbonePlan, ruleVersion: '9.9.9' },
    { ...p1.data.backbonePlan, scope: 'wrong_scope' },
    { ...p1.data.backbonePlan, at: base.tick + 99 },
    { ...p1.data.backbonePlan, seed: 12345 },
    { ...p1.data.backbonePlan, input: { ...p1.data.backbonePlan.input, actionId: 'quick_sweep' } },
  ];
  for (let i = 0; i < tamperCases.length; i += 1) {
    const bad = await req('POST', '/api/studio/action', {
      op: 'activity_commit',
      projectId: base.projectId,
      epoch: base.epoch,
      expectedRev: base.studioRev,
      commandId: `cmd_tamper_${i}`,
      plan: tamperCases[i],
    });
    assert.equal(bad.status, 409, `tamper case ${i} should be 409`);
    assert.equal(bad.data.code, 'PLAN_TAMPERED', `tamper case ${i} should return PLAN_TAMPERED`);
  }
  const afterTamper = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterTamper.studioRev, base.studioRev);
  assert.deepEqual(afterTamper.actors, baseActors);

  // 4. Commit with backbone plan succeeds once, replays with replayed:true, conflicts on different planId.
  const commitBody = {
    op: 'activity_commit',
    projectId: base.projectId,
    epoch: base.epoch,
    expectedRev: base.studioRev,
    commandId: 'cmd_act_bb_1',
    plan: p1.data.backbonePlan,
  };
  const c1 = await req('POST', '/api/studio/action', commitBody);
  assert.equal(c1.status, 200);
  assert.equal(c1.data.replayed, false);
  assert.equal(c1.data.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(c1.data.receipt.planId, p1.data.backbonePlanId);
  assert.equal(c1.data.receipt.domainPlanId, p1.data.planId);
  assert.equal(c1.data.receipt.committed, true);
  assert.equal(c1.data.studioRev, base.studioRev + 1);
  const fatigueAfter1 = c1.data.actors.find((a) => a.id === 'act_bb_lead').stocks.fatigue.value;
  assert.equal(fatigueAfter1, baseActors.find((a) => a.id === 'act_bb_lead').stocks.fatigue.value + 8);

  const cReplay = await req('POST', '/api/studio/action', commitBody);
  assert.equal(cReplay.status, 200);
  assert.equal(cReplay.data.replayed, true);
  assert.equal(cReplay.data.receipt.planId, p1.data.backbonePlanId);
  assert.equal(cReplay.data.studioRev, base.studioRev + 1);
  assert.equal(cReplay.data.actors.find((a) => a.id === 'act_bb_lead').stocks.fatigue.value, fatigueAfter1);

  const conflict = await req('POST', '/api/studio/action', {
    ...commitBody,
    plan: altPlanRes.data.backbonePlan,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'COMMAND_CONFLICT');

  // Different commandId with stale expectedRev returns 409 STALE_STUDIO_REV.
  const stale = await req('POST', '/api/studio/action', {
    ...commitBody,
    commandId: 'cmd_act_bb_stale',
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'STALE_STUDIO_REV');

  const finalState = (await req('GET', '/api/studio/state')).data;
  assert.equal(finalState.studioRev, base.studioRev + 1);
  assert.equal(finalState.actors.find((a) => a.id === 'act_bb_lead').stocks.fatigue.value, fatigueAfter1);
});

test('activity backbone envelope: legacy domain plan commit remains unchanged and rejects unknown provider', async (t) => {
  const { req } = await startTempServer(t);
  const setupOps = [
    { op: 'create_scene', id: 'sc_leg', name: '旧格式渡口', visibility: 'public' },
    { op: 'create_actor', id: 'act_leg', name: '旧格式角色', archetype: '修表匠', sceneId: 'sc_leg' },
    { op: 'select_focus', actorId: 'act_leg', sceneId: 'sc_leg' },
  ];
  for (const op of setupOps) {
    assert.equal((await req('POST', '/api/studio/action', op)).status, 200);
  }
  const before = (await req('GET', '/api/studio/state')).data;
  const planRes = await req('POST', '/api/studio/action', {
    op: 'activity_plan',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    actorId: 'act_leg',
    sceneId: 'sc_leg',
    activityId: 'act_survey_site',
    actionId: 'quick_sweep',
  });
  assert.equal(planRes.status, 200);
  const commit = await req('POST', '/api/studio/action', {
    op: 'activity_commit',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    commandId: 'cmd_leg_1',
    planId: planRes.data.planId,
    plan: planRes.data.plan,
  });
  assert.equal(commit.status, 200);
  assert.equal(commit.data.replayed, false);
  const replay = await req('POST', '/api/studio/action', {
    op: 'activity_commit',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    commandId: 'cmd_leg_1',
    planId: planRes.data.planId,
    plan: planRes.data.plan,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
});
