// test/world_sim_plus.test.mjs - God's-Eye Emergent World Simulator Plus tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultWorldSim,
  parseTextToCausalPatch,
  injectTextIntoSim,
  stepWorldSim,
  projectNodeFocus,
} from '../src/core/world_sim_plus.mjs';

test('SIMPLUS-1 parses plain text into Event Calculus + Deontic institutional/actor/event nodes', () => {
  const s0 = createDefaultWorldSim();
  assert.ok(s0.nodes.some((n) => n.kind === 'institution'));
  assert.ok(s0.nodes.some((n) => n.kind === 'actor'));
  assert.ok(s0.nodes.some((n) => n.kind === 'event'));

  const pInst = parseTextToCausalPatch('长老院颁布全面禁酒令导致迪卢克强烈抗议', s0);
  assert.equal(pInst.ok, true);
  assert.equal(pInst.node.kind, 'institution');
  assert.equal(pInst.edges[0].kind, 'initiates');
  assert.ok(pInst.node.deontic.some((d) => d.startsWith('forbid:')));
  assert.ok(pInst.edges.some((e) => e.to === 'act_diluc'));

  const pActor = parseTextToCausalPatch('神秘刺客暗中支持温迪扩散流言', s0);
  assert.equal(pActor.ok, true);
  assert.equal(pActor.node.kind, 'actor');
  assert.equal(pActor.edges[0].kind, 'supports');
});

test('SIMPLUS-2 low-compute tick triggers flashpoints and projects compact single-node God-eye focus view', () => {
  const s0 = createDefaultWorldSim();
  const injected = injectTextIntoSim(s0, '长老院颁布全面禁酒令导致迪卢克与骑士团爆发危机');
  assert.equal(injected.ok, true);
  assert.equal(injected.sim.nodes.length, s0.nodes.length + 1);

  const stepped = stepWorldSim(injected.sim, 8);
  assert.equal(stepped.ok, true);
  assert.equal(stepped.sim.tick, 8);
  assert.ok(stepped.flashpoints.length >= 1, 'pressure propagation must surface flashpoints');

  const focus = projectNodeFocus(stepped.sim, 'act_diluc');
  assert.equal(focus.ok, true);
  assert.equal(focus.focus.id, 'act_diluc');
  assert.ok(focus.incoming.length >= 1);
  assert.ok(focus.strategicOptions.length === 3);
  assert.ok(focus.compactPrompt.length < 400, 'on-demand single-node prompt must stay compact to save tokens');
});
