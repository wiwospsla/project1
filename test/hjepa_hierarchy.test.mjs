import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultWorldSim, encodeHierarchy, projectFunctionalProxy, stepWorldSim, injectTextIntoSim,
} from '../src/core/world_sim_plus.mjs';
import { predictHierarchy } from '../src/core/timescale_engine.mjs';
import { createDefaultOcGraph, applyMacroConstraints } from '../src/core/oc_mind_engine.mjs';
import { createEmergenceState, registerHotNode, routeResidualToWake } from '../src/core/emergence_engine.mjs';

const POLICY = { kind: 'policy', label: 'ban', deltaTension: -8, deltaOrder: 8, delayTicks: 0 };
const hash = (v) => JSON.stringify(v);
const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);

test('HJEPA-1: encodeHierarchy compresses 3 layers and conserves invariants', () => {
  const sim = injectTextIntoSim(createDefaultWorldSim(), '长老院必须颁布禁酒令，迪卢克抗议').sim;
  const oc = createDefaultOcGraph();
  const h = encodeHierarchy(sim, oc);
  assert.equal(h.schema, 'p1.hjepa_view.v1');
  assert.equal(h.invariants.totalNodes, sim.nodes.length);
  assert.equal(h.invariants.totalEdges, sim.edges.length);
  assert.equal(h.invariants.totalPressureSum, sum(sim.nodes, (n) => n.pressure));
  assert.equal(h.invariants.deonticCount, sum(sim.nodes, (n) => n.deontic.length));
  assert.equal(h.invariants.simTick, sim.tick);
  assert.equal(h.micro.nodes.length, sim.nodes.length);
  assert.equal(h.micro.edges.length, sim.edges.length);
  const kinds = ['actor', 'event', 'institution'];
  assert.equal(sum(kinds, (k) => h.meso[k].count), h.invariants.totalNodes);
  assert.equal(sum(kinds, (k) => h.meso[k].pressureSum), h.invariants.totalPressureSum);
  assert.equal(h.macro.nodeCount, h.invariants.totalNodes);
  assert.equal(h.macro.activeDeonticCount, h.invariants.deonticCount);
  assert.ok(h.compressionRatio > 1);
  assert.equal(h.meso.oc.ocCount, oc.nodes.filter((n) => n.kind === 'oc').length);
  assert.ok(h.meso.oc.params.metrics.pressure > 0);
  assert.ok(h.macro.macroTension >= 0 && h.macro.macroTension <= 100);
  assert.equal(h.micro.nodes.some((n) => n.deontic.length > 0), true);
});

test('HJEPA-2: projectFunctionalProxy is POV-relative, read-only and cutoff-safe', () => {
  const sim = createDefaultWorldSim();
  const before = hash(sim);
  const macro = projectFunctionalProxy(sim, 'inst_knights');
  const ally = projectFunctionalProxy(sim, 'inst_knights', { kind: 'ally', perceivedIds: [] });
  const rival = projectFunctionalProxy(sim, 'inst_knights', { kind: 'rival', perceivedIds: [] });
  const seen = projectFunctionalProxy(sim, 'inst_knights', { kind: 'ally', perceivedIds: ['inst_knights'] });
  const out = projectFunctionalProxy(sim, 'inst_knights', { kind: 'ally', perceivedIds: ['act_jean'] });
  assert.equal(macro.qualitativeRole, '制度阻力函数');
  assert.equal(ally.qualitativeRole, '可托付支点');
  assert.equal(rival.qualitativeRole, '施压阻断源');
  assert.equal(new Set([macro.summary, ally.summary, rival.summary]).size, 3);
  assert.equal(macro.mode, 'functional');
  assert.equal(seen.mode, 'full');
  assert.ok(seen.summary.includes(sim.nodes[0].summary));
  assert.equal(out.mode, 'summary');
  assert.equal(out.qualitativeRole, '视野之外');
  assert.ok(!out.summary.includes(sim.nodes[0].summary));
  for (const p of [macro, ally, rival, seen, out]) {
    assert.deepEqual(p.conserved, { id: 'inst_knights', pressure: 35, leverage: 85, deontic: ['obliged:巡防', 'forbid:夜闹'] });
  }
  const late = injectTextIntoSim(stepWorldSim(sim, 3).sim, '黑市商人暗中交易禁酒令货物');
  const lateId = late.node.id;
  const lateBefore = hash(late.sim);
  const blocked = projectFunctionalProxy(late.sim, lateId, { kind: 'macro', knowledgeCutoff: 1 });
  const open = projectFunctionalProxy(late.sim, lateId, { kind: 'macro', knowledgeCutoff: 3 });
  assert.equal(blocked.cutoffBlocked, true);
  assert.equal(blocked.mode, 'summary');
  assert.equal(blocked.conserved.pressure, null);
  assert.equal(open.cutoffBlocked, false);
  assert.equal(open.conserved.pressure, late.node.pressure);
  assert.equal(hash(sim), before);
  assert.equal(hash(late.sim), lateBefore);
  assert.equal(projectFunctionalProxy(sim, 'nope').ok, false);
});

