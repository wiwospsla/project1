// src/core/deduction_layer.mjs - Deduction Layer core on top of timescale_engine & entity_cards.
// Pure zero-dependency Node ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Provides the 6 core deduction workbench capabilities:
//   1. Timeline Scrub (inspect any historical tick snapshot without mutating live state).
//   2. In-Flight Signal Queue view (signals emitted via delay>0, not yet arrived).
//   3. Provenance Causal Trace ("Why?" chain explaining current stock value).
//   4. Story Sifting (automatically surfaces high-drama beats from raw multi-tick logs).
//   5. Counterfactual Fork Compare (parallel what-if trajectories with exact diff).
//   6. Dual View Lens (god truth vs actor private POV, highlighting blind spots).

import {
  forkTimescale,
  injectPulse,
  stepTimescale,
  traceStockWhy,
  diffTimescaleStates,
} from './timescale_engine.mjs';
import { projectActorPov } from './entity_cards.mjs';
import { GEAR_CONSTANTS, computeAmbivalentSalience, computeBrinkSalience } from './gear_constants.mjs';

// 1. Read-only timeline scrub returning the snapshot at or nearest before targetTick.
export function scrubToTick(dynState, targetTick) {
  const hist = Array.isArray(dynState?.history) ? dynState.history : [];
  if (hist.length === 0) return { ok: false, code: 'EMPTY_HISTORY' };
  const t = Number(targetTick);
  if (!Number.isFinite(t)) return { ok: false, code: 'INVALID_TICK' };
  let chosen = hist[0];
  for (const snap of hist) {
    if (snap.tick <= t) chosen = snap;
    else break;
  }
  return {
    ok: true,
    requestedTick: t,
    tick: chosen.tick,
    minTick: hist[0].tick,
    maxTick: hist[hist.length - 1].tick,
    snapshot: chosen,
  };
}

// 2. Formatted in-flight delayed signals ready for interception/acceleration/dampening.
export function listInFlightSignals(dynState) {
  const now = Number(dynState?.tick) || 0;
  const list = Array.isArray(dynState?.inFlight) ? dynState.inFlight : [];
  return list
    .map((s) => ({
      id: s.id,
      flowId: s.flowId,
      from: s.from,
      to: s.to,
      channel: s.channel,
      visibility: s.visibility,
      amount: s.amount,
      distortionLoss: s.distortionLoss || 0,
      emittedTick: s.emittedTick,
      arriveTick: s.arriveTick,
      etaTicks: Math.max(0, s.arriveTick - now),
      reason: s.reason,
      path: [...(s.path || [])],
    }))
    .sort((a, b) => a.etaTicks - b.etaTicks || Math.abs(b.amount) - Math.abs(a.amount));
}

// 3. Human-readable causal explanation ("Why is this stock at its current value?").
export function explainStockWhy(dynState, stockId, limit = 6) {
  const stock = dynState?.stocks?.[stockId];
  if (!stock) return { ok: false, code: 'UNKNOWN_STOCK' };
  const entries = traceStockWhy(dynState, stockId, limit);
  const netDelta = Math.round(entries.reduce((acc, e) => acc + (Number(e.delta) || 0), 0) * 1000) / 1000;
  const lines = entries.map((e) => {
    const sign = e.delta >= 0 ? '+' : '';
    const lossNote = e.distortionLoss > 0 ? `（失真损耗 ${e.distortionLoss}）` : '';
    return `t=${e.tick} [${e.channel}] ${e.source} -> ${stockId}: ${sign}${e.delta}${lossNote} · ${e.reason}`;
  });
  return {
    ok: true,
    stockId,
    label: stock.label,
    layer: stock.layer,
    currentValue: stock.value,
    baseline: stock.baseline,
    netRecentDelta: netDelta,
    entries,
    summaryLines: lines,
  };
}

