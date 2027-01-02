// story_map_viz.js - Story-grammar 6-factor visualization & xstate 5.33.5 Mode state machine panel.
// Reuses existing authoritative endpoints (/api/story/grammar-preview, /api/subject/modes) and vendored xstate.
// Zero new KV keys, zero invented state semantics, zero external dependencies.

const SVG_NS = 'http://www.w3.org/2000/svg';
const XSTATE_ESM_URL = '/vendor/xstate/xstate.esm.js';

export const STORY_FACTOR_KINDS = Object.freeze([
  'structure',
  'role',
  'event',
  'conflict',
  'motif',
  'arc',
]);

export const STORY_FACTOR_LABELS = Object.freeze({
  structure: '结构（structure）',
  role: '角色（role）',
  event: '事件（event）',
  conflict: '冲突（conflict）',
  motif: '意象（motif）',
  arc: '弧光（arc）',
});

export const SYUZHET_MODES = Object.freeze([
  'dramatic_irony',
  'mystery',
  'chronological',
  'rashomon',
]);

const MODE_LABELS = Object.freeze({
  dramatic_irony: '戏剧反讽',
  mystery: '悬疑推理',
  chronological: '编年顺叙',
  rashomon: '罗生门',
  standalone: '独立手写',
  linked: '联动推演',
});

const mkEl = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    if (typeof child === 'object' && typeof child.nodeType === 'number') node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
};

const mkSvg = (tag, attrs = {}, ...children) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    if (typeof child === 'object' && typeof child.nodeType === 'number') node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
};

let xstateModPromise = null;
export function loadVendoredXstate() {
  if (!xstateModPromise) {
    xstateModPromise = import(XSTATE_ESM_URL).catch(() => null);
  }
  return xstateModPromise;
}

export function buildStoryModeMachineConfig(modeData = {}, storyView = {}) {
  const modesMap = modeData?.modes && typeof modeData.modes === 'object' ? modeData.modes : {};
  const modeIds = Object.keys(modesMap).filter((id) => modesMap[id]?.enabled !== false);
  const currentSyuzhet = SYUZHET_MODES.includes(storyView?.syuzhetMode)
    ? storyView.syuzhetMode
    : 'dramatic_irony';

  if (modeIds.length > 0) {
    const activeRoot = modeData.rootId && modeIds.includes(modeData.rootId)
      ? modeData.rootId
      : modeIds[0];
    const states = {};
    for (const id of modeIds) {
      const m = modesMap[id] || {};
      const children = Array.isArray(m.children) ? m.children.filter((c) => modeIds.includes(c)) : [];
      const on = {};
      for (const target of modeIds) {
        if (target === id) continue;
        on[`SELECT_${target.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()}`] = { target };
      }
      states[id] = {
        meta: {
          modeId: id,
          label: m.label || id,
          layerCount: Array.isArray(m.layers) ? m.layers.length : 0,
          children,
          source: 'unified_studio_state.modes',
        },
        on,
      };
    }
    return {
      id: 'p1_mode_composition_machine',
      initial: activeRoot,
      source: 'unified_studio_state.modes',
      states,
    };
  }

  // Fallback directly to authoritative story_process syuzhetMode states (no invented semantics).
  const states = {};
  for (const mode of SYUZHET_MODES) {
    const on = {};
    for (const target of SYUZHET_MODES) {
      if (target === mode) continue;
      on[`SWITCH_${target.toUpperCase()}`] = { target };
    }
    states[mode] = {
      meta: {
        modeId: mode,
        label: MODE_LABELS[mode] || mode,
        layerCount: 0,
        children: [],
        source: 'story_process_state.syuzhetMode',
      },
      on,
    };
  }
  return {
    id: 'p1_story_syuzhet_mode_machine',
    initial: currentSyuzhet,
    source: 'story_process_state.syuzhetMode',
    states,
  };
}

export function extractMachineGraph(xstateMod, config) {
  let machine = null;
  let initialSnapshot = null;
  let engine = 'config-fallback';

  if (xstateMod && typeof xstateMod.createMachine === 'function') {
    try {
      machine = xstateMod.createMachine({
        id: config.id,
        initial: config.initial,
        states: config.states,
      });
      if (typeof xstateMod.getInitialSnapshot === 'function') {
        initialSnapshot = xstateMod.getInitialSnapshot(machine);
      } else if (typeof xstateMod.createActor === 'function') {
        const actor = xstateMod.createActor(machine);
        actor.start();
        initialSnapshot = actor.getSnapshot();
        actor.stop();
      }
      engine = 'xstate@5.33.5';
    } catch {
      machine = null;
    }
  }

  const stateNames = Object.keys(config.states || {});
  const current = (initialSnapshot && typeof initialSnapshot.value === 'string')
    ? initialSnapshot.value
    : config.initial;
  const edges = [];
  for (const from of stateNames) {
    const on = config.states[from]?.on || {};
    for (const [eventType, def] of Object.entries(on)) {
      const target = typeof def === 'string' ? def : def?.target;
      if (target && stateNames.includes(target)) {
        edges.push({ from, to: target, eventType });
      }
    }
  }

  return {
    engine,
    machine,
    snapshot: initialSnapshot,
    source: config.source,
    states: stateNames.map((id) => ({
      id,
      label: config.states[id]?.meta?.label || MODE_LABELS[id] || id,
      layerCount: config.states[id]?.meta?.layerCount || 0,
      children: config.states[id]?.meta?.children || [],
    })),
    current,
    edges,
  };
}

