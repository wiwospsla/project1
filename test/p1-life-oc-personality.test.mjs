import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import { lifeSnapshot, planSoloStepDecision, resolveLifePersonality } from '../src/core/life.mjs';
import { applyOcGraphEdit, createDefaultOcGraph, ocGraphRevision } from '../src/core/oc_mind_engine.mjs';
import { injectPulse } from '../src/core/timescale_engine.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeOcNode(id, overrides = {}) {
  return {
    id,
    kind: 'oc',
    label: overrides.label || `OC_${id}`,
    role: overrides.role || '角色',
    defense: overrides.defense || '冷静退让',
    weakness: overrides.weakness || '不愿欠人情',
    x: 200,
    y: 200,
    metrics: { pressure: 30, cohesion: 60, exposure: 25, resolve: 70, alertness: 35, fatigue: 20, ...(overrides.metrics || {}) },
    values: { autonomy: 50, pact: 50, order: 50, loyalty: 50, selfProtect: 50, truthSeek: 50, ...(overrides.values || {}) },
    traits: { openness: 50, conscientious: 50, extraversion: 50, agreeable: 50, neuroticism: 50, ...(overrides.traits || {}) },
    needs: { safety: 65, belonging: 60, control: 65, dignity: 70, ...(overrides.needs || {}) },
    thresholds: { defenseAt: 65, breakAt: 85, decayRate: 8 },
    beliefs: {
      knows: overrides.beliefs?.knows || ['公开集市消息'],
      suspects: overrides.beliefs?.suspects || ['AUTHOR_ONLY_SUSPICION_SECRET'],
      blindSpot: overrides.beliefs?.blindSpot || 'AUTHOR_ONLY_BLINDSPOT_SECRET',
    },
    biography: [],
    voice: { tone: '', tabooLine: '' },
  };
}

function makeFixture({
  preset = 'windblume',
  actorId = 'act_amber',
  linkedOcId = 'amber',
  otherActorId = 'act_kaeya',
  otherLinkedOcId = 'kaeya',
  actorFatigue = 15,
  tick = 4,
  ocGraph = null,
} = {}) {
  const actorBase = createActorCard({ id: actorId, name: 'Amber', archetype: '侦察骑士' });
  const actor = {
    ...actorBase,
    linkedOcId,
    lifePreset: preset,
    dynamics: injectPulse(actorBase.dynamics, { stockId: `${actorId}.fatigue`, delta: actorFatigue - 10, reason: 'test' }).state,
    life: { branch: preset, witness: linkedOcId, scheduleTasks: [], timeline: [], log: [], plan: 'auto' },
  };
  const otherBase = createActorCard({ id: otherActorId, name: 'Kaeya', archetype: '骑兵队长' });
  const other = {
    ...otherBase,
    linkedOcId: otherLinkedOcId,
    lifePreset: preset,
    life: { branch: preset, witness: otherLinkedOcId, scheduleTasks: [], timeline: [], log: [], plan: 'auto' },
  };
  const sceneBase = createSceneCard({ id: 'sc_plaza', name: '喷泉广场', visibility: 'public' });
  const scene = { ...sceneBase, lifePreset: preset, occupants: [actorId, otherActorId], traces: [] };
  const base = createEmptyStudioState();
  const state = {
    ...base,
    preset,
    tick,
    worldTick: tick,
    lifeTick: tick,
    activeActorId: actorId,
    activeSceneId: 'sc_plaza',
    actors: { [actorId]: actor, [otherActorId]: other },
    scenes: { sc_plaza: scene },
    gameletEvents: [],
  };
  const graph = ocGraph || {
    preset,
    tick: 1,
    nodes: [makeOcNode(linkedOcId), makeOcNode(otherLinkedOcId)],
    edges: [],
  };
  return { state, graph };
}

async function reqJson(baseUrl, urlPath, method = 'GET', body = undefined) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, data: await res.json() };
}

