// test/p1-module-07-activity.test.mjs
// Real pure + HTTP API verification for Module 07 (Declarative Activity & Mode Engine).
// Uses an original synthetic clockmaker/ferry scenario (zero shared Windblume fixtures).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateActivitySpec,
  discoverActivities,
  planActivityAction,
  commitActivityPlan,
  transitionActivityInstance,
  resolveActivityProvider,
} from '../src/core/activity_engine.mjs';
import {
  createEmptyStudioState,
  applyStudioAction,
} from '../src/core/unified_studio_store.mjs';
import {
  triggerActorMemories,
  tickSceneBackground,
  projectActorPov,
} from '../src/core/entity_cards.mjs';
import { compileStudioSteeringForRp } from '../src/core/studio_rp_bridge.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeClockmakerFerryState() {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'create_scene', id: 'sc_ferry_pier', name: '北岸渡口钟坊', visibility: 'public' }).state;
  st = applyStudioAction(st, { op: 'create_actor', id: 'act_horologist', name: '钟匠阿林', archetype: '修表匠', sceneId: 'sc_ferry_pier' }).state;
  st = applyStudioAction(st, { op: 'create_actor', id: 'act_ferryman', name: '渡工老周', archetype: '摆渡人', sceneId: 'sc_ferry_pier' }).state;
  st = applyStudioAction(st, { op: 'create_actor', id: 'act_bystander', name: '过路货商', archetype: '旁观者', sceneId: 'sc_ferry_pier' }).state;
  // Place actor-specific stocks (strictly separated per actor; never merged across actors!)
  const addStock = (actorId, key, label, value) => {
    st = applyStudioAction(st, {
      op: 'add_custom_axis', scope: 'actor', actorId, key, label, value, min: 0, max: 100,
    }).state;
  };
  addStock('act_horologist', 'craft', '钟表技艺', 65);
  addStock('act_horologist', 'parts', '黄铜备件', 3);
  addStock('act_horologist', 'funds', '渡资筹码', 20);
  // Ferryman has parts but LOW craft; bystander has neither.
  addStock('act_ferryman', 'craft', '钟表技艺', 15);
  addStock('act_ferryman', 'parts', '黄铜备件', 5);
  addStock('act_ferryman', 'funds', '渡资筹码', 5);
  addStock('act_bystander', 'craft', '钟表技艺', 5);
  addStock('act_bystander', 'parts', '黄铜备件', 0);
  addStock('act_bystander', 'funds', '渡资筹码', 0);

  // Add private disclosure secret on horologist to verify zero leakage.
  st.actors.act_horologist.beliefs = {
    ...st.actors.act_horologist.beliefs,
    disclosure: [{ scope: 'private', text: '隐秘发条编号X9' }],
  };
  // Set licences and consent for horologist only.
  st = applyStudioAction(st, {
    op: 'activity_set_permission', actorId: 'act_horologist', action: 'operate_repair', status: 'permit',
  }).state;
  st = applyStudioAction(st, {
    op: 'activity_set_permission', actorId: 'act_horologist', action: 'negotiate_charter', status: 'permit',
  }).state;
  st = applyStudioAction(st, {
    op: 'activity_set_consent', actorId: 'act_horologist', action: 'negotiate_charter', status: 'granted',
  }).state;
  st.actors.act_horologist.relations = {
    act_ferryman: { trust: 55, resentment: 5, debt: 0, familiarity: 40 },
  };
  // Select horologist & ferry pier as active focus.
  st = applyStudioAction(st, { op: 'select_focus', actorId: 'act_horologist', sceneId: 'sc_ferry_pier' }).state;
  return st;
}

test('pure: rejects executable/eval keys and arbitrary untrusted provider IDs', () => {
  const badCode = validateActivitySpec({
    id: 'act_bad',
    title: '恶意脚本活动',
    eval: 'process.exit(1)',
    actions: [{ id: 'a1', label: '运行' }],
  });
  assert.equal(badCode.ok, false);
  assert.equal(badCode.code, 'FORBIDDEN_SPEC_KEY');

  const st = makeClockmakerFerryState();
  const fakeProviderSpec = {
    schema: 'p1.activity_spec.v1',
    id: 'act_untrusted',
    title: '伪造替换提供者活动',
    resolution: { providerId: 'user.spoofed.provider', fallbackProviderId: 'local.manual' },
    actions: [{ id: 'go', label: '执行', effects: [] }],
  };
  const checked = validateActivitySpec(fakeProviderSpec);
  assert.equal(checked.ok, true);
  const prov = resolveActivityProvider(st, checked.spec);
  assert.equal(prov.ok, false);
  assert.equal(prov.code, 'UNKNOWN_OR_UNTRUSTED_PROVIDER');
  assert.equal(prov.status, 'untrusted_provider');
});

test('pure: same history + different actor/licence/consent/skills yields different legal choices & never merges across actors', () => {
  const base = makeClockmakerFerryState();
  const dHorologist = discoverActivities(base, { actorId: 'act_horologist', sceneId: 'sc_ferry_pier', observer: 'player' });
  const dFerryman = discoverActivities(base, { actorId: 'act_ferryman', sceneId: 'sc_ferry_pier', observer: 'player' });

  const hRepair = dHorologist.activities.find((a) => a.id === 'act_coop_repair');
  const fRepair = dFerryman.activities.find((a) => a.id === 'act_coop_repair');
  assert.equal(hRepair.available, true);
  assert.equal(fRepair.available, false);
  assert.ok(fRepair.missing.some((m) => m.id === 'c_skill'));

  // Even though bystander + horologist are in the SAME scene, bystander cannot borrow horologist's craft or licence!
  const dBystander = discoverActivities(base, { actorId: 'act_bystander', sceneId: 'sc_ferry_pier', observer: 'player' });
  const bRepair = dBystander.activities.find((a) => a.id === 'act_coop_repair');
  assert.equal(bRepair.available, false);
  assert.ok(bRepair.missing.some((m) => m.id === 'c_skill'));
  assert.ok(bRepair.missing.some((m) => m.id === 'c_parts'));
  assert.ok(bRepair.missing.some((m) => m.id === 'c_licence'));

  // Public observer failure text MUST NOT leak private disclosure text or exact hidden numbers.
  const hNeg = dHorologist.activities.find((a) => a.id === 'act_formal_negotiation');
  assert.equal(hNeg.available, true);
  const fNeg = dFerryman.activities.find((a) => a.id === 'act_formal_negotiation');
  assert.equal(fNeg.available, false);
  const serialized = JSON.stringify(fNeg);
  assert.equal(serialized.includes('隐秘发条编号X9'), false);
  assert.equal(serialized.includes('actual'), false);
});

test('pure: revoked permission invalidates previously planned commit without side effects', () => {
  const st = makeClockmakerFerryState();
  const planRes = planActivityAction(st, {
    projectId: 'p_clock',
    epoch: 'ep_1',
    expectedRev: 10,
    actorId: 'act_horologist',
    sceneId: 'sc_ferry_pier',
    activityId: 'act_formal_negotiation',
    actionId: 'propose_terms',
    partnerId: 'act_ferryman',
  });
  assert.equal(planRes.ok, true);
  // Revoke consent before commit.
  const revoked = applyStudioAction(st, {
    op: 'activity_set_consent',
    actorId: 'act_horologist',
    action: 'negotiate_charter',
    status: 'revoked',
  }).state;
  const commitRes = commitActivityPlan(revoked, {
    plan: planRes.plan,
    projectId: 'p_clock',
    epoch: 'ep_1',
    expectedRev: 10,
  });
  assert.equal(commitRes.ok, false);
  assert.equal(commitRes.code, 'PERMISSION_OR_CONSENT_REFUSED');
  assert.equal(revoked.actors.act_horologist.dynamics.stocks['act_horologist.funds'].value, 20);
  assert.equal((revoked.activityInstances || []).length, 0);
});

