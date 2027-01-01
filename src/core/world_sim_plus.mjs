// src/core/world_sim_plus.mjs - God's-Eye Emergent World Simulator Plus for P1 RP.
// Synthesizes 3 pillars in pure zero-dep JS (zero clock / random / IO, line width <= 140):
//   1. Movable Nodes (Uniform Ontology): actor | event | institution — all live in ONE causal graph.
//   2. Text -> Parameterized Causal Shape (Event Calculus + Deontic Norms): turns plain sentences like
//      "长老院颁布禁酒令，迪卢克抗议导致酒馆紧张度上升" into typed edges (initiates / terminates /
//      tensions / enables) with explicit obligation/forbid flags — zero LLM cost!
//   3. Low-Compute Deterministic Tick + On-Demand Focus View: simulates multi-node flow & game-theory
//      tensions in O(E) integer math; compiles a tiny single-node prompt ONLY when the player asks an
//      LLM to narrate a specific movable node (saves >90% tokens vs dumping the whole world every turn).
import { createHash } from 'node:crypto';

const NODE_KINDS = new Set(['actor', 'event', 'institution']);
const EDGE_KINDS = new Set(['initiates', 'terminates', 'tensions', 'supports', 'governs']);
const MAX_NODES = 64;
const MAX_EDGES = 128;

const normId = (raw, fallback) => {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fff-]+/g, '_').replace(/^_+|_+$/g, '');
  return s ? s.slice(0, 40) : fallback;
};

const freezeNode = (n) => Object.freeze({
  id: n.id, kind: n.kind, label: n.label, summary: n.summary,
  pressure: Math.max(0, Math.min(100, Math.trunc(Number(n.pressure) || 0))),
  leverage: Math.max(0, Math.min(100, Math.trunc(Number(n.leverage) || 50))),
  active: n.active !== false,
  deontic: n.deontic ? Object.freeze([...new Set(n.deontic.map(String))]) : Object.freeze([]),
  tags: n.tags ? Object.freeze([...new Set(n.tags.map(String))]) : Object.freeze([]),
});

const freezeEdge = (e) => Object.freeze({
  id: e.id, from: e.from, to: e.to, kind: e.kind,
  weight: Math.max(1, Math.min(30, Math.trunc(Number(e.weight) || 8))),
  label: String(e.label || e.kind).slice(0, 60),
});

const freezeSim = (sim) => Object.freeze({
  tick: sim.tick,
  title: sim.title,
  nodes: Object.freeze(sim.nodes.map(freezeNode)),
  edges: Object.freeze(sim.edges.map(freezeEdge)),
  log: Object.freeze(sim.log.slice(-40).map((r) => Object.freeze({ ...r }))),
});

// Default rich Korean-web-novel-grade complex world (multiple actors, events, institutions & competing norms).
export function createDefaultWorldSim() {
  const nodes = [
    { id: 'inst_knights', kind: 'institution', label: '西风骑士团戒律', pressure: 35, leverage: 85,
      summary: '维持风花节秩序与夜巡制度，有权暂扣违禁物。', deontic: ['obliged:巡防', 'forbid:夜闹'] },
    { id: 'inst_guild', kind: 'institution', label: '自由商贸行会', pressure: 40, leverage: 72,
      summary: '掌握花市配额与酒馆税率，暗中抗拒戒律加码。', deontic: ['permit:自由交易', 'forbid:垄断'] },
    { id: 'inst_oath', kind: 'institution', label: '旧约见证俗规', pressure: 50, leverage: 64,
      summary: '蒙德民间铁律：违背公开旧约者声望骤降，除非当众偿还。', deontic: ['obliged:守约'] },
    { id: 'act_jean', kind: 'actor', label: '琴（代理团长）', pressure: 48, leverage: 80,
      summary: '在节庆安全与市民自由之间走钢丝，最怕突发失控。', tags: ['秩序', '守约'] },
    { id: 'act_diluc', kind: 'actor', label: '迪卢克（酒馆主）', pressure: 42, leverage: 78,
      summary: '表面冷静经营酒馆，实则在暗线收集违约与失窃情报。', tags: ['商贸', '暗线'] },
    { id: 'act_venti', kind: 'actor', label: '温迪（吟游诗人）', pressure: 25, leverage: 66,
      summary: '用民谣扩散传闻，把制度张力转成公开舆论。', tags: ['传闻', '诗签'] },
    { id: 'act_flora', kind: 'actor', label: '芙萝拉（花店主）', pressure: 30, leverage: 45,
      summary: '手中攥着今夜最后一束风之花与无名委托的线索。', tags: ['商贸', '花市'] },
    { id: 'ev_poem', kind: 'event', label: '无名诗签泄露旧约', pressure: 55, leverage: 60,
      summary: '诗签背面刻着去年失约印记，随时可能引爆公开质疑。', tags: ['诗签', '旧约'] },
    { id: 'ev_curfew', kind: 'event', label: '夜巡戒严动议', pressure: 45, leverage: 70,
      summary: '若张力过高，骑士团可能强制提前收摊导致行会反弹。', tags: ['秩序', '商贸'] },
  ];
  const edges = [
    { id: 'e1', from: 'inst_knights', to: 'act_jean', kind: 'governs', weight: 10, label: '压实治安问责' },
    { id: 'e2', from: 'inst_guild', to: 'act_diluc', kind: 'supports', weight: 8, label: '撑腰税收谈判' },
    { id: 'e3', from: 'ev_curfew', to: 'inst_guild', kind: 'tensions', weight: 14, label: '提前收摊损益' },
    { id: 'e4', from: 'act_diluc', to: 'ev_curfew', kind: 'tensions', weight: 10, label: '公开施压抵制' },
    { id: 'e5', from: 'ev_poem', to: 'inst_oath', kind: 'initiates', weight: 12, label: '唤醒旧约清算' },
    { id: 'e6', from: 'act_venti', to: 'ev_poem', kind: 'initiates', weight: 11, label: '谱曲扩散传闻' },
    { id: 'e7', from: 'inst_oath', to: 'act_jean', kind: 'tensions', weight: 9, label: '问责公开承诺' },
    { id: 'e8', from: 'act_flora', to: 'ev_poem', kind: 'supports', weight: 7, label: '暗存无名委托' },
    { id: 'e9', from: 'inst_knights', to: 'ev_curfew', kind: 'initiates', weight: 9, label: '秩序临界触发' },
  ];
  return freezeSim({
    tick: 0, title: '风花之刻 · 多方博弈与制度涌现沙盘',
    nodes, edges,
    log: [{ tick: 0, kind: 'init', text: '沙盘初始化：3 项制度 / 4 位核心角色 / 2 枚燃点事件已就位。' }],
  });
}

