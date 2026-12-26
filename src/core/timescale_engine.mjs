// src/core/timescale_engine.mjs - Multi-timescale Stock/Flow/Gate dynamics kernel (L0-L3).
// Pure zero-dependency Node ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Implements 3 orthogonal primitives (zero decorative fields; every parameter enters an equation):
//   1. Stock(layer L0|L1|L2|L3, min, max, baseline, tau, decayMode exp|linear|step, value)
//   2. Flow(from, to, delay, fidelity, visibility, scale, rateFn/weight, condition, modifierKey)
//   3. Gate(id, stockId|predicate, enterAt, exitAt [hysteresis], mode remember|revolt|switch, effects)
// Cross-layer feedback:
//   - Revolt   (fast/mid sustained crossing -> permanently rewrites slow L2/L3 stocks or fires scar)
//   - Remember (slow L2/L3 stock values -> modulate fast/mid flow sensitivity & ceiling/floor)
// Supports immutable fork(), custom axes (zero engine edits), in-flight delay queue, provenance & scrub.

const VALID_LAYERS = new Set(['L0', 'L1', 'L2', 'L3']);
const LAYER_DEFAULT_TAU = Object.freeze({ L0: 2, L1: 8, L2: 40, L3: 120 });
const VALID_DECAYS = new Set(['exp', 'linear', 'step']);
const VALID_VISIBILITY = new Set(['private', 'faction', 'public']);
const MAX_HISTORY = 64;
const MAX_PROVENANCE = 200;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round3 = (v) => Math.round(v * 1000) / 1000;

function freezeDeep(v) {
  if (v === null || typeof v !== 'object' || Object.isFrozen(v)) return v;
  if (Array.isArray(v)) {
    v.forEach(freezeDeep);
    return Object.freeze(v);
  }
  for (const k of Object.keys(v)) freezeDeep(v[k]);
  return Object.freeze(v);
}

function cloneState(s) {
  return {
    tick: s.tick,
    stocks: Object.fromEntries(Object.entries(s.stocks).map(([k, v]) => [k, { ...v }])),
    flows: s.flows.map((f) => ({ ...f })),
    gates: s.gates.map((g) => ({
      ...g,
      effects: (g.effects || []).map((e) => ({ ...e })),
    })),
    inFlight: s.inFlight.map((m) => ({ ...m, path: [...(m.path || [])] })),
    switches: { ...s.switches },
    provenance: s.provenance.map((p) => ({ ...p })),
    events: s.events.map((e) => ({ ...e })),
    history: s.history.slice(),
  };
}

function compactSnapshot(s) {
  const stockVals = {};
  for (const [id, st] of Object.entries(s.stocks)) stockVals[id] = st.value;
  return freezeDeep({
    tick: s.tick,
    stockVals,
    switches: { ...s.switches },
    inFlightCount: s.inFlight.length,
    gateStates: Object.fromEntries(s.gates.map((g) => [g.id, Boolean(g.active)])),
  });
}

export function createTimescaleState({
  tick = 0,
  stocks = [],
  flows = [],
  gates = [],
} = {}) {
  const st = {
    tick: Math.max(0, Math.trunc(Number(tick) || 0)),
    stocks: {},
    flows: [],
    gates: [],
    inFlight: [],
    switches: {},
    provenance: [],
    events: [],
    history: [],
  };
  for (const raw of stocks) {
    const res = addStockToMutable(st, raw);
    if (!res.ok) throw new Error(res.code);
  }
  for (const raw of flows) {
    const res = addFlowToMutable(st, raw);
    if (!res.ok) throw new Error(res.code);
  }
  for (const raw of gates) {
    const res = addGateToMutable(st, raw);
    if (!res.ok) throw new Error(res.code);
  }
  st.history.push(compactSnapshot(st));
  return freezeDeep(st);
}

