import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import { lifeAction, lifeSnapshot, planSoloStepDecision, selectEligibleGameletFollowup } from '../src/core/life.mjs';
import { injectPulse } from '../src/core/timescale_engine.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeFixture({
  preset = 'windblume',
  sceneVisibility = 'public',
  actorId = 'act_amber',
  witness = 'amber',
  bystanderId = 'act_kaeya',
  bystanderWitness = 'kaeya',
  gameletType = 'wits_duel',
  actorFatigue = 15,
  tick = 4,
} = {}) {
  const actorBase = createActorCard({ id: actorId, name: 'Amber', archetype: '侦察骑士' });
  const actor = {
    ...actorBase,
    linkedOcId: witness,
    lifePreset: preset,
    dynamics: injectPulse(actorBase.dynamics, { stockId: `${actorId}.fatigue`, delta: actorFatigue - 10, reason: 'test' }).state,
    life: { branch: preset, witness, scheduleTasks: [], timeline: [], log: [], plan: 'auto' },
  };
  const bystanderBase = createActorCard({ id: bystanderId, name: 'Kaeya', archetype: '骑兵队长' });
  const bystander = {
    ...bystanderBase,
    linkedOcId: bystanderWitness,
    lifePreset: preset,
    life: { branch: preset, witness: bystanderWitness, scheduleTasks: [], timeline: [], log: [], plan: 'auto' },
  };
  const sceneBase = createSceneCard({ id: 'sc_plaza', name: '喷泉广场', visibility: sceneVisibility });
  const scene = {
    ...sceneBase,
    lifePreset: preset,
    occupants: [actorId, bystanderId],
    traces: [],
  };
  const base = createEmptyStudioState();
  const state = {
    ...base,
    preset,
    tick,
    worldTick: tick,
    lifeTick: tick,
    activeActorId: actorId,
    activeSceneId: 'sc_plaza',
    actors: { [actorId]: actor, [bystanderId]: bystander },
    scenes: { sc_plaza: scene },
    gameletEvents: [],
  };
  return state;
}

function settleRealGamelet(state, { actorId = 'act_amber', sceneId = 'sc_plaza', type = 'wits_duel' } = {}) {
  const launched = applyStudioAction(state, { op: 'launch_gamelet', type, actorId, sceneId });
  assert.equal(launched.ok, true, `launch_gamelet failed: ${launched.code}`);
  let cur = launched.state;
  const move = type === 'wits_duel'
    ? { op: 'step_gamelet', playerMove: 'feint' }
    : type === 'progress_clocks'
      ? { op: 'step_gamelet', move: 'push' }
      : { op: 'step_gamelet', action: 'STRIKE' };
  for (let i = 0; i < 12 && cur.activeGamelet && !cur.activeGamelet.settled; i++) {
    const stepped = applyStudioAction(cur, move);
    assert.equal(stepped.ok, true, `step_gamelet failed: ${stepped.code}`);
    cur = stepped.state;
  }
  assert.ok(cur.gameletEvents.length >= 1, 'Expected at least one authoritative gameletEvent after real settlement');
  return cur;
}

test('same actor: before vs after real public gamelet settlement changes next soloStep ONCE, then returns to routine', () => {
  const beforeState = makeFixture({ gameletType: 'wits_duel' });
  const beforePlan = planSoloStepDecision(beforeState, beforeState.actors.act_amber);
  assert.equal(beforePlan.selected, 'routine');
  assert.equal(beforePlan.sourceRef, null);

  // Run a real gamelet settlement through applyStudioOp
  const settled = settleRealGamelet(beforeState, { type: 'wits_duel' });
  const ev = settled.gameletEvents[0];
  assert.equal(ev.visibility, 'public');
  assert.equal(ev.actorId, 'act_amber');
  assert.ok(ev.traceId, 'traceId should exist');

  // Preview sees the gamelet followup (read-only, does not mutate state)
  const snapBefore = lifeSnapshot(settled, { preset: 'windblume', relationships: {} }, null);
  const amberSnap = snapBefore.actors.find((a) => a.id === 'act_amber');
  assert.equal(amberSnap.nextStepPreview.selected, 'gamelet');
  assert.equal(amberSnap.nextStepPreview.job, 'observe');
  assert.equal(amberSnap.nextStepPreview.sourceRef, `${ev.id}@v${ev.version}`);
  assert.ok(amberSnap.nextStepPreview.reason.includes('公开对局'));

  // Bystander is NOT affected
  const kaeyaPlan = planSoloStepDecision(settled, settled.actors.act_kaeya);
  assert.equal(kaeyaPlan.selected, 'routine');
  assert.equal(kaeyaPlan.sourceRef, null);

  // Execute soloStep once -> matches preview & consumes sourceRef
  const step1 = lifeAction(settled, { op: 'soloStep', actorId: 'act_amber' });
  assert.equal(step1.ok, true);
  const amber1 = step1.state.actors.act_amber;
  assert.equal(amber1.life.decision.selected, 'gamelet');
  assert.equal(amber1.life.decision.sourceRef, `${ev.id}@v${ev.version}`);
  assert.equal(amber1.life.activity, amberSnap.nextStepPreview.activity);
  assert.equal(amber1.life.reason, amberSnap.nextStepPreview.reason);

  // World tick did NOT advance during soloStep
  assert.equal(step1.state.worldTick, settled.worldTick);
  assert.equal(step1.state.lifeTick, settled.lifeTick + 1);

  // Reload simulation (JSON round-trip): must NOT re-consume same gamelet settlement
  const reloaded = JSON.parse(JSON.stringify(step1.state));
  const afterReloadPlan = planSoloStepDecision(reloaded, reloaded.actors.act_amber);
  assert.equal(afterReloadPlan.selected, 'routine');
  assert.equal(afterReloadPlan.sourceRef, null);

  const step2 = lifeAction(reloaded, { op: 'soloStep', actorId: 'act_amber' });
  assert.equal(step2.ok, true);
  assert.equal(step2.state.actors.act_amber.life.decision.selected, 'routine');
  assert.equal(step2.state.actors.act_amber.life.decision.sourceRef, undefined);
});

