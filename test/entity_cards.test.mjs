// Tests for M2 Parity-Depth ActorCard & SceneCard (src/core/entity_cards.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createActorCard,
  createSceneCard,
  tickSceneBackground,
  triggerActorMemories,
  interactWithActor,
  projectActorPov,
  exportCoreCapsule,
  importCoreCapsuleToAu,
} from '../src/core/entity_cards.mjs';

test('M2-1 zero-story blank ActorCard + SceneCard support multi-decay & trace aging', () => {
  const actor = createActorCard({
    id: 'oc_1',
    name: '零号',
    overrides: { autonomy: 90, pact: 85 },
    memories: [
      { id: 'm1', keywords: ['密信'], event: '旧约失信', scar: '对匿名来信极度戒备', intensity: 80, arousalShift: 20 },
    ],
    secrets: ['hidden_identity'],
    beliefs: { knows: ['桌上有蜡封'], suspects: ['信是假的'], blindSpot: '不知门外有人' },
  });
  let scene = createSceneCard({
    id: 'sc_room',
    name: '旧档案室',
    overrides: { rumor: 15, surveillance: 75, supplies: 40 },
    traces: [
      { id: 'tr1', kind: 'scuff', text: '门边新鞋印', keywords: ['鞋印'], freshness: 50, decayPerTick: 10, discoverThreshold: 30 },
    ],
  });
  assert.equal(actor.dynamics.stocks['oc_1.autonomy'].value, 90);
  assert.equal(scene.dynamics.stocks['sc_room.rumor'].layer, 'L1');
  assert.equal(scene.dynamics.stocks['sc_room.supplies'].layer, 'L3');

  // Spike rumor above baseline 15, then verify background slow clock decays it AND propagates to alertLevel
  scene = {
    ...scene,
    dynamics: {
      ...scene.dynamics,
      stocks: {
        ...scene.dynamics.stocks,
        'sc_room.rumor': { ...scene.dynamics.stocks['sc_room.rumor'], value: 60 },
      },
    },
  };
  scene = tickSceneBackground(scene, 3);
  assert.ok(scene.dynamics.stocks['sc_room.rumor'].value < 60);
  assert.equal(scene.traces[0].freshness, 20);

  // Strict POV hides blindSpot, external secrets, and aged-out faint traces
  const pov = projectActorPov(actor, scene);
  assert.deepEqual(pov.knows, ['桌上有蜡封']);
  assert.equal(pov.blindSpot, undefined);
  assert.equal(pov.secrets, undefined);
  assert.equal(pov.visibleSceneTraces.length, 0);
});

test('M2-2 Solo Spotlight multi-dim interaction triggers memories and keeps trust orthogonal to resentment', () => {
  const actor = createActorCard({
    id: 'oc_2',
    name: '林',
    memories: [{ id: 'm_key', keywords: ['旧约'], event: '曾被抛下', scar: '怕被追问旧事', intensity: 90, arousalShift: 18 }],
  });
  const scene = createSceneCard({ id: 'sc_cafe', name: '雨夜茶室' });

  const calm = interactWithActor(actor, 'tend_quiet', { scene, note: '倒了杯热茶' });
  assert.equal(calm.ok, true);
  assert.ok(calm.appliedVector.safety > 0);
  assert.ok(calm.relationAfter.trust > 50);

  const probe = interactWithActor(calm.actor, 'probe_boundary', { scene: calm.scene, note: '提起当年的旧约' });
  assert.equal(probe.ok, true);
  assert.ok(probe.triggeredMemories.length >= 1, 'keyword must wake old memory');
  assert.ok(probe.relationAfter.trust > 50, 'trust stays intact (non-binary)');
  assert.ok(probe.relationAfter.resentment > 0, 'resentment rises orthogonally alongside trust');
  assert.ok(probe.scene.traces.length >= 2);
});

test('M2-3 Cross-AU Core Capsule exports soul only and re-mounts cleanly', () => {
  const actor = createActorCard({
    id: 'oc_main',
    name: '渡鸦',
    defense: '冷言拒斥',
    overrides: { autonomy: 88, loyalty: 77 },
    beliefs: { knows: ['原世界秘密'], blindSpot: '原世界盲区' },
  });
  const cap = exportCoreCapsule(actor);
  assert.equal(cap.schema, 'p1.oc_core_capsule.v1');
  assert.equal(cap.coreStocks.autonomy.baseline, 88);
  assert.equal(cap.beliefs, undefined, 'world-bound beliefs must NOT leak into Core Capsule');

  const auActor = importCoreCapsuleToAu(cap, { newId: 'oc_au_school', newBeliefs: { knows: ['校园公告'] } });
  assert.equal(auActor.id, 'oc_au_school');
  assert.equal(auActor.dynamics.stocks['oc_au_school.autonomy'].value, 88);
  assert.deepEqual(auActor.beliefs.knows, ['校园公告']);
});

