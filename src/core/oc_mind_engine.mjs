// src/core/oc_mind_engine.mjs - Propagator Network engine for deep OC/Group/Event simulation.
// Implements Sussman & Radul-inspired local incremental propagation with provenance paths:
//   - Nodes (Cells): oc (biography/values/defense/beliefs), group (collective), event (triggers).
//   - Edges (Propagators): typed relation + channel + delay + weight + human-readable process.
//   - Zero LLM cost: moving/editing ANY node, value weight, or edge computes downstream deltas,
//     provenance paths, information asymmetries, and 3 divergent what-if trajectories instantly.
// Pure zero-dependency ESM (no clock / randomness / IO, line width <= 140).

import { createHash } from 'node:crypto';
import { createDefaultOcGraph } from './oc_mind_blueprints.mjs';
import {
  OC_PARAM_CATEGORIES,
  OC_EDGE_PARAM_SCHEMA,
  OC_TEXT_CATEGORIES,
  normalizeOcNode,
  normalizeOcEdge,
} from './oc_param_schema.mjs';
export { createDefaultOcGraph, OC_PARAM_CATEGORIES, OC_EDGE_PARAM_SCHEMA, OC_TEXT_CATEGORIES };

const EDGE_KINDS = new Set(['trust', 'suspicion', 'conceal', 'conflict', 'debt', 'constrain']);
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));

const EDGE_EFFECTS = Object.freeze({
  trust: { pressure: -0.35, cohesion: 0.55, exposure: 0.12, resolve: 0.25, alertness: -0.25, fatigue: -0.1 },
  suspicion: { pressure: 0.52, cohesion: -0.40, exposure: 0.22, resolve: -0.10, alertness: 0.58, fatigue: 0.2 },
  conceal: { pressure: 0.42, cohesion: -0.48, exposure: -0.32, resolve: 0.05, alertness: 0.35, fatigue: 0.15 },
  conflict: { pressure: 0.68, cohesion: -0.58, exposure: 0.44, resolve: 0.18, alertness: 0.50, fatigue: 0.45 },
  debt: { pressure: 0.36, cohesion: -0.18, exposure: 0.15, resolve: -0.22, alertness: 0.28, fatigue: 0.18 },
  constrain: { pressure: 0.45, cohesion: -0.24, exposure: 0.10, resolve: -0.15, alertness: 0.32, fatigue: 0.25 },
});

function cloneGraph(g) {
  return {
    preset: g?.preset || 'dsmp_s2',
    tick: Number(g?.tick) || 0,
    nodes: (g?.nodes || []).map((n) => normalizeOcNode(n)),
    edges: (g?.edges || []).map((e) => normalizeOcEdge(e)),
  };
}

// Compute sensitivity from philosophy values, Big Five traits, and needs deficit (CK3/DF style).
function valueSensitivity(node, edgeKind) {
  const v = node?.values || {};
  const tr = node?.traits || {};
  const nd = node?.needs || {};
  const auto = (Number(v.autonomy) || 50) / 100;
  const pact = (Number(v.pact) || 50) / 100;
  const order = (Number(v.order) || 50) / 100;
  const loy = (Number(v.loyalty) || 50) / 100;
  const truth = (Number(v.truthSeek) || 50) / 100;
  const neurAmp = 0.78 + ((Number(tr.neuroticism) || 50) / 100) * 0.45;
  const safetyDeficit = Math.max(0, 55 - (Number(nd.safety) || 60)) / 120;
  let base = 0.75 + loy * 0.45;
  if (edgeKind === 'constrain' || edgeKind === 'debt') base = 0.7 + auto * 0.7;
  else if (edgeKind === 'conceal' || edgeKind === 'suspicion') base = 0.65 + pact * 0.45 + truth * 0.35;
  else if (edgeKind === 'conflict') base = 0.75 + (1 - order * 0.25) * 0.4 + loy * 0.2;
  return (base + safetyDeficit) * (edgeKind === 'trust' ? 1.0 : neurAmp);
}

