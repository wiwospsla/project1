import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  runLogicPipeline, hashLogicConfig, DEFAULT_LOGIC_CONFIG,
} from '../src/core/logic_port.mjs';
import {
  createEventWorld, registerEntity, tickWorld, foldEntityCold, unfoldEntityCold,
  replayDecisionLog, worldStateHash,
} from '../src/core/event_kernel.mjs';
import {
  createMondstadtWorldpack, MONDSTADT_LOGIC_PROFILES,
} from '../src/scenarios/mondstadt.mjs';
import {
  createProviderRouter, createDeterministicProvider,
} from '../src/shell/provider_adapter.mjs';

const makeSleepWorld = (sleepCount) => {
  let w = createEventWorld({ worldId: 'lod-bench' });
  for (let i = 0; i < 10; i += 1) {
    w = registerEntity(w, {
      id: `hot_${i}`, zone: 'center', lod: 'HOT_CONE',
      clock: { interval: 1, nextWakeup: 1 },
      state: { energy: 100, loc: 'center' },
      invariants: { anchor: `hot_${i}` },
    }).world;
  }
  for (let i = 0; i < sleepCount; i += 1) {
    w = registerEntity(w, {
      id: `cold_${i}`, zone: `far_${i % 20}`, lod: 'COLD_COMPRESSED',
      clock: { interval: 500, nextWakeup: 500 },
      state: { energy: 50, loc: `far_${i % 20}` },
      invariants: { anchor: `cold_${i}` },
    }).world;
  }
  return w;
};

test('Z1 anti-fake LOD: O(active) visited/copied/delta bytes across 1k->50k sleepers + cold/hot roundtrip', () => {
  const w1k = makeSleepWorld(1000);
  const w50k = makeSleepWorld(50000);
  const decide = ({ entity }) => ({
    intent: 'patrol', actionPlan: { kind: 'MOVE', target: 'center', resourceKey: null },
    affectDelta: { calm: 1 }, belief: { at: entity.zone },
    justification: { rule: 'bench_patrol' },
  });
  const r1k = tickWorld(w1k, { decide });
  const r50k = tickWorld(w50k, { decide });
  assert.equal(r1k.metrics.visitedCount, 10);
  assert.equal(r50k.metrics.visitedCount, 10);
  assert.equal(r1k.metrics.copiedCount, 10);
  assert.equal(r50k.metrics.copiedCount, 10);
  assert.ok(
    r50k.metrics.deltaBytes <= r1k.metrics.deltaBytes * 2 + 128,
    `deltaBytes scaled linearly: 1k=${r1k.metrics.deltaBytes}, 50k=${r50k.metrics.deltaBytes}`,
  );
  // Cold-hot roundtrip equivalence & tamper detection
  const folded = foldEntityCold(r1k.world, 'hot_0');
  assert.equal(folded.ok, true);
  assert.equal(folded.world.entities.get('hot_0').lod, 'COLD_COMPRESSED');
  const unfolded = unfoldEntityCold(folded.world, 'hot_0');
  assert.equal(unfolded.ok, true);
  assert.deepEqual(unfolded.entity.state, r1k.world.entities.get('hot_0').state);
  // Early wakeup via cross-zone event
  const woke = tickWorld(folded.world, { decide, earlyWakeIds: ['hot_0'] });
  assert.equal(woke.world.entities.get('hot_0').lod, 'HOT_CONE');
  assert.ok(woke.metrics.visitedCount >= 10);
});