test('M2-4 visibility filtering in triggerActorMemories and projectActorPov preserves legacy public & author inspect', () => {
  const owner = createActorCard({ id: 'oc_owner', name: '当事人' });
  const witness = createActorCard({ id: 'oc_witness', name: '见证人' });
  const bystander = createActorCard({ id: 'oc_bystander', name: '旁观者' });
  const scene = createSceneCard({
    id: 'sc_mixed',
    name: '混合大厅',
    occupants: ['oc_owner', 'oc_witness', 'oc_bystander'],
    traces: [
      { id: 'tr_legacy', kind: 'clue', text: '旧公开脚印', keywords: ['脚印'], freshness: 80, discoverThreshold: 20 },
      { id: 'tr_priv', kind: 'secret', text: '私密暗号纸条', keywords: ['暗号'], freshness: 90, discoverThreshold: 20,
        linkedActorId: 'oc_owner', visibility: 'actor-private' },
      { id: 'tr_wit', kind: 'witness', text: '仅见证人见过的封口蜡', keywords: ['封口蜡'], freshness: 90, discoverThreshold: 20,
        linkedActorId: 'oc_owner', visibility: 'witness-only', witnessIds: ['oc_witness'] },
    ],
  });

  // Legacy trace without visibility defaults to public for all actors.
  assert.equal(projectActorPov(bystander, scene).visibleSceneTraces.some((t) => t.id === 'tr_legacy'), true);
  assert.equal(triggerActorMemories(bystander, '看到脚印', scene).hits.some((h) => h.traceId === 'tr_legacy'), true);

  // Private & witness-only traces MUST NOT leak or pulse unrelated bystanders even though in same scene occupants.
  const bPov = projectActorPov(bystander, scene);
  assert.equal(bPov.visibleSceneTraces.some((t) => t.id === 'tr_priv'), false);
  assert.equal(bPov.visibleSceneTraces.some((t) => t.id === 'tr_wit'), false);
  const bTrig = triggerActorMemories(bystander, '暗号 封口蜡', scene);
  assert.equal(bTrig.hits.length, 0);
  assert.equal(bTrig.actor.dynamics.stocks['oc_bystander.alertness'].value, bystander.dynamics.stocks['oc_bystander.alertness'].value);

  // Explicit witness sees witness-only trace but NOT actor-private trace.
  const wPov = projectActorPov(witness, scene);
  assert.equal(wPov.visibleSceneTraces.some((t) => t.id === 'tr_wit'), true);
  assert.equal(wPov.visibleSceneTraces.some((t) => t.id === 'tr_priv'), false);
  const wTrig = triggerActorMemories(witness, '暗号 封口蜡', scene);
  assert.equal(wTrig.hits.some((h) => h.traceId === 'tr_wit'), true);
  assert.equal(wTrig.hits.some((h) => h.traceId === 'tr_priv'), false);

  // Owner sees own private trace.
  const oPov = projectActorPov(owner, scene);
  assert.equal(oPov.visibleSceneTraces.some((t) => t.id === 'tr_priv'), true);

  // Author inspect can see all traces.
  const authorPov = projectActorPov(bystander, scene, { observer: 'author' });
  assert.equal(authorPov.visibleSceneTraces.length, 3);
  const authorTrig = triggerActorMemories(bystander, '暗号 封口蜡', scene, { observer: 'author' });
  assert.equal(authorTrig.hits.length, 2);
});

test('M2-5 legacy malformed memories/traces are normalized safely without NaN or throwing', () => {
  const actor = {
    ...createActorCard({ id: 'oc_leg', name: '旧档角色' }),
    life: { job: '钟表师', tag: 'keep_me' },
    memories: [{ id: 'm_raw', tick: 1, event: '缺少字段的旧记忆', linkedSceneId: 'sc_leg' }],
  };
  const scene = {
    ...createSceneCard({ id: 'sc_leg', name: '旧档场景' }),
    traces: [{ id: 't_raw', kind: 'activity_outcome', text: '缺少数值的痕迹', linkedActorId: 'oc_leg' }],
  };
  const trig = triggerActorMemories(actor, '回想刚才', scene);
  assert.equal(trig.actor.life.job, '钟表师');
  assert.equal(trig.actor.life.tag, 'keep_me');
  assert.ok(trig.hits.length >= 1);
  assert.equal(Number.isFinite(trig.actor.dynamics.stocks['oc_leg.arousal'].value), true);
  const ticked = tickSceneBackground(scene, 2);
  assert.equal(Number.isFinite(ticked.traces[0].freshness), true);
  assert.equal(ticked.traces[0].freshness, 92);
});
