// src/core/three_stream_runtime.mjs
// R15 Phase 1: Independent toggle, strict KV write whitelist, and real OSS-backed
// runtimes for the three streams (world / story / gamelet).
// Uses vendored libraries only (package.json dependencies remain {}):
//   - xstate 5.33.5 (MIT, reused from src/ui/static/vendor/xstate/xstate.esm.js)
//   - miniplex 2.0.0 (MIT, src/core/vendor/miniplex)
//   - json-rules-engine 7.3.1 (ISC, src/core/vendor/json-rules-engine)
//   - p-queue 10.0.0 (MIT, src/core/vendor/p-queue)
//   - boardgame.io 0.50.2 core reducer (MIT, 2022 后未更新维护债, src/core/vendor/boardgame-io)
// Line width <= 140; imports relative or node: only.

import { createHash } from 'node:crypto';
import { createDefaultWorldSim, stepWorldSim } from './world_sim_plus.mjs';
import { createStoryProcessState } from './story_process.mjs';
import { createClocksGamelet, stepClocksGamelet } from './gamelet_engine.mjs';
import { PROVIDER_KEYS } from './module_runtime.mjs';
import * as xstate from './vendor/xstate/xstate.esm.js';
import PQueue from './vendor/p-queue/dist/index.js';
import miniplexPkg from './vendor/miniplex/dist/miniplex.cjs.js';
import jsonRulesPkg from './vendor/json-rules-engine/dist/index.js';
import boardgameInitPkg from './vendor/boardgame-io/dist/cjs/initialize-648ccd94.js';
import boardgameReducerPkg from './vendor/boardgame-io/dist/cjs/reducer-6f7cf6b0.js';
import boardgameCorePkg from './vendor/boardgame-io/dist/cjs/core.js';

const { World: MiniplexWorld } = miniplexPkg;
const { Engine: RulesEngine } = jsonRulesPkg;
const { InitializeGame } = boardgameInitPkg;
const { CreateGameReducer } = boardgameReducerPkg;
const { INVALID_MOVE } = boardgameCorePkg;

export const THREE_STREAM_IDS = Object.freeze(['world', 'story', 'gamelet']);
export const THREE_STREAM_STATE_KEY = 'three_stream_runtime_state';
export const THREE_STREAM_SCHEMA = 'p1.three_stream_state.v1';

// Strict per-stream KV write whitelist (no cross-stream writes allowed).
export const STREAM_WRITE_WHITELIST = Object.freeze({
  world: Object.freeze(['world_sim_plus_state']),
  story: Object.freeze([
    'story_process_state',
    'story_axis_shot_order_v1',
    'story_axis_world_causality_v1',
    'story_axis_character_knowledge_v1',
    'story_axis_audience_view_v1',
  ]),
  gamelet: Object.freeze(['unified_studio_state']),
});

const STREAM_CONCURRENCY = Object.freeze({ world: 2, story: 2, gamelet: 1 });
const VALID_CMD_ID = /^[A-Za-z0-9_-]{1,96}$/;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const stableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const digest = (v) => createHash('sha256').update(stableJson(v)).digest('hex');

export function isValidStreamId(stream) {
  return THREE_STREAM_IDS.includes(stream);
}

// Build an xstate 5.33.5 on/off toggle machine for a single stream.
export function createStreamToggleMachine(stream) {
  if (!isValidStreamId(stream)) throw new Error(`INVALID_STREAM:${stream}`);
  return xstate.createMachine({
    id: `stream_${stream}`,
    initial: 'on',
    states: {
      on: {
        on: {
          DISABLE: 'off',
          TOGGLE: 'off',
          ENABLE: 'on',
        },
      },
      off: {
        on: {
          ENABLE: 'on',
          TOGGLE: 'on',
          DISABLE: 'off',
        },
      },
    },
  });
}

export const STREAM_MACHINES = Object.freeze({
  world: createStreamToggleMachine('world'),
  story: createStreamToggleMachine('story'),
  gamelet: createStreamToggleMachine('gamelet'),
});

