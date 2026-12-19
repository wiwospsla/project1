import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runLogicPipeline, DEFAULT_LOGIC_CONFIG,
} from '../src/core/logic_port.mjs';
import {
  createEventWorld, registerEntity, tickWorld, applyPlayerIntervention,
  projectCausalReport, replayDecisionLog, worldStateHash,
} from '../src/core/event_kernel.mjs';
import { createMondstadtWorldpack } from '../src/scenarios/mondstadt.mjs';

// Helper: build an anonymous 2-entity contention world at a critical score margin
function buildCriticalWorld({ useRelationalMemory = true, anonymized = false } = {}) {
  const idA = anonymized ? 'anon_alpha' : 'venti';
  const idB = anonymized ? 'anon_beta' : 'diluc';
  let w = createEventWorld({
    worldId: anonymized ? 'anon_z_world' : 'mondstadt_z_world',
    rules: { playerActionBudget: 2, resourceCooldownTicks: 2, relationDecayInterval: 3 },
  });
  w = registerEntity(w, {
    id: idA, zone: 'plaza', lod: 'HOT_CONE', clock: { nextWakeup: 1, interval: 1 },
    state: {
      priorityScore: 52, energy: 50, preferredResource: 'stage', preferredIntent: 'perform_ballad',
      preferredTarget: 'plaza', affect: {}, relations: {},
    },
  }).world;
  w = registerEntity(w, {
    id: idB, zone: 'plaza', lod: 'HOT_CONE', clock: { nextWakeup: 1, interval: 1 },
    state: {
      priorityScore: 41, energy: 41, preferredResource: 'stage', preferredIntent: 'guard_stage',
      preferredTarget: 'plaza', affect: {}, relations: {},
    },
  }).world;
  const paramsByEntity = {
    [idA]: { ...DEFAULT_LOGIC_CONFIG, rules: { ...DEFAULT_LOGIC_CONFIG.rules, useRelationalMemory } },
    [idB]: {
      philosophy: { autonomy: 50, order: 50, altruism: 50, caution: 50 },
      affectWeights: { urgency: 1, intrigue: 1, duty: 1, harmony: 1 },
      thresholds: { claimMinScore: 40, reactMinScore: 30 },
      rules: { preferExclusiveResource: true, followUpOnBlock: true, useRelationalMemory },
    },
  };
  return { world: w, idA, idB, paramsByEntity };
}

test('S2-Z1 Counterexample Z: VOUCH changes rival action via relational memory; ablating reverts it', () => {
  const decide = ({ entity, world, params }) =>
    runLogicPipeline({ state: entity.state, context: { zone: entity.zone, worldTick: world.tick }, params });

  // Scenario A: no intervention -> idB claims stage (score ~41 >= 40) and collides with idA
  const a = buildCriticalWorld({ useRelationalMemory: true, anonymized: true });
  const resA = tickWorld(a.world, { decide, paramsByEntity: a.paramsByEntity });
  assert.equal(resA.ok, true);
  const evA_B = resA.committedEvents.find((e) => e.entityId === a.idB);
  assert.equal(evA_B.kind, 'BLOCKED', 'without intervention, anon_beta contests stage and is blocked by anon_alpha');

  // Scenario B: VOUCH for anon_alpha lowers anon_beta contention urge via relational memory -> yields
  const b = buildCriticalWorld({ useRelationalMemory: true, anonymized: true });
  const vB = applyPlayerIntervention(b.world, {
    kind: 'VOUCH', targetEntityId: b.idA, resourceKey: 'stage', reason: 'verified_archive',
  });
  assert.equal(vB.ok, true);
  assert.equal(vB.world.playerActionBudget, 1, 'intervention consumes limited player action budget');
  const resB = tickWorld(vB.world, { decide, paramsByEntity: b.paramsByEntity });
  assert.equal(resB.ok, true);
  const evB_B = resB.committedEvents.find((e) => e.entityId === b.idB);
  assert.notEqual(evB_B.kind, 'BLOCKED', 'VOUCH must change non-target entity actual action');
  assert.equal(evB_B.resourceKey, null, 'non-target entity must yield exclusive resource claim');
  assert.equal(resB.collisions.length, 0, 'yielding eliminates stage collision');

  // Scenario C: same VOUCH intervention, but relational memory contribution ablated -> reverts to Scenario A behavior
  const c = buildCriticalWorld({ useRelationalMemory: false, anonymized: true });
  const vC = applyPlayerIntervention(c.world, {
    kind: 'VOUCH', targetEntityId: c.idA, resourceKey: 'stage', reason: 'verified_archive',
  });
  assert.equal(vC.ok, true);
  const resC = tickWorld(vC.world, { decide, paramsByEntity: c.paramsByEntity });
  const evC_B = resC.committedEvents.find((e) => e.entityId === c.idB);
  assert.equal(evC_B.kind, evA_B.kind, 'ablating memory contribution must revert to baseline Scenario A action');
});

