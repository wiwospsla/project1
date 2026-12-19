import { ok, err, getOwn, isNat, isPlainObject } from '../core/adt.mjs';
import { step } from '../core/kernel.mjs';
import { createProposal, runArbitration } from './protocol.mjs';
import {
  createAuthorState, applySimToAuthor, computeSuspense, observeAction, proposeAuthor, applyAuthorEffects, debtOf, resentmentOf,
} from './author.mjs';
import {
  createGameState, computeLegalActions, evaluateActionFrontier, updateNpcBeliefs, visibleEventsByNpc, buildActionEvents,
} from './game.mjs';
import { createSimState, applyGameToSim } from './simulation.mjs';

export const createThreeStreamState = ({ enableThirdOrder = true } = {}) => ({
  author: createAuthorState(),
  game: createGameState(),
  sim: createSimState({ enableThirdOrder }),
});

const isStreamState = (s) => isPlainObject(s) && isPlainObject(s.author) && isPlainObject(s.game) && isPlainObject(s.sim);

// Transactional kernel application: any rejected or skipped event aborts the whole batch.
const applyEvents = (world, events) => {
  let w = world;
  const effects = [];
  for (const e of events) {
    const [next, fx] = step(w, e);
    if (next.seq === w.seq) return err('KERNEL_REJECTED', fx[0] && (fx[0].code || fx[0].reason));
    w = next;
    effects.push(...fx);
  }
  return ok({ world: w, effects });
};

const wakeQueueOf = (world) => {
  const out = [];
  for (const id of Object.keys(world.origins).sort()) {
    const o = world.origins[id];
    const obs = o.lod === 'COLD_COMPRESSED' ? o.boundaryProxy.obligations : o.obligations;
    for (const ob of obs) if (!ob.fired) out.push({ originId: id, obligationId: ob.id, dueTick: ob.dueTick, targetId: ob.targetId });
  }
  return out.sort((a, b) => a.dueTick - b.dueTick);
};

// Read-only player projection of the three streams. Only data inside the actor's own knowledge is shown.
export const projectThreeStreams = (worldState, streamState, actorId) => {
  const { author, game, sim } = streamState;
  const legal = computeLegalActions(worldState, author, game, actorId);
  const ev = evaluateActionFrontier(legal.legal, legal.actorState);
  const relations = Object.keys(author.relations)
    .sort()
    .filter((k) => k.split('|').includes(actorId))
    .map((k) => ({ withId: k.split('|').find((p) => p !== actorId) || actorId, ...author.relations[k] }));
  const open = author.foreshadows.filter((f) => !f.revealed);
  const wake = wakeQueueOf(worldState);
  return {
    authorView: {
      debt: debtOf(author, actorId),
      resentment: resentmentOf(author, actorId),
      relations,
      promises: open.map((f) => ({ id: f.id, hint: f.hint, ready: f.windowOpen })),
      unfulfilled: open.length + wake.filter((w) => w.targetId === actorId).length,
      suspense: author.suspenseScore,
    },
    gameView: {
      frontier: ev.frontier.map((e) => ({ kind: e.kind, cost: e.cost, route: e.route, vector: e.vector })),
      dominated: ev.entries.filter((e) => e.dominatedBy.length > 0).map((e) => ({ kind: e.kind, dominatedBy: e.dominatedBy })),
      unlocked: ev.entries.some((e) => e.kind === 'SHOWDOWN') ? ['SHOWDOWN'] : [],
      blocked: legal.blocked,
    },
    simView: {
      worldTick: worldState.worldTick,
      pressure: sim.pressure,
      inFlight: sim.pendingDelays
        .filter((d) => d.sourceAction.actorId === actorId)
        .map((d) => ({ id: d.id, kind: d.kind, arriveTick: d.arriveTick })),
      coldPromises: wake.filter((w) => worldState.origins[w.originId].lod === 'COLD_COMPRESSED'),
    },
  };
};

const mk = (spec) => {
  const r = createProposal(spec);
  return r.tag === 'OK' ? [r.value] : [];
};