// Run a real xstate 5.33.5 transition and return both the readable state and snapshot metadata.
export function transitionStreamMachine(stream, currentOn, eventType) {
  const machine = STREAM_MACHINES[stream];
  if (!machine) return { ok: false, code: 'INVALID_STREAM', stream };
  const fromValue = currentOn ? 'on' : 'off';
  const baseSnap = xstate.getInitialSnapshot(machine);
  const currentSnap = fromValue === 'on'
    ? baseSnap
    : xstate.getNextSnapshot(machine, baseSnap, { type: 'DISABLE' });
  const nextSnap = xstate.getNextSnapshot(machine, currentSnap, { type: String(eventType || '') });
  const nextValue = String(nextSnap.value);
  return {
    ok: true,
    engine: 'xstate@5.33.5',
    stream,
    from: fromValue,
    to: nextValue,
    on: nextValue === 'on',
    eventType: String(eventType || ''),
    snapshot: {
      status: nextSnap.status,
      value: nextValue,
      machineId: machine.id,
    },
  };
}

function defaultStreamEntry(stream) {
  return {
    stream,
    on: true,
    machineState: 'on',
    machineId: STREAM_MACHINES[stream].id,
    providerKey: PROVIDER_KEYS[stream],
    whitelist: [...STREAM_WRITE_WHITELIST[stream]],
  };
}

export function createDefaultThreeStreamState() {
  return {
    schema: THREE_STREAM_SCHEMA,
    version: 0,
    engine: 'xstate@5.33.5',
    streams: {
      world: defaultStreamEntry('world'),
      story: defaultStreamEntry('story'),
      gamelet: defaultStreamEntry('gamelet'),
    },
    receipts: {},
    lastCommandId: null,
  };
}

// Resolve canonical three-stream state from KV reader (function or { getKv }).
export function resolveThreeStreamState(kvReader) {
  const getKv = typeof kvReader === 'function'
    ? kvReader
    : (typeof kvReader?.getKv === 'function' ? (k) => kvReader.getKv(k) : () => null);
  const saved = getKv(THREE_STREAM_STATE_KEY);
  const base = createDefaultThreeStreamState();
  if (!saved || typeof saved !== 'object') return base;
  const streams = {};
  for (const id of THREE_STREAM_IDS) {
    const raw = saved.streams?.[id];
    const providerDoc = getKv(PROVIDER_KEYS[id]);
    let on = raw && typeof raw.on === 'boolean' ? raw.on : true;
    if (raw === undefined && providerDoc && typeof providerDoc.enabled === 'boolean') {
      on = providerDoc.enabled;
    }
    const machineState = on ? 'on' : 'off';
    streams[id] = {
      stream: id,
      on,
      machineState,
      machineId: STREAM_MACHINES[id].id,
      providerKey: PROVIDER_KEYS[id],
      whitelist: [...STREAM_WRITE_WHITELIST[id]],
    };
  }
  return {
    schema: THREE_STREAM_SCHEMA,
    version: Number.isInteger(saved.version) ? saved.version : 0,
    engine: 'xstate@5.33.5',
    streams,
    receipts: saved.receipts && typeof saved.receipts === 'object' ? clone(saved.receipts) : {},
    lastCommandId: typeof saved.lastCommandId === 'string' ? saved.lastCommandId : null,
  };
}

// Plan a toggle using xstate transition (pure, does not write KV).
export function planStreamToggle(state, { stream, on, eventType } = {}) {
  if (!isValidStreamId(stream)) {
    return { ok: false, code: 'INVALID_STREAM', stream };
  }
  const resolved = state?.streams?.[stream] ? state : createDefaultThreeStreamState();
  const currentOn = resolved.streams[stream].on !== false;
  const desiredEvent = eventType
    ? String(eventType).toUpperCase()
    : (typeof on === 'boolean' ? (on ? 'ENABLE' : 'DISABLE') : 'TOGGLE');
  const transition = transitionStreamMachine(stream, currentOn, desiredEvent);
  if (!transition.ok) return transition;
  const planBody = {
    schema: 'p1.three_stream_plan.v1',
    stream,
    from: transition.from,
    to: transition.to,
    on: transition.on,
    eventType: desiredEvent,
    baseVersion: Number.isInteger(resolved.version) ? resolved.version : 0,
    engine: transition.engine,
    machineId: transition.snapshot.machineId,
  };
  const planId = digest(planBody);
  return {
    ok: true,
    plan: { ...planBody, planId },
    planId,
    transition,
    changed: transition.from !== transition.to,
  };
}

