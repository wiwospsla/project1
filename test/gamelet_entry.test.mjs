import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStudioAction, createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { runCubeRuntimeTick } from '../src/core/cube_runtime.mjs';
import { createWitsDuelGamelet, stepWitsDuel } from '../src/core/gamelet_engine.mjs';

test('rival uses public history without reading the current move', () => {
  const make = observedMoves => ({ ...createWitsDuelGamelet(), observedMoves });
  const act = (g, playerMove) => stepWitsDuel(g, { playerMove }).gamelet.lastExchange.rivalMove;
  const same = make({ guard: 6 });
  const before = structuredClone(same);
  const outcome = stepWitsDuel(same, { playerMove: 'press' });
  const { comparison, rivalMove } = outcome.gamelet.lastExchange;
  assert.equal(comparison.length, 4);
  for (const row of comparison) {
    const alt = stepWitsDuel(same, { playerMove: row.move, rivalMove });
    assert.equal(same.playerDisp - alt.gamelet.playerDisp, row.playerLoss);
    assert.equal(same.rivalDisp - alt.gamelet.rivalDisp, row.rivalLoss);
    assert.equal(alt.costVector.exposure, row.exposure);
  }
  assert.deepEqual(same, before);
  assert.equal(act(same, 'press'), act(same, 'feint'));
  assert.notEqual(act(same, 'press'), act(make({ feint: 6 }), 'press'));
});
import { upsertIcebergNode } from '../src/core/cube_architecture.mjs';
import { createActorCard, createSceneCard, triggerActorMemories } from '../src/core/entity_cards.mjs';

test('settlement leaves one trace at the original scene, even when editor focus changes', () => {
  const s = applyStudioAction(createEmptyStudioState(), { op: 'launch_gamelet', type: 'wits_duel' }).state;
  const other = createSceneCard({ id: 'other', name: '另一个地点' });
  let state = { ...s, scenes: { ...s.scenes, other }, activeSceneId: 'other' };
  const cmd = { op: 'step_gamelet', playerMove: 'press', rivalMove: 'press' };
  for (let n = 0; n < 3; n++) {
    state = applyStudioAction(state, cmd).state;
    assert.equal(state.scenes.sc_1.traces.length, Number(n === 2));
  }
  const trace = state.scenes.sc_1.traces[0];
  assert.equal(trace.id, state.lastResult.traceId);
  assert.equal(trace.linkedActorId, 'oc_1');
  assert.equal(state.scenes.other.traces.length, 0);
  assert.equal(applyStudioAction(state, cmd).code, 'GAMELET_SETTLED');
  assert.equal(state.scenes.sc_1.traces.length, 1);
});

test('prior memory changes the rival response, private text stays out of the exchange', () => {
  const actor = createActorCard({ id: 'a', name: '甲', memories: [
    { event: '私密事件', keywords: ['旧约'], intensity: 100, arousalShift: 65 },
  ] });
  const run = text => stepWitsDuel(createWitsDuelGamelet(), { playerMove: 'press' },
    triggerActorMemories(actor, text).actor).gamelet.lastExchange;
  const before = run('观察');
  const after = run('旧约');
  assert.notEqual(before.rivalMove, after.rivalMove);
  assert.deepEqual(before.prior, after.prior);
  assert.ok(!JSON.stringify(after).includes('私密事件'));
});

test('revealed actions update forecasts and accumulated regret changes a later move', () => {
  const one = stepWitsDuel(createWitsDuelGamelet(), { playerMove: 'press' }).gamelet;
  const two = stepWitsDuel(one, { playerMove: 'reframe' }).gamelet;
  assert.equal(two.lastExchange.prior.press, 2 / 5);
  const next = g => stepWitsDuel(g, { playerMove: 'press' }).gamelet.lastExchange;
  assert.notEqual(next(two).rivalMove, next({ ...two, rivalRegret: {} }).rivalMove);
  assert.deepEqual(next(two), next(JSON.parse(JSON.stringify(two))));
});

