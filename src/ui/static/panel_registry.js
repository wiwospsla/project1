// Registry shared by the studio navigation, legacy DOM mounting and tool search.
export const LEGACY_DOM_PANELS = Object.freeze([
  { id: 'oc_lab', domId: 'oc-lab-root', group: '推演', label: '角色心理实验室', aliases: 'OC 24参数传播实验室', slice: 'oc_mind' },
  { id: 'story_process', domId: 'story-process-panel', group: '推演', label: '人物动机与制度', aliases: '故事过程台 BDI 五诫', advanced: true, slice: 'story_process' },
  { id: 'world_sim', domId: 'world-sim-plus-panel', group: '推演', label: '世界沙盘', aliases: '上帝视角 人事制', slice: 'world_sim' },
  { id: 'rp_mainline', domId: 'rp-mainline-panel', group: '世界', label: '主线与世界书', aliases: '开放世界 RP 资料', slice: 'rp_mainline' },
  { id: 'constellation', domId: 'constellation-section', group: '世界', label: '事件关系图', aliases: '星空事件拓扑图', slice: 'festival' },
  { id: 'festival_stage', domId: 'festival-stage', group: '演出', label: '风花节剧场', aliases: '差分立绘', slice: 'festival' },
  { id: 'story_cards', domId: 'story-cards-strip', group: '游玩', label: '剧情分支卡', aliases: '多形态分支卡牌条', slice: 'festival' },
  { id: 'asset_upload', domId: 'asset-upload-panel', group: '演出', label: '上传图片与音乐', aliases: '槽位素材 BGM 上传 背景 立绘', slice: 'assets' },
  { id: 'actor_phil', domId: 'actor-phil-panel', group: '推演', label: '角色观念与变化', aliases: '主体哲学解析与自动演化', advanced: true, slice: 'festival' },
  { id: 'text_mapping', domId: 'text-mapping-panel', group: '推演', label: '从文本提取参数', aliases: '文本映射 五维参数', advanced: true, slice: 'text_mapping' },
  { id: 'overlay_diag', domId: 'overlay-panel', group: '推演', label: '检查重叠特征', aliases: '叠置特征索引诊断', advanced: true, slice: 'festival' },
  { id: 'emergence_lab', domId: 'emergence-panel', group: '推演', label: '生成突发事件', aliases: '自然发生器 三流气泡', advanced: true, slice: 'emergence' },
  { id: 'storylet_stag', domId: 'storylet-stag-panel', group: '推演', label: '挑选下一场戏', aliases: '事件提议调度 猎鹿博弈', advanced: true, slice: 'director' },
  { id: 'event_chunks', domId: 'event-chunk-panel', group: '世界', label: '拆分与合并事件', aliases: '独立事件快照包 合散', advanced: true, slice: 'festival' },
  { id: 'rpgplus_dsl', domId: 'rpgplus-panel', group: '演出', label: '编写剧情脚本', aliases: 'RPGMakerPlus 语义脚本台', advanced: true, slice: 'rpgplus' },
  { id: 'viewer_iso', domId: 'viewer-panel', group: '游玩', label: '切换观察视角', aliases: '视角切换 隐私隔离', advanced: true, slice: 'festival' },
  { id: 'legacy_inspector', domId: 'rm-right-inspector', group: '推演', label: '检查引擎状态', aliases: '经典 7 引擎齿轮检查器', advanced: true, slice: 'gear_bus' },
]);

export const STUDIO_VIEW_PANELS = Object.freeze([
  { id: 'monitor', group: '演出', label: '预览与剪辑', aliases: '监视器 实时画面 时间轴' },
  { id: 'play', group: '游玩', label: '开演舞台', aliases: '沉浸 RP 对话 存档' },
  { id: 'gamelet', group: '游玩', label: '博弈桌', aliases: '非二分博弈桌 对局' },
  { id: 'world_model', group: '推演', label: '预演未来', aliases: '投石问路 后日推演台 世界线' },
  { id: 'terra_atlas', group: '世界', label: '时间·地点·人物沙盘', aliases: '沙盘 泰拉 地图 时间线 因果 知情 atlas' },
  { id: 'actors', group: '世界', label: '角色卡', aliases: '人物 24项参数' },
  { id: 'scenes', group: '世界', label: '场景与地点', aliases: '地方卡 场景卡' },
  { id: 'stocks', group: '世界', label: '调整数值', aliases: '数值格', advanced: true },
  { id: 'switches', group: '世界', label: '剧情开关', aliases: '小开关', advanced: true },
  { id: 'memories', group: '世界', label: '经历与痕迹', aliases: '记忆 线索' },
  { id: 'ego', group: '推演', label: '检查关系网络', aliases: '外置 Ego 点线面', advanced: true },
  { id: 'iceberg', group: '推演', label: '伏笔与暗线', aliases: '冰山暗线' },
  { id: 'rules', group: '推演', label: '触发规则', aliases: '规矩 如果 那么 就' },
  { id: 'flows', group: '世界', label: '联系与道路', aliases: '牵线与道路 路径', advanced: true },
  { id: 'deduce', group: '推演', label: '追溯事件起因', aliases: '挑戏与外部因果轨迹 传话' },
  { id: 'bundle', group: '演出', label: '组合演出素材', aliases: '多侧面结合体' },
  { id: 'art', group: '演出', label: '图片与遮罩', aliases: '美术遮罩 真传图', advanced: true },
  { id: 'composite', group: '演出', label: '分组与选角', aliases: '群组与选角槽', advanced: true },
  { id: 'pov', group: '世界', label: '角色知道什么', aliases: '真相 他以为 知情范围', advanced: true },
  { id: 'chat_view', group: '游玩', label: '消息记录', aliases: '群聊气泡体', advanced: true },
  { id: 'dossier_view', group: '游玩', label: '档案与密信', aliases: '档案与密信卡', advanced: true },
  { id: 'solo_au', group: '游玩', label: '陪玩与平行世界', aliases: 'AU 胶囊' },
  { id: 'plugins', group: '演出', label: '插件管理', aliases: '插件中心', advanced: true },
  { id: 'plugin_slots', group: '演出', label: '配置插件接口', aliases: '6类插件槽', advanced: true },
  { id: 'assets_audit', group: '演出', label: '检查与导出工程', aliases: '资产体检 素材 去重 导入', advanced: true },
]);

export const NAV_GROUP_ORDER = Object.freeze(['游玩', '世界', '演出', '推演']);
const panels = [...STUDIO_VIEW_PANELS, ...LEGACY_DOM_PANELS];
export function buildNavGroups() {
  return NAV_GROUP_ORDER.map(group => [group, panels.filter(p => p.group === group).map(p => [p.id, p.label])]);
}

export function findPanel(id) { return panels.find(p => p.id === id); }
export function matchesPanel(id, query) {
  const p = findPanel(id);
  if (!p) return false;
  const text = [id, p.group, p.label, p.aliases, p.advanced && '高级工具'].filter(Boolean).join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}

export function findLegacyPanelById(catId) {
  return LEGACY_DOM_PANELS.find((p) => p.id === catId) || null;
}