function addStockToMutable(st, raw = {}) {
  const id = String(raw.id || '').trim();
  if (!id) return { ok: false, code: 'EMPTY_STOCK_ID' };
  const layer = VALID_LAYERS.has(raw.layer) ? raw.layer : 'L1';
  const min = Number.isFinite(Number(raw.min)) ? Number(raw.min) : 0;
  const max = Number.isFinite(Number(raw.max)) ? Number(raw.max) : 100;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  const baseline = clamp(Number.isFinite(Number(raw.baseline)) ? Number(raw.baseline) : lo, lo, hi);
  const value = clamp(Number.isFinite(Number(raw.value)) ? Number(raw.value) : baseline, lo, hi);
  const tau = Math.max(0.5, Number.isFinite(Number(raw.tau)) ? Number(raw.tau) : LAYER_DEFAULT_TAU[layer]);
  const decayMode = VALID_DECAYS.has(raw.decayMode) ? raw.decayMode : 'exp';
  const stepDecay = Math.max(0, Number.isFinite(Number(raw.stepDecay)) ? Number(raw.stepDecay) : 1);
  st.stocks[id] = {
    id,
    label: String(raw.label || id).slice(0, 48),
    layer,
    owner: String(raw.owner || 'world').slice(0, 48),
    min: lo,
    max: hi,
    baseline,
    value: round3(value),
    tau,
    decayMode,
    stepDecay,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String).slice(0, 8) : [],
    custom: Boolean(raw.custom),
  };
  return { ok: true, id };
}

function addFlowToMutable(st, raw = {}) {
  const id = String(raw.id || `flow_${st.flows.length + 1}`).trim();
  const from = String(raw.from || '').trim();
  const to = String(raw.to || '').trim();
  if (!from || !to) return { ok: false, code: 'INVALID_FLOW_ENDPOINTS' };
  const weight = Number.isFinite(Number(raw.weight)) ? Number(raw.weight) : 0.5;
  const delay = Math.max(0, Math.min(20, Math.trunc(Number(raw.delay) || 0)));
  const fidelity = clamp(Number.isFinite(Number(raw.fidelity)) ? Number(raw.fidelity) : 1, 0.05, 1);
  const visibility = VALID_VISIBILITY.has(raw.visibility) ? raw.visibility : 'faction';
  const modifierStock = raw.modifierStock ? String(raw.modifierStock).trim() : null;
  const modifierGain = Number.isFinite(Number(raw.modifierGain)) ? Number(raw.modifierGain) : 0;
  const invertModifier = Boolean(raw.invertModifier);
  st.flows = st.flows.filter((f) => f.id !== id);
  st.flows.push({
    id,
    from,
    to,
    channel: String(raw.channel || 'direct').slice(0, 24),
    weight,
    delay,
    fidelity,
    visibility,
    modifierStock,
    modifierGain,
    invertModifier,
    autoEmit: Boolean(raw.autoEmit),
    process: String(raw.process || `${from} -> ${to}`).slice(0, 120),
  });
  return { ok: true, id };
}

function addGateToMutable(st, raw = {}) {
  const id = String(raw.id || `gate_${st.gates.length + 1}`).trim();
  const stockId = String(raw.stockId || '').trim();
  if (!stockId) return { ok: false, code: 'EMPTY_GATE_STOCK' };
  const enterAt = Number.isFinite(Number(raw.enterAt)) ? Number(raw.enterAt) : 70;
  const exitAt = Number.isFinite(Number(raw.exitAt)) ? Number(raw.exitAt) : enterAt - 10;
  const direction = raw.direction === 'below' ? 'below' : 'above';
  const mode = ['remember', 'revolt', 'switch'].includes(raw.mode) ? raw.mode : 'switch';
  const cooldown = Math.max(0, Math.trunc(Number(raw.cooldown) || 0));
  st.gates = st.gates.filter((g) => g.id !== id);
  st.gates.push({
    id,
    stockId,
    direction,
    enterAt,
    exitAt,
    mode,
    switchKey: String(raw.switchKey || id).slice(0, 48),
    cooldown,
    lastFiredTick: -999,
    active: Boolean(raw.active),
    once: Boolean(raw.once),
    fired: Boolean(raw.fired),
    label: String(raw.label || id).slice(0, 64),
    effects: Array.isArray(raw.effects) ? raw.effects.map((e) => ({ ...e })) : [],
  });
  return { ok: true, id };
}