// Incremental local propagation from a source node pulse across directed edges (with decay & provenance).
export function propagatePulse(graph, {
  sourceId,
  impulse = 22,
  maxHops = 3,
  reason = '参数扰动',
  apply = true,
} = {}) {
  const work = cloneGraph(graph);
  const byId = new Map(work.nodes.map((n) => [n.id, n]));
  const src = byId.get(sourceId);
  if (!src) return { ok: false, code: 'UNKNOWN_NODE', graph: work };

  const outMap = new Map();
  for (const e of work.edges) {
    if (!outMap.has(e.from)) outMap.set(e.from, []);
    outMap.get(e.from).push(e);
  }

  const deltas = {};
  const provenance = [];
  const infoEvents = [];
  const queue = [{ id: sourceId, energy: Number(impulse) || 20, hop: 0, path: [src.label] }];
  const bestEnergy = new Map([[sourceId, Math.abs(Number(impulse) || 20)]]);

  // Direct pulse on source node
  deltas[sourceId] = {
    nodeId: sourceId,
    label: src.label,
    kind: src.kind,
    pressure: Math.round((Number(impulse) || 20) * 0.6),
    cohesion: Math.round((Number(impulse) || 20) * -0.25),
    exposure: Math.round((Number(impulse) || 20) * 0.2),
    resolve: 0,
    hop: 0,
    path: [src.label],
  };

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.hop >= maxHops) continue;
    const edges = outMap.get(cur.id) || [];
    for (const edge of edges) {
      const target = byId.get(edge.to);
      if (!target) continue;
      const decay = Math.pow(0.76, cur.hop);
      const w = Math.max(0.1, Math.min(1.5, Number(edge.weight) || 0.5));
      const fidelity = Math.max(0.1, Math.min(1.0, Number(edge.fidelity) || 0.8));
      const sens = valueSensitivity(target, edge.kind);
      const rawEnergy = cur.energy * w * fidelity * decay * sens;
      if (Math.abs(rawEnergy) < 3) continue;

      const fx = EDGE_EFFECTS[edge.kind] || EDGE_EFFECTS.suspicion;
      const dp = Math.round(rawEnergy * fx.pressure);
      const dc = Math.round(rawEnergy * fx.cohesion);
      const de = Math.round(rawEnergy * fx.exposure);
      const dr = Math.round(rawEnergy * fx.resolve);
      const da = Math.round(rawEnergy * (fx.alertness || 0));
      const df = Math.round(rawEnergy * (fx.fatigue || 0));
      const nextPath = [...cur.path, `${edge.channel}:${edge.kind}`, target.label];

      if (!deltas[target.id]) {
        deltas[target.id] = {
          nodeId: target.id, label: target.label, kind: target.kind,
          pressure: 0, cohesion: 0, exposure: 0, resolve: 0, alertness: 0, fatigue: 0,
          hop: cur.hop + 1, path: nextPath,
        };
      }
      deltas[target.id].pressure += dp;
      deltas[target.id].cohesion += dc;
      deltas[target.id].exposure += de;
      deltas[target.id].resolve += dr;
      deltas[target.id].alertness += da;
      deltas[target.id].fatigue += df;
      if (cur.hop + 1 < deltas[target.id].hop) {
        deltas[target.id].hop = cur.hop + 1;
        deltas[target.id].path = nextPath;
      }

      provenance.push({
        edgeId: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        channel: edge.channel,
        delay: Number(edge.delay) || 0,
        process: edge.process || `${edge.from} → ${edge.to}`,
        impact: { pressure: dp, cohesion: dc, exposure: de, resolve: dr },
        hop: cur.hop + 1,
      });

      if (cur.energy < 0) {
        if (edge.kind === 'conceal' || edge.kind === 'suspicion' || edge.kind === 'conflict') {
          infoEvents.push(`误解缓和：${byId.get(edge.from)?.label || edge.from} → ${target.label}（${edge.channel}），降温降低猜忌`);
        } else if (edge.kind === 'trust') {
          infoEvents.push(`公开核验：${target.label} 与 ${byId.get(edge.from)?.label || edge.from} 核实底牌，松动盲区`);
        }
      } else if (edge.kind === 'conceal' || edge.kind === 'suspicion') {
        infoEvents.push(`信息差加深：${byId.get(edge.from)?.label || edge.from} → ${target.label}（${edge.channel}）`);
      } else if (edge.kind === 'conflict') {
        infoEvents.push(`裂痕外溢：${byId.get(edge.from)?.label || edge.from} ⊥ ${target.label}（${edge.channel}），立场公开化`);
      } else if (edge.kind === 'trust' && target.beliefs?.blindSpot) {
        infoEvents.push(`情报校验：${target.label} 与 ${byId.get(edge.from)?.label || edge.from} 交换信息，局部松动盲区`);
      }

      const prevBest = bestEnergy.get(target.id) || 0;
      if (Math.abs(rawEnergy) > prevBest && Math.abs(rawEnergy) >= 6) {
        bestEnergy.set(target.id, Math.abs(rawEnergy));
        queue.push({ id: target.id, energy: rawEnergy, hop: cur.hop + 1, path: [...cur.path, target.label] });
      }
    }
  }

  const deltaList = Object.values(deltas).sort((a, b) => a.hop - b.hop || Math.abs(b.pressure) - Math.abs(a.pressure));
  if (apply) {
    for (const d of deltaList) {
      const node = byId.get(d.nodeId);
      if (!node) continue;
      node.metrics.pressure = clamp(node.metrics.pressure + d.pressure);
      node.metrics.cohesion = clamp(node.metrics.cohesion + d.cohesion);
      node.metrics.exposure = clamp(node.metrics.exposure + d.exposure);
      node.metrics.resolve = clamp(node.metrics.resolve + d.resolve);
      node.metrics.alertness = clamp((node.metrics.alertness ?? 35) + (d.alertness || 0));
      node.metrics.fatigue = clamp((node.metrics.fatigue ?? 20) + (d.fatigue || 0));
    }
    work.tick += 1;
  }

  const collectiveDelta = deltaList.filter((d) => d.kind === 'group');
  const individualDelta = deltaList.filter((d) => d.kind === 'oc');
  const maxPressureNode = [...work.nodes].sort((a, b) => b.metrics.pressure - a.metrics.pressure)[0] || null;
  const defAt = maxPressureNode?.thresholds?.defenseAt ?? 65;
  const brkAt = maxPressureNode?.thresholds?.breakAt ?? 85;
  const triggeredReaction = maxPressureNode && maxPressureNode.metrics.pressure >= brkAt
    ? `${maxPressureNode.label} 压力越过崩溃线 ${brkAt} → 触发不可逆反应：「${maxPressureNode.defense}」`
    : (maxPressureNode && maxPressureNode.metrics.pressure >= defAt
      ? `${maxPressureNode.label} 压力越过防御线 ${defAt} → 激活防御机制：「${maxPressureNode.defense}」`
      : '压力尚在阈内，各方保持表面克制');

  return {
    ok: true,
    reason,
    sourceId,
    sourceLabel: src.label,
    impulse,
    tick: work.tick,
    deltas: deltaList,
    individualCount: individualDelta.length,
    collectiveCount: collectiveDelta.length,
    provenance: provenance.slice(0, 16),
    infoEvents: [...new Set(infoEvents)].slice(0, 8),
    triggeredReaction,
    graph: apply ? work : graph,
  };
}

