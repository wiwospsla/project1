// terra_atlas_panel.js - Read-only Terra-style temporal atlas workbench panel.
// Reuses GET /api/terra-atlas/resolve and shared studio_shell return context/tokens.

const SVG_NS = 'http://www.w3.org/2000/svg';
const ATLAS_STATE_KEY = 'p1.terra_atlas.filters.v1';

const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    n.appendChild(typeof child === 'object' && child.nodeType ? child : document.createTextNode(String(child)));
  }
  return n;
};

const svgEl = (tag, attrs = {}, ...children) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined && v !== false) n.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    n.appendChild(typeof child === 'object' && child.nodeType ? child : document.createTextNode(String(child)));
  }
  return n;
};

export function createDefaultAtlasFilters() {
  return {
    observer: 'author',
    observerActorId: '',
    sceneId: '',
    actorId: '',
    timeFrom: '',
    timeTo: '',
    includeUnknownTime: true,
    timeSource: 'any',
    tag: '',
    q: '',
    selectedKind: '',
    selectedId: '',
  };
}

export function readAtlasFiltersFromUrl(search = '') {
  const base = createDefaultAtlasFilters();
  try {
    const p = new URLSearchParams(search || globalThis.location?.search || '');
    if (p.has('atlasObserver')) base.observer = p.get('atlasObserver') || 'author';
    if (p.has('atlasFrom')) base.timeFrom = p.get('atlasFrom') || '';
    if (p.has('atlasTo')) base.timeTo = p.get('atlasTo') || '';
    if (p.has('atlasScene')) base.sceneId = p.get('atlasScene') || '';
    if (p.has('atlasActor')) base.actorId = p.get('atlasActor') || '';
    if (p.has('atlasSource')) base.timeSource = p.get('atlasSource') || 'any';
    if (p.has('atlasTag')) base.tag = p.get('atlasTag') || '';
    if (p.has('atlasQ')) base.q = p.get('atlasQ') || '';
    if (p.has('atlasUnknown')) base.includeUnknownTime = p.get('atlasUnknown') !== '0';
    if (p.has('selectedKind')) base.selectedKind = p.get('selectedKind') || '';
    if (p.has('selectedId')) base.selectedId = p.get('selectedId') || '';
  } catch { /* ignore */ }
  return base;
}

export function writeAtlasFiltersToSession(filters) {
  try {
    sessionStorage.setItem(ATLAS_STATE_KEY, JSON.stringify(filters));
  } catch { /* ignore */ }
}