test('HJEPA-3: predictHierarchy shows delayed backlash, honest cold skipping, shock flashpoints', () => {
  const h = encodeHierarchy(createDefaultWorldSim());
  const calm = predictHierarchy(h, { ticks: 30 });
  assert.equal(calm.ok, true);
  assert.equal(calm.trajectory.length, 30);
  assert.equal(calm.flashpoints.length, 0);
  assert.equal(calm.unfoldRequests.length, 0);
  assert.ok(calm.skippedColdRatio >= 0.5);
  const pol = predictHierarchy(h, { ticks: 30, action: POLICY, residualThreshold: 14 });
  const early = pol.trajectory.filter((t) => t.tick <= 9);
  assert.ok(early.every((t) => t.residual < 14), 'short-term calm');
  assert.ok(pol.trajectory.some((t) => t.tick >= 10 && t.residual >= 14), 'delayed backlash');
  assert.equal(pol.flashpoints[0].kind, 'backlash');
  assert.ok(pol.flashpoints[0].tick >= 10);
  assert.ok(pol.unfoldRequests.length >= 1);
  const coldTicks = pol.trajectory.filter((t) => t.residual < 14).length;
  assert.equal(pol.skippedColdRatio, Math.round((coldTicks / 30) * 100) / 100);
  assert.ok(pol.skippedColdRatio >= 0.5 && pol.skippedColdRatio < 1);
  const shock = predictHierarchy(h, { ticks: 30, action: { kind: 'event', deltaTension: 40, deltaOrder: -20 } });
  assert.equal(shock.flashpoints[0].tick, 1);
  assert.equal(shock.flashpoints[0].kind, 'shock');
  assert.ok(shock.unfoldRequests[0].nodeIds.length > 0);
  assert.ok(shock.skippedColdRatio < calm.skippedColdRatio);
  assert.equal(predictHierarchy({}).ok, false);
  assert.equal(predictHierarchy(h, { ticks: 999 }).ticks, 100);
});

test('HJEPA-4: applyMacroConstraints restricts by values and flips thresholds; dryRun is inert', () => {
  const oc = createDefaultOcGraph();
  const snap = hash(oc);
  const hot = { macroOrder: 85, macroTension: 90, macroStress: 80 };
  const dry = applyMacroConstraints(oc, hot, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.graph, oc);
  assert.equal(hash(oc), snap);
  assert.ok(dry.thresholdFlips.length > 0);
  const real = applyMacroConstraints(oc, hot);
  assert.equal(hash(oc), snap, 'input graph untouched');
  assert.deepEqual(real.thresholdFlips, dry.thresholdFlips);
  assert.deepEqual(real.graph.nodes.map((n) => n.id), oc.nodes.map((n) => n.id));
  for (const f of real.thresholdFlips) {
    assert.ok(f.to < f.from);
    assert.equal(real.graph.nodes.find((n) => n.id === f.nodeId).thresholds[f.key], f.to);
  }
  const people = real.graph.nodes.filter((n) => n.kind === 'oc');
  for (const n of people) {
    const c = real.constrainedActions[n.id];
    assert.ok(c, n.id);
    assert.equal(c.allowed.length + c.restricted.length, 6);
    const order = oc.nodes.find((x) => x.id === n.id).values.order;
    if (order >= 55) assert.ok(c.restricted.includes('defy') && c.restricted.includes('retaliate'));
  }
  const lowOrder = people.find((n) => oc.nodes.find((x) => x.id === n.id).values.order < 55);
  if (lowOrder) assert.ok(!real.constrainedActions[lowOrder.id].restricted.includes('retaliate'));
  assert.ok(real.deltas.some((d) => d.pressure > 0));
  const calm = applyMacroConstraints(oc, { macroOrder: 30, macroTension: 40, macroStress: 40 });
  assert.equal(calm.thresholdFlips.length, 0);
  assert.ok(people.every((n) => calm.constrainedActions[n.id].restricted.length === 0 || n.values.autonomy >= 65));
});

