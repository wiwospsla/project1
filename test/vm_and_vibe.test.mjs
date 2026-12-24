// Tests for M4 Event VM (src/core/world_vm.mjs) & Vibe Compiler (src/core/vibe_compiler.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evalConditionNode,
  matchHighestEventPage,
  executeVmCommands,
  lintEventPages,
} from '../src/core/world_vm.mjs';
import { compileVibeToPatch, describeVibeFromState } from '../src/core/vibe_compiler.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';

test('VM-1 condition tree, priority matching, zero-eval execution, and static lint', () => {
  const actor = createActorCard({
    id: 'a1',
    name: '林',
    overrides: { arousal: 72 },
    memories: [{ id: 'm1', keywords: ['密信'], event: '旧约', scar: '警惕', intensity: 80, arousalShift: 15 }],
    beliefs: { knows: ['桌上有蜡封'], suspects: [], misreads: [], blindSpot: '' },
  });
  const scene = createSceneCard({
    id: 'sc1',
    name: '档案室',
    overrides: { rumor: 55 },
    traces: [{ id: 'tr1', kind: 'scuff', text: '门口新鞋印', freshness: 80, discoverThreshold: 30 }],
  });
  const ctx = { actors: { a1: actor }, scenes: { sc1: scene }, switches: {} };

  assert.equal(
    evalConditionNode({
      all: [
        { stockCmp: { scope: 'actor', targetId: 'a1', key: 'arousal', op: '>=', value: 70 } },
        { actorKnows: '蜡封', actorId: 'a1' },
        { sceneHasTrace: '鞋印', sceneId: 'sc1' },
      ],
    }, ctx),
    true,
  );

  const pages = [
    { id: 'p_base', priority: 10, trigger: 'parallel', condition: {}, commands: [] },
    {
      id: 'p_high', priority: 40, trigger: 'autorun',
      condition: { stockCmp: { scope: 'actor', targetId: 'a1', key: 'arousal', op: '>=', value: 65 } },
      commands: [
        { op: 'pulse_stock', scope: 'scene', targetId: 'sc1', key: 'alertLevel', delta: 20 },
        { op: 'set_self_switch', sceneId: 'sc1', letter: 'B', value: true },
        { op: 'add_belief', actorId: 'a1', bucket: 'suspects', text: '有人翻过档案' },
        { op: 'add_trace', sceneId: 'sc1', text: '翻动的旧账页', keywords: ['旧账'] },
        { op: 'wake_memories', actorId: 'a1', sceneId: 'sc1', text: '密信' },
        { op: 'register_custom_stock', scope: 'actor', targetId: 'a1', stock: { id: 'sanity', label: '理智', value: 80 } },
        { op: 'launch_gamelet', gameletType: 'wits_duel', title: '对质' },
      ],
    },
  ];
  const matched = matchHighestEventPage(pages, ctx);
  assert.equal(matched.winner.id, 'p_high');

  const exec = executeVmCommands({
    actors: ctx.actors, scenes: ctx.scenes, switches: ctx.switches, commands: matched.winner.commands,
  });
  assert.equal(exec.ok, true);
  assert.equal(exec.scenes.sc1.selfSwitches.B, true);
  assert.ok(exec.scenes.sc1.dynamics.stocks['sc1.alertLevel'].value > 20);
  assert.ok(exec.actors.a1.beliefs.suspects.includes('有人翻过档案'));
  assert.ok(exec.actors.a1.dynamics.stocks['a1.sanity']);
  assert.equal(exec.launchedGamelets[0].type, 'wits_duel');

  const badLint = lintEventPages(
    [{ id: 'p_bad', commands: [{ op: 'eval_js' }, { op: 'add_belief', actorId: 'ghost' }] }],
    { actors: ctx.actors, scenes: ctx.scenes },
  );
  assert.equal(badLint.ok, false);
  assert.ok(badLint.issues.some((i) => i.code === 'UNKNOWN_VM_OP'));
  assert.ok(badLint.issues.some((i) => i.code === 'DANGLING_ACTOR_REF'));
});

test('VIBE-1 compiles 3 distinct feelings into runnable patches and describes live state back', () => {
  const p1 = compileVibeToPatch('表面冷硬护短其实怕欠人情', { actorId: 'a1', sceneId: 'sc1' });
  const p2 = compileVibeToPatch('密信被伪造，谣言和信息差满天飞', { actorId: 'a1', sceneId: 'sc1' });
  const p3 = compileVibeToPatch('雨夜茶室安静陪坐慢慢治愈', { actorId: 'a1', sceneId: 'sc1' });

  assert.equal(p1.matchedProfiles[0].id, 'repressed_attachment');
  assert.equal(p2.matchedProfiles[0].id, 'epistemic_mystery');
  assert.equal(p3.matchedProfiles[0].id, 'daily_healing');
  assert.equal(p1.recommendedGamelet.type, 'beat_tension');
  assert.equal(p2.recommendedGamelet.type, 'progress_clocks');
  assert.ok(p2.sceneOverrides.rumor >= 50);
  assert.ok(p3.actorOverrides.safety > p1.actorOverrides.safety);

  const actor = createActorCard({ id: 'a1', name: '林', overrides: { arousal: 70, safety: 35 } });
  const scene = createSceneCard({ id: 'sc1', name: '雨巷', overrides: { rumor: 60 } });
  const desc = describeVibeFromState({ actor, scene });
  assert.equal(desc.ok, true);
  assert.ok(desc.summary.includes('防御临界'));
  assert.ok(desc.summary.includes('传闻沸腾'));
});