// Instant Zero-LLM 3-branch foresight preview from current graph state & active focus node.
export function previewThreeFutures(graph, focusId = '') {
  const nodes = graph?.nodes || [];
  const srcId = nodes.some((n) => n.id === focusId) ? focusId : (nodes[0]?.id || '');
  if (!srcId) return [];
  const defs = [
    { id: 'calm', label: '走向 A · 透明降温', impulse: -18, desc: '公开局部代价换取信任核验，压低猜忌传播' },
    { id: 'conceal', label: '走向 B · 沉默拖延', impulse: 16, desc: '继续隐匿动机，信息差沿连线缓慢放大' },
    { id: 'escalate', label: '走向 C · 强硬摊牌', impulse: 34, desc: '高压直戳弱点，触发个体防御与群体裂痕' },
  ];
  return defs.map((d) => {
    const sim = propagatePulse(graph, { sourceId: srcId, impulse: d.impulse, maxHops: 3, reason: d.label, apply: false });
    const topAffected = (sim.deltas || []).slice(0, 4).map((x) => `${x.label}(压${x.pressure >= 0 ? '+' : ''}${x.pressure})`);
    const events = sim.infoEvents || [];
    let infoShift = events[0] || '无明显新信息差';
    if (d.id === 'conceal') infoShift = events.find((x) => x.includes('信息差')) || infoShift;
    else if (d.id === 'escalate') infoShift = events.find((x) => x.includes('裂痕')) || sim.triggeredReaction || infoShift;
    else if (d.id === 'calm') infoShift = events.find((x) => x.includes('缓和') || x.includes('核验')) || infoShift;
    return {
      id: d.id,
      label: d.label,
      desc: d.desc,
      impulse: d.impulse,
      affectedSummary: topAffected,
      reaction: sim.triggeredReaction,
      infoShift,
    };
  });
}

