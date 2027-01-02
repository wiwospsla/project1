// Frozen page scope definitions for the 8 dedicated routes (R12 Phase 1 step 1).
// Each route maps to a single functional type, legacy query fallback, and isolation mode.

export const PAGE_SCOPES = Object.freeze({
  '/world': Object.freeze({
    route: '/world',
    cat: 'world_sim',
    title: '世界沙盘 · P1 故事工作台',
    mode: 'workbench_scope',
    legacyQuery: '/?studioCat=world_sim',
    keepPanelIds: Object.freeze(['world_sim']),
    keepDomIds: Object.freeze(['world-sim-plus-panel']),
    emptyText: '世界沙盘暂无运行快照。',
    nextHref: '/story-map',
    nextLabel: '前往故事图谱',
  }),
  '/story-map': Object.freeze({
    route: '/story-map',
    cat: 'story_process',
    title: '故事图谱 · P1 故事工作台',
    mode: 'workbench_scope',
    legacyQuery: '/?studioCat=story_process',
    keepPanelIds: Object.freeze(['story_process']),
    keepDomIds: Object.freeze(['story-process-panel']),
    emptyText: '当前还没有故事节点或关系边。',
    nextHref: '/world',
    nextLabel: '前往世界沙盘',
  }),
  '/life': Object.freeze({
    route: '/life',
    cat: 'life',
    title: '人物生活 · P1 故事工作台',
    mode: 'shell',
    shellFile: 'life_page.html',
    // No standalone studioCat=life; previously opened via p1:life-open from actors cards.
    legacyQuery: '/?studioCat=actors',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze(['life-panel', 'ctx-inspector']),
    emptyText: '尚未读取到可展示的人物生活状态。',
    nextHref: '/oc-gallery',
    nextLabel: '打开人物馆',
  }),
  '/assets': Object.freeze({
    route: '/assets',
    cat: 'assets_audit',
    title: '素材体检与导出 · P1 故事工作台',
    mode: 'shell',
    shellFile: 'assets_page.html',
    legacyQuery: '/?studioCat=assets_audit',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze(['p1-page-root', 'ctx-inspector']),
    emptyText: '当前尚未生成素材体检结果。',
    nextHref: '/publish',
    nextLabel: '前往导出与发布',
  }),
  '/style': Object.freeze({
    route: '/style',
    cat: 'style',
    title: '风格包 · P1 故事工作台',
    mode: 'shell',
    shellFile: 'style_page.html',
    legacyQuery: '/?studioCat=style',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze(['p1-page-root', 'ctx-inspector']),
    emptyText: '尚未读取到风格包目录。',
    nextHref: '/oc-gallery',
    nextLabel: '打开人物馆',
  }),
  '/assistant': Object.freeze({
    route: '/assistant',
    cat: 'assistant',
    title: '制作助手 · P1 故事工作台',
    mode: 'shell',
    shellFile: 'assistant_page.html',
    // No standalone studioCat=assistant; previously opened via #ss-btn-open-pa in assets_audit.
    legacyQuery: '/?studioCat=assets_audit',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze(['p1-page-root', 'ctx-inspector']),
    emptyText: '制作助手尚未打开任务抽屉。',
    nextHref: '/assets',
    nextLabel: '查看素材体检',
  }),
  '/publish': Object.freeze({
    route: '/publish',
    cat: 'assets_audit',
    title: '导出与发布 · P1 故事工作台',
    mode: 'workbench_scope',
    // No standalone studioCat=publish; previously under assets_audit and /director publish dialog.
    legacyQuery: '/?studioCat=assets_audit',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze([]),
    emptyText: '尚无待导出的作品快照。',
    nextHref: '/director',
    nextLabel: '前往剧本分镜',
  }),
  '/oc/:id': Object.freeze({
    route: '/oc/:id',
    cat: 'oc_gallery',
    title: '人物详情 · OC 人物馆',
    mode: 'dynamic_shell',
    shellFile: 'oc_gallery.html',
    legacyQuery: '/oc-gallery',
    keepPanelIds: Object.freeze([]),
    keepDomIds: Object.freeze(['oc-gallery', 'ctx-inspector']),
    emptyText: '未找到指定角色档案。',
    nextHref: '/oc-gallery',
    nextLabel: '返回人物馆',
  }),
});

export const WORKSPACE_ROUTES = Object.freeze([
  '/',
  '/oc-gallery',
  '/world',
  '/story-map',
  '/director',
  '/director/puppet',
  '/life',
  '/assets',
  '/style',
  '/assistant',
  '/publish',
  '/oc/:id',
]);

export const LEGACY_ROUTE_ALIASES = Object.freeze(new Map([
  ['/story_map', '/story-map'],
  ['/story-graph', '/story-map'],
  ['/storymap', '/story-map'],
  ['/starmap', '/story-map'],
]));

export function getPageScope(pathname) {
  if (typeof pathname !== 'string') return null;
  return Object.hasOwn(PAGE_SCOPES, pathname) ? PAGE_SCOPES[pathname] : null;
}

export function serializePageScope(scope) {
  return JSON.stringify(scope).replace(/</g, '\\u003c');
}
