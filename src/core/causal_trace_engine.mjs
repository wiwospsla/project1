// src/core/causal_trace_engine.mjs - Externalized causal trace & multi-function collision engine.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Grounded strictly in observable external state transitions & residual traces (NO anthropomorphic
// inner monologue / NO assumed "subject will"):
//   1. Observe external state deltas: stocks, slopes, hysteresis gates, door locks, occupants,
//      traces (freshness/decay), in-flight delayed signals, iceberg water levels, action history.
//   2. Cross-function collision matrix: intersects independent external mechanisms
//      (delay_signal x gate_lock, occupants x fresh_trace, derivative_flip x active_iceberg,
//       exposure x scene_pressure, repeated_action x irreversible_constraint) to surface reversals.
//   3. Trace ledger (append-only bounded ring): records each transition as a replayable, forkable
//      causal residue. The accumulated trace IS the story state — LLM only renders constraints.

const MAX_TRACE_LOG = 48;
const MAX_VALUE_HIST = 24;

export const NARRATIVE_MODES = Object.freeze([
  'conflict_mckee_coyne',
  'kishotenketsu',
  'subvert_convention',
]);

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function readStockSlope(dynState, stockId) {
  const hist = Array.isArray(dynState?.history) ? dynState.history : [];
  if (hist.length < 2) return 0;
  const lastSnap = hist[hist.length - 1];
  const prevSnap = hist[hist.length - 2];
  const last = lastSnap?.stockVals?.[stockId] ?? lastSnap?.stocks?.[stockId];
  const prev = prevSnap?.stockVals?.[stockId] ?? prevSnap?.stocks?.[stockId];
  if (!Number.isFinite(last) || !Number.isFinite(prev)) return 0;
  return round2(last - prev);
}

// 1. Extract strictly observable external facts from StudioState (zero inferred inner feelings).
export function collectObservableSnapshot(studioState = {}, eventText = '') {
  const tick = Number(studioState?.tick) || 0;
  const actor = studioState?.actors?.[studioState?.activeActorId]
    || (!studioState?.activeActorId && Object.values(studioState?.actors || {})[0]) || null;
  const scene = studioState?.scenes?.[studioState?.activeSceneId]
    || (!studioState?.activeSceneId && Object.values(studioState?.scenes || {})[0]) || null;

  const actorStocks = actor?.dynamics?.stocks || {};
  const sceneStocks = scene?.dynamics?.stocks || {};
  const aId = actor?.id || '';
  const sId = scene?.id || '';

  const arousal = actorStocks[`${aId}.arousal`]?.value ?? 20;
  const alertness = actorStocks[`${aId}.alertness`]?.value ?? 30;
  const safety = actorStocks[`${aId}.safety`]?.value ?? 60;
  const exposure = actorStocks[`${aId}.exposure`]?.value ?? 0;
  const rumor = sceneStocks[`${sId}.rumor`]?.value ?? 0;
  const alertLevel = sceneStocks[`${sId}.alertLevel`]?.value ?? 0;

  const slopes = {
    arousal: readStockSlope(actor?.dynamics, `${aId}.arousal`),
    alertness: readStockSlope(actor?.dynamics, `${aId}.alertness`),
    safety: readStockSlope(actor?.dynamics, `${aId}.safety`),
    rumor: readStockSlope(scene?.dynamics, `${sId}.rumor`),
    alertLevel: readStockSlope(scene?.dynamics, `${sId}.alertLevel`),
  };

  const inFlight = [
    ...(actor?.dynamics?.inFlight || []).map((s) => ({ ...s, scope: 'actor' })),
    ...(scene?.dynamics?.inFlight || []).map((s) => ({ ...s, scope: 'scene' })),
  ];
  const arrivingSoon = inFlight.filter((s) => (s.arriveTick - tick) <= 1 || (s.etaTicks ?? 99) <= 1);
  const freshTraces = (scene?.traces || []).filter((t) => t.freshness >= (t.discoverThreshold ?? 25));
  const hiddenTraces = (scene?.traces || []).filter((t) => t.freshness < (t.discoverThreshold ?? 25));

  const switches = studioState?.switches || {};
  const lockedExits = (scene?.exits || []).filter((ex) => {
    const k = String(ex.lockSwitch || '').trim();
    return Boolean(k && (switches[k] || scene?.selfSwitches?.[k]));
  });
  const icebergs = Object.values(studioState?.cube?.icebergNodes || {});
  const activeIcebergs = icebergs.filter((n) => n.waterLevel === 'surfacing' || n.waterLevel === 'emerged');

  const recentTrace = Array.isArray(studioState?.causalTraceLog) ? studioState.causalTraceLog : [];
  const actionStr = String(eventText || studioState?.lastResult?.action || '').trim();
  const repeatCount = actionStr
    ? recentTrace.slice(-6).filter((e) => e.action && e.action === actionStr).length
    : 0;

  return {
    tick,
    action: actionStr,
    actorId: aId,
    actorName: actor?.name || '',
    sceneId: sId,
    sceneName: scene?.name || '',
    occupantCount: (scene?.occupants || []).length,
    values: { arousal, alertness, safety, exposure, rumor, alertLevel },
    slopes,
    defendingGateOn: Boolean(actor?.dynamics?.switches?.[`${aId}_defending`]),
    inFlightCount: inFlight.length,
    arrivingSoon,
    freshTraces,
    hiddenTraces,
    lockedExits,
    activeIcebergs,
    repeatCount,
    openKeywordHits: actionStr
      ? (actor?.memories || []).filter((m) => (m.keywords || []).some((kw) => kw && actionStr.includes(kw)))
      : [],
  };
}