const smartLabel = (txt, fallback) => {
  const clean = String(txt ?? '').trim();
  const clause = clean.split(/[，。；！？,.;!?]/)[0].trim();
  const cut = clause.split(/导致|引发|触发|唤醒|爆发|支持|配合|制约|压下|抗议/)[0].trim();
  const pick = cut.length >= 4 && cut.length <= 18 ? cut : (clause.length >= 4 && clause.length <= 18 ? clause : clean.slice(0, 16));
  return pick || fallback;
};

// Parse plain Chinese/English natural-language sentence into typed Event Calculus + Deontic causal patch.
// Zero LLM calls, deterministic & inspectable!
export function parseTextToCausalPatch(rawText = '', sim = null) {
  const txt = String(rawText ?? '').trim();
  if (!txt) return { ok: false, code: 'EMPTY_TEXT' };
  const isInst = /令|法|制度|戒律|规则|税收|禁|条例|契约|俗规|行会|law|rule|ban|tax/i.test(txt);
  const isActor = /人物|角色|长老|团长|商人|刺客|诗人|店主|骑士|王子|npc|actor/i.test(txt) && !isInst;
  const kind = isInst ? 'institution' : (isActor ? 'actor' : 'event');

  const deontic = [];
  if (/禁止|不许|封禁|取缔|禁|forbid|ban/i.test(txt)) deontic.push(`forbid:${txt.slice(0, 12)}`);
  if (/必须|义务|应当|强制|征税|obliged|must/i.test(txt)) deontic.push(`obliged:${txt.slice(0, 12)}`);
  if (/允许|许可|放行|减税|permit|allow/i.test(txt)) deontic.push(`permit:${txt.slice(0, 12)}`);

  const edgeKind = /引发|导致|触发|唤醒|颁布|发起|initiates|causes/i.test(txt) ? 'initiates'
    : (/废除|终结|取消|平息|化解|压下|terminates|stops/i.test(txt) ? 'terminates'
      : (/支持|结盟|资助|撑腰|配合|supports/i.test(txt) ? 'supports'
        : (/管辖|制约|约束|governs/i.test(txt) ? 'governs' : 'tensions')));
  const weight = /彻底|爆发|全面|剧烈|死斗|危机|戒严/i.test(txt) ? 18
    : (/轻微|试探|暗中|低调/i.test(txt) ? 6 : 12);
  const existing = Array.isArray(sim?.nodes) ? sim.nodes : [];
  const hash = createHash('sha256').update(txt).digest('hex').slice(0, 6);
  const label = smartLabel(txt, hash);
  const prefix = kind === 'institution' ? 'inst' : (kind === 'actor' ? 'act' : 'ev');
  const id = `${prefix}_${normId(label, hash)}`;
  const matchedTargets = existing
    .filter((n) => n.id !== id && (txt.includes(n.label.split('（')[0]) || txt.includes(n.id)))
    .map((n) => n.id);
  const targets = matchedTargets.length > 0 ? matchedTargets.slice(0, 3) : (existing[0] ? [existing[0].id] : []);
  return {
    ok: true,
    node: { id, kind, label, summary: txt.slice(0, 140), pressure: 40 + Math.round(weight / 2), leverage: 60, deontic, tags: [edgeKind] },
    edges: targets.map((to, idx) => ({
      id: `e_${hash}_${idx}`, from: id, to, kind: edgeKind, weight, label: `${edgeKind}:${label.slice(0, 10)}`,
    })),
    explain: `识别为「${kind}」节点，逻辑关系「${edgeKind}」，强度 ${weight}` + (deontic.length ? `，规范约束：${deontic.join(' / ')}` : ''),
  };
}

export function addOrUpdateSimNode(sim, nodeInput = {}, extraEdges = []) {
  const kind = NODE_KINDS.has(nodeInput.kind) ? nodeInput.kind : 'event';
  const label = String(nodeInput.label || nodeInput.id || '').trim().slice(0, 40);
  if (!label) return { ok: false, code: 'EMPTY_NODE_LABEL', sim };
  const id = normId(nodeInput.id || `${kind.slice(0, 3)}_${label}`, `node_${sim.nodes.length + 1}`);
  const idx = sim.nodes.findIndex((n) => n.id === id);
  if (idx < 0 && sim.nodes.length >= MAX_NODES) return { ok: false, code: 'MAX_NODES_REACHED', sim };
  const nextNode = freezeNode({
    id, kind, label,
    summary: String(nodeInput.summary || label).slice(0, 180),
    pressure: nodeInput.pressure ?? 40,
    leverage: nodeInput.leverage ?? 55,
    deontic: nodeInput.deontic || [],
    tags: nodeInput.tags || [],
  });
  const nodes = idx >= 0 ? sim.nodes.map((n, i) => (i === idx ? nextNode : n)) : [...sim.nodes, nextNode];
  const edges = [...sim.edges];
  for (const e of Array.isArray(extraEdges) ? extraEdges : []) {
    if (!e?.from || !e?.to || e.from === e.to) continue;
    if (edges.length >= MAX_EDGES) break;
    const ek = EDGE_KINDS.has(e.kind) ? e.kind : 'tensions';
    if (!edges.some((x) => x.from === e.from && x.to === e.to && x.kind === ek)) {
      edges.push(freezeEdge({ id: e.id || `e_${edges.length + 1}`, from: e.from, to: e.to, kind: ek, weight: e.weight, label: e.label }));
    }
  }
  const log = [...sim.log, { tick: sim.tick, kind: 'mutate', text: `新增/更新「${kind}」：${label}` }];
  return { ok: true, node: nextNode, sim: freezeSim({ ...sim, nodes, edges, log }) };
}