// Edit node position/metrics/values/biography/defense OR edit/add/delete an edge, then optionally propagate.
export function applyOcGraphEdit(graph, patch = {}) {
  const op = String(patch.op || '').trim();
  const next = op === 'update_node' && patch.propagate === false
    ? { ...graph, nodes: graph.nodes.map(n => n.id === patch.nodeId ? normalizeOcNode(n) : n) }
    : cloneGraph(graph);
  let pulseTarget = patch.propagate === false ? '' : String(patch.nodeId || patch.from || '');
  let impulse = Number(patch.impulse) || 0;

  if (op === 'move_node') {
    const node = next.nodes.find((n) => n.id === patch.nodeId);
    if (!node) return { ok: false, code: 'UNKNOWN_NODE', graph };
    node.x = clamp(patch.x, 50, 950);
    node.y = clamp(patch.y, 50, 470);
    // Spatial proximity auto-adjusts connected edge weights slightly (moving = real-time recalculation!).
    for (const e of next.edges) {
      if (e.from !== node.id && e.to !== node.id) continue;
      const other = next.nodes.find((n) => n.id === (e.from === node.id ? e.to : e.from));
      if (!other) continue;
      const dist = Math.hypot(node.x - other.x, node.y - other.y);
      e.weight = Number(Math.max(0.25, Math.min(1.0, 1.12 - dist / 900)).toFixed(2));
    }
    pulseTarget = node.id;
    impulse = 12;
  } else if (op === 'update_node') {
    const node = next.nodes.find((n) => n.id === patch.nodeId);
    if (!node) return { ok: false, code: 'UNKNOWN_NODE', graph };
    if (typeof patch.label === 'string' && patch.label.trim()) node.label = patch.label.trim().slice(0, 32);
    if (typeof patch.role === 'string') node.role = patch.role.trim().slice(0, 48);
    if (typeof patch.defense === 'string') node.defense = patch.defense.trim().slice(0, 120);
    if (typeof patch.weakness === 'string') node.weakness = patch.weakness.trim().slice(0, 120);
    if (typeof patch.moralNeed === 'string') node.moralNeed = patch.moralNeed.trim().slice(0, 120);
    for (const cat of OC_PARAM_CATEGORIES) {
      if (!patch[cat.id] || typeof patch[cat.id] !== 'object') continue;
      if (!node[cat.id] || typeof node[cat.id] !== 'object') node[cat.id] = {};
      for (const f of cat.fields) {
        if (f.key in patch[cat.id]) node[cat.id][f.key] = clamp(patch[cat.id][f.key], f.min, f.max);
      }
    }
    if (patch.voice && typeof patch.voice === 'object') {
      node.voice = {
        tone: String(patch.voice.tone ?? node.voice?.tone ?? '').trim().slice(0, 80),
        tabooLine: String(patch.voice.tabooLine ?? node.voice?.tabooLine ?? '').trim().slice(0, 120),
      };
    }
    if (patch.beliefs && typeof patch.beliefs === 'object') {
      if (typeof patch.beliefs.blindSpot === 'string') node.beliefs.blindSpot = patch.beliefs.blindSpot.trim().slice(0, 140);
      if (Array.isArray(patch.beliefs.knows)) node.beliefs.knows = patch.beliefs.knows.map(String).slice(0, 8);
      if (Array.isArray(patch.beliefs.suspects)) node.beliefs.suspects = patch.beliefs.suspects.map(String).slice(0, 8);
    }
    if (patch.addBio && patch.addBio.event) {
      node.biography.push({
        t: next.tick,
        event: String(patch.addBio.event).trim().slice(0, 100),
        scar: String(patch.addBio.scar || '新增印记').trim().slice(0, 80),
      });
    }
    pulseTarget = node.id;
    impulse = Number.isFinite(Number(patch.impulse)) ? Number(patch.impulse) : 14;
  } else if (op === 'upsert_edge') {
    const from = String(patch.from || '').trim();
    const to = String(patch.to || '').trim();
    if (!from || !to || from === to) return { ok: false, code: 'INVALID_EDGE', graph };
    const existing = next.edges.find((e) => e.id === patch.edgeId || (e.from === from && e.to === to));
    const kind = EDGE_KINDS.has(patch.kind) ? patch.kind : (existing?.kind || 'suspicion');
    const edgeObj = normalizeOcEdge({
      id: existing?.id || `e_${next.tick}_${from}_${to}_${next.edges.length + 1}`,
      from, to, kind,
      channel: String(patch.channel || existing?.channel || '传闻').trim().slice(0, 16),
      delay: patch.delay ?? existing?.delay ?? 1,
      weight: patch.weight ?? existing?.weight ?? 0.6,
      fidelity: patch.fidelity ?? existing?.fidelity ?? 0.8,
      visibility: patch.visibility ?? existing?.visibility ?? 'faction',
      hookStrength: patch.hookStrength ?? existing?.hookStrength ?? 20,
      process: String(patch.process || existing?.process || `${from} 经由 ${kind} 影响 ${to}`).trim().slice(0, 140),
    });
    if (existing) Object.assign(existing, edgeObj);
    else next.edges.push(edgeObj);
    pulseTarget = from;
    impulse = Math.round(edgeObj.weight * 26);
  } else if (op === 'delete_edge') {
    const idx = next.edges.findIndex((e) => e.id === patch.edgeId);
    if (idx < 0) return { ok: false, code: 'EDGE_NOT_FOUND', graph };
    const removed = next.edges.splice(idx, 1)[0];
    pulseTarget = removed.from;
    impulse = -10;
  } else {
    return { ok: false, code: 'UNKNOWN_OP', graph };
  }

  const propagation = pulseTarget && patch.propagate !== false
    ? propagatePulse(next, { sourceId: pulseTarget, impulse, maxHops: 3, reason: op, apply: true })
    : null;
  const finalGraph = propagation?.graph || next;
  return {
    ok: true,
    graph: finalGraph,
    propagation,
    futures: previewThreeFutures(finalGraph, pulseTarget || finalGraph.nodes[0]?.id),
  };
}

