import { runLogicPipeline, hashLogicConfig } from './logic_port.mjs';

const sections = ['philosophy', 'affectWeights', 'thresholds', 'rules'];

function collectEntities(world) {
  const entities = world?.entities;
  if (typeof entities?.values === 'function') return [...entities.values()];
  if (typeof entities?.entries === 'function') return [...entities.entries()].map(([, v]) => v);
  return Array.isArray(entities) ? entities : Object.values(entities || {});
}

function cloneParams(paramsByEntity) {
  return Object.fromEntries(
    Object.entries(paramsByEntity || {}).map(([id, params]) => [id, structuredClone(params)])
  );
}

function validatePath(paramsByEntity, entityId, paramPath) {
  if (!paramsByEntity || !Object.hasOwn(paramsByEntity, entityId) || typeof paramPath !== 'string') return null;
  const parts = paramPath.split('.');
  const [section, key] = parts;
  if (parts.length !== 2 || !sections.includes(section) || !key) return null;
  const params = paramsByEntity[entityId];
  if (!params || !Object.hasOwn(params, section) || !params[section] || !Object.hasOwn(params[section], key)) return null;
  return parts;
}

const definitions = {
  contentionHeat: {
    label: '资源争用烈度',
    paramPath: 'thresholds.claimMinScore',
    formula: 'claimants*25 + round(avg(max(0, score - claimMinScore)))',
    lever: '提高 thresholds.claimMinScore，减少资源争用',
    dependency(e, p, world) {
      const d = runLogicPipeline({
        state: e.state || {},
        context: { zone: e.state?.loc ?? e.zone, worldTick: world?.tick ?? 0 },
        params: p
      });
      return {
        claimMinScore: Number(p.thresholds.claimMinScore),
        score: Number(d.justification.score.toFixed(2)),
        willClaim: d.actionPlan.kind === 'CLAIM',
        resource: d.actionPlan.resourceKey
      };
    },
    compute(deps) {
      const c = deps.filter((x) => x.willClaim);
      const surplus = c.reduce((s, x) => s + Math.max(0, x.score - x.claimMinScore), 0);
      return c.length * 25 + Math.round(surplus / Math.max(1, c.length));
    },
    tier: (v) => v >= 80 ? 'HIGH' : v >= 40 ? 'ELEVATED' : 'CALM',
    judgments: { HIGH: '资源争用激烈，建议提高申领门槛', ELEVATED: '资源争用升温，需关注申领行为', CALM: '资源争用平稳' }
  },
  authorityMargin: {
    label: '可授权余地',
    paramPath: 'philosophy.autonomy',
    formula: 'round(avg(autonomy - 0.3*caution) * 100)',
    lever: '调整 philosophy.autonomy，改变自主授权余地',
    dependency(e, p) {
      return { autonomy: Number(p.philosophy.autonomy), caution: Number(p.philosophy.caution) };
    },
    compute(deps) {
      const total = deps.reduce((s, x) => s + (x.autonomy - x.caution * 0.3), 0);
      return Math.round(total / Math.max(1, deps.length) * 100);
    },
    tier: (v) => v >= 50 ? 'OPEN' : v >= 25 ? 'MODERATE' : 'TIGHT',
    judgments: { OPEN: '授权余地充足，可扩大自主行动', MODERATE: '授权余地适中', TIGHT: '授权余地有限，宜谨慎放权' }
  },
  relationalTension: {
    label: '关系张力沉淀',
    paramPath: 'affectWeights.intrigue',
    formula: 'round(avg(intrigue*20 + abs(relNeg)*5))',
    lever: '降低 affectWeights.intrigue，缓和关系张力',
    dependency(e, p) {
      const relNeg = Object.values(e.state?.relations || {})
        .filter((v) => typeof v === 'number' && v < 0)
        .reduce((s, v) => s + v, 0);
      return { intrigue: Number(p.affectWeights.intrigue), relNeg };
    },
    compute(deps) {
      const total = deps.reduce((s, x) => s + x.intrigue * 20 + Math.abs(x.relNeg) * 5, 0);
      return Math.round(total / Math.max(1, deps.length));
    },
    tier: (v) => v >= 25 ? 'TENSE' : v >= 12 ? 'WATCH' : 'STABLE',
    judgments: { TENSE: '关系张力较高，需缓和负面关系', WATCH: '关系张力累积，需持续关注', STABLE: '关系张力稳定' }
  },
  bottleneckRule: {
    label: '产线式规则瓶颈',
    paramPath: 'rules.preferExclusiveResource',
    formula: 'count(preferExclusiveResource && !onCooldown)',
    lever: '调整 rules.preferExclusiveResource，缓解独占瓶颈',
    dependency(e, p, world) {
      const resource = e.state?.preferredResource;
      return {
        preferExclusive: Boolean(p.rules.preferExclusiveResource),
        onCooldown: Boolean(resource && Number(e.state?.resourceCooldown?.[resource] ?? 0) > (world?.tick ?? 0))
      };
    },
    compute: (deps) => deps.filter((x) => x.preferExclusive && !x.onCooldown).length,
    tier: (v) => v >= 3 ? 'CONGESTED' : v >= 1 ? 'ACTIVE' : 'CLEAR',
    judgments: { CONGESTED: '独占规则拥堵，建议放宽限制', ACTIVE: '独占规则生效，需关注瓶颈', CLEAR: '当前无独占规则瓶颈' }
  }
};

