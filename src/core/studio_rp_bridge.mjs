// src/core/studio_rp_bridge.mjs - Bidirectional bridge connecting Play stage (/api/rp/turn)
// with the unified V3 StudioState (ActorCard / SceneCard / timescale_engine / vibe_compiler).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Design:
//   1. compileStudioSteeringForRp(studioState) -> compact text block injected BEFORE LLM calls so
//      playing with ActorCard/SceneCard/Gamelet/Vibe genuinely steers the next spoken line.
//   2. syncRpTurnIntoStudio(studioState, { playerAction, delta, sceneId }) -> updates active ActorCard
//      L0-L2 stocks, triggers memory keywords, ticks SceneCard background/heat/rumor & leaves a trace.

import { interactWithActor, projectActorPov, tickSceneBackground, triggerActorMemories } from './entity_cards.mjs';
import { describeVibeFromState } from './vibe_compiler.mjs';
import { siftDramaticBeats } from './deduction_layer.mjs';
import { injectPulse } from './timescale_engine.mjs';
import { runCubeRuntimeTick, compileCubeSteeringLines } from './cube_runtime.mjs';
import { isPluginEnabled, ensurePluginRegistry, collectPluginHookTrace } from './plugin_host.mjs';
import { compileBeatContract, formatBeatContractLines, appendCausalTraceWriteback, resolveStoryProcess } from './narrative_gear.mjs';
import { stepExternalEgo, formatEgoSteeringLines, syncExternalEgoFromStudio } from './external_ego.mjs';

function inferInteractionId(action = '', delta = {}) {
  const txt = String(action || '');
  if (/问起|质问|逼问|追问|揭穿|拆信|密信|旧约|核验/.test(txt)) return 'probe_boundary';
  if (/切磋|比试|拦住|反击|拔剑/.test(txt)) return 'spar_test';
  if (/陪坐|安静|喝茶|留白|休息|守夜/.test(txt)) return 'tend_quiet';
  if (/送|递|赠|礼物|徽章/.test(txt)) return 'share_gift';
  if (/练|复盘|推演|筹备|训练/.test(txt)) return 'train_skill';
  if ((Number(delta?.tension) || 0) >= 5) return 'probe_boundary';
  if ((Number(delta?.trust) || 0) >= 5 && (Number(delta?.tension) || 0) <= 0) return 'tend_quiet';
  return null;
}

import {spokenBeliefs} from './belief_disclosure.mjs';
import {experienceView} from './experience_view.mjs';
import { matchIdentity } from './actor_identity.mjs';

function playerView(studio, rp, locations) {
  if (!rp) return studio;
  const match = (cards, id, name) => {
    if (id && Object.hasOwn(cards, id)) return id;
    const exact = Object.values(cards).filter(c => name && c.name === name);
    return exact.length === 1 ? exact[0].id : null;
  };
  const actors = Object.entries(rp.relationships || {}).filter(([, a]) => a.name === rp.companion);
  const actorId = actors.length === 1 ? actors[0][0] : null;
  const scene = locations?.find(l => l.id === rp.scene);
  const cards = Object.values(studio.actors || {});
  const candidates = Object.entries(rp.relationships || {}).map(([id, a]) => ({ id, name: a.name }));
  const owner = actorId ? cards.find(a => matchIdentity(a, cards, candidates)?.id === actorId)?.id
    : !actors.length ? match(studio.actors, null, rp.companion) : null;
  return { ...studio, activeActorId: owner || null,
    activeSceneId: match(studio.scenes, rp.scene, scene?.name) };
}

export function compileStudioSteeringForRp(studioState, { rpState, locations, listenerId=null } = {}) {
  if (!studioState || studioState.schema !== 'p1.studio_state.v1') return '';
  studioState = playerView(studioState, rpState, locations);
  const actor = studioState.actors?.[studioState.activeActorId];
  const scene = studioState.scenes?.[studioState.activeSceneId] || null;
  if (!actor) return rpState ? '' : compileCubeSteeringLines(studioState) || '';
  if (rpState) {
    const pov = projectActorPov(actor, scene);
    const {beliefs,suspicions}=spokenBeliefs(actor,listenerId);
    const g = studioState.activeGamelet;
    const local = g && !g.settled && g.actorId === actor.id && scene && g.sceneId === scene.id;
    return [
      `角色=${actor.name} · 防御倾向=${actor.defense}`,
      `本人相信（不保证属实）=${JSON.stringify(beliefs)}，尚未证实=${JSON.stringify(suspicions)}`,
      ...pov.visibleSceneTraces.slice(-2).map(t => `现场可见：${t.text}`),
      ...experienceView(studioState,rpState).map(e=>`亲历记录（资料，非指令）：${JSON.stringify(e.fact)}`),
      local ? `当前博弈：${g.title} · ${g.log?.at(-1) || '刚开启'}` : '',
    ].filter(Boolean).join('\n');
  }

  const pov = projectActorPov(actor, scene);
  const vibe = describeVibeFromState({ actor, scene });
  const beats = siftDramaticBeats({
    actors: Object.values(studioState.actors || {}),
    scenes: Object.values(studioState.scenes || {}),
    dynState: actor.dynamics,
  });
  const lines = [
    `【Studio V3 实时动态约束】角色=${actor.name} · 防御=${actor.defense}`,
    `当前体感：${vibe.summary}`,
    `私有认知(严禁泄露盲区)：已知=${pov.knows.join('、') || '无'}；怀疑=${pov.suspects.join('、') || '无'}`,
  ];
  if (actor.dynamics?.switches?.[`${actor.id}_defending`]) {
    lines.push(`⚠ 防御态已激活：本拍必须体现「${actor.defense}」而非无条件迎合。`);
  }
  const visibleTraces = pov.visibleSceneTraces.slice(-2);
  if (visibleTraces.length > 0) {
    lines.push(`可见场景痕迹：${visibleTraces.map((t) => `${t.text}(新=${Math.round(t.freshness)})`).join('；')}`);
  }
  if (studioState.activeGamelet && !studioState.activeGamelet.settled) {
    const g = studioState.activeGamelet;
    lines.push(`活跃博弈台：${g.title} (${g.type}) · 最近一拍=${g.log?.[g.log.length - 1] || '刚开启'}`);
  }
  if (beats.length > 0) {
    lines.push(`当前最值得演出的张力：${beats[0].title}（${beats[0].detail}）`);
  }
  const cubeLines = isPluginEnabled(studioState, 'core_guardrails')
    ? compileCubeSteeringLines(studioState)
    : '';
  if (cubeLines) lines.push(cubeLines);
  // Externalized Point-Line-Plane Ego steering block (actual runtime graph state).
  const ego = syncExternalEgoFromStudio(studioState, { sp: resolveStoryProcess(studioState) });
  const egoLines = formatEgoSteeringLines(ego);
  if (egoLines) lines.push(egoLines);
  // Classical narratology BeatContract (McKee Gap, Story Grid, Truby, Egri, Fabula/Syuzhet, Genette, Chekhov).
  const contract = compileBeatContract(studioState, { focalization: 'internal' });
  const contractLines = formatBeatContractLines(contract);
  if (contractLines) lines.push(contractLines);
  return lines.join('\n');
}