// Compact digest for gear_bus & LLM prompt (strictly separates OC psychology from god-view leaks).
export function summarizeOcGraphForSteering(graph, activeActorName = '') {
  const nodes = graph?.nodes || [];
  if (!nodes.length) return '';
  const topStress = [...nodes].sort((a, b) => (b.metrics?.pressure || 0) - (a.metrics?.pressure || 0)).slice(0, 2);
  const oc = nodes.find((n) => n.kind === 'oc' && activeActorName && n.label.includes(activeActorName))
    || nodes.find((n) => n.kind === 'oc');
  const lines = [
    `【OC 传播网摘要 · tick=${graph.tick ?? 0}】`,
    `高压点=${topStress.map((n) => `${n.label}(压${n.metrics.pressure}/凝${n.metrics.cohesion})`).join('、')}`,
  ];
  if (oc) {
    lines.push(`当前个体(${oc.label}): 防御=「${oc.defense}」 | 盲区=「${oc.beliefs?.blindSpot || '无'}」`);
  }
  return lines.join(' | ');
}

// ---- Phase C: top-down macro constraints on existing OC nodes (only metrics / thresholds change, no new records). ----
const MACRO_ACTIONS = Object.freeze(['comply', 'negotiate', 'conceal', 'defy', 'retaliate', 'withdraw']);

export function applyMacroConstraints(graph, macroState = {}, { dryRun = false } = {}) {
  if (!graph || !Array.isArray(graph.nodes)) {
    return { ok: false, code: 'NO_GRAPH', graph, constrainedActions: {}, thresholdFlips: [], deltas: [] };
  }
  const order = Number(macroState?.macroOrder ?? 50);
  const tension = Number(macroState?.macroTension ?? 50);
  const stress = Number(macroState?.macroStress ?? 50);
  const work = cloneGraph(graph);
  const constrainedActions = {};
  const thresholdFlips = [];
  const deltas = [];
  for (const node of work.nodes) {
    if (node.kind === 'event') continue;
    const v = node.values;
    const th = node.thresholds;
    const m = node.metrics;
    const amp = 0.8 + (node.traits.neuroticism / 100) * 0.4;
    const dp = Math.round((stress - 50) * 0.2 * amp);
    const da = Math.round(Math.max(0, tension - 50) * 0.2);
    const df = Math.round(Math.max(0, stress - 60) * 0.1);
    const shift = Math.round(Math.max(0, tension - 60) * 0.3 * amp);
    const next = {
      pressure: clamp(m.pressure + dp), alertness: clamp(m.alertness + da), fatigue: clamp(m.fatigue + df),
    };
    const nextTh = { defenseAt: clamp(th.defenseAt - shift, 30, 90), breakAt: clamp(th.breakAt - shift, 60, 100) };
    const restricted = [];
    const reasons = [];
    if (order >= 70 && v.order >= 55) {
      restricted.push('defy', 'retaliate');
      reasons.push(`macroOrder=${order}: high-order actor (order=${v.order}) avoids reckless defiance`);
    } else if (order >= 70 && v.autonomy >= 70 && v.selfProtect >= 60) {
      restricted.push('defy');
      reasons.push(`macroOrder=${order}: self-protective autonomist avoids open defiance`);
    }
    if (next.pressure >= nextTh.defenseAt && v.autonomy >= 65) {
      restricted.push('comply');
      reasons.push(`defense line ${nextTh.defenseAt} reached: autonomy=${v.autonomy} refuses to comply`);
    }
    const bad = new Set(restricted);
    constrainedActions[node.id] = {
      allowed: MACRO_ACTIONS.filter((a) => !bad.has(a)),
      restricted: MACRO_ACTIONS.filter((a) => bad.has(a)),
      reason: reasons.join('; ') || 'no macro restriction',
    };
    for (const key of ['defenseAt', 'breakAt']) {
      if (nextTh[key] === th[key]) continue;
      thresholdFlips.push({
        nodeId: node.id, key, from: th[key], to: nextTh[key],
        activeBefore: m.pressure >= th[key], activeAfter: next.pressure >= nextTh[key],
      });
    }
    deltas.push({
      nodeId: node.id, pressure: next.pressure - m.pressure, alertness: next.alertness - m.alertness,
      fatigue: next.fatigue - m.fatigue, defenseAt: nextTh.defenseAt - th.defenseAt, breakAt: nextTh.breakAt - th.breakAt,
    });
    Object.assign(m, next);
    Object.assign(th, nextTh);
  }
  return { ok: true, graph: dryRun ? graph : work, constrainedActions, thresholdFlips, deltas };
}