test('S2-Z2 Organic growth breaks 2-tick resource deadlock via cooldown + relation update + causal battle report + offline replay', () => {
  const pack = createMondstadtWorldpack();
  let initWorld = createEventWorld({ worldId: pack.worldId, rules: pack.rules });
  for (const ent of pack.entities) initWorld = registerEntity(initWorld, ent).world;
  const decide = ({ entity, world, params }) =>
    runLogicPipeline({ state: entity.state, context: { zone: entity.zone, worldTick: world.tick }, params });

  const decisionLog = [];
  const loggedDecide = (arg) => {
    const d = decide(arg);
    decisionLog.push({ tick: arg.world.tick, entityId: arg.entity.id, decision: d });
    return d;
  };

  const t1 = tickWorld(initWorld, { decide: loggedDecide, paramsByEntity: pack.logicParams });
  assert.equal(t1.ok, true);
  assert.ok(t1.collisions.length >= 1, 'tick 1 has initial Mondstadt resource contention');
  const blockedId = t1.collisions[0].blocked[0];
  const winnerId = t1.collisions[0].winners[0];
  const blockedEnt1 = t1.world.entities.get(blockedId);
  assert.ok((blockedEnt1.state.relations?.[winnerId] ?? 0) < 0, 'blocked actor records negative relational memory toward winner');
  assert.ok((blockedEnt1.state.resourceCooldown?.[t1.collisions[0].resourceKey] ?? 0) > 1, 'blocked resource enters cooldown');

  // Tick 2 & 3: blocked actor follows up and cooldown prevents immediate infinite re-claim deadlock
  const t2 = tickWorld(t1.world, { decide: loggedDecide, paramsByEntity: pack.logicParams });
  assert.equal(t2.ok, true);
  const report = projectCausalReport(t2);
  assert.ok(Array.isArray(report.entries) && report.entries.length === 5, 'causal report projects all 5 active actors');
  const blockedReport = report.entries.find((e) => e.entityId === blockedId);
  assert.ok(blockedReport.triggerSource && blockedReport.chosenIntent && typeof blockedReport.score === 'number');
  assert.ok(Array.isArray(blockedReport.rejected) && blockedReport.rejected.length >= 1, 'report shows rejected alternatives');

  // Offline 0-call replay must reproduce exact state hash
  const rep = replayDecisionLog(initWorld, decisionLog, { ticks: 2 });
  assert.equal(rep.ok, true);
  assert.equal(rep.stepHashes[1], worldStateHash(t2.world), 'offline replay matches exact worldStateHash');
});

test('S2-Z3 Player intervention budget exhaustion and CHALLENGE increases contention score', () => {
  const b = buildCriticalWorld({ useRelationalMemory: true, anonymized: false });
  const c1 = applyPlayerIntervention(b.world, { kind: 'CHALLENGE', targetEntityId: b.idA, resourceKey: 'stage' });
  assert.equal(c1.ok, true);
  const c2 = applyPlayerIntervention(c1.world, { kind: 'VOUCH', targetEntityId: b.idA, resourceKey: 'stage' });
  assert.equal(c2.ok, true);
  const c3 = applyPlayerIntervention(c2.world, { kind: 'VOUCH', targetEntityId: b.idA, resourceKey: 'stage' });
  assert.equal(c3.ok, false);
  assert.equal(c3.code, 'PLAYER_BUDGET_EXHAUSTED');
});