export function loadAtlasFiltersFromSession() {
  try {
    const raw = sessionStorage.getItem(ATLAS_STATE_KEY);
    if (raw) return { ...createDefaultAtlasFilters(), ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return createDefaultAtlasFilters();
}

export function buildAtlasReturnTo(filters) {
  const p = new URLSearchParams();
  p.set('studioCat', 'terra_atlas');
  if (filters.observer) p.set('atlasObserver', filters.observer);
  if (filters.timeFrom !== '') p.set('atlasFrom', String(filters.timeFrom));
  if (filters.timeTo !== '') p.set('atlasTo', String(filters.timeTo));
  if (filters.sceneId) p.set('atlasScene', filters.sceneId);
  if (filters.actorId) p.set('atlasActor', filters.actorId);
  if (filters.timeSource && filters.timeSource !== 'any') p.set('atlasSource', filters.timeSource);
  if (filters.tag) p.set('atlasTag', filters.tag);
  if (filters.q) p.set('atlasQ', filters.q);
  if (!filters.includeUnknownTime) p.set('atlasUnknown', '0');
  if (filters.selectedKind) p.set('selectedKind', filters.selectedKind);
  if (filters.selectedId) p.set('selectedId', filters.selectedId);
  if (filters.actorId) p.set('actorId', filters.actorId);
  if (filters.sceneId) p.set('sceneId', filters.sceneId);
  return `/?${p.toString()}`;
}

export function buildAtlasApiQuery(filters, snap = null) {
  const p = new URLSearchParams();
  if (snap?.projectId) p.set('projectId', snap.projectId);
  if (snap?.preset) p.set('preset', snap.preset);
  if (filters.observer) p.set('observer', filters.observer);
  if (filters.observerActorId) p.set('observerActorId', filters.observerActorId);
  if (filters.sceneId) p.set('sceneId', filters.sceneId);
  if (filters.actorId) p.set('actorId', filters.actorId);
  if (filters.timeFrom !== '') p.set('timeFrom', String(filters.timeFrom));
  if (filters.timeTo !== '') p.set('timeTo', String(filters.timeTo));
  p.set('includeUnknownTime', filters.includeUnknownTime ? '1' : '0');
  if (filters.timeSource && filters.timeSource !== 'any') p.set('timeSource', filters.timeSource);
  if (filters.tag) p.set('tags', filters.tag);
  if (filters.q) p.set('q', filters.q);
  return p.toString();
}

const syncBrowserUrl = (filters) => {
  try {
    const href = buildAtlasReturnTo(filters);
    history.replaceState(history.state, '', href);
  } catch { /* ignore */ }
};

function renderAbstractMap(data, filters, onPickScene) {
  const allScenes = Array.isArray(data.allScenes) ? data.allScenes : [];
  const edges = Array.isArray(data.sceneEdges) ? data.sceneEdges : [];
  const pos = new Map(allScenes.map((s) => [s.id, s.layout || { x: 100, y: 100 }]));
  const visibleIds = new Set((data.scenes || []).map((s) => s.id));
  const svg = svgEl('svg', {
    class: 'ta-map-svg',
    viewBox: '0 0 1000 440',
    role: 'group',
    'aria-label': '抽象场景关系图（不含真实地理坐标）',
  });
  for (const edge of edges) {
    const a = pos.get(edge.from);
    const b = pos.get(edge.to);
    if (!a || !b) continue;
    svg.appendChild(svgEl('line', {
      class: 'ta-map-edge',
      x1: a.x, y1: a.y, x2: b.x, y2: b.y,
    }));
  }
  const countByScene = new Map((data.sceneGroups || []).map((g) => [g.sceneId, g.eventIds.length]));
  for (const sc of allScenes) {
    const { x, y } = sc.layout || { x: 120, y: 120 };
    const isSel = filters.sceneId === sc.id || (filters.selectedKind === 'scene' && filters.selectedId === sc.id);
    const dim = visibleIds.size > 0 && !visibleIds.has(sc.id) ? '0.42' : '1';
    const g = svgEl('g', {
      class: `ta-map-node${isSel ? ' selected' : ''}`,
      transform: `translate(${x - 84}, ${y - 32})`,
      tabindex: '0',
      role: 'button',
      opacity: dim,
      'data-atlas-map-scene': sc.id,
      'aria-label': `地点 ${sc.name}，相关事件 ${countByScene.get(sc.id) || 0} 条`,
      'aria-pressed': isSel ? 'true' : 'false',
    });
    g.appendChild(svgEl('rect', { width: '168', height: '64' }));
    g.appendChild(svgEl('text', {
      x: '84', y: '28', 'text-anchor': 'middle', fill: '#193e38', 'font-size': '16', 'font-weight': '700',
    }, sc.name.slice(0, 9)));
    g.appendChild(svgEl('text', {
      x: '84', y: '49', 'text-anchor': 'middle', fill: '#5a5243', 'font-size': '13',
    }, `事件 ${countByScene.get(sc.id) || 0}`));
    const activate = () => onPickScene(sc.id);
    g.addEventListener('click', activate);
    g.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); }
    });
    svg.appendChild(g);
  }
  if (allScenes.length === 0) {
    svg.appendChild(svgEl('text', {
      x: '500', y: '220', 'text-anchor': 'middle', fill: '#5a5243', 'font-size': '15',
    }, '当前作用域尚无场景卡片'));
  }
  return svg;
}

