// Tests for M3 Deduction Layer (src/core/deduction_layer.mjs)
// and M4 Non-Binary Encounter Gamelets (src/core/gamelet_engine.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  scrubToTick,
  listInFlightSignals,
  explainStockWhy,
  siftDramaticBeats,
  compareCounterfactualBranches,
  projectDualLens,
} from '../src/core/deduction_layer.mjs';
import {
  recommendGamelet,
  createClocksGamelet,
  stepClocksGamelet,
  createWitsDuelGamelet,
  stepWitsDuel,
  createBeatTensionGamelet,
  stepBeatTension,
  createTacticalDuelGamelet,
  stepTacticalDuelGamelet,
  applyGameletVectorToActor,
} from '../src/core/gamelet_engine.mjs';
import {
  createTimescaleState,
  injectPulse,
  stepTimescale,
} from '../src/core/timescale_engine.mjs';
import {
  createActorCard,
  createSceneCard,
  interactWithActor,
} from '../src/core/entity_cards.mjs';

test('M3-1 scrub, in-flight queue, and causal provenance why-chain', () => {
  const s0 = createTimescaleState({
    stocks: [
      { id: 'rumor_src', layer: 'L0', baseline: 0, value: 0, tau: 2 },
      { id: 'alert', layer: 'L1', baseline: 10, value: 10, tau: 15 },
    ],
    flows: [
      { id: 'f_r', from: 'rumor_src', to: 'alert', channel: 'rumor', weight: 0.8, delay: 2, fidelity: 0.75 },
    ],
  });
  const p = injectPulse(s0, { stockId: 'rumor_src', delta: 40, reason: 'leaked_note' });
  const inf = listInFlightSignals(p.state);
  assert.equal(inf.length, 1);
  assert.equal(inf[0].etaTicks, 2);
  assert.ok(inf[0].distortionLoss > 0);

  const s2 = stepTimescale(p.state, 2).state;
  const scrubbed = scrubToTick(s2, 0);
  assert.equal(scrubbed.ok, true);
  assert.equal(scrubbed.tick, 0);
  assert.equal(scrubbed.snapshot.stockVals.alert, 10);

  const why = explainStockWhy(s2, 'alert');
  assert.equal(why.ok, true);
  assert.ok(why.currentValue > 10);
  assert.ok(why.summaryLines.some((l) => l.includes('rumor') && l.includes('失真损耗')));
});

test('M3-2 Story Sifting, counterfactual fork diff, and dual lens POV isolation', () => {
  let actor = createActorCard({
    id: 'a1',
    name: '林',
    defense: '沉默转身',
    memories: [{ id: 'm1', keywords: ['信'], event: '失信', scar: '怕被隐瞒', intensity: 85, arousalShift: 22 }],
    secrets: ['secret_map_location'],
    beliefs: { knows: ['窗外下雨'], blindSpot: '不知道对方已拿到密信' },
  });
  let scene = createSceneCard({
    id: 'sc1',
    name: '长廊',
    overrides: { rumor: 58, alertLevel: 60 },
    traces: [
      { id: 't_old', kind: 'dust', text: '微弱脚印', freshness: 10, decayPerTick: 5, discoverThreshold: 30 },
    ],
  });
  const inter = interactWithActor(actor, 'probe_boundary', { scene, note: '问起那封信' });
  actor = inter.actor;
  scene = inter.scene;

  const beats = siftDramaticBeats({ actors: [actor], scenes: [scene], dynState: actor.dynamics });
  assert.ok(beats.length >= 2, 'should surface dramatic moments across actor and scene');
  assert.ok(beats.some((b) => b.kind === 'scene_pressure'));

  const lens = projectDualLens(actor, scene);
  assert.deepEqual(lens.actorPov.knows, ['窗外下雨']);
  assert.equal(lens.godOnly.blindSpot, '不知道对方已拿到密信');
  assert.equal(lens.godOnly.secrets[0], 'secret_map_location');
  assert.equal(lens.godOnly.hiddenTraces.length, 1);

  const cmp = compareCounterfactualBranches(
    actor.dynamics,
    [
      { id: 'soothe', label: '降温坦白', pulses: [{ stockId: 'a1.arousal', delta: -25, reason: 'truth' }] },
      { id: 'press', label: '继续逼问', pulses: [{ stockId: 'a1.arousal', delta: 30, reason: 'press' }] },
    ],
    3,
  );
  assert.equal(cmp.ok, true);
  assert.equal(cmp.branches.length, 2);
  assert.ok(cmp.branches[0].diffs.length >= 1);
});