const streamProposals = (world, kind, actorId, vector, sr) => {
  const common = { baseSeq: world.seq, readSet: ['world'], evidenceIds: [] };
  const out = [
    ...mk({
      ...common,
      id: `G-act-${world.seq}`,
      stream: 'game',
      triggerId: 'action:' + kind,
      contract: 'CONCURRENT_PROPOSAL',
      writeSet: ['turn:' + actorId],
      effects: [{ type: 'PLAYER_ACTION', kind, actorId }],
      valueVector: vector,
      idempotencyKey: `game:${actorId}:${world.seq}`,
    }),
  ];
  for (const e of sr.effects) {
    out.push(...mk({
      ...common,
      id: `S-${e.type}-${world.seq}`,
      stream: 'simulation',
      triggerId: e.type,
      contract: 'INVARIANT',
      writeSet: ['sim:' + e.type],
      effects: [e],
      valueVector: [e.deltaPressure || e.diffusion || 1],
      idempotencyKey: `sim:${e.type}:${e.delayId || e.burstFactId || world.seq}`,
    }));
  }
  return out;
};

const STREAM_KEY = Object.freeze({ author: 'author', game: 'game', simulation: 'sim' });

// Controlled ablation: only an explicit false switches a stream off. Applies to built-in and extra proposals alike.
const streamOn = (ablation, p) => !isPlainObject(ablation) || ablation[STREAM_KEY[p.stream]] !== false;

// Autonomous life clock: no player action is invented. The one kernel clock gets a real ADVANCE_TICK, then A and S propose.
export const stepAutonomousTick = (worldState, streamState, opts = {}) => {
  const o = isPlainObject(opts) ? opts : {};
  const actorId = typeof o.actorId === 'string' ? o.actorId : 'aran';
  const fail = (code, detail) => ({
    adt: err(code, detail),
    worldState,
    streamState,
    effects: [],
    views: isStreamState(streamState) && isPlainObject(worldState) && isPlainObject(worldState.origins)
      ? projectThreeStreams(worldState, streamState, actorId)
      : null,
  });
  try {
    if (!isStreamState(streamState) || !isPlainObject(worldState)) return fail('BAD_INPUT', null);
    const seq = isNat(o.seq) ? o.seq : worldState.seq + 1;
    const k = applyEvents(worldState, [{ eventId: `auto-${seq}-a`, type: 'ADVANCE_TICK', delta: 1 }]);
    if (k.tag !== 'OK') return fail(k.code, k.detail);
    const world2 = k.value.world;
    const extra = Array.isArray(o.extraProposals) ? o.extraProposals : [];
    const pool = [...proposeAuthor(world2, streamState.author), ...extra];
    const props = pool.filter((p) => !isPlainObject(p) || streamOn(o.ablation, p));
    const arb = runArbitration(props);
    if (arb.tag !== 'OK') return fail(arb.code, arb.detail);
    const accepted = arb.value.accepted;
    const a2 = applyAuthorEffects(streamState.author, accepted.filter((p) => p.stream === 'author').flatMap((p) => p.effects));
    const after = computeLegalActions(world2, a2, streamState.game, actorId);
    const suspense = computeSuspense(after.legal.filter((a) => a.kind !== 'WAIT').length);
    const nextStream = { author: { ...a2, suspenseScore: suspense.score }, game: streamState.game, sim: streamState.sim };
    const info = { seq: world2.seq, accepted: accepted.map((p) => p.id), choiceGroups: arb.value.groups, suspense };
    const effects = [...k.value.effects, ...accepted.flatMap((p) => p.effects)];
    return { adt: ok(info), worldState: world2, streamState: nextStream, effects, views: projectThreeStreams(world2, nextStream, actorId) };
  } catch (e) {
    return fail('INTERNAL_ERROR', String((e && e.message) || e));
  }
};