function summarizeFactorParams(factor) {
  const p = factor?.params || {};
  switch (factor?.kind) {
    case 'structure':
      return `段数 ${p.segmentCount ?? (p.segments?.length || 0)} · 模板 ${p.template || '%beat%'}`;
    case 'role':
      return `角色 ${(p.actors || []).slice(0, 3).join(' / ') || '—'} · 对白密度 ${p.dialogueDensity ?? '—'}`;
    case 'event':
      return `节奏 ${p.tempo || '—'} (${p.pacingDensity ?? '—'}) · 拍数 ${p.beatCount ?? '—'}`;
    case 'conflict':
      return `张力档 ${p.tensionBand || '—'} · 节奏 ${p.pacingDensity ?? '—'}`;
    case 'motif':
      return `焦点 ${p.detailFocus || '—'} · 规则数 ${(p.ruleKeys || []).length}`;
    case 'arc':
      return `曲线 ${p.curveShape || '—'} · 段数 ${p.segmentCount ?? '—'}`;
    default:
      return Object.keys(p).slice(0, 3).join(', ') || '无额外参数';
  }
}

export function normalizeFactorResponse(data) {
  const raw = Array.isArray(data?.factors) ? data.factors : [];
  const byKind = new Map();
  for (const item of raw) {
    if (item && typeof item === 'object' && STORY_FACTOR_KINDS.includes(item.kind)) {
      byKind.set(item.kind, item);
    }
  }
  return {
    ok: Boolean(data?.ok),
    degraded: Boolean(data?.degraded),
    parserAvailable: Boolean(data?.parserAvailable),
    provider: data?.provider || 'story-grammar',
    version: data?.version || '',
    seed: data?.seed ?? null,
    count: data?.count ?? 0,
    template: data?.template || '%beat%',
    signature: data?.signature || '',
    beats: Array.isArray(data?.beats) ? data.beats : [],
    factors: STORY_FACTOR_KINDS.map((kind) => byKind.get(kind)).filter(Boolean),
    missingKinds: STORY_FACTOR_KINDS.filter((kind) => !byKind.has(kind)),
  };
}

export function createStoryMapVizState() {
  return {
    loading: false,
    loaded: false,
    error: '',
    factorsData: null,
    selectedFactorKind: '',
    selectedFactorId: '',
    inspectorOpen: false,
    modeData: null,
    modeError: '',
    xstateMod: null,
    xstateLoading: false,
    activeModeState: '',
    modeGraph: null,
    modeLastEvent: '',
    // R15 Phase 2: 4-axis independent tab state
    activeAxis: 'shot_order',
    axisViewer: 'player',
    axisPayloads: {},
    axisErrors: {},
    axisLoading: false,
    axisLoadedViewer: '',
  };
}

export async function loadFourAxisData(state, viewer = null, fetchFn = fetch) {
  const targetViewer = String(viewer || state.axisViewer || 'player').trim().toLowerCase() || 'player';
  state.axisViewer = targetViewer;
  state.axisLoading = true;
  if (!state.axisPayloads || typeof state.axisPayloads !== 'object') state.axisPayloads = {};
  if (!state.axisErrors || typeof state.axisErrors !== 'object') state.axisErrors = {};
  try {
    const results = await Promise.all(
      STORY_FOUR_AXIS_IDS.map(async (axisId) => {
        try {
          const url = `/api/story/axis/${encodeURIComponent(axisId)}?viewer=${encodeURIComponent(targetViewer)}`;
          const r = await fetchFn(url, { cache: 'no-store' });
          const data = await r.json().catch(() => null);
          return { axisId, ok: Boolean(r.ok && data?.ok), status: r.status, data };
        } catch (err) {
          return { axisId, ok: false, status: 0, error: err?.message || 'FETCH_FAILED' };
        }
      }),
    );
    for (const res of results) {
      if (res.ok && res.data) {
        state.axisPayloads[res.axisId] = res.data;
        delete state.axisErrors[res.axisId];
      } else {
        state.axisErrors[res.axisId] = res.data?.code || res.error || `HTTP_${res.status}`;
      }
    }
    state.axisLoadedViewer = targetViewer;
  } finally {
    state.axisLoading = false;
  }
  return state.axisPayloads;
}

export function getActiveFactor(state) {
  const factors = Array.isArray(state?.factorsData?.factors) ? state.factorsData.factors : [];
  if (factors.length === 0) return null;
  if (state?.selectedFactorKind) {
    return factors.find((f) => f.kind === state.selectedFactorKind) || null;
  }
  return factors[0] || null;
}

export function selectFactorNode(state, factorOrKind) {
  const kind = typeof factorOrKind === 'string' ? factorOrKind : (factorOrKind?.kind || '');
  const factors = Array.isArray(state?.factorsData?.factors) ? state.factorsData.factors : [];
  const matched = factors.find((f) => f.kind === kind) || (typeof factorOrKind === 'object' ? factorOrKind : null);
  if (!matched || !matched.kind) return null;
  state.selectedFactorKind = matched.kind;
  state.selectedFactorId = matched.id || '';
  state.inspectorOpen = true;
  return matched;
}

export function closeFactorInspector(state) {
  const active = getActiveFactor(state);
  if (active) {
    state.selectedFactorKind = active.kind;
    state.selectedFactorId = active.id || state.selectedFactorId || '';
  }
  state.inspectorOpen = false;
  return {
    inspectorOpen: state.inspectorOpen,
    selectedFactorKind: state.selectedFactorKind || '',
    selectedFactorId: state.selectedFactorId || '',
  };
}