export function injectTextIntoSim(sim, rawText = '') {
  const patch = parseTextToCausalPatch(rawText, sim);
  if (!patch.ok) return { ...patch, sim };
  const res = addOrUpdateSimNode(sim, patch.node, patch.edges);
  return { ...res, patch };
}

// Low-compute deterministic tick: propagates pressure, detects threshold flashpoints & equilibrium shifts.
export function stepWorldSim(sim, ticks = 1, {trace=false}={}) {
  const frames=[];
  const steps = Math.max(1, Math.min(20, Math.trunc(Number(ticks) || 1)));
  let cur = sim;
  const flashpoints = [];
  for (let s = 0; s < steps; s += 1) {
    const delta = Object.fromEntries(cur.nodes.map((n) => [n.id, 0]));
    const sources = new Map(cur.nodes.map(n=>[n.id,n]));
    const inputs = new Map();
    for (const e of cur.edges) {
      const src = sources.get(e.from);
      if (!src || !src.active || !sources.has(e.to)) continue;
      const push = Math.max(1, Math.round((e.weight * Math.max(20, src.pressure)) / 120));
      const value = e.kind==='tensions'||e.kind==='initiates' ? push : e.kind==='terminates'||e.kind==='supports'
        ? -Math.ceil(push/2) : e.kind==='governs' ? Math.ceil(push/3) : 0;
      delta[e.to]+=value;
      if(trace && value){
        if(!inputs.has(e.to))inputs.set(e.to,[]);
        inputs.get(e.to).push({edge:e.id,from:e.from,kind:e.kind,value});
      }
    }
    const nextTick = cur.tick + 1;
    const nodes = cur.nodes.map((n) => {
      const natural = n.pressure > 55 ? -2 : (n.pressure < 20 ? 1 : 0);
      const nextP = Math.max(0, Math.min(100, n.pressure + (delta[n.id] || 0) + natural));
      if(trace)frames.push({tick:nextTick,id:n.id,before:n.pressure,after:nextP,natural,
        limit:nextP-n.pressure-natural-delta[n.id],inputs:inputs.get(n.id)||[]});
      if (n.pressure < 75 && nextP >= 75) {
        flashpoints.push({ tick: nextTick, nodeId: n.id, label: n.label, kind: n.kind, pressure: nextP });
      }
      return freezeNode({ ...n, pressure: nextP });
    });
    const newLogs = [...cur.log];
    for (const f of flashpoints.filter((x) => x.tick === nextTick)) {
      newLogs.push({ tick: nextTick, kind: 'flashpoint', text: `【燃点爆发】${f.label} 压力升至 ${f.pressure}，触发多方博弈窗口！` });
    }
    if (!flashpoints.some((x) => x.tick === nextTick) && s === steps - 1) {
      newLogs.push({ tick: nextTick, kind: 'tick', text: `推进至第 ${nextTick} 拍（零 LLM 算力耗费，纯因果图演化）。` });
    }
    cur = freezeSim({ ...cur, tick: nextTick, nodes, log: newLogs });
  }
  return { ok: true, sim: cur, flashpoints, ...(trace?{frames}:{}) };
}

// God's-Eye Focus Projection: zoom into ANY movable node (actor / event / institution) to inspect
// incoming forces, outgoing ripples, active game-theory tension, and a tiny on-demand LLM prompt.
export function projectNodeFocus(sim, nodeId) {
  const focus = sim.nodes.find((n) => n.id === nodeId) || sim.nodes[0];
  if (!focus) return { ok: false, code: 'EMPTY_SIM' };
  const byId = Object.fromEntries(sim.nodes.map((n) => [n.id, n]));
  const incoming = sim.edges.filter((e) => e.to === focus.id).map((e) => ({
    ...e, fromLabel: byId[e.from]?.label || e.from, fromPressure: byId[e.from]?.pressure ?? 0,
  }));
  const outgoing = sim.edges.filter((e) => e.from === focus.id).map((e) => ({
    ...e, toLabel: byId[e.to]?.label || e.to, toPressure: byId[e.to]?.pressure ?? 0,
  }));
  const threatScore = incoming.filter((e) => e.kind === 'tensions' || e.kind === 'initiates')
    .reduce((acc, e) => acc + e.weight, 0);
  const supportScore = incoming.filter((e) => e.kind === 'supports')
    .reduce((acc, e) => acc + e.weight, 0);
  const stance = threatScore > supportScore + 8 ? '承压紧绷（高冲突博弈位）'
    : (supportScore > threatScore ? '受托稳固（可主动推动新局）' : '拉锯均衡（适合投石问路）');
  const strategicOptions = [
    { label: '公开施压 / 亮出底牌', effect: '提高下游传导权重，短期张力上升' },
    { label: '私下结盟 / 交换筹码', effect: '缓冲自身压力，把矛盾引向第三节点' },
    { label: '援引制度 / 诉诸规范', effect: '借规范权重压制对手，但自身受旧约反噬' },
  ];
  const compactPrompt = [
    `【上帝视角单点叙述 · 第 ${sim.tick} 拍】`,
    `焦点：${focus.label}(${focus.kind}) | 压力=${focus.pressure}/100 | 杠杆=${focus.leverage} | 态势=${stance}`,
    `摘要：${focus.summary}` + (focus.deontic.length ? ` | 规范：${focus.deontic.join('、')}` : ''),
    `上游来力：${incoming.map((e) => `${e.fromLabel}[${e.kind}:${e.weight}]`).join('；') || '无'}`,
    `下游波及：${outgoing.map((e) => `${e.toLabel}[${e.kind}:${e.weight}]`).join('；') || '无'}`,
    '请以冷峻有张力的韩国网文上帝视角，写一段 180 字左右的局势推移与隐秘博弈暗流（只聚焦该节点，勿铺陈无关背景）。',
  ].join('\n');
  return {
    ok: true, tick: sim.tick, focus, incoming, outgoing,
    threatScore, supportScore, stance, strategicOptions, compactPrompt,
  };
}