function makeServer(tmpDir) {
  return createMondstadtRpgServer({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    dataPath: path.join(tmpDir, 'user_data.json'),
    configPath: path.join(tmpDir, 'app_config.json'),
    assetsDir: path.join(tmpDir, 'assets'),
  });
}

test('same bound identity: public trait/value/need edit deterministically changes preview job & reason', () => {
  const { state, graph } = makeFixture();
  const beforeRev = ocGraphRevision(graph);
  const before = planSoloStepDecision(state, state.actors.act_amber, { ocGraph: graph });
  assert.equal(before.selected, 'routine');
  assert.equal(before.ocGraphRev, beforeRev);

  const edited = applyOcGraphEdit(graph, {
    op: 'update_node',
    nodeId: 'amber',
    values: { order: 95, pact: 90, truthSeek: 20 },
    traits: { conscientious: 92 },
    propagate: false,
  });
  assert.equal(edited.ok, true);
  const afterRev = ocGraphRevision(edited.graph);
  assert.notEqual(afterRev, beforeRev);

  const snapshot = lifeSnapshot(state, { preset: 'windblume', relationships: {} }, null, { ocGraph: edited.graph });
  const preview = snapshot.actors.find((a) => a.id === 'act_amber').nextStepPreview;
  assert.equal(preview.selected, 'personality');
  assert.equal(preview.job, 'work');
  assert.equal(preview.ocGraphRev, afterRev);
  assert.equal(preview.sourceRef, `oc:amber@${afterRev}`);
  assert.ok(preview.reason.includes('秩序'));
  assert.equal(snapshot.lifeTick, state.lifeTick);
  assert.equal(ocGraphRevision(edited.graph), afterRev);
});

test('author-only blindSpot and suspects never influence action or leak into reason/preview', () => {
  const { state, graph } = makeFixture();
  const edited = applyOcGraphEdit(graph, {
    op: 'update_node',
    nodeId: 'amber',
    values: { truthSeek: 95 },
    traits: { openness: 85 },
    beliefs: {
      suspects: ['SECRET_SUSPECT_TOKEN_XYZ'],
      blindSpot: 'SECRET_BLINDSPOT_TOKEN_XYZ',
    },
    propagate: false,
  });
  assert.equal(edited.ok, true);

  const graphAltSecret = applyOcGraphEdit(edited.graph, {
    op: 'update_node',
    nodeId: 'amber',
    beliefs: {
      suspects: ['DIFFERENT_SUSPECT_999'],
      blindSpot: 'DIFFERENT_BLINDSPOT_999',
    },
    propagate: false,
  }).graph;

  const p1 = planSoloStepDecision(state, state.actors.act_amber, { ocGraph: edited.graph });
  const p2 = planSoloStepDecision(state, state.actors.act_amber, { ocGraph: graphAltSecret });
  assert.equal(p1.selected, 'personality');
  assert.equal(p1.job, p2.job);
  assert.equal(p1.reason, p2.reason);
  assert.deepEqual(p1.personality.drivers, p2.personality.drivers);
  const serialized = JSON.stringify(p1);
  assert.ok(!serialized.includes('SECRET_SUSPECT_TOKEN_XYZ'));
  assert.ok(!serialized.includes('SECRET_BLINDSPOT_TOKEN_XYZ'));
  assert.ok(!serialized.includes('AUTHOR_ONLY_'));
});