export async function loadStoryMapVizData(state, storyView = null, fetchFn = fetch) {
  if (state.loading) return;
  state.loading = true;
  state.error = '';
  state.modeError = '';
  try {
    const [fRes, mRes, xs] = await Promise.all([
      fetchFn('/api/story/grammar-preview?count=3', { cache: 'no-store' })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' })),
      fetchFn('/api/subject/modes', { cache: 'no-store' })
        .then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => null) }))
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'FETCH_FAILED' })),
      loadVendoredXstate(),
      loadFourAxisData(state, state.axisViewer || 'player', fetchFn),
    ]);

    state.xstateMod = xs;
    if (fRes.ok && fRes.data?.ok) {
      state.factorsData = normalizeFactorResponse(fRes.data);
      const existing = state.selectedFactorKind
        ? state.factorsData.factors.find((f) => f.kind === state.selectedFactorKind)
        : null;
      if (existing) {
        state.selectedFactorId = existing.id || state.selectedFactorId || '';
      } else if (state.factorsData.factors[0]) {
        state.selectedFactorKind = state.factorsData.factors[0].kind;
        state.selectedFactorId = state.factorsData.factors[0].id || '';
        state.inspectorOpen = true;
      }
    } else {
      state.factorsData = null;
      state.error = fRes.data?.message || fRes.data?.code || fRes.error || `HTTP_${fRes.status}`;
    }

    if (mRes.ok && mRes.data?.ok) {
      state.modeData = mRes.data;
    } else {
      state.modeData = null;
      state.modeError = mRes.data?.code || mRes.error || `HTTP_${mRes.status}`;
    }

    const cfg = buildStoryModeMachineConfig(state.modeData, storyView || {});
    state.modeGraph = extractMachineGraph(state.xstateMod, cfg);
    state.activeModeState = state.modeGraph.current;
    state.loaded = true;
  } finally {
    state.loading = false;
  }
}

export function renderStoryFactorsPanel(state, rerender, opts = {}) {
  const active = getActiveFactor(state);
  const inspectedKind = active?.kind || state.selectedFactorKind || '';
  const inspectedId = active?.id || state.selectedFactorId || '';
  if (active) {
    state.selectedFactorKind = active.kind;
    state.selectedFactorId = active.id || state.selectedFactorId || '';
  }

  const wrap = mkEl('section', {
    id: 'smv-factors-panel',
    class: 'smv-panel',
    'aria-label': 'story-grammar 6 类叙事因子',
    'data-smv-loaded': state.loaded ? '1' : '0',
    'data-inspected-kind': inspectedKind,
    'data-inspected-id': inspectedId,
    'data-inspector-open': state.inspectorOpen && active ? 'true' : 'false',
  });
  const head = mkEl('div', { class: 'smv-head' });
  const titleWrap = mkEl('div', { class: 'smv-title-wrap' },
    mkEl('h3', { class: 'smv-title' }, 'story-grammar 六类叙事因子'),
    mkEl('span', { class: 'smv-sub' },
      '实时读取 /api/story/grammar-preview（权威故事语法编译输出），点击任意因子展开检视器。'),
  );
  const metaRow = mkEl('div', { class: 'smv-meta-row' });
  const fd = state.factorsData;
  if (fd) {
    metaRow.append(
      mkEl('span', { class: `smv-badge ${fd.degraded ? 'is-warn' : 'is-ok'}` },
        fd.degraded ? '降级（无文本节拍）' : `${fd.provider}${fd.version ? ` v${fd.version}` : ''}`),
      mkEl('span', { class: 'smv-badge' }, `因子 ${fd.factors.length} / 6`),
      mkEl('span', { class: 'smv-badge' }, `seed ${fd.seed ?? '—'}`),
    );
  }
  const reloadBtn = mkEl('button', { type: 'button', class: 'smv-fsm-btn', id: 'smv-factors-reload' },
    state.loading ? '读取中…' : '刷新因子');
  reloadBtn.disabled = Boolean(state.loading);
  reloadBtn.addEventListener('click', () => {
    if (typeof opts.onReload === 'function') opts.onReload();
  });
  metaRow.append(reloadBtn);
  head.append(titleWrap, metaRow);
  wrap.append(head);

  if (state.error) {
    wrap.append(mkEl('div', { class: 'smv-inspector', role: 'alert', id: 'smv-factors-error' },
      `读取 story-grammar 因子失败：${state.error}`));
    return wrap;
  }
  if (!fd) {
    wrap.append(mkEl('div', { class: 'smv-sub', role: 'status', id: 'smv-factors-loading' },
      state.loading ? '正在编译并加载 6 类叙事因子…' : '尚未加载叙事因子。'));
    return wrap;
  }

  const grid = mkEl('div', { class: 'smv-factor-grid', id: 'smv-factor-grid', role: 'list' });
  for (const factor of fd.factors) {
    const isSel = state.selectedFactorKind === factor.kind;
    const btn = mkEl('button', {
      type: 'button',
      role: 'listitem',
      class: `smv-factor-node${isSel ? ' is-selected' : ''}`,
      'data-factor-kind': factor.kind,
      'data-factor-id': factor.id,
      'data-selected': isSel ? 'true' : 'false',
      'aria-pressed': String(isSel),
    },
    mkEl('div', { class: 'smv-factor-top' },
      mkEl('span', { class: 'smv-factor-kind' }, STORY_FACTOR_LABELS[factor.kind] || factor.kind),
      mkEl('span', { class: 'smv-factor-weight' }, `w=${factor.styleWeight}`),
    ),
    mkEl('div', { class: 'smv-factor-id' }, factor.id),
    mkEl('div', { class: 'smv-factor-summary' }, summarizeFactorParams(factor)),
    );
    btn.addEventListener('click', () => {
      const selected = selectFactorNode(state, factor);
      if (typeof rerender === 'function') rerender();
      if (typeof opts.onInspect === 'function' && selected) opts.onInspect(selected);
    });
    grid.append(btn);
  }
  wrap.append(grid);

  if (active && state.inspectorOpen) {
    const closeBtn = mkEl('button', {
      type: 'button',
      id: 'smv-inspector-close',
      class: 'smv-inspector-close',
      'aria-label': '关闭叙事因子检视器（保留当前节点选区）',
      title: '关闭检视器（保留当前选中节点）',
    }, '× 关闭');
    closeBtn.addEventListener('click', () => {
      const closed = closeFactorInspector(state);
      if (typeof rerender === 'function') rerender();
      if (typeof opts.onCloseInspector === 'function') opts.onCloseInspector(closed);
    });
    const insp = mkEl('div', {
      id: 'smv-factor-inspector',
      class: 'smv-inspector',
      role: 'region',
      'aria-label': '叙事因子检视器',
      'data-inspected-kind': active.kind,
      'data-inspected-id': active.id,
    });
    insp.append(
      mkEl('div', { class: 'smv-inspector-head' },
        mkEl('strong', { class: 'smv-inspector-title' },
          `检视器 · ${STORY_FACTOR_LABELS[active.kind] || active.kind}`),
        mkEl('div', { class: 'smv-inspector-actions' },
          mkEl('span', { class: 'smv-badge is-ok' }, `ID: ${active.id}`),
          closeBtn,
        ),
      ),
      mkEl('dl', { class: 'smv-inspector-grid' },
        mkEl('div', { class: 'smv-kv' },
          mkEl('dt', {}, '来源'),
          mkEl('dd', {}, `/api/story/grammar-preview · ${fd.provider}${fd.version ? `@${fd.version}` : ''}`),
        ),
        mkEl('div', { class: 'smv-kv' },
          mkEl('dt', {}, '权重 (styleWeight)'),
          mkEl('dd', {}, String(active.styleWeight)),
        ),
        mkEl('div', { class: 'smv-kv' },
          mkEl('dt', {}, '前置条件 (preconditions)'),
          mkEl('dd', {}, (active.preconditions || []).join(' · ') || '—'),
        ),
        mkEl('div', { class: 'smv-kv' },
          mkEl('dt', {}, '后置条件 (postconditions)'),
          mkEl('dd', {}, (active.postconditions || []).join(' · ') || '—'),
        ),
      ),
      mkEl('pre', { class: 'smv-inspector-pre', id: 'smv-factor-params' },
        JSON.stringify(active.params || {}, null, 2)),
    );
    wrap.append(insp);
  }

  if (fd.beats.length > 0) {
    const beatsList = mkEl('ul', { class: 'smv-beats', id: 'smv-factor-beats' });
    for (const beat of fd.beats) {
      beatsList.append(mkEl('li', {}, beat));
    }
    wrap.append(mkEl('div', { class: 'smv-inspector' },
      mkEl('strong', { class: 'smv-inspector-title' }, `当前因子生成的故事节拍（${fd.beats.length}）`),
      beatsList,
    ));
  }
  return wrap;
}

