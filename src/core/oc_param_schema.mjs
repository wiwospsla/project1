// src/core/oc_param_schema.mjs - Unified, data-driven parameter taxonomy for OC/Group/Event nodes & edges.
// Grounded in proven simulation & RP frameworks (Dwarf Fortress facets/values/needs/memories,
// Crusader Kings 3 opinions/stress/hooks, RimWorld mood/traits/breakdown, SillyTavern Card V3):
//   8 parameter categories, each with explicit label, scale, default, min, max, group, and usage.
// Single source of truth: drives oc_mind_engine sensitivity/propagation AND oc_lab.js sliders/forms.
// Pure zero-dependency ESM (no clock / randomness / IO, line width <= 140).

export const OC_PARAM_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'metrics',
    title: '① 动态状态（实时波动）',
    ref: 'CK3 Stress / RimWorld Mood',
    mode: 'runtime',
    fields: Object.freeze([
      { key: 'pressure', label: '压力', min: 0, max: 100, def: 40, hint: '≥65 触发防御机制，≥85 崩溃或掀桌' },
      { key: 'cohesion', label: '凝聚', min: 0, max: 100, def: 60, hint: '对阵营/关系的向心力' },
      { key: 'exposure', label: '暴露', min: 0, max: 100, def: 30, hint: '秘密与弱点被外界看到的程度' },
      { key: 'resolve', label: '定力', min: 0, max: 100, def: 70, hint: '抗压韧性，越高越晚失控' },
      { key: 'alertness', label: '戒备', min: 0, max: 100, def: 35, hint: '对试探/谣言的敏感度' },
      { key: 'fatigue', label: '疲惫', min: 0, max: 100, def: 20, hint: '连续冲突累积，抬高失误率' },
    ]),
  }),
  Object.freeze({
    id: 'values',
    title: '② 哲学与价值排序（决定两难取舍）',
    ref: 'Dwarf Fortress Values',
    mode: 'core',
    fields: Object.freeze([
      { key: 'autonomy', label: '自治', min: 0, max: 100, def: 50, hint: '反感被命令/恩情绑定' },
      { key: 'pact', label: '契约', min: 0, max: 100, def: 50, hint: '看重明码标价与守约' },
      { key: 'order', label: '秩序', min: 0, max: 100, def: 50, hint: '偏好规则与可预测' },
      { key: 'loyalty', label: '情义', min: 0, max: 100, def: 50, hint: '护短与对同伴的投入' },
      { key: 'selfProtect', label: '自保', min: 0, max: 100, def: 50, hint: '风险规避与止损本能' },
      { key: 'truthSeek', label: '求真', min: 0, max: 100, def: 50, hint: '宁可撕裂也要核实真相' },
    ]),
  }),
  Object.freeze({
    id: 'traits',
    title: '③ 性格特质（Big Five / OCEAN）',
    ref: 'Inworld / DF Facets',
    mode: 'core',
    fields: Object.freeze([
      { key: 'openness', label: '开放', min: 0, max: 100, def: 50, hint: '接受新信息与异质方案' },
      { key: 'conscientious', label: '尽责', min: 0, max: 100, def: 50, hint: '按计划核对证据与收尾' },
      { key: 'extraversion', label: '外倾', min: 0, max: 100, def: 50, hint: '主动发声 vs 沉默观察' },
      { key: 'agreeable', label: '宜人', min: 0, max: 100, def: 50, hint: '协商妥协 vs 正面顶撞' },
      { key: 'neuroticism', label: '敏感', min: 0, max: 100, def: 50, hint: '受刺激后压力放大系数' },
    ]),
  }),
  Object.freeze({
    id: 'needs',
    title: '④ 内驱需求与缺口（行动动机）',
    ref: 'DF Needs / Maslow',
    mode: 'runtime',
    fields: Object.freeze([
      { key: 'safety', label: '安全感', min: 0, max: 100, def: 60, hint: '过低优先防御/撤离' },
      { key: 'belonging', label: '归属感', min: 0, max: 100, def: 55, hint: '过低引发被抛弃猜忌' },
      { key: 'control', label: '掌控感', min: 0, max: 100, def: 60, hint: '过低触发强硬或沉默' },
      { key: 'dignity', label: '尊严', min: 0, max: 100, def: 70, hint: '受损触发价值重估/反击' },
    ]),
  }),
  Object.freeze({
    id: 'thresholds',
    title: '⑤ 触发阈值与衰减（省算力门控）',
    ref: 'CK3 Stress Breaks / Propagator',
    mode: 'tuning',
    fields: Object.freeze([
      { key: 'defenseAt', label: '防御线', min: 30, max: 90, def: 65, hint: '压力≥此值激活防御机制' },
      { key: 'breakAt', label: '崩溃线', min: 60, max: 100, def: 85, hint: '压力≥此值触发不可逆反应' },
      { key: 'decayRate', label: '回落率', min: 0, max: 30, def: 8, hint: '每拍无新刺激时压力自然回落' },
    ]),
  }),
]);