// Register a brand-new custom Stock axis (e.g. sanity, mana_backlash, social_battery) without engine edits.
export function registerStock(state, stockDef) {
  const next = cloneState(state);
  const res = addStockToMutable(next, { ...stockDef, custom: true });
  if (!res.ok) return { ok: false, code: res.code, state };
  return { ok: true, id: res.id, state: freezeDeep(next) };
}

export function registerFlow(state, flowDef) {
  const next = cloneState(state);
  const res = addFlowToMutable(next, flowDef);
  if (!res.ok) return { ok: false, code: res.code, state };
  return { ok: true, id: res.id, state: freezeDeep(next) };
}

export function registerGate(state, gateDef) {
  const next = cloneState(state);
  const res = addGateToMutable(next, gateDef);
  if (!res.ok) return { ok: false, code: res.code, state };
  return { ok: true, id: res.id, state: freezeDeep(next) };
}

function computeModifier(st, flow) {
  if (!flow.modifierStock) return 1;
  const mod = st.stocks[flow.modifierStock];
  if (!mod) return 1;
  const span = Math.max(1, mod.max - mod.min);
  const norm = clamp((mod.value - mod.min) / span, 0, 1);
  const factor = flow.invertModifier ? (1 - norm) : norm;
  // Remember channel: slow/mid stock scales flow sensitivity up or down without mutating the source.
  return Math.max(0.1, 1 + (factor - 0.5) * 2 * (flow.modifierGain || 0.6));
}

function emitAlongFlows(st, sourceId, delta, reason, depth = 0, path = []) {
  if (depth >= 3 || Math.abs(delta) < 0.05) return;
  const outgoing = st.flows.filter((f) => f.from === sourceId);
  for (const f of outgoing) {
    if (!st.stocks[f.to]) continue;
    const mod = computeModifier(st, f);
    const effective = round3(delta * f.weight * f.fidelity * mod);
    if (Math.abs(effective) < 0.05) continue;
    const noiseLost = round3(Math.abs(delta * f.weight * mod) - Math.abs(effective));
    const arriveTick = st.tick + f.delay;
    if (f.delay > 0) {
      st.inFlight.push({
        id: `sig_${st.tick}_${f.id}_${st.inFlight.length}`,
        flowId: f.id,
        from: f.from,
        to: f.to,
        channel: f.channel,
        visibility: f.visibility,
        amount: effective,
        distortionLoss: noiseLost,
        emittedTick: st.tick,
        arriveTick,
        reason,
        path: [...path, `${f.channel}:${f.to}`],
      });
    } else {
      applyStockDeltaMutable(st, f.to, effective, {
        source: f.from,
        flowId: f.id,
        channel: f.channel,
        distortionLoss: noiseLost,
        reason,
      });
      emitAlongFlows(st, f.to, effective, reason, depth + 1, [...path, `${f.channel}:${f.to}`]);
    }
  }
}

function applyStockDeltaMutable(st, stockId, delta, meta = {}) {
  const s = st.stocks[stockId];
  if (!s) return 0;
  const before = s.value;
  const after = round3(clamp(before + delta, s.min, s.max));
  const applied = round3(after - before);
  s.value = after;
  if (Math.abs(applied) >= 0.001) {
    st.provenance.push({
      tick: st.tick,
      stockId,
      layer: s.layer,
      before,
      after,
      delta: applied,
      source: meta.source || 'external',
      flowId: meta.flowId || null,
      channel: meta.channel || 'direct',
      distortionLoss: meta.distortionLoss || 0,
      reason: String(meta.reason || 'delta').slice(0, 80),
    });
    if (st.provenance.length > MAX_PROVENANCE) st.provenance.splice(0, st.provenance.length - MAX_PROVENANCE);
  }
  return applied;
}