// Apply a planned toggle idempotently with commandId + receipt.
export function applyStreamToggle(ctx, planOrWrapper, opts = {}) {
  const plan = planOrWrapper?.plan || planOrWrapper;
  if (!plan?.planId || !isValidStreamId(plan.stream)) {
    return { ok: false, code: 'INVALID_PLAN' };
  }
  const commandId = String(opts.commandId || planOrWrapper?.commandId || plan.commandId || `toggle_${plan.planId.slice(0, 16)}`);
  if (!VALID_CMD_ID.test(commandId)) {
    return { ok: false, code: 'INVALID_COMMAND_ID', commandId };
  }
  const getKv = typeof ctx?.getKv === 'function' ? (k) => ctx.getKv(k) : () => null;
  const setKv = typeof ctx?.setKv === 'function' ? (k, v) => ctx.setKv(k, v) : null;
  if (!setKv) return { ok: false, code: 'KV_WRITER_REQUIRED' };

  const cur = resolveThreeStreamState(getKv);
  const prior = cur.receipts[commandId];
  if (prior) {
    if (prior.planId === plan.planId) {
      return { ok: true, replayed: true, receipt: clone(prior), state: cur };
    }
    return { ok: false, code: 'COMMAND_CONFLICT', commandId };
  }
  if (typeof plan.baseVersion === 'number' && plan.baseVersion !== cur.version) {
    return { ok: false, code: 'VERSION_CONFLICT', expected: plan.baseVersion, actual: cur.version };
  }
  const transition = transitionStreamMachine(plan.stream, cur.streams[plan.stream].on, plan.eventType);
  const nextVersion = cur.version + 1;
  const nextStreams = clone(cur.streams);
  nextStreams[plan.stream] = {
    ...nextStreams[plan.stream],
    on: transition.on,
    machineState: transition.to,
  };
  const receipt = {
    schema: 'p1.three_stream_receipt.v1',
    commandId,
    planId: plan.planId,
    stream: plan.stream,
    from: transition.from,
    to: transition.to,
    on: transition.on,
    version: nextVersion,
    engine: transition.engine,
    committed: true,
  };
  const nextReceipts = { ...cur.receipts, [commandId]: receipt };
  const nextState = {
    schema: THREE_STREAM_SCHEMA,
    version: nextVersion,
    engine: 'xstate@5.33.5',
    streams: nextStreams,
    receipts: nextReceipts,
    lastCommandId: commandId,
  };
  setKv(THREE_STREAM_STATE_KEY, nextState);
  // Keep legacy per-module provider enabled flag aligned.
  const pKey = PROVIDER_KEYS[plan.stream];
  const prevProvider = getKv(pKey);
  const nextProvider = prevProvider && typeof prevProvider === 'object'
    ? { ...prevProvider, enabled: transition.on }
    : { providerId: `studio.${plan.stream}`, version: '1.0.0', enabled: transition.on };
  setKv(pKey, nextProvider);

  return { ok: true, replayed: false, receipt, state: nextState };
}

// Guarded KV writer: enforces per-stream whitelist and disabled-stream check.
export function writeStreamKv(ctx, stream, key, value) {
  if (!isValidStreamId(stream)) {
    return { ok: false, code: 'INVALID_STREAM', stream, key };
  }
  const state = resolveThreeStreamState(ctx);
  if (!state.streams[stream].on) {
    return { ok: false, code: 'STREAM_DISABLED', stream, key };
  }
  const allowed = STREAM_WRITE_WHITELIST[stream];
  if (!allowed.includes(key)) {
    return {
      ok: false,
      code: 'CROSS_STREAM_WRITE_DENIED',
      stream,
      key,
      allowed: [...allowed],
    };
  }
  if (typeof ctx?.setKv !== 'function') {
    return { ok: false, code: 'KV_WRITER_REQUIRED', stream, key };
  }
  ctx.setKv(key, value);
  return { ok: true, stream, key, allowed: [...allowed] };
}

