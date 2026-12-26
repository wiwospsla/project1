import { createHash } from 'node:crypto';

const ROUTE_SCOPES = ['task', 'event', 'stream', 'default'];
const STREAMS = ['story', 'event', 'task'];

function lookup(map, id) {
  return Object.hasOwn(map, id) ? map[id] : null;
}

function compareIds(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function freezeState(state) {
  for (const node of Object.values(state.hotNodes)) Object.freeze(node);
  for (const scope of ROUTE_SCOPES) {
    for (const route of Object.values(state.routes[scope])) Object.freeze(route);
    Object.freeze(state.routes[scope]);
  }
  for (const delta of state.pendingDeltas) Object.freeze(delta);
  for (const bubble of state.bubbles) Object.freeze(bubble);

  Object.freeze(state.hotNodes);
  Object.freeze(state.wakeMap);
  Object.freeze(state.routes);
  Object.freeze(state.pendingDeltas);
  Object.freeze(state.groupLocks);
  Object.freeze(state.bubbles);
  Object.freeze(state.metrics);
  return Object.freeze(state);
}

export function createEmergenceState({ maxHotNodes = 64, bubbleCap = 128, pMax = 1000, coldCount = 0 } = {}) {
  if (!Number.isSafeInteger(maxHotNodes) || maxHotNodes < 0) throw new RangeError('Invalid maxHotNodes');
  if (!Number.isSafeInteger(bubbleCap) || bubbleCap < 0) throw new RangeError('Invalid bubbleCap');
  if (!Number.isSafeInteger(pMax) || pMax < 0) throw new RangeError('Invalid pMax');
  if (!Number.isSafeInteger(coldCount) || coldCount < 0) throw new RangeError('Invalid coldCount');

  return freezeState({
    tick: 0,
    rev: 0,
    maxHotNodes,
    bubbleCap,
    pMax,
    coldCount,
    hotNodes: {},
    wakeMap: {},
    routes: { task: {}, event: {}, stream: {}, default: {} },
    pendingDeltas: [],
    groupLocks: {},
    bubbles: [],
    nextBubbleId: 1,
    metrics: { coldNodesVisited: 0, heapSize: 0, totalPopped: 0 },
  });
}

function computeNodePotential(node, tick, pMax) {
  const v = node.rate - node.decay;
  const dt = Math.max(0, tick - node.lastTick);
  return Math.max(0, Math.min(pMax, node.p + v * dt));
}

function computeWakeTick(node, tick, pMax) {
  const curP = computeNodePotential(node, tick, pMax);
  const v = node.rate - node.decay;
  if (curP >= node.threshold) return Math.max(tick, node.cooldownUntil);
  if (v <= 0) return null;
  return Math.max(tick + Math.ceil((node.threshold - curP) / v), node.cooldownUntil);
}

function writeEntry(map, id, value) {
  Object.defineProperty(map, id, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function scheduleNode(state, node) {
  const wakeTick = computeWakeTick(node, state.tick, state.pMax);
  if (wakeTick === null) delete state.wakeMap[node.id];
  else writeEntry(state.wakeMap, node.id, wakeTick);
}

function copyField(state) {
  return {
    ...state,
    hotNodes: { ...state.hotNodes },
    wakeMap: { ...state.wakeMap },
    metrics: { ...state.metrics },
  };
}

function updateHeapSize(state) {
  state.metrics.heapSize = Object.keys(state.wakeMap).length;
}

function validateId(id, name) {
  if (typeof id !== 'string' || !id.length) throw new TypeError(`Invalid ${name}`);
}

function validateInteger(value, name) {
  if (!Number.isSafeInteger(value)) throw new RangeError(`Invalid ${name}`);
}

export function registerHotNode(state, def = {}) {
  const id = def.id;
  validateId(id, 'hot node id');

  if (!Object.hasOwn(state.hotNodes, id) && Object.keys(state.hotNodes).length >= state.maxHotNodes) {
    throw new RangeError('maxHotNodes exceeded');
  }

  const node = {
    id,
    stream: def.stream || 'event',
    scale: def.scale || 'micro',
    p: def.p ?? 0,
    rate: def.rate ?? 0,
    decay: def.decay ?? 0,
    threshold: def.threshold ?? 100,
    cooldownTicks: def.cooldownTicks ?? 1,
    lastTick: state.tick,
    cooldownUntil: 0,
    group: def.group || '',
    priority: def.priority ?? 0,
    label: def.label || def.id,
  };

  for (const key of ['p', 'rate', 'decay', 'threshold', 'cooldownTicks', 'priority']) {
    validateInteger(node[key], key);
  }

  const next = copyField(state);
  writeEntry(next.hotNodes, id, node);
  scheduleNode(next, node);
  updateHeapSize(next);
  next.rev++;
  return freezeState(next);
}

function applyPotential(state, { id, deltaP = 0, deltaRate = 0, setRate = null }) {
  const node = lookup(state.hotNodes, id);
  if (!node) return;

  validateInteger(deltaP, 'deltaP');
  validateInteger(deltaRate, 'deltaRate');

  const p = computeNodePotential(node, state.tick, state.pMax);
  const nextP = Math.max(0, Math.min(state.pMax, p + deltaP));
  const nextRate = setRate !== null && Number.isFinite(setRate)
    ? Math.max(0, setRate)
    : Math.max(0, node.rate + deltaRate);

  validateInteger(nextRate, 'rate');

  const updated = { ...node, p: nextP, rate: nextRate, lastTick: state.tick };
  writeEntry(state.hotNodes, id, updated);
  scheduleNode(state, updated);
  state.rev++;
}

export function injectPotential(state, { id, deltaP = 0, deltaRate = 0, setRate = null } = {}) {
  if (!Object.hasOwn(state.hotNodes, id)) return state;

  const next = copyField(state);
  applyPotential(next, { id, deltaP, deltaRate, setRate });
  updateHeapSize(next);
  return freezeState(next);
}

export function setChannelRoute(state, { scope = 'event', id = '*', targetId, deltaP = 20, deltaRate = 0 } = {}) {
  if (!ROUTE_SCOPES.includes(scope)) throw new RangeError('Invalid route scope');
  validateId(id, 'route id');
  validateId(targetId, 'route targetId');
  validateInteger(deltaP, 'deltaP');
  validateInteger(deltaRate, 'deltaRate');

  const routes = {
    ...state.routes,
    [scope]: {
      ...state.routes[scope],
      [id]: { targetId, deltaP, deltaRate },
    },
  };

  return freezeState({ ...state, routes, rev: state.rev + 1 });
}

function resolveRoute(routes, node) {
  return lookup(routes.task, node.id)
    || lookup(routes.event, node.id)
    || lookup(routes.stream, node.stream)
    || lookup(routes.default, '*')
    || null;
}

function earliestEventTick(state) {
  let earliest = Infinity;
  for (const wakeTick of Object.values(state.wakeMap)) {
    if (wakeTick < earliest) earliest = wakeTick;
  }
  for (const delta of state.pendingDeltas) {
    if (delta.applyTick < earliest) earliest = delta.applyTick;
  }
  return earliest;
}

function applyPendingDeltas(state) {
  const remaining = [];

  for (const delta of state.pendingDeltas) {
    if (delta.applyTick <= state.tick) {
      applyPotential(state, {
        id: delta.targetId,
        deltaP: delta.deltaP,
        deltaRate: delta.deltaRate,
      });
    } else {
      remaining.push(delta);
    }
  }

  state.pendingDeltas = remaining;
}

function collectCandidates(state) {
  return Object.keys(state.wakeMap)
    .filter((id) => state.wakeMap[id] === state.tick)
    .sort((a, b) => {
      const priority = state.hotNodes[b].priority - state.hotNodes[a].priority;
      return priority || compareIds(a, b);
    });
}

function popNode(state, node, curP) {
  const tick = state.tick;
  const remP = Math.max(0, curP - node.threshold);
  const cooldownUntil = tick + Math.max(1, node.cooldownTicks);

  if (node.group) writeEntry(state.groupLocks, node.group, tick);

  const route = resolveRoute(state.routes, node);
  if (route && Object.hasOwn(state.hotNodes, route.targetId)) {
    state.pendingDeltas.push({
      applyTick: tick + 1,
      targetId: route.targetId,
      deltaP: route.deltaP,
      deltaRate: route.deltaRate,
    });
  }

  state.bubbles.push({
    id: 'b_' + state.nextBubbleId++,
    sourceId: node.id,
    stream: node.stream,
    scale: node.scale,
    tick,
    pAtPop: curP,
    targetId: route ? route.targetId : '',
  });

  while (state.bubbles.length > state.bubbleCap) state.bubbles.shift();
  state.metrics.totalPopped++;

  const updated = { ...node, p: remP, lastTick: tick, cooldownUntil };
  writeEntry(state.hotNodes, node.id, updated);
  scheduleNode(state, updated);
}

function processCandidates(state) {
  for (const id of collectCandidates(state)) {
    const node = state.hotNodes[id];

    if (node.group && lookup(state.groupLocks, node.group) === state.tick) {
      // Preserve the losing node's potential and retry after the mutex expires.
      writeEntry(state.wakeMap, id, state.tick + 1);
      continue;
    }

    const curP = computeNodePotential(node, state.tick, state.pMax);
    if (curP >= node.threshold && state.tick >= node.cooldownUntil) {
      popNode(state, node, curP);
    } else {
      scheduleNode(state, node);
    }
  }
}

export function stepEmergenceToTick(state, targetTick) {
  if (targetTick <= state.tick) return state;
  validateInteger(targetTick, 'targetTick');

  let earliest = earliestEventTick(state);
  if (earliest > targetTick) {
    return Object.freeze({ ...state, tick: targetTick, rev: state.rev + 1 });
  }

  const next = {
    ...copyField(state),
    pendingDeltas: [...state.pendingDeltas],
    groupLocks: { ...state.groupLocks },
    bubbles: [...state.bubbles],
    rev: state.rev + 1,
  };

  while (earliest <= targetTick) {
    next.tick = earliest;
    applyPendingDeltas(next);
    processCandidates(next);
    updateHeapSize(next);
    earliest = earliestEventTick(next);
  }

  next.tick = targetTick;
  return freezeState(next);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);

  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }

  const entries = Object.keys(value)
    .sort(compareIds)
    .map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key]));

  return '{' + entries.join(',') + '}';
}