test('two-step branches match independent studio replay including actor costs and terminal positions', () => {
  const s = applyStudioAction(createEmptyStudioState(), { op: 'launch_gamelet', type: 'wits_duel' }).state;
  const play = (state, playerMove) => applyStudioAction(state, { op: 'step_gamelet', playerMove }).state;
  for (const playerDisp of [6, 2]) {
    const base = { ...s, activeGamelet: { ...s.activeGamelet, playerDisp } };
    const original = structuredClone(base);
    const rows = play(base, 'press').activeGamelet.lastExchange.comparison;
    for (const row of rows) {
      const first = play(base, row.move);
      assert.equal(row.followUps.length, first.activeGamelet.settled ? 0 : 4);
      for (const branch of row.followUps) {
        const next = play(first, branch.playerMove).activeGamelet;
        assert.deepEqual([branch.playerDisp, branch.rivalDisp, branch.reply, branch.settled],
          [next.playerDisp, next.rivalDisp, next.lastExchange.rivalMove, next.settled]);
      }
    }
    assert.deepEqual(base, original);
  }
});

test('multiple VM launches retain distinct identities through branch restore and settlement', () => {
  const commands = ['a', 'b', 'c'].map(title => ({ op: 'launch_gamelet', gameletType: 'wits_duel', title }));
  const start = applyStudioAction(createEmptyStudioState(), { op: 'run_vm', commands }).state;
  assert.equal(start.activeGamelet.title, 'a');
  assert.deepEqual(start.pendingGamelets.map(g => g.title), ['b', 'c']);
  const saved = applyStudioAction(start, { op: 'save_au_branch', id: 'keep', label: 'keep' }).state;
  let cur = saved;
  for (let i = 0; i < 3; i++) {
    cur = applyStudioAction(cur, { op: 'step_gamelet', playerMove: 'press', rivalMove: 'press' }).state;
  }
  const resume = { op: 'resume_gamelet', instanceId: start.pendingGamelets[0].instanceId };
  const next = applyStudioAction(cur, resume).state;
  assert.equal(next.activeGamelet.title, 'b');
  assert.deepEqual(next.pendingGamelets.map(g => g.title), ['c']);
  assert.equal(applyStudioAction(next, resume).code, 'UNKNOWN_ENCOUNTER');
  const restored = applyStudioAction(next, { op: 'load_au_branch', id: 'keep' }).state;
  assert.deepEqual(restored.activeGamelet, start.activeGamelet);
  assert.deepEqual(restored.pendingGamelets, start.pendingGamelets);
});

test('legacy unbound encounters cannot charge the editor selection', () => {
  const state = { ...createEmptyStudioState(), activeGamelet: createWitsDuelGamelet() };
  const before = structuredClone(state.actors);
  const result = applyStudioAction(state, { op: 'step_gamelet', actorId: 'oc_1', playerMove: 'press' });
  assert.equal(result.state.activeGamelet.round, 1);
  assert.equal(result.state.activeGamelet.actorId, null);
  assert.deepEqual(result.state.actors, before);
});

test('direct, event page and iceberg start playable wits duel', () => {
  const s = createEmptyStudioState();
  const cmd = { op: 'launch_gamelet', gameletType: 'wits_duel', title: '试探' };
  const direct = applyStudioAction(s, { ...cmd, type: cmd.gameletType }).state;
  const vm = applyStudioAction({ ...s, pages: [{ id: 'p', condition: {}, commands: [cmd] }] }, { op: 'run_vm' }).state;
  const { id, cube } = upsertIcebergNode(s.cube, { emergence: 74, ratePerTick: 2 });
  const b = { id: 'b', icebergRef: id, effectFacet: { commands: [cmd] } };
  const ice = runCubeRuntimeTick({ ...s, cube: { ...cube, facetBundles: { b } } }).state;
  for (const state of [direct, vm, ice]) {
    assert.equal(state.activeGamelet?.type, 'wits_duel');
    assert.equal(state.activeGamelet.title, cmd.title);
    const second = createActorCard({ id: 'b', name: '乙' });
    const focus = { ...state, actors: { ...state.actors, b: second }, activeActorId: 'b' };
    const result = applyStudioAction(focus, { op: 'step_gamelet', playerMove: 'press', rivalMove: 'feint' });
    assert.equal(result.state.activeGamelet.actorId, 'oc_1');
    assert.equal(result.state.activeActorId, 'b');
    assert.deepEqual(result.state.actors.b, second);
    assert.notDeepEqual(result.state.actors.oc_1, state.actors.oc_1);
    assert.equal(result.ok, true, result.code);
    assert.equal(result.state.activeGamelet.round, 1);
  }
});