// ---- Module 01-02: Subject & Personality unified resolve / plan / apply contract ----
export const OC_MIND_MODULE_VERSION = '1.0.0';

function ocStable(val) {
  return JSON.stringify(val, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

export function ocGraphRevision(graph) {
  return createHash('sha256').update(ocStable(graph || {})).digest('hex').slice(0, 16);
}

function ocMajor(ver) {
  return String(ver || OC_MIND_MODULE_VERSION).split('.')[0];
}

export function resolveOcSubject(graph, {
  nodeId = '',
  observer = 'author',
  purpose = 'inspect',
  providerState = { enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality' },
} = {}) {
  const providerId = providerState?.providerId || 'studio.personality';
  const version = providerState?.version || OC_MIND_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version,
      affectedOperations: ['plan', 'apply', 'propagate'],
      preserved: { standaloneEditable: true, draftsPreserved: true },
    };
  }
  if (ocMajor(version) !== ocMajor(OC_MIND_MODULE_VERSION)) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version, expectedMajor: ocMajor(OC_MIND_MODULE_VERSION),
      affectedOperations: ['apply'],
      preserved: { readOnlyData: true, draftsPreserved: true },
    };
  }
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const target = (nodeId ? nodes.find((n) => n.id === nodeId) : nodes.find((n) => n.kind === 'oc') || nodes[0]) || null;
  if (!target) {
    return { ok: false, code: 'UNKNOWN_NODE', nodeId, providerId, version, ocRev: ocGraphRevision(graph) };
  }
  const ocRev = ocGraphRevision(graph);
  const canAuthor = observer === 'author';
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = edges.filter((e) => e.to === target.id).map((e) => ({ ...e, fromLabel: byId.get(e.from)?.label || e.from }));
  const outgoing = edges.filter((e) => e.from === target.id).map((e) => ({ ...e, toLabel: byId.get(e.to)?.label || e.to }));
  const beliefs = canAuthor ? {
    knows: [...(target.beliefs?.knows || [])],
    suspects: [...(target.beliefs?.suspects || [])],
    blindSpot: target.beliefs?.blindSpot || '',
  } : {
    knows: [...(target.beliefs?.knows || [])],
    suspects: [],
    blindSpot: '（作者私有视角已隐藏）',
  };
  const values = { ...(target.values || {}) };
  const traits = { ...(target.traits || {}) };
  const needs = { ...(target.needs || {}) };
  const metrics = { ...(target.metrics || {}) };
  const thresholds = { ...(target.thresholds || {}) };
  const facts = [
    ...(beliefs.knows || []).map((k) => ({ kind: 'belief:knows', source: `oc:${target.id}:beliefs`, text: k, visibility: 'public' })),
    ...(canAuthor
      ? (beliefs.suspects || []).map((s) => ({
        kind: 'belief:suspects', source: `oc:${target.id}:beliefs`, text: s, visibility: 'author',
      }))
      : []),
    ...(canAuthor && beliefs.blindSpot
      ? [{
        kind: 'belief:blindSpot', source: `oc:${target.id}:blindSpot`, text: beliefs.blindSpot, visibility: 'author',
      }]
      : []),
    ...(target.defense
      ? [{ kind: 'personality:defense', source: `oc:${target.id}:profile`, text: target.defense, visibility: 'public' }]
      : []),
  ];
  return {
    ok: true,
    schema: 'p1.oc_resolve.v1',
    providerId,
    version,
    ocRev,
    tick: Number(graph?.tick) || 0,
    preset: graph?.preset || 'dsmp_s2',
    ref: { kind: target.kind, id: target.id, label: target.label },
    node: canAuthor ? normalizeOcNode(target) : { ...normalizeOcNode(target), beliefs, weakness: '（受限）' },
    beliefs,
    values,
    traits,
    needs,
    metrics,
    thresholds,
    relations: { incoming, outgoing },
    facts,
    permissions: {
      observer,
      purpose,
      canInspectPrivateBeliefs: canAuthor,
      canEditValues: canAuthor,
      canEditRelation: canAuthor,
      canApply: canAuthor,
    },
    sources: [
      { type: 'oc_mind_graph', id: `oc_mind_graph_state@${ocRev}`, preset: graph?.preset || 'dsmp_s2', tick: Number(graph?.tick) || 0 },
    ],
    futures: previewThreeFutures(graph, target.id),
    operations: canAuthor ? ['inspect', 'edit_value', 'edit_belief', 'edit_relation', 'commit_oc'] : ['inspect_public'],
  };
}

