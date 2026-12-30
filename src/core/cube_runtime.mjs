// src/core/cube_runtime.mjs - Real live runtime engine connecting StoryCube into simulation ticks.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Eliminates ALL earlier stub/zero-call fields:
//   1. Calls stepIcebergNodes() on every tick/turn and ACTUALLY applies passiveFactors to live
//      SceneCard / ActorCard stocks and lock switches.
//   2. When an iceberg node crosses into 'emerged', finds linked facetBundles (via icebergRef) and
//      ACTUALLY runs bundle.effectFacet.commands via world_vm.executeVmCommands().
//   3. Follows bundle.ports.out magnet links to chain downstream facetBundles (with step cap).
//   4. Compiles active composites' guardrails & pacing plus iceberg water levels into steering text.

import { stepIcebergNodes, sinkIcebergToAftermath, createEmptyCube } from './cube_architecture.mjs';
import { injectPulse } from './timescale_engine.mjs';
import { executeVmCommands, evalConditionNode } from './world_vm.mjs';
import { scheduleGamelets } from './gamelet_engine.mjs';
import { isPluginEnabled, getPluginParam, resolveCapability } from './plugin_host.mjs';

const MAX_CHAIN_STEPS = 8;

function applyPassiveFactor(state, factor) {
  const target = String(factor?.target || '').trim();
  const delta = Number(factor?.scaledDelta ?? factor?.delta ?? 0);
  if (!target) return null;

  // Lock switch convention: "exit.locked" or "switch:<key>" sets global switch true while submerged.
  if (target === 'exit.locked' || target.startsWith('switch:')) {
    const key = target === 'exit.locked' ? `ice_lock_${factor.icebergId}` : target.slice(7);
    state.switches = { ...(state.switches || {}), [key]: delta > 0 };
    return { kind: 'switch', key, value: delta > 0 };
  }

  // Stock target convention: "scene.<key>", "actor.<key>", or "<entityId>.<key>".
  const [scopeRaw, key] = target.split('.');
  if (!key) return null;
  if (scopeRaw === 'scene') {
    const scId = state.activeSceneId || Object.keys(state.scenes || {})[0];
    const sc = state.scenes?.[scId];
    if (!sc) return null;
    const res = injectPulse(sc.dynamics, {
      stockId: `${scId}.${key}`, delta, reason: `iceberg:${factor.icebergId}`,
    });
    if (res.ok) state.scenes = { ...state.scenes, [scId]: { ...sc, dynamics: res.state } };
    return { kind: 'stock', target: `${scId}.${key}`, applied: res.applied ?? 0 };
  }
  const aid = scopeRaw === 'actor'
    ? (state.activeActorId || Object.keys(state.actors || {})[0])
    : scopeRaw;
  const actor = state.actors?.[aid];
  if (actor) {
    const res = injectPulse(actor.dynamics, {
      stockId: `${aid}.${key}`, delta, reason: `iceberg:${factor.icebergId}`,
    });
    if (res.ok) state.actors = { ...state.actors, [aid]: { ...actor, dynamics: res.state } };
    return { kind: 'stock', target: `${aid}.${key}`, applied: res.applied ?? 0 };
  }
  const sc = state.scenes?.[scopeRaw];
  if (sc) {
    const res = injectPulse(sc.dynamics, {
      stockId: `${scopeRaw}.${key}`, delta, reason: `iceberg:${factor.icebergId}`,
    });
    if (res.ok) state.scenes = { ...state.scenes, [scopeRaw]: { ...sc, dynamics: res.state } };
    return { kind: 'stock', target: `${scopeRaw}.${key}`, applied: res.applied ?? 0 };
  }
  return null;
}