export function createStreamScopedWriter(ctx, stream) {
  return {
    stream,
    allowedKeys: STREAM_WRITE_WHITELIST[stream] || Object.freeze([]),
    setKv: (key, value) => writeStreamKv(ctx, stream, key, value),
    getKv: (key) => (typeof ctx?.getKv === 'function' ? ctx.getKv(key) : null),
  };
}

// Per-stream p-queue scheduler; disabling a stream pauses & rejects new tasks on that stream only.
export function createStreamScheduler({ kvReader = null, concurrencyOverrides = {} } = {}) {
  const queues = {};
  for (const id of THREE_STREAM_IDS) {
    const conc = Math.max(1, Number(concurrencyOverrides[id] ?? STREAM_CONCURRENCY[id] ?? 1));
    queues[id] = new PQueue({ concurrency: conc });
  }
  return {
    engine: 'p-queue@10.0.0',
    getQueue: (stream) => queues[stream] || null,
    syncWithState(state) {
      for (const id of THREE_STREAM_IDS) {
        const on = state?.streams?.[id]?.on !== false;
        if (on) queues[id].start();
        else queues[id].pause();
      }
    },
    async enqueue(stream, task, { priority = 0, state = null } = {}) {
      if (!isValidStreamId(stream)) {
        return { ok: false, code: 'INVALID_STREAM', stream };
      }
      const effectiveState = state || (kvReader ? resolveThreeStreamState(kvReader) : createDefaultThreeStreamState());
      const on = effectiveState.streams?.[stream]?.on !== false;
      if (!on) {
        queues[stream].pause();
        return { ok: false, code: 'STREAM_DISABLED', stream, queuePaused: queues[stream].isPaused };
      }
      queues[stream].start();
      const value = await queues[stream].add(task, { priority });
      return { ok: true, stream, priority, engine: 'p-queue@10.0.0', value };
    },
    stats() {
      const out = {};
      for (const id of THREE_STREAM_IDS) {
        const q = queues[id];
        out[id] = { size: q.size, pending: q.pending, isPaused: q.isPaused, concurrency: q.concurrency };
      }
      return out;
    },
    async drain(stream) {
      if (stream && queues[stream]) await queues[stream].onIdle();
      else await Promise.all(THREE_STREAM_IDS.map((id) => queues[id].onIdle()));
    },
  };
}

// World ECS wrapper powered by real miniplex 2.0.0.
export function createWorldEcsFromSim(sim = null) {
  const source = sim || createDefaultWorldSim();
  const world = new MiniplexWorld();
  const byId = new Map();
  for (const n of source.nodes || []) {
    const ent = world.add({ ...n });
    byId.set(n.id, ent);
  }
  return {
    engine: 'miniplex@2.0.0',
    world,
    addEntity(entity) {
      if (!entity?.id) throw new Error('ENTITY_ID_REQUIRED');
      const existing = byId.get(entity.id);
      if (existing) world.remove(existing);
      const ent = world.add({ ...entity });
      byId.set(entity.id, ent);
      return ent;
    },
    removeEntity(id) {
      const existing = byId.get(id);
      if (!existing) return false;
      world.remove(existing);
      byId.delete(id);
      return true;
    },
    queryByArchetype(...components) {
      const q = world.with(...components);
      return {
        engine: 'miniplex@2.0.0',
        size: q.size,
        entities: [...q.entities].map((e) => ({ ...e })),
      };
    },
    queryHighPressure(threshold = 50) {
      const q = world.with('pressure');
      const hits = [];
      for (const e of q) {
        if (Number(e.pressure) >= threshold) hits.push({ ...e });
      }
      return { engine: 'miniplex@2.0.0', threshold, size: hits.length, entities: hits };
    },
  };
}