// 4. Story Sifting: automatically mine narratively compelling moments using GEAR_CONSTANTS & continuous salience.
export function siftDramaticBeats({ actors = [], scenes = [], dynState = null } = {}) {
  const S = GEAR_CONSTANTS.salience;
  const beats = [];
  for (const a of actors) {
    const ar = a.dynamics?.stocks?.[`${a.id}.arousal`]?.value ?? 0;
    const sf = a.dynamics?.stocks?.[`${a.id}.safety`]?.value ?? 60;
    const ex = a.dynamics?.stocks?.[`${a.id}.exposure`]?.value ?? 0;
    if (a.dynamics?.switches?.[`${a.id}_defending`]) {
      beats.push({
        id: `sift_def_${a.id}`,
        kind: 'defense_triggered',
        severity: Math.round(S.weights.defenseActive * 100),
        actorIds: [a.id],
        title: `${a.name} 激活防御机制`,
        detail: `当场张力=${ar}，转入「${a.defense}」`,
      });
    } else if (ar >= S.brinkStart && ar < S.defenseGateThreshold) {
      beats.push({
        id: `sift_brink_${a.id}`,
        kind: 'brink_tension',
        severity: computeBrinkSalience(ar, S.defenseGateThreshold),
        actorIds: [a.id],
        title: `${a.name} 逼近防御临界线`,
        detail: `当前张力=${ar}（距 ${S.defenseGateThreshold} 阈值仅差 ${Math.round((S.defenseGateThreshold - ar) * 10) / 10}），最适合插播拉扯或摊牌`,
      });
    }
    if (ex >= S.exposedThreshold && sf <= S.unsafeCeiling) {
      beats.push({
        id: `sift_corner_${a.id}`,
        kind: 'exposed_and_unsafe',
        severity: Math.round(S.weights.exposedUnsafe * 100),
        actorIds: [a.id],
        title: `${a.name} 陷入暴露且失安全感`,
        detail: `暴露=${ex} / 安全感=${sf}，极易产生防御性误判或反击`,
      });
    }
    for (const [partnerId, rel] of Object.entries(a.relations || {})) {
      if ((rel?.trust || 0) >= S.ambivalentTrustMin && (rel?.resentment || 0) >= S.ambivalentResentmentMin) {
        beats.push({
          id: `sift_ambiv_${a.id}_${partnerId}`,
          kind: 'ambivalent_bond',
          severity: computeAmbivalentSalience(rel.trust, rel.resentment),
          actorIds: [a.id, partnerId],
          title: `${a.name} 与 ${partnerId} 形成高张力并存关系`,
          detail: `信任=${rel.trust} ⊥ 怨恨=${rel.resentment}（非二分拉扯，最适合挂载心理博弈台）`,
        });
      }
    }
  }
  for (const sc of scenes) {
    const rumor = sc.dynamics?.stocks?.[`${sc.id}.rumor`]?.value ?? 0;
    const alert = sc.dynamics?.stocks?.[`${sc.id}.alertLevel`]?.value ?? 0;
    if (rumor >= S.sceneRumorThreshold || alert >= S.sceneAlertThreshold) {
      beats.push({
        id: `sift_scene_${sc.id}`,
        kind: 'scene_pressure',
        severity: Math.round(Math.max(rumor, alert)),
        sceneId: sc.id,
        title: `场景「${sc.name}」风声紧绷`,
        detail: `谣言=${rumor} / 警戒=${alert}，在场角色更容易误读沉默与细节`,
      });
    }
  }
  if (dynState && Array.isArray(dynState.events)) {
    for (const ev of dynState.events.slice(-4)) {
      if (ev.mode === 'revolt' && ev.action === 'enter') {
        beats.push({
          id: `sift_revolt_${ev.gateId}_${ev.tick}`,
          kind: 'revolt_phase_shift',
          severity: Math.round(S.weights.revoltPhaseShift * 100),
          title: `慢层相变：${ev.label}`,
          detail: `tick=${ev.tick} 触发阈值 ${ev.triggerVal}，已永久改写底层基线`,
        });
      }
    }
  }
  return beats.sort((a, b) => b.severity - a.severity);
}

// 5. Compare counterfactual branches on top of a frozen timescale state.
export function compareCounterfactualBranches(baseState, branches = [], horizonTicks = 3) {
  const ticks = Math.max(1, Math.min(30, Math.trunc(Number(horizonTicks) || 3)));
  const baselineRun = stepTimescale(forkTimescale(baseState), ticks).state;
  const results = [];
  for (const br of branches) {
    let cur = forkTimescale(baseState);
    for (const pulse of br.pulses || []) {
      const res = injectPulse(cur, pulse);
      if (res.ok) cur = res.state;
    }
    const end = stepTimescale(cur, ticks).state;
    const diffs = diffTimescaleStates(baselineRun, end);
    results.push({
      id: String(br.id || `br_${results.length + 1}`),
      label: String(br.label || br.id || 'branch'),
      ticks,
      firedGates: end.events.filter((e) => e.tick > baseState.tick).map((e) => e.label),
      inFlightCount: end.inFlight.length,
      diffs: diffs.slice(0, 8),
    });
  }
  return {
    ok: true,
    horizonTicks: ticks,
    baseTick: baseState.tick,
    endTick: baselineRun.tick,
    branches: results,
  };
}

// 6. Dual Lens projection: God truth vs Actor private POV (surfaces explicit epistemic gaps).
export function projectDualLens(actor, scene = null) {
  const pov = projectActorPov(actor, scene);
  const hiddenTraces = scene
    ? scene.traces
      .filter((t) => t.freshness < t.discoverThreshold && t.linkedActorId !== actor.id)
      .map((t) => ({ id: t.id, text: t.text, freshness: t.freshness, threshold: t.discoverThreshold }))
    : [];
  return {
    actorId: actor.id,
    actorName: actor.name,
    actorPov: pov,
    godOnly: {
      blindSpot: actor.beliefs?.blindSpot || '',
      secrets: [...(actor.secrets || [])],
      hiddenTraces,
      gapCount: (actor.beliefs?.blindSpot ? 1 : 0) + (actor.secrets?.length || 0) + hiddenTraces.length,
    },
  };
}