// ---- Phase C: H-JEPA 3-layer read-only view (micro / meso / macro) built directly over sim.nodes/edges. ----
const HJ_KINDS = ['actor', 'event', 'institution'];
const HJ_OC_CATS = ['metrics', 'values', 'traits', 'needs', 'thresholds'];
const hjClamp = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
const hjIsThreat = (e) => e.kind === 'tensions' || e.kind === 'initiates';

function hjOcAverages(ocGraph) {
  const nodes = (Array.isArray(ocGraph?.nodes) ? ocGraph.nodes : []).filter((n) => n && n.kind === 'oc');
  if (!nodes.length) return null;
  const sums = {};
  for (const cat of HJ_OC_CATS) {
    for (const n of nodes) {
      for (const [k, v] of Object.entries(n[cat] || {})) {
        if (!Number.isFinite(Number(v))) continue;
        sums[cat] = sums[cat] || {};
        sums[cat][k] = (sums[cat][k] || 0) + Number(v);
      }
    }
  }
  const params = {};
  for (const cat of Object.keys(sums).sort()) {
    params[cat] = {};
    for (const k of Object.keys(sums[cat]).sort()) params[cat][k] = Math.round((sums[cat][k] / nodes.length) * 100) / 100;
  }
  return { ocCount: nodes.length, params };
}

export function encodeHierarchy(sim, ocGraph = null) {
  const allNodes = Array.isArray(sim?.nodes) ? sim.nodes : [];
  const allEdges = Array.isArray(sim?.edges) ? sim.edges : [];
  const active = allNodes.filter((n) => n.active !== false);
  const activeIds = new Set(active.map((n) => n.id));
  const microEdges = allEdges.map((e) => ({ id: e.id, from: e.from, to: e.to, kind: e.kind, weight: e.weight }));
  const threatIn = {};
  for (const e of allEdges) if (hjIsThreat(e)) threatIn[e.to] = (threatIn[e.to] || 0) + e.weight;
  const meso = {};
  for (const kind of HJ_KINDS) {
    const members = allNodes.filter((n) => n.kind === kind);
    const ids = new Set(members.map((n) => n.id));
    const pressureSum = members.reduce((a, n) => a + n.pressure, 0);
    meso[kind] = {
      count: members.length,
      pressureSum,
      avgPressure: members.length ? Math.round((pressureSum / members.length) * 100) / 100 : 0,
      activeEdgeCount: allEdges.filter((e) => ids.has(e.from) && activeIds.has(e.from)).length,
      maxTension: members.reduce((a, n) => Math.max(a, threatIn[n.id] || 0), 0),
    };
  }
  const hotNodeIds = [...allNodes].sort((a, b) => b.pressure - a.pressure || (a.id < b.id ? -1 : 1)).slice(0, 3).map((n) => n.id);
  meso.hotNodeIds = hotNodeIds;
  meso.oc = hjOcAverages(ocGraph);
  const insts = allNodes.filter((n) => n.kind === 'institution');
  const push = allEdges.reduce((a, e) => a + (hjIsThreat(e) ? e.weight : -e.weight * (e.kind === 'governs' ? 0 : 1)), 0);
  const avgP = allNodes.length ? allNodes.reduce((a, n) => a + n.pressure, 0) / allNodes.length : 0;
  const maxT = Math.max(0, ...HJ_KINDS.map((k) => meso[k].maxTension));
  const macroOrder = insts.length ? hjClamp(insts.reduce((a, n) => a + n.leverage, 0) / insts.length) : 50;
  const macroTension = hjClamp(avgP * 0.6 + Math.min(100, maxT * 2) * 0.4);
  const macro = {
    macroOrder,
    macroTension,
    macroStress: hjClamp(macroTension * 0.5 + (100 - macroOrder) * 0.5),
    activeDeonticCount: active.reduce((a, n) => a + n.deontic.length, 0),
    dominantTrend: push > 10 ? 'rising' : (push < -10 ? 'falling' : 'flat'),
    nodeCount: allNodes.length,
    compressedCount: allNodes.length - hotNodeIds.length,
  };
  const unitsIn = allNodes.length + allEdges.length;
  const unitsOut = HJ_KINDS.filter((k) => meso[k].count > 0).length + 1;
  return {
    schema: 'p1.hjepa_view.v1',
    micro: { nodes: active.map((n) => ({ id: n.id, kind: n.kind, label: n.label, pressure: n.pressure,
      leverage: n.leverage, deontic: [...n.deontic], tags: [...n.tags] })), edges: microEdges },
    meso,
    macro,
    compressionRatio: Math.round((unitsIn / unitsOut) * 100) / 100,
    invariants: {
      totalNodes: allNodes.length,
      totalEdges: allEdges.length,
      totalPressureSum: allNodes.reduce((a, n) => a + n.pressure, 0),
      deonticCount: allNodes.reduce((a, n) => a + n.deontic.length, 0),
      simTick: Number(sim?.tick) || 0,
    },
  };
}