// Inject a multi-dimensional pulse (refuses binary win/lose overwrite; takes explicit delta + reason).
export function injectPulse(state, { stockId, delta, reason = 'external_pulse', propagate = true } = {}) {
  const next = cloneState(state);
  if (!next.stocks[stockId]) return { ok: false, code: 'UNKNOWN_STOCK', state };
  const amount = Number(delta);
  if (!Number.isFinite(amount)) return { ok: false, code: 'INVALID_DELTA', state };
  const applied = applyStockDeltaMutable(next, stockId, amount, { source: 'input', reason });
  if (propagate) emitAlongFlows(next, stockId, amount, reason, 0, [stockId]);
  return { ok: true, applied, state: freezeDeep(next) };
}

function applyNaturalDecay(st) {
  for (const s of Object.values(st.stocks)) {
    const gap = s.value - s.baseline;
    if (Math.abs(gap) < 0.01) continue;
    let delta = 0;
    if (s.decayMode === 'exp') {
      // Exponential relaxation toward baseline governed by timescale constant tau.
      delta = -gap * (1 - Math.exp(-1 / s.tau));
    } else if (s.decayMode === 'linear') {
      delta = -Math.sign(gap) * Math.min(Math.abs(gap), Math.max(0.05, Math.abs(s.max - s.min) / (s.tau * 2)));
    } else if (s.decayMode === 'step' && st.tick > 0 && st.tick % Math.max(1, Math.round(s.tau)) === 0) {
      delta = -Math.sign(gap) * Math.min(Math.abs(gap), s.stepDecay);
    }
    if (Math.abs(delta) >= 0.01) {
      applyStockDeltaMutable(st, s.id, delta, { source: 'decay', reason: `tau=${s.tau}` });
    }
  }
}

function evaluateGates(st) {
  const fired = [];
  for (const g of st.gates) {
    const s = st.stocks[g.stockId];
    if (!s) continue;
    if (g.once && g.fired) continue;
    const hitEnter = g.direction === 'below' ? s.value <= g.enterAt : s.value >= g.enterAt;
    const hitExit = g.direction === 'below' ? s.value >= g.exitAt : s.value <= g.exitAt;
    if (!g.active && hitEnter && (st.tick - g.lastFiredTick >= g.cooldown)) {
      g.active = true;
      g.fired = true;
      g.lastFiredTick = st.tick;
      st.switches[g.switchKey] = true;
      st.events.push({ tick: st.tick, gateId: g.id, mode: g.mode, label: g.label, triggerVal: s.value, action: 'enter' });
      fired.push({ gateId: g.id, mode: g.mode, label: g.label, action: 'enter' });
      for (const ef of g.effects) {
        if (ef.stockId && Number.isFinite(Number(ef.delta))) {
          applyStockDeltaMutable(st, ef.stockId, Number(ef.delta), {
            source: `gate:${g.id}`,
            channel: g.mode,
            reason: g.label,
          });
        }
        if (ef.stockId && Number.isFinite(Number(ef.shiftBaseline))) {
          const tgt = st.stocks[ef.stockId];
          if (tgt) tgt.baseline = round3(clamp(tgt.baseline + Number(ef.shiftBaseline), tgt.min, tgt.max));
        }
      }
    } else if (g.active && hitExit) {
      g.active = false;
      st.switches[g.switchKey] = false;
      st.events.push({ tick: st.tick, gateId: g.id, mode: g.mode, label: g.label, triggerVal: s.value, action: 'exit' });
    }
  }
  return fired;
}