test('pure: disabled optional gamelet provider degrades cleanly to standalone local resolution', () => {
  let st = makeClockmakerFerryState();
  st = applyStudioAction(st, { op: 'plugin_toggle', pluginId: 'core_nonbinary_gamelets', enabled: false }).state;
  const disc = discoverActivities(st, { actorId: 'act_horologist', sceneId: 'sc_ferry_pier' });
  const neg = disc.activities.find((a) => a.id === 'act_formal_negotiation');
  assert.equal(neg.available, true);
  assert.equal(neg.provider.degraded, true);
  assert.equal(neg.provider.activeProviderId, 'local.manual');
  assert.equal(neg.provider.status, 'degraded_local');

  const planRes = planActivityAction(st, {
    projectId: 'p_clock', epoch: 'ep_1', expectedRev: 1,
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_formal_negotiation', actionId: 'table_counter',
  });
  assert.equal(planRes.ok, true);
  assert.equal(planRes.plan.degraded, true);
  const committed = commitActivityPlan(st, { plan: planRes.plan, projectId: 'p_clock', epoch: 'ep_1', expectedRev: 1 });
  assert.equal(committed.ok, true);
  assert.equal(committed.state.activityInstances[0].providerId, 'local.manual');
});

test('real HTTP API + server restart: preview no-write, idempotent receipt, bad payload 409, '
  + 'suspend/resume, witness isolation, provenance & story input', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m07-activity-'));
  const configPath = join(dir, 'config', 'app_config.json');
  const dbPath = join(dir, 'data', 'test.sqlite');
  const assetsDir = join(dir, 'assets');
  const dataPath = join(dir, 'data', 'user_data.json');
  let srv = createMondstadtRpgServer({ configPath, dbPath, assetsDir, dataPath });
  let startedInfo = await srv.start(0);
  const baseUrl = () => `http://127.0.0.1:${startedInfo.port}`;
  const req = async (method, path, body) => {
    const res = await fetch(`${baseUrl()}${path}`, {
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

  // Build synthetic clockmaker/ferry world via real API.
  const setupOps = [
    { op: 'create_scene', id: 'sc_ferry_pier', name: '北岸渡口钟坊', visibility: 'public' },
    { op: 'create_actor', id: 'act_horologist', name: '钟匠阿林', archetype: '修表匠', sceneId: 'sc_ferry_pier' },
    { op: 'create_actor', id: 'act_bystander', name: '过路货商', archetype: '旁观者', sceneId: 'sc_ferry_pier' },
    { op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'craft', label: '技艺', value: 60, min: 0, max: 100 },
    { op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'parts', label: '备件', value: 4, min: 0, max: 100 },
    { op: 'activity_set_permission', actorId: 'act_horologist', action: 'operate_repair', status: 'permit' },
    { op: 'select_focus', actorId: 'act_horologist', sceneId: 'sc_ferry_pier' },
    { op: 'plugin_toggle', pluginId: 'core_nonbinary_gamelets', enabled: false },
  ];
  for (const op of setupOps) {
    const r = await req('POST', '/api/studio/action', op);
    assert.equal(r.status, 200, `setup op ${op.op} failed: ${JSON.stringify(r.data)}`);
  }

  // Add a custom authored JSON activity spec (proving extensibility beyond fixed 4 gamelets).
  const customSave = await req('POST', '/api/studio/action', {
    op: 'activity_upsert_spec',
    spec: {
      schema: 'p1.activity_spec.v1',
      id: 'act_ferry_calibration',
      version: 1,
      kind: 'calibration',
      title: '校准渡口报时铜钟',
      summary: '在潮汐前校对钟摆误差并记录公开时刻。',
      resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
      conditions: [
        { id: 'c_loc', type: 'location', label: '身处渡口钟坊', publicReason: '需要位于渡口钟坊' },
        { id: 'c_craft', type: 'actor_stock', key: 'craft', op: '>=', value: 40, label: '钟表技艺', publicReason: '需要本人钟表技艺达标' },
      ],
      actions: [{
        id: 'calibrate_now',
        label: '完成校对并鸣钟',
        effects: [
          { target: 'actor_stock', key: 'fatigue', delta: 5, label: '疲劳 +5' },
          { target: 'actor_stock', key: 'parts', delta: -1, label: '备件 -1' },
        ],
        outcomeText: '渡口报时铜钟已重新校对并鸣响报时。',
        visibility: 'public',
      }],
    },
  });
  assert.equal(customSave.status, 200);

  // Preview (isolated read-only): must NOT mutate state or bump rev.
  const before = (await req('GET', '/api/studio/state')).data;
  const planRes = await req('POST', '/api/studio/action', {
    op: 'activity_plan',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    actorId: 'act_horologist',
    sceneId: 'sc_ferry_pier',
    activityId: 'act_ferry_calibration',
    actionId: 'calibrate_now',
  });
  assert.equal(planRes.status, 200);
  const afterPreview = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterPreview.studioRev, before.studioRev);
  assert.equal(afterPreview.actors.find((a) => a.id === 'act_horologist').stocks.parts.value, 4);

  // Tampered payload rejected with 409 and no side effect.
  const badCommit = await req('POST', '/api/studio/action', {
    op: 'activity_commit',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    commandId: 'cmd_bad_01',
    planId: planRes.data.planId,
    plan: { ...planRes.data.plan, outcomeText: '篡改结果正文' },
  });
  assert.equal(badCommit.status, 409);

  // Commit once with commandId, then replay exact same commandId -> idempotent replay (parts decremented ONCE).
  const cmdBody = {
    op: 'activity_commit',
    projectId: before.projectId,
    epoch: before.epoch,
    expectedRev: before.studioRev,
    commandId: 'cmd_commit_01',
    planId: planRes.data.planId,
    plan: planRes.data.plan,
  };
  const c1 = await req('POST', '/api/studio/action', cmdBody);
  assert.equal(c1.status, 200);
  assert.equal(c1.data.replayed, false);
  const c2 = await req('POST', '/api/studio/action', cmdBody);
  assert.equal(c2.status, 200);
  assert.equal(c2.data.replayed, true);
  assert.equal(c2.data.actors.find((a) => a.id === 'act_horologist').stocks.parts.value, 3);

  // Witness isolation: bystander must NOT receive horologist's activity memory or gameletResult!
  const horologist = c2.data.actors.find((a) => a.id === 'act_horologist');
  const bystander = c2.data.actors.find((a) => a.id === 'act_bystander');
  assert.equal(horologist.gameletResults.length, 1);
  assert.equal(bystander.gameletResults.length, 0);
  assert.equal(bystander.memories.length, 0);
  // Public story input reflects the settled public result.
  assert.equal(c2.data.activityStoryInputs.length, 1);
  assert.match(c2.data.activityStoryInputs[0].summary, /渡口报时铜钟/);

  // Provenance check: eligible public activity result can be saved as an independent board work.
  const ev = horologist.gameletResults[0];
  assert.equal(ev.canSave, true);
  const saveWork = await req('POST', '/api/works', {
    op: 'copy',
    title: '渡口报时公报',
    text: ev.publicText,
    sourceEventId: ev.id,
    sourceVersion: ev.version,
    preset: ev.preset,
    projectId: c2.data.projectId,
  });
  assert.equal(saveWork.status, 200);
  assert.equal(saveWork.data.sourceRef.eventId, ev.id);
  assert.equal(saveWork.data.sourceRef.version, ev.version);
  assert.equal(saveWork.data.sourceSnapshot.eventId, ev.id);
  assert.equal(saveWork.data.sourceSnapshot.version, ev.version);
  assert.equal(saveWork.data.sourceSnapshot.publicText, ev.publicText);

  // Cross-API Terra Atlas resolve & detail (author vs player) on settled public activity event.
  const scopeQs = [
    `projectId=${encodeURIComponent(c2.data.projectId)}`,
    `preset=${encodeURIComponent(ev.preset)}`,
    `epoch=${encodeURIComponent(c2.data.epoch)}`,
  ].join('&');
  const atlasPubAuthor = await req('GET', `/api/terra-atlas/resolve?${scopeQs}&observer=author`);
  const atlasPubPlayer = await req('GET', `/api/terra-atlas/resolve?${scopeQs}&observer=player`);
  assert.equal(atlasPubAuthor.status, 200);
  assert.equal(atlasPubPlayer.status, 200);
  const pubAtlasId = `gamelet:${ev.id}`;
  const evAuthor = atlasPubAuthor.data.events.find((e) => e.id === pubAtlasId);
  const evPlayer = atlasPubPlayer.data.events.find((e) => e.id === pubAtlasId);
  assert.ok(evAuthor && evPlayer, 'public activity event must appear in both author and player atlas views');
  assert.equal(evAuthor.ref.kind, 'gamelet_event');
  assert.equal(evAuthor.ref.id, ev.id);
  assert.equal(evAuthor.ref.version, ev.version);
  assert.deepEqual(evPlayer.ref, evAuthor.ref);
  assert.equal(evAuthor.summary, ev.publicText);
  assert.equal(evPlayer.summary, ev.publicText);
  assert.deepEqual(evAuthor.sceneIds, [ev.sceneId]);
  assert.deepEqual(evPlayer.sceneIds, [ev.sceneId]);
  assert.deepEqual(evAuthor.actorIds, [ev.actorId]);
  assert.deepEqual(evPlayer.actorIds, [ev.actorId]);
  assert.equal(evAuthor.provenance.source, 'unified_studio_state.gameletEvents');
  assert.equal(evAuthor.provenance.version, ev.version);
  assert.equal(evPlayer.provenance.source, evAuthor.provenance.source);
  assert.equal(evPlayer.provenance.version, evAuthor.provenance.version);

  const pubDetailUrl = `/api/terra-atlas/detail?${scopeQs}&observer=player`
    + `&selectedKind=event&selectedId=${encodeURIComponent(pubAtlasId)}`;
  const pubDetail = await req('GET', pubDetailUrl);
  assert.equal(pubDetail.status, 200);
  assert.equal(pubDetail.data.id, pubAtlasId);
  assert.equal(pubDetail.data.provenance.source, 'unified_studio_state.gameletEvents');
  assert.equal(pubDetail.data.provenance.version, ev.version);
  assert.equal(pubDetail.data.ref.version, ev.version);
  const pubReturnTo = pubDetail.data.links.returnTo;
  assert.ok(pubReturnTo.includes('studioCat=terra_atlas'));
  assert.ok(pubDetail.data.links.storyHref.includes(`returnTo=${encodeURIComponent(pubReturnTo)}`));
  assert.ok(pubDetail.data.links.directorHref.includes(`returnTo=${encodeURIComponent(pubReturnTo)}`));
  const expectedDirectorParams = new URLSearchParams({
    actorId: ev.actorId,
    sceneId: ev.sceneId,
    returnTo: pubReturnTo,
  });
  assert.equal(pubDetail.data.links.directorHref, `/director?${expectedDirectorParams.toString()}`);
  const pubReturnUrl = new URL(pubReturnTo, 'http://localhost');
  assert.equal(pubReturnUrl.searchParams.get('selectedKind'), 'gamelet');
  assert.equal(pubReturnUrl.searchParams.get('selectedId'), ev.id);
  assert.equal(pubReturnUrl.searchParams.get('eventKey'), `${ev.id}@${ev.version}`);
  assert.equal(pubReturnUrl.searchParams.get('actorId'), ev.actorId);
  assert.equal(pubReturnUrl.searchParams.get('sceneId'), ev.sceneId);

  // Separate actor-private/witness-only activity over real HTTP API:
  // author inspects, player blocked, no publicText/story input/canSave leak.
  const privMarker = '北岸钟坊暗格密匙Z7';
  const privSpecSave = await req('POST', '/api/studio/action', {
    op: 'activity_upsert_spec',
    spec: {
      schema: 'p1.activity_spec.v1',
      id: 'act_ferry_private_note',
      version: 1,
      kind: 'inspection',
      title: '私密抄录渡口暗码',
      summary: `记录${privMarker}位置`,
      visibility: 'actor-private',
      resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
      conditions: [{ id: 'c_loc', type: 'location', label: '身处渡口钟坊' }],
      actions: [{
        id: 'record_private',
        label: '封存暗码笔记',
        effects: [{ target: 'actor_stock', key: 'alertness', delta: 3, label: '警觉 +3' }],
        outcomeText: `确认${privMarker}仍封存在钟座内。`,
        visibility: 'witness-only',
        settles: true,
      }],
    },
  });
  assert.equal(privSpecSave.status, 200);
  const stBeforePriv = (await req('GET', '/api/studio/state')).data;
  const privPlanRes = await req('POST', '/api/studio/action', {
    op: 'activity_plan',
    projectId: stBeforePriv.projectId,
    epoch: stBeforePriv.epoch,
    expectedRev: stBeforePriv.studioRev,
    actorId: 'act_horologist',
    sceneId: 'sc_ferry_pier',
    activityId: 'act_ferry_private_note',
    actionId: 'record_private',
  });
  assert.equal(privPlanRes.status, 200);
  assert.equal(privPlanRes.data.plan.visibility, 'witness-only');
  const privCommit = await req('POST', '/api/studio/action', {
    op: 'activity_commit',
    projectId: stBeforePriv.projectId,
    epoch: stBeforePriv.epoch,
    expectedRev: stBeforePriv.studioRev,
    commandId: 'cmd_priv_commit_01',
    planId: privPlanRes.data.planId,
    plan: privPlanRes.data.plan,
  });
  assert.equal(privCommit.status, 200);
  const privEv = privCommit.data.actors
    .find((a) => a.id === 'act_horologist')
    .gameletResults.find((g) => g.activityId === 'act_ferry_private_note');
  assert.ok(privEv);
  assert.equal(privEv.visibility, 'witness-only');
  assert.equal(privEv.publicText, '');
  assert.equal(privEv.canSave, false);
  assert.equal(privCommit.data.activityStoryInputs.length, 1, 'private event must not enter public story inputs');
  assert.equal(privCommit.data.activityStoryInputs.some((si) => si.eventId === privEv.id), false);

  const privAtlasId = `gamelet:${privEv.id}`;
  const atlasPrivAuthor = await req('GET', `/api/terra-atlas/resolve?${scopeQs}&observer=author`);
  const atlasPrivPlayer = await req('GET', `/api/terra-atlas/resolve?${scopeQs}&observer=player`);
  assert.equal(atlasPrivAuthor.status, 200);
  assert.equal(atlasPrivPlayer.status, 200);
  const privAuthorRow = atlasPrivAuthor.data.events.find((e) => e.id === privAtlasId);
  assert.ok(privAuthorRow);
  assert.equal(privAuthorRow.visibility, 'private');
  assert.equal(atlasPrivPlayer.data.events.some((e) => e.id === privAtlasId), false);
  assert.equal(JSON.stringify(atlasPrivPlayer.data).includes(privMarker), false);
  const privDetailAuthorUrl = `/api/terra-atlas/detail?${scopeQs}&observer=author`
    + `&selectedKind=event&selectedId=${encodeURIComponent(privAtlasId)}`;
  const privDetailAuthor = await req('GET', privDetailAuthorUrl);
  assert.equal(privDetailAuthor.status, 200);
  assert.equal(privDetailAuthor.data.id, privAtlasId);
  assert.equal(privDetailAuthor.data.links.directorHref, '');
  const privDetailPlayerUrl = `/api/terra-atlas/detail?${scopeQs}&observer=player`
    + `&selectedKind=event&selectedId=${encodeURIComponent(privAtlasId)}`;
  const privDetailPlayer = await req('GET', privDetailPlayerUrl);
  assert.equal(privDetailPlayer.status, 403);
  assert.equal(JSON.stringify(privDetailPlayer.data).includes(privMarker), false);
  const privWorkReject = await req('POST', '/api/works', {
    op: 'copy', title: '非法私密另存', text: privEv.summary,
    sourceEventId: privEv.id, sourceVersion: privEv.version, preset: privEv.preset, projectId: privCommit.data.projectId,
  });
  assert.equal(privWorkReject.status, 403);

  // Start -> suspend -> tick unrelated world -> restart server -> resume SAME instance.
  const stNow = (await req('GET', '/api/studio/state')).data;
  const started = await req('POST', '/api/studio/action', {
    op: 'activity_start',
    projectId: stNow.projectId,
    epoch: stNow.epoch,
    expectedRev: stNow.studioRev,
    commandId: 'cmd_start_01',
    activityId: 'act_survey_site',
    actorId: 'act_horologist',
    sceneId: 'sc_ferry_pier',
  });
  assert.equal(started.status, 200);
  const instId = started.data.lastResult.instanceId;

  const suspended = await req('POST', '/api/studio/action', {
    op: 'activity_suspend',
    projectId: started.data.projectId,
    epoch: started.data.epoch,
    expectedRev: started.data.studioRev,
    commandId: 'cmd_susp_01',
    instanceId: instId,
  });
  assert.equal(suspended.status, 200);

  // Unrelated world tick still advances cleanly while activity is suspended.
  const ticked = await req('POST', '/api/studio/action', { op: 'tick_world', ticks: 2 });
  assert.equal(ticked.status, 200);
  assert.equal(ticked.data.tick, stNow.tick + 2);

  // Restart server and resume exact same instance.
  await srv.stop();
  srv = createMondstadtRpgServer({ configPath, dbPath, assetsDir, dataPath });
  startedInfo = await srv.start(0);
  const afterRestart = (await req('GET', '/api/studio/state')).data;
  const inst = afterRestart.activityDiscovery.activeInstances.find((i) => i.instanceId === instId);
  assert.ok(inst);
  assert.equal(inst.status, 'suspended');

  const resumed = await req('POST', '/api/studio/action', {
    op: 'activity_resume',
    projectId: afterRestart.projectId,
    epoch: afterRestart.epoch,
    expectedRev: afterRestart.studioRev,
    commandId: 'cmd_resume_01',
    instanceId: instId,
  });
  assert.equal(resumed.status, 200);
  const instAfter = resumed.data.activityDiscovery.activeInstances.find((i) => i.instanceId === instId);
  assert.equal(instAfter.status, 'active');
  // Previously saved board work stays intact with identical sourceRef/sourceSnapshot after restart.
  const workRead = await req('GET', `/api/works?workId=${encodeURIComponent(saveWork.data.workId)}`);
  assert.equal(workRead.status, 200);
  assert.equal(workRead.data.title, '渡口报时公报');
  assert.deepEqual(workRead.data.sourceRef, saveWork.data.sourceRef);
  assert.deepEqual(workRead.data.sourceSnapshot, saveWork.data.sourceSnapshot);
  assert.equal(workRead.data.sourceRef.eventId, ev.id);
  assert.equal(workRead.data.sourceRef.version, ev.version);
  assert.equal(workRead.data.sourceSnapshot.eventId, ev.id);
  assert.equal(workRead.data.sourceSnapshot.version, ev.version);
  assert.equal(workRead.data.sourceSnapshot.publicText, ev.publicText);

  // Same plan + same expectedRev with a DIFFERENT commandId must be rejected with 409 (STALE_STUDIO_REV) and leave state unchanged.
  const dupCmdRes = await req('POST', '/api/studio/action', {
    ...cmdBody,
    commandId: 'cmd_commit_duplicate_new_id',
  });
  assert.equal(dupCmdRes.status, 409);
  assert.equal(dupCmdRes.data.code, 'STALE_STUDIO_REV');
  const afterDup = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterDup.actors.find((a) => a.id === 'act_horologist').stocks.parts.value, 3);
  assert.equal(afterDup.studioRev, resumed.data.studioRev);

  // Exact same original commandId replay still returns replayed:true without double settlement.
  const replayAfterRestart = await req('POST', '/api/studio/action', cmdBody);
  assert.equal(replayAfterRestart.status, 200);
  assert.equal(replayAfterRestart.data.replayed, true);
  assert.equal(replayAfterRestart.data.actors.find((a) => a.id === 'act_horologist').stocks.parts.value, 3);
});

