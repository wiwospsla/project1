// RED test for P1 Natural Occurrence / Multi-Generator Emergence Engine (Z1-Z6).
// Pure deterministic sparse potential field + lazy decay + indexed min-heap + bounded bubble ring + editable channels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmergenceState,
  registerHotNode,
  injectPotential,
  setChannelRoute,
  stepEmergenceToTick,
  computeEmergenceHash,
  projectBubbleLanes,
} from '../src/core/emergence_engine.mjs';

test('EMERG-Z1 sparse lazy evaluation never scans cold nodes during idle ticks', () => {
  let s = createEmergenceState({ maxHotNodes: 16, bubbleCap: 64, coldCount: 100000 });
  s = registerHotNode(s, {
    id: 'quiet_rumor', stream: 'event', scale: 'micro',
    p: 0, rate: 0, decay: 2, threshold: 100, priority: 1, label: '远方风声',
  });
  const after = stepEmergenceToTick(s, 1000);
  assert.equal(after.tick, 1000);
  assert.equal(after.metrics.coldNodesVisited, 0, 'idle ticks must never scan cold nodes');
  assert.equal(after.bubbles.length, 0);
});

test('EMERG-Z2 bounded heap (<=1 slot per node) and bounded ring buffer (<=bubbleCap)', () => {
  let s = createEmergenceState({ maxHotNodes: 8, bubbleCap: 12 });
  s = registerHotNode(s, {
    id: 'pulse', stream: 'event', scale: 'micro',
    p: 0, rate: 5, decay: 0, threshold: 10, cooldownTicks: 1, priority: 1, label: '市集微澜',
  });
  for (let i = 0; i < 500; i++) {
    s = injectPotential(s, { id: 'pulse', deltaRate: i % 2 === 0 ? 1 : -1 });
  }
  assert.ok(s.metrics.heapSize <= 1, `expected <=1 heap slot per node, got ${s.metrics.heapSize}`);
  s = stepEmergenceToTick(s, 200);
  assert.ok(s.bubbles.length <= 12, `bubble ring must stay <= 12, got ${s.bubbles.length}`);
  assert.ok(s.metrics.totalPopped > 12, 'must have popped more than buffer cap to prove wrap-around');
});

test('EMERG-Z3 deterministic lazy trend: fires at exact tick 20, stops when supply cut at tick 10', () => {
  const mk = () => registerHotNode(createEmergenceState({ maxHotNodes: 16, bubbleCap: 64 }), {
    id: 'festival_buzz', stream: 'story', scale: 'macro',
    p: 0, rate: 7, decay: 2, threshold: 100, cooldownTicks: 5, priority: 1, label: '广场聚气',
  });
  const origRandom = Math.random;
  Math.random = () => { throw new Error('RANDOM_FORBIDDEN'); };
  try {
    const s19 = stepEmergenceToTick(mk(), 19);
    assert.equal(s19.bubbles.length, 0, 'tick 19 must not pop yet');
    const s20 = stepEmergenceToTick(s19, 20);
    assert.equal(s20.bubbles.length, 1, 'tick 20 must pop exactly once');
    assert.equal(s20.bubbles[0].sourceId, 'festival_buzz');
    assert.equal(s20.bubbles[0].tick, 20);

    let cut = stepEmergenceToTick(mk(), 10);
    cut = injectPotential(cut, { id: 'festival_buzz', setRate: 0 });
    cut = stepEmergenceToTick(cut, 20);
    assert.equal(cut.bubbles.length, 0, 'cutting supply at tick 10 must prevent tick 20 pop');
  } finally {
    Math.random = origRandom;
  }
});

test('EMERG-Z4 deterministic mutex tie-breaking independent of registration order', () => {
  const a = { id: 'ev_a', stream: 'event', scale: 'macro', p: 0, rate: 10, decay: 0, threshold: 50, group: 'dusk', priority: 2 };
  const b = { id: 'ev_b', stream: 'event', scale: 'macro', p: 0, rate: 10, decay: 0, threshold: 50, group: 'dusk', priority: 2 };
  const s1 = stepEmergenceToTick(registerHotNode(registerHotNode(createEmergenceState({}), a), b), 5);
  const s2 = stepEmergenceToTick(registerHotNode(registerHotNode(createEmergenceState({}), b), a), 5);
  assert.equal(s1.bubbles[0].sourceId, s2.bubbles[0].sourceId, 'winner must not depend on insertion order');
  assert.equal(computeEmergenceHash(s1), computeEmergenceHash(s2), 'state hash must be insertion-order invariant');
});

test('EMERG-Z5 real channel retargeting (task > event > stream > default) changes downstream pops', () => {
  let s = createEmergenceState({ maxHotNodes: 16, bubbleCap: 64 });
  s = registerHotNode(s, { id: 'e_src', stream: 'event', scale: 'micro', p: 0, rate: 10, decay: 0, threshold: 50, priority: 1 });
  s = registerHotNode(s, { id: 'c1', stream: 'task', scale: 'micro', p: 0, rate: 0, decay: 0, threshold: 100, priority: 1 });
  s = registerHotNode(s, { id: 'c2', stream: 'task', scale: 'micro', p: 0, rate: 0, decay: 0, threshold: 100, priority: 1 });
  s = setChannelRoute(s, { scope: 'event', id: 'e_src', targetId: 'c1', deltaP: 40 });
  s = stepEmergenceToTick(s, 4);
  // Retarget right before tick 5 pop!
  s = setChannelRoute(s, { scope: 'event', id: 'e_src', targetId: 'c2', deltaP: 40 });
  s = stepEmergenceToTick(s, 6);
  assert.equal(s.hotNodes.c1.p, 0, 'old target c1 must receive 0 after reroute');
  assert.equal(s.hotNodes.c2.p, 40, 'new target c2 must receive exact deltaP=40 on next tick');

  const lanes = projectBubbleLanes(s, { focusId: 'e_src' });
  assert.equal(lanes.streams.length, 3);
  assert.equal(lanes.focus?.targetId, 'c2');
});
