// Tests for OC Mind Propagator Network engine (src/core/oc_mind_engine.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultOcGraph,
  propagatePulse,
  previewThreeFutures,
  applyOcGraphEdit,
  summarizeOcGraphForSteering,
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
} from '../src/core/oc_mind_engine.mjs';

test('OC-MIND-1 propagates pulse across individuals and groups with provenance and info events', () => {
  const g0 = createDefaultOcGraph('dsmp_s2');
  assert.ok(g0.nodes.length >= 6);
  const techno = g0.nodes.find((n) => n.id === 'techno');
  assert.ok(techno.biography.length >= 2);
  assert.ok(techno.values.autonomy > 80);
  assert.ok(techno.defense && techno.beliefs.blindSpot);

  const p = propagatePulse(g0, { sourceId: 'evt_letter', impulse: 30, maxHops: 3, apply: true });
  assert.equal(p.ok, true);
  assert.ok(p.individualCount >= 2, 'must ripple into multiple individuals');
  assert.ok(p.collectiveCount >= 1, 'must ripple into collective group nodes');
  assert.ok(p.provenance.length >= 2, 'must keep causal edge provenance');
  assert.ok(p.infoEvents.length >= 1, 'must emit information asymmetry events');
  assert.equal(p.graph.tick, 1);

  const futures = previewThreeFutures(p.graph, 'techno');
  assert.equal(futures.length, 3);
  assert.ok(futures.every((f) => f.label && f.affectedSummary.length > 0));
});

test('OC-MIND-2 supports node move (auto-reweight), deep OC bio/value edit, edge upsert/delete, and steering digest', () => {
  const g0 = createDefaultOcGraph('windblume');
  const mv = applyOcGraphEdit(g0, { op: 'move_node', nodeId: 'jean', x: 380, y: 180 });
  assert.equal(mv.ok, true);
  assert.equal(mv.graph.nodes.find((n) => n.id === 'jean').x, 380);
  assert.ok(mv.propagation && mv.propagation.deltas.length >= 2);

  const ed = applyOcGraphEdit(mv.graph, {
    op: 'update_node',
    nodeId: 'diluc',
    values: { autonomy: 95, order: 15 },
    defense: '冷笑转身切断合作',
    addBio: { event: '酒馆密谈被监听', scar: '对正式渠道彻底失去信心' },
  });
  assert.equal(ed.ok, true);
  const diluc = ed.graph.nodes.find((n) => n.id === 'diluc');
  assert.equal(diluc.values.autonomy, 95);
  assert.equal(diluc.biography.length, 2);

  const ue = applyOcGraphEdit(ed.graph, {
    op: 'upsert_edge', from: 'diluc', to: 'grp_guild', kind: 'trust', channel: '当面', delay: 0, weight: 0.75,
    process: '私下通报戒严风声 → 行会提前准备应对',
  });
  assert.equal(ue.ok, true);
  const created = ue.graph.edges.find((e) => e.from === 'diluc' && e.to === 'grp_guild');
  assert.ok(created);

  const del = applyOcGraphEdit(ue.graph, { op: 'delete_edge', edgeId: created.id });
  assert.equal(del.ok, true);
  assert.equal(del.graph.edges.some((e) => e.id === created.id), false);

  const digest = summarizeOcGraphForSteering(del.graph, '迪卢克');
  assert.ok(digest.includes('OC 传播网摘要'));
  assert.ok(digest.includes('迪卢克'));
});

test('OC-MIND-3 enforces 5 numeric param categories, 8 edge fields, traits/needs/thresholds in propagation', () => {
  assert.equal(OC_PARAM_CATEGORIES.length, 5);
  assert.equal(OC_EDGE_PARAM_SCHEMA.length, 8);
  const g0 = createDefaultOcGraph('dsmp_s2');
  const tuned = applyOcGraphEdit(g0, {
    op: 'update_node',
    nodeId: 'tommy',
    traits: { neuroticism: 92, agreeable: 18 },
    needs: { safety: 20, belonging: 25 },
    thresholds: { defenseAt: 55, breakAt: 78, decayRate: 4 },
    voice: { tone: '直白急躁', tabooLine: '禁止无铺垫原谅操控者' },
  });
  assert.equal(tuned.ok, true);
  const tommy = tuned.graph.nodes.find((n) => n.id === 'tommy');
  assert.equal(tommy.traits.neuroticism, 92);
  assert.equal(tommy.needs.safety, 20);
  assert.equal(tommy.thresholds.defenseAt, 55);
  assert.equal(tommy.voice.tabooLine, '禁止无铺垫原谅操控者');

  const ed = applyOcGraphEdit(tuned.graph, {
    op: 'upsert_edge', from: 'evt_letter', to: 'tommy', kind: 'suspicion',
    channel: '传闻', delay: 0, weight: 0.9, fidelity: 0.5, visibility: 'public', hookStrength: 75,
    process: '谣言失真放大 → 刺激被抛弃敏感点',
  });
  assert.equal(ed.ok, true);
  const edge = ed.graph.edges.find((e) => e.from === 'evt_letter' && e.to === 'tommy');
  assert.equal(edge.fidelity, 0.5);
  assert.equal(edge.visibility, 'public');
  assert.equal(edge.hookStrength, 75);
});