// One pure step: G (legal + counter) -> kernel -> S (delay + light cone + third-order) -> A -> arbitration -> views.
export const stepThreeStreams = (worldState, streamState, playerAction, opts = {}) => {
  if (playerAction === null) return stepAutonomousTick(worldState, streamState, opts);
  const fail = (code, detail) => ({
    adt: err(code, detail),
    worldState,
    streamState,
    effects: [],
    views: isStreamState(streamState) && isPlainObject(worldState) && isPlainObject(worldState.origins)
      ? projectThreeStreams(worldState, streamState, getOwn(playerAction || {}, 'actorId', 'aran'))
      : null,
  });
  try {
    if (!isStreamState(streamState) || !isPlainObject(worldState) || !isPlainObject(playerAction)) return fail('BAD_INPUT', null);
    const actorId = typeof playerAction.actorId === 'string' ? playerAction.actorId : 'aran';
    const kind = playerAction.kind;
    const seq = isNat(opts.seq) ? opts.seq : worldState.seq + 1;
    const legal = computeLegalActions(worldState, streamState.author, streamState.game, actorId);
    const chosen = legal.legal.find((a) => a.kind === kind);
    if (!chosen) {
      const b = legal.blocked.find((x) => x.kind === kind);
      return fail('ILLEGAL_ACTION', b ? b.blockedReason : 'UNKNOWN_ACTION');
    }
    const frontier = evaluateActionFrontier(legal.legal, legal.actorState);
    const vector = frontier.entries.find((e) => e.kind === kind).vector;
    const built = buildActionEvents(kind, seq, actorId, chosen.claimCost);
    const k1 = applyEvents(worldState, built.events);
    if (k1.tag !== 'OK') return fail(k1.code, k1.detail);
    const sr = applyGameToSim(k1.value.world, streamState.sim, { kind, actorId, x: 2, factId: built.factId });
    const k2 = applyEvents(k1.value.world, sr.worldEvents);
    if (k2.tag !== 'OK') return fail(k2.code, k2.detail);
    const world2 = k2.value.world;
    const history = [...streamState.game.history, { seq, tick: world2.worldTick, actorId, kind, factId: built.factId }];
    const game2 = updateNpcBeliefs({ ...streamState.game, history }, visibleEventsByNpc(world2, { history }, actorId));
    const leakFactId = kind === 'SECRET_AID' ? 'leak-' + built.factId : null;
    const a1 = observeAction(streamState.author, { kind, actorId, leakFactId });
    const a2 = applySimToAuthor(a1, {
      undercurrentArrived: sr.undercurrentArrived,
      jointBurst: sr.jointBurst,
      burstFactId: sr.burstFactId,
      actorId,
    });
    const extra = Array.isArray(opts.extraProposals) ? opts.extraProposals : [];
    const pool = [...proposeAuthor(world2, a2), ...streamProposals(world2, kind, actorId, vector, sr), ...extra];
    const props = pool.filter((p) => !isPlainObject(p) || streamOn(opts.ablation, p));
    const arb = runArbitration(props);
    if (arb.tag !== 'OK') return fail(arb.code, arb.detail);
    const accepted = arb.value.accepted;
    const a3 = applyAuthorEffects(a2, accepted.filter((p) => p.stream === 'author').flatMap((p) => p.effects));
    const after = computeLegalActions(world2, a3, game2, actorId);
    const suspense = computeSuspense(after.legal.filter((a) => a.kind !== 'WAIT').length);
    const nextStream = { author: { ...a3, suspenseScore: suspense.score }, game: game2, sim: sr.simState };
    const effects = [...k1.value.effects, ...k2.value.effects, ...accepted.flatMap((p) => p.effects)];
    const info = { seq: world2.seq, accepted: accepted.map((p) => p.id), choiceGroups: arb.value.groups, suspense };
    return {
      adt: ok(info),
      worldState: world2,
      streamState: nextStream,
      effects,
      views: projectThreeStreams(world2, nextStream, actorId),
    };
  } catch (e) {
    return fail('INTERNAL_ERROR', String((e && e.message) || e));
  }
};