export function renderModeMachinePanel(state, storyView, rerender, opts = {}) {
  const wrap = mkEl('section', {
    id: 'smv-mode-machine-panel',
    class: 'smv-panel smv-fsm-wrap',
    'aria-label': 'xstate Mode 状态机视图',
  });
  const cfg = buildStoryModeMachineConfig(state.modeData, storyView || {});
  const graph = state.modeGraph && state.modeGraph.source === cfg.source
    ? state.modeGraph
    : extractMachineGraph(state.xstateMod, cfg);
  if (!state.activeModeState || !graph.states.some((s) => s.id === state.activeModeState)) {
    state.activeModeState = graph.current;
  }
  const activeId = state.activeModeState;
  const activeEdges = graph.edges.filter((e) => e.from === activeId);
  const reachableIds = new Set(activeEdges.map((e) => e.to));

  const head = mkEl('div', { class: 'smv-head' });
  head.append(
    mkEl('div', { class: 'smv-title-wrap' },
      mkEl('h3', { class: 'smv-title' }, 'xstate Mode 状态机视图'),
      mkEl('span', { class: 'smv-sub' },
        `复用 ${graph.source} 定义（不另造状态语义）· 当前状态：${activeId}`),
    ),
    mkEl('div', { class: 'smv-meta-row' },
      mkEl('span', {
        class: `smv-badge ${graph.engine.startsWith('xstate') ? 'is-ok' : 'is-warn'}`,
        id: 'smv-fsm-engine',
      }, graph.engine),
      mkEl('span', { class: 'smv-badge is-ok', id: 'smv-fsm-current' }, `当前：${activeId}`),
    ),
  );
  wrap.append(head);

  if (state.modeError) {
    wrap.append(mkEl('div', { class: 'smv-sub', id: 'smv-fsm-note' },
      `提示：/api/subject/modes 返回 ${state.modeError}，已回退展示 story_process_state.syuzhetMode 状态机。`));
  }

  // SVG state machine diagram (responsive viewBox, zero horizontal overflow)
  const count = Math.max(1, graph.states.length);
  const boxW = 136;
  const boxH = 52;
  const gap = 36;
  const padX = 24;
  const padY = 34;
  const totalW = Math.max(420, padX * 2 + count * boxW + (count - 1) * gap);
  const totalH = 128;
  const svgBox = mkEl('div', { class: 'smv-fsm-svg-box' });
  const svg = mkSvg('svg', {
    id: 'smv-fsm-svg',
    class: 'smv-fsm-svg',
    viewBox: `0 0 ${totalW} ${totalH}`,
    role: 'img',
    'aria-label': 'Mode 状态机拓扑图',
  });
  const defs = mkSvg('defs', {},
    mkSvg('marker', {
      id: 'smv-arrow-active', viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
    }, mkSvg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#7eb0ea' })),
    mkSvg('marker', {
      id: 'smv-arrow-muted', viewBox: '0 0 10 10', refX: 9, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
    }, mkSvg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#56657c' })),
  );
  svg.append(defs);

  const posMap = new Map();
  graph.states.forEach((st, i) => {
    posMap.set(st.id, { x: padX + i * (boxW + gap), y: padY });
  });

  // Draw edges from active state cleanly as arcs
  for (const edge of activeEdges) {
    const p1 = posMap.get(edge.from);
    const p2 = posMap.get(edge.to);
    if (!p1 || !p2) continue;
    const x1 = p1.x + boxW / 2;
    const x2 = p2.x + boxW / 2;
    const dist = Math.abs(x2 - x1);
    const above = dist <= boxW + gap + 4;
    const yBase = above ? p1.y : p1.y + boxH;
    const arcY = above ? Math.max(8, p1.y - 22) : Math.min(totalH - 8, p1.y + boxH + 28);
    const d = `M ${x1} ${yBase} Q ${(x1 + x2) / 2} ${arcY} ${x2} ${yBase}`;
    svg.append(mkSvg('path', {
      d,
      class: 'smv-fsm-edge',
      'marker-end': 'url(#smv-arrow-active)',
      'data-edge-from': edge.from,
      'data-edge-to': edge.to,
    }));
  }

  for (const st of graph.states) {
    const pos = posMap.get(st.id);
    const isActive = st.id === activeId;
    const isReach = !isActive && reachableIds.has(st.id);
    const cls = `smv-fsm-node${isActive ? ' is-active' : (isReach ? ' is-reachable' : '')}`;
    const g = mkSvg('g', {
      class: cls,
      'data-mode-state': st.id,
      'data-mode-active': isActive ? '1' : '0',
      tabindex: '0',
      role: 'button',
      'aria-label': `状态 ${st.label}（${st.id}）`,
    });
    g.append(
      mkSvg('rect', { x: pos.x, y: pos.y, width: boxW, height: boxH, rx: 8, class: 'smv-fsm-node-rect' }),
      mkSvg('text', {
        x: pos.x + boxW / 2, y: pos.y + 22, 'text-anchor': 'middle', class: 'smv-fsm-node-label',
      }, st.label),
      mkSvg('text', {
        x: pos.x + boxW / 2, y: pos.y + 39, 'text-anchor': 'middle', class: 'smv-fsm-node-sub',
      }, isActive ? `当前 · ${st.id}` : st.id),
    );
    const triggerTransition = () => {
      const edge = activeEdges.find((e) => e.to === st.id);
      if (!edge) return;
      fireTransition(edge);
    };
    g.addEventListener('click', triggerTransition);
    g.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); triggerTransition(); }
    });
    svg.append(g);
  }
  svgBox.append(svg);
  wrap.append(svgBox);

  const fireTransition = (edge) => {
    let nextVal = edge.to;
    if (graph.machine && state.xstateMod && typeof state.xstateMod.getNextSnapshot === 'function') {
      try {
        const snap0 = state.xstateMod.getInitialSnapshot(graph.machine);
        const curSnap = graph.machine.resolveState({ value: activeId, context: snap0.context });
        const nextSnap = state.xstateMod.getNextSnapshot(graph.machine, curSnap, { type: edge.eventType });
        if (nextSnap && typeof nextSnap.value === 'string') nextVal = nextSnap.value;
      } catch {
        nextVal = edge.to;
      }
    }
    state.activeModeState = nextVal;
    state.modeLastEvent = `${edge.eventType}: ${activeId} → ${nextVal}`;
    if (typeof opts.onTransition === 'function') opts.onTransition(nextVal, edge);
    if (typeof rerender === 'function') rerender();
  };

  const transRow = mkEl('div', { class: 'smv-fsm-transitions', id: 'smv-fsm-transitions' },
    mkEl('span', { class: 'smv-sub' }, '可达转换：'),
  );
  if (activeEdges.length === 0) {
    transRow.append(mkEl('span', { class: 'smv-sub' }, '当前状态无外向转换'));
  } else {
    for (const edge of activeEdges) {
      const targetMeta = graph.states.find((s) => s.id === edge.to);
      const btn = mkEl('button', {
        type: 'button',
        class: 'smv-fsm-btn',
        'data-fsm-event': edge.eventType,
        'data-fsm-target': edge.to,
      }, `${edge.eventType} → ${targetMeta?.label || edge.to}`);
      btn.addEventListener('click', () => fireTransition(edge));
      transRow.append(btn);
    }
  }
  wrap.append(transRow);

  const stateList = mkEl('div', { class: 'smv-fsm-state-list', 'aria-label': '全部状态列表' });
  for (const st of graph.states) {
    stateList.append(mkEl('span', {
      class: `smv-fsm-pill${st.id === activeId ? ' is-active' : ''}`,
      'data-fsm-pill': st.id,
    }, `${st.id === activeId ? '● ' : ''}${st.label} (${st.id})`));
  }
  wrap.append(stateList);

  if (state.modeLastEvent) {
    wrap.append(mkEl('div', { class: 'smv-sub', id: 'smv-fsm-last-event' },
      `最近转换预演（仅视图态，不写回后端）：${state.modeLastEvent}`));
  }
  return wrap;
}