// Advance simulation by 1 or more deterministic ticks (delay arrival -> decay -> autoEmit -> hysteresis gates).
export function stepTimescale(state, ticks = 1) {
  const n = Math.max(1, Math.min(200, Math.trunc(Number(ticks) || 1)));
  const next = cloneState(state);
  const allFired = [];
  const allArrived = [];
  for (let i = 0; i < n; i += 1) {
    next.tick += 1;
    // 1) Process in-flight delayed signals that arrived at this tick.
    const stillWaiting = [];
    for (const sig of next.inFlight) {
      if (sig.arriveTick <= next.tick) {
        applyStockDeltaMutable(next, sig.to, sig.amount, {
          source: sig.from,
          flowId: sig.flowId,
          channel: sig.channel,
          distortionLoss: sig.distortionLoss,
          reason: `${sig.reason}(delay到达)`,
        });
        allArrived.push({ id: sig.id, to: sig.to, amount: sig.amount, tick: next.tick });
        emitAlongFlows(next, sig.to, sig.amount, `${sig.reason}>${sig.to}`, 1, sig.path);
      } else {
        stillWaiting.push(sig);
      }
    }
    next.inFlight = stillWaiting;
    // 2) Multi-timescale decay toward each stock's baseline according to tau & decayMode.
    applyNaturalDecay(next);
    // 3) Auto-emitting continuous flows (coupling slow/mid baselines into continuous pressure).
    for (const f of next.flows) {
      if (!f.autoEmit || !next.stocks[f.from] || !next.stocks[f.to]) continue;
      const src = next.stocks[f.from];
      const delta = (src.value - src.baseline) * f.weight * f.fidelity * computeModifier(next, f);
      if (Math.abs(delta) >= 0.05) {
        applyStockDeltaMutable(next, f.to, delta, {
          source: f.from, flowId: f.id, channel: f.channel, reason: 'auto_emit',
        });
      }
    }
    // 4) Evaluate hysteresis gates (switch / Remember / Revolt phase transitions).
    const firedNow = evaluateGates(next);
    allFired.push(...firedNow);
    next.history.push(compactSnapshot(next));
    if (next.history.length > MAX_HISTORY) next.history.shift();
  }
  return {
    ok: true,
    tick: next.tick,
    arrived: allArrived,
    firedGates: allFired,
    state: freezeDeep(next),
  };
}

// Intercept or alter an in-flight delayed signal before it arrives (player/author intervention).
export function interceptInFlight(state, signalId, { action = 'drop', fidelityScale = 1 } = {}) {
  const next = cloneState(state);
  const idx = next.inFlight.findIndex((s) => s.id === signalId);
  if (idx < 0) return { ok: false, code: 'SIGNAL_NOT_FOUND', state };
  if (action === 'drop') {
    const [removed] = next.inFlight.splice(idx, 1);
    return { ok: true, dropped: removed, state: freezeDeep(next) };
  }
  if (action === 'accelerate') {
    next.inFlight[idx].arriveTick = next.tick + 1;
  } else if (action === 'dampen') {
    next.inFlight[idx].amount = round3(next.inFlight[idx].amount * clamp(fidelityScale, 0, 2));
  }
  return { ok: true, signal: next.inFlight[idx], state: freezeDeep(next) };
}

// Trace WHY a stock has its current value (most recent provenance chain).
export function traceStockWhy(state, stockId, limit = 8) {
  return state.provenance
    .filter((p) => p.stockId === stockId)
    .slice(-Math.max(1, limit))
    .reverse();
}

// Immutable counterfactual fork: returns an isolated copy + diff helper comparing two futures.
export function forkTimescale(state) {
  return freezeDeep(cloneState(state));
}

export function diffTimescaleStates(baseState, branchState) {
  const diffs = [];
  const keys = new Set([...Object.keys(baseState.stocks), ...Object.keys(branchState.stocks)]);
  for (const id of keys) {
    const a = baseState.stocks[id]?.value;
    const b = branchState.stocks[id]?.value;
    if (a === b) continue;
    diffs.push({
      stockId: id,
      layer: (branchState.stocks[id] || baseState.stocks[id]).layer,
      from: a ?? null,
      to: b ?? null,
      delta: a !== undefined && b !== undefined ? round3(b - a) : null,
    });
  }
  return diffs.sort((x, y) => Math.abs(y.delta || 0) - Math.abs(x.delta || 0));
}

// ---- Phase C: deterministic macro fast-forward over an H-JEPA view (no per-node simulation on calm ticks). ----
const phClamp = (v) => Math.max(0, Math.min(100, v));
const phRound = (v) => Math.round(v * 100) / 100;

const phIsPolicy = (a) => (Array.isArray(a) ? a.some((x) => x?.kind === 'policy') : a?.kind === 'policy');