test('HJEPA-5: routeResidualToWake wakes only residuals >= threshold and skips cold nodes honestly', () => {
  let st = createEmergenceState();
  for (const id of ['n1', 'n2', 'n3', 'n4', 'n5']) st = registerHotNode(st, { id, p: 0, rate: 0, threshold: 100 });
  const before = hash(st);
  const res = [
    { nodeId: 'n1', residual: 3 }, { nodeId: 'n2', residual: 20 }, { nodeId: 'n3', residual: 0 },
    { nodeId: 'n4', residual: 13.9 }, { nodeId: 'n5', residual: 1 }, { nodeId: 'n1', residual: 5 },
  ];
  const out = routeResidualToWake(st, res, { threshold: 14 });
  assert.equal(out.ok, true);
  assert.deepEqual(out.wokenNodeIds, ['n2']);
  assert.equal(out.skippedCount, 4);
  assert.ok(out.coldSkipRate >= 0.8);
  assert.equal(out.state.wakeMap.n2, 0);
  for (const id of ['n1', 'n3', 'n4', 'n5']) assert.equal(out.state.wakeMap[id], undefined);
  assert.equal(out.state.hotNodes.n4.p, 0);
  assert.equal(hash(st), before);
  const none = routeResidualToWake(st, res.map((r) => ({ ...r, residual: 1 })));
  assert.deepEqual(none.wokenNodeIds, []);
  assert.equal(none.coldSkipRate, 1);
  const fb = routeResidualToWake(st, [{ nodeId: 'ghost', residual: 30 }], { fallbackNodeIds: ['n3', 'missing'] });
  assert.deepEqual(fb.wokenNodeIds, ['n3']);
});

function loop() {
  const sim = createDefaultWorldSim();
  const oc = createDefaultOcGraph();
  const h = encodeHierarchy(sim, oc);
  const pred = predictHierarchy(h, { ticks: 30, action: POLICY });
  let st = createEmergenceState();
  for (const n of h.micro.nodes) st = registerHotNode(st, { id: n.id, p: 0, rate: 0, threshold: 100 });
  const routed = routeResidualToWake(st, pred.residuals, { threshold: 14 });
  const mc = applyMacroConstraints(oc, { ...h.macro, macroTension: pred.finalMacro.tension, macroStress: pred.finalMacro.stress });
  return { sim, oc, h, pred, st, routed, mc };
}

test('HJEPA-6: full loop is deterministic and creates no new persistent world dictionary', () => {
  const a = loop();
  const b = loop();
  assert.equal(hash(a.h), hash(b.h));
  assert.equal(hash(a.pred), hash(b.pred));
  assert.equal(hash(a.routed), hash(b.routed));
  assert.equal(hash(a.mc), hash(b.mc));
  assert.ok(a.pred.flashpoints.length > 0);
  assert.ok(a.routed.wokenNodeIds.length > 0 && a.routed.wokenNodeIds.length < a.h.micro.nodes.length);
  assert.ok(a.routed.coldSkipRate > 0);
  assert.deepEqual(Object.keys(a.routed.state), Object.keys(a.st));
  assert.deepEqual(Object.keys(a.mc.graph), Object.keys(a.oc));
  assert.deepEqual(Object.keys(a.sim), ['tick', 'title', 'nodes', 'edges', 'log']);
  assert.equal(a.mc.graph.nodes.length, a.oc.nodes.length);
  assert.equal(a.mc.graph.edges.length, a.oc.edges.length);
  assert.equal(hash(a.sim), hash(createDefaultWorldSim()));
  assert.equal(hash(a.oc), hash(createDefaultOcGraph()));
});