function brokenConcept(id, label) {
  return {
    id, label, computable: false, code: 'PROJECTION_LINK_BROKEN', tier: 'UNCOMPUTABLE',
    value: null, judgment: '映射断链，无法计算', lever: null, trace: null
  };
}

export function projectGovernorPlane({
  world, paramsByEntity = {}, formulas = {}, lastTickResult = null, prevPlane = null
} = {}) {
  const entities = collectEntities(world);
  const hasParams = entities.length > 0 && entities.some((e) => paramsByEntity && paramsByEntity[e.id]);
  const concepts = {};

  for (const [id, def] of Object.entries(definitions)) {
    const { label, paramPath, lever } = def;
    const custom = Object.hasOwn(formulas, id);
    if (!hasParams || (custom && typeof formulas[id] !== 'function')) {
      concepts[id] = brokenConcept(id, label);
      continue;
    }

    const deps = entities.filter((e) => paramsByEntity[e.id]).map((e) => ({
      entityId: e.id, paramPath, ...def.dependency(e, paramsByEntity[e.id], world)
    }));
    const compute = custom ? formulas[id] : def.compute;
    const recompute = custom
      ? () => compute({ world, paramsByEntity, entities, deps })
      : () => compute(deps);
    const value = recompute();
    const tier = def.tier(value);
    const formula = custom ? String(compute) : def.formula;
    concepts[id] = {
      id, label, computable: true, tier, value, judgment: def.judgments[tier], lever,
      trace: { formula, deps, recompute }
    };
  }

  const observable = Boolean(lastTickResult && Array.isArray(lastTickResult.collisions));
  const collisions = observable ? lastTickResult.collisions : [];
  const projectionFaults = Object.values(concepts).filter((c) => !c.computable).length;
  const boundaryHits = observable ? collisions.length : 0;
  const blockedEntities = observable ? collisions.flatMap((c) => c.blocked || []) : [];
  const propA = {
    observable, boundaryHits, projectionFaults, collisions: collisions.length, blockedEntities,
    summary: !observable ? '尚无真实推演结算（未观测边界）'
      : boundaryHits > 0 ? '检测到 ' + boundaryHits + ' 处资源/边界冲突' : '当前无边界越界'
  };
  const autonomousActors = observable ? entities.filter((e) => !blockedEntities.includes(e.id)).length : null;
  const hasBaseline = Boolean(observable && prevPlane && prevPlane.propA?.observable === true);
  const autonomyGain = hasBaseline
    ? Math.max(0, autonomousActors - (prevPlane.propB?.autonomousActors ?? autonomousActors)) : 0;
  const resolvedCollisions = hasBaseline ? Math.max(0, (prevPlane.propA?.boundaryHits ?? 0) - boundaryHits) : 0;
  const independentGrowth = hasBaseline ? autonomyGain : 0;
  const growing = hasBaseline ? independentGrowth > 0 : null;
  const propB = {
    growing, independentGrowth, autonomousActors, autonomyGain, resolvedCollisions,
    summary: !hasBaseline ? '尚无真实推演基线（需推进真实 tick 后观测内生长）'
      : growing ? '逐渐能做到：自主行动体 +' + autonomyGain + '（当前 ' + autonomousActors + '）'
        : '本拍尚未产生独立能力增量'
  };
  return { ok: true, worldId: world?.worldId ?? 'mondstadt_v1', tick: world?.tick ?? 0, concepts, propA, propB };
}