export function renderStandaloneNav(activeRoute) {
  const nav = mkEl('nav', {
    class: 'smv-standalone-nav',
    id: 'smv-standalone-nav',
    'aria-label': '独立页面导航',
  });
  const items = [
    ['/', '工作台首页'],
    ['/world', '世界沙盘'],
    ['/story-map', '故事图谱'],
    ['/oc-gallery', '人物馆'],
    ['/director', '导演台'],
  ];
  for (const [href, label] of items) {
    const isCur = href === activeRoute;
    nav.append(mkEl('a', {
      href,
      class: `smv-standalone-link${isCur ? ' is-current' : ''}`,
      ...(isCur ? { 'aria-current': 'page' } : {}),
    }, label));
  }
  return nav;
}

// ---------- R15 Phase 2: 4-axis independent viewer tabs (zero mixed fields) ----------

export const STORY_FOUR_AXIS_IDS = Object.freeze([
  'shot_order',
  'world_causality',
  'character_knowledge',
  'audience_view',
]);

export const STORY_FOUR_AXIS_LABELS = Object.freeze({
  shot_order: '镜头顺序',
  world_causality: '世界因果',
  character_knowledge: '角色知情',
  audience_view: '观众视角',
});

export const STORY_FOUR_AXIS_KEYS = Object.freeze({
  shot_order: 'story_axis_shot_order_v1',
  world_causality: 'story_axis_world_causality_v1',
  character_knowledge: 'story_axis_character_knowledge_v1',
  audience_view: 'story_axis_audience_view_v1',
});