const hjFirstTick = (sim, node) => {
  const hit = (sim.log || []).find((r) => typeof r.text === 'string' && r.text.includes(node.label));
  return hit ? Number(hit.tick) || 0 : 0;
};

// POV-relative lossless functionalization: the same node reads as different functions for different observers.
// Read-only: returns a fresh proxy object and never touches sim.
export function projectFunctionalProxy(sim, nodeId, pov = { kind: 'macro', perceivedIds: [], knowledgeCutoff: Infinity }) {
  const node = (sim?.nodes || []).find((n) => n.id === nodeId);
  if (!node) return { ok: false, code: 'UNKNOWN_NODE', nodeId };
  const p = { kind: 'macro', perceivedIds: [], knowledgeCutoff: Infinity, ...(pov || {}) };
  const seen = Array.isArray(p.perceivedIds) ? p.perceivedIds : [];
  const edges = sim.edges || [];
  const sum = (arr) => arr.reduce((a, e) => a + e.weight, 0);
  const threatIn = sum(edges.filter((e) => e.to === node.id && hjIsThreat(e)));
  const supportIn = sum(edges.filter((e) => e.to === node.id && e.kind === 'supports'));
  const impactOut = sum(edges.filter((e) => e.from === node.id && hjIsThreat(e)));
  const base = { nodeId: node.id, kind: node.kind };
  const cutoff = Number(p.knowledgeCutoff);
  if (hjFirstTick(sim, node) > (Number.isNaN(cutoff) ? Infinity : cutoff)) {
    return { ...base, mode: 'summary', qualitativeRole: '认知盲区', resistanceOrImpact: 0, cutoffBlocked: true,
      summary: '该事实晚于观察者认知截止，内容已屏蔽。',
      conserved: { id: node.id, pressure: null, leverage: null, deontic: [] } };
  }
  const conserved = { id: node.id, pressure: node.pressure, leverage: node.leverage, deontic: [...node.deontic] };
  if (seen.length > 0 && !seen.includes(node.id)) {
    const band = node.pressure >= 70 ? '高压' : (node.pressure >= 40 ? '中压' : '低压');
    return { ...base, mode: 'summary', qualitativeRole: '视野之外', resistanceOrImpact: 0, cutoffBlocked: false,
      summary: `仅知存在一个${band}的${node.kind}节点。`, conserved };
  }
  const full = seen.includes(node.id);
  let role;
  let value;
  let text;
  if (p.kind === 'ally') {
    role = '可托付支点';
    value = hjClamp(node.leverage * 0.7 + supportIn * 2 - node.pressure * 0.2);
    text = `${node.label}可承担托付：杠杆${node.leverage}，获支持${supportIn}。`;
  } else if (p.kind === 'rival') {
    role = '施压阻断源';
    value = hjClamp(node.pressure * 0.6 + impactOut * 2 + threatIn * 0.5);
    text = `${node.label}可被用作施压或阻断：外推${impactOut}，承压${threatIn}。`;
  } else {
    role = '制度阻力函数';
    value = hjClamp(node.leverage * 0.6 + node.pressure * 0.4 + node.deontic.length * 3);
    text = `${node.label}对整体呈阻力${value}（规范${node.deontic.length}条）。`;
  }
  return { ...base, mode: full ? 'full' : 'functional', qualitativeRole: role, resistanceOrImpact: value,
    summary: full ? `${text}${node.summary}` : text, conserved, cutoffBlocked: false };
}

// ---- Module 01-02: World + Subject + Personality unified resolve / plan / apply contract ----
export const WORLD_MODULE_VERSION = '1.0.0';