// World rule evaluation powered by real json-rules-engine 7.3.1.
export async function evaluateWorldRules(facts = {}, customRules = null) {
  const engine = new RulesEngine();
  const rules = Array.isArray(customRules) && customRules.length > 0 ? customRules : [
    {
      name: 'flashpoint_alert',
      conditions: {
        all: [{ fact: 'maxPressure', operator: 'greaterThanInclusive', value: 75 }],
      },
      event: { type: 'world.flashpoint', params: { severity: 'high', action: 'escalate_curfew' } },
    },
    {
      name: 'calm_equilibrium',
      conditions: {
        all: [{ fact: 'maxPressure', operator: 'lessThan', value: 40 }],
      },
      event: { type: 'world.calm', params: { severity: 'low', action: 'relax_patrol' } },
    },
    {
      name: 'rumor_surge',
      conditions: {
        all: [
          { fact: 'eventCount', operator: 'greaterThanInclusive', value: 3 },
          { fact: 'activeActors', operator: 'greaterThanInclusive', value: 2 },
        ],
      },
      event: { type: 'world.rumor_surge', params: { severity: 'medium' } },
    },
  ];
  for (const r of rules) engine.addRule(r);
  const runResult = await engine.run(facts);
  return {
    engine: 'json-rules-engine@7.3.1',
    events: runResult.events.map((e) => ({ type: e.type, params: e.params || {} })),
    results: runResult.results.map((r) => ({ name: r.name, result: r.result })),
    failureResults: runResult.failureResults.map((r) => ({ name: r.name, result: r.result })),
    almanacFacts: Object.keys(facts),
  };
}

// boardgame.io 0.50.2 core reducer game definition for P1 gamelet turn/move validation.
export function createBoardgameTurnMachine({ initialScore = 0, initialPressure = 0, numPlayers = 2 } = {}) {
  const game = {
    name: 'p1_stream_gamelet',
    setup: () => ({
      score: initialScore,
      pressure: initialPressure,
      moves: [],
      turnCount: 0,
    }),
    moves: {
      push: ({ G }, delta = 1) => {
        if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0 || delta > 10) {
          return INVALID_MOVE;
        }
        G.score += delta;
        G.pressure += Math.max(0, Math.floor(delta / 2));
        G.turnCount += 1;
        G.moves.push({ kind: 'push', delta });
      },
      bargain: ({ G }, gain = 2, cost = 1) => {
        if (typeof gain !== 'number' || typeof cost !== 'number' || gain <= 0 || cost < 0) {
          return INVALID_MOVE;
        }
        G.score += gain;
        G.pressure += cost;
        G.turnCount += 1;
        G.moves.push({ kind: 'bargain', gain, cost });
      },
      retreat: ({ G }, relief = 2) => {
        if (typeof relief !== 'number' || relief <= 0) {
          return INVALID_MOVE;
        }
        G.pressure = Math.max(0, G.pressure - relief);
        G.turnCount += 1;
        G.moves.push({ kind: 'retreat', relief });
      },
    },
  };
  const reducer = CreateGameReducer({ game });
  const initialState = InitializeGame({ game, numPlayers });
  return {
    engine: 'boardgame.io@0.50.2-core',
    INVALID_MOVE,
    initialState,
    dispatchMove(bgState, { move, args = [], playerID = '0' } = {}) {
      const prevStateID = bgState._stateID;
      const action = { type: 'MAKE_MOVE', payload: { type: String(move || ''), args, playerID } };
      const nextState = reducer(bgState, action);
      const accepted = nextState !== bgState && nextState._stateID !== prevStateID;
      return {
        engine: 'boardgame.io@0.50.2-core',
        accepted,
        rejectedReason: accepted ? null : 'INVALID_MOVE',
        prevStateID,
        nextStateID: nextState._stateID,
        state: nextState,
      };
    },
  };
}