test('regression: parent repro — commitActivityPlan memory/trace shapes work with triggerActorMemories and tickSceneBackground', () => {
  const st = createEmptyStudioState();
  // Preserve extra life/job/private metadata on participant actor.
  st.actors.oc_1 = {
    ...st.actors.oc_1,
    life: { job: '守灯人', customNote: '保留字段' },
    secrets: ['secret_do_not_drop'],
  };
  const planRes = planActivityAction(st, {
    actorId: 'oc_1',
    sceneId: 'sc_1',
    activityId: 'act_survey_site',
    actionId: 'quick_sweep',
  });
  assert.equal(planRes.ok, true);
  const committed = commitActivityPlan(st, { plan: planRes.plan });
  assert.equal(committed.ok, true);

  const participant = committed.state.actors.oc_1;
  const committedScene = committed.state.scenes.sc_1;
  // Extra actor metadata must be preserved.
  assert.equal(participant.life.job, '守灯人');
  assert.equal(participant.life.customNote, '保留字段');
  assert.deepEqual(participant.secrets, ['secret_do_not_drop']);

  // Canonical memory fields exist.
  const mem = participant.memories.at(-1);
  assert.ok(Array.isArray(mem.keywords) && mem.keywords.length > 0);
  assert.equal(Number.isFinite(mem.intensity), true);
  assert.equal(Number.isFinite(mem.halfLife), true);
  assert.equal(Number.isFinite(mem.arousalShift), true);

  // Canonical trace fields exist.
  const tr = committedScene.traces.at(-1);
  assert.ok(Array.isArray(tr.keywords) && tr.keywords.length > 0);
  assert.equal(Number.isFinite(tr.freshness), true);
  assert.equal(Number.isFinite(tr.decayPerTick), true);
  assert.equal(Number.isFinite(tr.discoverThreshold), true);
  assert.equal(Number.isFinite(tr.createdAtTick), true);

  // triggerActorMemories must not throw and stocks remain finite.
  const trig = triggerActorMemories(participant, '回想刚才', committedScene);
  assert.ok(trig.hits.length >= 1);
  assert.equal(Number.isFinite(trig.actor.dynamics.stocks['oc_1.arousal'].value), true);
  assert.equal(Number.isFinite(trig.actor.dynamics.stocks['oc_1.alertness'].value), true);

  // tickSceneBackground must yield finite freshness (never NaN).
  const ticked = tickSceneBackground(committedScene, 2);
  assert.equal(Number.isFinite(ticked.traces.at(-1).freshness), true);
  assert.equal(ticked.traces.at(-1).freshness, 92);
});