export const OC_EDGE_PARAM_SCHEMA = Object.freeze([
  { key: 'kind', label: '关系类型', options: ['trust', 'suspicion', 'conceal', 'conflict', 'debt', 'constrain'] },
  { key: 'channel', label: '传播渠道', options: ['当面', '传闻', '密信', '制度', '沉默', '默契'] },
  { key: 'weight', label: '影响权重', min: 0.15, max: 1.2, step: 0.05, def: 0.6 },
  { key: 'delay', label: '延迟拍数', min: 0, max: 5, step: 1, def: 1 },
  { key: 'fidelity', label: '保真度', min: 0.1, max: 1.0, step: 0.05, def: 0.8 },
  { key: 'visibility', label: '可见范围', options: ['private', 'faction', 'public'] },
  { key: 'hookStrength', label: '把柄/筹码', min: 0, max: 100, step: 5, def: 20 },
  { key: 'process', label: '传导过程描述', type: 'textarea' },
]);

export const OC_TEXT_CATEGORIES = Object.freeze([
  { id: 'biography', title: '⑥ 经历与心理印记（时间 + 事件 + 创伤/执念 + 强度）', ref: 'DF Memories' },
  { id: 'beliefs', title: '⑦ 认知账本（已知 / 怀疑 / 盲区，严格隔离上帝视角）', ref: 'ToM / BDI' },
  { id: 'voice', title: '⑧ 表达与防御（口吻 / 防御机制 / 弱点 / 道德需求）', ref: 'SillyTavern V3 / Truby' },
]);

// Fill missing parameters cleanly from schema defaults without dropping existing fields.
export function normalizeOcNode(node = {}) {
  const out = { ...node };
  for (const cat of OC_PARAM_CATEGORIES) {
    const src = node[cat.id] && typeof node[cat.id] === 'object' ? node[cat.id] : {};
    const merged = {};
    for (const f of cat.fields) {
      const raw = Number(src[f.key]);
      const val = Number.isFinite(raw) ? raw : f.def;
      merged[f.key] = Math.max(f.min, Math.min(f.max, Math.round(val)));
    }
    out[cat.id] = merged;
  }
  out.biography = Array.isArray(node.biography) ? node.biography.map((b) => ({ ...b })) : [];
  out.beliefs = {
    knows: Array.isArray(node.beliefs?.knows) ? [...node.beliefs.knows] : [],
    suspects: Array.isArray(node.beliefs?.suspects) ? [...node.beliefs.suspects] : [],
    blindSpot: String(node.beliefs?.blindSpot || ''),
  };
  out.voice = {
    tone: String(node.voice?.tone || node.role || ''),
    tabooLine: String(node.voice?.tabooLine || ''),
  };
  return out;
}

export function normalizeOcEdge(edge = {}) {
  const num = (v, lo, hi, d) => {
    const x = Number(v);
    return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : d;
  };
  return {
    ...edge,
    kind: String(edge.kind || 'suspicion'),
    channel: String(edge.channel || '传闻'),
    weight: Number(num(edge.weight, 0.15, 1.2, 0.6).toFixed(2)),
    delay: Math.trunc(num(edge.delay, 0, 5, 1)),
    fidelity: Number(num(edge.fidelity, 0.1, 1.0, 0.8).toFixed(2)),
    visibility: ['private', 'faction', 'public'].includes(edge.visibility) ? edge.visibility : 'faction',
    hookStrength: Math.round(num(edge.hookStrength, 0, 100, 20)),
    process: String(edge.process || ''),
  };
}