function ocSummarizeDiff(beforeGraph, afterGraph) {
  const bNodes = new Map((beforeGraph?.nodes || []).map((n) => [n.id, n]));
  const aNodes = new Map((afterGraph?.nodes || []).map((n) => [n.id, n]));
  const nodeDiffs = [];
  for (const [id, after] of aNodes) {
    const before = bNodes.get(id);
    if (!before) continue;
    const metricDelta = {};
    for (const k of Object.keys(after.metrics || {})) {
      const d = (Number(after.metrics?.[k]) || 0) - (Number(before.metrics?.[k]) || 0);
      if (d !== 0) metricDelta[k] = d;
    }
    const valueDelta = {};
    for (const k of Object.keys(after.values || {})) {
      const d = (Number(after.values?.[k]) || 0) - (Number(before.values?.[k]) || 0);
      if (d !== 0) valueDelta[k] = d;
    }
    const blindSpotChanged = (after.beliefs?.blindSpot || '') !== (before.beliefs?.blindSpot || '');
    const defenseChanged = (after.defense || '') !== (before.defense || '');
    const knowsChanged = JSON.stringify(after.beliefs?.knows || []) !== JSON.stringify(before.beliefs?.knows || []);
    if (Object.keys(metricDelta).length || Object.keys(valueDelta).length || blindSpotChanged || defenseChanged || knowsChanged) {
      nodeDiffs.push({ id, label: after.label, metricDelta, valueDelta, blindSpotChanged, defenseChanged, knowsChanged });
    }
  }
  const bEdges = new Map((beforeGraph?.edges || []).map((e) => [e.id, e]));
  const aEdges = new Map((afterGraph?.edges || []).map((e) => [e.id, e]));
  const edgeDiffs = [];
  for (const [id, after] of aEdges) {
    const before = bEdges.get(id);
    if (!before) edgeDiffs.push({ id, from: after.from, to: after.to, kind: after.kind, weight: after.weight, change: 'added' });
    else if (before.kind !== after.kind || Number(before.weight) !== Number(after.weight) || before.channel !== after.channel) {
      edgeDiffs.push({
        id, from: after.from, to: after.to, kindBefore: before.kind, kindAfter: after.kind,
        weightBefore: Number(before.weight), weightAfter: Number(after.weight), change: 'updated',
      });
    }
  }
  for (const [id, before] of bEdges) {
    if (!aEdges.has(id)) edgeDiffs.push({ id, from: before.from, to: before.to, kind: before.kind, change: 'removed' });
  }
  return { nodeDiffs, edgeDiffs };
}

