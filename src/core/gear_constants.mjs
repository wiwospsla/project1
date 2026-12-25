// src/core/gear_constants.mjs - Single frozen table of dimensionless sensitivity & salience weights.
// Eliminates scattered magic numbers across entity_cards.mjs and deduction_layer.mjs.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

export const GEAR_CONSTANTS = Object.freeze({
  relation: Object.freeze({
    // Trust & resentment respond asymmetrically (loss aversion: negative safety hits harder than gain).
    trustGainPerSafetyBelonging: 0.4,
    resentmentPerSafetyLoss: 0.5,
    giftDebtIncrement: 5,
    familiarityPerInteraction: 4,
  }),
  memory: Object.freeze({
    minIntensityScale: 0.25,
    alertnessRatioFromArousal: 0.6,
    traceAlertBase: 8,
  }),
  salience: Object.freeze({
    defenseGateThreshold: 65,
    brinkStart: 52,
    exposedThreshold: 55,
    unsafeCeiling: 45,
    ambivalentTrustMin: 55,
    ambivalentResentmentMin: 15,
    sceneRumorThreshold: 50,
    sceneAlertThreshold: 55,
    // Continuous salience weights (0..1 normalized) for ranking dramatic beats cleanly.
    weights: Object.freeze({
      defenseActive: 0.82,
      brinkProximity: 0.68,
      exposedUnsafe: 0.76,
      ambivalentTension: 0.86,
      scenePressure: 0.62,
      revoltPhaseShift: 0.96,
    }),
  }),
});

// Deterministic continuous salience score in [0, 100] from raw ambivalence or proximity ratios.
export function computeAmbivalentSalience(trust, resentment) {
  const t = Math.max(0, Math.min(1, (Number(trust) || 0) / 100));
  const r = Math.max(0, Math.min(1, (Number(resentment) || 0) / 100));
  // Geometric mean peaks only when BOTH orthogonal axes are elevated (no binary collapse).
  const balance = Math.sqrt(t * r);
  return Math.round(Math.min(99, 60 + balance * 65));
}

export function computeBrinkSalience(arousal, gateThreshold = GEAR_CONSTANTS.salience.defenseGateThreshold) {
  const gap = Math.max(0, gateThreshold - (Number(arousal) || 0));
  const proximity = Math.max(0, Math.min(1, 1 - gap / 20));
  return Math.round(52 + proximity * 24);
}
