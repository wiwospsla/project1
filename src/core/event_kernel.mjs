import { createHash } from 'node:crypto';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function canon(value) {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
}

function hashKey(key) {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  }
  return (hash ^ (hash >>> 16)) >>> 0;
}

function createPMap(root = new Array(64), size = 0) {
  function leafFor(key) {
    const hash = hashKey(key);
    return root[hash & 63]?.[(hash >>> 6) & 63];
  }

  function update(key, value, remove) {
    const hash = hashKey(key);
    const i = hash & 63;
    const j = (hash >>> 6) & 63;
    const oldLeaf = root[i]?.[j];
    const exists = oldLeaf?.has(key) ?? false;
    if (remove && !exists) return map;
    if (!remove && exists && Object.is(oldLeaf.get(key), value)) return map;

    const nextRoot = root.slice();
    const bucket = root[i]?.slice() ?? new Array(64);
    const leaf = new Map(oldLeaf);
    if (remove) leaf.delete(key);
    else leaf.set(key, value);
    bucket[j] = leaf.size ? leaf : undefined;
    nextRoot[i] = bucket;
    return createPMap(nextRoot, size + (remove ? -1 : exists ? 0 : 1));
  }

  const map = {
    size,
    get: (key) => leafFor(key)?.get(key),
    has: (key) => leafFor(key)?.has(key) ?? false,
    set: (key, value) => update(key, value, false),
    del: (key) => update(key, undefined, true),
    *entries() {
      for (const bucket of root) {
        if (!bucket) continue;
        for (const leaf of bucket) {
          if (leaf) yield* leaf.entries();
        }
      }
    },
  };
  return map;
}

function schedule(buckets, tick, id) {
  const bucket = buckets.get(tick) ?? createPMap();
  buckets.set(tick, bucket.set(id, true));
}

function unschedule(buckets, tick, id) {
  const bucket = buckets.get(tick);
  if (!bucket) return;
  const next = bucket.del(id);
  if (next.size) buckets.set(tick, next);
  else buckets.delete(tick);
}

function snapshot(ent, tick) {
  const snapshotJson = canon(ent.state ?? {});
  return { snapshotJson, stateHash: sha256(snapshotJson), invariants: ent.invariants ?? {}, foldedAtTick: tick };
}

function restore(ent, cold) {
  if (!ent || !cold) return { ok: false, code: 'COLD_NOT_FOUND' };
  if (typeof cold.snapshotJson !== 'string' || sha256(cold.snapshotJson) !== cold.stateHash) {
    return { ok: false, code: 'COLD_TAMPERED' };
  }
  const state = JSON.parse(cold.snapshotJson);
  return { ok: true, entity: { ...ent, lod: 'HOT_CONE', state, coldRef: null } };
}

export function createEventWorld({ worldId = 'world', rules = {} } = {}) {
  const playerActionBudget = Number.isFinite(rules.playerActionBudget) ? rules.playerActionBudget : 2;
  return {
    worldId, rules, tick: 0, entities: createPMap(), coldStore: createPMap(), wakeBuckets: new Map(), eventLog: [],
    playerActionBudget,
  };
}

export function registerEntity(world, entity) {
  const id = String(entity.id);
  const clock = {
    interval: Math.max(1, Number(entity.clock?.interval ?? 1)),
    nextWakeup: Math.max(1, Number(entity.clock?.nextWakeup ?? 1)),
  };
  const ent = {
    id, zone: entity.zone ?? 'center', lod: entity.lod ?? 'HOT_CONE', clock,
    state: entity.state ? { ...entity.state } : {},
    invariants: entity.invariants ? { ...entity.invariants } : {},
  };
  const entities = world.entities.set(id, ent);
  const wakeBuckets = new Map(world.wakeBuckets);
  const previous = world.entities.get(id);
  if (previous && previous.clock.nextWakeup !== clock.nextWakeup) {
    unschedule(wakeBuckets, previous.clock.nextWakeup, id);
  }
  schedule(wakeBuckets, clock.nextWakeup, id);
  let coldStore = world.coldStore;
  if (ent.lod === 'COLD_COMPRESSED') coldStore = coldStore.set(id, snapshot(ent, world.tick));
  else if (previous) coldStore = coldStore.del(id);
  return { ok: true, world: { ...world, entities, coldStore, wakeBuckets } };
}

export function foldEntityCold(world, entityId) {
  const ent = world.entities.get(entityId);
  if (!ent) return { ok: false, code: 'ENTITY_NOT_FOUND' };
  const cold = snapshot(ent, world.tick);
  const { stateHash, foldedAtTick } = cold;
  const coldStore = world.coldStore.set(entityId, cold);
  const folded = { ...ent, lod: 'COLD_COMPRESSED', state: null, coldRef: { stateHash, foldedAtTick } };
  const entities = world.entities.set(entityId, folded);
  return { ok: true, world: { ...world, entities, coldStore }, stateHash };
}