function estimateLabelVisualWidthPx(text, fontSize = 11) {
  const s = String(text ?? '');
  let emUnits = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) || 0;
    const isWide = cp === 0x2026
      || (cp >= 0x1100 && cp <= 0x115f)
      || (cp >= 0x2e80 && cp <= 0x303e)
      || (cp >= 0x3040 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x20000 && cp <= 0x3fffd);
    emUnits += isWide ? 1.0 : 0.6;
  }
  return Math.ceil(emUnits * fontSize);
}

// Closing/trailing punctuation forbidden at the start of a wrapped line (CJK kinsoku shori).
const LINE_START_FORBIDDEN = new Set([
  '。', '，', '、', '；', '：', '？', '！', '）', '》', '」', '』', '】', '”', '’', '〕', '〉', '〗', '〙', '〛', '…',
  '.', ',', ';', ':', '?', '!', ')', ']', '}', '—', '–',
]);

export { wrapLabelToLines, LINE_START_FORBIDDEN };

// Wrap label text into lines while respecting CJK line-start kinsoku rules.
function wrapLabelToLines(text, maxWidthPx, fontSize = 11) {
  const full = String(text ?? '');
  if (!full) return [''];
  const avail = Math.max(fontSize * 1.2, maxWidthPx);
  const lines = [];
  let cur = '';
  for (const ch of full) {
    if (ch === '\n') {
      lines.push(cur);
      cur = '';
      continue;
    }
    const candidate = `${cur}${ch}`;
    if (cur.length > 0 && estimateLabelVisualWidthPx(candidate, fontSize) > avail) {
      if (LINE_START_FORBIDDEN.has(ch)) {
        const chars = Array.from(cur);
        // Move trailing non-forbidden char with the closing punctuation to the next line when possible;
        // if the whole current line is 1 char or pulling would leave an orphan forbidden char, keep on prev line.
        if (chars.length >= 2 && !LINE_START_FORBIDDEN.has(chars[chars.length - 1])) {
          const carried = chars.pop();
          lines.push(chars.join(''));
          cur = `${carried}${ch}`;
        } else {
          cur = candidate;
        }
      } else {
        lines.push(cur);
        cur = ch;
      }
    } else {
      cur = candidate;
    }
  }
  if (cur.length > 0 || lines.length === 0) lines.push(cur);
  // Post-pass guard: ensure no non-first line begins with closing punctuation.
  for (let i = 1; i < lines.length; i += 1) {
    let lineChars = Array.from(lines[i]);
    while (lineChars.length > 0 && LINE_START_FORBIDDEN.has(lineChars[0])) {
      const prevChars = Array.from(lines[i - 1]);
      if (lineChars.length === 1 || prevChars.length < 2 || LINE_START_FORBIDDEN.has(prevChars[prevChars.length - 1])) {
        lines[i - 1] += lineChars.shift();
      } else {
        lineChars.unshift(prevChars.pop());
        lines[i - 1] = prevChars.join('');
      }
    }
    lines[i] = lineChars.join('');
  }
  return lines.filter((line, idx) => line.length > 0 || idx === 0);
}