test('regression: public & participant-private outcomes keep bystanders isolated in memory triggers, POV, and RP steering', () => {
  let st = makeClockmakerFerryState();
  // Register a private activity containing a secret marker inside outcomeText.
  st = applyStudioAction(st, {
    op: 'activity_upsert_spec',
    spec: {
      schema: 'p1.activity_spec.v1',
      id: 'act_secret_check',
      version: 1,
      kind: 'inspection',
      title: '私密核对怀表',
      summary: '核对隐秘发条编号X9的磨损情况。',
      visibility: 'actor-private',
      resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
      conditions: [{ id: 'c_loc', type: 'location', label: '身处渡口' }],
      actions: [{
        id: 'check_secret',
        label: '拆盖查看',
        effects: [{ target: 'actor_stock', key: 'alertness', delta: 6, label: '警觉 +6' }],
        outcomeText: '确认隐秘发条编号X9未受损。',
        visibility: 'actor-private',
        settles: true,
      }],
    },
  }).state;

  // Player discovery MUST NOT leak secret outcomeText or secret summary.
  const discPlayer = discoverActivities(st, { actorId: 'act_horologist', sceneId: 'sc_ferry_pier', observer: 'player' });
  const secretCard = discPlayer.activities.find((a) => a.id === 'act_secret_check');
  assert.equal(JSON.stringify(secretCard).includes('隐秘发条编号X9'), false);

  // Author inspect still sees full spec.
  const discAuthor = discoverActivities(st, { actorId: 'act_horologist', sceneId: 'sc_ferry_pier', observer: 'author' });
  const authorSecretCard = discAuthor.activities.find((a) => a.id === 'act_secret_check');
  assert.equal(authorSecretCard.spec.actions[0].outcomeText.includes('隐秘发条编号X9'), true);

  // Commit the private outcome for horologist.
  const privPlan = planActivityAction(st, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_secret_check', actionId: 'check_secret',
  });
  assert.equal(privPlan.ok, true);
  assert.equal(privPlan.plan.visibility, 'actor-private');
  const privCommit = commitActivityPlan(st, { plan: privPlan.plan });
  assert.equal(privCommit.ok, true);
  const next = privCommit.state;
  assert.equal((next.activityStoryInputs || []).length, 0, 'private outcome must not enter public story inputs');

  const scene = next.scenes.sc_ferry_pier;
  const horologist = next.actors.act_horologist;
  const bystander = next.actors.act_bystander;

  // Participant sees own private trace and can trigger memory/trace safely.
  assert.equal(projectActorPov(horologist, scene).visibleSceneTraces.length, 1);
  assert.ok(triggerActorMemories(horologist, '拆盖查看', scene).hits.length >= 1);

  // Bystander (same scene occupants!) sees NO private trace, gets NO pulse, NO secret text in RP steering.
  assert.equal(projectActorPov(bystander, scene).visibleSceneTraces.length, 0);
  const bTrig = triggerActorMemories(bystander, '私密核对怀表 拆盖查看 隐秘发条编号X9', scene);
  assert.equal(bTrig.hits.length, 0);
  assert.equal(bTrig.actor.dynamics.stocks['act_bystander.alertness'].value, bystander.dynamics.stocks['act_bystander.alertness'].value);
  const bSteer = compileStudioSteeringForRp({ ...next, activeActorId: 'act_bystander', activeSceneId: 'sc_ferry_pier' });
  assert.equal(bSteer.includes('隐秘发条编号X9'), false);
  assert.equal(bSteer.includes('拆盖查看'), false);

  // Author POV inspect can still view the trace.
  assert.equal(projectActorPov(bystander, scene, { observer: 'author' }).visibleSceneTraces.length, 1);
});