export function unfoldEntityCold(world, entityId) {
  const result = restore(world.entities.get(entityId), world.coldStore.get(entityId));
  if (!result.ok) return result;
  const entities = world.entities.set(entityId, result.entity);
  return { ok: true, world: { ...world, entities }, entity: result.entity };
}

function priority(proposal) {
  return Number(proposal.decision?.actionPlan?.priority ?? proposal.ent.state?.priorityScore ?? 50);
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function applyAffect(state, delta) {
  if (typeof delta === 'number' && Number.isFinite(delta)) {
    state.affect = Number(state.affect ?? 0) + delta;
  } else if (delta && typeof delta === 'object') {
    const affect = { ...state.affect };
    for (const [key, value] of Object.entries(delta)) {
      if (typeof value === 'number' && Number.isFinite(value)) affect[key] = Number(affect[key] ?? 0) + value;
    }
    state.affect = affect;
  }
}

export function tickWorld(world, { decide, paramsByEntity = {}, earlyWakeIds = [] } = {}) {
  const nextTick = world.tick + 1;
  const activeSet = new Set();
  const due = world.wakeBuckets.get(nextTick);
  if (due) for (const [id] of due.entries()) activeSet.add(id);
  for (const id of earlyWakeIds) if (world.entities.has(id)) activeSet.add(id);
  const activeIds = [...activeSet].sort();
  let entities = world.entities;
  const coldStore = world.coldStore;
  const wakeBuckets = new Map(world.wakeBuckets);
  wakeBuckets.delete(nextTick);
  const proposals = [];
  const groups = new Map();

  for (const id of activeIds) {
    let ent = entities.get(id);
    if (ent.lod === 'COLD_COMPRESSED' && coldStore.has(id)) {
      const result = restore(ent, coldStore.get(id));
      if (!result.ok) return result;
      ent = result.entity;
    }
    if (ent.clock.nextWakeup !== nextTick) unschedule(wakeBuckets, ent.clock.nextWakeup, id);
    const context = { worldId: world.worldId, rules: world.rules, tick: nextTick };
    const decision = decide({ entity: ent, world: context, params: paramsByEntity[id] });
    const resourceKey = decision?.actionPlan?.resourceKey ?? null;
    const proposal = { id, ent, decision, resourceKey };
    proposals.push(proposal);
    if (resourceKey === null) continue;
    if (!groups.has(resourceKey)) groups.set(resourceKey, []);
    groups.get(resourceKey).push(proposal);
  }

  const collisions = [];
  const blockedBy = new Map();
  const winnerByBlocked = new Map();
  for (const [resourceKey, claimants] of groups) {
    if (claimants.length < 2) continue;
    claimants.sort((a, b) => priority(b) - priority(a) || compareIds(a.id, b.id));
    const eventId = `col_${nextTick}_${resourceKey}`;
    const blocked = claimants.slice(1).map((p) => p.id);
    collisions.push({ eventId, tick: nextTick, resourceKey, winners: [claimants[0].id], blocked });
    for (const id of blocked) {
      blockedBy.set(id, eventId);
      winnerByBlocked.set(id, { winnerId: claimants[0].id, resourceKey });
    }
  }

  const committedEvents = [];
  const decayInterval = Number(world.rules?.relationDecayInterval ?? 0);
  const cooldownTicks = Math.max(1, Number(world.rules?.resourceCooldownTicks ?? 2));
  for (const { id, ent, decision, resourceKey } of proposals) {
    const plan = decision?.actionPlan;
    const collisionId = blockedBy.get(id) ?? null;
    const blocked = collisionId !== null;
    const justification = decision?.justification;
    committedEvents.push({
      eventId: `ev_${nextTick}_${id}`, tick: nextTick, entityId: id,
      kind: blocked ? 'BLOCKED' : plan?.kind ?? 'ACT',
      target: plan?.target ?? ent.zone, resourceKey,
      outcome: blocked ? 'BLOCKED' : 'COMMITTED',
      parentEventId: collisionId ?? decision?.parentEventId ?? null,
      chosenIntent: decision?.intent ?? plan?.kind ?? 'ACT',
      triggerSource: justification?.triggerSource ?? justification?.rule ?? 'baseline_tick',
      score: Number.isFinite(justification?.score) ? justification.score : priority({ ent, decision }),
      rejected: Array.isArray(justification?.rejected) ? justification.rejected : [],
    });
    const relations = { ...(ent.state?.relations ?? {}) };
    const resourceCooldown = { ...(ent.state?.resourceCooldown ?? {}) };
    if (blocked) {
      const win = winnerByBlocked.get(id);
      relations[win.winnerId] = Number(relations[win.winnerId] ?? 0) - 4;
      resourceCooldown[win.resourceKey] = nextTick + cooldownTicks;
    }
    if (decayInterval > 0 && nextTick % decayInterval === 0) {
      for (const [otherId, value] of Object.entries(relations)) {
        if (!Number.isFinite(value)) continue;
        if (value > 0) relations[otherId] = value - 1;
        else if (value < 0) relations[otherId] = value + 1;
      }
    }
    const state = {
      ...ent.state, blockedLastTick: blocked, lastCollisionEventId: collisionId, relations, resourceCooldown,
    };
    applyAffect(state, decision?.affectDelta ?? plan?.affectDelta);
    const clock = { ...ent.clock, nextWakeup: nextTick + ent.clock.interval };
    entities = entities.set(id, { ...ent, state, clock });
    schedule(wakeBuckets, clock.nextWakeup, id);
  }

  const deltaBytes = Buffer.byteLength(JSON.stringify({ tick: nextTick, activeIds, committedEvents, collisions }), 'utf8');
  const metrics = { visitedCount: activeIds.length, copiedCount: activeIds.length, deltaBytes };
  const eventLog = [...world.eventLog, ...committedEvents];
  const nextWorld = { ...world, tick: nextTick, entities, coldStore, wakeBuckets, eventLog };
  return { ok: true, world: nextWorld, committedEvents, collisions, metrics };
}

export function applyPlayerIntervention(world, { kind, targetEntityId, resourceKey = null, reason = '' } = {}) {
  if (!Number.isFinite(world.playerActionBudget) || world.playerActionBudget <= 0) {
    return { ok: false, code: 'PLAYER_BUDGET_EXHAUSTED' };
  }
  if (kind !== 'VOUCH' && kind !== 'CHALLENGE') return { ok: false, code: 'INVALID_INTERVENTION_KIND' };
  const target = world.entities.get(targetEntityId);
  if (!target) return { ok: false, code: 'ENTITY_NOT_FOUND' };
  const delta = kind === 'VOUCH' ? 6 : -6;
  let entities = world.entities;
  const targetKey = String(targetEntityId);
  for (const [id, ent] of world.entities.entries()) {
    if (id === targetKey) continue;
    const sameZone = ent.zone === target.zone;
    const contestsResource = resourceKey !== null
      && (ent.state?.preferredResource === resourceKey || ent.state?.preferredResource === undefined
        ? ent.state?.preferredResource === resourceKey
        : false);
    if (!sameZone && !contestsResource) continue;
    const relations = { ...(ent.state?.relations ?? {}) };
    relations[targetKey] = Number(relations[targetKey] ?? 0) + delta;
    entities = entities.set(id, { ...ent, state: { ...ent.state, relations } });
  }
  const record = {
    eventId: 'int_' + world.tick + '_' + kind + '_' + targetEntityId, tick: world.tick, entityId: 'player',
    kind, target: targetEntityId, resourceKey, outcome: 'APPLIED', reason,
  };
  const nextWorld = {
    ...world, entities, eventLog: [...world.eventLog, record], playerActionBudget: world.playerActionBudget - 1,
  };
  return { ok: true, world: nextWorld };
}

export function projectCausalReport(tickResult) {
  const entries = (tickResult?.committedEvents ?? []).map((e) => ({
    entityId: e.entityId, kind: e.kind, outcome: e.outcome, resourceKey: e.resourceKey,
    parentEventId: e.parentEventId, chosenIntent: e.chosenIntent, triggerSource: e.triggerSource,
    score: e.score, rejected: e.rejected,
  }));
  return { tick: tickResult?.world?.tick ?? 0, collisions: tickResult?.collisions ?? [], entries };
}

export function worldStateHash(world) {
  const entities = [];
  for (const [id, e] of world.entities.entries()) {
    entities.push([id, { zone: e.zone, lod: e.lod, clock: e.clock, state: e.state }]);
  }
  entities.sort(([a], [b]) => compareIds(a, b));
  return sha256(canon({ worldId: world.worldId, tick: world.tick, entities, eventLog: world.eventLog }));
}

export function replayDecisionLog(baseWorld, decisionLog, { ticks = 1 } = {}) {
  const lookup = new Map(decisionLog.map((d) => [`${d.tick}:${d.entityId}`, d.decision]));
  const decide = ({ entity, world }) => lookup.get(`${world.tick}:${entity.id}`);
  const stepHashes = [];
  let cur = baseWorld;
  for (let t = 1; t <= ticks; t++) {
    const result = tickWorld(cur, { decide });
    if (!result.ok) return result;
    cur = result.world;
    stepHashes.push(worldStateHash(cur));
  }
  return { ok: true, world: cur, stepHashes };
}