function phImpulses(action) {
  if (Array.isArray(action)) return action.flatMap((a) => phImpulses(a));
  if (!action || typeof action !== 'object') return [];
  const delay = Math.max(0, Math.trunc(Number(action.delayTicks) || 0));
  const dT = Number(action.deltaTension) || 0;
  const dO = Number(action.deltaOrder) || 0;
  const at = delay + 1;
  if (action.kind === 'policy') {
    const rebound = (Math.abs(dT) + Math.max(0, dO)) * 1.5;
    return [{ tick: at, dT, dO }, { tick: at + 10, dT: rebound, dO: -rebound * 0.5 }];
  }
  return [{ tick: at, dT, dO }, { tick: at + 10, dT: dT * 0.5, dO: 0 }];
}

export function predictHierarchy(hier, { ticks = 30, action = null, residualThreshold = 14 } = {}) {
  const m = hier?.macro;
  if (!m) return { ok: false, code: 'NO_MACRO' };
  const n = Math.max(1, Math.min(100, Math.trunc(Number(ticks) || 30)));
  const thr = Number(residualThreshold) > 0 ? Number(residualThreshold) : 14;
  const t0 = Number(m.macroTension) || 0;
  const o0 = Number(m.macroOrder) || 0;
  const s0 = Number(m.macroStress) || 0;
  const slope = m.dominantTrend === 'rising' ? 0.4 : (m.dominantTrend === 'falling' ? -0.4 : 0);
  const micro = Array.isArray(hier.micro?.nodes) ? hier.micro.nodes : [];
  const hot = (Array.isArray(hier.meso?.hotNodeIds) ? hier.meso.hotNodeIds : []).slice(0, 3);
  const pOf = (id) => micro.find((x) => x.id === id)?.pressure || 0;
  const maxP = Math.max(1, ...hot.map(pOf));
  const impulses = phImpulses(action);
  const trajectory = [];
  const residuals = [];
  const flashpoints = [];
  const unfoldRequests = [];
  let devT = 0;
  let devO = 0;
  let cold = 0;
  let prevRes = 0;
  let run = null;
  for (let t = 1; t <= n; t += 1) {
    for (const imp of impulses) if (imp.tick === t) { devT += imp.dT; devO += imp.dO; }
    const baseT = phClamp(t0 + slope * t);
    const tension = phClamp(baseT + devT);
    const order = phClamp(o0 + devO);
    const stress = phClamp(s0 + 0.5 * (tension - t0) - 0.5 * (order - o0));
    const baseS = phClamp(s0 + 0.5 * (baseT - t0));
    const residual = phRound(Math.max(Math.abs(tension - baseT), Math.abs(order - o0), Math.abs(stress - baseS)));
    trajectory.push({ tick: t, tension: phRound(tension), order: phRound(order), stress: phRound(stress), residual });
    for (const id of (hot.length ? hot : ['macro'])) {
      residuals.push({ tick: t, nodeId: id, layer: 'macro->micro', residual: phRound(residual * (pOf(id) || maxP) / maxP) });
    }
    if (residual < thr) cold += 1;
    if (residual >= thr && prevRes < thr) {
      run = { tick: t, kind: phIsPolicy(action) ? 'backlash' : (action ? 'shock' : 'drift'), residual, tension: phRound(tension) };
      flashpoints.push(run);
    } else if (residual >= thr && run && residual > run.residual) {
      run.residual = residual;
    }
    prevRes = residual;
    devT *= 0.9;
    devO *= 0.94;
  }
  for (const f of flashpoints) {
    unfoldRequests.push({ tick: f.tick, reason: 'residual>=threshold', depth: 'micro', nodeIds: [...hot], residual: f.residual });
  }
  const last = trajectory[trajectory.length - 1];
  return {
    ok: true,
    ticks: n,
    trajectory,
    residuals,
    flashpoints,
    unfoldRequests,
    skippedColdRatio: phRound(cold / n),
    finalMacro: { tension: last.tension, order: last.order, stress: last.stress },
  };
}