// Execute one facetBundle's effectFacet.commands through world_vm and follow ports.out magnet chain.
export function executeBundleWithPorts(studioState, bundleId, { sinkLinkedIceberg = false, completed = [], icebergId } = {}) {
  const cube = studioState.cube?.schema === 'p1.story_cube.v1' ? studioState.cube : createEmptyCube();
  const next = {
    ...studioState,
    actors: { ...(studioState.actors || {}) },
    scenes: { ...(studioState.scenes || {}) },
    switches: { ...(studioState.switches || {}) },
    cube,
  };
  const executed = [];
  const launchedGamelets = [];
  const queue = Array.isArray(bundleId) ? [...bundleId] : [bundleId];
  const waiting = new Set();
  const signals = [];
  const inbox = studioState.cube?.portSignals || [];
  const visited = new Set(completed);
  let steps = 0;

  while (queue.length > 0 && steps < MAX_CHAIN_STEPS) {
    const curId = queue.shift();
    if (!curId || visited.has(curId)) continue;
    const bundle = next.cube.facetBundles?.[curId];
    if (!bundle || (icebergId && bundle.icebergRef && bundle.icebergRef !== icebergId)) continue;
    const ready = (bundle.ports?.in || []).every(ref => {
      const sourceId = typeof ref === 'string' ? ref : ref?.sourceId;
      const source = next.cube.facetBundles?.[sourceId];
      if (!source) return false;
      if (source.icebergRef && source.icebergRef !== bundle.icebergRef) {
        return inbox.some(s => s.from === sourceId && s.to === curId && s.destination === icebergId);
      }
      return visited.has(sourceId);
    });
    if (!ready || !evalConditionNode(bundle.triggerFacet?.condition, next)) {
      waiting.add(curId);
      continue;
    }
    waiting.delete(curId);
    visited.add(curId);
    steps += 1;

    const rawCmds = bundle.effectFacet?.commands || [];
    const activeScId = next.activeSceneId || Object.keys(next.scenes)[0] || 'sc_1';
    const activeAcId = next.activeActorId || Object.keys(next.actors)[0] || 'oc_1';
    const normalizedCmds = rawCmds.map((c) => {
      if (c.op === 'add_trace' && !c.sceneId) return { ...c, sceneId: activeScId };
      if (c.op === 'pulse_stock' && !c.targetId) {
        return { ...c, scope: c.scope || 'actor', targetId: c.scope === 'scene' ? activeScId : activeAcId };
      }
      return c;
    });
    const vmRes = executeVmCommands({
      actors: next.actors,
      scenes: next.scenes,
      switches: next.switches,
      commands: normalizedCmds,
      commonEvents: next.commonEvents || {},
      tick: next.tick || 0,
    });
    next.actors = vmRes.actors;
    next.scenes = vmRes.scenes;
    next.switches = vmRes.switches;
    if (vmRes.stageAudio) next.stageAudio = vmRes.stageAudio;
    const gate = vmRes.launchedGamelets.length ? resolveCapability(next, 'gamelet.moves') : null;
    if (gate?.ok) {
      launchedGamelets.push(...vmRes.launchedGamelets);
      Object.assign(next, scheduleGamelets(next, vmRes.launchedGamelets, next.actors[activeAcId]?.id, next.scenes[activeScId]?.id));
    }
    executed.push({
      ...(gate && !gate.ok ? { skippedGamelets:vmRes.launchedGamelets.length, reason:gate.code } : {}),
      bundleId: curId,
      label: bundle.label,
      form: bundle.form,
      cmdCount: normalizedCmds.length,
      vmTrace: vmRes.trace,
    });

    if (sinkLinkedIceberg && bundle.icebergRef && next.cube.icebergNodes?.[bundle.icebergRef]) {
      const sunk = sinkIcebergToAftermath(next.cube, bundle.icebergRef, `${bundle.label} 已执行并留余波`);
      if (sunk.ok) next.cube = sunk.cube;
    }

    // Follow magnet ports.out to chain downstream bundles!
    for (const outRef of bundle.ports?.out || []) {
      const targetId = typeof outRef === 'string' ? outRef : outRef?.targetId;
      const target = next.cube.facetBundles?.[targetId];
      if (!target || visited.has(targetId)) continue;
      if (icebergId && target.icebergRef && target.icebergRef !== icebergId) {
        const linked = target.ports?.in?.some(ref => (typeof ref === 'string' ? ref : ref?.sourceId) === curId);
        if (linked) signals.push({ from: curId, to: targetId, destination: target.icebergRef, sentAt: next.cube.tick });
      } else queue.push(targetId);
    }
  }

  const pending = [...new Set([...waiting, ...queue])].filter(id => !visited.has(id));
  return { ok: true, executed, launchedGamelets, pending, signals, state: next };
}