function wsStable(val) {
  return JSON.stringify(val, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

export function worldSimRevision(sim) {
  return createHash('sha256').update(wsStable(sim || {})).digest('hex').slice(0, 16);
}

function wsParseDeonticRule(raw = '', sourceId = '', sourceLabel = '') {
  const m = /^(permit|obliged|forbid):(.+)$/.exec(String(raw || '').trim());
  if (!m) return null;
  return { raw: String(raw), kind: m[1], action: m[2].trim(), sourceId, sourceLabel };
}

function wsFindNode(sim, nodeId) {
  const nodes = Array.isArray(sim?.nodes) ? sim.nodes : [];
  return nodes.find((n) => n.id === nodeId) || null;
}

function wsApplyWorldMutation(sim, edit = {}) {
  const op = String(edit?.op || '').trim();
  const baseNodes = Array.isArray(sim?.nodes) ? sim.nodes : [];
  const baseEdges = Array.isArray(sim?.edges) ? sim.edges : [];
  const baseLog = Array.isArray(sim?.log) ? sim.log : [];

  if (op === 'upsert_edge') {
    const from = normId(edit.from, '');
    const to = normId(edit.to, '');
    if (!from || !to || from === to) return { ok: false, code: 'INVALID_EDGE', sim };
    if (!baseNodes.some((n) => n.id === from) || !baseNodes.some((n) => n.id === to)) {
      return { ok: false, code: 'UNKNOWN_NODE', sim };
    }
    const kind = EDGE_KINDS.has(edit.kind) ? edit.kind : 'tensions';
    const weight = Math.max(1, Math.min(30, Math.trunc(Number(edit.weight) || 10)));
    const label = String(edit.label || `${kind}: ${from}->${to}`).trim().slice(0, 60);
    const existingIdx = baseEdges.findIndex((e) => (edit.edgeId && e.id === edit.edgeId) || (e.from === from && e.to === to));
    const edgeId = existingIdx >= 0 ? baseEdges[existingIdx].id
      : normId(edit.edgeId || `e_${from}_${to}_${baseEdges.length + 1}`, `e_${baseEdges.length + 1}`);
    const nextEdge = freezeEdge({ id: edgeId, from, to, kind, weight, label });
    let edges;
    if (existingIdx >= 0) {
      edges = baseEdges.map((e, i) => (i === existingIdx ? nextEdge : e));
    } else {
      if (baseEdges.length >= MAX_EDGES) return { ok: false, code: 'MAX_EDGES_REACHED', sim };
      edges = [...baseEdges, nextEdge];
    }
    const log = [...baseLog, { tick: sim.tick || 0, kind: 'rule_edit', text: `关系更新：${from} -[${kind}:${weight}]-> ${to}（${label}）` }];
    return { ok: true, op, edge: nextEdge, sim: freezeSim({ ...sim, nodes: baseNodes, edges, log }) };
  }

  if (op === 'delete_edge') {
    const edgeId = String(edit.edgeId || '').trim();
    if (!edgeId) return { ok: false, code: 'EDGE_NOT_FOUND', sim };
    const target = baseEdges.find((e) => e.id === edgeId);
    if (!target) return { ok: false, code: 'EDGE_NOT_FOUND', sim };
    const edges = baseEdges.filter((e) => e.id !== edgeId);
    const log = [...baseLog, { tick: sim.tick || 0, kind: 'rule_edit', text: `关系移除：${target.from} -[${target.kind}]-> ${target.to}` }];
    return { ok: true, op, deletedEdge: target, sim: freezeSim({ ...sim, nodes: baseNodes, edges, log }) };
  }

  if (op === 'update_node_rule') {
    const node = wsFindNode(sim, edit.nodeId);
    if (!node) return { ok: false, code: 'UNKNOWN_NODE', sim };
    const deontic = Array.isArray(edit.deontic)
      ? [...new Set(edit.deontic.map((s) => String(s || '').trim()).filter((s) => /^(permit|obliged|forbid):.+$/.test(s)))]
      : node.deontic;
    const summary = typeof edit.summary === 'string' && edit.summary.trim()
      ? edit.summary.trim().slice(0, 180) : node.summary;
    const pressure = edit.pressure !== undefined && Number.isFinite(Number(edit.pressure))
      ? Math.max(0, Math.min(100, Math.trunc(Number(edit.pressure)))) : node.pressure;
    const leverage = edit.leverage !== undefined && Number.isFinite(Number(edit.leverage))
      ? Math.max(0, Math.min(100, Math.trunc(Number(edit.leverage)))) : node.leverage;
    const active = edit.active !== undefined ? Boolean(edit.active) : node.active;
    const nextNode = freezeNode({ ...node, summary, pressure, leverage, active, deontic });
    const nodes = baseNodes.map((n) => (n.id === node.id ? nextNode : n));
    const log = [...baseLog, { tick: sim.tick || 0, kind: 'rule_edit', text: `规则/状态更新：${node.label}（规范 ${nextNode.deontic.length} 条）` }];
    return { ok: true, op, node: nextNode, sim: freezeSim({ ...sim, nodes, edges: baseEdges, log }) };
  }

  if (op === 'add_node') {
    return addOrUpdateSimNode(sim, edit.node || edit, Array.isArray(edit.edges) ? edit.edges : []);
  }

  if (op === 'inject_text') {
    return injectTextIntoSim(sim, String(edit.text || ''));
  }

  return { ok: false, code: 'UNKNOWN_WORLD_OP', sim };
}

function wsSummarizeWorldDiff(beforeSim, afterSim) {
  const bNodes = new Map((beforeSim?.nodes || []).map((n) => [n.id, n]));
  const aNodes = new Map((afterSim?.nodes || []).map((n) => [n.id, n]));
  const nodeDiffs = [];
  for (const [id, after] of aNodes) {
    const before = bNodes.get(id);
    if (!before) {
      nodeDiffs.push({
        id, label: after.label, kind: after.kind, change: 'added',
        pressureDelta: 0, deonticAdded: [...after.deontic], deonticRemoved: [],
      });
      continue;
    }
    const pDelta = after.pressure - before.pressure;
    const lDelta = after.leverage - before.leverage;
    const dAdded = after.deontic.filter((x) => !before.deontic.includes(x));
    const dRemoved = before.deontic.filter((x) => !after.deontic.includes(x));
    if (
      pDelta !== 0 || lDelta !== 0 || dAdded.length || dRemoved.length
      || after.summary !== before.summary || after.active !== before.active
    ) {
      nodeDiffs.push({
        id, label: after.label, kind: after.kind, change: 'updated',
        pressureBefore: before.pressure, pressureAfter: after.pressure, pressureDelta: pDelta,
        leverageDelta: lDelta, deonticAdded: dAdded, deonticRemoved: dRemoved,
        activeChanged: after.active !== before.active,
        summaryChanged: after.summary !== before.summary,
      });
    }
  }
  const bEdges = new Map((beforeSim?.edges || []).map((e) => [e.id, e]));
  const aEdges = new Map((afterSim?.edges || []).map((e) => [e.id, e]));
  const edgeDiffs = [];
  for (const [id, after] of aEdges) {
    const before = bEdges.get(id);
    if (!before) edgeDiffs.push({ id, from: after.from, to: after.to, kind: after.kind, weight: after.weight, change: 'added' });
    else if (before.kind !== after.kind || before.weight !== after.weight || before.label !== after.label) {
      edgeDiffs.push({
        id, from: after.from, to: after.to, kind: after.kind,
        weightBefore: before.weight, weightAfter: after.weight, change: 'updated',
      });
    }
  }
  for (const [id, before] of bEdges) {
    if (!aEdges.has(id)) {
      edgeDiffs.push({ id, from: before.from, to: before.to, kind: before.kind, weight: before.weight, change: 'removed' });
    }
  }
  return { nodeDiffs, edgeDiffs };
}

export function resolveWorldSubject(sim, {
  nodeId = '',
  observer = 'author',
  purpose = 'inspect',
  providerState = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world' },
  knowledgeCutoff = Infinity,
  perceivedIds = [],
} = {}) {
  const providerId = providerState?.providerId || 'studio.world';
  const version = providerState?.version || WORLD_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version,
      affectedOperations: ['plan', 'apply', 'step'],
      preserved: { standaloneEditable: true, draftsPreserved: true },
    };
  }
  const major = String(version).split('.')[0];
  if (major !== WORLD_MODULE_VERSION.split('.')[0]) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version, expectedMajor: WORLD_MODULE_VERSION.split('.')[0],
      affectedOperations: ['apply'],
      preserved: { readOnlyData: true, draftsPreserved: true },
    };
  }
  const nodes = Array.isArray(sim?.nodes) ? sim.nodes : [];
  const target = (nodeId ? nodes.find((n) => n.id === nodeId) : nodes[0]) || null;
  if (!target) {
    return { ok: false, code: 'UNKNOWN_NODE', nodeId, providerId, version, simRev: worldSimRevision(sim) };
  }
  const simRev = worldSimRevision(sim);
  const incoming = (sim.edges || []).filter((e) => e.to === target.id);
  const outgoing = (sim.edges || []).filter((e) => e.from === target.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rules = target.deontic.map((r) => wsParseDeonticRule(r, target.id, target.label)).filter(Boolean);
  const inheritedRules = incoming
    .filter((e) => e.kind === 'governs')
    .flatMap((e) => {
      const src = byId.get(e.from);
      return (src?.deontic || []).map((r) => wsParseDeonticRule(r, src.id, src.label)).filter(Boolean);
    });
  const canAuthor = observer === 'author';
  const proxy = canAuthor ? null : projectFunctionalProxy(sim, target.id, { kind: observer, perceivedIds, knowledgeCutoff });
  const focus = projectNodeFocus(sim, target.id);
  const facts = canAuthor ? [
    { kind: 'node', source: `world:${target.id}`, text: target.summary, tick: sim.tick || 0, visibility: 'author' },
    {
      kind: 'pressure', source: `world:${target.id}`,
      text: `压力 ${target.pressure}/100，杠杆 ${target.leverage}`, tick: sim.tick || 0, visibility: 'author',
    },
    ...rules.map((r) => ({
      kind: `deontic:${r.kind}`, source: `rule:${r.sourceId}`, text: r.action, tick: sim.tick || 0, visibility: 'public',
    })),
    ...inheritedRules.map((r) => ({
      kind: `inherited:${r.kind}`, source: `rule:${r.sourceId}`,
      text: `${r.sourceLabel}：${r.action}`, tick: sim.tick || 0, visibility: 'public',
    })),
  ] : [{
    kind: 'proxy',
    source: `pov:${observer}:${target.id}`,
    text: proxy?.summary || '',
    tick: sim.tick || 0,
    visibility: proxy?.cutoffBlocked ? 'blocked' : (proxy?.mode || 'summary'),
  }];
  const permissions = {
    observer,
    purpose,
    canInspectAll: canAuthor,
    canEditRule: canAuthor && target.kind !== 'event',
    canEditRelation: canAuthor,
    canApply: canAuthor,
    cutoffBlocked: Boolean(proxy?.cutoffBlocked),
  };
  return {
    ok: true,
    schema: 'p1.world_resolve.v1',
    providerId,
    version,
    simRev,
    tick: sim.tick || 0,
    ref: { kind: target.kind, id: target.id, label: target.label },
    node: target,
    facts,
    rules,
    inheritedRules,
    relations: {
      incoming: incoming.map((e) => ({ ...e, fromLabel: byId.get(e.from)?.label || e.from })),
      outgoing: outgoing.map((e) => ({ ...e, toLabel: byId.get(e.to)?.label || e.to })),
    },
    stance: focus.ok ? focus.stance : '',
    threatScore: focus.ok ? focus.threatScore : 0,
    supportScore: focus.ok ? focus.supportScore : 0,
    permissions,
    sources: [
      { type: 'world_sim', id: `world_sim_plus_state@${simRev}`, tick: sim.tick || 0, authorOwned: true },
      ...(inheritedRules.length ? [...new Set(inheritedRules.map((r) => r.sourceId))].map((sid) => ({
        type: 'institution_rule', id: sid, label: byId.get(sid)?.label || sid,
      })) : []),
    ],
    operations: canAuthor ? ['inspect', 'preview_rule', 'preview_relation', 'commit_rule'] : ['inspect_pov'],
  };
}