test('other actor graph node cannot influence unrelated actor; name-only match is rejected', () => {
  const { state, graph } = makeFixture();
  const edited = applyOcGraphEdit(graph, {
    op: 'update_node',
    nodeId: 'amber',
    values: { truthSeek: 95, order: 10 },
    traits: { openness: 95 },
    propagate: false,
  }).graph;

  const amberPlan = planSoloStepDecision(state, state.actors.act_amber, { ocGraph: edited });
  const kaeyaPlan = planSoloStepDecision(state, state.actors.act_kaeya, { ocGraph: edited });
  assert.equal(amberPlan.selected, 'personality');
  assert.equal(amberPlan.job, 'observe');
  assert.equal(kaeyaPlan.selected, 'routine');
  assert.notEqual(kaeyaPlan.personality.status, 'applied');

  const nameOnlyActor = {
    ...createActorCard({ id: 'act_fake_name', name: 'OC_amber', archetype: '侦察骑士' }),
    linkedOcId: null,
    lifePreset: 'windblume',
    life: { branch: 'windblume', scheduleTasks: [], timeline: [], log: [], plan: 'auto' },
  };
  const stateWithNameOnly = { ...state, actors: { ...state.actors, act_fake_name: nameOnlyActor } };
  const fakeRes = resolveLifePersonality(stateWithNameOnly, nameOnlyActor, { ocGraph: edited });
  assert.equal(fakeRes.status, 'unbound');
  assert.equal(fakeRes.job, null);
});

test('provider disabled, version mismatch, and preset mismatch fall back to routine without error', () => {
  const { state, graph } = makeFixture();
  const strongGraph = applyOcGraphEdit(graph, {
    op: 'update_node',
    nodeId: 'amber',
    values: { order: 95 },
    traits: { conscientious: 95 },
    propagate: false,
  }).graph;

  const disabled = planSoloStepDecision(state, state.actors.act_amber, {
    ocGraph: strongGraph,
    ocProviderState: { enabled: false, version: '1.0.0', providerId: 'studio.personality' },
  });
  assert.equal(disabled.selected, 'routine');
  assert.equal(disabled.personality.status, 'provider_disabled');
  assert.ok(disabled.reason.includes('停用'));

  const mismatch = planSoloStepDecision(state, state.actors.act_amber, {
    ocGraph: strongGraph,
    ocProviderState: { enabled: true, version: '9.0.0', providerId: 'studio.alt' },
  });
  assert.equal(mismatch.selected, 'routine');
  assert.equal(mismatch.personality.status, 'provider_mismatch');
  assert.ok(mismatch.reason.includes('不兼容'));

  const wrongPreset = planSoloStepDecision(state, state.actors.act_amber, {
    ocGraph: { ...strongGraph, preset: 'dsmp_s2' },
  });
  assert.equal(wrongPreset.selected, 'routine');
  assert.equal(wrongPreset.personality.status, 'preset_mismatch');
});

test('fatigue safety, schedule task, and explicit plan take precedence over personality', () => {
  const { state, graph } = makeFixture({ actorFatigue: 80 });
  const strongGraph = applyOcGraphEdit(graph, {
    op: 'update_node',
    nodeId: 'amber',
    values: { order: 95, pact: 90 },
    traits: { conscientious: 95 },
    propagate: false,
  }).graph;

  const tiredPlan = planSoloStepDecision(state, state.actors.act_amber, { ocGraph: strongGraph });
  assert.equal(tiredPlan.selected, 'rest');
  assert.equal(tiredPlan.job, 'rest');

  const fresh = makeFixture({ actorFatigue: 10 }).state;
  const withExplicitPlan = {
    ...fresh,
    actors: { ...fresh.actors, act_amber: { ...fresh.actors.act_amber, life: { ...fresh.actors.act_amber.life, plan: 'train' } } },
  };
  const explicit = planSoloStepDecision(withExplicitPlan, withExplicitPlan.actors.act_amber, { ocGraph: strongGraph });
  assert.equal(explicit.selected, 'plan');
  assert.equal(explicit.job, 'train');

  const withTask = {
    ...fresh,
    actors: {
      ...fresh.actors,
      act_amber: {
        ...fresh.actors.act_amber,
        life: {
          ...fresh.actors.act_amber.life,
          scheduleTasks: [{ id: 't1', slot: 'any', title: '巡逻交接', action: 'observe', status: 'ready', branch: 'windblume' }],
        },
      },
    },
  };
  const taskPlan = planSoloStepDecision(withTask, withTask.actors.act_amber, { ocGraph: strongGraph });
  assert.equal(taskPlan.selected, 'task');
  assert.equal(taskPlan.job, 'observe');
});

