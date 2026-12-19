import { createHash } from 'node:crypto';

export const DEFAULT_LOGIC_CONFIG = Object.freeze({
  philosophy: Object.freeze({ autonomy: 50, order: 50, altruism: 50, caution: 50 }),
  affectWeights: Object.freeze({ urgency: 1, intrigue: 1, duty: 1, harmony: 1 }),
  thresholds: Object.freeze({ claimMinScore: 40, reactMinScore: 30 }),
  rules: Object.freeze({ preferExclusiveResource: true, followUpOnBlock: true, useRelationalMemory: true }),
});

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, item => canonicalize(item) ?? 'null').join(',')}]`;
  }

  const entries = [];
  for (const key of Object.keys(value).sort()) {
    const encoded = canonicalize(value[key]);
    if (encoded !== undefined) entries.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${entries.join(',')}}`;
}

export function hashLogicConfig(config) {
  return createHash('sha256').update(canonicalize(config)).digest('hex');
}

function mergeConfig(params) {
  const config = {};
  for (const [section, defaults] of Object.entries(DEFAULT_LOGIC_CONFIG)) {
    const overrides = params != null && Object.hasOwn(params, section) ? params[section] : null;
    const merged = { ...defaults };

    if (overrides !== null && typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const [key, fallback] of Object.entries(defaults)) {
        if (!Object.hasOwn(overrides, key)) continue;
        const value = overrides[key];
        if (typeof fallback === 'boolean' ? typeof value === 'boolean' : Number.isFinite(value)) {
          merged[key] = value;
        }
      }
    }
    config[section] = merged;
  }
  return config;
}

function computeBaseScore(state, config) {
  const priority = Number.isFinite(state.priorityScore) ? state.priorityScore : 50;
  const energy = Number.isFinite(state.energy) ? state.energy : 50;
  const { autonomy, order, altruism, caution } = config.philosophy;
  const { urgency, intrigue, duty, harmony } = config.affectWeights;

  // Center both adjustments so the default score equals the mean of priority and energy.
  const philosophyBias = (autonomy + order + altruism - caution - 100) / 4;
  const affectBias = (urgency + intrigue + duty + harmony - 4) * 2.5;
  return (priority + energy) / 2 + philosophyBias + affectBias;
}

function computeScore(state, config) {
  const baseScore = computeBaseScore(state, config);
  if (config.rules.useRelationalMemory === false) return baseScore;
  const relations = state.relations;
  if (relations === null || typeof relations !== 'object' || Array.isArray(relations)) return baseScore;
  const proto = Object.getPrototypeOf(relations);
  if (proto !== Object.prototype && proto !== null) return baseScore;

  let relSum = 0;
  for (const value of Object.values(relations)) {
    if (Number.isFinite(value)) relSum += value;
  }
  return baseScore - relSum * 0.5;
}

export function runLogicPipeline({ state = {}, context = {}, params = DEFAULT_LOGIC_CONFIG } = {}) {
  const cfg = mergeConfig(params);
  const score = computeScore(state, cfg);
  const configHash = hashLogicConfig(cfg);
  const at = context.zone ?? state.loc ?? 'unknown';
  const tick = context.worldTick ?? 0;
  const target = state.preferredTarget ?? context.zone ?? 'center';
  const { urgency, intrigue, duty, harmony } = cfg.affectWeights;
  const res = state.preferredResource;
  const cdUntil = res ? Number(state.resourceCooldown?.[res] ?? 0) : 0;
  const onCooldown = Boolean(res && cdUntil > tick);
  const claimMinScore = cfg.thresholds.claimMinScore ?? 40;
  const claimIntent = state.preferredIntent ?? 'claim_resource';

  if (state.blockedLastTick === true && cfg.rules.followUpOnBlock !== false) {
    return {
      intent: 'react_to_contention',
      belief: { at, blocked: true, tick },
      affectDelta: { urgency: 2 * (urgency ?? 1), intrigue: 1 },
      actionPlan: {
        kind: 'REACT',
        target,
        resourceKey: null,
        priority: score,
      },
      parentEventId: state.lastCollisionEventId ?? null,
      justification: {
        rule: 'collision_followup', configHash, score, triggerSource: 'collision_followup',
        rejected: [{ intent: 'observe', kind: 'ACT', reason: 'collision_followup' }],
      },
    };
  }

  if (res && !onCooldown && cfg.rules.preferExclusiveResource !== false && score >= claimMinScore) {
    return {
      intent: claimIntent,
      belief: { at, contesting: res, tick },
      affectDelta: { duty: duty ?? 1, intrigue: intrigue ?? 1 },
      actionPlan: {
        kind: 'CLAIM',
        target,
        resourceKey: res,
        priority: score,
      },
      parentEventId: null,
      justification: {
        rule: 'conscious_claim', configHash, score, triggerSource: 'conscious_claim',
        rejected: [{ intent: 'observe', kind: 'ACT', reason: 'claim_threshold_met' }],
      },
    };
  }

  let triggerSource = 'baseline_tick';
  let reason = 'below_claim_threshold';
  if (!res) {
    reason = 'no_preferred_resource';
  } else if (onCooldown) {
    triggerSource = reason = 'resource_cooldown';
  } else if (cfg.rules.preferExclusiveResource === false) {
    reason = 'exclusive_resource_disabled';
  } else if (cfg.rules.useRelationalMemory !== false && score < claimMinScore && computeBaseScore(state, cfg) >= claimMinScore) {
    triggerSource = reason = 'relational_yield';
  }

  return {
    intent: state.preferredIntent ?? 'observe',
    belief: { at, tick },
    affectDelta: { harmony: harmony ?? 1 },
    actionPlan: {
      kind: 'ACT',
      target,
      resourceKey: null,
      priority: score,
    },
    parentEventId: null,
    justification: {
      rule: 'baseline_action', configHash, score, triggerSource,
      rejected: [{ intent: claimIntent, kind: 'CLAIM', reason }],
    },
  };
}