test('high fatigue maps gamelet followup to rest, non-wits gamelet maps to train', () => {
  const tiredState = settleRealGamelet(makeFixture({ actorFatigue: 80 }), { type: 'wits_duel' });
  const tiredPlan = planSoloStepDecision(tiredState, tiredState.actors.act_amber);
  assert.equal(tiredPlan.selected, 'gamelet');
  assert.equal(tiredPlan.job, 'rest');
  assert.ok(tiredPlan.reason.includes('疲劳偏高'));

  const clocksState = settleRealGamelet(makeFixture({ actorFatigue: 10 }), { type: 'progress_clocks' });
  const clocksPlan = planSoloStepDecision(clocksState, clocksState.actors.act_amber);
  assert.equal(clocksPlan.selected, 'gamelet');
  assert.equal(clocksPlan.job, 'train');
});

test('schedule task (same branch) and explicit plan take precedence over gamelet followup; foreign branch task is ignored', () => {
  let state = settleRealGamelet(makeFixture(), { type: 'wits_duel' });

  // Foreign branch task should NOT be selected or consume
  state = lifeAction(state, {
    op: 'saveTask', actorId: 'act_amber', slot: 'any', title: '异分支任务', action: 'work', branch: 'alt_branch',
  }).state;
  // Restore actor's branch to windblume so alt_branch task is truly foreign
  state = {
    ...state,
    actors: {
      ...state.actors,
      act_amber: { ...state.actors.act_amber, life: { ...state.actors.act_amber.life, branch: 'windblume' } },
    },
  };
  const withForeign = planSoloStepDecision(state, state.actors.act_amber);
  assert.equal(withForeign.selected, 'gamelet');

  // Same-branch eligible schedule task overrides gamelet followup
  const withSameBranch = lifeAction(state, {
    op: 'saveTask', actorId: 'act_amber', slot: 'any', title: '本分支巡逻', action: 'work', branch: 'windblume',
  }).state;
  const taskPlan = planSoloStepDecision(withSameBranch, withSameBranch.actors.act_amber);
  assert.equal(taskPlan.selected, 'task');
  assert.equal(taskPlan.activity, '本分支巡逻');

  // Explicit plan overrides gamelet followup when no eligible task
  const planned = lifeAction(state, { op: 'plan', actorId: 'act_amber', action: 'rest' }).state;
  const explicitPlan = planSoloStepDecision(planned, planned.actors.act_amber);
  assert.equal(explicitPlan.selected, 'plan');
  assert.equal(explicitPlan.job, 'rest');
});

test('counterexamples: private, future, stale, branch-mismatch, missing trace, and unverified event are rejected', () => {
  // Private scene -> event visibility is not public
  const privState = settleRealGamelet(makeFixture({ sceneVisibility: 'private' }), { type: 'wits_duel' });
  assert.equal(selectEligibleGameletFollowup(privState, privState.actors.act_amber), null);

  // Valid baseline
  const pubState = settleRealGamelet(makeFixture(), { type: 'wits_duel' });
  const baseEv = pubState.gameletEvents[0];

  // Future tick
  const futureState = {
    ...pubState,
    gameletEvents: [{ ...baseEv, tick: pubState.worldTick + 5 }],
    actors: {
      ...pubState.actors,
      act_amber: {
        ...pubState.actors.act_amber,
        life: { ...pubState.actors.act_amber.life, gameletResult: [{ ...baseEv, tick: pubState.worldTick + 5 }] },
      },
    },
  };
  assert.equal(selectEligibleGameletFollowup(futureState, futureState.actors.act_amber), null);

  // Stale (beyond recency window)
  const staleState = { ...pubState, worldTick: baseEv.tick + 20, tick: baseEv.tick + 20 };
  assert.equal(selectEligibleGameletFollowup(staleState, staleState.actors.act_amber), null);

  // Other branch
  const otherBranchState = {
    ...pubState,
    actors: {
      ...pubState.actors,
      act_amber: { ...pubState.actors.act_amber, life: { ...pubState.actors.act_amber.life, branch: 'other_branch' } },
    },
  };
  assert.equal(selectEligibleGameletFollowup(otherBranchState, otherBranchState.actors.act_amber), null);

  // Missing trace
  const noTraceState = {
    ...pubState,
    scenes: { sc_plaza: { ...pubState.scenes.sc_plaza, traces: [] } },
  };
  assert.equal(selectEligibleGameletFollowup(noTraceState, noTraceState.actors.act_amber), null);

  // Missing authoritative gameletEvents entry
  const noAuthState = { ...pubState, gameletEvents: [] };
  assert.equal(selectEligibleGameletFollowup(noAuthState, noAuthState.actors.act_amber), null);

  // Provider-off snapshot still produces valid standalone preview without throwing
  const offSnap = lifeSnapshot(pubState, { preset: 'windblume', relationships: {} }, null, {
    worldDisabled: true, storyDisabled: true,
  });
  assert.equal(offSnap.providers.world, 'disabled');
  assert.equal(offSnap.providers.story, 'disabled');
  assert.equal(offSnap.actors.find((a) => a.id === 'act_amber').nextStepPreview.selected, 'gamelet');
});