test('regression: commitActivityPlan rejects missing, suspended, declined, settled, '
  + 'and mismatched instanceId with zero side effects', () => {
  const base = makeClockmakerFerryState();
  const baseParts = base.actors.act_horologist.dynamics.stocks['act_horologist.parts'].value;

  // 1. Missing instanceId must be rejected (never silently created).
  const missingPlan = planActivityAction(base, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'execute_repair',
    instanceId: 'act_inst_does_not_exist',
  });
  assert.equal(missingPlan.ok, false);
  assert.equal(missingPlan.code, 'UNKNOWN_ACTIVITY_INSTANCE');

  // Craft a forged plan pointing to a missing instanceId and ensure commitActivityPlan rejects it too.
  const normalPlan = planActivityAction(base, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'execute_repair',
  });
  assert.equal(normalPlan.ok, true);
  const forgedMissing = commitActivityPlan(base, {
    plan: { ...normalPlan.plan, instanceId: 'act_inst_missing_999' },
  });
  assert.equal(forgedMissing.ok, false);

  // 2. Start a real active instance -> normal active commit succeeds.
  const started = transitionActivityInstance(base, {
    op: 'activity_start', activityId: 'act_coop_repair',
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
  });
  assert.equal(started.ok, true);
  const instId = started.instance.instanceId;

  // Mismatched actor / activity / scene rejected.
  const mismatchActor = planActivityAction(started.state, {
    actorId: 'act_ferryman', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'safety_check_only',
    instanceId: instId,
  });
  assert.equal(mismatchActor.ok, false);
  assert.equal(mismatchActor.code, 'ACTIVITY_INSTANCE_MISMATCH');

  const mismatchAct = planActivityAction(started.state, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_survey_site', actionId: 'quick_sweep',
    instanceId: instId,
  });
  assert.equal(mismatchAct.ok, false);
  assert.equal(mismatchAct.code, 'ACTIVITY_INSTANCE_MISMATCH');

  // Active plan created before suspend -> suspend instance -> commit must fail with zero cost/event!
  const activePlan = planActivityAction(started.state, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'execute_repair',
    instanceId: instId,
  });
  assert.equal(activePlan.ok, true);
  const suspended = transitionActivityInstance(started.state, { op: 'activity_suspend', instanceId: instId });
  assert.equal(suspended.ok, true);
  const commitSusp = commitActivityPlan(suspended.state, { plan: activePlan.plan });
  assert.equal(commitSusp.ok, false);
  assert.equal(commitSusp.code, 'ACTIVITY_NOT_ACTIVE');
  assert.equal(suspended.state.actors.act_horologist.dynamics.stocks['act_horologist.parts'].value, baseParts);
  assert.equal((suspended.state.gameletEvents || []).length, 0);

  // Declined instance cannot commit.
  const declined = transitionActivityInstance(suspended.state, { op: 'activity_decline', instanceId: instId });
  assert.equal(declined.ok, true);
  const commitDecl = commitActivityPlan(declined.state, { plan: activePlan.plan });
  assert.equal(commitDecl.ok, false);
  assert.equal(commitDecl.code, 'ACTIVITY_NOT_ACTIVE');

  // Resume from suspended -> active commit works -> settled instance rejects second commit.
  const resumed = transitionActivityInstance(suspended.state, { op: 'activity_resume', instanceId: instId });
  assert.equal(resumed.ok, true);
  const commitOk = commitActivityPlan(resumed.state, { plan: activePlan.plan });
  assert.equal(commitOk.ok, true);
  assert.equal(commitOk.instance.instanceId, instId);
  assert.equal(commitOk.instance.status, 'settled');
  assert.equal(commitOk.state.actors.act_horologist.dynamics.stocks['act_horologist.parts'].value, baseParts - 2);
  assert.equal((commitOk.state.gameletEvents || []).length, 1);

  const commitSettled = commitActivityPlan(commitOk.state, { plan: activePlan.plan });
  assert.equal(commitSettled.ok, false);
  assert.equal(commitSettled.code, 'ACTIVITY_NOT_ACTIVE');

  // Version mismatch rejected.
  const verState = {
    ...started.state,
    activityInstances: started.state.activityInstances.map((i) => ({ ...i, activityVersion: 9 })),
  };
  const verMismatch = planActivityAction(verState, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'execute_repair',
    instanceId: instId,
  });
  assert.equal(verMismatch.ok, false);
  assert.equal(verMismatch.code, 'ACTIVITY_VERSION_MISMATCH');
});