function resolveAxisBoxLayout(rawNodes, { nodePadX, nodePadY, maxBoxW, minGapX, minGapY, labelFontSize, lineHeight }) {
  const items = rawNodes.map((n) => {
    const rawLabel = String(n.label || n.id);
    const baseW = Number(n.width) || 120;
    const baseH = Number(n.height) || 44;
    const neededW = estimateLabelVisualWidthPx(rawLabel, labelFontSize) + nodePadX * 2;
    return {
      n,
      rawLabel,
      baseW,
      baseH,
      w: Math.min(maxBoxW, Math.max(baseW, neededW)),
      h: baseH,
      cx: Number(n.x) || 0,
      cy: Number(n.y) || 0,
      lines: [rawLabel],
    };
  });

  // Prevent widened boxes from overlapping same-row Dagre neighbors without altering layout coords.
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (Math.abs(a.cy - b.cy) >= (a.h + b.h) / 2 + minGapY) continue;
      const dx = Math.abs(a.cx - b.cx);
      const maxCombined = Math.floor((dx - minGapX) * 2);
      if (maxCombined <= 0 || a.w + b.w <= maxCombined) continue;
      const halfMax = Math.floor(maxCombined / 2);
      if (a.w <= halfMax) {
        b.w = Math.min(b.w, maxCombined - a.w);
      } else if (b.w <= halfMax) {
        a.w = Math.min(a.w, maxCombined - b.w);
      } else {
        a.w = halfMax;
        b.w = halfMax;
      }
    }
  }

  // Wrap every label cleanly into multiline <tspan> rows with zero truncation and grow box height to fit.
  // Keep line-end kinsoku punctuation inside the widened box only when needed so same-row boxes stay uncluttered.
  for (const item of items) {
    const availW = Math.max(labelFontSize * 2, item.w - nodePadX * 2);
    const lines = wrapLabelToLines(item.rawLabel, availW, labelFontSize);
    item.lines = lines;
    const maxLineW = Math.max(0, ...lines.map((l) => estimateLabelVisualWidthPx(l, labelFontSize)));
    const neededW = Math.ceil(maxLineW + nodePadX * 2);
    if (neededW > item.w) item.w = Math.min(maxBoxW, neededW);
    const textBlockH = lines.length * lineHeight;
    item.h = Math.max(item.baseH, Math.ceil(textBlockH + nodePadY * 2));
  }

  // Ensure horizontal/vertical gaps stay valid even after a line widens for kinsoku closing punctuation.
  const ordered = items.slice().sort((a, b) => (a.cy - b.cy) || (a.cx - b.cx));
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const a = ordered[i];
      const b = ordered[j];
      const overlapX = (a.cx - a.w / 2) < (b.cx + b.w / 2) + minGapX / 2
        && (a.cx + a.w / 2) + minGapX / 2 > (b.cx - b.w / 2);
      if (!overlapX) continue;
      const minCenterDistY = (a.h + b.h) / 2 + minGapY;
      if (b.cy - a.cy < minCenterDistY) {
        b.cy = a.cy + minCenterDistY;
      }
    }
  }
  return items;
}

export function renderAxisLayoutSvg(layout, axisId) {
  const nodes = Array.isArray(layout?.nodes) ? layout.nodes : [];
  const edges = Array.isArray(layout?.edges) ? layout.edges : [];
  const padX = 24;
  const padY = 20;
  const nodePadX = 12;
  const nodePadY = 10;
  const maxBoxW = 320;
  const minGapX = 16;
  const minGapY = 12;
  const labelFontSize = 11;
  const lineHeight = 16;

  // Full-text wrapping into multiline <tspan> nodes (zero truncation, zero ellipsis).
  const sizedNodes = resolveAxisBoxLayout(nodes, {
    nodePadX,
    nodePadY,
    maxBoxW,
    minGapX,
    minGapY,
    labelFontSize,
    lineHeight,
  });

  const nodePosById = new Map();
  for (const s of sizedNodes) {
    nodePosById.set(s.n.id, s);
  }

  // Compute safe viewBox bounds covering widened/tall nodes so desktop & 390px never clip edges.
  let maxX = (layout?.width || 400);
  let maxY = (layout?.height || 120);
  let minLeft = 0;
  let minTop = 0;
  for (const s of sizedNodes) {
    minLeft = Math.min(minLeft, s.cx - s.w / 2);
    minTop = Math.min(minTop, s.cy - s.h / 2);
    maxX = Math.max(maxX, s.cx + s.w / 2);
    maxY = Math.max(maxY, s.cy + s.h / 2);
  }
  const shiftX = padX - minLeft;
  const shiftY = padY - minTop;
  const vbW = Math.max(360, Math.ceil(maxX + shiftX + padX));
  const vbH = Math.max(120, Math.ceil(maxY + shiftY + padY));

  const svg = mkSvg('svg', {
    id: `smv-axis-svg-${axisId}`,
    class: 'smv-axis-svg',
    viewBox: `0 0 ${vbW} ${vbH}`,
    preserveAspectRatio: 'xMidYMid meet',
    role: 'img',
    'aria-label': `${STORY_FOUR_AXIS_LABELS[axisId] || axisId} Dagre 布局图`,
  });
  for (const e of edges) {
    const pts = Array.isArray(e.points) ? e.points : [];
    const srcNode = nodePosById.get(e.from);
    const dstNode = nodePosById.get(e.to);
    if (srcNode && dstNode) {
      const x1 = srcNode.cx + shiftX;
      const y1 = srcNode.cy + shiftY;
      const x2 = dstNode.cx + shiftX;
      const y2 = dstNode.cy + shiftY;
      const d = pts.length >= 2 && srcNode.cy === (Number(srcNode.n.y) || 0) && dstNode.cy === (Number(dstNode.n.y) || 0)
        ? pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x + shiftX} ${p.y + shiftY}`).join(' ')
        : `M ${x1} ${y1} L ${x2} ${y2}`;
      svg.append(mkSvg('path', {
        d,
        class: 'smv-axis-edge',
        'data-edge-from': e.from,
        'data-edge-to': e.to,
      }));
    } else if (pts.length >= 2) {
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x + shiftX} ${p.y + shiftY}`).join(' ');
      svg.append(mkSvg('path', {
        d,
        class: 'smv-axis-edge',
        'data-edge-from': e.from,
        'data-edge-to': e.to,
      }));
    }
  }
  for (const s of sizedNodes) {
    const { n, rawLabel, lines, w, h, cx, cy } = s;
    const gx = cx - w / 2 + shiftX;
    const gy = cy - h / 2 + shiftY;
    const g = mkSvg('g', {
      class: 'smv-axis-node',
      'data-axis-node': n.id,
      'data-x': String(n.x ?? 0),
      'data-y': String(n.y ?? 0),
      'data-box-width': String(w),
      'data-box-height': String(h),
      'data-pad-x': String(nodePadX),
      'data-pad-y': String(nodePadY),
      'data-line-count': String(lines.length),
      'data-truncated': 'false',
    });
    const textEl = mkSvg('text', {
      x: gx + w / 2,
      y: gy + (h - lines.length * lineHeight) / 2 + labelFontSize,
      'text-anchor': 'middle',
      class: 'smv-axis-node-label',
    });
    lines.forEach((line, idx) => {
      textEl.append(mkSvg('tspan', {
        x: gx + w / 2,
        dy: idx === 0 ? '0' : String(lineHeight),
      }, line));
    });
    g.append(
      mkSvg('title', {}, rawLabel),
      mkSvg('rect', { x: gx, y: gy, width: w, height: h, rx: 6, class: 'smv-axis-node-rect' }),
      textEl,
    );
    svg.append(g);
  }
  return svg;
}