export function renderTerraAtlasPanel(container, {
  state,
  snap,
  onReload,
  onSelectSubject,
  onOpenDetail,
  onCloseDetail,
  onOpenStory,
  onOpenActor,
  onResetFilters,
}) {
  const filters = state.filters;
  const data = state.data;
  const root = el('section', {
    id: 'ss-terra-atlas-panel',
    class: 'ta-root',
    'aria-label': '时间·地点·人物沙盘',
  });

  const head = el('header', { class: 'ta-header' });
  const titleWrap = el('div', { class: 'ta-title-wrap' },
    el('h2', { class: 'ta-title' }, '时间·地点·人物沙盘'),
    el('p', { class: 'ta-subtitle' }, '只读权威投影 · 共享工程 / 剧本 / 观察者视角 · 不复制第二份数据'),
  );
  const badges = el('div', { class: 'ta-badges' });
  if (data?.scope) {
    badges.append(
      el('span', { class: 'ta-badge ok', 'data-atlas-scope': '' },
        `${data.scope.projectId} · ${data.scope.preset} · rev ${data.scope.studioRev}`),
      el('span', { class: 'ta-badge', 'data-atlas-observer-badge': '' }, `视角：${data.scope.observer}`),
    );
    if (data.visibility?.hiddenEventCount > 0) {
      badges.append(el('span', { class: 'ta-badge warn', 'data-atlas-hidden-count': String(data.visibility.hiddenEventCount) },
        `已隐藏私密 ${data.visibility.hiddenEventCount} 条`));
    }
    if (data.tickRange?.unknownCount > 0) {
      badges.append(el('span', { class: 'ta-badge warn' }, `未知时刻 ${data.tickRange.unknownCount} 条`));
    }
  }
  head.append(titleWrap, badges);
  root.appendChild(head);

  const disclosureText = data?.disclosures?.note
    || '抽象网格布局（无真实地理坐标）；世界拍、生活拍与故事拍保留各自来源，不做全局时间合并。';
  root.appendChild(el('div', { class: 'ta-disclosure', role: 'note' }, disclosureText));

  // Filter bar
  const filterForm = el('form', { class: 'ta-filters', 'aria-label': '沙盘筛选' });
  filterForm.addEventListener('submit', (e) => {
    e.preventDefault();
    onReload();
  });

  const setSelectedOpt = (sel, val) => { sel.value = val; };
  const obsSel = el('select', { id: 'ta-observer', 'aria-label': '观察者视角' });
  for (const [val, label] of [['author', '作者全知视角'], ['player', '玩家公开视角']]) {
    obsSel.appendChild(el('option', { value: val }, label));
  }
  for (const actor of (data?.allActors || [])) {
    obsSel.appendChild(el('option', { value: actor.id }, `角色视角：${actor.name}`));
  }
  setSelectedOpt(obsSel, filters.observer || 'author');
  obsSel.addEventListener('change', () => {
    filters.observer = obsSel.value;
    onReload();
  });

  const sceneSel = el('select', { id: 'ta-scene', 'aria-label': '地点筛选' });
  sceneSel.appendChild(el('option', { value: '' }, '全部地点'));
  for (const sc of (data?.allScenes || [])) {
    sceneSel.appendChild(el('option', { value: sc.id }, sc.name));
  }
  setSelectedOpt(sceneSel, filters.sceneId || '');
  sceneSel.addEventListener('change', () => {
    filters.sceneId = sceneSel.value;
    filters.selectedKind = scIdOrEmpty(sceneSel.value, 'scene');
    filters.selectedId = sceneSel.value;
    onReload();
  });

  const actorSel = el('select', { id: 'ta-actor', 'aria-label': '人物筛选' });
  actorSel.appendChild(el('option', { value: '' }, '全部人物'));
  for (const act of (data?.allActors || [])) {
    actorSel.appendChild(el('option', { value: act.id }, act.name));
  }
  setSelectedOpt(actorSel, filters.actorId || '');
  actorSel.addEventListener('change', () => {
    filters.actorId = actorSel.value;
    filters.selectedKind = scIdOrEmpty(actorSel.value, 'actor');
    filters.selectedId = actorSel.value;
    onReload();
  });

  const srcSel = el('select', { id: 'ta-time-source', 'aria-label': '时间来源' });
  for (const [val, label] of [['any', '全部来源'], ['world', '世界拍'], ['story', '故事拍'], ['gamelet', '博弈拍']]) {
    srcSel.appendChild(el('option', { value: val }, label));
  }
  setSelectedOpt(srcSel, filters.timeSource || 'any');
  srcSel.addEventListener('change', () => {
    filters.timeSource = srcSel.value;
    onReload();
  });

  const fromIn = el('input', { id: 'ta-time-from', type: 'number', placeholder: '起始拍', value: filters.timeFrom });
  const toIn = el('input', { id: 'ta-time-to', type: 'number', placeholder: '结束拍', value: filters.timeTo });
  const qIn = el('input', { id: 'ta-search', type: 'search', placeholder: '搜索事件/地点/人物…', value: filters.q });
  fromIn.addEventListener('change', () => { filters.timeFrom = fromIn.value.trim(); onReload(); });
  toIn.addEventListener('change', () => { filters.timeTo = toIn.value.trim(); onReload(); });
  qIn.addEventListener('input', () => { filters.q = qIn.value.trim(); });

  const unkChk = el('input', { id: 'ta-include-unknown', type: 'checkbox' });
  unkChk.checked = Boolean(filters.includeUnknownTime);
  unkChk.addEventListener('change', () => { filters.includeUnknownTime = unkChk.checked; onReload(); });

  filterForm.append(
    el('label', { class: 'ta-field' }, '观察者', obsSel),
    el('label', { class: 'ta-field' }, '地点', sceneSel),
    el('label', { class: 'ta-field' }, '人物', actorSel),
    el('label', { class: 'ta-field' }, '时间源', srcSel),
    el('label', { class: 'ta-field' }, '起始拍', fromIn),
    el('label', { class: 'ta-field' }, '结束拍', toIn),
    el('label', { class: 'ta-field' }, '关键词', qIn),
  );

  const actionsRow = el('div', { class: 'ta-filter-actions' },
    el('label', { class: 'ta-chk-label' }, unkChk, '包含未知时刻'),
    el('button', { type: 'submit', class: 'ta-btn primary', id: 'ta-apply-btn' }, '刷新沙盘'),
    el('button', { type: 'button', class: 'ta-btn', id: 'ta-reset-btn' }, '重置筛选'),
  );
  actionsRow.querySelector('#ta-reset-btn').addEventListener('click', () => onResetFilters());
  if (data?.navigation?.directorHref) {
    actionsRow.appendChild(el('a', {
      class: 'ta-btn',
      id: 'ta-open-director',
      href: data.navigation.directorHref,
    }, '打开导演台（保留上下文）'));
  }
  if (data?.facets?.tags?.length) {
    const chips = el('div', { class: 'ta-chips', role: 'group', 'aria-label': '标签筛选' });
    for (const tag of data.facets.tags.slice(0, 12)) {
      const active = filters.tag === tag;
      const chip = el('button', {
        type: 'button',
        class: `ta-chip${active ? ' active' : ''}`,
        'data-atlas-tag': tag,
        'aria-pressed': active ? 'true' : 'false',
      }, tag);
      chip.addEventListener('click', () => {
        filters.tag = active ? '' : tag;
        onReload();
      });
      chips.appendChild(chip);
    }
    actionsRow.appendChild(chips);
  }
  filterForm.appendChild(actionsRow);
  root.appendChild(filterForm);

  if (state.loading) {
    root.appendChild(el('div', { class: 'ta-empty' }, '正在解析沙盘只读快照…'));
  } else if (state.error) {
    root.appendChild(el('div', { class: 'ta-error', role: 'alert', id: 'ta-error-box' }, `沙盘解析失败：${state.error}`));
  } else if (data) {
    if (data.ambiguous?.length) {
      root.appendChild(el('div', { class: 'ta-disclosure', role: 'status' },
        `检测到 ${data.ambiguous.length} 组重名对象（保留稳定 ID 区分，不自动合并）。`));
    }
    if (data.missing?.length) {
      root.appendChild(el('div', { class: 'ta-empty', role: 'status' },
        `部分上游源缺省：${data.missing.map((m) => `${m.kind}(${m.reason})`).join('、')}。其余模块仍可正常使用。`));
    }

    const mapCard = el('div', { class: 'ta-map-card' });
    mapCard.appendChild(renderAbstractMap(data, filters, (sceneId) => {
      filters.sceneId = filters.sceneId === sceneId ? '' : sceneId;
      filters.selectedKind = filters.sceneId ? 'scene' : '';
      filters.selectedId = filters.sceneId;
      onSelectSubject?.('scene', sceneId);
      onReload();
    }));
    root.appendChild(mapCard);

    const grid = el('div', { class: 'ta-grid' });

    // Scenes column
    const scenesPanel = el('section', { class: 'ta-panel', 'aria-label': '地点与场景' });
    scenesPanel.appendChild(el('div', { class: 'ta-panel-head' }, '地点与场景', el('span', {}, `${data.scenes.length}`)));
    const scenesList = el('div', { class: 'ta-list' });
    for (const sc of data.scenes) {
      const isSel = filters.selectedKind === 'scene' && filters.selectedId === sc.id;
      const item = el('article', {
        class: `ta-item${isSel ? ' selected' : ''}`,
        tabindex: '0',
        'data-atlas-scene-card': sc.id,
      },
      el('div', { class: 'ta-item-title' }, sc.name),
      el('div', { class: 'ta-item-meta' }, `${sc.id} · 在场 ${sc.occupantIds.length} 人 · 坐标：未提供`),
      );
      const acts = el('div', { class: 'ta-item-actions' });
      const focusBtn = el('button', { type: 'button', class: 'ta-btn' }, '聚焦场景');
      focusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        filters.sceneId = sc.id;
        filters.selectedKind = 'scene';
        filters.selectedId = sc.id;
        onSelectSubject?.('scene', sc.id);
        onReload();
      });
      const detailBtn = el('button', { type: 'button', class: 'ta-btn', 'data-atlas-open-detail': `scene:${sc.id}` }, '详情');
      detailBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onOpenDetail?.('scene', sc.id, e.currentTarget);
      });
      acts.append(focusBtn, detailBtn, el('a', { class: 'ta-btn', href: sc.links.sceneHref }, '进入地点卡'));
      item.appendChild(acts);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenDetail?.('scene', sc.id, e.currentTarget);
        }
      });
      item.addEventListener('click', () => {
        filters.selectedKind = 'scene';
        filters.selectedId = sc.id;
        onSelectSubject?.('scene', sc.id);
        writeAtlasFiltersToSession(filters);
        syncBrowserUrl(filters);
      });
      scenesList.appendChild(item);
    }
    if (!data.scenes.length) scenesList.appendChild(el('div', { class: 'ta-empty' }, '没有匹配的地点。'));
    scenesPanel.appendChild(scenesList);

    // Actors column
    const actorsPanel = el('section', { class: 'ta-panel', 'aria-label': '人物与状态' });
    actorsPanel.appendChild(el('div', { class: 'ta-panel-head' }, '人物与状态', el('span', {}, `${data.actors.length}`)));
    const actorsList = el('div', { class: 'ta-list' });
    for (const act of data.actors) {
      const isSel = filters.selectedKind === 'actor' && filters.selectedId === act.id;
      const item = el('article', {
        class: `ta-item${isSel ? ' selected' : ''}`,
        tabindex: '0',
        'data-atlas-actor-card': act.id,
      },
      el('div', { class: 'ta-item-title' }, act.name),
      el('div', { class: 'ta-item-meta' }, `${act.sceneName || '地点未知'} · 生活拍 ${act.lifeTick ?? '未知'}`),
      el('div', { class: 'ta-item-meta' }, act.summary),
      );
      const acts = el('div', { class: 'ta-item-actions' });
      const focusBtn = el('button', { type: 'button', class: 'ta-btn' }, '按TA筛选');
      focusBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        filters.actorId = act.id;
        filters.selectedKind = 'actor';
        filters.selectedId = act.id;
        onSelectSubject?.('actor', act.id);
        onReload();
      });
      const detailBtn = el('button', { type: 'button', class: 'ta-btn', 'data-atlas-open-detail': `actor:${act.id}` }, '时间线详情');
      detailBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onOpenDetail?.('actor', act.id, e.currentTarget);
      });
      acts.append(focusBtn, detailBtn, el('a', { class: 'ta-btn', href: act.links.actorHref }, '进入人物卡'));
      item.appendChild(acts);
      item.addEventListener('click', () => onOpenDetail?.('actor', act.id, item));
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenDetail?.('actor', act.id, item);
        }
      });
      actorsList.appendChild(item);
    }
    if (!data.actors.length) actorsList.appendChild(el('div', { class: 'ta-empty' }, '没有匹配的人物。'));
    actorsPanel.appendChild(actorsList);

    // Events & story facts column
    const eventsPanel = el('section', { class: 'ta-panel', 'aria-label': '时间事件与故事事实' });
    eventsPanel.appendChild(el('div', { class: 'ta-panel-head' }, '事件与故事事实',
      el('span', { 'data-atlas-event-count': String(data.events.length) }, `${data.events.length}/${data.totalMatchingEvents}`)));
    const eventsList = el('div', { class: 'ta-list' });
    for (const ev of data.events) {
      const isSel = filters.selectedKind === ev.sourceKind && filters.selectedId === ev.rawId;
      const tickLabel = ev.tick === null ? '时刻未知' : `${ev.timeSource} · 第 ${ev.tick} 拍`;
      const item = el('article', {
        class: `ta-item${isSel ? ' selected' : ''}`,
        tabindex: '0',
        'data-atlas-event-card': ev.id,
        'data-atlas-visibility': ev.visibility,
      },
      el('div', { class: 'ta-item-title' }, `${ev.label}（${ev.visibility === 'public' ? '公开' : '私密'}）`),
      el('div', { class: 'ta-item-meta' }, `${tickLabel} · 来源 ${ev.provenance.source}`),
      el('div', { class: 'ta-item-meta' }, ev.summary || '（无摘要）'),
      );
      const acts = el('div', { class: 'ta-item-actions' });
      const detailBtn = el('button', { type: 'button', class: 'ta-btn', 'data-atlas-open-detail': `event:${ev.id}` }, '深层详情');
      detailBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onOpenDetail?.('event', ev.id, e.currentTarget);
      });
      const storyBtn = el('button', { type: 'button', class: 'ta-btn primary', 'data-atlas-open-story': ev.id }, '打开故事工作台');
      storyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        filters.selectedKind = ev.sourceKind;
        filters.selectedId = ev.rawId;
        writeAtlasFiltersToSession(filters);
        const returnTo = buildAtlasReturnTo(filters);
        onOpenStory?.(ev, returnTo);
      });
      acts.append(detailBtn, storyBtn);
      if (ev.links?.directorHref) {
        acts.appendChild(el('a', { class: 'ta-btn', href: ev.links.directorHref }, '导演台'));
      }
      item.appendChild(acts);
      item.addEventListener('click', () => onOpenDetail?.('event', ev.id, item));
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenDetail?.('event', ev.id, item);
        }
      });
      eventsList.appendChild(item);
    }
    if (!data.events.length) eventsList.appendChild(el('div', { class: 'ta-empty' }, '当前筛选条件下无可见事件。'));
    eventsPanel.appendChild(eventsList);

    grid.append(scenesPanel, actorsPanel, eventsPanel);
    root.appendChild(grid);

    if (data.works?.length) {
      const worksPanel = el('section', { class: 'ta-panel', 'aria-label': '导演作品' });
      worksPanel.appendChild(el('div', { class: 'ta-panel-head' }, '独立导演作品', el('span', {}, `${data.works.length}`)));
      const row = el('div', { class: 'ta-item-actions' });
      for (const w of data.works) {
        row.appendChild(el('a', { class: 'ta-btn', href: w.links.directorHref, 'data-atlas-work-link': w.workId },
          `${w.title} (v${w.provenance.version})`));
      }
      worksPanel.appendChild(row);
      root.appendChild(worksPanel);
    }

    if (state.detailOpen) {
      root.appendChild(renderDetailDrawer(state, { onCloseDetail, onOpenDetail, onOpenStory, onOpenActor, filters }));
    }
  }

  container.appendChild(root);
  return root;
}