test('HTTP /api/life soloStep enforces version check and idempotent command replay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-followup-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  let srv;
  try {
    srv = createMondstadtRpgServer({
      dbPath,
      dataPath: path.join(tmpDir, 'user_data.json'),
      configPath: path.join(tmpDir, 'app_config.json'),
      assetsDir: path.join(tmpDir, 'assets'),
    });
    const { port } = await srv.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    // Seed studio state with a real settled public gamelet event
    const reqJson = async (urlPath, method = 'GET', body = null) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json() };
    };

    const g0 = await reqJson('/api/gallery');
    assert.equal(g0.status, 200);
    const actor = g0.data.actors[0];
    assert.ok(actor?.id, 'Expected at least one actor');

    // Ensure actor is in a public scene before launching a real gamelet
    const s0 = await reqJson('/api/studio/state');
    assert.equal(s0.status, 200);
    const epoch0 = s0.data.epoch || 'initial';
    const createdScene = await reqJson('/api/studio/action', 'POST', {
      op: 'create_scene', id: 'sc_pub_test', name: '测试广场', visibility: 'public',
      expectedRev: s0.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset, epoch: epoch0,
    });
    assert.equal(createdScene.status, 200);
    const l1 = await reqJson('/api/studio/action', 'POST', {
      op: 'launch_gamelet', type: 'wits_duel', actorId: actor.id, sceneId: 'sc_pub_test',
      expectedRev: createdScene.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset,
      epoch: epoch0, commandId: 'cmd_launch_1',
    });
    assert.equal(l1.status, 200, `launch_gamelet failed: ${JSON.stringify(l1.data)}`);
    let rev = l1.data.studioRev;
    for (let i = 0; i < 12; i++) {
      const cur = await reqJson('/api/studio/state');
      if (!cur.data.activeGamelet || cur.data.activeGamelet.settled) break;
      const st = await reqJson('/api/studio/action', 'POST', {
        op: 'step_gamelet', playerMove: 'feint',
        instanceId: cur.data.activeGamelet.instanceId,
        expectedRev: cur.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset,
        epoch: cur.data.epoch || epoch0, commandId: `cmd_step_${i}`,
      });
      if (st.status !== 200) break;
      rev = st.data.studioRev;
    }

    const lifeBefore = await reqJson('/api/life');
    assert.equal(lifeBefore.status, 200);
    const revBefore = Number(lifeBefore.data.studioRev ?? rev);
    const epoch = lifeBefore.data.epoch || 'initial';

    // Stale expectedRev rejected with 409
    const staleRes = await reqJson('/api/life', 'POST', {
      op: 'soloStep', actorId: actor.id, projectId: g0.data.projectId, preset: g0.data.preset,
      epoch, expectedRev: Math.max(0, revBefore - 99), commandId: 'cmd_stale_1',
    });
    assert.equal(staleRes.status, 409);
    assert.equal(staleRes.data.code, 'STALE_SOLO_STEP');

    // Valid soloStep with commandId succeeds
    const cmdId = 'cmd_solo_replay_1';
    const gallerySnap = await reqJson('/api/gallery');
    const first = await reqJson('/api/life', 'POST', {
      op: 'soloStep', actorId: actor.id, projectId: g0.data.projectId, preset: g0.data.preset,
      epoch: gallerySnap.data.epoch, expectedRev: gallerySnap.data.studioRev, commandId: cmdId,
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.replayed, false);
    assert.equal(first.data.receipt?.commandId, cmdId);
    const lifeTickAfterFirst = first.data.lifeTick;

    // Exact replay returns replayed:true and does NOT advance lifeTick a second time
    const replay = await reqJson('/api/life', 'POST', {
      op: 'soloStep', actorId: actor.id, projectId: g0.data.projectId, preset: g0.data.preset,
      epoch: gallerySnap.data.epoch, expectedRev: gallerySnap.data.studioRev, commandId: cmdId,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.lifeTick, lifeTickAfterFirst);
  } finally {
    if (srv?.stop) await srv.stop();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
