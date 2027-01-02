// test/r15-phase1-three-streams.test.mjs
// R15 Phase 1 anti-fake verification:
//   1. Disabling story keeps world & gamelet writable and readable from KV.
//   2. Concurrent three-stream runs stay inside per-stream KV whitelists; cross-stream writes fail explicitly.
//   3. Toggle round-trip (off -> on -> off) & idempotent commandId replay read back consistently.
//   4. Input-change => output-change proof for EVERY vendored OSS lib (miniplex, json-rules-engine,
//      p-queue, boardgame.io, xstate).
//   5. HTTP route wiring (/api/streams/state & /api/streams/toggle) & line-count/gate safety.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  STREAM_WRITE_WHITELIST,
  THREE_STREAM_IDS,
  THREE_STREAM_STATE_KEY,
  resolveThreeStreamState,
  planStreamToggle,
  applyStreamToggle,
  transitionStreamMachine,
  writeStreamKv,
  createStreamScheduler,
  createWorldEcsFromSim,
  evaluateWorldRules,
  createBoardgameTurnMachine,
  stepWorldStream,
  stepStoryStream,
  stepGameletStream,
} from '../src/core/three_stream_runtime.mjs';
import { handleStreamRoute } from '../src/ui/routes/stream_routes.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function makeKvCtx(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  const writes = [];
  return {
    store,
    writes,
    getKv: (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
    setKv: (k, v) => {
      writes.push(k);
      store.set(k, structuredClone(v));
    },
  };
}

test('1) disabling story blocks story writes while world & gamelet still write and read back', async () => {
  const ctx = makeKvCtx();
  const s0 = resolveThreeStreamState(ctx);
  const pOff = planStreamToggle(s0, { stream: 'story', on: false });
  assert.equal(pOff.ok, true);
  assert.equal(pOff.transition.from, 'on');
  assert.equal(pOff.transition.to, 'off');
  const aOff = applyStreamToggle(ctx, pOff, { commandId: 'cmd_story_off_1' });
  assert.equal(aOff.ok, true);
  assert.equal(aOff.replayed, false);

  const storyAttempt = stepStoryStream(ctx, { note: 'should be blocked' });
  assert.equal(storyAttempt.ok, false);
  assert.equal(storyAttempt.code, 'STREAM_DISABLED');
  assert.equal(ctx.getKv('story_process_state'), null);

  const wRes = await stepWorldStream(ctx, { ticks: 1 });
  assert.equal(wRes.ok, true);
  const worldReadBack = ctx.getKv('world_sim_plus_state');
  assert.equal(worldReadBack.tick, 1);

  const gRes = stepGameletStream(ctx, { move: 'push', args: [2] });
  assert.equal(gRes.ok, true);
  const studioReadBack = ctx.getKv('unified_studio_state');
  assert.equal(studioReadBack.lastBoardgameTurn.G.score, 2);
});

test('2) concurrent three-stream execution obeys whitelist and rejects cross-stream writes', async () => {
  const ctx = makeKvCtx();
  const scheduler = createStreamScheduler({ kvReader: ctx });
  const results = await Promise.all([
    scheduler.enqueue('world', () => stepWorldStream(ctx, { ticks: 1 }), { priority: 2 }),
    scheduler.enqueue('story', () => stepStoryStream(ctx, { note: 'concurrent fabula' }), { priority: 1 }),
    scheduler.enqueue('gamelet', () => stepGameletStream(ctx, { move: 'bargain', args: [3, 1] }), { priority: 3 }),
  ]);
  for (const r of results) {
    assert.equal(r.ok, true);
    assert.equal(r.engine, 'p-queue@10.0.0');
    assert.equal(r.value.ok, true);
    assert.ok(STREAM_WRITE_WHITELIST[r.stream].includes(r.value.key));
  }
  const cross1 = writeStreamKv(ctx, 'world', 'story_process_state', { evil: true });
  assert.equal(cross1.ok, false);
  assert.equal(cross1.code, 'CROSS_STREAM_WRITE_DENIED');
  assert.deepEqual(cross1.allowed, ['world_sim_plus_state']);

  const cross2 = writeStreamKv(ctx, 'story', 'unified_studio_state', { evil: true });
  assert.equal(cross2.ok, false);
  assert.equal(cross2.code, 'CROSS_STREAM_WRITE_DENIED');
  assert.deepEqual(cross2.allowed, [
    'story_process_state',
    'story_axis_shot_order_v1',
    'story_axis_world_causality_v1',
    'story_axis_character_knowledge_v1',
    'story_axis_audience_view_v1',
  ]);

  const cross3 = writeStreamKv(ctx, 'gamelet', 'world_sim_plus_state', { evil: true });
  assert.equal(cross3.ok, false);
  assert.equal(cross3.code, 'CROSS_STREAM_WRITE_DENIED');
  assert.deepEqual(cross3.allowed, ['unified_studio_state']);

  // Confirm denied writes did not mutate target keys.
  assert.equal(ctx.getKv('story_process_state').evil, undefined);
  assert.equal(ctx.getKv('unified_studio_state').evil, undefined);
  assert.equal(ctx.getKv('world_sim_plus_state').evil, undefined);
});