test('Z2 anti-fake collision: Mondstadt 5 chars order-independent, anonymized, no double-book + organic growth', () => {
  const packA = createMondstadtWorldpack();
  const packB = createMondstadtWorldpack({ shuffleOrder: [4, 2, 0, 3, 1], anonymize: true });
  assert.equal(packA.entities.length, 5);
  assert.equal(packB.entities.length, 5);
  const runPack = (pack, logicCfg) => {
    let w = createEventWorld({ worldId: pack.worldId, rules: pack.rules });
    for (const ent of pack.entities) w = registerEntity(w, ent).world;
    const decide = ({ entity, world, params }) => runLogicPipeline({
      state: entity.state, context: { worldTick: world.tick, zone: entity.zone, events: pack.events },
      params: params ?? logicCfg,
    });
    const t1 = tickWorld(w, { decide, paramsByEntity: pack.logicParams });
    const t2 = tickWorld(t1.world, { decide, paramsByEntity: pack.logicParams });
    return { t1, t2 };
  };
  const resA = runPack(packA, DEFAULT_LOGIC_CONFIG);
  const resB = runPack(packB, DEFAULT_LOGIC_CONFIG);
  // Exclusive resource claimed by at most 1 actor
  assert.equal(resA.t1.collisions.length >= 1, true);
  assert.equal(resB.t1.collisions.length >= 1, true);
  for (const col of resA.t1.collisions) {
    assert.equal(col.winners.length, 1);
    assert.ok(col.blocked.length >= 1);
  }
  // Same winner count & collision count regardless of registration order or anonymized names
  assert.equal(resA.t1.collisions.length, resB.t1.collisions.length);
  assert.equal(resA.t1.committedEvents.length, resB.t1.committedEvents.length);
  // Organic event growth: collision spawns follow-up event in t2
  assert.ok(resA.t2.committedEvents.some((e) => e.parentEventId !== null));
  // Remove contention -> collision disappears naturally
  const noContend = createMondstadtWorldpack({ disableContention: true });
  const resC = runPack(noContend, DEFAULT_LOGIC_CONFIG);
  assert.equal(resC.t1.collisions.length, 0);
});

test('Z3 anti-fake replay & pluggability: cross-swap 2 logic configs x 2 providers + timeout fallback + 0-call replay', () => {
  const cfg1 = MONDSTADT_LOGIC_PROFILES.freedom;
  const cfg2 = MONDSTADT_LOGIC_PROFILES.order;
  assert.notEqual(hashLogicConfig(cfg1), hashLogicConfig(cfg2));
  const pack = createMondstadtWorldpack();
  const baseWorld = pack.entities.reduce(
    (w, ent) => registerEntity(w, ent).world,
    createEventWorld({ worldId: pack.worldId, rules: pack.rules }),
  );
  let mockCalls = 0;
  const flakyLlm = {
    id: 'mock_llm_a', kind: 'llm', capabilities: ['decide'], costHint: 5,
    health: () => ({ ok: true }),
    invoke: (req) => {
      mockCalls += 1;
      if (mockCalls === 2) return { ok: false, code: 'TIMEOUT', error: 'simulated timeout' };
      return {
        ok: true, output: {
          intent: 'llm_override', belief: { source: 'mock_llm_a' },
          affectDelta: { intrigue: 2 },
          actionPlan: { kind: 'CLAIM', target: 'angel_share_stage', resourceKey: 'res:stage_t1' },
          justification: { rule: 'llm_proposal', configHash: hashLogicConfig(req.params) },
        },
      };
    },
  };
  const detProvider = createDeterministicProvider();
  const router = createProviderRouter({
    providers: [flakyLlm, detProvider],
    policy: { primary: 'mock_llm_a', fallback: 'deterministic', timeoutMs: 50 },
  });
  const r1 = tickWorld(baseWorld, {
    decide: (ctx) => router.decide(ctx),
    paramsByEntity: Object.fromEntries(pack.entities.map((e) => [e.id, cfg1])),
  });
  const r2 = tickWorld(r1.world, {
    decide: (ctx) => router.decide(ctx),
    paramsByEntity: Object.fromEntries(pack.entities.map((e) => [e.id, cfg2])),
  });
  const log = router.getDecisionLog();
  assert.ok(log.length >= 10);
  assert.ok(log.some((d) => d.fallbackUsed === true && d.providerId === 'deterministic'));
  // Hot-swap primary provider and replay offline -> ZERO provider calls, identical step hashes
  let swapCalls = 0;
  router.registerProvider({
    id: 'mock_llm_b', kind: 'llm', capabilities: ['decide'], costHint: 3,
    health: () => ({ ok: true }),
    invoke: () => { swapCalls += 1; return { ok: true, output: {} }; },
  });
  router.setPolicy({ primary: 'mock_llm_b', fallback: 'deterministic' });
  const callsBefore = mockCalls;
  const replayed = replayDecisionLog(baseWorld, log, { ticks: 2 });
  assert.equal(mockCalls, callsBefore);
  assert.equal(swapCalls, 0);
  assert.equal(replayed.stepHashes[0], worldStateHash(r1.world));
  assert.equal(replayed.stepHashes[1], worldStateHash(r2.world));
});