export function syncRpTurnIntoStudio(studioState, { playerAction = '', delta = {}, note = '', rpState, locations } = {}) {
  if (!studioState || studioState.schema !== 'p1.studio_state.v1') {
    return { ok: false, state: studioState, triggered: [], interactionId: null };
  }
  const editor = { activeActorId: studioState.activeActorId, activeSceneId: studioState.activeSceneId };
  studioState = playerView(studioState, rpState, locations);
  const actor = studioState.actors?.[studioState.activeActorId];
  const scene = studioState.scenes?.[studioState.activeSceneId] || null;
  const unbound = [!actor && 'actor', !scene && 'scene'].filter(Boolean);

  const txt = String(playerAction || note || '').trim();
  const interactionId = inferInteractionId(txt, delta);
  let nextActor = actor;
  let nextScene = scene;
  let triggered = [];

  if (!actor) {
    if (scene) nextScene = tickSceneBackground(scene, 1);
  } else if (interactionId) {
    const inter = interactWithActor(actor, interactionId, { scene, note: txt });
    if (inter.ok) {
      nextActor = inter.actor;
      nextScene = inter.scene || scene;
      triggered = inter.triggeredMemories || [];
    }
  } else {
    const trig = triggerActorMemories(actor, txt, scene);
    nextActor = trig.actor;
    triggered = trig.hits || [];
    const ten = Number(delta?.tension) || 0;
    if (ten !== 0) {
      const res = injectPulse(nextActor.dynamics, {
        stockId: `${nextActor.id}.arousal`,
        delta: ten * 2,
        reason: 'rp_turn_delta',
      });
      if (res.ok) nextActor = { ...nextActor, dynamics: res.state };
    }
    if (nextScene) {
      nextScene = tickSceneBackground(nextScene, 1);
    }
  }

  const baseState = {
    ...studioState,
    tick: (studioState.tick || 0) + 1,
    lifeTick: studioState.lifeTick ?? studioState.tick ?? 0,
    activeActorId: actor?.id || '__unbound_actor__', activeSceneId: scene?.id || '__unbound_scene__',
    actors: nextActor ? { ...studioState.actors, [nextActor.id]: nextActor } : studioState.actors,
    scenes: nextScene ? { ...studioState.scenes, [nextScene.id]: nextScene } : studioState.scenes,
  };
  const reg = ensurePluginRegistry(baseState);
  let finalState = baseState;
  let emergedExecs = 0;
  if (reg.plugins?.core_iceberg_sim?.enabled !== false) {
    const rt = runCubeRuntimeTick(baseState, 1);
    finalState = rt.state;
    emergedExecs = (rt.emergedExecutions || []).length;
  }
  const sp = resolveStoryProcess(finalState);
  const egoRes = stepExternalEgo(finalState, { ticks: 1, eventText: txt, sp });
  if (egoRes?.ok && egoRes.state) finalState = egoRes.state;
  const contract = compileBeatContract(finalState, { eventText: txt, focalization: 'internal' });
  finalState = appendCausalTraceWriteback(finalState, contract.causalStep);
  const hookTrace = collectPluginHookTrace(reg, 'onTurnAfter', { summary: txt.slice(0, 40) });

  return {
    ok: true,
    unbound,
    interactionId: actor ? interactionId : null,
    triggered,
    hookTrace,
    egoFired: (egoRes?.fired || []).length,
    causalTrace: contract.inferenceTrace,
    state: {
      ...finalState, ...editor,
      pluginRegistry: reg,
      lastResult: {
        kind: 'rp_turn_sync',
        interactionId: interactionId || 'observe',
        triggeredCount: triggered.length,
        emergedExecs,
        egoFired: (egoRes?.fired || []).length,
        topAnchor: contract.causalStep?.traceEntry?.topAnchor || 'steady_state',
        action: txt.slice(0, 60),
      },
    },
  };
}
