// Tests for M1 Multi-Timescale Stock/Flow/Gate dynamics kernel (src/core/timescale_engine.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTimescaleState,
  registerStock,
  registerFlow,
  registerGate,
  injectPulse,
  stepTimescale,
  interceptInFlight,
  traceStockWhy,
  forkTimescale,
  diffTimescaleStates,
} from '../src/core/timescale_engine.mjs';

test('M1-1 fast L0 pulse decays quickly toward baseline without polluting slow L2 stock', () => {
  const s0 = createTimescaleState({
    stocks: [
      { id: 'arousal', layer: 'L0', baseline: 20, value: 20, tau: 2, decayMode: 'exp' },
      { id: 'autonomy', layer: 'L2', baseline: 80, value: 80, tau: 60, decayMode: 'exp' },
    ],
  });
  const p = injectPulse(s0, { stockId: 'arousal', delta: 40, reason: 'minor_spat' });
  assert.equal(p.ok, true);
  assert.equal(p.state.stocks.arousal.value, 60);
  const after = stepTimescale(p.state, 6);
  assert.ok(after.state.stocks.arousal.value < 25, 'L0 must relax rapidly toward baseline 20');
  assert.equal(after.state.stocks.autonomy.value, 80, 'L2 slow value must stay untouched by minor L0 pulse');
});

test('M1-2 delayed Flow (delay=2, fidelity<1) preserves trust alongside resentment', () => {
  const s0 = createTimescaleState({
    stocks: [
      { id: 'lie_event', layer: 'L0', baseline: 0, value: 0, tau: 1 },
      { id: 'resentment', layer: 'L1', baseline: 0, value: 10, tau: 20 },
      { id: 'trust', layer: 'L1', baseline: 65, value: 65, tau: 20 },
    ],
    flows: [
      {
        id: 'rumor_to_resent',
        from: 'lie_event',
        to: 'resentment',
        channel: 'rumor',
        weight: 1.0,
        delay: 2,
        fidelity: 0.7,
        visibility: 'faction',
      },
    ],
  });
  const p = injectPulse(s0, { stockId: 'lie_event', delta: 50, reason: 'broken_promise' });
  assert.equal(p.state.inFlight.length, 1);
  assert.equal(p.state.stocks.resentment.value, 10, 'must NOT land before delay=2 ticks');

  const t1 = stepTimescale(p.state, 1);
  assert.equal(t1.state.inFlight.length, 1, 'still in flight at tick 1');
  const t2 = stepTimescale(t1.state, 1);
  assert.equal(t2.arrived.length, 1, 'must arrive at tick 2');
  assert.ok(t2.state.stocks.resentment.value > 40, 'resentment must rise with fidelity=0.7 applied');
  assert.equal(t2.state.stocks.trust.value, 65, 'trust and resentment MUST coexist orthogonally (not overwrite)');
  const why = traceStockWhy(t2.state, 'resentment');
  assert.ok(why.some((w) => w.channel === 'rumor' && w.distortionLoss > 0));
});

