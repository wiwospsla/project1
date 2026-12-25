// src/core/external_ego.mjs - Externalized Point-Line-Plane Ego connection framework.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Treats Story Ego (and Nation Ego alike) as an explicit, executable, confirmable, improvable,
// maintainable graph of:
//   - Points (nodes) : entities, stocks, switches, institutions, facts, foreshadows, icebergs
//   - Lines  (edges) : directed signal paths with weight, delayTicks, gateSwitch, enabled, status
//   - Planes (faces) : subsystem domains grouping points & lines with input/output contracts
// Signals ACTUALLY propagate along enabled lines every tick (with in-flight queue, cycle guard,
// damping, and two-way sync back to bound Actor/Scene/Switch/Iceberg state).

import { injectPulse } from './timescale_engine.mjs';

export const EGO_SCHEMA = 'p1.external_ego.v1';
export const EGO_STATUSES = Object.freeze(['draft', 'confirmed', 'disabled', 'broken']);
export const EGO_NODE_KINDS = Object.freeze([
  'actor', 'stock', 'scene', 'switch', 'exit', 'iceberg', 'bundle',
  'page', 'institution', 'fact', 'foreshadow', 'rule', 'custom',
]);
export const EGO_EDGE_KINDS = Object.freeze([
  'delta', 'pressure', 'flow', 'gate', 'opposition', 'foreshadow_link',
  'iceberg_link', 'chain', 'rule_effect', 'custom',
]);

export const EGO_STATUS_ZH = Object.freeze({
  draft: '待确认草案',
  confirmed: '已确认运行',
  disabled: '已停用',
  broken: '断链异常',
});

export const EGO_PLANE_ROLE_ZH = Object.freeze({
  state: '状态底座面',
  governance: '制度秩序面',
  conflict: '对立博弈面',
  narrative: '底账伏笔面',
  background: '冰山暗线面',
  presentation: '演出编排面',
});

const MAX_IN_FLIGHT = 64;
const MAX_SIGNAL_LOG = 60;
const MAX_PROP_STEPS = 24;
const MAX_DEPTH = 4;

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const safeId = (s, fallback = 'item') => String(s || fallback).trim().replace(/[^a-z0-9_.:-]/gi, '_').slice(0, 64) || fallback;

function defaultPlanes() {
  return {
    plane_state: {
      id: 'plane_state',
      label: '角色与现场状态面',
      role: 'state',
      status: 'confirmed',
      note: '承载角色存量、现场存量、出口封锁与开关，是所有信号最终落账的物理底座。',
    },
    plane_governance: {
      id: 'plane_governance',
      label: '制度与秩序面（国家骨架）',
      role: 'governance',
      status: 'confirmed',
      note: '承载正式法令、民间潜规则、集体行动摩擦与合法性压力的点线面。',
    },
    plane_conflict: {
      id: 'plane_conflict',
      label: '对立与博弈面',
      role: 'conflict',
      status: 'confirmed',
      note: '承载角色/阵营之间的有向施压、阻尼与反馈耦合。',
    },
    plane_narrative: {
      id: 'plane_narrative',
      label: '底账与伏笔面',
      role: 'narrative',
      status: 'confirmed',
      note: '承载已发生事实（Fabula）、契诃夫之枪与公开/隐藏流转路径。',
    },
    plane_iceberg: {
      id: 'plane_iceberg',
      label: '冰山与暗线面',
      role: 'background',
      status: 'confirmed',
      note: '承载水下低算力公因子及其冒尖/出水触发路径。',
    },
    plane_presentation: {
      id: 'plane_presentation',
      label: '演出与结合体面',
      role: 'presentation',
      status: 'confirmed',
      note: '承载事件结合体、磁吸链与事件页的挂载关系。',
    },
  };
}

export function createEmptyExternalEgo() {
  return {
    schema: EGO_SCHEMA,
    tick: 0,
    nextSeq: 1,
    planes: defaultPlanes(),
    nodes: {},
    edges: {},
    inFlight: [],
    signalLog: [],
    lastAudit: null,
  };
}

export function ensureExternalEgo(raw) {
  if (raw && raw.schema === EGO_SCHEMA && raw.nodes && raw.edges && raw.planes) {
    return {
      ...createEmptyExternalEgo(),
      ...raw,
      planes: { ...defaultPlanes(), ...raw.planes },
      nodes: { ...raw.nodes },
      edges: { ...raw.edges },
      inFlight: Array.isArray(raw.inFlight) ? raw.inFlight.slice(-MAX_IN_FLIGHT) : [],
      signalLog: Array.isArray(raw.signalLog) ? raw.signalLog.slice(-MAX_SIGNAL_LOG) : [],
    };
  }
  return createEmptyExternalEgo();
}

function allocEgoId(ego, prefix, dict) {
  let seq = Math.max(1, Math.trunc(Number(ego.nextSeq) || 1));
  let id = `${prefix}_${seq}`;
  while (dict && Object.prototype.hasOwnProperty.call(dict, id)) {
    seq += 1;
    id = `${prefix}_${seq}`;
  }
  return { id, nextSeq: seq + 1 };
}