test('read-only GET /api/life and /api/gallery do not persist default oc_mind_graph_state on missing KV', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-oc-ro-'));
  let srv = makeServer(dir);
  try {
    const { port } = await srv.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
    const { DatabaseSync } = await import('node:sqlite');
    const dbFile = path.join(dir, 'test.sqlite');
    const readKey = () => {
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        return db.prepare("SELECT value FROM rp_kv WHERE key = 'oc_mind_graph_state'").get();
      } finally {
        db.close();
      }
    };
    const kvBefore = readKey();
    assert.equal(kvBefore, undefined);

    const lifeRes = await reqJson(baseUrl, '/api/life');
    assert.equal(lifeRes.status, 200);
    const galRes = await reqJson(baseUrl, '/api/gallery');
    assert.equal(galRes.status, 200);

    const kvAfter = readKey();
    assert.equal(kvAfter, undefined, 'GET /api/life and GET /api/gallery must remain read-only when oc_mind_graph_state is missing');

    const jeanLife = lifeRes.data.actors.find((a) => a.id === 'jean') || lifeRes.data.actors[0];
    const jeanGal = galRes.data.actors.find((a) => a.id === jeanLife.id);
    assert.deepEqual(jeanGal.nextStepPreview, jeanLife.nextStepPreview);
  } finally {
    await srv?.stop?.().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test(
  'HTTP /api/life preview is read-only, stale ocGraphRev rejects 409 zero write, '
  + 'valid command commits once and replays idempotently',
  async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-oc-'));
  let srv = makeServer(dir);
  try {
    const { port } = await srv.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    // Initialize default OC graph and actor binding via real HTTP routes
    const g0 = await reqJson(baseUrl, '/api/gallery');
    assert.equal(g0.status, 200);
    const providerInfo = await reqJson(baseUrl, '/api/oc-sim/provider');
    assert.equal(providerInfo.status, 200);
    const rev0 = providerInfo.data.ocGraphRev;
    const defaultGraph = createDefaultOcGraph(g0.data.preset || 'windblume');
    const firstOc = defaultGraph.nodes.find((n) => n.kind === 'oc');
    assert.ok(firstOc, 'default OC graph must include an oc node');
    assert.ok(rev0, 'expected ocGraphRev from /api/oc-sim/provider');

    // Create a fresh actor explicitly linked to firstOc.id via stable ID
    const s0 = await reqJson(baseUrl, '/api/studio/state');
    assert.equal(s0.status, 200);
    const actor = g0.data.actors.find((a) => a.linkedOcId === firstOc.id);
    const linkedActor = actor || g0.data.actors[0];
    assert.ok(linkedActor, 'Expected at least one actor');
    if (!actor) {
      const linkRes = await reqJson(baseUrl, '/api/studio/action', 'POST', {
        op: 'link_actor_oc',
        actorId: linkedActor.id,
        ocId: firstOc.id,
        expectedRev: s0.data.studioRev,
        projectId: g0.data.projectId,
        preset: g0.data.preset,
        epoch: s0.data.epoch || 'initial',
      });
      assert.equal(linkRes.status, 200, `link_actor_oc failed: ${JSON.stringify(linkRes.data)}`);
    }

    // Apply a real OC graph edit via /api/oc-sim/plan + /api/oc-sim/apply
    const planRes = await reqJson(baseUrl, '/api/oc-sim/plan', 'POST', {
      expectedOcGraphRev: rev0,
      patch: {
        op: 'update_node',
        nodeId: firstOc.id,
        values: { order: 95, pact: 90, truthSeek: 15, autonomy: 25, selfProtect: 20 },
        traits: { conscientious: 95, openness: 20 },
        beliefs: { blindSpot: 'HTTP_SECRET_BLINDSPOT', suspects: ['HTTP_SECRET_SUSPECT'] },
        propagate: false,
      },
    });
    assert.equal(planRes.status, 200, `plan failed: ${JSON.stringify(planRes.data)}`);

    const applyRes = await reqJson(baseUrl, '/api/oc-sim/apply', 'POST', {
      plan: planRes.data.plan,
      commandId: 'cmd_oc_edit_life_1',
      expectedOcGraphRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(applyRes.status, 200, `apply failed: ${JSON.stringify(applyRes.data)}`);
    const rev1 = applyRes.data.ocGraphRev;
    assert.notEqual(rev1, rev0);

    // Read-only GET /api/life preview reflects the edited public personality without mutating state
    const beforeLife = await reqJson(baseUrl, '/api/life');
    assert.equal(beforeLife.status, 200);
    assert.equal(beforeLife.data.providers.oc, 'active');
    const actorView = beforeLife.data.actors.find((a) => a.id === linkedActor.id);
    assert.ok(actorView, 'actor missing from /api/life');
    assert.equal(actorView.nextStepPreview.selected, 'personality');
    assert.equal(actorView.nextStepPreview.job, 'work');
    assert.equal(actorView.nextStepPreview.ocGraphRev, rev1);
    assert.equal(actorView.nextStepPreview.sourceRef, `oc:${firstOc.id}@${rev1}`);
    assert.ok(!JSON.stringify(beforeLife.data).includes('HTTP_SECRET_'));

    // Gallery GET preview MUST agree with /api/life preview and providers.oc
    const beforeGallery = await reqJson(baseUrl, '/api/gallery');
    assert.equal(beforeGallery.status, 200);
    assert.equal(beforeGallery.data.providers.oc, 'active');
    const galleryActorView = beforeGallery.data.actors.find((a) => a.id === linkedActor.id);
    assert.ok(galleryActorView, 'actor missing from /api/gallery');
    assert.deepEqual(galleryActorView.nextStepPreview, actorView.nextStepPreview);

    // Unbound actor preview has ocGraphRev === null even when OC graph exists, and can advance with expectedOcGraphRev: null
    const unboundCreate = await reqJson(baseUrl, '/api/gallery', 'POST', {
      op: 'create',
      name: '路人甲',
      role: '旅人',
      preset: g0.data.preset,
      projectId: g0.data.projectId,
    });
    assert.equal(unboundCreate.status, 200);
    const unboundId = unboundCreate.data.createdId;
    const unboundGalleryActor = unboundCreate.data.actors.find((a) => a.id === unboundId);
    const unboundLife = await reqJson(baseUrl, '/api/life');
    const unboundLifeActor = unboundLife.data.actors.find((a) => a.id === unboundId);
    assert.equal(unboundGalleryActor.nextStepPreview.ocGraphRev, null);
    assert.equal(unboundLifeActor.nextStepPreview.ocGraphRev, null);
    assert.deepEqual(unboundGalleryActor.nextStepPreview, unboundLifeActor.nextStepPreview);

    const unboundRevBefore = Number(unboundLife.headers.get('x-p1-life-revision') || 0);
    const unboundEpoch = unboundLife.headers.get('x-p1-life-epoch') || 'initial';
    const unboundStep = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: unboundId,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch: unboundEpoch,
      expectedRev: unboundRevBefore,
      expectedOcGraphRev: null,
      commandId: 'cmd_unbound_null_rev_1',
    });
    assert.equal(unboundStep.status, 200, `unbound actor with null expectedOcGraphRev must advance: ${JSON.stringify(unboundStep.data)}`);
    assert.equal(unboundStep.data.lifeTick, unboundLife.data.lifeTick + 1);

    // Refresh life snapshot after unbound advance
    const afterUnbound = await reqJson(baseUrl, '/api/life');
    const lifeTickBefore = afterUnbound.data.lifeTick;
    const revBefore = Number(afterUnbound.headers.get('x-p1-life-revision') || 0);
    const epoch = afterUnbound.headers.get('x-p1-life-epoch') || 'initial';
    const providerCheck = await reqJson(baseUrl, '/api/oc-sim/provider');
    assert.equal(providerCheck.data.ocGraphRev, rev1);

    // Stale expectedOcGraphRev => 409, zero write
    const stale = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: linkedActor.id,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revBefore,
      expectedOcGraphRev: rev0,
      commandId: 'cmd_stale_oc_1',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'STALE_OC_GRAPH');
    const afterStale = await reqJson(baseUrl, '/api/life');
    assert.equal(afterStale.data.lifeTick, lifeTickBefore);
    assert.equal(Number(afterStale.headers.get('x-p1-life-revision') || 0), revBefore);

    // Valid command commits once
    const commit = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: linkedActor.id,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revBefore,
      expectedOcGraphRev: rev1,
      commandId: 'cmd_oc_life_1',
    });
    assert.equal(commit.status, 200, `commit failed: ${JSON.stringify(commit.data)}`);
    assert.equal(commit.data.replayed, false);
    assert.equal(commit.data.lifeTick, lifeTickBefore + 1);
    assert.equal(commit.data.worldTick, beforeLife.data.worldTick);
    const committedActor = commit.data.actors.find((a) => a.id === linkedActor.id);
    assert.equal(committedActor.decision.selected, 'personality');
    assert.equal(committedActor.decision.ocGraphRev, rev1);
    assert.equal(committedActor.decision.sourceRef, `oc:${firstOc.id}@${rev1}`);
    const timelineLenAfter1 = committedActor.timelineTotal;

    // Replay same commandId => idempotent, no second step
    const replay = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: linkedActor.id,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revBefore,
      expectedOcGraphRev: rev1,
      commandId: 'cmd_oc_life_1',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.lifeTick, lifeTickBefore + 1);
    assert.equal(replay.data.actors.find((a) => a.id === linkedActor.id).timelineTotal, timelineLenAfter1);

    // Disable OC provider via HTTP -> fallback to routine, explicit status on BOTH /api/life and /api/gallery
    const disableRes = await reqJson(baseUrl, '/api/oc-sim/provider', 'POST', { op: 'disable' });
    assert.equal(disableRes.status, 200);
    const disabledLife = await reqJson(baseUrl, '/api/life');
    assert.equal(disabledLife.data.providers.oc, 'disabled');
    const disabledActor = disabledLife.data.actors.find((a) => a.id === linkedActor.id);
    assert.equal(disabledActor.nextStepPreview.selected, 'routine');
    assert.equal(disabledActor.nextStepPreview.personality.status, 'provider_disabled');

    const disabledGallery = await reqJson(baseUrl, '/api/gallery');
    assert.equal(disabledGallery.data.providers.oc, 'disabled');
    const disabledGalleryActor = disabledGallery.data.actors.find((a) => a.id === linkedActor.id);
    assert.deepEqual(disabledGalleryActor.nextStepPreview, disabledActor.nextStepPreview);

    // Re-enable, stop & reopen DB -> persisted state matches
    await reqJson(baseUrl, '/api/oc-sim/provider', 'POST', { op: 'enable' });
    await srv.stop();
    srv = makeServer(dir);
    const reopened = await srv.start(0);
    const reopenedUrl = `http://127.0.0.1:${reopened.port}`;
    const afterReopen = await reqJson(reopenedUrl, '/api/life');
    assert.equal(afterReopen.status, 200);
    assert.equal(afterReopen.data.lifeTick, lifeTickBefore + 1);
    const reopenedActor = afterReopen.data.actors.find((a) => a.id === linkedActor.id);
    assert.equal(reopenedActor.decision.selected, 'personality');
    assert.equal(reopenedActor.decision.ocGraphRev, rev1);
  } finally {
    await srv?.stop?.().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