test('M4-1 non-binary gamelets (Progress Clocks, Wits Duel, Beat Tension) emit costVectors', () => {
  assert.equal(recommendGamelet({ intentText: '赶在天亮前潜入排查' }).type, 'progress_clocks');
  assert.equal(recommendGamelet({ intentText: '公堂对峙质问对方' }).type, 'wits_duel');
  assert.equal(recommendGamelet({ intentText: '安静试探旧事' }).type, 'beat_tension');

  // 1) Progress Clocks with Devil's Bargain & Flashback
  const g0 = createClocksGamelet();
  const s1 = stepClocksGamelet(g0, { move: 'devils_bargain', bargainNote: '交出半张线索' });
  assert.equal(s1.ok, true);
  assert.equal(s1.gamelet.clocks[0].filled, 2);
  assert.ok(s1.costVector.exposure > 0 && s1.costVector.debt > 0, 'bargain must carry guaranteed side-effect');
  const s2 = stepClocksGamelet(s1.gamelet, { move: 'flashback', flashbackNote: '提前买通门房' });
  assert.equal(s2.ok, true);
  assert.ok(s2.costVector.fatigue > 0);

  // 2) Wits Duel simultaneous matrix -> non-binary compromise tier
  let w = createWitsDuelGamelet({ playerDisp: 4, rivalDisp: 4 });
  const w1 = stepWitsDuel(w, { playerMove: 'press', rivalMove: 'feint' });
  assert.equal(w1.ok, true);
  assert.ok(w1.gamelet.rivalDisp < w.rivalDisp);
  const w2 = stepWitsDuel(w1.gamelet, { playerMove: 'feint', rivalMove: 'press' });
  assert.equal(w2.ok, true);
  assert.equal(w2.gamelet.settled, true);
  assert.notEqual(w2.compromiseTier, 'win', 'must never emit binary win/lose');
  assert.notEqual(w2.compromiseTier, 'lose', 'must never emit binary win/lose');

  // 3) Beat Tension 4 orthogonal curves + write-back to real ActorCard
  const b0 = createBeatTensionGamelet();
  const b1 = stepBeatTension(b0, { mode: 'silence', tact: 1.5 });
  assert.equal(b1.ok, true);
  assert.ok(b1.gamelet.curves.suppression > b0.curves.suppression);
  assert.ok(b1.gamelet.curves.alertness > b0.curves.alertness);

  const actor = createActorCard({ id: 'oc_g', name: '影' });
  const applied = applyGameletVectorToActor(actor, s1.costVector, { reason: 'devils_bargain' });
  assert.ok(applied.actor.dynamics.stocks['oc_g.exposure'].value > 20);
  assert.ok(applied.relationAfter.debt > 0);
});

test('M4-2 tactical_duel adapter wraps duel_layer_b into non-binary costVectors', () => {
  const g0 = createTacticalDuelGamelet({ seed: 7, playerHp: 20, enemyHp: 8 });
  const s1 = stepTacticalDuelGamelet(g0, { action: 'GUARD' });
  assert.equal(s1.ok, true);
  assert.equal(s1.gamelet.round, 1);
  assert.ok(s1.costVector.fatigue > 0 && s1.costVector.arousal > 0);

  const s2 = stepTacticalDuelGamelet(s1.gamelet, { action: 'STRIKE' });
  assert.equal(s2.ok, true);
  const s3 = stepTacticalDuelGamelet(s2.gamelet, { action: 'STRIKE' });
  assert.equal(s3.ok, true);
  assert.equal(s3.gamelet.settled, true);
  assert.notEqual(s3.outcomeTier, 'win', 'must map duel outcome to non-binary tier');
  assert.notEqual(s3.outcomeTier, 'lose', 'must map duel outcome to non-binary tier');
  assert.ok(['clean_hold', 'costly_breakthrough', 'mutual_attrition', 'contested_retreat', 'forced_withdrawal'].includes(s3.outcomeTier));
});