function mergeAutoNode(nodes, spec) {
  const prev = nodes[spec.id];
  if (!prev) {
    nodes[spec.id] = {
      id: spec.id,
      kind: EGO_NODE_KINDS.includes(spec.kind) ? spec.kind : 'custom',
      label: String(spec.label || spec.id).slice(0, 64),
      planeId: spec.planeId || 'plane_state',
      status: spec.status || 'confirmed',
      value: round2(spec.value ?? 0),
      min: Number.isFinite(Number(spec.min)) ? Number(spec.min) : 0,
      max: Number.isFinite(Number(spec.max)) ? Number(spec.max) : 100,
      sourceRef: spec.sourceRef || null,
      origin: 'auto',
      note: String(spec.note || '').slice(0, 140),
    };
    return;
  }
  // Preserve user edits (label/planeId/status/note) while refreshing live value & sourceRef.
  nodes[spec.id] = {
    ...prev,
    value: spec.keepValue ? prev.value : round2(spec.value ?? prev.value),
    sourceRef: spec.sourceRef || prev.sourceRef,
    label: prev.edited ? prev.label : String(spec.label || prev.label).slice(0, 64),
  };
}

function mergeAutoEdge(edges, spec) {
  const prev = edges[spec.id];
  if (!prev) {
    edges[spec.id] = {
      id: spec.id,
      from: spec.from,
      to: spec.to,
      kind: EGO_EDGE_KINDS.includes(spec.kind) ? spec.kind : 'delta',
      label: String(spec.label || `${spec.from} -> ${spec.to}`).slice(0, 72),
      planeId: spec.planeId || 'plane_state',
      weight: round2(spec.weight ?? 0.35),
      delayTicks: Math.max(0, Math.min(20, Math.trunc(Number(spec.delayTicks) || 0))),
      gateSwitch: String(spec.gateSwitch || '').trim(),
      enabled: spec.enabled !== false,
      status: spec.status || 'draft',
      lastFiredTick: null,
      fireCount: 0,
      lastDelta: 0,
      origin: 'auto',
      note: String(spec.note || '').slice(0, 140),
    };
    return;
  }
  // Never overwrite user-maintained weight/delay/gate/enabled/status/fire stats.
  edges[spec.id] = { ...prev };
}