// 2. Cross-function collision matrix: derive reversal anchors from interacting mechanisms.
export function computeCollisionAnchors(obs, { prevHistory = [] } = {}) {
  const collisions = [];
  const add = (id, kind, score, constraint, evidence) => {
    collisions.push({ id, kind, score: clamp(score, 0, 100), constraint, evidence });
  };

  // Delay signal x Gate lock -> blocked/leaked information pressure
  if (obs.arrivingSoon.length > 0 && obs.lockedExits.length > 0) {
    add(
      `col_delay_lock_${obs.tick}`,
      'delay_vs_lock_bottleneck',
      78 + Math.min(20, obs.arrivingSoon.length * 6),
      '延迟信号即将抵达，但场景出口仍处于封锁状态：信息会滞留并在内部挤压出外泄或绕行。',
      `arriving=${obs.arrivingSoon.length}, lockedExits=${obs.lockedExits.map((e) => e.lockSwitch).join(',')}`,
    );
  } else if (obs.arrivingSoon.length > 0) {
    add(
      `col_delay_arrive_${obs.tick}`,
      'delayed_signal_landing',
      66 + Math.min(24, obs.arrivingSoon.length * 8),
      '在途延迟信号即将落地：本拍应显式结算旧动作的滞后反馈，而非当成即时响应。',
      `arriving=${obs.arrivingSoon.map((s) => `${s.from}->${s.to}`).slice(0, 3).join(';')}`,
    );
  }

  // Occupants x Fresh trace -> witness divergence / evidence collision
  if (obs.freshTraces.length > 0 && obs.occupantCount >= 2) {
    add(
      `col_witness_trace_${obs.tick}`,
      'witness_evidence_collision',
      70 + Math.min(22, obs.freshTraces.length * 5),
      '多人在场且存在高于发现阈的新鲜痕迹：不同角色对同一物理痕迹的可达信息不同，形成归因分叉。',
      `occupants=${obs.occupantCount}, freshTraces=${obs.freshTraces.map((t) => t.text).slice(0, 2).join(';')}`,
    );
  } else if (obs.freshTraces.length > 0) {
    add(
      `col_trace_present_${obs.tick}`,
      'observable_trace_active',
      48 + Math.min(24, Math.round(obs.freshTraces[0].freshness * 0.25)),
      '现场存在未衰变的物理痕迹：只能通过可见细节改变后续判断。',
      `trace=${obs.freshTraces[0].text}(fresh=${Math.round(obs.freshTraces[0].freshness)})`,
    );
  }

  // Derivative flip / Hysteresis gate crossing -> nonlinear state inflection
  const pressureSum = obs.values.rumor * 0.5 + obs.values.alertLevel * 0.5;
  if (obs.defendingGateOn || obs.values.arousal >= 65) {
    add(
      `col_gate_active_${obs.tick}`,
      'hysteresis_gate_locked',
      82,
      '滞回防御门已锁存：在回落到退出阈前，角色对外响应保持收紧态，不得无条件平复。',
      `arousal=${obs.values.arousal}, defendingGateOn=${obs.defendingGateOn}`,
    );
  } else if (obs.slopes.arousal >= 8 || obs.slopes.rumor >= 6 || obs.slopes.alertLevel >= 6) {
    add(
      `col_slope_surge_${obs.tick}`,
      'positive_gradient_surge',
      64 + Math.min(26, Math.max(obs.slopes.arousal, obs.slopes.rumor, obs.slopes.alertLevel)),
      '外部梯度快速抬升：接近阈值拐点，小动作即可触发非线性跳变。',
      `slopes=${JSON.stringify(obs.slopes)}`,
    );
  }

  // Active Iceberg x Scene pressure -> background constraint surfaces
  if (obs.activeIcebergs.length > 0) {
    const top = obs.activeIcebergs[0];
    add(
      `col_iceberg_${top.id}_${obs.tick}`,
      'iceberg_threshold_crossing',
      top.waterLevel === 'emerged' ? 88 : 68,
      `背景机制「${top.label}」处于 ${top.waterLevel} 态（浮出度=${Math.round(top.emergence)}），须体现其已发生的外部约束。`,
      `waterLevel=${top.waterLevel}, emergence=${Math.round(top.emergence)}`,
    );
  }

  // Exposure x Scene pressure -> asymmetric cost escalation
  if (obs.values.exposure >= 45 && pressureSum >= 40) {
    add(
      `col_exposure_pressure_${obs.tick}`,
      'exposure_pressure_coupling',
      74,
      '暴露度与场景风声同时偏高：继续强推动作将产生更高外溢代价（痕迹/警戒/传闻联动）。',
      `exposure=${obs.values.exposure}, scenePressure=${round2(pressureSum)}`,
    );
  }

  // Historical keyword match -> causal link to prior recorded event (external record, not psyche)
  if (obs.openKeywordHits.length > 0) {
    const hit = obs.openKeywordHits[0];
    add(
      `col_hist_link_${hit.id}_${obs.tick}`,
      'recorded_event_callback',
      62,
      `当前输入命中已归档事件记录「${hit.event.slice(0, 28)}」，须与历史账本保持因果一致。`,
      `recordId=${hit.id}, keywords=${(hit.keywords || []).join(',')}`,
    );
  }

  // Action repetition x damping -> anti-loop perturbation cue
  if (obs.repeatCount >= 1) {
    add(
      `col_repeat_${obs.tick}`,
      'action_repetition_friction',
      58 + Math.min(20, obs.repeatCount * 10),
      `同类动作在近 6 拍内已重复 ${obs.repeatCount} 次：边际效果递减，环境阻力与外部变量应出现新偏移。`,
      `repeatCount=${obs.repeatCount}`,
    );
  }

  // Compute net observable state delta norm vs previous tick history
  const prevMag = prevHistory.length > 0 ? (prevHistory[prevHistory.length - 1]?.deltaNorm || 0) : 0;
  const deltaNorm = round2(
    Math.abs(obs.slopes.arousal)
    + Math.abs(obs.slopes.alertness)
    + Math.abs(obs.slopes.safety)
    + Math.abs(obs.slopes.rumor)
    + Math.abs(obs.slopes.alertLevel),
  );
  const hasStateShift = deltaNorm >= 2 || collisions.some((c) => c.score >= 72);
  let flatCount = 0;
  if (!hasStateShift) {
    for (let i = prevHistory.length - 1; i >= 0; i -= 1) {
      if (!prevHistory[i]?.hasShift) flatCount += 1;
      else break;
    }
    flatCount += 1;
  }

  collisions.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {
    anchors: collisions.slice(0, 5),
    collisionCount: collisions.length,
    deltaNorm,
    prevDeltaNorm: prevMag,
    hasStateShift,
    flatCount,
    isFlatDrift: flatCount >= 2,
  };
}