export function planOcEdit(graph, patch = {}, {
  expectedOcRev = null,
  observer = 'author',
  providerState = { enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality' },
  at = null,
  seed = 'oc-plan-v1',
} = {}) {
  const providerId = providerState?.providerId || 'studio.personality';
  const version = providerState?.version || OC_MIND_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version,
      affectedOperations: ['plan', 'apply'],
      preservedDraft: patch,
    };
  }
  if (ocMajor(version) !== ocMajor(OC_MIND_MODULE_VERSION)) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version,
      affectedOperations: ['apply'],
      preservedDraft: patch,
    };
  }
  if (observer !== 'author') {
    return { ok: false, code: 'FORBIDDEN_OBSERVER', observer, providerId, version };
  }
  const currentRev = ocGraphRevision(graph);
  if (expectedOcRev && expectedOcRev !== currentRev) {
    return { ok: false, code: 'STALE_OC_GRAPH', currentRev, expectedOcRev, preservedDraft: patch };
  }
  const draftGraph = cloneGraph(graph);
  const edited = applyOcGraphEdit(draftGraph, patch || {});
  if (!edited.ok) {
    return { ok: false, code: edited.code, currentRev, preservedDraft: patch };
  }
  const diff = ocSummarizeDiff(graph, edited.graph);
  const payload = {
    schema: 'p1.oc_plan.v1',
    providerId,
    version,
    baseRev: currentRev,
    targetRev: ocGraphRevision(edited.graph),
    at: at === null ? (Number(graph?.tick) || 0) : at,
    seed: String(seed || 'oc-plan-v1'),
    patch,
  };
  const planId = createHash('sha256').update(ocStable(payload)).digest('hex').slice(0, 20);
  return {
    ok: true,
    planId,
    plan: { ...payload, planId },
    writeOccurred: false,
    currentRev,
    nextRev: payload.targetRev,
    consequences: {
      diff,
      propagation: edited.propagation ? {
        sourceId: edited.propagation.sourceId,
        sourceLabel: edited.propagation.sourceLabel,
        triggeredReaction: edited.propagation.triggeredReaction,
        infoEvents: edited.propagation.infoEvents,
        topDeltas: (edited.propagation.deltas || []).slice(0, 5),
      } : null,
      futures: edited.futures || [],
      summary: `影响 ${diff.nodeDiffs.length} 位人物/节点，${diff.edgeDiffs.length} 条关系连线`
        + (edited.propagation?.triggeredReaction ? `；${edited.propagation.triggeredReaction}` : ''),
    },
    previewGraph: edited.graph,
  };
}

export function applyOcPlan(graph, {
  plan = null,
  commandId = '',
  expectedOcRev = null,
  authorization = null,
  receipts = {},
  providerState = { enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality' },
} = {}) {
  const providerId = providerState?.providerId || 'studio.personality';
  const version = providerState?.version || OC_MIND_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version, graph,
      affectedOperations: ['apply'], preservedDraft: plan?.patch || null,
    };
  }
  if (ocMajor(version) !== ocMajor(OC_MIND_MODULE_VERSION)) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version, graph,
      affectedOperations: ['apply'], preservedDraft: plan?.patch || null,
    };
  }
  const cmdId = String(commandId || '').trim();
  if (!cmdId || !/^[A-Za-z0-9_.:-]{1,96}$/.test(cmdId)) {
    return { ok: false, code: 'INVALID_COMMAND_ID', graph };
  }
  if (!plan?.planId || !plan?.patch) {
    return { ok: false, code: 'INVALID_PLAN', graph };
  }
  const prior = receipts && Object.hasOwn(receipts, cmdId) ? receipts[cmdId] : null;
  if (prior) {
    if (prior.planId === plan.planId) {
      return { ok: true, replayed: true, graph, receipt: prior, receipts };
    }
    return { ok: false, code: 'COMMAND_CONFLICT', graph, priorReceipt: prior };
  }
  if (!authorization || authorization.observer !== 'author') {
    return { ok: false, code: 'AUTHORIZATION_REQUIRED', graph };
  }
  const currentRev = ocGraphRevision(graph);
  const wantRev = expectedOcRev || plan.baseRev;
  if (wantRev && wantRev !== currentRev) {
    return { ok: false, code: 'STALE_OC_GRAPH', currentRev, expectedOcRev: wantRev, graph, preservedDraft: plan.patch };
  }
  const edited = applyOcGraphEdit(cloneGraph(graph), plan.patch);
  if (!edited.ok) return { ok: false, code: edited.code, graph };
  const afterRev = ocGraphRevision(edited.graph);
  const diff = ocSummarizeDiff(graph, edited.graph);
  const receipt = Object.freeze({
    schema: 'p1.oc_receipt.v1',
    commandId: cmdId,
    planId: plan.planId,
    providerId,
    version,
    domain: 'personality',
    op: String(plan.patch.op || ''),
    baseRev: currentRev,
    afterRev,
    tick: Number(edited.graph?.tick) || 0,
    committed: true,
    summary: `已提交 ${plan.patch.op}：人物变更 ${diff.nodeDiffs.length}，关系变更 ${diff.edgeDiffs.length}`,
  });
  const nextReceipts = { ...(receipts || {}), [cmdId]: receipt };
  return {
    ok: true, replayed: false, graph: edited.graph, propagation: edited.propagation,
    futures: edited.futures, receipt, receipts: nextReceipts, diff,
  };
}