// Harvest live StudioState + StoryProcess into ONE unified executable Ego graph without wiping edits.
export function syncExternalEgoFromStudio(studioState = {}, { sp = null } = {}) {
  const base = ensureExternalEgo(studioState?.ego);
  const planes = { ...base.planes };
  const nodes = { ...base.nodes };
  const edges = { ...base.edges };

  const activeSceneId = studioState?.activeSceneId || Object.keys(studioState?.scenes || {})[0] || '';
  const activeActorId = studioState?.activeActorId || Object.keys(studioState?.actors || {})[0] || '';
  const primarySceneRumorId = activeSceneId ? `n_stock_${activeSceneId}_rumor` : '';
  const primarySceneAlertId = activeSceneId ? `n_stock_${activeSceneId}_alertLevel` : '';
  const primaryActorArousalId = activeActorId ? `n_stock_${activeActorId}_arousal` : '';
  const primaryActorSafetyId = activeActorId ? `n_stock_${activeActorId}_safety` : '';
  const primaryActorExposureId = activeActorId ? `n_stock_${activeActorId}_exposure` : '';

  // 1) Actors & their stocks
  for (const actor of Object.values(studioState?.actors || {})) {
    const aNodeId = `n_actor_${safeId(actor.id)}`;
    mergeAutoNode(nodes, {
      id: aNodeId, kind: 'actor', label: `角色:${actor.name}`,
      planeId: 'plane_state', status: 'confirmed', value: 50,
      sourceRef: { scope: 'actor', id: actor.id },
      note: actor.defense ? `防御=${actor.defense}` : '',
    });
    for (const [fullKey, st] of Object.entries(actor?.dynamics?.stocks || {})) {
      const shortKey = fullKey.includes('.') ? fullKey.split('.')[1] : fullKey;
      const nId = `n_stock_${safeId(actor.id)}_${safeId(shortKey)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'stock', label: `${actor.name}.${st.label || shortKey}`,
        planeId: 'plane_state', status: 'confirmed', value: st.value ?? 0,
        sourceRef: { scope: 'actor_stock', actorId: actor.id, stockId: fullKey, key: shortKey },
      });
    }
    // Wire core internal actor stock coupling so actor dynamics visibly form a real graph
    const aArousalId = `n_stock_${safeId(actor.id)}_arousal`;
    const aAlertId = `n_stock_${safeId(actor.id)}_alertness`;
    const aSafetyId = `n_stock_${safeId(actor.id)}_safety`;
    const aExposeId = `n_stock_${safeId(actor.id)}_exposure`;
    if (nodes[aArousalId] && nodes[aAlertId]) {
      mergeAutoEdge(edges, {
        id: `e_act_arousal_alert_${safeId(actor.id)}`,
        from: aArousalId, to: aAlertId, kind: 'delta',
        label: `${actor.name}张力->警觉`, planeId: 'plane_state',
        weight: 0.35, delayTicks: 0, status: 'confirmed',
        note: '角色内部状态传导：张力升高拉动警觉',
      });
    }
    if (nodes[aAlertId] && nodes[aExposeId]) {
      mergeAutoEdge(edges, {
        id: `e_act_alert_expose_${safeId(actor.id)}`,
        from: aAlertId, to: aExposeId, kind: 'pressure',
        label: `${actor.name}警觉->暴露约束`, planeId: 'plane_state',
        weight: -0.15, delayTicks: 0, status: 'confirmed',
        note: '警觉升高会收紧举动并降低即时暴露增速',
      });
    }
    if (nodes[aExposeId] && nodes[aSafetyId]) {
      mergeAutoEdge(edges, {
        id: `e_act_expose_safety_${safeId(actor.id)}`,
        from: aExposeId, to: aSafetyId, kind: 'pressure',
        label: `${actor.name}暴露->安全感下降`, planeId: 'plane_state',
        weight: -0.25, delayTicks: 1, status: 'confirmed',
        note: '暴露度上升会在下一拍压低安全感',
      });
    }
    const defKey = `${actor.id}_defending`;
    const defOn = Boolean(actor?.dynamics?.switches?.[defKey]);
    const defSwId = `n_sw_${safeId(defKey)}`;
    mergeAutoNode(nodes, {
      id: defSwId, kind: 'switch', label: `开关:${actor.name}防御态`,
      planeId: 'plane_state', status: 'confirmed', value: defOn ? 100 : 0,
      sourceRef: { scope: 'actor_switch', actorId: actor.id, key: defKey },
    });
    const arousalId = `n_stock_${safeId(actor.id)}_arousal`;
    if (nodes[arousalId]) {
      mergeAutoEdge(edges, {
        id: `e_def_${safeId(actor.id)}`,
        from: arousalId, to: defSwId, kind: 'gate',
        label: `${actor.name}张力->防御门`, planeId: 'plane_state',
        weight: 0.9, delayTicks: 0, status: 'confirmed',
        note: '高张力推动防御态锁存',
      });
    }
  }

  // 2) Scenes, stocks, exits & background flows
  for (const sc of Object.values(studioState?.scenes || {})) {
    const scNodeId = `n_scene_${safeId(sc.id)}`;
    mergeAutoNode(nodes, {
      id: scNodeId, kind: 'scene', label: `场景:${sc.name}`,
      planeId: 'plane_state', status: 'confirmed', value: 50,
      sourceRef: { scope: 'scene', id: sc.id },
      note: `可见性=${sc.visibility || 'semi_private'} · 在场=${(sc.occupants || []).length}`,
    });
    for (const [fullKey, st] of Object.entries(sc?.dynamics?.stocks || {})) {
      const shortKey = fullKey.includes('.') ? fullKey.split('.')[1] : fullKey;
      const nId = `n_stock_${safeId(sc.id)}_${safeId(shortKey)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'stock', label: `${sc.name}.${st.label || shortKey}`,
        planeId: 'plane_state', status: 'confirmed', value: st.value ?? 0,
        sourceRef: { scope: 'scene_stock', sceneId: sc.id, stockId: fullKey, key: shortKey },
      });
    }
    for (const fl of sc?.dynamics?.flows || []) {
      const fromKey = String(fl.from || '').includes('.') ? fl.from.split('.')[1] : fl.from;
      const toKey = String(fl.to || '').includes('.') ? fl.to.split('.')[1] : fl.to;
      const fromId = `n_stock_${safeId(sc.id)}_${safeId(fromKey)}`;
      const toId = `n_stock_${safeId(sc.id)}_${safeId(toKey)}`;
      mergeAutoEdge(edges, {
        id: `e_flow_${safeId(sc.id)}_${safeId(fl.id)}`,
        from: fromId, to: toId, kind: 'flow',
        label: fl.label || `${fromKey}->${toKey}`, planeId: 'plane_state',
        weight: round2(fl.rate ?? 0.25), delayTicks: Math.trunc(Number(fl.delay) || 0),
        status: 'confirmed', note: '从场景动力学真实抽出的延迟传导边',
      });
    }
    for (const ex of sc?.exits || []) {
      const exId = `n_exit_${safeId(sc.id)}_${safeId(ex.id || ex.label)}`;
      const swKey = String(ex.lockSwitch || '').trim();
      const locked = Boolean(swKey && (studioState?.switches?.[swKey] || sc?.selfSwitches?.[swKey]));
      mergeAutoNode(nodes, {
        id: exId, kind: 'exit', label: `出口:${ex.label || ex.id}`,
        planeId: 'plane_state', status: 'confirmed', value: locked ? 100 : 0,
        sourceRef: { scope: 'exit', sceneId: sc.id, lockSwitch: swKey },
        note: swKey ? `门锁开关=${swKey}` : '无门锁',
      });
    }
  }

  // 3) Global switches
  for (const [k, val] of Object.entries(studioState?.switches || {})) {
    const nId = `n_gsw_${safeId(k)}`;
    mergeAutoNode(nodes, {
      id: nId, kind: 'switch', label: `全局开关:${k}`,
      planeId: 'plane_state', status: 'confirmed', value: val ? 100 : 0,
      sourceRef: { scope: 'switch', key: k },
    });
  }

  // 4) Iceberg nodes & passiveFactor edges
  const cube = studioState?.cube || {};
  for (const ice of Object.values(cube.icebergNodes || {})) {
    const nId = `n_ice_${safeId(ice.id)}`;
    mergeAutoNode(nodes, {
      id: nId, kind: 'iceberg', label: `冰山:${ice.label}`,
      planeId: 'plane_iceberg', status: 'confirmed', value: ice.emergence ?? 0,
      sourceRef: { scope: 'iceberg', id: ice.id },
      note: `水层=${ice.waterLevel} rate=${ice.ratePerTick || 0}`,
    });
    for (let idx = 0; idx < (ice.passiveFactors || []).length; idx += 1) {
      const pf = ice.passiveFactors[idx];
      const tgt = String(pf.target || '').trim();
      let toId = '';
      if (tgt.startsWith('switch:')) toId = `n_gsw_${safeId(tgt.slice(7))}`;
      else if (tgt.startsWith('scene.') && activeSceneId) toId = `n_stock_${safeId(activeSceneId)}_${safeId(tgt.slice(6))}`;
      else if (tgt.startsWith('actor.') && activeActorId) toId = `n_stock_${safeId(activeActorId)}_${safeId(tgt.slice(6))}`;
      else if (tgt.includes('.')) {
        const [sid, key] = tgt.split('.');
        toId = `n_stock_${safeId(sid)}_${safeId(key)}`;
      }
      if (toId) {
        mergeAutoEdge(edges, {
          id: `e_ice_pf_${safeId(ice.id)}_${idx}`,
          from: nId, to: toId, kind: 'iceberg_link',
          label: `冰山暗推:${tgt}`, planeId: 'plane_iceberg',
          weight: round2((Number(pf.delta) || 0) / 10 || 0.2),
          delayTicks: 0, status: 'confirmed',
          note: `源冰山=${ice.label} delta=${pf.delta || 0}`,
        });
      }
    }
  }

  // 5) FacetBundles & magnet ports.out edges
  for (const b of Object.values(cube.facetBundles || {})) {
    const nId = `n_bnd_${safeId(b.id)}`;
    mergeAutoNode(nodes, {
      id: nId, kind: 'bundle', label: `结合体:${b.label}`,
      planeId: 'plane_presentation', status: 'confirmed', value: 50,
      sourceRef: { scope: 'bundle', id: b.id },
      note: `形态=${b.form || 'dialogue'}`,
    });
    if (b.icebergRef) {
      mergeAutoEdge(edges, {
        id: `e_ice_bnd_${safeId(b.id)}`,
        from: `n_ice_${safeId(b.icebergRef)}`, to: nId, kind: 'iceberg_link',
        label: `出水触发:${b.label}`, planeId: 'plane_presentation',
        weight: 0.75, delayTicks: 0, status: 'confirmed',
      });
    }
    for (const outRef of b.ports?.out || []) {
      const targetId = typeof outRef === 'string' ? outRef : outRef?.targetId;
      if (targetId) {
        mergeAutoEdge(edges, {
          id: `e_port_${safeId(b.id)}_${safeId(targetId)}`,
          from: nId, to: `n_bnd_${safeId(targetId)}`, kind: 'chain',
          label: `磁吸连线:${b.id}->${targetId}`, planeId: 'plane_presentation',
          weight: 0.8, delayTicks: 0, status: 'confirmed',
        });
      }
    }
  }

  // 6) StoryProcess governance / opposition / foreshadows / fabula (turn dead text into REAL graph!)
  const story = sp || studioState?.storyProcess || null;
  if (story) {
    for (const inst of story.institutions || []) {
      const nId = `n_inst_${safeId(inst.id)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'institution', label: `制度:${inst.name.slice(0, 26)}`,
        planeId: 'plane_governance', status: 'draft', value: 35,
        sourceRef: { scope: 'institution', id: inst.id }, keepValue: true,
        note: inst.failureMode || inst.tension || '',
      });
      if (primarySceneAlertId && nodes[primarySceneAlertId]) {
        mergeAutoEdge(edges, {
          id: `e_inst_alert_${safeId(inst.id)}`,
          from: nId, to: primarySceneAlertId, kind: 'pressure',
          label: `制度摩擦->现场警戒`, planeId: 'plane_governance',
          weight: 0.22, delayTicks: 1, status: 'draft',
          note: `待确认契约：${inst.tension?.slice(0, 48) || ''}`,
        });
      }
    }
    for (let i = 0; i < (story.webOfOpposition || []).length; i += 1) {
      const opp = story.webOfOpposition[i];
      const nId = `n_opp_${safeId(opp.from)}_${safeId(opp.to)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'rule', label: `对立:${opp.from}⊥${opp.to}`,
        planeId: 'plane_conflict', status: 'draft', value: 40,
        sourceRef: { scope: 'opposition', from: opp.from, to: opp.to }, keepValue: true,
        note: opp.tension || '',
      });
      if (primaryActorArousalId && nodes[primaryActorArousalId]) {
        mergeAutoEdge(edges, {
          id: `e_opp_arousal_${safeId(opp.from)}_${safeId(opp.to)}`,
          from: nId, to: primaryActorArousalId, kind: 'opposition',
          label: `对立施压->焦点张力`, planeId: 'plane_conflict',
          weight: 0.18, delayTicks: 0, status: 'draft',
          note: opp.pressurePoint || '',
        });
      }
    }
    for (const gun of story.foreshadows || []) {
      const nId = `n_gun_${safeId(gun.id)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'foreshadow', label: `伏笔:${gun.plant.slice(0, 22)}`,
        planeId: 'plane_narrative', status: gun.status === 'paid_off' ? 'confirmed' : 'draft',
        value: gun.status === 'paid_off' ? 100 : 25,
        sourceRef: { scope: 'foreshadow', id: gun.id }, keepValue: true,
        note: `回收目标=${gun.target}`,
      });
      if (primarySceneRumorId && nodes[primarySceneRumorId] && gun.status === 'planted') {
        mergeAutoEdge(edges, {
          id: `e_gun_rumor_${safeId(gun.id)}`,
          from: nId, to: primarySceneRumorId, kind: 'foreshadow_link',
          label: `伏笔暗涌->传闻`, planeId: 'plane_narrative',
          weight: 0.12, delayTicks: 1, status: 'draft',
          note: `待回收：${gun.target}`,
        });
      }
    }
    for (const fact of story.fabula || []) {
      const nId = `n_fact_${safeId(fact.id)}`;
      mergeAutoNode(nodes, {
        id: nId, kind: 'fact', label: `底账:${fact.fact.slice(0, 22)}`,
        planeId: 'plane_narrative', status: fact.public ? 'confirmed' : 'draft',
        value: fact.public ? 80 : 30,
        sourceRef: { scope: 'fabula', id: fact.id }, keepValue: true,
        note: fact.public ? '公开事实' : '非公开底账（反讽差）',
      });
      if (!fact.public && primaryActorExposureId && nodes[primaryActorExposureId]) {
        mergeAutoEdge(edges, {
          id: `e_fact_exp_${safeId(fact.id)}`,
          from: nId, to: primaryActorExposureId, kind: 'foreshadow_link',
          label: `隐匿底账->暴露风险`, planeId: 'plane_narrative',
          weight: 0.1, delayTicks: 2, status: 'draft',
          note: '若未确认或已公开，可在 Ego 台停用此线',
        });
      }
    }
  }

  // 7) Coupling bridge: scene rumor/alert -> actor safety/arousal so planes connect into a real loop.
  if (primarySceneAlertId && primaryActorSafetyId && nodes[primarySceneAlertId] && nodes[primaryActorSafetyId]) {
    mergeAutoEdge(edges, {
      id: 'e_core_alert_safety',
      from: primarySceneAlertId, to: primaryActorSafetyId, kind: 'pressure',
      label: '现场警戒->安全感下降', planeId: 'plane_state',
      weight: -0.25, delayTicks: 0, status: 'confirmed',
      note: '跨面负反馈核心线',
    });
  }

  const nextEgo = { ...base, planes, nodes, edges };
  nextEgo.lastAudit = auditExternalEgo(nextEgo);
  return nextEgo;
}

// Push a changed Ego node value back into its bound live StudioState object when applicable.
function applyNodeDeltaToStudio(state, node, delta) {
  if (!state || !node?.sourceRef || !delta) return state;
  const ref = node.sourceRef;
  if (ref.scope === 'actor_stock' && state.actors?.[ref.actorId]) {
    const actor = state.actors[ref.actorId];
    const r = injectPulse(actor.dynamics, {
      stockId: ref.stockId || `${ref.actorId}.${ref.key}`,
      delta,
      reason: `ego:${node.id}`,
    });
    if (r.ok) {
      return { ...state, actors: { ...state.actors, [ref.actorId]: { ...actor, dynamics: r.state } } };
    }
  }
  if (ref.scope === 'scene_stock' && state.scenes?.[ref.sceneId]) {
    const sc = state.scenes[ref.sceneId];
    const r = injectPulse(sc.dynamics, {
      stockId: ref.stockId || `${ref.sceneId}.${ref.key}`,
      delta,
      reason: `ego:${node.id}`,
    });
    if (r.ok) {
      return { ...state, scenes: { ...state.scenes, [ref.sceneId]: { ...sc, dynamics: r.state } } };
    }
  }
  if (ref.scope === 'switch' && ref.key) {
    return { ...state, switches: { ...(state.switches || {}), [ref.key]: node.value >= 50 } };
  }
  if (ref.scope === 'iceberg' && state.cube?.icebergNodes?.[ref.id]) {
    const ice = state.cube.icebergNodes[ref.id];
    const nextEm = clamp((ice.emergence || 0) + delta);
    return {
      ...state,
      cube: {
        ...state.cube,
        icebergNodes: {
          ...state.cube.icebergNodes,
          [ref.id]: { ...ice, emergence: nextEm },
        },
      },
    };
  }
  return state;
}

// Actually propagate signals along enabled Ego edges (with delay queue, gate switch & loop guard).
export function propagateEgoSignal(studioState, {
  sourceNodeId = '',
  signal = 0,
  ticks = 0,
  syncBack = true,
  commit = true,
  reason = 'pulse',
} = {}) {
  const baseEgo = ensureExternalEgo(studioState?.ego);
  const nextTick = (baseEgo.tick || 0) + Math.max(0, Math.trunc(Number(ticks) || 0));
  const nodes = Object.fromEntries(Object.entries(baseEgo.nodes).map(([k, v]) => [k, { ...v }]));
  const edges = Object.fromEntries(Object.entries(baseEgo.edges).map(([k, v]) => [k, { ...v }]));
  const inFlight = baseEgo.inFlight.map((x) => ({ ...x }));
  const queue = [];
  const remainingFlight = [];
  const fired = [];
  const blocked = [];
  let nextStudio = studioState ? { ...studioState } : null;

  // Release arrived delayed signals
  for (const sig of inFlight) {
    if (sig.arriveTick <= nextTick) {
      queue.push({ ...sig, depth: sig.depth || 0 });
    } else {
      remainingFlight.push(sig);
    }
  }
  // Enqueue initial impulse if provided
  if (sourceNodeId && nodes[sourceNodeId] && Number(signal) !== 0) {
    const curVal = nodes[sourceNodeId].value || 0;
    const min = nodes[sourceNodeId].min ?? 0;
    const max = nodes[sourceNodeId].max ?? 100;
    const applied = round2(clamp(curVal + Number(signal), min, max) - curVal);
    nodes[sourceNodeId].value = clamp(curVal + applied, min, max);
    if (syncBack && commit && nextStudio) {
      nextStudio = applyNodeDeltaToStudio(nextStudio, nodes[sourceNodeId], applied);
    }
    queue.push({ nodeId: sourceNodeId, delta: Number(signal), depth: 0, viaEdgeId: null, reason });
  }

  let steps = 0;
  const visitedEdgeDepth = new Set();
  while (queue.length > 0 && steps < MAX_PROP_STEPS) {
    const cur = queue.shift();
    if (!cur || !nodes[cur.nodeId] || Math.abs(cur.delta) < 0.05 || cur.depth >= MAX_DEPTH) continue;
    const outgoing = Object.values(edges).filter((e) => e.from === cur.nodeId);
    for (const edge of outgoing) {
      if (!edge.enabled || edge.status === 'disabled') {
        blocked.push({ edgeId: edge.id, reason: 'disabled' });
        continue;
      }
      const target = nodes[edge.to];
      if (!target) {
        edge.status = 'broken';
        blocked.push({ edgeId: edge.id, reason: 'missing_target' });
        continue;
      }
      if (edge.gateSwitch) {
        const swOn = Boolean(nextStudio?.switches?.[edge.gateSwitch] || nodes[`n_gsw_${safeId(edge.gateSwitch)}`]?.value >= 50);
        if (!swOn) {
          blocked.push({ edgeId: edge.id, reason: `gate_closed:${edge.gateSwitch}` });
          continue;
        }
      }
      const visitKey = `${edge.id}@${cur.depth}`;
      if (visitedEdgeDepth.has(visitKey)) continue;
      visitedEdgeDepth.add(visitKey);

      const outDelta = round2(cur.delta * (Number(edge.weight) || 0));
      if (Math.abs(outDelta) < 0.05) continue;

      if (edge.delayTicks > 0 && cur.viaEdgeId !== edge.id) {
        remainingFlight.push({
          nodeId: target.id,
          delta: outDelta,
          arriveTick: nextTick + edge.delayTicks,
          depth: cur.depth + 1,
          viaEdgeId: edge.id,
          reason: `delay:${edge.id}`,
        });
        fired.push({
          tick: nextTick, edgeId: edge.id, from: edge.from, to: edge.to,
          delta: outDelta, queuedForTick: nextTick + edge.delayTicks, reason: cur.reason,
        });
        if (commit) {
          edge.lastFiredTick = nextTick;
          edge.fireCount = (edge.fireCount || 0) + 1;
          edge.lastDelta = outDelta;
        }
        steps += 1;
        continue;
      }

      const prevVal = target.value || 0;
      const nextVal = clamp(prevVal + outDelta, target.min ?? 0, target.max ?? 100);
      const actualDelta = round2(nextVal - prevVal);
      target.value = nextVal;
      if (syncBack && commit && nextStudio && actualDelta !== 0) {
        nextStudio = applyNodeDeltaToStudio(nextStudio, target, actualDelta);
      }
      fired.push({
        tick: nextTick, edgeId: edge.id, from: edge.from, to: edge.to,
        delta: actualDelta, queuedForTick: null, reason: cur.reason,
      });
      if (commit) {
        edge.lastFiredTick = nextTick;
        edge.fireCount = (edge.fireCount || 0) + 1;
        edge.lastDelta = actualDelta;
      }
      queue.push({ nodeId: target.id, delta: outDelta, depth: cur.depth + 1, viaEdgeId: edge.id, reason: edge.id });
      steps += 1;
    }
  }

  const nextLog = commit
    ? [...baseEgo.signalLog, ...fired].slice(-MAX_SIGNAL_LOG)
    : baseEgo.signalLog;
  const nextEgo = {
    ...baseEgo,
    tick: commit ? nextTick : baseEgo.tick,
    nodes,
    edges,
    inFlight: commit ? remainingFlight.slice(-MAX_IN_FLIGHT) : baseEgo.inFlight,
    signalLog: nextLog,
  };
  nextEgo.lastAudit = auditExternalEgo(nextEgo);

  if (commit && nextStudio) nextStudio.ego = nextEgo;
  return {
    ok: true,
    tick: nextTick,
    fired,
    blocked,
    queuedCount: remainingFlight.length,
    ego: nextEgo,
    state: nextStudio,
  };
}

// Step all active Ego planes by ticks: release delayed signals + gentle governance/conflict pulses.
export function stepExternalEgo(studioState, { ticks = 1, eventText = '', sp = null } = {}) {
  const synced = syncExternalEgoFromStudio(studioState, { sp });
  const curState = { ...studioState, ego: synced };
  const activeCount = Object.values(synced.edges).filter((e) => e.enabled && e.status !== 'disabled').length;
  if (activeCount === 0) {
    return { ok: true, fired: [], blocked: [], queuedCount: 0, ego: synced, state: curState };
  }
  const hasAction = Boolean(String(eventText || '').trim());
  const activeInst = Object.values(synced.nodes).find((n) => n.kind === 'institution');
  const activeOpp = Object.values(synced.nodes).find((n) => n.kind === 'rule' && n.planeId === 'plane_conflict');
  const activeIce = Object.values(synced.nodes).find((n) => n.kind === 'iceberg' && n.value > 0);
  const seedNode = (hasAction && activeOpp) || activeInst || activeIce || null;
  return propagateEgoSignal(curState, {
    sourceNodeId: seedNode ? seedNode.id : '',
    signal: seedNode ? (hasAction ? 6 : 3) : 0,
    ticks,
    syncBack: true,
    commit: true,
    reason: hasAction ? 'turn_action' : 'world_tick',
  });
}

// Detect simple directed cycles (up to length 5) so healthy negative vs runaway positive loops surface.
function detectCycles(nodes, edges) {
  const adj = {};
  for (const e of Object.values(edges)) {
    if (!e.enabled || e.status === 'disabled' || !nodes[e.from] || !nodes[e.to]) continue;
    (adj[e.from] = adj[e.from] || []).push(e);
  }
  const seen = new Set();
  const cycles = [];
  for (const startId of Object.keys(adj)) {
    const stack = [{ id: startId, path: [startId], sign: 1 }];
    while (stack.length > 0 && cycles.length < 12) {
      const cur = stack.pop();
      for (const e of adj[cur.id] || []) {
        const nextSign = cur.sign * (e.weight < 0 ? -1 : 1);
        if (e.to === startId && cur.path.length >= 2) {
          const canon = [...cur.path].sort().join('>');
          if (!seen.has(canon)) {
            seen.add(canon);
            cycles.push({ nodes: [...cur.path, startId], polarity: nextSign < 0 ? 'negative' : 'positive' });
          }
        } else if (!cur.path.includes(e.to) && cur.path.length < 5) {
          stack.push({ id: e.to, path: [...cur.path, e.to], sign: nextSign });
        }
      }
    }
  }
  return cycles;
}

// Structural audit: surfaces broken lines, orphan points, draft unconfirmed items, dead planes & cycles.
export function auditExternalEgo(egoInput) {
  const ego = ensureExternalEgo(egoInput);
  const nodeIds = new Set(Object.keys(ego.nodes));
  const degree = {};
  const brokenEdges = [];
  const disabledEdges = [];
  const draftEdges = [];
  const planeEdgeCount = {};

  for (const pid of Object.keys(ego.planes)) planeEdgeCount[pid] = 0;

  for (const e of Object.values(ego.edges)) {
    if (!e.enabled || e.status === 'disabled') {
      disabledEdges.push(e.id);
      continue;
    }
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      brokenEdges.push({ id: e.id, from: e.from, to: e.to, label: e.label });
      continue;
    }
    degree[e.from] = (degree[e.from] || 0) + 1;
    degree[e.to] = (degree[e.to] || 0) + 1;
    planeEdgeCount[e.planeId] = (planeEdgeCount[e.planeId] || 0) + 1;
    if (e.status === 'draft') draftEdges.push(e.id);
  }

  const orphanNodes = [];
  const draftNodes = [];
  for (const n of Object.values(ego.nodes)) {
    if (n.status === 'draft') draftNodes.push(n.id);
    if (!degree[n.id]) orphanNodes.push({ id: n.id, label: n.label, kind: n.kind, planeId: n.planeId });
  }

  const deadPlanes = Object.values(ego.planes)
    .filter((p) => !planeEdgeCount[p.id])
    .map((p) => ({ id: p.id, label: p.label }));

  const cycles = detectCycles(ego.nodes, ego.edges);
  const penalty = brokenEdges.length * 15
    + Math.min(25, orphanNodes.length * 2)
    + Math.min(20, draftEdges.length * 2)
    + Math.min(15, deadPlanes.length * 3);
  const healthScore = clamp(100 - penalty, 0, 100);

  const recommendations = [];
  if (brokenEdges.length) recommendations.push(`修复 ${brokenEdges.length} 条断链（目标或起点节点已删）`);
  if (draftEdges.length || draftNodes.length) {
    recommendations.push(`有 ${draftNodes.length} 个点、${draftEdges.length} 条线处于待确认草案，请核对后点确认`);
  }
  if (orphanNodes.length) recommendations.push(`有 ${orphanNodes.length} 个孤立点未接入任何启用连线，可补线或停用`);
  if (deadPlanes.length) recommendations.push(`有 ${deadPlanes.length} 个运转面暂无有效连线`);
  const posCycles = cycles.filter((c) => c.polarity === 'positive').length;
  if (posCycles > 0) recommendations.push(`检测到 ${posCycles} 个正反馈回路，注意核查阻尼/权重避免失控`);

  return {
    nodeCount: Object.keys(ego.nodes).length,
    edgeCount: Object.keys(ego.edges).length,
    planeCount: Object.keys(ego.planes).length,
    inFlightCount: ego.inFlight.length,
    brokenEdges,
    disabledEdges,
    orphanNodes,
    draftNodes,
    draftEdges,
    deadPlanes,
    cycles,
    healthScore,
    recommendations,
  };
}

// CRUD & Maintenance helpers (confirmable, improvable, maintainable).
export function upsertEgoPlane(egoInput, raw = {}) {
  const ego = ensureExternalEgo(egoInput);
  const id = raw.id ? safeId(raw.id, 'plane') : allocEgoId(ego, 'plane', ego.planes).id;
  const prev = ego.planes[id];
  const plane = {
    id,
    label: String(raw.label || prev?.label || id).slice(0, 48),
    role: EGO_PLANE_ROLE_ZH[raw.role] ? raw.role : (prev?.role || 'governance'),
    status: EGO_STATUSES.includes(raw.status) ? raw.status : (prev?.status || 'draft'),
    note: String(raw.note ?? prev?.note ?? '').slice(0, 140),
  };
  const next = { ...ego, nextSeq: ego.nextSeq + (raw.id ? 0 : 1), planes: { ...ego.planes, [id]: plane } };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, id, ego: next };
}

export function upsertEgoNode(egoInput, raw = {}) {
  const ego = ensureExternalEgo(egoInput);
  const alloc = raw.id ? { id: safeId(raw.id, 'n_custom'), nextSeq: ego.nextSeq } : allocEgoId(ego, 'n_custom', ego.nodes);
  const prev = ego.nodes[alloc.id];
  const node = {
    id: alloc.id,
    kind: EGO_NODE_KINDS.includes(raw.kind) ? raw.kind : (prev?.kind || 'custom'),
    label: String(raw.label || prev?.label || alloc.id).slice(0, 64),
    planeId: raw.planeId && ego.planes[raw.planeId] ? raw.planeId : (prev?.planeId || 'plane_governance'),
    status: EGO_STATUSES.includes(raw.status) ? raw.status : (prev?.status || 'draft'),
    value: clamp(raw.value ?? prev?.value ?? 50, raw.min ?? prev?.min ?? 0, raw.max ?? prev?.max ?? 100),
    min: Number.isFinite(Number(raw.min)) ? Number(raw.min) : (prev?.min ?? 0),
    max: Number.isFinite(Number(raw.max)) ? Number(raw.max) : (prev?.max ?? 100),
    sourceRef: raw.sourceRef !== undefined ? raw.sourceRef : (prev?.sourceRef || null),
    origin: prev?.origin || 'user',
    edited: true,
    note: String(raw.note ?? prev?.note ?? '').slice(0, 140),
  };
  const next = { ...ego, nextSeq: alloc.nextSeq, nodes: { ...ego.nodes, [alloc.id]: node } };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, id: alloc.id, ego: next };
}

export function upsertEgoEdge(egoInput, raw = {}) {
  const ego = ensureExternalEgo(egoInput);
  const from = String(raw.from || '').trim();
  const to = String(raw.to || '').trim();
  if (!from || !to) return { ok: false, code: 'MISSING_ENDPOINTS' };
  const alloc = raw.id ? { id: safeId(raw.id, 'e_custom'), nextSeq: ego.nextSeq } : allocEgoId(ego, 'e_custom', ego.edges);
  const prev = ego.edges[alloc.id];
  const broken = !ego.nodes[from] || !ego.nodes[to];
  const edge = {
    id: alloc.id,
    from,
    to,
    kind: EGO_EDGE_KINDS.includes(raw.kind) ? raw.kind : (prev?.kind || 'delta'),
    label: String(raw.label || prev?.label || `${from}->${to}`).slice(0, 72),
    planeId: raw.planeId && ego.planes[raw.planeId] ? raw.planeId : (prev?.planeId || ego.nodes[from]?.planeId || 'plane_state'),
    weight: Number.isFinite(Number(raw.weight)) ? round2(raw.weight) : (prev?.weight ?? 0.35),
    delayTicks: Math.max(0, Math.min(20, Math.trunc(Number(raw.delayTicks ?? prev?.delayTicks ?? 0)))),
    gateSwitch: String(raw.gateSwitch ?? prev?.gateSwitch ?? '').trim(),
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : (prev?.enabled ?? true),
    status: broken ? 'broken' : (EGO_STATUSES.includes(raw.status) ? raw.status : (prev?.status || 'draft')),
    lastFiredTick: prev?.lastFiredTick ?? null,
    fireCount: prev?.fireCount ?? 0,
    lastDelta: prev?.lastDelta ?? 0,
    origin: prev?.origin || 'user',
    note: String(raw.note ?? prev?.note ?? '').slice(0, 140),
  };
  const next = { ...ego, nextSeq: alloc.nextSeq, edges: { ...ego.edges, [alloc.id]: edge } };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, id: alloc.id, ego: next };
}

export function confirmEgoItem(egoInput, kind, id, status = 'confirmed') {
  const ego = ensureExternalEgo(egoInput);
  const targetStatus = EGO_STATUSES.includes(status) ? status : 'confirmed';
  const bucket = kind === 'node' ? 'nodes' : (kind === 'edge' ? 'edges' : 'planes');
  if (!ego[bucket]?.[id]) return { ok: false, code: 'UNKNOWN_EGO_ITEM' };
  const item = { ...ego[bucket][id], status: targetStatus };
  if (bucket === 'edges') item.enabled = targetStatus !== 'disabled';
  const next = { ...ego, [bucket]: { ...ego[bucket], [id]: item } };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, ego: next };
}

export function confirmAllDraftEgo(egoInput) {
  const ego = ensureExternalEgo(egoInput);
  const fix = (dict) => Object.fromEntries(Object.entries(dict).map(([k, v]) => (
    v.status === 'draft' ? [k, { ...v, status: 'confirmed' }] : [k, v]
  )));
  const next = { ...ego, planes: fix(ego.planes), nodes: fix(ego.nodes), edges: fix(ego.edges) };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, ego: next };
}

export function removeEgoItem(egoInput, kind, id) {
  const ego = ensureExternalEgo(egoInput);
  const bucket = kind === 'node' ? 'nodes' : (kind === 'edge' ? 'edges' : 'planes');
  if (!ego[bucket]?.[id]) return { ok: false, code: 'UNKNOWN_EGO_ITEM' };
  const copy = { ...ego[bucket] };
  delete copy[id];
  const next = { ...ego, [bucket]: copy };
  next.lastAudit = auditExternalEgo(next);
  return { ok: true, ego: next };
}

export function formatEgoSteeringLines(egoInput) {
  const ego = ensureExternalEgo(egoInput);
  const audit = ego.lastAudit || auditExternalEgo(ego);
  const recent = ego.signalLog.slice(-3).map((s) => `${s.edgeId}:${s.delta > 0 ? '+' : ''}${s.delta}`);
  const topNodes = Object.values(ego.nodes)
    .filter((n) => n.kind === 'institution' || n.kind === 'stock' || n.kind === 'iceberg')
    .sort((a, b) => (b.value || 0) - (a.value || 0))
    .slice(0, 4)
    .map((n) => `${n.label}=${round2(n.value)}`);
  const lines = [
    `【外置 Ego 点线面框架】健康=${audit.healthScore} · 点=${audit.nodeCount} 线=${audit.edgeCount} 面=${audit.planeCount}`,
  ];
  if (topNodes.length) lines.push(`高权重节点：${topNodes.join(' | ')}`);
  if (recent.length) lines.push(`最近沿线传导：${recent.join(' -> ')}`);
  if (audit.brokenEdges.length) lines.push(`⚠ 断链=${audit.brokenEdges.length}（需维护）`);
  return lines.join('\n');
}