function renderDetailDrawer(state, { onCloseDetail, onOpenDetail, onOpenStory, onOpenActor, filters }) {
  const drawer = el('aside', {
    id: 'ta-detail-drawer',
    class: 'ta-detail-drawer',
    role: 'region',
    'aria-labelledby': 'ta-detail-title',
    'aria-label': '沙盘深层详情抽屉',
    tabindex: '-1',
  });
  drawer.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCloseDetail?.();
    }
  });

  const head = el('div', { class: 'ta-detail-head' });
  const heading = el('div', { class: 'ta-detail-heading' });
  const closeBtn = el('button', {
    type: 'button',
    class: 'ta-btn',
    id: 'ta-detail-close',
    'aria-label': '关闭详情抽屉',
  }, '关闭 (Esc)');
  closeBtn.addEventListener('click', () => onCloseDetail?.());

  if (state.detailLoading) {
    heading.appendChild(el('h3', { id: 'ta-detail-title', class: 'ta-detail-title' }, '正在加载只读详情…'));
    head.append(heading, closeBtn);
    drawer.append(head, el('div', { class: 'ta-empty' }, '正在从权威源解析深层上下文…'));
    return drawer;
  }

  if (state.detailError) {
    heading.appendChild(el('h3', { id: 'ta-detail-title', class: 'ta-detail-title' }, '无法显示详情'));
    head.append(heading, closeBtn);
    drawer.append(head, el('div', { class: 'ta-error', role: 'alert', id: 'ta-detail-error' }, state.detailError));
    return drawer;
  }

  const d = state.detail;
  if (!d) return drawer;

  heading.append(
    el('h3', { id: 'ta-detail-title', class: 'ta-detail-title' }, d.title || d.id),
    el('div', { class: 'ta-item-meta', 'data-detail-provenance': '' },
      `来源：${d.provenance?.source || 'unknown'} · 版本 ${d.provenance?.version ?? '未标'} · 视角 ${d.visibility?.observer || 'author'} · 只读投影`),
  );
  head.append(heading, closeBtn);
  drawer.appendChild(head);

  const metaGrid = el('div', { class: 'ta-detail-meta-grid' });
  metaGrid.append(
    el('div', { class: 'ta-detail-kv' },
      el('span', { class: 'ta-detail-k' }, '发生时刻'),
      el('span', { class: 'ta-detail-v', 'data-detail-time': '' },
        d.time?.tick === null ? (d.time?.note || '未知') : `${d.time?.source || ''} · 第 ${d.time.tick} 拍`)),
    el('div', { class: 'ta-detail-kv' },
      el('span', { class: 'ta-detail-k' }, '可见性'),
      el('span', { class: 'ta-detail-v', 'data-detail-visibility': d.visibility?.level || 'public' },
        d.visibility?.level === 'public' ? '公开' : `受限（${d.visibility?.level}）`)),
    el('div', { class: 'ta-detail-kv' },
      el('span', { class: 'ta-detail-k' }, '知情见证者'),
      el('span', { class: 'ta-detail-v', 'data-detail-knowers': '' },
        d.visibility?.knowersRecorded ? d.visibility.knowers.join('、') : '未记录（不推断补全）')),
    el('div', { class: 'ta-detail-kv' },
      el('span', { class: 'ta-detail-k' }, '对象引用'),
      el('span', { class: 'ta-detail-v' }, `${d.kind} · ${d.rawId}`)),
  );
  drawer.appendChild(metaGrid);

  if (d.summary) {
    drawer.appendChild(el('p', { class: 'ta-detail-summary' }, d.summary));
  }

  if (d.unknowns?.length) {
    const unkBox = el('div', { class: 'ta-disclosure', 'data-detail-unknowns': '' });
    unkBox.append(el('strong', {}, '显式未知项：'), d.unknowns.map((u) => u.label).join('；'));
    drawer.appendChild(unkBox);
  }

  // Action links preserving atlas filters + selected detail in returnTo.
  const actions = el('div', { class: 'ta-item-actions', 'data-detail-actions': '' });
  if (d.links?.storyHref) {
    const storyBtn = el('a', {
      class: 'ta-btn primary',
      id: 'ta-detail-open-story',
      href: d.links.storyHref,
    }, '打开故事工作台（保留上下文）');
    storyBtn.addEventListener('click', (e) => {
      if (!onOpenStory) return;
      e.preventDefault();
      writeAtlasFiltersToSession(filters);
      onOpenStory({
        id: d.id,
        rawId: d.rawId,
        sourceKind: d.sourceKind,
        actorIds: (d.actors || []).map((a) => a.id),
        sceneIds: (d.scenes || []).map((s) => s.id),
        links: { storyHref: d.links.storyHref },
      }, d.links.returnTo || buildAtlasReturnTo(filters));
    });
    actions.appendChild(storyBtn);
  }
  if (d.links?.actorHref) {
    const actorLink = el('a', {
      class: 'ta-btn',
      id: 'ta-detail-open-actor',
      href: d.links.actorHref,
    }, '打开人物与生活（保留上下文）');
    actorLink.addEventListener('click', (e) => {
      if (!onOpenActor) return;
      e.preventDefault();
      writeAtlasFiltersToSession(filters);
      const targetActorId = d.kind === 'actor' ? d.rawId : (d.actors?.[0]?.id || '');
      onOpenActor(targetActorId, d.links.actorHref, d.links.returnTo || buildAtlasReturnTo(filters));
    });
    actions.appendChild(actorLink);
  }
  if (d.links?.sceneHref) {
    actions.appendChild(el('a', { class: 'ta-btn', id: 'ta-detail-open-scene', href: d.links.sceneHref }, '进入地点卡'));
  }
  if (d.links?.directorHref) {
    actions.appendChild(el('a', { class: 'ta-btn', id: 'ta-detail-open-director', href: d.links.directorHref }, '导演台'));
  }
  drawer.appendChild(actions);

  // Causal context section
  const causalSec = el('section', { class: 'ta-detail-section', 'aria-label': '因果关系', 'data-detail-causal': '' });
  causalSec.appendChild(el('h4', { class: 'ta-detail-subtitle' }, '因果上下文'));
  causalSec.appendChild(el('div', { class: 'ta-item-meta' }, d.causal?.note || '无可见因果记录。'));
  const renderEdgeList = (label, edges) => {
    if (!edges?.length) return;
    causalSec.appendChild(el('div', { class: 'ta-item-meta' }, label));
    const list = el('div', { class: 'ta-detail-list' });
    for (const edge of edges) {
      const btn = el('button', { type: 'button', class: 'ta-btn', 'data-detail-peer': edge.peerId || edge.from },
        `${edge.kind}：${edge.peerLabel || `${edge.from} → ${edge.to}`}${edge.peerTick != null ? `（第 ${edge.peerTick} 拍）` : ''}`);
      btn.addEventListener('click', () => {
        const nextId = edge.peerId || edge.from;
        if (nextId) onOpenDetail?.('event', nextId, btn);
      });
      list.appendChild(btn);
    }
    causalSec.appendChild(list);
  };
  renderEdgeList('上游原因：', d.causal?.incoming);
  renderEdgeList('下游结果：', d.causal?.outgoing);
  renderEdgeList('关联因果：', d.causal?.related);
  drawer.appendChild(causalSec);

  // Actor timelines section
  if (d.actorTimelines?.length) {
    const tlSec = el('section', { class: 'ta-detail-section', 'aria-label': '人物时间线', 'data-detail-timelines': '' });
    tlSec.appendChild(el('h4', { class: 'ta-detail-subtitle' }, '人物时间线'));
    for (const tl of d.actorTimelines) {
      const block = el('div', { class: 'ta-detail-timeline' });
      block.appendChild(el('div', { class: 'ta-item-title' },
        `${tl.name}（生活拍 ${tl.lifeTick ?? '未知'} · ${tl.sceneName || '地点未知'}）`));
      if (!tl.timeline.length) {
        block.appendChild(el('div', { class: 'ta-item-meta' }, '当前视角下无关联可见事件。'));
      } else {
        for (const te of tl.timeline) {
          const rowBtn = el('button', {
            type: 'button',
            class: `ta-detail-tl-row${te.isCurrent ? ' current' : ''}`,
            'data-detail-tl-event': te.id,
          }, `${te.tick === null ? '时刻未知' : `第 ${te.tick} 拍`} · ${te.label}${te.visibility === 'public' ? '' : '（受限）'}`);
          rowBtn.addEventListener('click', () => onOpenDetail?.('event', te.id, rowBtn));
          block.appendChild(rowBtn);
        }
      }
      tlSec.appendChild(block);
    }
    drawer.appendChild(tlSec);
  }

  // Scene events section
  if (d.events?.length) {
    const evSec = el('section', { class: 'ta-detail-section', 'aria-label': '地点相关事件' });
    evSec.appendChild(el('h4', { class: 'ta-detail-subtitle' }, `地点相关事件（${d.events.length}）`));
    const list = el('div', { class: 'ta-detail-list' });
    for (const ev of d.events) {
      const btn = el('button', { type: 'button', class: 'ta-btn', 'data-detail-scene-event': ev.id },
        `${ev.tick === null ? '时刻未知' : `第 ${ev.tick} 拍`} · ${ev.label}`);
      btn.addEventListener('click', () => onOpenDetail?.('event', ev.id, btn));
      list.appendChild(btn);
    }
    evSec.appendChild(list);
    drawer.appendChild(evSec);
  }

  if (d.memories?.length) {
    const memSec = el('section', { class: 'ta-detail-section', 'aria-label': '角色记忆' });
    memSec.appendChild(el('h4', { class: 'ta-detail-subtitle' }, `权威角色记忆（${d.memories.length}）`));
    for (const m of d.memories) {
      memSec.appendChild(el('div', { class: 'ta-item-meta' }, `${m.tick === null ? '时刻未知' : `第 ${m.tick} 拍`} · ${m.text}`));
    }
    drawer.appendChild(memSec);
  }

  return drawer;
}

const scIdOrEmpty = (val, kind) => (val ? kind : '');

export async function fetchTerraAtlas(filters, snap = null) {
  const qs = buildAtlasApiQuery(filters, snap);
  const res = await fetch(`/api/terra-atlas/resolve${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
  const json = await res.json().catch(() => ({ ok: false, code: `HTTP_${res.status}` }));
  if (!res.ok || !json.ok) {
    return { ok: false, status: res.status, error: json.message || json.code || `HTTP_${res.status}`, data: json };
  }
  return { ok: true, status: res.status, data: json };
}

export async function fetchTerraAtlasDetail({ kind, id, filters, snap = null }) {
  const p = new URLSearchParams(buildAtlasApiQuery(filters || {}, snap));
  p.set('kind', String(kind || ''));
  p.set('id', String(id || ''));
  const res = await fetch(`/api/terra-atlas/detail?${p.toString()}`, { cache: 'no-store' });
  const json = await res.json().catch(() => ({ ok: false, code: `HTTP_${res.status}` }));
  if (!res.ok || !json.ok) {
    return { ok: false, status: res.status, error: json.message || json.code || `HTTP_${res.status}`, data: json };
  }
  return { ok: true, status: res.status, data: json };
}