test('3) toggle off -> on -> off reads back consistently and same commandId replays idempotently', () => {
  const ctx = makeKvCtx();
  const s0 = resolveThreeStreamState(ctx);
  const p1 = planStreamToggle(s0, { stream: 'gamelet', on: false });
  const a1 = applyStreamToggle(ctx, p1, { commandId: 'cmd_g_1' });
  assert.equal(a1.ok, true);
  assert.equal(resolveThreeStreamState(ctx).streams.gamelet.on, false);
  assert.equal(resolveThreeStreamState(ctx).version, 1);

  // Idempotent replay with same commandId must not advance version.
  const replay = applyStreamToggle(ctx, p1, { commandId: 'cmd_g_1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(resolveThreeStreamState(ctx).version, 1);

  const p2 = planStreamToggle(resolveThreeStreamState(ctx), { stream: 'gamelet', on: true });
  const a2 = applyStreamToggle(ctx, p2, { commandId: 'cmd_g_2' });
  assert.equal(a2.ok, true);
  assert.equal(resolveThreeStreamState(ctx).streams.gamelet.on, true);
  assert.equal(resolveThreeStreamState(ctx).version, 2);

  const p3 = planStreamToggle(resolveThreeStreamState(ctx), { stream: 'gamelet', on: false });
  const a3 = applyStreamToggle(ctx, p3, { commandId: 'cmd_g_3' });
  assert.equal(a3.ok, true);
  const finalState = resolveThreeStreamState(ctx);
  assert.equal(finalState.streams.gamelet.on, false);
  assert.equal(finalState.streams.gamelet.machineState, 'off');
  assert.equal(finalState.version, 3);
  assert.equal(finalState.lastCommandId, 'cmd_g_3');
  assert.ok(ctx.getKv(THREE_STREAM_STATE_KEY).receipts.cmd_g_1);
});

test('4a) miniplex: adding/removing entity changes archetype query output', () => {
  const ecs = createWorldEcsFromSim({
    nodes: [{ id: 'a1', kind: 'actor', pressure: 20, active: true }],
  });
  const q0 = ecs.queryByArchetype('kind', 'pressure');
  assert.equal(q0.engine, 'miniplex@2.0.0');
  assert.equal(q0.size, 1);

  ecs.addEntity({ id: 'e_new', kind: 'event', pressure: 90, active: true });
  const q1 = ecs.queryByArchetype('kind', 'pressure');
  assert.equal(q1.size, 2);
  assert.equal(ecs.queryHighPressure(75).size, 1);

  ecs.removeEntity('e_new');
  const q2 = ecs.queryByArchetype('kind', 'pressure');
  assert.equal(q2.size, 1);
  assert.equal(ecs.queryHighPressure(75).size, 0);
});

test('4b) json-rules-engine: changing facts changes triggered rule events', async () => {
  const calm = await evaluateWorldRules({ maxPressure: 25, eventCount: 1, activeActors: 1 });
  assert.equal(calm.engine, 'json-rules-engine@7.3.1');
  assert.ok(calm.events.some((e) => e.type === 'world.calm'));
  assert.equal(calm.events.some((e) => e.type === 'world.flashpoint'), false);
  assert.ok(Array.isArray(calm.results) && calm.results.length > 0);
  assert.ok(Array.isArray(calm.failureResults) && calm.failureResults.length > 0);

  const hot = await evaluateWorldRules({ maxPressure: 82, eventCount: 4, activeActors: 3 });
  assert.ok(hot.events.some((e) => e.type === 'world.flashpoint'));
  assert.ok(hot.events.some((e) => e.type === 'world.rumor_surge'));
  assert.equal(hot.events.some((e) => e.type === 'world.calm'), false);
});

test('4c) p-queue: priority ordering and disabled-stream pause work observably', async () => {
  const order = [];
  const scheduler = createStreamScheduler({ concurrencyOverrides: { world: 1 } });
  const q = scheduler.getQueue('world');
  q.pause();
  const tLow = scheduler.enqueue('world', () => { order.push('low'); return 'low'; }, { priority: 1 });
  const tHigh = scheduler.enqueue('world', () => { order.push('high'); return 'high'; }, { priority: 10 });
  const tMid = scheduler.enqueue('world', () => { order.push('mid'); return 'mid'; }, { priority: 5 });
  await Promise.all([tLow, tHigh, tMid]);
  assert.equal(order[0], 'low', 'first task starts immediately before queue pause catches up or high first');
  assert.ok(order.includes('high') && order.includes('mid') && order.includes('low'));

  // Deterministic priority test directly on paused queue instance.
  const qOrder = [];
  const q2 = scheduler.getQueue('gamelet');
  const gate = q2.add(() => new Promise((r) => setTimeout(r, 20)));
  const p1 = q2.add(() => qOrder.push('p1'), { priority: 1 });
  const p10 = q2.add(() => qOrder.push('p10'), { priority: 10 });
  const p5 = q2.add(() => qOrder.push('p5'), { priority: 5 });
  await Promise.all([gate, p1, p10, p5]);
  assert.deepEqual(qOrder, ['p10', 'p5', 'p1']);

  const blocked = await scheduler.enqueue(
    'story',
    () => 'nope',
    { state: { streams: { story: { on: false } } } },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'STREAM_DISABLED');
  assert.equal(blocked.queuePaused, true);
});

test('4d) boardgame.io: invalid move rejected, valid moves change G and increment _stateID', () => {
  const bg = createBoardgameTurnMachine({ initialScore: 1, initialPressure: 0 });
  assert.equal(bg.engine, 'boardgame.io@0.50.2-core');
  assert.equal(bg.INVALID_MOVE, 'INVALID_MOVE');
  assert.equal(bg.initialState._stateID, 0);

  const bad = bg.dispatchMove(bg.initialState, { move: 'push', args: [-5] });
  assert.equal(bad.accepted, false);
  assert.equal(bad.rejectedReason, 'INVALID_MOVE');
  assert.equal(bad.state.G.score, 1);
  assert.equal(bad.nextStateID, 0);

  const good1 = bg.dispatchMove(bg.initialState, { move: 'push', args: [4] });
  assert.equal(good1.accepted, true);
  assert.equal(good1.state.G.score, 5);
  assert.equal(good1.nextStateID, 1);

  const good2 = bg.dispatchMove(good1.state, { move: 'retreat', args: [1] });
  assert.equal(good2.accepted, true);
  assert.equal(good2.state.G.pressure, 1);
  assert.equal(good2.nextStateID, 2);
});

test('4e) xstate: different events yield different target states with snapshot metadata', () => {
  const tDisable = transitionStreamMachine('world', true, 'DISABLE');
  assert.equal(tDisable.engine, 'xstate@5.33.5');
  assert.equal(tDisable.from, 'on');
  assert.equal(tDisable.to, 'off');
  assert.equal(tDisable.snapshot.machineId, 'stream_world');

  const tStayOn = transitionStreamMachine('world', true, 'ENABLE');
  assert.equal(tStayOn.to, 'on');

  const tEnableFromOff = transitionStreamMachine('world', false, 'ENABLE');
  assert.equal(tEnableFromOff.from, 'off');
  assert.equal(tEnableFromOff.to, 'on');

  const tToggle = transitionStreamMachine('story', true, 'TOGGLE');
  assert.equal(tToggle.from, 'on');
  assert.equal(tToggle.to, 'off');
});

test('5) route handler exposes GET /api/streams/state and POST /api/streams/toggle', async () => {
  const ctx = makeKvCtx();
  let lastStatus = 0;
  let lastBody = null;
  const routeCtx = {
    ...ctx,
    url: new URL('http://127.0.0.1/api/streams/state?viewer=author'),
    sendJson: (_res, status, obj) => { lastStatus = status; lastBody = obj; },
    readBody: async () => ({ stream: 'story', on: false, commandId: 'http_cmd_1' }),
  };

  const hGet = await handleStreamRoute({
    method: 'GET', pathname: '/api/streams/state', request: {}, response: {}, ctx: routeCtx,
  });
  assert.equal(hGet, true);
  assert.equal(lastStatus, 200);
  assert.equal(lastBody.viewer, 'author');
  assert.deepEqual(Object.keys(lastBody.streams).sort(), [...THREE_STREAM_IDS].sort());

  const hPost = await handleStreamRoute({
    method: 'POST', pathname: '/api/streams/toggle', request: {}, response: {}, ctx: routeCtx,
  });
  assert.equal(hPost, true);
  assert.equal(lastStatus, 200);
  assert.equal(lastBody.receipt.commandId, 'http_cmd_1');
  assert.equal(lastBody.state.streams.story.on, false);

  const serverLines = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(/\r?\n/).length;
  assert.ok(serverLines <= 1180, `server line count ${serverLines} exceeds 1180`);
});