test('M1-3 Revolt crosses hysteresis gate to shift L2 baseline, then Remember modulates L0 flow', () => {
  const s0 = createTimescaleState({
    stocks: [
      { id: 'pressure', layer: 'L0', baseline: 20, value: 20, tau: 5 },
      { id: 'stim', layer: 'L0', baseline: 0, value: 0, tau: 1 },
      { id: 'guard_bias', layer: 'L2', baseline: 40, value: 40, tau: 80 },
    ],
    flows: [
      {
        id: 'stim_to_pressure',
        from: 'stim',
        to: 'pressure',
        channel: 'direct',
        weight: 0.5,
        delay: 0,
        fidelity: 1,
        modifierStock: 'guard_bias',
        modifierGain: 0.8,
      },
    ],
    gates: [
      {
        id: 'revolt_burnout',
        stockId: 'pressure',
        enterAt: 70,
        exitAt: 50,
        mode: 'revolt',
        once: true,
        label: '高压越界固化防御',
        effects: [{ stockId: 'guard_bias', delta: 45, shiftBaseline: 35 }],
      },
    ],
  });

  // Low guard_bias -> baseline sensitivity
  const lowFork = forkTimescale(s0);
  const lowStim = injectPulse(lowFork, { stockId: 'stim', delta: 20, reason: 'probe' });
  const lowGain = lowStim.state.stocks.pressure.value - 20;

  // Trigger Revolt crossing >=70 (pressure hits 75 -> decays to ~65 during tick 1, so pulse to 85 -> ~73)
  const hit = injectPulse(s0, { stockId: 'pressure', delta: 65, reason: 'crisis' });
  const stepped = stepTimescale(hit.state, 1);
  assert.ok(stepped.firedGates.some((g) => g.gateId === 'revolt_burnout'));
  assert.ok(stepped.state.stocks.guard_bias.value >= 80, 'Revolt must rewrite L2 stock');
  assert.equal(stepped.state.stocks.guard_bias.baseline, 75, 'Revolt must permanently shift L2 baseline');

  // After Revolt, Remember channel amplifies new L0 stimuli via higher guard_bias
  const afterCalm = stepTimescale(stepped.state, 20);
  const baseBefore = afterCalm.state.stocks.pressure.value;
  const hiStim = injectPulse(afterCalm.state, { stockId: 'stim', delta: 20, reason: 'probe_after' });
  const hiGain = hiStim.state.stocks.pressure.value - baseBefore;
  assert.ok(hiGain > lowGain, `Remember must amplify L0 sensitivity (${hiGain} > ${lowGain})`);

  // Hysteresis check: dipping only to 60 does not drop active gate switch until <=50
  const g0 = createTimescaleState({
    stocks: [{ id: 'p', layer: 'L0', baseline: 60, value: 75, tau: 50 }],
    gates: [{ id: 'h', stockId: 'p', enterAt: 70, exitAt: 50, mode: 'switch' }],
  });
  const g1 = stepTimescale(g0, 1);
  assert.equal(g1.state.switches.h, true);
  const g2 = injectPulse(g1.state, { stockId: 'p', delta: -15, propagate: false }); // value=60
  const g3 = stepTimescale(g2.state, 1);
  assert.equal(g3.state.switches.h, true, 'must stay active inside hysteresis band (50..70)');
  const g4 = injectPulse(g3.state, { stockId: 'p', delta: -15, propagate: false }); // value=45
  const g5 = stepTimescale(g4.state, 1);
  assert.equal(g5.state.switches.h, false, 'must exit once below exitAt=50');
});

test('M1-4 custom axis registration, in-flight interception, and counterfactual fork diff need zero engine edits', () => {
  let s = createTimescaleState({
    stocks: [{ id: 'tension', layer: 'L0', baseline: 10, value: 10, tau: 4 }],
  });
  const r1 = registerStock(s, { id: 'sanity', label: '理智值', layer: 'L1', min: 0, max: 100, baseline: 90, value: 90, tau: 30 });
  assert.equal(r1.ok, true);
  s = r1.state;
  const r2 = registerFlow(s, {
    id: 'tension_erodes_sanity', from: 'tension', to: 'sanity', weight: -0.6, delay: 2, fidelity: 1,
  });
  assert.equal(r2.ok, true);
  s = r2.state;
  const r3 = registerGate(s, {
    id: 'low_sanity_warn', stockId: 'sanity', direction: 'below', enterAt: 60, exitAt: 70, mode: 'switch',
  });
  assert.equal(r3.ok, true);
  s = r3.state;

  const pulsed = injectPulse(s, { stockId: 'tension', delta: 60, reason: 'eldritch_echo' });
  assert.equal(pulsed.state.inFlight.length, 1);

  const branchDrop = interceptInFlight(forkTimescale(pulsed.state), pulsed.state.inFlight[0].id, { action: 'drop' });
  const branchHit = stepTimescale(forkTimescale(pulsed.state), 2);
  const branchDropRun = stepTimescale(branchDrop.state, 2);
  const diffs = diffTimescaleStates(branchDropRun.state, branchHit.state);
  assert.ok(diffs.some((d) => d.stockId === 'sanity' && d.delta < -20));
  assert.equal(branchHit.state.switches.low_sanity_warn, true);
  assert.equal(branchDropRun.state.switches.low_sanity_warn, undefined);
});