// Advance StoryCube inside the real simulation loop: step iceberg -> apply passive factors ->
// auto-execute emerged linked bundles (and ports.out chains) -> sink to aftermath.
export function runCubeRuntimeTick(studioState, ticks = 1) {
  if (!isPluginEnabled(studioState, 'core_iceberg_sim')) {
    return {
      ok: true,
      disabledByPlugin: true,
      transitions: [],
      passiveResults: [],
      passiveWarnings: [],
      emergedExecutions: [],
      state: studioState,
    };
  }
  const baseCube = studioState.cube?.schema === 'p1.story_cube.v1' ? studioState.cube : createEmptyCube();
  if (Object.keys(baseCube.icebergNodes || {}).length === 0) {
    return {
      ok: true,
      transitions: [],
      passiveResults: [],
      passiveWarnings: [],
      emergedExecutions: [],
      state: studioState,
    };
  }
  const autoPassive = getPluginParam(studioState, 'core_iceberg_sim', 'autoApplyPassive', true) !== false;
  const autoEmerge = getPluginParam(studioState, 'core_iceberg_sim', 'autoEmergeExec', true) !== false;
  const stepped = stepIcebergNodes(baseCube, ticks);
  let cur = { ...studioState, cube: stepped.cube };
  const passiveResults = [];
  const passiveWarnings = [];
  if (autoPassive) {
    for (const pf of stepped.passiveApplied) {
      const r = applyPassiveFactor(cur, pf);
      if (r) passiveResults.push(r);
      else passiveWarnings.push({ icebergId: pf.icebergId, target: pf.target || '', code: 'UNRESOLVED_PASSIVE_TARGET' });
    }
  }

  const emergedExecutions = [];
  if (autoEmerge) {
    const progress = { ...cur.cube.emergenceProgress };
    const sent = [];
    for (const node of Object.values(stepped.cube.icebergNodes)) {
      const prior = progress[node.id];
      if (node.waterLevel === 'aftermath') { delete progress[node.id]; continue; }
      if (node.waterLevel !== 'emerged') continue;
      const linked = Object.values(cur.cube.facetBundles || {}).filter(b => b.icebergRef === node.id);
      const roots = linked.map(b => b.id);
      const queue = [...new Set([...(prior?.pending || []), ...roots])];
      if (!queue.length) continue;
      const completed = prior?.completed || [];
      const exec = executeBundleWithPorts(cur, queue, { completed, icebergId: node.id });
      cur = exec.state;
      emergedExecutions.push(...exec.executed);
      sent.push(...exec.signals);
      if (exec.pending.length) {
        progress[node.id] = { completed: [...completed, ...exec.executed.map(e => e.bundleId)], pending: exec.pending };
      } else {
        delete progress[node.id];
        const note = linked.map(b => b.label).join('、') + ' 已执行并留余波';
        const sunk = sinkIcebergToAftermath(cur.cube, node.id, note);
        if (sunk.ok) cur = { ...cur, cube: sunk.cube };
      }
    }
    // Publish only after all nodes ran so insertion order cannot leak a message in its sending tick.
    const delivered = new Set(emergedExecutions.map(e => e.bundleId));
    const retained = new Map();
    for (const signal of [...(cur.cube.portSignals || []), ...sent]) {
      const dest = cur.cube.icebergNodes[signal.destination];
      if (!dest || dest.waterLevel === 'aftermath' || delivered.has(signal.to)) continue;
      retained.set(JSON.stringify([signal.from, signal.to]), signal);
    }
    cur = { ...cur, cube: { ...cur.cube, emergenceProgress: progress, portSignals: [...retained.values()] } };
  }

  return {
    ok: true,
    transitions: stepped.transitions,
    passiveApplied: stepped.passiveApplied,
    passiveResults,
    passiveWarnings,
    emergedExecutions,
    state: cur,
  };
}

// Compile live Iceberg water levels + active Composite guardrails & pacing into RP steering lines.
export function compileCubeSteeringLines(studioState) {
  const cube = studioState?.cube;
  if (!cube || cube.schema !== 'p1.story_cube.v1') return '';
  const lines = [];
  const iceNodes = Object.values(cube.icebergNodes || {});
  const surfacing = iceNodes.filter((n) => n.waterLevel === 'surfacing');
  const emerged = iceNodes.filter((n) => n.waterLevel === 'emerged');
  const aftermath = iceNodes.filter((n) => n.waterLevel === 'aftermath');
  if (surfacing.length) {
    lines.push(`冰山征兆（只透迹象不摊牌）：${surfacing.map((n) => `${n.label}(${Math.round(n.emergence)})`).join('、')}`);
  }
  if (emerged.length) {
    lines.push(`冰山已出水：${emerged.map((n) => n.label).join('、')}`);
  }
  if (aftermath.length) {
    lines.push(`冰山余波：${aftermath.map((n) => n.aftermathNote || n.label).join('；')}`);
  }
  const comps = Object.values(cube.composites || {});
  for (const cmp of comps.slice(0, 2)) {
    const pacingZh = {
      slow_burn: '慢热蓄压', steady: '稳步推进', tight_escalation: '紧绷升级', wave: '呼吸波浪（松紧交替）',
    }[cmp.pacing] || '呼吸波浪';
    lines.push(`群组节奏[${cmp.label}]：${pacingZh}`);
    if (Array.isArray(cmp.guardrails) && cmp.guardrails.length > 0) {
      lines.push(`群组红线：${cmp.guardrails.join('；')}`);
    }
  }
  return lines.join('\n');
}