export function planWorldEdit(sim, edit = {}, {
  expectedSimRev = null,
  previewTicks = 2,
  observer = 'author',
  providerState = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world' },
  at = null,
  seed = 'world-plan-v1',
} = {}) {
  const providerId = providerState?.providerId || 'studio.world';
  const version = providerState?.version || WORLD_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version,
      affectedOperations: ['plan', 'apply'],
      preservedDraft: edit,
    };
  }
  const major = String(version).split('.')[0];
  if (major !== WORLD_MODULE_VERSION.split('.')[0]) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version,
      affectedOperations: ['plan', 'apply'],
      preservedDraft: edit,
    };
  }
  if (observer !== 'author') {
    return { ok: false, code: 'FORBIDDEN_OBSERVER', observer, providerId, version };
  }
  const currentRev = worldSimRevision(sim);
  if (expectedSimRev && expectedSimRev !== currentRev) {
    return { ok: false, code: 'STALE_WORLD_REV', currentRev, expectedSimRev, preservedDraft: edit };
  }
  const mutated = wsApplyWorldMutation(sim, edit);
  if (!mutated.ok) return { ok: false, code: mutated.code, currentRev, preservedDraft: edit };
  const steps = Math.max(0, Math.min(8, Math.trunc(Number(previewTicks) || 0)));
  const beforeRoll = steps > 0 ? stepWorldSim(sim, steps) : { sim, flashpoints: [] };
  const afterRoll = steps > 0 ? stepWorldSim(mutated.sim, steps) : { sim: mutated.sim, flashpoints: [] };
  const immediateDiff = wsSummarizeWorldDiff(sim, mutated.sim);
  const forecastDiff = steps > 0 ? wsSummarizeWorldDiff(beforeRoll.sim, afterRoll.sim) : immediateDiff;
  const flashpointDelta = afterRoll.flashpoints.filter(
    (f) => !beforeRoll.flashpoints.some((b) => b.nodeId === f.nodeId && b.tick === f.tick),
  );
  const payload = {
    schema: 'p1.world_plan.v1',
    providerId,
    version,
    baseRev: currentRev,
    targetRev: worldSimRevision(mutated.sim),
    at: at === null ? (sim.tick || 0) : at,
    seed: String(seed || 'world-plan-v1'),
    edit,
    previewTicks: steps,
  };
  const planId = createHash('sha256').update(wsStable(payload)).digest('hex').slice(0, 20);
  return {
    ok: true,
    planId,
    plan: { ...payload, planId },
    writeOccurred: false,
    currentRev,
    nextRev: payload.targetRev,
    consequences: {
      immediate: immediateDiff,
      forecast: forecastDiff,
      previewTicks: steps,
      newFlashpoints: flashpointDelta,
      baselineFlashpoints: beforeRoll.flashpoints,
      candidateFlashpoints: afterRoll.flashpoints,
      summary: `影响 ${immediateDiff.nodeDiffs.length} 个节点 / ${immediateDiff.edgeDiffs.length} 条关系`
        + (steps > 0 ? `；预演 ${steps} 拍后预计波及 ${forecastDiff.nodeDiffs.length} 个节点` : '')
        + (flashpointDelta.length ? `，新增燃点 ${flashpointDelta.length} 处` : ''),
    },
    previewSim: mutated.sim,
  };
}