export function computeEmergenceHash(state) {
  const payload = {
    tick: state.tick,
    hotNodes: state.hotNodes,
    wakeMap: state.wakeMap,
    routes: state.routes,
    pendingDeltas: state.pendingDeltas,
    bubbles: state.bubbles,
    totalPopped: state.metrics.totalPopped,
  };

  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export function projectBubbleLanes(state, { focusId = '' } = {}) {
  const focusNode = lookup(state.hotNodes, focusId);
  const focusRoute = focusNode ? resolveRoute(state.routes, focusNode) : null;
  const nodes = Object.values(state.hotNodes).sort((a, b) => compareIds(a.id, b.id));

  return {
    tick: state.tick,
    rev: state.rev,
    metrics: state.metrics,
    streams: STREAMS.map((name) => ({
      name,
      nodes: nodes
        .filter((node) => node.stream === name)
        .map((node) => ({
          id: node.id,
          label: node.label,
          scale: node.scale,
          p: computeNodePotential(node, state.tick, state.pMax),
          rate: node.rate,
          decay: node.decay,
          threshold: node.threshold,
          targetId: resolveRoute(state.routes, node)?.targetId || '',
        })),
    })),
    bubbles: state.bubbles.slice(-24),
    focus: focusNode
      ? {
          id: focusNode.id,
          stream: focusNode.stream,
          targetId: focusRoute?.targetId || '',
          route: focusRoute,
        }
      : null,
  };
}

export function createDefaultWindblumeEmergence() {
  let state = createEmergenceState({ coldCount: 100000 });

  const generators = [
    {
      id: 'plaza_gathering', label: '广场聚气', stream: 'event', scale: 'micro',
      p: 68, rate: 13, decay: 2, threshold: 100, cooldownTicks: 3,
    },
    {
      id: 'poetry_wave', label: '诗签风潮', stream: 'event', scale: 'macro',
      p: 42, rate: 5, decay: 2, threshold: 120, cooldownTicks: 6,
      group: 'festival_stage', priority: 3,
    },
    {
      id: 'winds_witness', label: '众风见证', stream: 'story', scale: 'macro',
      p: 28, rate: 3, decay: 2, threshold: 150, cooldownTicks: 12,
      group: 'festival_story', priority: 5,
    },
    {
      id: 'stall_ripples', label: '摊位微澜', stream: 'event', scale: 'micro',
      p: 54, rate: 11, decay: 2, threshold: 90, cooldownTicks: 3,
    },
    {
      id: 'flower_fragrance', label: '花香流传', stream: 'event', scale: 'macro',
      p: 36, rate: 6, decay: 3, threshold: 115, cooldownTicks: 5,
      group: 'festival_stage', priority: 2,
    },
    {
      id: 'dusk_delivery', label: '暮色递送', stream: 'task', scale: 'macro',
      p: 18, rate: 3, decay: 2, threshold: 125, cooldownTicks: 9,
      group: 'courier', priority: 3,
    },
    {
      id: 'anonymous_whisper', label: '匿名风声', stream: 'story', scale: 'micro',
      p: 61, rate: 8, decay: 2, threshold: 95, cooldownTicks: 4,
    },
    {
      id: 'private_letter', label: '私笺悬念', stream: 'task', scale: 'micro',
      p: 24, rate: 4, decay: 3, threshold: 100, cooldownTicks: 7,
      group: 'courier', priority: 2,
    },
    {
      id: 'fountain_melody', label: '喷泉琴音', stream: 'event', scale: 'micro',
      p: 47, rate: 9, decay: 2, threshold: 105, cooldownTicks: 4,
    },
    {
      id: 'windmill_ribbons', label: '风车彩带', stream: 'task', scale: 'micro',
      p: 32, rate: 7, decay: 2, threshold: 95, cooldownTicks: 5,
    },
    {
      id: 'dandelion_wish', label: '蒲公英心愿', stream: 'story', scale: 'micro',
      p: 45, rate: 6, decay: 2, threshold: 110, cooldownTicks: 6,
    },
    {
      id: 'evening_chorus', label: '晚钟合唱', stream: 'story', scale: 'macro',
      p: 12, rate: 4, decay: 2, threshold: 160, cooldownTicks: 14,
      group: 'festival_story', priority: 4,
    },
  ];

  for (const generator of generators) {
    state = registerHotNode(state, generator);
  }

  const channels = [
    ['event', 'plaza_gathering', 'poetry_wave', 42],
    ['event', 'poetry_wave', 'winds_witness', 56],
    ['event', 'stall_ripples', 'flower_fragrance', 38],
    ['event', 'flower_fragrance', 'dusk_delivery', 48],
    ['event', 'anonymous_whisper', 'private_letter', 44],
    ['event', 'fountain_melody', 'plaza_gathering', 24],
    ['task', 'windmill_ribbons', 'stall_ripples', 26],
    ['task', 'private_letter', 'dandelion_wish', 32],
    ['task', 'dusk_delivery', 'evening_chorus', 38],
    ['event', 'dandelion_wish', 'winds_witness', 30],
    ['event', 'winds_witness', 'evening_chorus', 46],
    ['event', 'evening_chorus', 'fountain_melody', 18],
  ];

  for (const [scope, id, targetId, deltaP] of channels) {
    state = setChannelRoute(state, { scope, id, targetId, deltaP });
  }

  return state;
}

// ---- Phase C: route cross-layer prediction residuals into wake potential. Only residual >= threshold wakes anything. ----
export function routeResidualToWake(state, residuals = [], { threshold = 14, fallbackNodeIds = [] } = {}) {
  const list = Array.isArray(residuals) ? residuals : [];
  const thr = Number(threshold) > 0 ? Number(threshold) : 14;
  const peak = new Map();
  for (const r of list) {
    const id = typeof r?.nodeId === 'string' && r.nodeId.length ? r.nodeId : '*';
    const val = Number(r?.residual);
    if (Number.isFinite(val)) peak.set(id, Math.max(peak.get(id) ?? 0, val));
  }
  const hotIds = [...peak.keys()].filter((id) => peak.get(id) >= thr).sort(compareIds);
  const targets = new Map();
  for (const id of hotIds) {
    const direct = id !== '*' && Object.hasOwn(state.hotNodes, id);
    const ids = direct ? [id] : (Array.isArray(fallbackNodeIds) ? fallbackNodeIds : []);
    for (const t of ids) if (Object.hasOwn(state.hotNodes, t)) targets.set(t, Math.max(targets.get(t) ?? 0, peak.get(id)));
  }
  let next = state;
  const wokenNodeIds = [...targets.keys()].sort(compareIds);
  for (const id of wokenNodeIds) {
    const node = state.hotNodes[id];
    const need = node.threshold - computeNodePotential(node, state.tick, state.pMax);
    const deltaP = Math.max(Math.round(targets.get(id) * 4), Math.ceil(need), 1);
    next = injectPotential(next, { id, deltaP });
  }
  const universe = new Set([...peak.keys(), ...Object.keys(state.hotNodes)]);
  universe.delete('*');
  const awake = new Set([...hotIds, ...wokenNodeIds]);
  const total = universe.size;
  const skippedCount = [...universe].filter((id) => !awake.has(id)).length;
  const coldSkipRate = total ? Math.round((skippedCount / total) * 10000) / 10000 : 1;
  return { ok: true, state: next, wokenNodeIds, skippedCount, coldSkipRate };
}