// 3. Build externalized causal trace step (zero anthropomorphic inner-monologue assumptions).
export function evaluateCausalStep(studioState = {}, {
  eventText = '',
  sp = null,
  metaMode = '',
  focalization = 'internal',
} = {}) {
  const chosenMode = NARRATIVE_MODES.includes(metaMode)
    ? metaMode
    : (sp?.structureMode === 'kishotenketsu' ? 'kishotenketsu' : 'conflict_mckee_coyne');
  const foc = ['zero', 'internal', 'external'].includes(focalization) ? focalization : 'internal';
  const prevHistory = Array.isArray(studioState?.valueChargeHistory) ? studioState.valueChargeHistory : [];

  const obs = collectObservableSnapshot(studioState, eventText);
  const col = computeCollisionAnchors(obs, { prevHistory });

  const hiddenFacts = (sp?.fabula || []).filter((e) => !e.public).map((e) => e.fact);
  const actorBlindSpot = String(studioState?.actors?.[obs.actorId]?.beliefs?.blindSpot || '').trim();
  const hardForbidden = [
    ...(foc === 'internal' && actorBlindSpot ? [`严禁越界使用未达信息集：${actorBlindSpot}`] : []),
    ...(foc === 'internal' && hiddenFacts.length > 0
      ? [`严禁直接暴露非公开底账事实：${hiddenFacts[0].slice(0, 32)}`]
      : []),
    ...(sp?.authorOverrides || []),
  ];

  // Deterministic mode directive purely in terms of observable mechanics (zero subjective fluff).
  let modeDirective = '';
  if (chosenMode === 'kishotenketsu') {
    modeDirective = col.isFlatDrift
      ? '起承转合：近两拍外部梯度平缓，引入一条尚未关联的现场细节/环境变化形成并置转折（Ten），不强造对立。'
      : '起承转合：保留环境细节与异步状态并置，让客观变化自然产生回响。';
  } else if (chosenMode === 'subvert_convention') {
    modeDirective = `反预期偏离：基于当前默认路径「${sp?.sceneGap?.expected || '常规回应'}」执行非惯性分支，并必须结算可见代价向量。`;
  } else {
    modeDirective = col.isFlatDrift
      ? '冲突/价值翻转：检测到连续低梯度空转(FLAT_BEAT_DRIFT)，本拍须结算至少一项碰撞锚点并推动状态越过新台阶。'
      : `冲突/价值翻转(McKee Gap)：按碰撞锚点与期望⊥现实裂隙推进（预期：${sp?.sceneGap?.expected || '平稳'} → 实际阻力：${sp?.sceneGap?.actual || '受阻'}）。`;
  }

  // Observable 5-axis delta summary derived strictly from real stock slopes & collisions.
  const polarities = Object.entries(obs.slopes)
    .filter(([, d]) => Math.abs(d) >= 1)
    .map(([k, d]) => `${k}:${d > 0 ? '+' : ''}${d}`);

  const traceEntry = {
    tick: obs.tick,
    action: obs.action.slice(0, 60),
    actorId: obs.actorId,
    sceneId: obs.sceneId,
    mode: chosenMode,
    anchorCount: col.collisionCount,
    topAnchor: col.anchors[0]?.kind || 'steady_state',
    deltaNorm: col.deltaNorm,
    hasShift: col.hasStateShift,
    lockedExitCount: obs.lockedExits.length,
    inFlightCount: obs.inFlightCount,
  };

  const traceSteps = [
    {
      layer: 'T1_OBSERVABLE_STATE',
      summary: `t=${obs.tick} 在场=${obs.occupantCount} 新鲜痕=${obs.freshTraces.length} 封锁路=${obs.lockedExits.length} 在途=${obs.inFlightCount}`,
    },
    {
      layer: 'T2_COLLISION_MATRIX',
      summary: col.anchors.length > 0
        ? `碰撞 ${col.collisionCount} 处 · 主锚=${col.anchors[0].kind}(${col.anchors[0].score})`
        : '碰撞 0 处（稳态演化）',
    },
    {
      layer: 'T3_GRADIENT_RESIDUE',
      summary: `梯度范数=${col.deltaNorm} · 变化=${polarities.join(',') || '无显著斜率'} · 空转=${col.flatCount}`,
    },
    ...(col.isFlatDrift
      ? [{ layer: 'T3_DRIFT_ALERT', summary: 'FLAT_BEAT_DRIFT：连续低梯度空转，需结算锚点或引入新外部变量' }]
      : []),
  ];

  return {
    ok: true,
    schema: 'p1.causal_trace_step.v1',
    metaMode: chosenMode,
    focalization: foc,
    observable: obs,
    collisions: col,
    modeDirective,
    polarities,
    hardForbidden,
    traceEntry,
    traceSteps,
  };
}

// 4. Append-only bounded writeback of causal trace residue & state gradient history.
export function appendCausalTraceWriteback(studioState, step) {
  if (!studioState || !step?.ok) return studioState;
  const prevLog = Array.isArray(studioState.causalTraceLog) ? studioState.causalTraceLog : [];
  const nextLog = [...prevLog, step.traceEntry].slice(-MAX_TRACE_LOG);

  const prevHist = Array.isArray(studioState.valueChargeHistory) ? studioState.valueChargeHistory : [];
  const nextHist = [
    ...prevHist,
    {
      tick: step.observable.tick,
      metaMode: step.metaMode,
      frame: step.traceEntry.topAnchor,
      deltaNorm: step.collisions.deltaNorm,
      magnitude: step.collisions.deltaNorm,
      hasShift: Boolean(step.collisions.hasStateShift),
      polarities: step.polarities || [],
    },
  ].slice(-MAX_VALUE_HIST);

  return {
    ...studioState,
    causalTraceLog: nextLog,
    valueChargeHistory: nextHist,
    lastCausalTrace: step.traceSteps,
  };
}