export function applyWorldPlan(sim, {
  plan = null,
  commandId = '',
  expectedSimRev = null,
  authorization = null,
  receipts = {},
  providerState = { enabled: true, version: WORLD_MODULE_VERSION, providerId: 'studio.world' },
} = {}) {
  const providerId = providerState?.providerId || 'studio.world';
  const version = providerState?.version || WORLD_MODULE_VERSION;
  if (providerState?.enabled === false) {
    return {
      ok: false, code: 'PROVIDER_DISABLED', providerId, version, sim,
      affectedOperations: ['apply'], preservedDraft: plan?.edit || null,
    };
  }
  const major = String(version).split('.')[0];
  if (major !== WORLD_MODULE_VERSION.split('.')[0]) {
    return {
      ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version, sim,
      affectedOperations: ['apply'], preservedDraft: plan?.edit || null,
    };
  }
  const cmdId = String(commandId || '').trim();
  if (!cmdId || !/^[A-Za-z0-9_.:-]{1,96}$/.test(cmdId)) {
    return { ok: false, code: 'INVALID_COMMAND_ID', sim };
  }
  if (!plan?.planId || !plan?.edit) {
    return { ok: false, code: 'INVALID_PLAN', sim };
  }
  const prior = receipts && Object.hasOwn(receipts, cmdId) ? receipts[cmdId] : null;
  if (prior) {
    if (prior.planId === plan.planId) {
      return { ok: true, replayed: true, sim, receipt: prior, receipts };
    }
    return { ok: false, code: 'COMMAND_CONFLICT', sim, priorReceipt: prior };
  }
  if (!authorization || authorization.observer !== 'author') {
    return { ok: false, code: 'AUTHORIZATION_REQUIRED', sim };
  }
  const currentRev = worldSimRevision(sim);
  const wantRev = expectedSimRev || plan.baseRev;
  if (wantRev && wantRev !== currentRev) {
    return { ok: false, code: 'STALE_WORLD_REV', currentRev, expectedSimRev: wantRev, sim, preservedDraft: plan.edit };
  }
  const mutated = wsApplyWorldMutation(sim, plan.edit);
  if (!mutated.ok) return { ok: false, code: mutated.code, sim };
  const afterRev = worldSimRevision(mutated.sim);
  const diff = wsSummarizeWorldDiff(sim, mutated.sim);
  const receipt = Object.freeze({
    schema: 'p1.world_receipt.v1',
    commandId: cmdId,
    planId: plan.planId,
    providerId,
    version,
    domain: 'world',
    op: String(plan.edit.op || ''),
    baseRev: currentRev,
    afterRev,
    tick: mutated.sim.tick || 0,
    committed: true,
    summary: `已提交 ${plan.edit.op}：节点变更 ${diff.nodeDiffs.length}，关系变更 ${diff.edgeDiffs.length}`,
  });
  const nextReceipts = { ...(receipts || {}), [cmdId]: receipt };
  return { ok: true, replayed: false, sim: mutated.sim, receipt, receipts: nextReceipts, diff };
}