// Integrated step helpers wired to existing world / story / gamelet models + strict KV whitelist.
export async function stepWorldStream(ctx, { ticks = 1, entityPatch = null } = {}) {
  const writer = createStreamScopedWriter(ctx, 'world');
  const curSim = writer.getKv('world_sim_plus_state') || createDefaultWorldSim();
  const ecs = createWorldEcsFromSim(curSim);
  if (entityPatch?.add) ecs.addEntity(entityPatch.add);
  if (entityPatch?.removeId) ecs.removeEntity(entityPatch.removeId);
  const actorQuery = ecs.queryByArchetype('kind', 'pressure');
  const stepped = stepWorldSim(curSim, ticks);
  const maxPressure = stepped.sim.nodes.reduce((m, n) => Math.max(m, Number(n.pressure) || 0), 0);
  const eventCount = actorQuery.entities.filter((e) => e.kind === 'event').length;
  const activeActors = actorQuery.entities.filter((e) => e.kind === 'actor' && e.active !== false).length;
  const rules = await evaluateWorldRules({ maxPressure, eventCount, activeActors });
  const writeRes = writer.setKv('world_sim_plus_state', stepped.sim);
  if (!writeRes.ok) return writeRes;
  return {
    ok: true,
    stream: 'world',
    key: 'world_sim_plus_state',
    tick: stepped.sim.tick,
    flashpoints: stepped.flashpoints,
    ecs: { engine: ecs.engine, queriedSize: actorQuery.size },
    rules,
  };
}

export function stepStoryStream(ctx, { note = '', preset = 'windblume' } = {}) {
  const writer = createStreamScopedWriter(ctx, 'story');
  const curSp = writer.getKv('story_process_state') || createStoryProcessState(preset);
  const nextFabula = Array.isArray(curSp.fabula) ? [...curSp.fabula] : [];
  if (note) {
    nextFabula.push({ id: `f_${nextFabula.length + 1}`, tick: nextFabula.length, fact: String(note).slice(0, 140), public: false });
  }
  const nextSp = { ...curSp, fabula: nextFabula };
  const writeRes = writer.setKv('story_process_state', nextSp);
  if (!writeRes.ok) return writeRes;
  return {
    ok: true,
    stream: 'story',
    key: 'story_process_state',
    fabulaCount: nextFabula.length,
  };
}

export function stepGameletStream(ctx, { move = 'push', args = [2], playerID = '0' } = {}) {
  const writer = createStreamScopedWriter(ctx, 'gamelet');
  const curStudio = writer.getKv('unified_studio_state') || { activeGamelet: createClocksGamelet() };
  const active = curStudio.activeGamelet || createClocksGamelet();
  const goalClock = active.clocks?.find((c) => c.id === 'goal');
  const pressureClock = active.clocks?.find((c) => c.id === 'suspicion');
  const machine = createBoardgameTurnMachine({
    initialScore: goalClock?.filled || 0,
    initialPressure: pressureClock?.filled || 0,
  });
  const bgRes = machine.dispatchMove(machine.initialState, { move, args, playerID });
  if (!bgRes.accepted) {
    return {
      ok: false,
      code: 'INVALID_GAMELET_MOVE',
      stream: 'gamelet',
      engine: bgRes.engine,
      move,
      args,
    };
  }
  const stepped = stepClocksGamelet(active, { move: move === 'retreat' ? 'recover' : 'push' });
  const nextActive = stepped.ok ? stepped.gamelet : active;
  const nextStudio = {
    ...curStudio,
    activeGamelet: nextActive,
    lastBoardgameTurn: {
      engine: bgRes.engine,
      stateID: bgRes.nextStateID,
      G: bgRes.state.G,
    },
  };
  const writeRes = writer.setKv('unified_studio_state', nextStudio);
  if (!writeRes.ok) return writeRes;
  return {
    ok: true,
    stream: 'gamelet',
    key: 'unified_studio_state',
    boardgame: { engine: bgRes.engine, accepted: true, stateID: bgRes.nextStateID, G: bgRes.state.G },
    gameletSettled: Boolean(nextActive.settled),
  };
}