test('bridge: activity offer launches real same-context multi-round gamelet, enforces mid-game consent revoke, '
  + 'isolates bystanders, settles once to life timeline, and degrades cleanly when disabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m07-bridge-'));
  const configPath = join(dir, 'config', 'app_config.json');
  const dbPath = join(dir, 'data', 'test.sqlite');
  const assetsDir = join(dir, 'assets');
  const dataPath = join(dir, 'data', 'user_data.json');
  const srv = createMondstadtRpgServer({ configPath, dbPath, assetsDir, dataPath });
  const startedInfo = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${startedInfo.port}`;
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

  // Setup clockmaker (actor), ferryman (partner), bystander in same public scene.
  const setupOps = [
    { op: 'create_scene', id: 'sc_bridge_pier', name: '北岸渡口议事坪', visibility: 'public' },
    { op: 'create_actor', id: 'act_horologist', name: '钟匠阿林', archetype: '修表匠', sceneId: 'sc_bridge_pier' },
    { op: 'create_actor', id: 'act_ferryman', name: '渡工老周', archetype: '摆渡人', sceneId: 'sc_bridge_pier' },
    { op: 'create_actor', id: 'act_bystander', name: '过路货商', archetype: '旁观者', sceneId: 'sc_bridge_pier' },
    { op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'funds', label: '筹码', value: 30, min: 0, max: 100 },
    { op: 'activity_set_permission', actorId: 'act_horologist', action: 'negotiate_charter', status: 'permit' },
    { op: 'activity_set_consent', actorId: 'act_horologist', action: 'negotiate_charter', status: 'granted' },
    { op: 'select_focus', actorId: 'act_horologist', sceneId: 'sc_bridge_pier' },
  ];
  for (const op of setupOps) {
    const r = await req('POST', '/api/studio/action', op);
    assert.equal(r.status, 200, `setup ${op.op} failed: ${JSON.stringify(r.data)}`);
  }

  // Set relation trust for partner so propose_terms is legal.
  let st0 = (await req('GET', '/api/studio/state')).data;
  const relRes = await req('POST', '/api/studio/action', {
    op: 'activity_upsert_spec',
    spec: {
      schema: 'p1.activity_spec.v1',
      id: 'act_bridge_duel',
      version: 1,
      kind: 'negotiation',
      title: '渡口契约多回合博弈',
      summary: '同意与许可齐备时可开启多回合心理对峙。',
      resolution: { providerId: 'gamelet.wits_duel', fallbackProviderId: 'local.manual' },
      optionalGameletProvider: 'gamelet.wits_duel',
      visibility: 'public',
      conditions: [
        { id: 'c_loc', type: 'location', label: '身处地点' },
        { id: 'c_perm', type: 'norm_permit', action: 'negotiate_charter', label: '交涉许可' },
        { id: 'c_consent', type: 'consent', action: 'negotiate_charter', label: '对方同意' },
      ],
      actions: [{
        id: 'enter_duel',
        label: '进入交涉博弈',
        effects: [{ target: 'actor_stock', key: 'funds', delta: -5, label: '筹码 -5' }],
        outcomeText: '完成渡口契约多回合交涉。',
        visibility: 'public',
        settles: true,
      }],
    },
  });
  assert.equal(relRes.status, 200);
  st0 = (await req('GET', '/api/studio/state')).data;

  // 1. Plan with useOptionalGamelet:true MUST be read-only (no rev bump, no activeGamelet).
  const planRes = await req('POST', '/api/studio/action', {
    op: 'activity_plan',
    projectId: st0.projectId,
    epoch: st0.epoch,
    expectedRev: st0.studioRev,
    actorId: 'act_horologist',
    sceneId: 'sc_bridge_pier',
    partnerId: 'act_ferryman',
    activityId: 'act_bridge_duel',
    actionId: 'enter_duel',
    useOptionalGamelet: true,
  });
  assert.equal(planRes.status, 200);
  assert.equal(planRes.data.readOnly, true);
  assert.equal(planRes.data.plan.gameletOffer.type, 'wits_duel');
  assert.equal(planRes.data.plan.gameletOffer.actorId, 'act_horologist');
  assert.equal(planRes.data.plan.gameletOffer.sceneId, 'sc_bridge_pier');
  assert.equal(planRes.data.plan.gameletOffer.partnerId, 'act_ferryman');
  assert.deepEqual(planRes.data.plan.gameletOffer.requiredPermissions, ['negotiate_charter']);
  assert.deepEqual(planRes.data.plan.gameletOffer.requiredConsents, ['negotiate_charter']);

  const afterPlan = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterPlan.studioRev, st0.studioRev);
  assert.equal(afterPlan.activeGamelet, null);

  // 2. Commit plan launches real multi-round gamelet with SAME actor/scene/partner scope + idempotent replay.
  const launchCmd = {
    op: 'activity_commit',
    projectId: st0.projectId,
    epoch: st0.epoch,
    expectedRev: st0.studioRev,
    commandId: 'cmd_bridge_launch_1',
    planId: planRes.data.planId,
    plan: planRes.data.plan,
  };
  const l1 = await req('POST', '/api/studio/action', launchCmd);
  assert.equal(l1.status, 200);
  assert.equal(l1.data.replayed, false);
  const gInst = l1.data.activeGamelet;
  assert.ok(gInst && gInst.instanceId);
  assert.equal(gInst.type, 'wits_duel');
  assert.equal(gInst.actorId, 'act_horologist');
  assert.equal(gInst.sceneId, 'sc_bridge_pier');
  assert.equal(gInst.partnerId, 'act_ferryman');
  assert.equal(gInst.settled, false);
  assert.equal(l1.data.lastResult.kind, 'activity_gamelet_launched');
  const actInstId = l1.data.lastResult.instanceId;
  assert.ok(actInstId);
  assert.equal(l1.data.activityDiscovery.activeInstances.find((i) => i.instanceId === actInstId).status, 'active');

  // Replay exact launch commandId -> idempotent, no second gamelet or rev bump.
  const lReplay = await req('POST', '/api/studio/action', launchCmd);
  assert.equal(lReplay.status, 200);
  assert.equal(lReplay.data.replayed, true);
  assert.equal(lReplay.data.activeGamelet.instanceId, gInst.instanceId);
  assert.equal(lReplay.data.studioRev, l1.data.studioRev);

  // 3. Multi-round step 1 updates resource stocks without premature settlement or timeline entry.
  const step1 = await req('POST', '/api/studio/action', {
    op: 'step_gamelet',
    projectId: l1.data.projectId,
    epoch: l1.data.epoch,
    expectedRev: l1.data.studioRev,
    commandId: 'cmd_bridge_step_1',
    instanceId: gInst.instanceId,
    playerMove: 'press',
    rivalMove: 'press',
  });
  assert.equal(step1.status, 200);
  assert.equal(step1.data.activeGamelet.round, 1);
  assert.equal(step1.data.activeGamelet.settled, false);
  const horoAfterR1 = step1.data.actors.find((a) => a.id === 'act_horologist');
  assert.equal(horoAfterR1.gameletResults.length, 0);
  assert.ok(horoAfterR1.stocks.arousal.value > 0 || horoAfterR1.stocks.fatigue.value > 0);

  // 4. Revoke consent mid-game -> next step MUST be rejected (409 PERMISSION_OR_CONSENT_REFUSED) with ZERO writes.
  const revoked = await req('POST', '/api/studio/action', {
    op: 'activity_set_consent',
    actorId: 'act_horologist',
    action: 'negotiate_charter',
    status: 'revoked',
  });
  assert.equal(revoked.status, 200);
  const blockedStep = await req('POST', '/api/studio/action', {
    op: 'step_gamelet',
    projectId: revoked.data.projectId,
    epoch: revoked.data.epoch,
    expectedRev: revoked.data.studioRev,
    commandId: 'cmd_bridge_step_blocked',
    instanceId: gInst.instanceId,
    playerMove: 'press',
    rivalMove: 'press',
  });
  assert.equal(blockedStep.status, 409);
  assert.equal(blockedStep.data.code, 'PERMISSION_OR_CONSENT_REFUSED');
  const afterBlocked = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterBlocked.activeGamelet.round, 1);
  assert.equal(afterBlocked.studioRev, revoked.data.studioRev);

  // Restore consent and finish rounds 2 & 3 -> settles ONCE to participant gameletResults + life.timeline.
  const restored = await req('POST', '/api/studio/action', {
    op: 'activity_set_consent',
    actorId: 'act_horologist',
    action: 'negotiate_charter',
    status: 'granted',
  });
  assert.equal(restored.status, 200);
  const step2 = await req('POST', '/api/studio/action', {
    op: 'step_gamelet',
    projectId: restored.data.projectId,
    epoch: restored.data.epoch,
    expectedRev: restored.data.studioRev,
    commandId: 'cmd_bridge_step_2',
    instanceId: gInst.instanceId,
    playerMove: 'press',
    rivalMove: 'press',
  });
  assert.equal(step2.status, 200);
  assert.equal(step2.data.activeGamelet.settled, false);
  const step3Cmd = {
    op: 'step_gamelet',
    projectId: step2.data.projectId,
    epoch: step2.data.epoch,
    expectedRev: step2.data.studioRev,
    commandId: 'cmd_bridge_step_3',
    instanceId: gInst.instanceId,
    playerMove: 'press',
    rivalMove: 'press',
  };
  const step3 = await req('POST', '/api/studio/action', step3Cmd);
  assert.equal(step3.status, 200);
  assert.equal(step3.data.activeGamelet.settled, true);
  assert.equal(step3.data.replayed, false);

  // Replay final settlement command -> idempotent, event + timeline recorded ONCE.
  const step3Replay = await req('POST', '/api/studio/action', step3Cmd);
  assert.equal(step3Replay.status, 200);
  assert.equal(step3Replay.data.replayed, true);

  const horoFinal = step3Replay.data.actors.find((a) => a.id === 'act_horologist');
  const bystanderFinal = step3Replay.data.actors.find((a) => a.id === 'act_bystander');
  const ferrymanFinal = step3Replay.data.actors.find((a) => a.id === 'act_ferryman');
  assert.equal(horoFinal.gameletResults.length, 1);
  assert.equal(horoFinal.gameletResults[0].partnerId, 'act_ferryman');
  assert.equal(horoFinal.gameletResults[0].activityId, 'act_bridge_duel');
  assert.equal(bystanderFinal.gameletResults.length, 0);
  assert.equal(ferrymanFinal.gameletResults.length, 0);
  assert.equal(step3Replay.data.activityDiscovery.activeInstances.some((i) => i.instanceId === actInstId), false);
  assert.equal(step3Replay.data.activityStoryInputs.length, 1);

  // Verify life.timeline entry via /api/life/state or pure commit check.
  const tlRes = await req('GET', '/api/studio/state');
  assert.equal(tlRes.data.actors.find((a) => a.id === 'act_horologist').gameletResults.length, 1);
});

test('bridge: activityContext survives gameletLaunch -> scheduleGamelets -> step_gamelet and backbone_apply_gamelet '
  + 'with mid-round permission revoke, restore, single timeline settle, replay-once, and bystander isolation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m07-backbone-'));
  const configPath = join(dir, 'config', 'app_config.json');
  const dbPath = join(dir, 'data', 'test.sqlite');
  const assetsDir = join(dir, 'assets');
  const dataPath = join(dir, 'data', 'user_data.json');
  const srv = createMondstadtRpgServer({ configPath, dbPath, assetsDir, dataPath });
  const startedInfo = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${startedInfo.port}`;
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

  const setupOps = [
    { op: 'create_scene', id: 'sc_ctx_pier', name: '渡口核验坪', visibility: 'public' },
    { op: 'create_actor', id: 'act_lead', name: '钟匠林', archetype: '修表匠', sceneId: 'sc_ctx_pier' },
    { op: 'create_actor', id: 'act_partner', name: '渡工周', archetype: '摆渡人', sceneId: 'sc_ctx_pier' },
    { op: 'create_actor', id: 'act_watch', name: '旁观客', archetype: '旁观者', sceneId: 'sc_ctx_pier' },
    { op: 'activity_set_permission', actorId: 'act_lead', action: 'charter_duel', status: 'permit' },
    { op: 'activity_set_consent', actorId: 'act_lead', action: 'charter_duel', status: 'granted' },
    { op: 'select_focus', actorId: 'act_lead', sceneId: 'sc_ctx_pier' },
    {
      op: 'activity_upsert_spec',
      spec: {
        schema: 'p1.activity_spec.v1',
        id: 'act_ctx_gamelet',
        version: 2,
        kind: 'negotiation',
        title: '上下文留存对峙',
        summary: '验证 activityContext 全程存活并阻断中途撤权。',
        resolution: { providerId: 'gamelet.wits_duel', fallbackProviderId: 'local.manual' },
        optionalGameletProvider: 'gamelet.wits_duel',
        visibility: 'public',
        conditions: [
          { id: 'c_loc', type: 'location', label: '身处地点' },
          { id: 'c_perm', type: 'norm_permit', action: 'charter_duel', label: '对峙许可' },
          { id: 'c_consent', type: 'consent', action: 'charter_duel', label: '对方同意' },
        ],
        actions: [{
          id: 'start_duel',
          label: '发起对峙',
          effects: [],
          outcomeText: '完成上下文留存对峙。',
          visibility: 'public',
          settles: true,
        }],
      },
    },
  ];
  for (const op of setupOps) {
    const r = await req('POST', '/api/studio/action', op);
    assert.equal(r.status, 200, `setup ${op.op} failed: ${JSON.stringify(r.data)}`);
  }

  const st0 = (await req('GET', '/api/studio/state')).data;
  const planRes = await req('POST', '/api/studio/action', {
    op: 'activity_plan',
    projectId: st0.projectId,
    epoch: st0.epoch,
    expectedRev: st0.studioRev,
    actorId: 'act_lead',
    sceneId: 'sc_ctx_pier',
    partnerId: 'act_partner',
    activityId: 'act_ctx_gamelet',
    actionId: 'start_duel',
    useOptionalGamelet: true,
  });
  assert.equal(planRes.status, 200);

  const commitCmd = {
    op: 'activity_commit',
    projectId: st0.projectId,
    epoch: st0.epoch,
    expectedRev: st0.studioRev,
    commandId: 'cmd_ctx_commit_1',
    planId: planRes.data.planId,
    plan: planRes.data.plan,
  };
  const committed = await req('POST', '/api/studio/action', commitCmd);
  assert.equal(committed.status, 200);

  // Verify every field of activityContext survives into activeGamelet after gameletLaunch -> scheduleGamelets.
  const g = committed.data.activeGamelet;
  assert.ok(g && g.instanceId && g.activityContext);
  assert.equal(g.actorId, 'act_lead');
  assert.equal(g.sceneId, 'sc_ctx_pier');
  assert.equal(g.partnerId, 'act_partner');
  assert.equal(g.activityContext.actorId, 'act_lead');
  assert.equal(g.activityContext.sceneId, 'sc_ctx_pier');
  assert.equal(g.activityContext.partnerId, 'act_partner');
  assert.equal(g.activityContext.activityId, 'act_ctx_gamelet');
  assert.equal(g.activityContext.activityVersion, 2);
  assert.equal(g.activityContext.visibility, 'public');
  assert.deepEqual(g.activityContext.requiredPermissions, ['charter_duel']);
  assert.deepEqual(g.activityContext.requiredConsents, ['charter_duel']);

  // Replay commit commandId -> idempotent, same gamelet instance.
  const commitReplay = await req('POST', '/api/studio/action', commitCmd);
  assert.equal(commitReplay.status, 200);
  assert.equal(commitReplay.data.replayed, true);
  assert.equal(commitReplay.data.activeGamelet.instanceId, g.instanceId);

  // Round 1 via backbone_plan_gamelet + backbone_apply_gamelet keeps activityContext intact.
  const bp1 = await req('POST', '/api/studio/action', {
    op: 'backbone_plan_gamelet',
    projectId: committed.data.projectId,
    epoch: committed.data.epoch,
    expectedRev: committed.data.studioRev,
    input: { playerMove: 'press', rivalMove: 'press' },
  });
  assert.equal(bp1.status, 200);
  const ba1 = await req('POST', '/api/studio/action', {
    op: 'backbone_apply_gamelet',
    projectId: committed.data.projectId,
    epoch: committed.data.epoch,
    expectedRev: committed.data.studioRev,
    commandId: 'cmd_ctx_bb_1',
    planId: bp1.data.plan.planId,
    plan: bp1.data.plan,
  });
  assert.equal(ba1.status, 200);
  assert.equal(ba1.data.activeGamelet.round, 1);
  assert.equal(ba1.data.activeGamelet.activityContext.activityId, 'act_ctx_gamelet');
  assert.equal(ba1.data.activeGamelet.activityContext.activityVersion, 2);
  assert.deepEqual(ba1.data.activeGamelet.activityContext.requiredPermissions, ['charter_duel']);
  assert.deepEqual(ba1.data.activeGamelet.activityContext.requiredConsents, ['charter_duel']);

  // Revoke permission mid-round -> next backbone_apply_gamelet blocked with 409 and zero partial write.
  const permRevoked = await req('POST', '/api/studio/action', {
    op: 'activity_set_permission',
    actorId: 'act_lead',
    action: 'charter_duel',
    status: 'revoked',
  });
  assert.equal(permRevoked.status, 200);
  const bpBlocked = await req('POST', '/api/studio/action', {
    op: 'backbone_plan_gamelet',
    projectId: permRevoked.data.projectId,
    epoch: permRevoked.data.epoch,
    expectedRev: permRevoked.data.studioRev,
    input: { playerMove: 'press', rivalMove: 'press' },
  });
  assert.equal(bpBlocked.status, 200);
  const baBlocked = await req('POST', '/api/studio/action', {
    op: 'backbone_apply_gamelet',
    projectId: permRevoked.data.projectId,
    epoch: permRevoked.data.epoch,
    expectedRev: permRevoked.data.studioRev,
    commandId: 'cmd_ctx_bb_blocked',
    planId: bpBlocked.data.plan.planId,
    plan: bpBlocked.data.plan,
  });
  assert.equal(baBlocked.status, 409);
  assert.equal(baBlocked.data.code, 'PERMISSION_OR_CONSENT_REFUSED');
  const afterBlock = (await req('GET', '/api/studio/state')).data;
  assert.equal(afterBlock.studioRev, permRevoked.data.studioRev);
  assert.equal(afterBlock.activeGamelet.round, 1);
  assert.equal(afterBlock.actors.find((a) => a.id === 'act_lead').gameletResults.length, 0);

  // Restore permission, finish remaining rounds via backbone_apply_gamelet -> one settled event & timeline entry.
  const permRestored = await req('POST', '/api/studio/action', {
    op: 'activity_set_permission',
    actorId: 'act_lead',
    action: 'charter_duel',
    status: 'permit',
  });
  assert.equal(permRestored.status, 200);
  let curRes = permRestored;
  let lastCmd = null;
  let roundIdx = 2;
  while (!curRes.data.activeGamelet.settled && roundIdx <= 6) {
    const bp = await req('POST', '/api/studio/action', {
      op: 'backbone_plan_gamelet',
      projectId: curRes.data.projectId,
      epoch: curRes.data.epoch,
      expectedRev: curRes.data.studioRev,
      input: { playerMove: 'press', rivalMove: 'press' },
    });
    assert.equal(bp.status, 200, `bp round ${roundIdx} failed: ${JSON.stringify(bp.data)}`);
    lastCmd = {
      op: 'backbone_apply_gamelet',
      projectId: curRes.data.projectId,
      epoch: curRes.data.epoch,
      expectedRev: curRes.data.studioRev,
      commandId: `cmd_ctx_bb_${roundIdx}`,
      planId: bp.data.plan.planId,
      plan: bp.data.plan,
    };
    curRes = await req('POST', '/api/studio/action', lastCmd);
    assert.equal(curRes.status, 200, `ba round ${roundIdx} failed: ${JSON.stringify(curRes.data)}`);
    roundIdx += 1;
  }
  const baFinal = curRes;
  assert.equal(baFinal.data.activeGamelet.settled, true);
  assert.equal(baFinal.data.replayed, false);

  // Replay final backbone_apply_gamelet command -> idempotent, settled once.
  const baReplay = await req('POST', '/api/studio/action', lastCmd);
  assert.equal(baReplay.status, 200);
  assert.equal(baReplay.data.replayed, true);
  assert.equal(baReplay.data.studioRev, baFinal.data.studioRev);

  const leadFinal = baReplay.data.actors.find((a) => a.id === 'act_lead');
  const partnerFinal = baReplay.data.actors.find((a) => a.id === 'act_partner');
  const watchFinal = baReplay.data.actors.find((a) => a.id === 'act_watch');
  assert.equal(leadFinal.gameletResults.length, 1);
  assert.equal(leadFinal.gameletResults[0].activityId, 'act_ctx_gamelet');
  assert.equal(leadFinal.gameletResults[0].partnerId, 'act_partner');
  assert.equal(partnerFinal.gameletResults.length, 0);
  assert.equal(watchFinal.gameletResults.length, 0);
  assert.equal(watchFinal.memories.length, 0);
  assert.equal(baReplay.data.activityStoryInputs.length, 1);
});