export function renderFourAxisPanel(state = {}, rerender = null, opts = {}) {
  const activeAxis = STORY_FOUR_AXIS_IDS.includes(state.activeAxis)
    ? state.activeAxis
    : 'shot_order';
  const activeViewer = String(state.axisViewer || 'player');
  const payloads = state.axisPayloads && typeof state.axisPayloads === 'object'
    ? state.axisPayloads
    : {};
  const activeData = payloads[activeAxis] || null;

  const wrap = mkEl('section', {
    id: 'smv-four-axis-panel',
    class: 'smv-panel smv-axis-wrap',
    'data-active-axis': activeAxis,
    'data-active-viewer': activeViewer,
    'aria-label': '故事四维独立视图',
  });

  const tabs = mkEl('div', {
    class: 'smv-axis-tabs',
    role: 'tablist',
    'aria-label': '四维切换',
  });
  for (const axisId of STORY_FOUR_AXIS_IDS) {
    const isSel = axisId === activeAxis;
    const btn = mkEl('button', {
      type: 'button',
      id: `smv-axis-tab-${axisId}`,
      class: `smv-axis-tab${isSel ? ' is-active' : ''}`,
      role: 'tab',
      'aria-selected': isSel ? 'true' : 'false',
      'aria-controls': `smv-axis-view-${axisId}`,
      'data-axis-tab': axisId,
    }, STORY_FOUR_AXIS_LABELS[axisId]);
    btn.addEventListener('click', () => {
      state.activeAxis = axisId;
      if (typeof opts.onSelectAxis === 'function') opts.onSelectAxis(axisId, activeViewer);
      if (typeof rerender === 'function') rerender();
    });
    tabs.append(btn);
  }

  const viewerSel = mkEl('select', {
    id: 'smv-axis-viewer-select',
    class: 'smv-axis-viewer-select',
    'aria-label': '视角切换',
  });
  for (const v of ['player', 'author', 'gm', 'jean', 'diluc', 'venti', 'flora']) {
    const opt = mkEl('option', { value: v, ...(v === activeViewer ? { selected: 'selected' } : {}) }, v);
    viewerSel.append(opt);
  }
  viewerSel.value = activeViewer;
  viewerSel.addEventListener('change', () => {
    state.axisViewer = viewerSel.value;
    if (typeof opts.onSelectViewer === 'function') opts.onSelectViewer(activeAxis, viewerSel.value);
    if (typeof rerender === 'function') rerender();
  });

  wrap.append(
    mkEl('div', { class: 'smv-head' },
      mkEl('div', { class: 'smv-title-wrap' },
        mkEl('h3', { class: 'smv-title' }, '故事四维分离视图（独立 KV · ABAC · Dagre）'),
        mkEl('span', { class: 'smv-sub' },
          `当前维度：${STORY_FOUR_AXIS_LABELS[activeAxis]} · KV=${STORY_FOUR_AXIS_KEYS[activeAxis]}`),
      ),
      mkEl('div', { class: 'smv-meta-row' },
        mkEl('label', { for: 'smv-axis-viewer-select', class: 'smv-sub' }, '视角：'),
        viewerSel,
      ),
    ),
    tabs,
  );

  for (const axisId of STORY_FOUR_AXIS_IDS) {
    const isSel = axisId === activeAxis;
    const panel = mkEl('div', {
      id: `smv-axis-view-${axisId}`,
      class: `smv-axis-view${isSel ? ' is-active' : ''}`,
      role: 'tabpanel',
      'aria-labelledby': `smv-axis-tab-${axisId}`,
      'data-axis-view': axisId,
      'data-axis-kv-key': STORY_FOUR_AXIS_KEYS[axisId],
      hidden: !isSel,
    });
    if (isSel) {
      const axisPayload = payloads[axisId];
      const axisErr = state.axisErrors && state.axisErrors[axisId];
      if (axisErr) {
        panel.append(mkEl('div', { class: 'smv-inspector', role: 'alert', id: `smv-axis-error-${axisId}` },
          `读取 /api/story/axis/${axisId}?viewer=${activeViewer} 失败：${axisErr}`));
      } else if (!axisPayload) {
        panel.append(mkEl('div', { class: 'smv-sub' },
          `等待加载 /api/story/axis/${axisId}?viewer=${activeViewer}`));
      } else {
        panel.append(
          mkEl('div', { class: 'smv-meta-row' },
            mkEl('span', { class: 'smv-badge is-ok' }, `v${axisPayload.version ?? 0}`),
            mkEl('span', { class: 'smv-badge' }, axisPayload.abacEngine || '@casl/ability'),
            mkEl('span', { class: 'smv-badge' }, axisPayload.layout?.engine || '@dagrejs/dagre'),
          ),
          mkEl('div', { class: 'smv-axis-svg-box' },
            renderAxisLayoutSvg(axisPayload.layout, axisId),
          ),
          mkEl('pre', {
            id: `smv-axis-json-${axisId}`,
            class: 'smv-inspector-pre',
          }, JSON.stringify(axisPayload[axisId] ?? null, null, 2)),
        );
      }
    }
    wrap.append(panel);
  }
  return wrap;
}