export function traceConcept(plane, conceptId) {
  const c = plane?.concepts?.[conceptId];
  if (!c || !Object.hasOwn(plane.concepts, conceptId)) return { ok: false, code: 'CONCEPT_NOT_FOUND' };
  if (!c.computable || !c.trace) return { ok: false, code: c.code ?? 'PROJECTION_LINK_BROKEN' };
  const recomputedValue = c.trace.recompute();
  return {
    ok: true, id: c.id, label: c.label, value: c.value,
    formula: c.trace.formula, deps: c.trace.deps, recomputedValue
  };
}

export function applyParamIntervention({ paramsByEntity, targetEntityId, paramPath, newValue } = {}) {
  const path = validatePath(paramsByEntity, targetEntityId, paramPath);
  if (!path) return { ok: false, code: 'INVALID_PARAM_PATH' };
  const [section, key] = path;
  const configHashBefore = hashLogicConfig(paramsByEntity[targetEntityId]);
  const next = cloneParams(paramsByEntity);
  const oldValue = next[targetEntityId][section][key];
  let coerced = newValue;
  if (typeof oldValue === 'boolean') {
    coerced = typeof newValue === 'string' ? !['', 'false', '0'].includes(newValue.trim().toLowerCase()) : Boolean(newValue);
  } else if (typeof oldValue === 'number') {
    coerced = Number(newValue);
  }
  next[targetEntityId][section][key] = coerced;
  const configHashAfter = hashLogicConfig(next[targetEntityId]);
  return { ok: true, paramsByEntity: next, targetEntityId, paramPath, oldValue, newValue: coerced, configHashBefore, configHashAfter };
}

export function previewIntervention({
  world, paramsByEntity, targetEntityId, paramPath, newValue, formulas = {}, lastTickResult = null
} = {}) {
  const before = projectGovernorPlane({ world, paramsByEntity, formulas, lastTickResult });
  const applied = applyParamIntervention({ paramsByEntity, targetEntityId, paramPath, newValue });
  if (!applied.ok) return applied;
  const after = projectGovernorPlane({ world, paramsByEntity: applied.paramsByEntity, formulas, lastTickResult });
  return {
    ok: true, previewOnly: true, before, after,
    configHashBefore: applied.configHashBefore, configHashAfter: applied.configHashAfter
  };
}

export function applyConceptLensSet({ world, paramsByEntity, conceptId, targetDelta = -1 } = {}) {
  if (!Object.hasOwn(definitions, conceptId)) return { ok: false, code: 'CONCEPT_NOT_FOUND' };
  const nextParams = cloneParams(paramsByEntity);
  const writtenPaths = [];
  const { paramPath } = definitions[conceptId];
  const entities = collectEntities(world).filter((e) => validatePath(nextParams, e.id, paramPath));
  const [section, key] = paramPath.split('.');
  let target = entities[0];

  if (conceptId === 'contentionHeat') {
    const claimants = entities.map((e) => ({ e, ...definitions.contentionHeat.dependency(e, nextParams[e.id], world) }))
      .filter((x) => x.willClaim).sort((a, b) => b.score - a.score);
    target = claimants[0]?.e ?? entities.find((e) => e.state?.preferredResource);
  } else if (conceptId === 'bottleneckRule') {
    target = entities.find((e) => {
      const d = definitions.bottleneckRule.dependency(e, nextParams[e.id], world);
      return !d.onCooldown && d.preferExclusive === (targetDelta < 0);
    });
  }

  if (target && targetDelta !== 0) {
    const entityId = target.id;
    const oldValue = nextParams[entityId][section][key];
    const old = Number(oldValue);
    let newValue;
    if (conceptId === 'contentionHeat') {
      newValue = targetDelta < 0 ? Math.max(old + 35, 95) : Math.max(5, old - 35);
    } else if (conceptId === 'authorityMargin') {
      newValue = Math.min(100, Math.max(0, old + targetDelta * 0.2));
    } else if (conceptId === 'relationalTension') {
      newValue = Math.min(5, Math.max(0, old + targetDelta * 0.25));
    } else {
      newValue = !oldValue;
    }
    nextParams[entityId][section][key] = newValue;
    writtenPaths.push({ entityId, paramPath, oldValue, newValue });
  }

  const nextPlane = projectGovernorPlane({ world, paramsByEntity: nextParams });
  return { ok: true, conceptId, writtenPaths, paramsByEntity: nextParams, nextPlane };
}
