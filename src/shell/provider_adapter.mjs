import { runLogicPipeline, hashLogicConfig } from '../core/logic_port.mjs';

export function createDeterministicProvider({ id = 'deterministic' } = {}) {
  return {
    id,
    kind: 'deterministic',
    capabilities: ['decide'],
    costHint: 0,
    health: () => ({ ok: true }),
    invoke(req) {
      const output = runLogicPipeline({
        state: req.entity?.state,
        context: {
          worldTick: req.world?.tick ?? 0,
          zone: req.entity?.zone,
          events: req.world?.events ?? [],
        },
        params: req.params,
      });
      return { ok: true, output };
    },
  };
}

export function createProviderRouter({ providers = [], policy = {} } = {}) {
  const registry = new Map(providers.map((p) => [p.id, p]));
  let activePolicy = {
    primary: policy.primary ?? 'deterministic',
    fallback: policy.fallback ?? 'deterministic',
    timeoutMs: policy.timeoutMs ?? 50,
  };
  const decisionLog = [];

  function registerProvider(provider) {
    if (!provider || typeof provider.id !== 'string' || typeof provider.invoke !== 'function') {
      throw new TypeError('Provider must have a string id and an invoke function');
    }
    registry.set(provider.id, provider);
  }

  function setPolicy(next = {}) {
    activePolicy = { ...activePolicy, ...next };
  }

  function getDecisionLog() {
    return decisionLog.slice();
  }

  function decide(ctx) {
    const primary = registry.get(activePolicy.primary);
    let res;

    try {
      if (primary && (!primary.health || primary.health().ok !== false)) {
        res = primary.invoke(ctx);
      }
    } catch {
      res = undefined;
    }

    const valid = res?.ok === true && res.output !== null && typeof res.output === 'object';
    const provider = valid ? primary : (registry.get(activePolicy.fallback) ?? createDeterministicProvider());
    const decision = valid ? res.output : provider.invoke(ctx).output;

    decisionLog.push({
      tick: ctx.world?.tick ?? 0,
      entityId: ctx.entity?.id ?? '',
      providerId: provider.id,
      fallbackUsed: !valid,
      decision,
      configHash: hashLogicConfig(ctx.params),
    });

    return decision;
  }

  return { registerProvider, setPolicy, getDecisionLog, decide };
}
