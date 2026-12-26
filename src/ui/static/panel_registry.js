// src/ui/static/panel_registry.js - Single authoritative UI Panel Registry for P1 RP.
// Zero hard-coded hidden panels: EVERY real HTML panel and EVERY studio view is explicitly
// registered here with its nav group, Chinese label, backing DOM ID (if legacy), and backing
// canonical domain slice. Enforced by test/architecture_layers.test.mjs.

export const LEGACY_DOM_PANELS = Object.freeze([
  { id: 'oc_lab', domId: 'oc-lab-root', group: '角色与心理', label: 'OC 24参数传播实验室', slice: 'oc_mind' },
  { id: 'story_process', domId: 'story-process-panel', group: '叙事与制度', label: '故事过程台（BDI/五诫/制度）', slice: 'story_process' },
  { id: 'world_sim', domId: 'world-sim-plus-panel', group: '演出与监视', label: '上帝视角沙盘（人/事/制）', slice: 'world_sim' },
  { id: 'rp_mainline', domId: 'rp-mainline-panel', group: '演出与监视', label: '开放世界 RP 主线与世界书', slice: 'rp_mainline' },
  { id: 'constellation', domId: 'constellation-section', group: '演出与监视', label: '星空事件拓扑图', slice: 'festival' },
  { id: 'festival_stage', domId: 'festival-stage', group: '演出与监视', label: '风花节剧场与差分立绘', slice: 'festival' },
  { id: 'story_cards', domId: 'story-cards-strip', group: '组合与美术', label: '多形态分支卡牌条', slice: 'festival' },
  { id: 'asset_upload', domId: 'asset-upload-panel', group: '组合与美术', label: '槽位素材与 BGM 上传', slice: 'assets' },
  { id: 'actor_phil', domId: 'actor-phil-panel', group: '角色与心理', label: '主体哲学解析与自动演化', slice: 'festival' },
  { id: 'text_mapping', domId: 'text-mapping-panel', group: '叙事与制度', label: '文本映射 · 五维参数', slice: 'text_mapping' },
  { id: 'overlay_diag', domId: 'overlay-panel', group: '冰山与逻辑', label: '叠置特征索引诊断', slice: 'festival' },
  { id: 'emergence_lab', domId: 'emergence-panel', group: '冰山与逻辑', label: '自然发生器 · 三流气泡', slice: 'emergence' },
  { id: 'storylet_stag', domId: 'storylet-stag-panel', group: '冰山与逻辑', label: '事件提议调度 · 猎鹿博弈', slice: 'director' },
  { id: 'event_chunks', domId: 'event-chunk-panel', group: '组合与美术', label: '独立事件快照包（合散）', slice: 'festival' },
  { id: 'rpgplus_dsl', domId: 'rpgplus-panel', group: '冰山与逻辑', label: 'RPGMakerPlus 语义脚本台', slice: 'rpgplus' },
  { id: 'viewer_iso', domId: 'viewer-panel', group: '组合与美术', label: '视角切换（隐私隔离）', slice: 'festival' },
  { id: 'legacy_inspector', domId: 'rm-right-inspector', group: '系统扩展', label: '经典 7 引擎齿轮检查器', slice: 'gear_bus' },
]);

export const STUDIO_VIEW_PANELS = Object.freeze([
  { id: 'monitor', group: '演出与监视', label: '监视器（实时画面）' },
  { id: 'play', group: '演出与监视', label: '开演舞台（沉浸 RP）' },
  { id: 'gamelet', group: '演出与监视', label: '非二分博弈桌' },
  { id: 'world_model', group: '演出与监视', label: '投石问路 · 后日推演台' },
  { id: 'actors', group: '基础对象', label: '角色卡（含24项参数）' },
  { id: 'scenes', group: '基础对象', label: '地方卡' },
  { id: 'stocks', group: '基础对象', label: '数值格' },
  { id: 'switches', group: '基础对象', label: '小开关' },
  { id: 'memories', group: '基础对象', label: '经历与痕迹' },
  { id: 'ego', group: '冰山与逻辑', label: '外置 Ego（点·线·面）' },
  { id: 'iceberg', group: '冰山与逻辑', label: '冰山暗线' },
  { id: 'rules', group: '冰山与逻辑', label: '规矩（如果…就…）' },
  { id: 'flows', group: '冰山与逻辑', label: '牵线与道路' },
  { id: 'deduce', group: '冰山与逻辑', label: '挑戏与外部因果轨迹' },
  { id: 'bundle', group: '组合与美术', label: '多侧面结合体' },
  { id: 'art', group: '组合与美术', label: '美术遮罩（真传图）' },
  { id: 'composite', group: '组合与美术', label: '群组与选角槽' },
  { id: 'pov', group: '组合与美术', label: '真相 ⊥ 他以为' },
  { id: 'chat_view', group: '组合与美术', label: '群聊气泡体' },
  { id: 'dossier_view', group: '组合与美术', label: '档案与密信卡' },
  { id: 'solo_au', group: '组合与美术', label: '陪玩 · AU · 胶囊' },
  { id: 'plugins', group: '系统扩展', label: '插件中心' },
  { id: 'plugin_slots', group: '系统扩展', label: '6类插件槽' },
  { id: 'assets_audit', group: '系统扩展', label: '资产体检 · 导出' },
]);

export const NAV_GROUP_ORDER = Object.freeze([
  '演出与监视',
  '角色与心理',
  '叙事与制度',
  '基础对象',
  '冰山与逻辑',
  '组合与美术',
  '系统扩展',
]);

export function buildNavGroups() {
  const map = new Map();
  for (const g of NAV_GROUP_ORDER) map.set(g, []);
  for (const p of [...STUDIO_VIEW_PANELS, ...LEGACY_DOM_PANELS]) {
    if (!map.has(p.group)) map.set(p.group, []);
    map.get(p.group).push([p.id, p.label]);
  }
  return [...map.entries()].filter(([, items]) => items.length > 0);
}

export function findLegacyPanelById(catId) {
  return LEGACY_DOM_PANELS.find((p) => p.id === catId) || null;
}