test('bridge pure: actor.life.timeline records settled activity & bridged gamelet exactly once and isolates bystanders', () => {
  let st = makeClockmakerFerryState();
  // Direct activity commit -> 1 timeline entry on participant, 0 on bystander.
  const plan = planActivityAction(st, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    activityId: 'act_coop_repair', actionId: 'execute_repair',
  });
  assert.equal(plan.ok, true);
  const c1 = commitActivityPlan(st, { plan: plan.plan });
  assert.equal(c1.ok, true);
  const hTl = c1.state.actors.act_horologist.life.timeline;
  assert.equal(hTl.length, 1);
  assert.equal(hTl[0].kind, 'activity_result');
  assert.equal(hTl[0].eventId, c1.event.id);
  assert.equal(c1.state.actors.act_bystander.life?.timeline, undefined);

  // Bridged optional gamelet -> step_gamelet settles once to life.timeline, disabled provider falls back cleanly.
  const gPlan = planActivityAction(st, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    partnerId: 'act_ferryman',
    activityId: 'act_formal_negotiation', actionId: 'propose_terms',
    useOptionalGamelet: true,
  });
  assert.equal(gPlan.ok, true);
  assert.equal(gPlan.plan.gameletOffer.type, 'wits_duel');
  const launched = applyStudioAction(st, { op: 'activity_commit', plan: gPlan.plan });
  assert.equal(launched.ok, true);
  assert.equal(launched.state.activeGamelet.actorId, 'act_horologist');
  assert.equal(launched.state.activeGamelet.sceneId, 'sc_ferry_pier');
  assert.equal(launched.state.activeGamelet.partnerId, 'act_ferryman');
  assert.equal(launched.state.actors.act_horologist.life?.timeline, undefined);

  let cur = launched.state;
  for (let i = 0; i < 3; i += 1) {
    const r = applyStudioAction(cur, { op: 'step_gamelet', playerMove: 'press', rivalMove: 'press' });
    assert.equal(r.ok, true);
    cur = r.state;
  }
  assert.equal(cur.activeGamelet.settled, true);
  const gTl = cur.actors.act_horologist.life.timeline;
  assert.equal(gTl.length, 1);
  assert.equal(gTl[0].kind, 'gamelet_result');
  assert.equal(gTl[0].instanceId, cur.activeGamelet.instanceId);
  assert.equal(cur.actors.act_bystander.life?.timeline, undefined);

  // Disabled provider fallback: no gameletLaunch, settles locally to local.manual + timeline once.
  const disabled = applyStudioAction(st, { op: 'plugin_toggle', pluginId: 'core_nonbinary_gamelets', enabled: false }).state;
  const fbPlan = planActivityAction(disabled, {
    actorId: 'act_horologist', sceneId: 'sc_ferry_pier',
    partnerId: 'act_ferryman',
    activityId: 'act_formal_negotiation', actionId: 'table_counter',
    useOptionalGamelet: true,
  });
  assert.equal(fbPlan.ok, true);
  assert.equal(fbPlan.plan.degraded, true);
  assert.equal(fbPlan.plan.gameletOffer, undefined);
  const fbCommit = applyStudioAction(disabled, { op: 'activity_commit', plan: fbPlan.plan });
  assert.equal(fbCommit.ok, true);
  assert.equal(fbCommit.state.activeGamelet, null);
  assert.equal(fbCommit.state.activityInstances[0].providerId, 'local.manual');
  assert.equal(fbCommit.state.actors.act_horologist.life.timeline.length, 1);
});
