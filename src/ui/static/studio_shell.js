// studio_shell.js - Single unified 4-zone NLE/RPG studio shell (replaces overlapping shells/modals).
// Zones:
//   Top   : Brand · Undo/Redo (Ctrl+Z/Shift+Z) · Tick · [+ 扔TXT/图] · [开演舞台 / 监视器]
//   Left  : Function -> Category nav tree (zero duplicate menus)
//   Center: Persistent HiDPI Canvas2D Monitor (never destroyed on edits) OR RP Play Stage OR Category Cards
//   Right : Single contextual Inspector (with reference guard + collapsed advanced/tech sections)
//   Bottom: Non-fixed collapsible PURE Timeline with real Pointer Events drag, edge resize & ruler scrub

import { createStudioStore, formatStudioContextSummary } from './studio_store.js';
import { createStageCompositor } from './stage_compositor.js';
import { createStageAudio } from './stage_audio.js';
import {
  renderExtendedCenterPanel, renderExtendedInspector, renderCanonicalOwnershipCard,
} from './studio_shell_panels.js';
import { LEGACY_DOM_PANELS, buildNavGroups, findLegacyPanelById, findPanel, matchesPanel } from './panel_registry.js';
import { wireInspectorEntries } from './context_inspector.js';
import {
  computeDagreStoryLayout,
  getStoryGraphVendors,
  initStoryGraphCytoscape,
} from './story_graph_vendor.js';
import {
  createDefaultAtlasFilters,
  readAtlasFiltersFromUrl,
  loadAtlasFiltersFromSession,
  writeAtlasFiltersToSession,
  buildAtlasReturnTo,
  renderTerraAtlasPanel,
  fetchTerraAtlas,
  fetchTerraAtlasDetail,
} from './terra_atlas_panel.js';
import {
  createStoryMapVizState,
  loadStoryMapVizData,
  loadFourAxisData,
  renderStoryFactorsPanel,
  renderModeMachinePanel,
  renderFourAxisPanel,
  renderStandaloneNav,
} from './story_map_viz.js';
import {
  createQualityReviewState,
  loadQualityReviewData,
  renderQualityReviewPanel,
} from './quality_review_panel.js';

const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (v !== null && v !== undefined) n.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    if (typeof child === 'object' && typeof child.nodeType === 'number') n.appendChild(child);
    else n.appendChild(document.createTextNode(String(child)));
  }
  return n;
};
const fmt = (n) => (Number.isFinite(Number(n)) ? String(Math.round(Number(n) * 10) / 10) : String(n ?? '0'));
const AXIS_TICKS = 12;
const WATER_ZH = { submerged: '深水潜伏', surfacing: '冒尖征兆', emerged: '出水显现', aftermath: '余波沉淀' };
const LAYER_OPTS = [['L0', '几拍就散'], ['L1', '慢慢淡'], ['L2', '很慢才变'], ['L3', '几乎不变']];
const DECAY_OPTS = [['exp', '先快后慢'], ['linear', '匀速回落'], ['step', '隔拍跳格']];
const FORM_OPTS = [
  ['dialogue', '纯对话'], ['cutscene', '过场图'], ['explore', '自由探索'],
  ['progress_clocks', '多钟竞速'], ['wits_duel', '心理暗出'], ['beat_tension', '分寸拉扯'],
  ['tactical_duel', '战术对峙'], ['montage', '快切'], ['summary', '摘要'],
];
const SW_ZH = { A: '1号', B: '2号', C: '3号', D: '4号' };

const NAV_GROUPS = buildNavGroups();

function uploadImageFile(slot, file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const r = await fetch('/api/assets/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slot,
            filename: file.name,
            dataUrl: String(reader.result || ''),
          }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok || !d.url) reject(new Error(d.code || 'UPLOAD_FAILED'));
        else resolve(d.url);
      } catch (e) { reject(e); }
    };
    reader.onerror = () => reject(new Error('READ_FILE_FAILED'));
    reader.readAsDataURL(file);
  });
}

function initStudioShell() {
  const theater = document.getElementById('theater');
  if (!theater) return;

  const pageScope = (typeof window !== 'undefined' && window.__P1_PAGE_SCOPE__ && typeof window.__P1_PAGE_SCOPE__ === 'object')
    ? window.__P1_PAGE_SCOPE__
    : null;
  const scopedKeepPanels = pageScope && Array.isArray(pageScope.keepPanelIds) ? new Set(pageScope.keepPanelIds) : null;
  const isStrippedStandalone = Boolean(pageScope && (pageScope.route === '/world' || pageScope.route === '/story-map'));
  const storyVizState = createStoryMapVizState();
  const qualityReviewState = createQualityReviewState();
  if (isStrippedStandalone && typeof document !== 'undefined' && !document.getElementById('smv-css-link')) {
    const link = document.createElement('link');
    link.id = 'smv-css-link';
    link.rel = 'stylesheet';
    link.href = '/story_map_viz.css';
    document.head.append(link);
  }
  const ensureSmvCss = () => {
    if (typeof document !== 'undefined' && !document.getElementById('smv-css-link')) {
      const link = document.createElement('link');
      link.id = 'smv-css-link';
      link.rel = 'stylesheet';
      link.href = '/story_map_viz.css';
      document.head.append(link);
    }
    if (typeof document !== 'undefined' && !document.getElementById('qr-css-link')) {
      const qLink = document.createElement('link');
      qLink.id = 'qr-css-link';
      qLink.rel = 'stylesheet';
      qLink.href = '/quality_review_panel.css';
      document.head.append(qLink);
    }
  };
  const store = createStudioStore();
  const audio = createStageAudio();
  let compositor = null;
  let refGuard = null;
  let pendingDraft = null;
  let dispatchMode = '';
  let lastCast = null;
  let chainQueue = []; // Round 4: queued THEN actions [{ cmd, text }], 1..5 per rule
  let lastVmAudio = null; // stageAudio from the last run_vm that triggered play_bgm
  let lastVmTrace = null; // persisted so re-renders keep the step trace until cleared / re-run
  let vmHistory = []; // session-level 隐性分支触发历史: last 8 vmTrace steps across run_vm / 试演 clicks
  let ruleChainOpen = false; // keeps the visual rule-chain <details> open across store re-renders
  let lastChainResult = ''; // last 保存并就地试演 summary line shown inside the rule-chain builder
  let lastBgmUrl = null; // last BGM url pushed from snap.stageAudio; avoids restarting on unrelated refreshes
  let activeLegacyNodes = null;
  let dragState = null;
  // Standalone Iceberg engine results survive store re-renders (diagnosis / replay / per-node explain & evidence).
  let icebergReport = { diagnosis: null, replay: null, explain: {}, evidence: {} };
  let assetAudit = null;
  let lastDice = null;
  let savingProvenanceKey = '';
  let selectedEventKey = '';
  // Module 07 (Declarative Activity & Mode Engine) workbench state preserved across rerenders.
  const atlasState = {
    filters: (() => {
      const fromUrl = readAtlasFiltersFromUrl(location.search);
      const hasUrlFilter = /atlas(Observer|From|To|Scene|Actor|Source|Tag|Q|Unknown)=/.test(location.search);
      return hasUrlFilter ? fromUrl : loadAtlasFiltersFromSession();
    })(),
    data: null,
    error: '',
    loading: false,
    loadedKey: '',
    returnTo: '',
    detailOpen: false,
    detailLoading: false,
    detailError: '',
    detail: null,
    detailKey: '',
    lastDetailTrigger: null,
  };

  function rerenderTerraAtlasPanel() {
    if (store.getState().activeCat !== 'terra_atlas') return;
    const old = document.getElementById('ss-terra-atlas-panel');
    if (old && old.parentNode) {
      const tmp = el('div');
      mountTerraAtlas(tmp, store.getState().snap);
      old.replaceWith(tmp.firstChild);
    } else {
      renderCenterCards(store.getState());
    }
  }

  async function atlasLoadDetail(kind, id, triggerEl = null, { focusDrawer = true } = {}) {
    if (!kind || !id) return;
    const snap = store.getState().snap;
    const normKind = ['bundle', 'story_fact', 'fact', 'gamelet', 'gamelet_event', 'world_event'].includes(kind) ? 'event' : kind;
    atlasState.detailOpen = true;
    atlasState.detailLoading = true;
    atlasState.detailError = '';
    atlasState.detailKey = `${normKind}:${id}`;
    if (triggerEl && typeof triggerEl.focus === 'function') {
      atlasState.lastDetailTrigger = triggerEl;
    } else if (!atlasState.lastDetailTrigger) {
      const selBtn = [...document.querySelectorAll('[data-atlas-open-detail]')]
        .find((elNode) => elNode.getAttribute('data-atlas-open-detail') === `${normKind}:${id}`);
      if (selBtn) atlasState.lastDetailTrigger = selBtn;
    }
    atlasState.filters.selectedKind = normKind;
    atlasState.filters.selectedId = id;
    writeAtlasFiltersToSession(atlasState.filters);
    if (store.getState().activeCat === 'terra_atlas') {
      try { history.replaceState(history.state, '', buildAtlasReturnTo(atlasState.filters)); } catch { /* ignore */ }
    }
    rerenderTerraAtlasPanel();
    const res = await fetchTerraAtlasDetail({ kind: normKind, id, filters: atlasState.filters, snap });
    atlasState.detailLoading = false;
    if (res.ok) {
      atlasState.detail = res.data;
      atlasState.detailError = '';
    } else {
      atlasState.detail = null;
      atlasState.detailError = res.error || 'DETAIL_UNAVAILABLE';
    }
    rerenderTerraAtlasPanel();
    if (focusDrawer) {
      const drawer = document.getElementById('ta-detail-drawer');
      if (drawer) {
        drawer.focus({ preventScroll: false });
        drawer.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  function atlasCloseDetail() {
    const restoreKey = atlasState.detailKey;
    atlasState.detailOpen = false;
    atlasState.detailLoading = false;
    atlasState.detailError = '';
    atlasState.detail = null;
    atlasState.detailKey = '';
    atlasState.filters.selectedKind = '';
    atlasState.filters.selectedId = '';
    writeAtlasFiltersToSession(atlasState.filters);
    if (store.getState().activeCat === 'terra_atlas') {
      try { history.replaceState(history.state, '', buildAtlasReturnTo(atlasState.filters)); } catch { /* ignore */ }
    }
    const restore = atlasState.lastDetailTrigger;
    atlasState.lastDetailTrigger = null;
    rerenderTerraAtlasPanel();
    if (restore && restore.isConnected && typeof restore.focus === 'function') {
      restore.focus({ preventScroll: false });
    } else if (restoreKey) {
      const btn = [...document.querySelectorAll('[data-atlas-open-detail]')]
        .find((elNode) => elNode.getAttribute('data-atlas-open-detail') === restoreKey);
      btn?.focus?.({ preventScroll: false });
    }
  }

  function clearAtlasUrlIfPresent() {
    try {
      const q = new URLSearchParams(location.search);
      if (q.get('studioCat') !== 'terra_atlas' && q.get('returnCat') !== 'terra_atlas') return;
      for (const k of ['studioCat', 'returnCat', 'atlasObserver', 'atlasFrom', 'atlasTo', 'atlasScene', 'atlasActor', 'atlasSource', 'atlasTag', 'atlasQ', 'atlasUnknown', 'selectedKind', 'selectedId', 'actorId', 'sceneId']) {
        q.delete(k);
      }
      const next = q.toString();
      history.replaceState(history.state, '', `${location.pathname}${next ? `?${next}` : ''}${location.hash}`);
    } catch { /* ignore */ }
  }

  async function atlasLoad(snap, { force = false } = {}) {
    const key = `${snap?.projectId || 'default'}:${snap?.preset || 'windblume'}:${snap?.studioRev ?? 0}:${JSON.stringify(atlasState.filters)}`;
    if (!force && atlasState.loadedKey === key && atlasState.data) return;
    atlasState.loading = true;
    atlasState.error = '';
    writeAtlasFiltersToSession(atlasState.filters);
    if (store.getState().activeCat === 'terra_atlas') {
      try { history.replaceState(history.state, '', buildAtlasReturnTo(atlasState.filters)); } catch { /* ignore */ }
    }
    const res = await fetchTerraAtlas(atlasState.filters, snap);
    atlasState.loading = false;
    if (res.ok) {
      atlasState.data = res.data;
      atlasState.error = '';
      atlasState.loadedKey = key;
      if (atlasState.detailOpen && atlasState.filters.selectedKind && atlasState.filters.selectedId) {
        await atlasLoadDetail(atlasState.filters.selectedKind, atlasState.filters.selectedId, null, { focusDrawer: false });
        return;
      }
    } else {
      atlasState.data = null;
      atlasState.error = res.error || 'ATLAS_UNAVAILABLE';
      atlasState.loadedKey = '';
      atlasState.detail = null;
    }
    rerenderTerraAtlasPanel();
  }

  function mountTerraAtlas(target, snap) {
    renderTerraAtlasPanel(target, {
      state: atlasState,
      snap,
      onReload: () => atlasLoad(store.getState().snap, { force: true }),
      onSelectSubject: (kind, id) => {
        if (kind === 'scene' || kind === 'actor') store.setSelected(kind, id);
      },
      onOpenDetail: (kind, id, triggerEl) => {
        if (kind === 'scene' || kind === 'actor') store.setSelected(kind, id);
        atlasLoadDetail(kind, id, triggerEl);
      },
      onCloseDetail: () => atlasCloseDetail(),
      onOpenActor: (actorId, actorHref, returnTo) => {
        atlasState.returnTo = returnTo;
        writeAtlasFiltersToSession(atlasState.filters);
        saveReturnContext({
          ...getReturnContext(store.getState()),
          cat: 'terra_atlas',
          selectedKind: atlasState.filters.selectedKind || 'actor',
          selectedId: atlasState.filters.selectedId || actorId,
          actorId: actorId || atlasState.filters.actorId || '',
          sceneId: atlasState.filters.sceneId || '',
          atlasReturnTo: returnTo,
        });
        try { history.replaceState(history.state, '', actorHref || `/?studioCat=actors&actorId=${encodeURIComponent(actorId)}&returnTo=${encodeURIComponent(returnTo)}`); } catch { /* ignore */ }
        if (actorId) store.setSelected('actor', actorId);
        store.setCat('actors');
      },
      onOpenStory: (ev, returnTo) => {
        atlasState.returnTo = returnTo;
        writeAtlasFiltersToSession(atlasState.filters);
        saveReturnContext({
          ...getReturnContext(store.getState()),
          cat: 'terra_atlas',
          selectedKind: ev.sourceKind || 'event',
          selectedId: ev.rawId || ev.id,
          actorId: ev.actorIds?.[0] || atlasState.filters.actorId || '',
          sceneId: ev.sceneIds?.[0] || atlasState.filters.sceneId || '',
          eventKey: ev.rawId || '',
          atlasReturnTo: returnTo,
        });
        try { history.replaceState(history.state, '', ev.links?.storyHref || `/?studioCat=story_process&returnTo=${encodeURIComponent(returnTo)}`); } catch { /* ignore */ }
        store.setCat('story_process');
      },
      onResetFilters: () => {
        atlasState.filters = createDefaultAtlasFilters();
        atlasState.detailOpen = false;
        atlasState.detail = null;
        atlasState.detailError = '';
        atlasLoad(store.getState().snap, { force: true });
      },
    });
  }

  const actState = {
    discovery: null,
    discoveryStatus: 'idle', // idle | loading | ready | error
    discoveryError: '',
    discoveryReqSeq: 0,
    observer: 'player',
    slot: 'default',
    actorId: '',
    sceneId: '',
    selectedActivityId: '',
    previewPlan: null,
    previewError: '',
    statusMsg: '',
    editorOpen: false,
    editorJson: '',
    editorError: '',
    loading: false,
    loadedKey: '',
  };

  function actResetDiscovery({ clearPreview = true } = {}) {
    actState.discoveryReqSeq += 1;
    actState.loading = false;
    actState.discovery = null;
    actState.discoveryStatus = 'idle';
    actState.discoveryError = '';
    actState.loadedKey = '';
    if (clearPreview) {
      actState.previewPlan = null;
      actState.previewError = '';
    }
  }

  function actFormatDiscoveryError(err, r = null) {
    if (err) {
      return '无法连接活动匹配服务，请检查当前连接后重试。';
    }
    const status = r?.status;
    if (status === 401 || status === 403) return '当前没有权限查看该活动清单，请切换视角或检查权限后重试。';
    if (status === 404) return '未找到对应的角色或地点，请重新选择后重试。';
    if (status >= 500) return '服务暂时无法匹配可用活动，请稍后点击重试。';
    const raw = String(r?.data?.reason || r?.data?.message || '').trim();
    if (raw && !/^[A-Z0-9_:-]+$/.test(raw)) return `暂时无法加载活动清单：${raw}`;
    return '未能获取可用活动清单，请点击重试再试一次。';
  }

  async function actLoad(snap, { force = false } = {}) {
    let actorId = actState.actorId || snap?.activeActorId || snap?.actors?.[0]?.id || '';
    let sceneId = actState.sceneId || snap?.activeSceneId || snap?.scenes?.[0]?.id || '';
    if (snap?.actors?.length && !snap.actors.some((a) => a.id === actorId)) {
      actorId = snap.activeActorId && snap.actors.some((a) => a.id === snap.activeActorId)
        ? snap.activeActorId
        : snap.actors[0].id;
    }
    if (snap?.scenes?.length && !snap.scenes.some((sc) => sc.id === sceneId)) {
      sceneId = snap.activeSceneId && snap.scenes.some((sc) => sc.id === snap.activeSceneId)
        ? snap.activeSceneId
        : snap.scenes[0].id;
    }
    if (!actorId || !sceneId) {
      actState.discoveryReqSeq += 1;
      actState.loading = false;
      actState.discovery = null;
      actState.loadedKey = '';
      actState.discoveryStatus = 'error';
      actState.discoveryError = '请先选择角色和地点后再刷新活动清单。';
      if (store.getState().activeCat === 'gamelet') renderCenterCards(store.getState());
      return;
    }
    const key = `${snap?.studioRev ?? 0}:${actorId}:${sceneId}:${actState.observer}:${actState.slot}`;
    if (!force && actState.loadedKey === key && actState.discoveryStatus === 'ready' && actState.discovery) return;

    const reqId = ++actState.discoveryReqSeq;
    actState.loading = true;
    actState.discoveryStatus = 'loading';
    actState.discoveryError = '';
    actState.discovery = null;
    actState.loadedKey = '';
    actState.actorId = actorId;
    actState.sceneId = sceneId;
    if (store.getState().activeCat === 'gamelet') renderCenterCards(store.getState());

    const reqActorId = actorId;
    const reqSceneId = sceneId;
    const reqObserver = actState.observer;
    const reqSlot = actState.slot;

    let r = null;
    let fetchErr = null;
    try {
      r = await wpFetch('POST', '/api/studio/action', {
        op: 'activity_discover',
        actorId: reqActorId,
        sceneId: reqSceneId,
        observer: reqObserver,
        slot: reqSlot,
      });
    } catch (e) {
      fetchErr = e;
    }
    // Discard stale responses when actor/scene/slot/observer changed or a newer retry started.
    if (reqId !== actState.discoveryReqSeq) return;
    if (
      actState.actorId !== reqActorId
      || actState.sceneId !== reqSceneId
      || actState.observer !== reqObserver
      || actState.slot !== reqSlot
    ) {
      return;
    }

    actState.loading = false;
    if (!fetchErr && r?.ok && r.data?.ok) {
      actState.discovery = r.data;
      actState.discoveryStatus = 'ready';
      actState.discoveryError = '';
      actState.actorId = reqActorId;
      actState.sceneId = reqSceneId;
      actState.loadedKey = key;
      const list = r.data.activities || [];
      if (!actState.selectedActivityId || !list.some((a) => a.id === actState.selectedActivityId)) {
        actState.selectedActivityId = list[0]?.id || '';
      }
      actState.previewError = '';
    } else {
      actState.discovery = null;
      actState.loadedKey = '';
      actState.discoveryStatus = 'error';
      actState.discoveryError = actFormatDiscoveryError(fetchErr, r);
      actState.previewPlan = null;
    }
    if (store.getState().activeCat === 'gamelet') renderCenterCards(store.getState());
  }

  async function actPreview(snap, activityId, actionId, instanceId = null, useOptionalGamelet = false) {
    actState.previewError = '';
    actState.previewPlan = null;
    const r = await wpFetch('POST', '/api/studio/action', {
      op: 'activity_plan',
      projectId: snap.projectId,
      epoch: snap.epoch,
      expectedRev: snap.studioRev,
      actorId: actState.actorId || snap.activeActorId,
      sceneId: actState.sceneId || snap.activeSceneId,
      activityId,
      actionId,
      instanceId,
      observer: actState.observer,
      slot: actState.slot,
      useOptionalGamelet: Boolean(useOptionalGamelet),
    });
    if (!r.ok || !r.data?.ok) {
      actState.previewError = r.data?.reason || r.data?.code || `预演失败 (${r.status})`;
    } else {
      actState.previewPlan = r.data;
      actState.statusMsg = '已生成只读预演方案（未写入任何状态）';
      store.setActivity('preview', '活动预演（未写回）', 'activity_plan');
    }
    renderCenterCards(store.getState());
  }

  function actRenderWorkbench(panel, snap) {
    const actors = snap.actors || [];
    const scenes = snap.scenes || [];
    const nextActorId = actState.actorId || snap.activeActorId || actors[0]?.id || '';
    const nextSceneId = actState.sceneId || snap.activeSceneId || scenes[0]?.id || '';
    const actorValid = !nextActorId || actors.some((a) => a.id === nextActorId);
    const sceneValid = !nextSceneId || scenes.some((sc) => sc.id === nextSceneId);
    if (!actorValid || !sceneValid || (!actState.actorId && nextActorId) || (!actState.sceneId && nextSceneId)) {
      const resolvedActor = actorValid ? nextActorId : (snap.activeActorId || actors[0]?.id || '');
      const resolvedScene = sceneValid ? nextSceneId : (snap.activeSceneId || scenes[0]?.id || '');
      const changed = resolvedActor !== actState.actorId || resolvedScene !== actState.sceneId;
      actState.actorId = resolvedActor;
      actState.sceneId = resolvedScene;
      if (changed) actResetDiscovery({ clearPreview: true });
    }
    const box = el('section', { class: 'ss-act-workbench', id: 'ss-activity-workbench' });
    const top = el('div', { class: 'ss-act-head' });
    top.append(
      el('div', { class: 'ss-act-title' },
        el('strong', {}, '可配置活动与模式工作台'),
        el('span', { class: 'ss-act-sub' }, '按本人技能、资源、许可、同意、位置与时段动态匹配；预演不写回，确认只结算一次。'),
      ),
    );
    const bar = el('div', { class: 'ss-act-controls' });
    const actorSel = el('select', { class: 'ss-select', id: 'ss-act-actor', 'aria-label': '选择活动角色' });
    actors.forEach((a) => actorSel.append(el('option', { value: a.id }, a.name)));
    actorSel.value = actState.actorId;
    actorSel.addEventListener('change', () => {
      actState.actorId = actorSel.value;
      actState.statusMsg = '';
      actResetDiscovery({ clearPreview: true });
      actLoad(store.getState().snap, { force: true });
    });

    const sceneSel = el('select', { class: 'ss-select', id: 'ss-act-scene', 'aria-label': '选择活动地点' });
    scenes.forEach((sc) => sceneSel.append(el('option', { value: sc.id }, sc.name)));
    sceneSel.value = actState.sceneId;
    sceneSel.addEventListener('change', () => {
      actState.sceneId = sceneSel.value;
      actState.statusMsg = '';
      actResetDiscovery({ clearPreview: true });
      actLoad(store.getState().snap, { force: true });
    });

    const slotSel = el('select', { class: 'ss-select', id: 'ss-act-slot', 'aria-label': '选择时段' });
    [['default', '默认时段'], ['morning', '清晨'], ['afternoon', '午后'], ['dusk', '黄昏'], ['night', '夜晚']].forEach(([v, l]) => {
      slotSel.append(el('option', { value: v }, l));
    });
    slotSel.value = actState.slot;
    slotSel.addEventListener('change', () => {
      actState.slot = slotSel.value;
      actResetDiscovery({ clearPreview: true });
      actLoad(store.getState().snap, { force: true });
    });

    const obsSel = el('select', { class: 'ss-select', id: 'ss-act-observer', 'aria-label': '切换视角' });
    [['player', '公开视角'], ['author', '作者检视']].forEach(([v, l]) => obsSel.append(el('option', { value: v }, l)));
    obsSel.value = actState.observer;
    obsSel.addEventListener('change', () => {
      actState.observer = obsSel.value;
      actResetDiscovery({ clearPreview: true });
      actLoad(store.getState().snap, { force: true });
    });

    const actRefresh = () => actLoad(store.getState().snap, { force: true });
    const refreshBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-act-refresh' }, '刷新匹配');
    refreshBtn.disabled = actState.discoveryStatus === 'loading';
    refreshBtn.addEventListener('click', actRefresh);
    bar.append(actorSel, sceneSel, slotSel, obsSel, refreshBtn);
    box.append(top, bar);

    if (actState.statusMsg) {
      box.append(el('div', { class: 'ss-act-notice ok', id: 'ss-act-status', role: 'status' }, actState.statusMsg));
    }
    if (actState.previewError) {
      box.append(el('div', { class: 'ss-act-notice err', id: 'ss-act-error', role: 'alert' }, actState.previewError));
    }

    const expectedPrefix = `:${actState.actorId}:${actState.sceneId}:${actState.observer}:${actState.slot}`;
    const hasFreshDiscovery = actState.discoveryStatus === 'ready'
      && Boolean(actState.discovery)
      && actState.loadedKey.endsWith(expectedPrefix);

    if (actState.discoveryStatus === 'loading') {
      box.setAttribute('data-discovery-state', 'loading');
      box.append(el('div', { class: 'ss-note', id: 'ss-act-loading', role: 'status' }, '正在匹配可用活动…'));
      panel.append(box);
      return;
    }

    function actAppendDiscoveryError() {
      box.setAttribute('data-discovery-state', 'error');
      const errBox = el('div', {
        class: 'ss-act-notice err',
        id: 'ss-act-discovery-error',
        role: 'alert',
        style: 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;',
      });
      errBox.append(el('span', { id: 'ss-act-discovery-error-text' }, actState.discoveryError || '未能获取可用活动清单，请点击重试再试一次。'));
      const retryBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-act-retry' }, '重试');
      retryBtn.addEventListener('click', () => actLoad(store.getState().snap, { force: true }));
      errBox.append(retryBtn);
      box.append(errBox);
    }

    if (actState.discoveryStatus === 'error') {
      actAppendDiscoveryError();
      panel.append(box);
      return;
    }

    if (actState.discoveryStatus === 'idle' || (actState.discoveryStatus === 'ready' && !hasFreshDiscovery)) {
      const curSnap = store.getState().snap;
      if (curSnap?.actors?.length && curSnap?.scenes?.length) {
        box.setAttribute('data-discovery-state', 'idle');
        box.append(el('div', { class: 'ss-note', id: 'ss-act-loading', role: 'status' }, '正在匹配可用活动…'));
        queueMicrotask(() => actLoad(store.getState().snap));
      } else {
        actState.discoveryStatus = 'error';
        actState.discoveryError = '当前还没有可用的角色或地点，请先创建或选择后再重试。';
        actAppendDiscoveryError();
      }
      panel.append(box);
      return;
    }

    if (actState.discoveryStatus === 'ready') {
      box.setAttribute('data-discovery-state', 'ready');
    }
    const disc = actState.discovery;

    // Active/suspended instances row (independent of unrelated actors / world tick).
    if (disc.activeInstances?.length) {
      const instBar = el('div', { class: 'ss-act-instances', id: 'ss-act-instances' });
      instBar.append(el('div', { class: 'ss-act-sec-lbl' }, `进行中 / 已暂挂实例（${disc.activeInstances.length}）`));
      for (const inst of disc.activeInstances) {
        const who = actors.find((a) => a.id === inst.actorId)?.name || inst.actorId;
        const row = el('div', { class: 'ss-act-inst-row', 'data-act-instance': inst.instanceId });
        const stLbl = inst.status === 'suspended' ? '已暂挂' : '进行中';
        row.append(el('span', {}, `${inst.title} · ${who} · ${stLbl}`));
        const btns = el('div', { class: 'ss-row' });
        if (inst.status === 'active') {
          const sp = el('button', { type: 'button', class: 'ss-btn', 'data-act-suspend': inst.instanceId }, '暂挂退出');
          sp.addEventListener('click', async () => {
            try {
              await runOp({ op: 'activity_suspend', instanceId: inst.instanceId, actorId: inst.actorId, sceneId: inst.sceneId });
              actState.statusMsg = `已暂挂「${inst.title}」，其他角色与世界运行不受影响。`;
              await actLoad(store.getState().snap, { force: true });
            } catch (e) { actState.previewError = e.message; renderCenterCards(store.getState()); }
          });
          btns.append(sp);
        } else {
          const rs = el('button', { type: 'button', class: 'ss-btn primary', 'data-act-resume': inst.instanceId }, '恢复此实例');
          rs.addEventListener('click', async () => {
            try {
              await runOp({ op: 'activity_resume', instanceId: inst.instanceId, actorId: inst.actorId, sceneId: inst.sceneId });
              actState.statusMsg = `已恢复「${inst.title}」。`;
              await actLoad(store.getState().snap, { force: true });
            } catch (e) { actState.previewError = e.message; renderCenterCards(store.getState()); }
          });
          btns.append(rs);
        }
        const dc = el('button', { type: 'button', class: 'ss-btn', 'data-act-decline': inst.instanceId }, '婉拒');
        dc.addEventListener('click', async () => {
          try {
            await runOp({ op: 'activity_decline', instanceId: inst.instanceId, actorId: inst.actorId, sceneId: inst.sceneId });
            actState.statusMsg = `已婉拒并关闭「${inst.title}」。`;
            await actLoad(store.getState().snap, { force: true });
          } catch (e) { actState.previewError = e.message; renderCenterCards(store.getState()); }
        });
        btns.append(dc);
        row.append(btns);
        instBar.append(row);
      }
      box.append(instBar);
    }

    const statusZh = { available: '可执行', missing: '条件未齐', refused: '已拒绝/撤回', conflict: '冲突/不可用' };
    const grid = el('div', { class: 'ss-act-grid', id: 'ss-act-list' });
    for (const item of disc.activities || []) {
      const card = el('div', {
        class: `ss-act-card is-${item.status}${actState.selectedActivityId === item.id ? ' is-selected' : ''}`,
        'data-activity-id': item.id,
        'data-activity-status': item.status,
      });
      const ch = el('div', { class: 'ss-act-card-head' });
      ch.append(
        el('strong', {}, item.title),
        el('span', { class: `ss-act-badge is-${item.status}` }, statusZh[item.status] || item.status),
      );
      card.append(ch, el('div', { class: 'ss-act-card-sum' }, item.summary || ''));
      if (item.provider?.degraded) {
        card.append(el('div', { class: 'ss-act-degrade', 'data-degraded': 'true' },
          `降级说明：${item.provider.reason}`));
      }
      if (item.missing?.length) {
        const ul = el('div', { class: 'ss-act-missing' });
        for (const m of item.missing) {
          ul.append(el('div', { class: `ss-act-miss-row is-${m.status}` }, `· ${m.label}：${m.reason}`));
        }
        card.append(ul);
      }
      const actionsRow = el('div', { class: 'ss-act-actions' });
      for (const act of item.actions || []) {
        const b = el('button', {
          type: 'button',
          class: `ss-btn${act.available ? ' primary' : ''}`,
          'data-act-preview': `${item.id}:${act.id}`,
        }, `预演：${act.label}`);
        b.disabled = !act.available;
        b.addEventListener('click', () => {
          actState.selectedActivityId = item.id;
          actPreview(snap, item.id, act.id, item.activeInstance?.instanceId || null);
        });
        actionsRow.append(b);
        if (item.provider?.ok && !item.provider?.degraded && item.provider?.activeProvider?.gameletType) {
          const gb = el('button', {
            type: 'button',
            class: 'ss-btn',
            'data-act-preview-gamelet': `${item.id}:${act.id}`,
          }, `预演博弈：${act.label}`);
          gb.disabled = !act.available;
          gb.addEventListener('click', () => {
            actState.selectedActivityId = item.id;
            actPreview(snap, item.id, act.id, item.activeInstance?.instanceId || null, true);
          });
          actionsRow.append(gb);
        }
      }
      const startBtn = el('button', { type: 'button', class: 'ss-btn', 'data-act-start': item.id }, '开始/稍后继续');
      startBtn.disabled = !item.available && !item.activeInstance;
      startBtn.addEventListener('click', async () => {
        try {
          await runOp({ op: 'activity_start', activityId: item.id, actorId: actState.actorId, sceneId: actState.sceneId });
          actState.statusMsg = `已开启「${item.title}」实例，可随时暂挂、婉拒或恢复。`;
          await actLoad(store.getState().snap, { force: true });
        } catch (e) { actState.previewError = e.message; renderCenterCards(store.getState()); }
      });
      actionsRow.append(startBtn);
      card.append(actionsRow);

      // Technical metadata collapsed inside <details> to keep the warm UI uncluttered.
      const meta = el('details', { class: 'ss-act-meta' });
      meta.append(
        el('summary', {}, '展开规则与技术细节'),
        el('div', { class: 'ss-act-meta-body' },
          `ID: ${item.id} · v${item.version} · 类型: ${item.kind} · 执行器: ${item.provider?.activeProviderId || '无'} (${item.provider?.status || ''})`,
        ),
      );
      if (actState.observer === 'author' && item.spec) {
        const editBtn = el('button', { type: 'button', class: 'ss-btn', 'data-act-edit': item.id }, '编辑此活动 JSON');
        editBtn.addEventListener('click', () => {
          actState.editorOpen = true;
          actState.editorJson = JSON.stringify(item.spec, null, 2);
          actState.editorError = '';
          renderCenterCards(store.getState());
        });
        meta.append(editBtn);
      }
      card.append(meta);
      grid.append(card);
    }
    box.append(grid);

    // Isolated deterministic preview & explicit one-shot confirmation card.
    if (actState.previewPlan?.plan) {
      const p = actState.previewPlan.plan;
      const pv = el('div', { class: 'ss-act-preview', id: 'ss-act-preview-card' });
      pv.append(
        el('div', { class: 'ss-act-card-head' },
          el('strong', {}, `只读预演：${p.activityTitle} · ${p.actionLabel}`),
          el('span', { class: 'ss-act-badge is-available' }, p.visibility === 'public' ? '公开来源' : '私密/受限'),
        ),
        el('div', { class: 'ss-note' }, `预期结果：${p.outcomeText}${p.degraded ? `（${p.degradeReason}）` : ''}`),
      );
      if (p.gameletOffer) {
        pv.append(el('div', { class: 'ss-note', id: 'ss-act-gamelet-offer' },
          `将开启同上下文多回合博弈：${p.gameletOffer.title || p.activityTitle}（${p.gameletOffer.type}）· 可用行动：${(p.gameletOffer.moves || []).join('、')}`));
      }
      const effList = el('div', { class: 'ss-act-effects' });
      for (const ef of p.effects || []) {
        const text = ef.skipped
          ? `${ef.label}（跳过：当前无该项数值）`
          : (ef.from !== undefined ? `${ef.label}：${ef.from} → ${ef.to}` : `${ef.label}`);
        effList.append(el('div', { class: 'ss-act-eff-row' }, text));
      }
      pv.append(effList);
      const pBtns = el('div', { class: 'ss-row' });
      const confirmLabel = p.gameletOffer ? '确认并开启多回合博弈' : '确认并结算一次';
      const confirmBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-act-confirm-commit' }, confirmLabel);
      confirmBtn.addEventListener('click', async () => {
        try {
          await runOp({
            op: 'activity_commit',
            plan: p,
            planId: p.planId,
            projectId: p.projectId,
            epoch: p.epoch,
            expectedRev: p.expectedRev,
          });
          actState.previewPlan = null;
          actState.statusMsg = p.gameletOffer
            ? `已为「${p.activityTitle}」开启同上下文多回合博弈，结算后结果将写入角色经历时间线一次。`
            : `已结算「${p.activityTitle} · ${p.actionLabel}」，结果已写入角色经历与${p.visibility === 'public' ? '公开故事输入' : '私密记录'}。`;
          await actLoad(store.getState().snap, { force: true });
        } catch (e) {
          actState.previewError = `提交被拦截：${e.message}`;
          renderCenterCards(store.getState());
        }
      });
      const cancelBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-act-cancel-preview' }, '放弃预演');
      cancelBtn.addEventListener('click', () => { actState.previewPlan = null; renderCenterCards(store.getState()); });
      pBtns.append(confirmBtn, cancelBtn);
      pv.append(pBtns);
      box.insertBefore(pv, grid);
    }

    // Author JSON spec editor (declarative, no eval/code).
    if (actState.observer === 'author') {
      const edDetails = el('details', { class: 'ss-act-editor', open: actState.editorOpen ? '' : null });
      edDetails.append(el('summary', {}, '作者工具：新增或编辑声明式活动 JSON（无代码执行）'));
      const ta = el('textarea', { class: 'ss-textarea', id: 'ss-act-json-editor', rows: '10', 'aria-label': '活动定义 JSON' });
      ta.value = actState.editorJson || JSON.stringify({
        schema: 'p1.activity_spec.v1',
        id: 'act_custom_example',
        version: 1,
        kind: 'exploration',
        title: '自定义勘察活动',
        summary: '纯 JSON 声明式条件与效果示例，可直接修改保存。',
        resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
        conditions: [{ id: 'c_loc', type: 'location', label: '身处目标地点', publicReason: '需身处所选地点' }],
        actions: [{
          id: 'do_check',
          label: '记录线索',
          effects: [{ target: 'actor_stock', key: 'fatigue', delta: 3, label: '疲劳 +3' }],
          outcomeText: '记录了一段新的公开观察。',
          visibility: 'public',
        }],
      }, null, 2);
      ta.addEventListener('input', () => { actState.editorJson = ta.value; });
      if (actState.editorError) edDetails.append(el('div', { class: 'ss-act-notice err' }, actState.editorError));
      const saveSpecBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-act-save-spec' }, '校验并保存活动定义');
      saveSpecBtn.addEventListener('click', async () => {
        actState.editorError = '';
        let parsed;
        try { parsed = JSON.parse(ta.value); }
        catch (err) { actState.editorError = `JSON 解析失败：${err.message}`; actState.editorOpen = true; renderCenterCards(store.getState()); return; }
        try {
          const res = await runOp({ op: 'activity_upsert_spec', spec: parsed });
          if (!res) {
            const msg = store.getState().notice?.text || '保存失败，请检查活动定义后重试。';
            actState.editorError = msg.startsWith('保存失败') ? msg : `保存失败：${msg}`;
            actState.editorOpen = true;
            actState.statusMsg = '';
            renderCenterCards(store.getState());
            return;
          }
          actState.editorOpen = false;
          actState.statusMsg = `已保存活动定义「${parsed.title || parsed.id}」。`;
          await actLoad(store.getState().snap, { force: true });
        } catch (e) {
          actState.editorError = `保存失败：${e.message}`;
          actState.editorOpen = true;
          actState.statusMsg = '';
          renderCenterCards(store.getState());
        }
      });
      edDetails.append(ta, saveSpecBtn);
      box.append(edDetails);
    }

    // Recent public story inputs produced by activities.
    if (snap.activityStoryInputs?.length) {
      const si = el('details', { class: 'ss-act-story-inputs', id: 'ss-act-story-inputs' });
      si.append(el('summary', {}, `已汇入公开故事输入的活动结果（${snap.activityStoryInputs.length}）`));
      for (const row of [...snap.activityStoryInputs].reverse().slice(0, 6)) {
        si.append(el('div', { class: 'ss-act-eff-row' }, `${row.title} · ${row.summary}`));
      }
      box.append(si);
    }

    panel.append(box);
  }
  // Module 01-02 (World + Subject + Personality) workbench state preserved across rerenders.
  const wpState = {
    open: false,
    tab: 'world', // world | personality
    nodeId: '',
    ocNodeId: '',
    ocEntryMode: 'standalone', // 'bound' | 'standalone'
    ocBoundActorId: '',
    ocBoundStudioRev: null,
    ocRequestSeq: 0,
    observer: 'author',
    worldResolved: null,
    worldProvider: null,
    worldPlan: null,
    worldReceipt: null,
    worldError: '',
    worldDraft: { op: 'upsert_edge', from: '', to: '', kind: 'tensions', weight: '12', label: '', deontic: '', summary: '', pressure: '', previewTicks: '2' },
    ocResolved: null,
    ocProvider: null,
    ocPlan: null,
    ocReceipt: null,
    ocError: '',
    ocDraft: { op: 'upsert_edge', from: '', to: '', kind: 'suspicion', weight: '0.7', channel: '传闻', process: '', blindSpot: '', autonomy: '' },
    commandSeq: 1,
    returnContext: null,
  };
  const wpEmptyOcDraft = () => ({ op: 'upsert_edge', from: '', to: '', kind: 'suspicion', weight: '0.7', channel: '传闻', process: '', blindSpot: '', autonomy: '' });
  function wpResetOcTarget({ nodeId = '', mode = 'standalone', actorId = '', studioRev = null } = {}) {
    wpState.ocRequestSeq += 1;
    wpState.ocEntryMode = mode;
    wpState.ocBoundActorId = actorId || '';
    wpState.ocBoundStudioRev = studioRev ?? null;
    wpState.ocNodeId = nodeId || '';
    wpState.ocResolved = null;
    wpState.ocPlan = null;
    wpState.ocReceipt = null;
    wpState.ocError = '';
    wpState.ocDraft = wpEmptyOcDraft();
    if (wpState.ocNodeId) wpState.ocDraft.from = wpState.ocNodeId;
  }
  function wpResolveBoundActorContext(actorId, st = store.getState()) {
    const canonActors = st?.snap?.canonical?.actors || [];
    const entry = canonActors.find((x) => x.actorId === actorId) || null;
    const valid = Boolean(entry && entry.linkedOcId && entry.exactOcMatch !== false);
    return {
      actorId: actorId || '',
      studioRev: st?.snap?.studioRev ?? null,
      linkedOcId: valid ? entry.linkedOcId : '',
      linkedOcLabel: valid ? (entry.linkedOcLabel || entry.linkedOcId) : '',
      valid,
    };
  }
  const STUDIO_CTX_KEY = 'p1_studio_return_ctx_v1';

  // Module 05-06 (Story Derivation + Star Map + Script) workbench state preserved across rerenders.
  const stState = {
    open: false,
    observer: 'author',
    actorId: '',
    lifeBranch: '',
    loading: false,
    loadedKey: '',
    inflight: null,
    inflightKey: '',
    reqSeq: 0,
    resolved: null,
    provider: null,
    plan: null,
    receipt: null,
    error: '',
    errorCode: '',
    historySummary: [],
    projectId: 'default',
    epoch: 'initial',
    selectedFactId: '',
    selectedLinkId: '',
    graphZoom: 1,
    graphPanX: 0,
    graphPanY: 0,
    graphSearch: '',
    factDraft: { id: '', tick: '0', fact: '', visibility: 'public', knowers: '' },
    linkDraft: { id: '', from: '', to: '', kind: 'causes', visibility: 'public', note: '' },
    scriptDraftText: '',
    directorTitle: '',
    commandSeq: 1,
    exportResult: null,
  };

  const stMakeLoadKey = (observer = stState.observer) =>
    `${observer}|${stState.actorId || observer}|${stState.lifeBranch || ''}`;

  function stFormatLoadError(res, err = null) {
    if (err) {
      return '无法连接故事图谱服务，请确认服务在线后点击「重试」。已保留你的草稿与当前筛选上下文。';
    }
    const code = res?.data?.code || '';
    if (code === 'PROVIDER_DISABLED') {
      return '故事提供者已停用：写入与预演已暂停，草稿已保留。可恢复内置提供者后重试。';
    }
    if (code === 'PROVIDER_VERSION_MISMATCH') {
      return `故事提供者版本不兼容（${res.data.version}，需要主版本 ${res.data.expectedMajor}）：写入已锁定，草稿已保留。`;
    }
    if (res?.status === 401 || res?.status === 403) {
      return '当前视角无权读取该故事图谱，请切换视角后重试。草稿已保留。';
    }
    if (res?.status === 404) {
      return '未找到对应故事图谱数据，请稍后重试。草稿已保留。';
    }
    if (res?.status >= 500) {
      return '故事图谱服务暂时不可用，请稍后点击「重试」。草稿已保留。';
    }
    if (code === 'BAD_JSON' || code === 'FETCH_FAILED') {
      return '无法连接故事图谱服务或返回内容异常，请点击「重试」。草稿已保留。';
    }
    return `读取故事图谱失败（${code || `HTTP ${res?.status || '网络异常'}`}），请点击「重试」。草稿已保留。`;
  }

  async function stLoad(observer = stState.observer, { force = false } = {}) {
    const key = stMakeLoadKey(observer);
    if (!force && stState.inflight && stState.inflightKey === key) {
      return stState.inflight;
    }
    if (!force && stState.resolved && stState.loadedKey === key && !stState.error) {
      return { ok: true, cached: true, data: stState.resolved };
    }
    const seq = ++stState.reqSeq;
    stState.loading = true;
    stState.error = '';
    stState.errorCode = '';
    stState.inflightKey = key;

    const run = (async () => {
      let prov = null;
      let res = null;
      try {
        [prov, res] = await Promise.all([
          wpFetch('GET', '/api/story-process/provider'),
          wpFetch('POST', '/api/story-process/resolve', {
            observer,
            actorId: stState.actorId || observer,
            branch: stState.lifeBranch || '',
            purpose: 'inspect',
          }),
        ]);
      } catch (err) {
        if (seq !== stState.reqSeq) return { ok: false, stale: true };
        stState.loading = false;
        stState.resolved = null;
        stState.loadedKey = '';
        stState.errorCode = 'FETCH_FAILED';
        stState.error = stFormatLoadError(null, err);
        return { ok: false, status: 0, data: { ok: false, code: 'FETCH_FAILED' } };
      }
      if (seq !== stState.reqSeq) return { ok: false, stale: true };
      stState.loading = false;
      if (prov?.ok) {
        stState.provider = prov.data;
        stState.projectId = prov.data.projectId || stState.projectId;
        stState.epoch = prov.data.epoch || stState.epoch;
      }
      if (!res || !res.ok || !res.data?.ok) {
        stState.resolved = null;
        stState.loadedKey = '';
        stState.errorCode = res?.data?.code || (res?.status ? `HTTP_${res.status}` : 'FETCH_FAILED');
        stState.error = stFormatLoadError(res);
        return res || { ok: false, status: 0, data: { ok: false, code: 'FETCH_FAILED' } };
      }
      stState.resolved = res.data;
      stState.loadedKey = key;
      stState.error = '';
      stState.errorCode = '';
      stState.projectId = res.data.projectId || stState.projectId;
      stState.epoch = res.data.epoch || stState.epoch;
      stState.historySummary = Array.isArray(res.data.historySummary) ? res.data.historySummary : [];
      const facts = res.data.view?.fabula || [];
      if (!stState.selectedFactId && facts[0]) stState.selectedFactId = facts[0].id;
      if (stState.selectedFactId && !facts.some((f) => f.id === stState.selectedFactId)) {
        stState.selectedFactId = facts[0]?.id || '';
      }
      const links = res.data.view?.causalLinks || [];
      if (stState.selectedLinkId && !links.some((l) => l.id === stState.selectedLinkId)) {
        stState.selectedLinkId = '';
      }
      if (!stState.linkDraft.from && facts[0]) stState.linkDraft.from = facts[0].id;
      if (!stState.linkDraft.to && facts[1]) stState.linkDraft.to = facts[1].id;
      if (!stState.scriptDraftText && typeof res.data.view?.scriptDraft === 'string') {
        stState.scriptDraftText = res.data.view.scriptDraft;
      }
      return res;
    })().finally(() => {
      if (stState.inflight === run) {
        stState.inflight = null;
        stState.inflightKey = '';
      }
    });

    stState.inflight = run;
    return run;
  }

  async function stPreview(patch) {
    stState.error = '';
    const r = await wpFetch('POST', '/api/story-process/plan', {
      patch,
      expectedStoryRev: stState.resolved?.storyRev || null,
      observer: stState.observer,
    });
    if (!r.ok) {
      stState.plan = null;
      stState.error = `预演被阻止：${r.data?.code || r.status}（草稿已保留）`;
    } else {
      stState.plan = r.data;
      store.setActivity('preview', '故事图谱预演（未写回）', 'story_plan');
    }
    return r;
  }

  async function stApplyPlan() {
    if (!stState.plan?.plan) return null;
    const cmdId = `st_${stState.plan.planId}_${stState.commandSeq}`;
    const r = await wpFetch('POST', '/api/story-process/apply', {
      plan: stState.plan.plan,
      commandId: cmdId,
      projectId: stState.projectId,
      epoch: stState.epoch,
      expectedStoryRev: stState.plan.currentRev,
      authorization: { observer: stState.observer },
    });
    if (!r.ok) {
      stState.error = `提交失败：${r.data?.code || r.status}（草稿已保留）`;
    } else {
      stState.commandSeq += 1;
      stState.receipt = r.data.receipt;
      stState.plan = null;
      store.setActivity('confirmed', `故事图谱已保存 r${r.data.receipt?.afterRev ?? ''}`, 'story_apply');
      store.setNotice(`已保存故事图谱：${stFormatReceiptAction(r.data.receipt, stState.resolved?.view?.fabula || [])}`, 'ok');
      await stLoad(stState.observer);
      stState.scriptDraftText = stState.resolved?.view?.scriptDraft || stState.scriptDraftText;
    }
    return r;
  }

  const ST_SVG_NS = 'http://www.w3.org/2000/svg';
  const ST_NODE_W = 168;
  const ST_NODE_H = 68;
  const ST_COL_GAP = 228;
  const ST_ROW_GAP = 104;
  const ST_PAD_X = 48;
  const ST_PAD_Y = 48;
  const ST_LINK_COLORS = {
    causes: '#1d5b7a',
    enables: '#1e6b52',
    contradicts: '#a82e24',
    foreshadows: '#925c0f',
    reveals: '#5f4799',
    blocks: '#9e2a4a',
  };
  const ST_LINK_LABELS = {
    causes: '导致',
    enables: '促成',
    contradicts: '矛盾',
    foreshadows: '伏笔',
    reveals: '揭示',
    blocks: '阻碍',
  };
  const ST_VIS_LABELS = {
    public: '公开',
    author: '作者私密',
    restricted: '受限',
  };
  const ST_SYUZHET_LABELS = {
    dramatic_irony: '戏剧反讽',
    mystery: '悬疑推理',
    chronological: '编年顺叙',
    rashomon: '罗生门',
  };
  const ST_SOURCE_LABELS = {
    author_hand: '作者手写',
    activity_event: '公开活动事件',
    life_event: '公开生活事件',
    seed: '预设初始',
    sim: '沙盘推演',
    rp: '对话生成',
    import: '外部导入',
  };
  const stLinkLabel = (kind) => ST_LINK_LABELS[kind] || kind || '关联';
  const stVisLabel = (vis) => ST_VIS_LABELS[vis] || vis || '公开';
  const stSyuzhetLabel = (mode) => ST_SYUZHET_LABELS[mode] || mode || '默认';
  const stSourceLabel = (type) => ST_SOURCE_LABELS[type] || (type ? '系统记录' : '故事事实');
  const stFactTitle = (f, maxUnits = 8.4) => {
    const raw = String(f?.fact || '').replace(/\s+/g, ' ').trim();
    if (!raw) return `拍${f?.tick ?? 0} · 事实`;
    const firstClause = raw.split(/[：:。；;！!？?]/)[0].trim() || raw;
    return stClipDisplayUnits(firstClause, maxUnits);
  };
  const stFactOptionLabel = (f, maxLen = 18) => {
    if (!f) return '';
    const raw = String(f.fact || '').replace(/\s+/g, ' ').trim();
    const snippet = raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : (raw || '未填写内容');
    return `拍${f.tick ?? 0} · ${snippet}`;
  };
  const stClipDisplayUnits = (text, maxUnits = 13) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    let units = 0;
    let out = '';
    for (const ch of s) {
      const w = ch.charCodeAt(0) > 127 ? 1 : 0.56;
      if (units + w > maxUnits) return `${out}…`;
      out += ch;
      units += w;
    }
    return out;
  };
  const stFactShortLabel = (facts, id, maxLen = 14) => {
    const f = (facts || []).find((x) => x.id === id);
    if (!f) return id ? `事实（${id}）` : '未指定';
    const raw = String(f.fact || '').replace(/\s+/g, ' ').trim();
    const snippet = raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : (raw || id);
    return `拍${f.tick ?? 0}「${snippet}」`;
  };
  const stFactLabelById = (facts, id, maxLen = 12) => {
    const f = (facts || []).find((x) => x.id === id);
    if (!f) return id || '';
    const raw = String(f.fact || '').replace(/\s+/g, ' ').trim();
    return raw.length > maxLen ? `${raw.slice(0, maxLen)}…` : (raw || id);
  };
  const stFormatReceiptAction = (receipt, facts = []) => {
    const raw = String(receipt?.summary || '').trim();
    const op = String(receipt?.op || '');
    if (op === 'upsert_causal_link' || raw.startsWith('添加因果连线') || raw.startsWith('更新因果连线')) {
      const m = raw.match(/^(添加|更新)因果连线\s+(\S+)\s+—\[([^\]]+)\]→\s+(\S+)/);
      if (m) {
        const [, verb, fromId, kind, toId] = m;
        return `已${verb}因果连线：${stFactShortLabel(facts, fromId)} —${stLinkLabel(kind)}→ ${stFactShortLabel(facts, toId)}`;
      }
      return raw.startsWith('更新') ? '已更新因果连线' : '已添加因果连线';
    }
    if (op === 'delete_causal_link' || raw.startsWith('移除因果连线') || raw.startsWith('删除因果连线')) {
      return '已移除因果连线';
    }
    if (op === 'upsert_fact' || raw.startsWith('新增事实') || raw.startsWith('更新事实')) {
      return raw.replace(/\s*\([^)]+\)\s*/g, ' ').trim() || '已保存故事事实';
    }
    if (op === 'set_presentation_order' || raw.includes('呈现顺序')) return '已更新呈现顺序';
    if (op === 'set_script_draft' || raw.includes('草稿')) return '已保存剧本草稿';
    if (op === 'set_standalone_mode' || raw.includes('独立手写')) return '已切换创作模式';
    if (op === 'undo' || raw.includes('撤销')) return '已撤销上一步改动';
    let cleaned = raw;
    for (const [k, label] of Object.entries(ST_LINK_LABELS)) {
      cleaned = cleaned.replaceAll(`[${k}]`, `[${label}]`);
    }
    return cleaned || '已保存改动';
  };
  const stHumanizePlanSummary = (summary, facts = []) => {
    let s = String(summary || '').trim();
    const m = s.match(/^(添加|更新)因果连线\s+(\S+)\s+—\[([^\]]+)\]→\s+(\S+)(.*)$/);
    if (m) {
      const [, verb, fromId, kind, toId, rest] = m;
      return `${verb}因果连线：${stFactShortLabel(facts, fromId)} —${stLinkLabel(kind)}→ ${stFactShortLabel(facts, toId)}${rest || ''}`;
    }
    for (const [k, label] of Object.entries(ST_LINK_LABELS)) {
      s = s.replace(new RegExp(`\\[${k}\\]`, 'g'), `[${label}]`);
    }
    return s;
  };
  const stMakeTechDetails = (summaryText, rows = []) => {
    const det = el('details', { class: 'ss-details ss-st-tech-details' });
    det.append(el('summary', {}, summaryText));
    const dl = el('dl', { class: 'ss-st-tech-list' });
    for (const [k, v] of rows) {
      if (v === undefined || v === null || v === '') continue;
      const row = el('div', { class: 'ss-st-tech-row' });
      row.append(el('dt', {}, k), el('dd', {}, String(v)));
      dl.append(row);
    }
    det.append(dl);
    return det;
  };

  function stSvgEl(tag, attrs = {}) {
    const node = document.createElementNS(ST_SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null && v !== false) node.setAttribute(k, String(v));
    }
    return node;
  }

  function stComputeGraphLayout(facts = [], links = []) {
    const dagreLayout = computeDagreStoryLayout(facts, links, {
      nodeWidth: ST_NODE_W,
      nodeHeight: ST_NODE_H,
      padX: ST_PAD_X,
      padY: ST_PAD_Y,
    });
    if (dagreLayout) return dagreLayout;
    const sorted = [...facts].sort((a, b) => (a.tick ?? 0) - (b.tick ?? 0) || String(a.id).localeCompare(String(b.id)));
    const tickGroups = new Map();
    for (const f of sorted) {
      const t = Number.isFinite(Number(f.tick)) ? Math.round(Number(f.tick)) : 0;
      if (!tickGroups.has(t)) tickGroups.set(t, []);
      tickGroups.get(t).push(f);
    }
    const ticks = [...tickGroups.keys()].sort((a, b) => a - b);
    const pos = new Map();
    let maxRows = 1;
    ticks.forEach((t, col) => {
      const group = tickGroups.get(t);
      if (group.length > maxRows) maxRows = group.length;
      group.forEach((f, row) => {
        pos.set(f.id, {
          x: ST_PAD_X + col * ST_COL_GAP,
          y: ST_PAD_Y + row * ST_ROW_GAP,
          cx: ST_PAD_X + col * ST_COL_GAP + ST_NODE_W / 2,
          cy: ST_PAD_Y + row * ST_ROW_GAP + ST_NODE_H / 2,
          col,
          row,
        });
      });
    });
    const width = Math.max(520, ST_PAD_X * 2 + Math.max(1, ticks.length - 1) * ST_COL_GAP + ST_NODE_W);
    const height = Math.max(250, ST_PAD_Y * 2 + Math.max(0, maxRows - 1) * ST_ROW_GAP + ST_NODE_H);
    return { pos, width, height };
  }

  function stFormatViewBox(layout, zoom, panX, panY) {
    const z = Math.max(0.4, Math.min(2.6, Number(zoom) || 1));
    const vw = layout.width / z;
    const vh = layout.height / z;
    const vx = (layout.width - vw) / 2 - (Number(panX) || 0);
    const vy = (layout.height - vh) / 2 - (Number(panY) || 0);
    return `${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`;
  }

  function stLoadFactIntoDraft(f) {
    if (!f) return;
    stState.selectedFactId = f.id;
    stState.selectedLinkId = '';
    stState.factDraft = {
      id: f.id,
      tick: String(f.tick ?? 0),
      fact: f.fact || '',
      visibility: f.visibility || 'public',
      knowers: (f.knowers || []).join(','),
    };
  }

  function stLoadLinkIntoDraft(l) {
    if (!l) return;
    stState.selectedLinkId = l.id;
    stState.linkDraft = {
      id: l.id,
      from: l.from || '',
      to: l.to || '',
      kind: l.kind || 'causes',
      visibility: l.visibility || 'public',
      note: l.note || '',
    };
  }

  function stEdgeGeometry(from, to, idx = 0) {
    const isBack = to.cx < from.cx;
    const x1 = isBack ? from.cx : from.x + ST_NODE_W;
    const y1 = isBack ? from.y : from.cy;
    const x2 = isBack ? to.cx : to.x;
    const y2 = isBack ? to.y : to.cy;
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.45);
    const arcOffset = isBack ? -42 - (idx % 3) * 18 : ((from.row === to.row && Math.abs(to.col - from.col) > 1) ? -34 : 0);
    const d = isBack
      ? `M ${x1} ${y1} C ${x1} ${y1 + arcOffset}, ${x2} ${y2 + arcOffset}, ${x2} ${y2}`
      : (arcOffset !== 0
        ? `M ${x1} ${y1} Q ${(x1 + x2) / 2} ${(y1 + y2) / 2 + arcOffset} ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2 + (isBack ? arcOffset * 0.72 : arcOffset * 0.55) - 6;
    return { x1, y1, x2, y2, d, midX, midY, isBack };
  }

  function stPreviewLinkReconnect(link, end, nextNodeId, rerenderSt) {
    if (!link || !nextNodeId || (end !== 'from' && end !== 'to')) return Promise.resolve(null);
    const nextFrom = end === 'from' ? nextNodeId : link.from;
    const nextTo = end === 'to' ? nextNodeId : link.to;
    if (!nextFrom || !nextTo) return Promise.resolve(null);
    if (nextFrom === nextTo) {
      stState.error = '因果连线的起点和终点不能是同一个事实节点';
      rerenderSt();
      return Promise.resolve(null);
    }
    if (nextFrom === link.from && nextTo === link.to) return Promise.resolve(null);
    stState.selectedLinkId = link.id;
    stState.linkDraft = {
      id: link.id,
      from: nextFrom,
      to: nextTo,
      kind: link.kind || 'causes',
      visibility: link.visibility || 'public',
      note: link.note || '',
    };
    return stPreview({
      op: 'upsert_causal_link',
      id: link.id,
      from: nextFrom,
      to: nextTo,
      kind: link.kind || 'causes',
      visibility: link.visibility || 'public',
      note: link.note || '',
    }).then((res) => {
      rerenderSt();
      return res;
    });
  }

  function stRenderSvgGraph(view, res, isAuthor, disabledProvider, rerenderSt) {
    const facts = view?.fabula || [];
    const links = view?.causalLinks || [];
    const orderIds = view?.presentationOrder || [];
    const orderMap = new Map(orderIds.map((id, i) => [id, i + 1]));
    const invertedSet = new Set((res?.causalReport?.invertedReveals || []).map((x) => x.linkId));
    const temporalSet = new Set((res?.causalReport?.temporalAnomalies || []).map((x) => x.linkId));
    const cycleSet = new Set(res?.causalReport?.cycleNodes || []);
    const layout = stComputeGraphLayout(facts, links);
    const q = String(stState.graphSearch || '').trim().toLowerCase();
    const matchesFact = (f) => {
      if (!q) return true;
      return String(f.id).toLowerCase().includes(q)
        || String(f.fact || '').toLowerCase().includes(q)
        || String(f.visibility || '').toLowerCase().includes(q);
    };
    const matchIds = new Set(facts.filter(matchesFact).map((f) => f.id));

    const card = el('div', { class: 'ss-wp-facts ss-st-graph-card', id: 'ss-st-graph-card' });
    const toolbar = el('div', { class: 'ss-st-graph-toolbar' });
    const searchIn = el('input', {
      type: 'search',
      class: 'ss-input ss-st-graph-search',
      id: 'ss-st-graph-search',
      value: stState.graphSearch,
      placeholder: '搜索事实内容或标签…',
      'aria-label': '搜索故事图节点',
    });
    const focusBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-graph-focus' }, '聚焦匹配');
    const zoomOutBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-graph-zoom-out', title: '缩小', 'aria-label': '缩小' }, '−');
    const zoomReadout = el('span', { class: 'ss-st-zoom-readout', id: 'ss-st-graph-zoom-val' }, `${Math.round((stState.graphZoom || 1) * 100)}%`);
    const zoomInBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-graph-zoom-in', title: '放大', 'aria-label': '放大' }, '+');
    const fitBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-graph-fit' }, '适配视图');
    const kindCounts = Object.keys(ST_LINK_LABELS)
      .map((k) => ({ k, label: stLinkLabel(k), color: ST_LINK_COLORS[k], count: links.filter((l) => l.kind === k).length }))
      .filter((x) => x.count > 0);
    const legend = el('span', { class: 'ss-st-graph-legend' }, `节点 ${facts.length} · 因果边 ${links.length}${q ? ` · 匹配 ${matchIds.size}` : ''}`);
    toolbar.append(searchIn, focusBtn, zoomOutBtn, zoomReadout, zoomInBtn, fitBtn, legend);
    card.append(toolbar);
    if (kindCounts.length) {
      const kindLegend = el('div', { class: 'ss-st-kind-legend', 'aria-label': '因果关系图例' });
      for (const item of kindCounts) {
        const chip = el('span', { class: 'ss-st-kind-chip', title: `${item.label}（${item.k}）` });
        const dot = el('span', { class: 'ss-st-kind-dot', style: `background:${item.color}` });
        chip.append(dot, `${item.label} ${item.count}`);
        kindLegend.append(chip);
      }
      card.append(kindLegend);
    }

    const svgWrap = el('div', { class: 'ss-st-svg-wrap', id: 'ss-st-svg-wrap' });
    const vendors = getStoryGraphVendors();
    if (vendors && layout?.engine === 'dagre') {
      const cyHost = el('div', {
        id: 'ss-st-cy',
        class: 'ss-st-cy',
        style: 'width:100%;height:320px;',
        role: 'img',
        'aria-label': '故事因果星图（Cytoscape + Dagre）',
        'data-inspector-entry': '1',
        'data-source': 'starmap',
        'data-subject-id': resolveActiveSubjectId(store.getState()),
      });
      const cyHandle = initStoryGraphCytoscape(cyHost, {
        vendors,
        facts,
        links,
        layout,
        nodeWidth: ST_NODE_W,
        nodeHeight: ST_NODE_H,
        linkColors: ST_LINK_COLORS,
        cycleSet,
        invertedSet,
        temporalSet,
        matchIds,
        query: q,
        selectedFactId: stState.selectedFactId,
        selectedLinkId: stState.selectedLinkId,
        isAuthor,
        zoom: stState.graphZoom,
        panX: stState.graphPanX,
        panY: stState.graphPanY,
        fitOnInit: !stState.graphPanX && !stState.graphPanY && (stState.graphZoom || 1) === 1,
        formatNodeLabel: (f) => {
          const vis = f.visibility === 'public' ? '公开' : (f.visibility === 'restricted' ? '受限' : '私密');
          const ord = orderMap.get(f.id);
          const head = stFactTitle(f, 8.2);
          return `${head}\n拍${f.tick ?? 0} · ${vis}${ord ? ` · #${ord}` : ''}`;
        },
        formatEdgeLabel: (l) => stLinkLabel(l.kind),
        onSelectNode: (fid) => {
          const fact = facts.find((x) => x.id === fid);
          if (!fact) return;
          stLoadFactIntoDraft(fact);
          rerenderSt();
        },
        onSelectEdge: (lid) => {
          const link = links.find((x) => x.id === lid);
          if (!link) return;
          stLoadLinkIntoDraft(link);
          rerenderSt();
        },
        onViewportChange: ({ zoom, panX, panY }) => {
          stState.graphZoom = Math.round(zoom * 100) / 100;
          stState.graphPanX = panX;
          stState.graphPanY = panY;
          zoomReadout.textContent = `${Math.round(stState.graphZoom * 100)}%`;
        },
      });
      if (cyHandle) {
        cyHost.dataset.graphEngine = 'cytoscape+dagre';
        searchIn.addEventListener('input', () => {
          stState.graphSearch = searchIn.value;
          const lq = stState.graphSearch.trim().toLowerCase();
          const hits = new Set(facts.filter((f) => (
            !lq
            || String(f.id).toLowerCase().includes(lq)
            || String(f.fact || '').toLowerCase().includes(lq)
            || String(f.visibility || '').toLowerCase().includes(lq)
          )).map((f) => f.id));
          cyHandle.applySearch(lq, hits);
          legend.textContent = `节点 ${facts.length} · 因果边 ${links.length}${lq ? ` · 匹配 ${hits.size}` : ''}`;
        });
        focusBtn.addEventListener('click', () => {
          const lq = String(stState.graphSearch || '').trim().toLowerCase();
          const target = lq
            ? facts.find((f) => String(f.id).toLowerCase().includes(lq) || String(f.fact || '').toLowerCase().includes(lq))
            : facts.find((f) => f.id === stState.selectedFactId) || facts[0];
          if (target) {
            stLoadFactIntoDraft(target);
            cyHandle.focusNode(target.id, 1.15);
          }
        });
        zoomOutBtn.addEventListener('click', () => {
          const next = cyHandle.setZoom((stState.graphZoom || 1) - 0.2);
          zoomReadout.textContent = `${Math.round(next * 100)}%`;
        });
        zoomInBtn.addEventListener('click', () => {
          const next = cyHandle.setZoom((stState.graphZoom || 1) + 0.2);
          zoomReadout.textContent = `${Math.round(next * 100)}%`;
        });
        fitBtn.addEventListener('click', () => {
          const next = cyHandle.fit();
          zoomReadout.textContent = `${Math.round(next * 100)}%`;
        });
        svgWrap.append(cyHost);
        card.append(svgWrap);
        syncInspectorEntrySubjects(store.getState());
      }
    }
    if (!svgWrap.firstChild) {
    const svg = stSvgEl('svg', {
      id: 'ss-st-svg',
      class: 'ss-st-svg',
      viewBox: stFormatViewBox(layout, stState.graphZoom, stState.graphPanX, stState.graphPanY),
      role: 'img',
      'aria-label': '故事因果星图',
    });

    const applyView = () => {
      svg.setAttribute('viewBox', stFormatViewBox(layout, stState.graphZoom, stState.graphPanX, stState.graphPanY));
      zoomReadout.textContent = `${Math.round((stState.graphZoom || 1) * 100)}%`;
    };
    const focusOnFact = (fid) => {
      const p = layout.pos.get(fid);
      if (!p) return;
      stState.selectedFactId = fid;
      stState.graphZoom = Math.max(1.15, stState.graphZoom || 1);
      stState.graphPanX = layout.width / 2 - p.cx;
      stState.graphPanY = layout.height / 2 - p.cy;
      const fact = facts.find((x) => x.id === fid);
      if (fact) stLoadFactIntoDraft(fact);
      rerenderSt();
    };

    searchIn.addEventListener('input', () => {
      stState.graphSearch = searchIn.value;
      const lq = stState.graphSearch.trim().toLowerCase();
      let cnt = 0;
      svg.querySelectorAll('[data-graph-node-id]').forEach((g) => {
        const fid = g.getAttribute('data-graph-node-id');
        const fact = facts.find((x) => x.id === fid);
        const hit = !lq || String(fid).toLowerCase().includes(lq)
          || String(fact?.fact || '').toLowerCase().includes(lq)
          || String(fact?.visibility || '').toLowerCase().includes(lq);
        g.classList.toggle('is-dim', !hit);
        g.classList.toggle('is-match', Boolean(lq && hit));
        if (hit) cnt += 1;
      });
      legend.textContent = `节点 ${facts.length} · 因果边 ${links.length}${lq ? ` · 匹配 ${cnt}` : ''}`;
    });
    focusBtn.addEventListener('click', () => {
      const lq = String(stState.graphSearch || '').trim().toLowerCase();
      const target = lq
        ? facts.find((f) => String(f.id).toLowerCase().includes(lq) || String(f.fact || '').toLowerCase().includes(lq))
        : facts.find((f) => f.id === stState.selectedFactId) || facts[0];
      if (target) focusOnFact(target.id);
    });
    zoomOutBtn.addEventListener('click', () => {
      stState.graphZoom = Math.max(0.4, Math.round(((stState.graphZoom || 1) - 0.2) * 100) / 100);
      applyView();
    });
    zoomInBtn.addEventListener('click', () => {
      stState.graphZoom = Math.min(2.6, Math.round(((stState.graphZoom || 1) + 0.2) * 100) / 100);
      applyView();
    });
    fitBtn.addEventListener('click', () => {
      stState.graphZoom = 1;
      stState.graphPanX = 0;
      stState.graphPanY = 0;
      applyView();
    });

    // Pointer drag pan on background SVG
    let drag = null;
    let reconnectDrag = null;
    const svgViewBoxParams = () => {
      const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      return {
        vx: Number.isFinite(vb[0]) ? vb[0] : 0,
        vy: Number.isFinite(vb[1]) ? vb[1] : 0,
        vw: Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : layout.width,
        vh: Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : layout.height,
      };
    };
    const svgClientToPoint = (clientX, clientY) => {
      if (typeof svg.createSVGPoint === 'function' && typeof svg.getScreenCTM === 'function') {
        const ctm = svg.getScreenCTM();
        if (ctm && typeof ctm.inverse === 'function') {
          try {
            const pt = svg.createSVGPoint();
            pt.x = clientX;
            pt.y = clientY;
            const mapped = pt.matrixTransform(ctm.inverse());
            if (Number.isFinite(mapped.x) && Number.isFinite(mapped.y)) {
              return { x: mapped.x, y: mapped.y };
            }
          } catch {}
        }
      }
      // Fallback preserving SVG preserveAspectRatio letterboxing / slicing when CTM is unavailable
      const rect = svg.getBoundingClientRect();
      const rw = Math.max(1, rect.width);
      const rh = Math.max(1, rect.height);
      const { vx, vy, vw, vh } = svgViewBoxParams();
      const parRaw = (svg.getAttribute('preserveAspectRatio') || 'xMidYMid meet').trim().split(/\s+/);
      const align = parRaw[0] === 'defer' ? (parRaw[1] || 'xMidYMid') : (parRaw[0] || 'xMidYMid');
      const meetOrSlice = parRaw[0] === 'defer' ? (parRaw[2] || 'meet') : (parRaw[1] || 'meet');
      if (align === 'none') {
        return {
          x: vx + ((clientX - rect.left) / rw) * vw,
          y: vy + ((clientY - rect.top) / rh) * vh,
        };
      }
      const scale = meetOrSlice === 'slice' ? Math.max(rw / vw, rh / vh) : Math.min(rw / vw, rh / vh);
      const safeScale = scale > 0 ? scale : 1;
      const drawnW = vw * safeScale;
      const drawnH = vh * safeScale;
      let offsetX = (rw - drawnW) / 2;
      if (align.startsWith('xMin')) offsetX = 0;
      else if (align.startsWith('xMax')) offsetX = rw - drawnW;
      let offsetY = (rh - drawnH) / 2;
      if (align.includes('YMin')) offsetY = 0;
      else if (align.includes('YMax')) offsetY = rh - drawnH;
      return {
        x: vx + (clientX - rect.left - offsetX) / safeScale,
        y: vy + (clientY - rect.top - offsetY) / safeScale,
      };
    };
    const findNodeAtSvgPoint = (pt, excludeId) => {
      for (const f of facts) {
        if (f.id === excludeId) continue;
        const p = layout.pos.get(f.id);
        if (!p) continue;
        if (pt.x >= p.x - 10 && pt.x <= p.x + ST_NODE_W + 10 && pt.y >= p.y - 10 && pt.y <= p.y + ST_NODE_H + 10) {
          return f.id;
        }
      }
      return '';
    };
    const clearReconnectPreview = () => {
      svg.classList.remove('is-reconnecting');
      svg.querySelector('.ss-st-reconnect-preview')?.remove();
      svg.querySelectorAll('.ss-st-node.is-drop-target').forEach((n) => n.classList.remove('is-drop-target'));
    };
    svg.addEventListener('pointerdown', (e) => {
      if (e.target.closest('[data-graph-node-id]') || e.target.closest('[data-graph-edge-id]') || e.target.closest('[data-graph-reconnect-end]')) return;
      drag = { x: e.clientX, y: e.clientY, px: stState.graphPanX, py: stState.graphPanY };
      svg.classList.add('is-panning');
      try { svg.setPointerCapture(e.pointerId); } catch {}
    });
    svg.addEventListener('pointermove', (e) => {
      if (reconnectDrag) {
        const pt = svgClientToPoint(e.clientX, e.clientY);
        const fixedId = reconnectDrag.end === 'from' ? reconnectDrag.link.to : reconnectDrag.link.from;
        const hitId = findNodeAtSvgPoint(pt, fixedId);
        reconnectDrag.targetId = hitId;
        svg.querySelectorAll('.ss-st-node.is-drop-target').forEach((n) => n.classList.remove('is-drop-target'));
        if (hitId) {
          svg.querySelector(`[data-graph-node-id="${hitId}"]`)?.classList.add('is-drop-target');
        }
        const x1 = reconnectDrag.end === 'from' ? pt.x : reconnectDrag.anchor.x;
        const y1 = reconnectDrag.end === 'from' ? pt.y : reconnectDrag.anchor.y;
        const x2 = reconnectDrag.end === 'to' ? pt.x : reconnectDrag.anchor.x;
        const y2 = reconnectDrag.end === 'to' ? pt.y : reconnectDrag.anchor.y;
        let pv = svg.querySelector('.ss-st-reconnect-preview');
        if (!pv) {
          pv = stSvgEl('line', { class: 'ss-st-reconnect-preview' });
          svg.append(pv);
        }
        pv.setAttribute('x1', String(x1));
        pv.setAttribute('y1', String(y1));
        pv.setAttribute('x2', String(x2));
        pv.setAttribute('y2', String(y2));
        return;
      }
      if (!drag) return;
      const p0 = svgClientToPoint(drag.x, drag.y);
      const p1 = svgClientToPoint(e.clientX, e.clientY);
      stState.graphPanX = drag.px + (p1.x - p0.x);
      stState.graphPanY = drag.py + (p1.y - p0.y);
      applyView();
    });
    const endDrag = () => {
      if (reconnectDrag) {
        const { link, end, targetId } = reconnectDrag;
        reconnectDrag = null;
        clearReconnectPreview();
        if (targetId && targetId !== (end === 'from' ? link.from : link.to)) {
          stPreviewLinkReconnect(link, end, targetId, rerenderSt);
        }
        return;
      }
      drag = null;
      svg.classList.remove('is-panning');
    };
    const cancelDrag = () => {
      reconnectDrag = null;
      clearReconnectPreview();
      drag = null;
      svg.classList.remove('is-panning');
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', cancelDrag);

    // Defs for arrow markers per causal kind
    const defs = stSvgEl('defs');
    for (const [kind, color] of Object.entries(ST_LINK_COLORS)) {
      const m = stSvgEl('marker', {
        id: `st-arrow-${kind}`,
        viewBox: '0 0 10 10',
        refX: 9,
        refY: 5,
        markerWidth: 7,
        markerHeight: 7,
        orient: 'auto-start-reverse',
      });
      m.append(stSvgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: color }));
      defs.append(m);
    }
    svg.append(defs);

    const edgeLayer = stSvgEl('g', { class: 'ss-st-edges' });
    const nodeLayer = stSvgEl('g', { class: 'ss-st-nodes' });
    const handleLayer = stSvgEl('g', { class: 'ss-st-handles' });

    links.forEach((l, idx) => {
      const from = layout.pos.get(l.from);
      const to = layout.pos.get(l.to);
      if (!from || !to) return;
      const isSelected = stState.selectedLinkId === l.id;
      const geom = stEdgeGeometry(from, to, idx);
      const { x1, y1, x2, y2, d, midX, midY } = geom;
      const color = ST_LINK_COLORS[l.kind] || '#1d5b7a';
      const kindZh = stLinkLabel(l.kind);
      const fromShort = stFactLabelById(facts, l.from, 10);
      const toShort = stFactLabelById(facts, l.to, 10);
      const dim = Boolean(q && !matchIds.has(l.from) && !matchIds.has(l.to));
      const eg = stSvgEl('g', {
        class: `ss-st-edge${isSelected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}${invertedSet.has(l.id) ? ' is-inverted' : ''}${isAuthor && temporalSet.has(l.id) ? ' is-temporal-reversed' : ''}`,
        'data-graph-edge-id': l.id,
        'data-graph-edge-kind': l.kind,
        tabindex: '0',
        role: 'button',
        'aria-label': `因果边：${fromShort} ${kindZh} ${toShort}${isAuthor && temporalSet.has(l.id) ? '（时间倒置告警）' : ''}`,
      });
      eg.append(
        stSvgEl('path', { d, class: 'ss-st-edge-hit' }),
        stSvgEl('path', {
          d,
          class: 'ss-st-edge-line',
          stroke: color,
          'stroke-dasharray': invertedSet.has(l.id) || l.visibility !== 'public' ? '6 4' : null,
          'marker-end': `url(#st-arrow-${ST_LINK_COLORS[l.kind] ? l.kind : 'causes'})`,
        }),
        stSvgEl('rect', { x: midX - 20, y: midY - 10, width: 40, height: 16, rx: 4, class: 'ss-st-edge-pill' }),
      );
      const lbl = stSvgEl('text', { x: midX, y: midY + 2, 'text-anchor': 'middle', class: 'ss-st-edge-label', fill: '#1f2933' });
      lbl.textContent = kindZh;
      eg.append(lbl);
      const onSelectEdge = (e) => {
        e.stopPropagation();
        stLoadLinkIntoDraft(l);
        rerenderSt();
      };
      eg.addEventListener('click', onSelectEdge);
      eg.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectEdge(e); }
      });
      edgeLayer.append(eg);

      if (isSelected && isAuthor && !disabledProvider) {
        const makeHandle = (end, hx, hy, anchorX, anchorY) => {
          const isFrom = end === 'from';
          const hg = stSvgEl('g', {
            class: `ss-st-reconnect-handle is-${end}`,
            'data-graph-reconnect-end': end,
            'data-graph-reconnect-link': l.id,
            tabindex: '0',
            role: 'button',
            'aria-label': isFrom
              ? `拖动或按回车改接因果起点（当前：${fromShort}）`
              : `拖动或按回车改接因果终点（当前：${toShort}）`,
          });
          const title = stSvgEl('title');
          title.textContent = isFrom ? '拖动到其他节点以改接起点（上游原因）' : '拖动到其他节点以改接终点（下游结果）';
          hg.append(
            title,
            stSvgEl('circle', { cx: hx, cy: hy, r: 14, class: 'ss-st-reconnect-hit' }),
            stSvgEl('circle', { cx: hx, cy: hy, r: 6.5, class: 'ss-st-reconnect-dot', stroke: color }),
          );
          hg.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
            e.preventDefault();
            reconnectDrag = { link: l, end, anchor: { x: anchorX, y: anchorY }, targetId: '' };
            svg.classList.add('is-reconnecting');
            try { svg.setPointerCapture(e.pointerId); } catch {}
          });
          hg.addEventListener('click', (e) => {
            e.stopPropagation();
          });
          hg.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              document.getElementById(isFrom ? 'ss-st-reconnect-from' : 'ss-st-reconnect-to')?.focus();
            }
          });
          handleLayer.append(hg);
        };
        makeHandle('from', x1, y1, x2, y2);
        makeHandle('to', x2, y2, x1, y1);
      }
    });

    facts.forEach((f) => {
      const p = layout.pos.get(f.id);
      if (!p) return;
      const isSelected = stState.selectedFactId === f.id;
      const isCycle = cycleSet.has(f.id);
      const hit = matchIds.has(f.id);
      const visLabel = f.visibility === 'public' ? '公开' : (f.visibility === 'restricted' ? '受限' : '私密');
      const ord = orderMap.get(f.id);
      const badgeLabel = `拍${f.tick} · ${visLabel}`;
      const badgeUnits = [...badgeLabel].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
      const headMaxUnits = Math.max(4.4, Math.min(7.6, 12.2 - badgeUnits));
      const conceptTitle = stFactTitle(f, headMaxUnits);
      const snippet = stClipDisplayUnits(f.fact, 12.2);
      const sourceText = isCycle ? '⚠ 因果环路' : stSourceLabel(f.source?.type);
      const ng = stSvgEl('g', {
        class: `ss-st-node vis-${f.visibility}${isSelected ? ' is-selected' : ''}${isCycle ? ' is-cycle' : ''}${q ? (hit ? ' is-match' : ' is-dim') : ''}`,
        transform: `translate(${p.x}, ${p.y})`,
        'data-graph-node-id': f.id,
        tabindex: '0',
        role: 'button',
        'aria-pressed': String(isSelected),
        'aria-label': `事实节点 ${f.id}：${conceptTitle} 拍${f.tick} ${visLabel}`,
      });
      const titleEl = stSvgEl('title');
      titleEl.textContent = `拍${f.tick} · ${visLabel}：${f.fact || ''}（引用 ${f.id}）`;
      ng.append(titleEl, stSvgEl('rect', { width: ST_NODE_W, height: ST_NODE_H, rx: 9, class: 'ss-st-node-bg' }));
      const headTxt = stSvgEl('text', { x: 10, y: 19, class: 'ss-st-node-id' });
      headTxt.textContent = conceptTitle;
      const badgeTxt = stSvgEl('text', { x: ST_NODE_W - 10, y: 19, 'text-anchor': 'end', class: 'ss-st-node-badge' });
      badgeTxt.textContent = badgeLabel;
      const bodyTxt = stSvgEl('text', { x: 10, y: 42, class: 'ss-st-node-text' });
      bodyTxt.textContent = snippet;
      const subTxt = stSvgEl('text', { x: 10, y: 58, class: 'ss-st-node-sub' });
      subTxt.textContent = `${sourceText}${ord ? ` · 序#${ord}` : ''}`;
      ng.append(headTxt, badgeTxt, bodyTxt, subTxt);
      const onSelectNode = (e) => {
        e.stopPropagation();
        stLoadFactIntoDraft(f);
        rerenderSt();
      };
      ng.addEventListener('click', onSelectNode);
      ng.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectNode(e); }
      });
      nodeLayer.append(ng);
    });

    svg.append(edgeLayer, nodeLayer, handleLayer);
    svgWrap.append(svg);
    card.append(svgWrap);
    }

    if (stState.selectedLinkId) {
      const selLink = links.find((l) => l.id === stState.selectedLinkId);
      if (selLink) {
        const bar = el('div', { class: 'ss-st-selection-bar', id: 'ss-st-selected-link-bar' });
        bar.append(
          el('span', {}, `已选连线：${stFactShortLabel(facts, selLink.from)} —${stLinkLabel(selLink.kind)}→ ${stFactShortLabel(facts, selLink.to)}${selLink.note ? `（${selLink.note}）` : ''}${invertedSet.has(selLink.id) ? ' · 倒叙揭示' : ''}${isAuthor && temporalSet.has(selLink.id) ? ' · ⚠ 因果时间倒置' : ''}`),
        );
        if (isAuthor && !disabledProvider) {
          const recWrap = el('div', { class: 'ss-st-reconnect-controls', id: 'ss-st-reconnect-controls' });
          const buildEndSelect = (id, end, currentId, excludedId, labelText) => {
            const sel = el('select', {
              class: 'ss-select ss-st-reconnect-select',
              id,
              'aria-label': labelText,
            });
            for (const f of facts) {
              const opt = new Option(stFactOptionLabel(f, 16), f.id);
              opt.disabled = f.id === excludedId;
              opt.title = `${f.id}：${f.fact || ''}`;
              sel.append(opt);
            }
            sel.value = currentId;
            sel.addEventListener('change', () => {
              stPreviewLinkReconnect(selLink, end, sel.value, rerenderSt);
            });
            return sel;
          };
          const fromRec = buildEndSelect('ss-st-reconnect-from', 'from', selLink.from, selLink.to, '改接因果起点');
          const toRec = buildEndSelect('ss-st-reconnect-to', 'to', selLink.to, selLink.from, '改接因果终点');
          const delBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-edge-delete' }, '预演移除此边');
          delBtn.addEventListener('click', async () => {
            await stPreview({ op: 'delete_causal_link', id: selLink.id });
            rerenderSt();
          });
          recWrap.append(
            el('label', { class: 'ss-st-reconnect-field', for: 'ss-st-reconnect-from' }, '改接起点'),
            fromRec,
            el('label', { class: 'ss-st-reconnect-field', for: 'ss-st-reconnect-to' }, '改接终点'),
            toRec,
          );
          bar.append(recWrap, delBtn);
        }
        bar.append(stMakeTechDetails('技术标识', [
          ['连线 ID', selLink.id],
          ['起点 ID', selLink.from],
          ['终点 ID', selLink.to],
          ['关系标识', selLink.kind],
        ]));
        card.append(bar);
      }
    } else if (stState.selectedFactId) {
      const selFact = facts.find((f) => f.id === stState.selectedFactId);
      if (selFact) {
        const inLinks = links.filter((l) => l.to === selFact.id);
        const outLinks = links.filter((l) => l.from === selFact.id);
        const bar = el('div', { class: 'ss-st-selection-bar', id: 'ss-st-selected-node-bar' });
        bar.append(
          el('span', {}, `已选节点：${stFactShortLabel(facts, selFact.id, 18)}（呈现序#${orderMap.get(selFact.id) || '—'} · 入边${inLinks.length} / 出边${outLinks.length}）`),
        );
        if (isAuthor && !disabledProvider) {
          const linkFromBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-use-as-from' }, '设为连线起点');
          const linkToBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-use-as-to' }, '设为连线终点');
          linkFromBtn.addEventListener('click', () => { stState.linkDraft.from = selFact.id; stState.linkDraft.id = ''; rerenderSt(); });
          linkToBtn.addEventListener('click', () => { stState.linkDraft.to = selFact.id; stState.linkDraft.id = ''; rerenderSt(); });
          bar.append(linkFromBtn, linkToBtn);
        }
        bar.append(stMakeTechDetails('技术标识', [
          ['节点 ID', selFact.id],
          ['拍号', selFact.tick ?? 0],
        ]));
        card.append(bar);
      }
    }
    return card;
  }

  function renderStoryWorkbenchCard(parent, st) {
    const res = stState.resolved;
    const view = res?.view;
    const prov = stState.provider?.provider;
    const isAuthor = stState.observer === 'author';
    const disabledProvider = prov?.enabled === false;
    const wrap = el('section', {
      class: `ss-wp-shell ss-st-shell ${isAuthor ? 'is-mode-author' : 'is-mode-viewer'}`,
      id: 'ss-st-workbench',
      'data-st-mode': isAuthor ? 'author' : 'viewer',
      'aria-label': '故事过程与动机工作台',
    });
    const rerenderSt = () => {
      const old = document.getElementById('ss-st-workbench');
      if (old && old.parentNode) old.replaceWith(renderStoryWorkbenchCard(null, store.getState()));
    };

    const head = el('div', { class: 'ss-wp-head ss-st-head' });
    const title = el('div', { class: 'ss-wp-title' });
    const viewPill = el('span', {
      class: `ss-pill ss-st-mode-pill ${isAuthor ? 'is-author' : 'is-viewer'}`,
      id: 'ss-st-mode-badge',
    }, isAuthor ? '作者编辑视图' : '只读预览视图');
    const titleRow = el('div', { class: 'ss-st-title-row' });
    titleRow.append(el('strong', {}, '故事过程与动机'), viewPill);
    title.append(
      titleRow,
      el('small', {}, `编排 ${stSyuzhetLabel(view?.syuzhetMode)} · ${view?.standaloneMode ? '独立手写' : '联动推演'} · ${isAuthor ? '可预览并保存改动' : `仅查看「${stState.observer === 'player' ? '玩家' : stState.observer}」可见内容`}`),
    );
    const nav = el('div', { class: 'ss-row ss-wp-nav ss-st-nav' });
    const obsSel = el('select', { class: 'ss-select', id: 'ss-st-observer', 'aria-label': '知识过滤视角' });
    obsSel.append(
      new Option('作者视角（全量事实与暗线）', 'author'),
      new Option('玩家视角（仅公开）', 'player'),
      new Option('琴（受限）', 'jean'),
      new Option('迪卢克（受限）', 'diluc'),
      new Option('温迪（受限）', 'venti'),
    );
    obsSel.value = stState.observer;
    obsSel.addEventListener('change', async () => {
      stState.observer = obsSel.value;
      stState.plan = null;
      await stLoad(stState.observer, { force: true });
      rerenderSt();
    });
    const standaloneBtn = el('button', { type: 'button', class: `ss-btn${view?.standaloneMode ? ' primary' : ''}`, id: 'ss-st-standalone-toggle' },
      view?.standaloneMode ? '独立手写模式：开' : '切为独立手写模式');
    standaloneBtn.disabled = !isAuthor || disabledProvider;
    standaloneBtn.addEventListener('click', async () => {
      await stPreview({ op: 'set_standalone_mode', enabled: !view?.standaloneMode });
      rerenderSt();
    });
    const retBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-goto-director' }, '前往演出制作 ↗');
    retBtn.addEventListener('click', () => {
      const q = new URLSearchParams(location.search);
      const workId = q.get('workId') || '';
      const rawRet = q.get('returnTo') || '';
      const isSafe = typeof rawRet === 'string' && rawRet.startsWith('/') && !rawRet.startsWith('//') && !rawRet.startsWith('/\\') && !/[\r\n]/.test(rawRet);
      if (isSafe && rawRet.startsWith('/director')) {
        location.href = rawRet;
        return;
      }
      const next = new URLSearchParams();
      if (workId) next.set('workId', workId);
      next.set('returnTo', '/?studioCat=story_process');
      location.href = `/director?${next.toString()}`;
    });
    nav.append(obsSel, standaloneBtn, retBtn);
    head.append(title, nav);
    wrap.append(head);

    if (!isAuthor) {
      wrap.append(el('div', { class: 'ss-note ss-st-viewer-banner', id: 'ss-st-viewer-banner' },
        `当前为「${stState.observer === 'player' ? '玩家' : stState.observer}」只读预览：已隐藏不可见事实与暗线，编辑与保存已锁定。`));
    }

    const termsDet = stMakeTechDetails('术语与引擎', [
      ['Fabula / Syuzhet', `故事事实层与叙事呈现顺序分离（当前编排键：${view?.syuzhetMode || '—'}）`],
      ['故事修订', res?.storyRev || '—'],
      ['提供者', `${prov?.providerId || 'studio.story'} · v${prov?.version || '1.0.0'}`],
      ['引擎状态', disabledProvider ? '已停用' : '正常'],
      ['历史快照', String(res?.historyCount ?? 0)],
      ['权威源', 'story_process_state（先预演不写回，确认只结算一次）'],
    ]);
    termsDet.id = 'ss-st-terms-details';
    const provBtns = el('div', { class: 'ss-row ss-st-prov-actions' });
    const bDis = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-prov-disable' }, '停用提供者');
    const bRep = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-prov-replace' }, '替换(v2不兼容)');
    const bRec = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-prov-recover' }, '恢复内置');
    const bUndo = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-undo-preview' }, '预演撤销');
    bUndo.disabled = !isAuthor || !res?.canUndo || disabledProvider;
    bDis.addEventListener('click', async () => { await wpFetch('POST', '/api/story-process/provider', { op: 'disable' }); await stLoad(stState.observer, { force: true }); rerenderSt(); });
    bRep.addEventListener('click', async () => { await wpFetch('POST', '/api/story-process/provider', { op: 'replace', providerId: 'studio.story.alt', version: '2.0.0' }); await stLoad(stState.observer, { force: true }); rerenderSt(); });
    bRec.addEventListener('click', async () => { await wpFetch('POST', '/api/story-process/provider', { op: 'recover' }); await stLoad(stState.observer, { force: true }); rerenderSt(); });
    bUndo.addEventListener('click', async () => { await stPreview({ op: 'undo' }); rerenderSt(); });
    provBtns.append(bDis, bRep, bRec, bUndo);
    const statusBar = el('div', { class: `ss-note ss-st-status-bar${disabledProvider ? ' high' : ''}`, id: 'ss-st-provider' });
    const statusSummary = el('div', { class: 'ss-st-status-summary' },
      `当前状态：${disabledProvider ? '故事引擎已停用（可点「恢复内置」）' : '故事引擎正常'} · 可撤销快照 ${res?.historyCount ?? 0} 份`);
    termsDet.append(provBtns);
    statusBar.append(statusSummary, termsDet);
    if (isAuthor || disabledProvider) {
      const quickUndo = el('div', { class: 'ss-row ss-st-quick-actions' });
      const bUndoTop = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-undo-quick' }, '预演撤销');
      bUndoTop.disabled = !isAuthor || !res?.canUndo || disabledProvider;
      bUndoTop.addEventListener('click', async () => { await stPreview({ op: 'undo' }); rerenderSt(); });
      if (disabledProvider) {
        const bRecTop = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-st-recover-quick' }, '恢复内置');
        bRecTop.addEventListener('click', async () => { await wpFetch('POST', '/api/story-process/provider', { op: 'recover' }); await stLoad(stState.observer, { force: true }); rerenderSt(); });
        quickUndo.append(bRecTop);
      }
      quickUndo.append(bUndoTop);
      statusBar.append(quickUndo);
    }
    wrap.append(statusBar);

    if (stState.loading && !view) {
      wrap.append(el('div', {
        class: 'ss-note ss-st-loading',
        id: 'ss-st-loading',
        role: 'status',
      }, '正在读取故事图谱与因果连线…'));
    }

    if (stState.error) {
      const errBanner = el('div', {
        class: 'ss-note high ss-st-error-banner',
        id: 'ss-st-error',
        role: 'alert',
        style: 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;',
      });
      errBanner.append(el('span', { id: 'ss-st-error-text' }, stState.error));
      const retryBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-retry' }, stState.loading ? '重试中…' : '重试');
      retryBtn.disabled = Boolean(stState.loading);
      retryBtn.addEventListener('click', () => {
        stLoad(stState.observer, { force: true }).finally(() => rerenderSt());
        rerenderSt();
      });
      errBanner.append(retryBtn);
      wrap.append(errBanner);
    }

    if (isAuthor) {
      const temporalWarnings = (res?.audit?.warnings || []).filter((w) => w?.code === 'CAUSAL_TIME_REVERSED');
      if (temporalWarnings.length > 0) {
        const twBox = el('div', { class: 'ss-note ss-heading-warn', id: 'ss-st-temporal-warnings', role: 'alert' });
        twBox.append(el('strong', {}, `⚠ 因果时间倒置告警（${temporalWarnings.length}）`));
        const twList = el('ul', { class: 'ss-wp-list' });
        for (const w of temporalWarnings) {
          const item = el('li', { 'data-st-temporal-link': w.linkId || '', 'data-st-warning-code': w.code }, w.msg || `${w.from} → ${w.to}`);
          twList.append(item);
        }
        twBox.append(twList);
        wrap.append(twBox);
      }
    }

    if (view) {
      if ((view.fabula || []).length === 0 && (view.causalLinks || []).length === 0) {
        const emptyGraph = el('div', { class: 'ss-note ss-st-empty', id: 'ss-st-graph-empty', role: 'status' });
        emptyGraph.append(
          el('strong', {}, '当前视角下暂无可显示的故事节点。'),
          el('span', {}, isAuthor ? ' 可在下方新增第一条故事事实，或采纳公开活动/生活事件。' : ' 该角色暂未获知公开事实，可切换视角查看。'),
        );
        wrap.append(emptyGraph);
      } else {
        wrap.append(stRenderSvgGraph(view, res, isAuthor, disabledProvider, rerenderSt));
      }
    } else if (!stState.loading && !stState.error) {
      const unavail = el('div', {
        class: 'ss-note ss-st-empty',
        id: 'ss-st-graph-unavailable',
        role: 'status',
        style: 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;',
      });
      unavail.append(el('span', {}, '故事图谱暂未加载。草稿与当前编辑上下文已保留。'));
      const loadBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-retry' }, '加载故事图谱');
      loadBtn.addEventListener('click', () => {
        stLoad(stState.observer, { force: true }).finally(() => rerenderSt());
        rerenderSt();
      });
      unavail.append(loadBtn);
      wrap.append(unavail);
    }

    const body = el('div', { class: 'ss-wp-grid' });
    const leftPane = el('div', { class: 'ss-wp-pane' });
    const rightPane = el('div', { class: 'ss-wp-pane' });

    // Left: Fabula facts + Causal links distinct from Presentation order
    const factBox = el('div', { class: 'ss-wp-facts', id: 'ss-st-facts-box' });
    factBox.append(el('strong', {}, `故事事实（可见 ${view?.fabula?.length || 0} / 隐藏 ${view?.hiddenFactCount || 0}）`));
    const fList = el('ul', { class: 'ss-wp-list' });
    for (const f of view?.fabula || []) {
      const li = el('li', { 'data-st-fact-id': f.id, class: 'ss-st-list-item' });
      const tag = f.visibility === 'public' ? '公开' : (f.visibility === 'restricted' ? '受限' : '作者私密');
      const srcTag = f?.source?.type && f.source.type !== 'author_hand' ? ` · 来源:${stSourceLabel(f.source.type)}` : '';
      li.append(el('span', { title: `引用 ${f.id}${f?.source?.id ? ` · ${f.source.id}` : ''}` }, `[拍${f.tick} · ${tag}${srcTag}] ${f.fact} `));
      if (isAuthor) {
        const pickBtn = el('button', { type: 'button', class: 'ss-btn ss-st-inline-btn' }, '编辑');
        pickBtn.addEventListener('click', () => {
          stLoadFactIntoDraft(f);
          rerenderSt();
        });
        li.append(pickBtn);
      }
      fList.append(li);
    }
    factBox.append(fList);
    leftPane.append(factBox);

    const activityCandidates = Array.isArray(res?.activityCandidates) ? res.activityCandidates : [];
    const candBox = el('div', { class: 'ss-wp-facts', id: 'ss-st-activity-candidates-box' });
    candBox.append(el('strong', {}, `公开活动事件候选（${activityCandidates.length}）`));
    if (!activityCandidates.length) {
      candBox.append(el('div', { class: 'ss-wp-meta', id: 'ss-st-activity-candidates-empty' }, '暂无可采纳的公开活动事件，仍可继续手动独立创作。'));
    } else {
      const cList = el('ul', { class: 'ss-wp-list', id: 'ss-st-activity-candidates-list' });
      for (const c of activityCandidates) {
        const li = el('li', {
          'data-st-activity-event': c.sourceKey || `${c.eventId}@${c.version}`,
          class: 'ss-st-list-item',
        });
        const visTag = c.visibility === 'public' && c.sceneVisibility === 'public' ? '公开' : '不可公开';
        const statusTag = c.alreadyAdopted ? '已采纳' : (c.adoptable ? '可预演采纳' : (c.blockReason || '不可采纳'));
        const labelText = `[拍${c.tick ?? 0} · ${visTag} · ${statusTag}] ${c.factText || c.summary || c.title}`;
        li.append(el('span', { title: `${c.eventId}@${c.version}` }, `${labelText} `));
        if (isAuthor && !disabledProvider) {
          const adoptBtn = el('button', {
            type: 'button',
            class: 'ss-btn ss-st-inline-btn',
            'data-st-adopt-event': c.sourceKey || `${c.eventId}@${c.version}`,
          }, c.alreadyAdopted ? '已采纳' : '预演采纳');
          adoptBtn.disabled = !c.adoptable;
          adoptBtn.addEventListener('click', async () => {
            await stPreview({
              op: 'adopt_activity_event',
              eventId: c.eventId,
              version: c.version,
            });
            rerenderSt();
          });
          li.append(adoptBtn);
        }
        cList.append(li);
      }
      candBox.append(cList);
    }

    const lifeCandidates = Array.isArray(res?.lifeCandidates) ? res.lifeCandidates : [];
    const lifeActors = Array.isArray(res?.lifeActors) ? res.lifeActors : [];
    const lifeSection = el('div', { id: 'ss-st-life-candidates-section' });
    lifeSection.append(el('strong', {}, `公开生活事件候选（${lifeCandidates.length}）`));
    const lifeActorSelect = el('select', {
      class: 'ss-select',
      id: 'ss-st-life-actor-select',
      'aria-label': '选择绑定角色查看公开生活事件',
      style: 'max-width:100%',
    });
    lifeActorSelect.append(el('option', { value: '' }, '请选择绑定角色…'));
    for (const a of lifeActors) {
      lifeActorSelect.append(el(
        'option',
        { value: a.id },
        `${a.name || a.id}（${a.branch || '默认分支'} · ${a.timelineCount || 0} 条）`,
      ));
    }
    lifeActorSelect.value = lifeActors.some((a) => a.id === stState.actorId) ? stState.actorId : '';
    lifeActorSelect.addEventListener('change', async () => {
      stState.actorId = lifeActorSelect.value;
      stState.plan = null;
      await stLoad(stState.observer);
      rerenderSt();
    });
    lifeSection.append(lifeActorSelect);
    if (!stState.actorId) {
      lifeSection.append(el('div', { class: 'ss-wp-meta', id: 'ss-st-life-candidates-hint' }, '选择明确绑定的角色后，仅显示其当前分支下的公开生活事件（私密与非该角色事件自动隐藏）。'));
    } else if (!lifeCandidates.length) {
      lifeSection.append(el('div', { class: 'ss-wp-meta', id: 'ss-st-life-candidates-empty' }, '当前角色与分支下暂无可采纳的公开生活事件，仍可独立创作。'));
    } else {
      const lifeList = el('ul', { class: 'ss-wp-list', id: 'ss-st-life-candidates-list' });
      for (const c of lifeCandidates) {
        const li = el('li', {
          'data-st-life-event': c.sourceKey,
          class: 'ss-st-list-item',
        });
        const lifeStatusTag = c.alreadyAdopted ? '已采纳' : (c.adoptable ? '可预演采纳' : '只读');
        const lifeLabelText = `[拍${c.tick ?? 0} · 公开 · ${c.branch || '默认'} · ${lifeStatusTag}] ${c.factText || c.summary || c.title}`;
        li.append(el('span', { title: `${c.actorId} · ${c.eventId}@${c.sourceRev} · ${c.branch}` }, `${lifeLabelText} `));
        if (isAuthor && !disabledProvider) {
          const adoptLifeBtn = el('button', {
            type: 'button',
            class: 'ss-btn ss-st-inline-btn',
            'data-st-adopt-life-event': c.sourceKey,
          }, c.alreadyAdopted ? '已采纳' : '预演采纳');
          adoptLifeBtn.disabled = !c.adoptable;
          adoptLifeBtn.addEventListener('click', async () => {
            await stPreview({
              op: 'adopt_life_event',
              actorId: c.actorId,
              eventId: c.eventId,
              sourceRev: c.sourceRev,
              branch: c.branch,
            });
            rerenderSt();
          });
          li.append(adoptLifeBtn);
        }
        lifeList.append(li);
      }
      lifeSection.append(lifeList);
    }
    candBox.append(lifeSection);
    leftPane.append(candBox);

    const linkBox = el('div', { class: 'ss-wp-facts', id: 'ss-st-links-box' });
    linkBox.append(el('strong', {}, `因果连线（独立于呈现顺序 · 可见 ${view?.causalLinks?.length || 0} / 隐藏 ${view?.hiddenLinkCount || 0}）`));
    const temporalByLink = new Map((isAuthor ? (res?.causalReport?.temporalAnomalies || []) : []).map((a) => [a.linkId, a]));
    const lList = el('ul', { class: 'ss-wp-list' });
    for (const l of view?.causalLinks || []) {
      const li = el('li', { 'data-st-link-id': l.id, class: 'ss-st-list-item' });
      const txt = `${stFactShortLabel(view?.fabula, l.from, 12)} —${stLinkLabel(l.kind)}（${stVisLabel(l.visibility)}）→ ${stFactShortLabel(view?.fabula, l.to, 12)}${l.note ? `（${l.note}）` : ''}`;
      li.append(el('span', { title: `${l.from} —[${l.kind} · ${l.visibility}]→ ${l.to}` }, txt));
      const tAnom = temporalByLink.get(l.id);
      if (tAnom) {
        li.append(el('span', { class: 'ss-heading-warn', 'data-st-warning-code': 'CAUSAL_TIME_REVERSED', title: tAnom.reason }, ` ⚠ 时间倒置（拍${tAnom.fromTick}→拍${tAnom.toTick}）`));
      }
      if (isAuthor && !disabledProvider) {
        const delBtn = el('button', { type: 'button', class: 'ss-btn ss-st-inline-btn' }, '移除');
        delBtn.addEventListener('click', async () => { await stPreview({ op: 'delete_causal_link', id: l.id }); rerenderSt(); });
        li.append(delBtn);
      }
      lList.append(li);
    }
    linkBox.append(lList);
    leftPane.append(linkBox);

    const presBox = el('div', { class: 'ss-wp-facts', id: 'ss-st-presentation-box' });
    const distinctTag = res?.causalReport?.causalDistinctFromPresentation ? '已与因果/时间顺序分离' : '当前与时间顺序一致';
    presBox.append(el('strong', {}, `呈现顺序（${distinctTag}）`));
    const pList = el('ol', { class: 'ss-wp-list' });
    const orderIds = view?.presentationOrder || [];
    orderIds.forEach((fid, idx) => {
      const fact = (view?.fabula || []).find((f) => f.id === fid);
      const li = el('li', { 'data-st-order-id': fid, class: 'ss-st-list-item' });
      const orderTxt = fact ? `拍${fact.tick ?? 0}：${(fact.fact || '').slice(0, 32)}` : '已隐藏或未加载事实';
      li.append(el('span', { title: `引用 ${fid}` }, `${orderTxt} `));
      if (isAuthor && !disabledProvider) {
        const upBtn = el('button', { type: 'button', class: 'ss-btn ss-st-inline-btn' }, '↑');
        upBtn.disabled = idx === 0;
        upBtn.setAttribute('aria-label', `上移呈现顺序：${orderTxt}`);
        upBtn.addEventListener('click', async () => {
          const nextOrder = [...orderIds];
          [nextOrder[idx - 1], nextOrder[idx]] = [nextOrder[idx], nextOrder[idx - 1]];
          await stPreview({ op: 'set_presentation_order', order: nextOrder });
          rerenderSt();
        });
        li.append(upBtn);
      }
      pList.append(li);
    });
    presBox.append(pList);
    leftPane.append(presBox);

    // Right: Editable Fact, Causal Link, Script Draft, Preview Plan, Confirmed Apply & Export to Director
    const fd = stState.factDraft;
    const factEditor = el('div', { class: 'ss-wp-facts', id: 'ss-st-fact-editor' });
    factEditor.append(el('strong', {}, '编辑/新增事实（先预演不写回）'));
    const fIdIn = el('input', { class: 'ss-input', id: 'ss-st-fact-id', value: fd.id, placeholder: '事实 ID（留空自动）' });
    const fTickIn = el('input', { class: 'ss-input', id: 'ss-st-fact-tick', type: 'number', value: fd.tick });
    const fVisSel = el('select', { class: 'ss-select', id: 'ss-st-fact-vis' });
    fVisSel.append(new Option('公开', 'public'), new Option('作者私密', 'author'), new Option('受限知情者', 'restricted'));
    fVisSel.value = fd.visibility;
    const fKnowIn = el('input', { class: 'ss-input', id: 'ss-st-fact-knowers', value: fd.knowers, placeholder: '知情者ID，逗号分隔如 jean,venti' });
    const fTextIn = el('textarea', { class: 'ss-input', id: 'ss-st-fact-text', rows: '2', placeholder: '输入事实内容…' });
    fTextIn.value = fd.fact;
    fIdIn.addEventListener('input', () => { fd.id = fIdIn.value; });
    fTickIn.addEventListener('input', () => { fd.tick = fTickIn.value; });
    fVisSel.addEventListener('change', () => { fd.visibility = fVisSel.value; });
    fKnowIn.addEventListener('input', () => { fd.knowers = fKnowIn.value; });
    fTextIn.addEventListener('input', () => { fd.fact = fTextIn.value; });
    const fPrevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-fact-preview' }, '预演事实改动');
    fPrevBtn.disabled = !isAuthor || disabledProvider;
    fPrevBtn.addEventListener('click', async () => {
      await stPreview({
        op: 'upsert_fact',
        id: fd.id.trim() || undefined,
        tick: Number(fd.tick) || 0,
        fact: fd.fact.trim(),
        visibility: fd.visibility,
        knowers: fd.knowers.split(/[,，]/).map((x) => x.trim()).filter(Boolean),
      });
      rerenderSt();
    });
    factEditor.append(
      el('label', { class: 'ss-field', for: 'ss-st-fact-id' }, '事实 ID'), fIdIn,
      el('label', { class: 'ss-field', for: 'ss-st-fact-tick' }, '拍号'), fTickIn,
      el('label', { class: 'ss-field', for: 'ss-st-fact-vis' }, '可见性'), fVisSel,
      el('label', { class: 'ss-field', for: 'ss-st-fact-knowers' }, '知情者（受限视角）'), fKnowIn,
      el('label', { class: 'ss-field', for: 'ss-st-fact-text' }, '事实正文'), fTextIn,
      fPrevBtn,
    );
    rightPane.append(factEditor);

    const ld = stState.linkDraft;
    const allFacts = view?.fabula || [];
    const linkEditor = el('div', { class: 'ss-wp-facts', id: 'ss-st-link-editor' });
    linkEditor.append(el('strong', {}, ld.id ? '编辑因果连线（不改动呈现顺序）' : '添加因果连线（不改动呈现顺序）'));
    const buildFactSelect = (id, currentVal, ariaLabel) => {
      const sel = el('select', { class: 'ss-select', id, 'aria-label': ariaLabel });
      if (!allFacts.length) {
        sel.append(new Option('暂无可选事实', ''));
      } else {
        sel.append(new Option('请选择事实…', ''));
        for (const f of allFacts) {
          const opt = new Option(stFactOptionLabel(f, 20), f.id);
          opt.title = `${f.id}：${f.fact || ''}`;
          sel.append(opt);
        }
      }
      if (currentVal && !allFacts.some((f) => f.id === currentVal)) {
        sel.append(new Option(`当前保留：${currentVal}`, currentVal));
      }
      sel.value = currentVal || '';
      return sel;
    };
    const lFromSel = buildFactSelect('ss-st-link-from', ld.from, '选择起点事实');
    const lToSel = buildFactSelect('ss-st-link-to', ld.to, '选择终点事实');
    const lKindSel = el('select', { class: 'ss-select', id: 'ss-st-link-kind', 'aria-label': '关系类型' });
    Object.keys(ST_LINK_LABELS).forEach((k) => {
      const opt = new Option(stLinkLabel(k), k);
      opt.title = k;
      lKindSel.append(opt);
    });
    lKindSel.value = ST_LINK_LABELS[ld.kind] ? ld.kind : 'causes';
    const lVisSel = el('select', { class: 'ss-select', id: 'ss-st-link-vis', 'aria-label': '边可见性' });
    lVisSel.append(new Option('公开可见', 'public'), new Option('仅作者私密', 'author'), new Option('受限', 'restricted'));
    lVisSel.value = ld.visibility || 'public';
    const lNoteIn = el('input', { class: 'ss-input', id: 'ss-st-link-note', value: ld.note, placeholder: '因果说明' });
    lFromSel.addEventListener('change', () => {
      ld.from = lFromSel.value;
      const fromTech = linkEditor.querySelector('#ss-st-link-from-tech');
      if (fromTech) fromTech.textContent = ld.from || '未选';
    });
    lToSel.addEventListener('change', () => {
      ld.to = lToSel.value;
      const toTech = linkEditor.querySelector('#ss-st-link-to-tech');
      if (toTech) toTech.textContent = ld.to || '未选';
    });
    lKindSel.addEventListener('change', () => {
      ld.kind = lKindSel.value;
      const techEl = linkEditor.querySelector('#ss-st-link-kind-tech');
      if (techEl) techEl.textContent = ld.kind;
    });
    lVisSel.addEventListener('change', () => { ld.visibility = lVisSel.value; });
    lNoteIn.addEventListener('input', () => { ld.note = lNoteIn.value; });
    const lPrevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-link-preview' }, ld.id ? '预演更新因果连线' : '预演因果连线');
    lPrevBtn.disabled = !isAuthor || disabledProvider;
    lPrevBtn.addEventListener('click', async () => {
      if (!ld.from.trim() || !ld.to.trim()) {
        stState.error = '请先选择起点事实和终点事实';
        rerenderSt();
        return;
      }
      await stPreview({
        op: 'upsert_causal_link',
        id: ld.id.trim() || undefined,
        from: ld.from.trim(),
        to: ld.to.trim(),
        kind: ld.kind,
        note: ld.note.trim(),
        visibility: lVisSel.value || (isAuthor ? 'public' : 'author'),
      });
      rerenderSt();
    });
    const lBtnRow = el('div', { class: 'ss-row', style: 'gap:6px;flex-wrap:wrap' });
    lBtnRow.append(lPrevBtn);
    if (ld.id) {
      const lClearBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-link-new' }, '改为新建连线');
      lClearBtn.addEventListener('click', () => {
        stState.selectedLinkId = '';
        stState.linkDraft = { id: '', from: ld.from, to: ld.to, kind: 'causes', visibility: 'public', note: '' };
        rerenderSt();
      });
      lBtnRow.append(lClearBtn);
    }
    const linkTechDet = el('details', { class: 'ss-details ss-st-tech-details', id: 'ss-st-link-tech-details' });
    linkTechDet.append(el('summary', {}, '技术标识（ID / 关系键）'));
    const linkTechList = el('dl', { class: 'ss-st-tech-list' });
    const addTechRow = (dt, dd, idAttr) => {
      const row = el('div', { class: 'ss-st-tech-row' });
      row.append(el('dt', {}, dt), el('dd', idAttr ? { id: idAttr } : {}, String(dd || '—')));
      linkTechList.append(row);
    };
    if (ld.id) addTechRow('连线 ID', ld.id);
    addTechRow('起点事实 ID', ld.from || '未选', 'ss-st-link-from-tech');
    addTechRow('终点事实 ID', ld.to || '未选', 'ss-st-link-to-tech');
    addTechRow('关系技术值', ld.kind, 'ss-st-link-kind-tech');
    linkTechDet.append(linkTechList);

    linkEditor.append(
      el('label', { class: 'ss-field', for: 'ss-st-link-from' }, '起点事实'), lFromSel,
      el('label', { class: 'ss-field', for: 'ss-st-link-to' }, '终点事实'), lToSel,
      el('label', { class: 'ss-field', for: 'ss-st-link-kind' }, '关系类型'), lKindSel,
      el('label', { class: 'ss-field', for: 'ss-st-link-vis' }, '边可见性'), lVisSel,
      el('label', { class: 'ss-field', for: 'ss-st-link-note' }, '说明'), lNoteIn,
    );
    if (stState.selectedFactId && isAuthor && !disabledProvider) {
      const quickRow = el('div', { class: 'ss-st-quick-assign' });
      const qFrom = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-link-pick-from' }, '用所选节点作起点');
      const qTo = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-link-pick-to' }, '用所选节点作终点');
      qFrom.addEventListener('click', () => { ld.from = stState.selectedFactId; ld.id = ''; rerenderSt(); });
      qTo.addEventListener('click', () => { ld.to = stState.selectedFactId; ld.id = ''; rerenderSt(); });
      quickRow.append(qFrom, qTo);
      linkEditor.append(quickRow);
    }
    linkEditor.append(
      lBtnRow,
      linkTechDet,
    );
    rightPane.append(linkEditor);

    const scriptBox = el('div', { class: 'ss-wp-facts', id: 'ss-st-script-box' });
    scriptBox.append(el('strong', {}, '剧本草稿与导出至演出制作（保留出处）'));
    const sTa = el('textarea', { class: 'ss-input', id: 'ss-st-script-draft', rows: '3', placeholder: '手写或由呈现顺序编排的剧本草稿…' });
    sTa.value = stState.scriptDraftText;
    sTa.readOnly = !isAuthor;
    sTa.addEventListener('input', () => { stState.scriptDraftText = sTa.value; });
    const sBtns = el('div', { class: 'ss-row', style: 'margin-top:6px;flex-wrap:wrap;gap:6px' });
    const sPrevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-st-script-preview' }, '预演保存草稿');
    sPrevBtn.disabled = !isAuthor || disabledProvider;
    sPrevBtn.addEventListener('click', async () => {
      await stPreview({ op: 'set_script_draft', scriptDraft: stState.scriptDraftText });
      rerenderSt();
    });
    const exportBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-st-export-director' }, '转存为独立分镜作品');
    exportBtn.disabled = !isAuthor;
    exportBtn.addEventListener('click', async () => {
      stState.error = '';
      try {
        const dr = await wpFetch('POST', '/api/story-process/export-draft', {
          title: stState.directorTitle.trim(),
          observer: 'author',
          exportMode: 'author_draft',
        });
        if (!dr.ok) { stState.error = `导出草稿失败：${dr.data?.code || dr.status}`; rerenderSt(); return; }
        const saved = await wpFetch('POST', '/api/works', {
          op: 'copy',
          projectId: dr.data.projectId || stState.projectId,
          preset: dr.data.preset || 'windblume',
          title: dr.data.title,
          text: dr.data.text,
          board: { version: 1, style: 'vn', shots: dr.data.text.split(/\r?\n/).filter(Boolean).map((line, i) => ({
            id: `s${i + 1}`, text: line, caption: line, speaker: '', camera: 'medium', duration: 4, wait: false, locked: false,
            sceneId: '', actorId: '', sound: '',
          })), resumed: [] },
          storyDraftRef: dr.data.sourceMeta,
        });
        if (!saved.ok) { stState.error = `创建独立作品失败：${saved.data?.code || saved.status}`; rerenderSt(); return; }
        stState.exportResult = saved.data;
        store.setNotice(`已生成独立分镜作品「${saved.data.title}」，保留出处 ${saved.data.storyDraftProvenance?.storyRev || ''}`, 'ok');
      } catch (e) {
        stState.error = `导出异常：${e?.message || 'unknown'}`;
      }
      rerenderSt();
    });
    sBtns.append(sPrevBtn, exportBtn);
    scriptBox.append(sTa, sBtns);
    if (stState.exportResult?.workId) {
      const link = el('a', {
        class: 'ss-btn',
        id: 'ss-st-open-director-work',
        href: `/director?workId=${encodeURIComponent(stState.exportResult.workId)}&returnTo=${encodeURIComponent('/?studioCat=story_process')}`,
      }, `打开独立作品：${stState.exportResult.title} ↗`);
      const linkRow = el('div', { style: 'margin-top:6px' });
      linkRow.append(link);
      scriptBox.append(linkRow);
    }
    rightPane.append(scriptBox);

    if (stState.plan?.ok) {
      const pBox = el('div', { class: 'ss-note', id: 'ss-st-plan' });
      const planSummaryZh = stHumanizePlanSummary(stState.plan.summary, view?.fabula || []);
      const explText = (stState.plan.explanations || [])
        .map((x) => stHumanizePlanSummary(x, view?.fabula || []))
        .join('；');
      pBox.append(
        el('strong', {}, '预演结果（尚未保存）'),
        el('div', {}, planSummaryZh),
      );
      const planPatch = stState.plan.plan?.input?.patch;
      if (planPatch?.op === 'upsert_fact' && planPatch?.fact) {
        let previewText;
        if (planPatch?.source?.type === 'life_event') {
          previewText = `即将采纳（公开生活事件 · ${planPatch.source.actorId || ''} · 分支:${planPatch.source.branch || '默认'} · 拍${planPatch.tick ?? 0}）：${planPatch.fact}`;
        } else if (planPatch?.source?.type === 'activity_event') {
          previewText = `即将采纳（公开活动事件 · 拍${planPatch.tick ?? 0}）：${planPatch.fact}`;
        } else {
          previewText = `即将保存事实（拍${planPatch.tick ?? 0}）：${planPatch.fact}`;
        }
        pBox.append(el('div', { class: 'ss-wp-meta', id: 'ss-st-plan-fact-preview' }, previewText));
      }
      if (explText) {
        pBox.append(el('div', { class: 'ss-wp-meta' }, explText));
      }
      if ((stState.plan.warnings || []).length) {
        pBox.append(el('div', { class: 'ss-wp-meta ss-heading-warn' }, `⚠ ${stState.plan.warnings.join('；')}`));
      }
      const applyBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-st-apply', style: 'margin-top:6px' }, '确认保存');
      applyBtn.disabled = disabledProvider;
      applyBtn.addEventListener('click', async () => { await stApplyPlan(); rerenderSt(); });
      pBox.append(applyBtn);
      const techPairs = [
        ['预演编号', stState.plan.planId],
        ['当前修订', stState.plan.currentRev],
        ['预期修订', stState.plan.nextRev || stState.plan.afterRev],
      ];
      if (planPatch?.source?.type === 'life_event') {
        techPairs.push(
          ['来源修订', planPatch.source.sourceRev],
          ['事件编号', planPatch.source.eventId],
          ['角色编号', planPatch.source.actorId],
        );
      }
      pBox.append(stMakeTechDetails('技术详情（预演编号 / 版本）', techPairs));
      rightPane.append(pBox);
    }

    if (stState.receipt) {
      const rBox = el('div', { class: 'ss-note ss-prov-public', id: 'ss-st-receipt' });
      const mainAction = stFormatReceiptAction(stState.receipt, view?.fabula || []);
      rBox.append(
        el('strong', { id: 'ss-st-receipt-title' }, '已保存'),
        el('div', { id: 'ss-st-receipt-summary' }, mainAction),
        stMakeTechDetails('技术回执（编号 / 修订 / 哈希）', [
          ['回执编号', stState.receipt.commandId],
          ['基础修订', stState.receipt.baseRev],
          ['新修订', stState.receipt.afterRev],
          ['状态哈希', stState.receipt.afterHash || stState.receipt.hash || stState.receipt.stateHash || stState.resolved?.worldHash],
          ['原始摘要', stState.receipt.summary],
        ]),
      );
      rightPane.append(rBox);
    }

    body.append(leftPane, rightPane);
    wrap.append(body);
    if (parent) parent.append(wrap);
    return wrap;
  }

  const prefState = {
    loading: false,
    loaded: false,
    error: '',
    statusMsg: '',
    data: null,
    quality: null,
    comparison: null,
    preview: null,
    scopeType: 'project',
    actorId: '',
    workId: '',
    sceneRef: '',
    dim: 'style',
    value: 'subtle',
    explanations: ['author_choice'],
    note: '',
    rating: 'adopt',
    customDimId: '',
    customDimLabel: '',
    customDimOptions: '',
    compareStyleB: 'direct',
    compareModeB: 'override',
    evalKind: 'unblinded_evidence',
    evalLabel: '',
    evalNote: '',
    blindPair: null,
    blindAction: '继续观察眼前的情况',
    blindNote: '',
    commandSeq: 1,
  };

  async function prefLoad() {
    prefState.loading = true;
    prefState.error = '';
    const q = new URLSearchParams();
    if (prefState.actorId) q.set('actorId', prefState.actorId);
    if (prefState.workId) q.set('workId', prefState.workId);
    if (prefState.sceneRef) q.set('sceneRef', prefState.sceneRef);
    try {
      const [res, qRes] = await Promise.all([
        wpFetch('GET', `/api/preferences?${q.toString()}`),
        wpFetch('GET', '/api/preferences/quality'),
      ]);
      if (!res.ok) throw new Error(res.data?.code || `HTTP ${res.status}`);
      prefState.data = res.data;
      prefState.quality = qRes.ok ? qRes.data : null;
      prefState.loaded = true;
      if (!prefState.actorId && res.data.actors?.length) prefState.actorId = '';
    } catch (err) {
      prefState.error = `偏好模块暂不可用：${err?.message || err}（仍可离线查看结构与历史说明）`;
    } finally {
      prefState.loading = false;
    }
  }

  async function prefRunPost(body) {
    prefState.error = '';
    const d = prefState.data;
    const seq = prefState.commandSeq++;
    const payload = {
      ...body,
      commandId: body.commandId || `pref_${seq}_${Date.now().toString(36)}`,
      projectId: body.projectId || d?.projectId || 'default',
      epoch: body.epoch || d?.epoch || 'initial',
    };
    const res = await wpFetch('POST', '/api/preferences', payload);
    if (!res.ok) {
      prefState.error = res.data?.code === 'STALE_SCOPE_PREFERENCE' || res.data?.code === 'STALE_PREFERENCE_STORE'
        || res.data?.code === 'STALE_RUN' || res.data?.code === 'STALE_PROJECT'
        ? `版本冲突：请刷新后重试。`
        : '保存失败，请检查输入或稍后重试。';
      return false;
    }
    prefState.statusMsg = res.data.summary || '已保存偏好变更';
    await prefLoad();
    return true;
  }

  async function prefRunPreview() {
    prefState.error = '';
    const res = await wpFetch('POST', '/api/preferences/preview', {
      actorId: prefState.actorId,
      workId: prefState.workId,
      sceneRef: prefState.sceneRef,
      action: '继续观察眼前的情况',
    });
    if (!res.ok) {
      prefState.error = `预演失败，请稍后重试。`;
      return false;
    }
    prefState.preview = res.data;
    return true;
  }

  async function prefRunCompare() {
    prefState.error = '';
    const res = await wpFetch('POST', '/api/preferences/compare', {
      actorId: prefState.actorId,
      workId: prefState.workId,
      sceneRef: prefState.sceneRef,
      action: '继续观察眼前的情况',
      policyA: { mode: 'current', label: '策略 A（当前生效）' },
      policyB: prefState.compareModeB === 'off'
        ? { mode: 'off', label: '策略乙（关闭偏好/默认）' }
        : {
          mode: 'override',
          style: prefState.compareStyleB,
          label: `策略乙（对照 ${prefState.compareStyleB === 'direct' ? '明确对话' : (prefState.compareStyleB === 'echo' ? '旧细节回响' : '含蓄动作')}）`,
        },
    });
    if (!res.ok) {
      prefState.error = `对比失败，请稍后重试。`;
      return false;
    }
    prefState.comparison = res.data;
    return true;
  }

  async function prefGenerateBlindPair() {
    prefState.error = '';
    const res = await wpFetch('POST', '/api/preferences/pair', {
      actorId: prefState.actorId,
      workId: prefState.workId,
      sceneRef: prefState.sceneRef,
      action: prefState.blindAction.trim() || '继续观察眼前的情况',
    });
    if (!res.ok) {
      prefState.error = `生成双稿失败，请稍后重试。`;
      return false;
    }
    prefState.blindPair = res.data.pair;
    prefState.statusMsg = '已生成同事实盲评双稿（来源与风格已隐藏，提交评分前不可见）。';
    await prefLoad();
    return true;
  }

  async function prefRateBlindPair(outcome) {
    prefState.error = '';
    const d = prefState.data;
    const p = prefState.blindPair;
    if (!p) return false;
    const seq = prefState.commandSeq++;
    const res = await wpFetch('POST', '/api/preferences/pair/rate', {
      commandId: `pair_rate_${seq}_${Date.now().toString(36)}`,
      projectId: d?.projectId || 'default',
      epoch: d?.epoch || 'initial',
      pairId: p.pairId,
      outcome,
      note: prefState.blindNote.trim(),
      explanations: prefState.explanations,
      expectedFactsHash: p.factsHash,
      expectedWorkBaseRev: p.workBaseRev,
    });
    if (!res.ok) {
      prefState.error = res.data?.code === 'STALE_FACTS_SNAPSHOT' || res.data?.code === 'STALE_WORK_VERSION'
        ? '版本冲突：当前事实或作品已更新，请重新生成盲评双稿。'
        : '提交盲评失败，请稍后重试。';
      return false;
    }
    prefState.blindPair = res.data.pair;
    prefState.statusMsg = res.data.summary || '已提交盲评并解盲（未自动写入偏好）。';
    await prefLoad();
    return true;
  }

  async function prefRevokeBlindPair() {
    prefState.error = '';
    const d = prefState.data;
    const p = prefState.blindPair;
    if (!p) return false;
    const seq = prefState.commandSeq++;
    const res = await wpFetch('POST', '/api/preferences/pair/revoke', {
      commandId: `pair_rev_${seq}_${Date.now().toString(36)}`,
      projectId: d?.projectId || 'default',
      epoch: d?.epoch || 'initial',
      pairId: p.pairId,
    });
    if (!res.ok) {
      prefState.error = '撤回盲评失败，请刷新后再试。';
      return false;
    }
    prefState.blindPair = res.data.pair;
    prefState.statusMsg = res.data.summary || '已撤回盲评记录。';
    await prefLoad();
    return true;
  }

  async function prefAdoptBlindDraft(slot) {
    prefState.error = '';
    const d = prefState.data;
    const p = prefState.blindPair;
    if (!p) return false;
    const seq = prefState.commandSeq++;
    const res = await wpFetch('POST', '/api/preferences/pair/adopt', {
      commandId: `pair_adopt_${seq}_${Date.now().toString(36)}`,
      projectId: d?.projectId || 'default',
      epoch: d?.epoch || 'initial',
      pairId: p.pairId,
      slot,
    });
    if (!res.ok) {
      prefState.error = res.data?.code === 'STALE_WORK_VERSION' || res.data?.code === 'STALE_FACTS_SNAPSHOT'
        ? '版本冲突：当前作品或事实已变更，请重新生成盲评后再采用。'
        : '采用为新作品失败，请稍后重试。';
      return false;
    }
    prefState.blindPair = res.data.pair;
    prefState.statusMsg = res.data.summary || '已创建独立新作品副本。';
    await prefLoad();
    return true;
  }

  function renderPreferenceQualityCard(parent) {
    const rerenderPref = () => {
      const old = document.getElementById('ss-pref-panel');
      if (old && old.parentNode) old.replaceWith(renderPreferenceQualityCard(null));
    };
    const wrap = el('section', { class: 'ss-wp-shell ss-pref-panel', id: 'ss-pref-panel', 'aria-label': '作者偏好、反馈与质量诊断' });
    const d = prefState.data;
    const pol = d?.policy;
    const q = String(d?.preset || '');
    const PREF_SCENE_ZH = {
      windblume_plaza: '风花广场',
      angels_share: '天使的馈赠',
      cathedral_steps: '西风大教堂石阶',
      good_hunter: '猎鹿人餐馆',
      floral_whisper: '花语小径',
      snow_cabin: '雪地小屋',
      lmanberg_ruins: '旧广场遗迹',
      prime_path: '主干道',
    };
    const PREF_WARNING_ZH = {
      DANGLING_FORESHADOWS: '存在尚未回收的伏笔线索，建议核对后续回收安排。',
      NO_HIDDEN_FACT_FOR_IRONY: '戏剧反讽模式下缺乏非公开真相，无法形成信息差张力。',
      OMNISCIENT_RISK: '部分角色缺少认知盲区设置，存在全知视角风险。',
      STORY_GRID_INCOMPLETE: '场景结构五诫存在缺项，请补全核心戏剧要素。',
      MISSING_MCKEE_GAP: '缺乏期望与现实的裂隙，场景易流于无阻力对话。',
      CAUSAL_TIME_REVERSED: '因果起因时间晚于结果时间，请核对因果方向或事实拍号（呈现顺序仍可独立倒叙）。',
    };
    const PREF_STYLE_ZH = {
      auto: '自动',
      subtle: '含蓄动作',
      direct: '明确对话',
      echo: '旧细节回响',
    };
    const PREF_STATUS_ZH = {
      blind_open: '盲评进行中',
      rated: '已提交盲评',
      adopted: '已采用为新作品',
      revoked: '已撤回',
    };
    const PREF_OUTCOME_ZH = {
      prefer_left: '倾向草稿甲',
      prefer_right: '倾向草稿乙',
      tie: '差不多',
      unsure: '无法判断',
    };
    const PREF_RATING_ZH = {
      accept: '接受',
      adopt: '采纳',
      modify: '修改后采用',
      reject: '不采用',
      undo: '撤销',
      note: '仅备注',
    };
    const PREF_SCOPE_ZH = {
      project: '工程级',
      actor: '角色级',
      work: '作品级',
      request: '单次请求',
      legacy_preset: '旧版预设回退',
      default: '默认自动',
    };
    const PREF_PRESET_ZH = {
      windblume: '风花节',
      dsmp_s2: '冬日行记',
    };
    const humanizePrefText = (text) => {
      let s = String(text || '');
      for (const [id, zh] of Object.entries(PREF_SCENE_ZH)) s = s.replaceAll(id, zh);
      s = s.replace(/（CAUSAL_TIME_REVERSED）/g, '').replace(/\(CAUSAL_TIME_REVERSED\)/g, '');
      for (const [code, zh] of Object.entries(PREF_WARNING_ZH)) {
        if (s.trim() === code) return zh;
        s = s.replace(new RegExp(`\\b${code}\\b`, 'g'), zh);
      }
      s = s
        .replace(/\bstyle=subtle\b/g, '叙事呈现=含蓄动作')
        .replace(/\bstyle=direct\b/g, '叙事呈现=明确对话')
        .replace(/\bstyle=echo\b/g, '叙事呈现=旧细节回响')
        .replace(/\bstyle=auto\b/g, '叙事呈现=自动')
        .replace(/\bsubtle\b/g, '含蓄动作')
        .replace(/\bdirect\b/g, '明确对话')
        .replace(/\becho\b/g, '旧细节回响')
        .replace(/\bf\d+\b/g, '当前事实事件');
      return s;
    };
    const prefWarningLabel = (item) => {
      const msg = String(item?.message || item?.msg || '').trim();
      if (msg) return humanizePrefText(msg);
      const code = String(item?.code || '').trim();
      if (code && PREF_WARNING_ZH[code]) return PREF_WARNING_ZH[code];
      return '发现一条结构提醒，请核对当前场景设置。';
    };
    const prefExpLabel = (id) => (d?.explanationTags || []).find((t) => t.id === id)?.label || id;
    const prefDimLabel = (id) => (d?.dimensions || []).find((dm) => dm.id === id)?.label || id;
    const prefScopeLabel = (scopeType, scopeRef = '') => {
      const base = PREF_SCOPE_ZH[scopeType] || scopeType || '默认';
      if (scopeType === 'project') return `${base}（当前工程）`;
      if (scopeType === 'actor') {
        const found = (d?.actors || []).find((a) => (a.canonicalId || a.id) === scopeRef || a.id === scopeRef);
        return found ? `${base}：${found.name}` : base;
      }
      if (scopeType === 'work') {
        const found = (d?.works || []).find((w) => w.workId === scopeRef);
        return found ? `${base}：${found.title}` : base;
      }
      return base;
    };
    const prefValueLabel = (dim, val) => {
      const s = String(val || '');
      if (dim === 'style') return d?.labelMaps?.style?.[s] || PREF_STYLE_ZH[s] || s;
      return PREF_STYLE_ZH[s] || s;
    };
    const prefStatusLabel = (st) => d?.labelMaps?.status?.[st] || PREF_STATUS_ZH[st] || '状态已更新';
    const prefOutcomeLabel = (oc) => d?.labelMaps?.outcome?.[oc] || PREF_OUTCOME_ZH[oc] || '已评定';
    const prefStyleLabel = (st) => d?.labelMaps?.style?.[st] || PREF_STYLE_ZH[st] || '默认';
    const prefRatingLabel = (rt) => d?.labelMaps?.rating?.[rt] || PREF_RATING_ZH[rt] || '记录';
    const prefPresetLabel = (pr) => PREF_PRESET_ZH[pr] || (pr ? '当前剧本' : '未指定');
    const qName = prefPresetLabel(q);

    const head = el('div', { class: 'ss-wp-head' });
    const title = el('div', { class: 'ss-wp-title' });
    title.append(
      el('strong', {}, '作者偏好 · 显式反馈与质量诊断'),
      el('small', {}, d ? `剧本：${qName} · 当前模式：本地确定性预演` : '正在加载偏好状态…'),
    );
    const refreshBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-refresh' }, '刷新偏好');
    refreshBtn.addEventListener('click', async () => { await prefLoad(); rerenderPref(); });
    head.append(title, refreshBtn);
    wrap.append(head);

    if (prefState.error) {
      wrap.append(el('div', { class: 'ss-note high', id: 'ss-pref-error', role: 'alert' }, prefState.error));
    }
    if (prefState.statusMsg) {
      const msg = String(prefState.statusMsg);
      const safeMsg = humanizePrefText(msg
        .replace(/project:[^\s的]+/g, '当前工程')
        .replace(/actor:[^\s的]+/g, '当前角色')
        .replace(/work:[^\s的]+/g, '当前作品'));
      wrap.append(el('div', { class: 'ss-note ss-prov-public', id: 'ss-pref-status', role: 'status' }, safeMsg));
    }

    if (!d) {
      wrap.append(el('div', { class: 'ss-note' }, prefState.error ? '暂无法连接偏好服务，可稍后重试。' : '正在读取偏好数据…'));
      if (parent) parent.append(wrap);
      return wrap;
    }

    const activeBox = el('div', { class: 'ss-pref-card', id: 'ss-pref-active' });
    activeBox.append(el('strong', {}, `当前生效范围：${pol?.activeScope?.isLegacyFallback ? '旧版剧本预设回退' : prefScopeLabel(pol?.activeScope?.scopeType, pol?.activeScope?.scopeRef)}`));
    if (pol?.status === 'off_no_active_preference') {
      activeBox.append(el('div', { class: 'ss-wp-meta', id: 'ss-pref-nodata' }, '当前状态：未启用显式偏好（默认关闭），系统不会自动训练或推断作者性格。'));
    }
    if (pol?.activeScope?.isLegacyFallback) {
      activeBox.append(el('div', { class: 'ss-note high' }, '⚠ 当前命中「旧版剧本级预设」回退：未自动跨工程/跨角色迁移，建议显式开启工程/角色/作品范围。'));
    }
    const whyUl = el('ul', { class: 'ss-wp-list', id: 'ss-pref-why' });
    const activeProv = pol?.provenance || {};
    if (!Object.keys(activeProv).length) {
      whyUl.append(el('li', {}, '当前没有任何已启用的偏好设置，系统保持自动/默认行为。'));
    } else {
      for (const [dim, p] of Object.entries(activeProv)) {
        const expText = (p.explanations || []).map(prefExpLabel).join(' / ') || '未指明';
        const suffix = p.isLegacyFallback ? '（旧版预设兜底）' : (p.ephemeral ? '（单次临时，不持久）' : '');
        whyUl.append(el('li', {}, `${prefDimLabel(dim)}：${prefValueLabel(dim, pol?.effective?.[dim])}（来源：${prefScopeLabel(p.scopeType, p.scopeRef)}${suffix} · 原因：${expText}）`));
      }
      for (const s of pol?.shadowed || []) {
        whyUl.append(el('li', {}, `覆盖说明：${prefDimLabel(s.dimension)}的${prefScopeLabel(s.winnerScope)}（${prefValueLabel(s.dimension, s.winnerValue)}）覆盖了${prefScopeLabel(s.overriddenScope)}（${prefValueLabel(s.dimension, s.overriddenValue)}）。`));
      }
    }
    activeBox.append(whyUl);
    activeBox.append(el('div', { class: 'ss-wp-meta' }, `已绑定当前公开事实快照（共 ${d.publicFactCount || 0} 条公开事实；偏好不会改变世界事实或旧作品）。`));
    const prefTechDetails = stMakeTechDetails('技术信息（工程与快照标识）', [
      ['工程标识', d.projectId],
      ['剧本标识', d.preset],
      ['快照哈希', String(d.factsSnapshotHash || '')],
      ['存储修订', `r${d.storeRev ?? 0}`],
    ]);
    activeBox.append(prefTechDetails);
    wrap.append(activeBox);

    // Context selectors linking story / selected actor / independent work
    const ctxRow = el('div', { class: 'ss-pref-grid' });
    const scopeSel = el('select', { class: 'ss-select', id: 'ss-pref-scope-type', 'aria-label': '目标作用范围' });
    scopeSel.append(new Option('工程级（全工程共用）', 'project'), new Option('角色级（仅此角色）', 'actor'), new Option('作品级（仅此作品）', 'work'));
    scopeSel.value = prefState.scopeType;
    scopeSel.addEventListener('change', () => { prefState.scopeType = scopeSel.value; rerenderPref(); });

    const actorSel = el('select', { class: 'ss-select', id: 'ss-pref-actor-select', 'aria-label': '关联角色' });
    actorSel.append(new Option('（不指定角色）', ''));
    for (const a of d.actors || []) {
      const val = a.canonicalId || a.id;
      actorSel.append(new Option(a.name, val));
    }
    actorSel.value = prefState.actorId;
    actorSel.addEventListener('change', async () => { prefState.actorId = actorSel.value; await prefLoad(); rerenderPref(); });

    const workSel = el('select', { class: 'ss-select', id: 'ss-pref-work-select', 'aria-label': '关联作品' });
    workSel.append(new Option('（不指定作品）', ''));
    for (const w of d.works || []) workSel.append(new Option(`${w.title}（第 ${w.rev} 版）`, w.workId));
    workSel.value = prefState.workId;
    workSel.addEventListener('change', async () => { prefState.workId = workSel.value; await prefLoad(); rerenderPref(); });

    ctxRow.append(
      el('label', { class: 'ss-field' }, '编辑范围', scopeSel),
      el('label', { class: 'ss-field' }, '选择角色', actorSel),
      el('label', { class: 'ss-field' }, '选择独立作品', workSel),
    );
    wrap.append(ctxRow);

    if (prefState.workId) {
      const wLink = el('a', {
        class: 'ss-btn',
        id: 'ss-pref-open-work',
        href: `/director?workId=${encodeURIComponent(prefState.workId)}&returnTo=${encodeURIComponent('/?studioCat=story_process#ss-pref-panel')}`,
      }, '打开关联作品（出处保持不变） ↗');
      wrap.append(wLink);
    }

    const currentScopeRef = prefState.scopeType === 'project'
      ? d.projectId
      : (prefState.scopeType === 'actor' ? prefState.actorId : prefState.workId);
    const currentScopeKey = currentScopeRef ? `${prefState.scopeType}:${currentScopeRef}` : '';
    const scopeRec = currentScopeKey ? d.scopes?.[currentScopeKey] : null;

    // Editor
    const editBox = el('div', { class: 'ss-pref-card', id: 'ss-pref-editor' });
    editBox.append(el('strong', {}, `显式偏好与反馈（${currentScopeRef ? prefScopeLabel(prefState.scopeType, currentScopeRef) : '请先选择角色或作品'}）`));
    const dimSel = el('select', { class: 'ss-select', id: 'ss-pref-dim', 'aria-label': '偏好维度' });
    for (const dm of d.dimensions || []) dimSel.append(new Option(dm.label, dm.id));
    if (d.dimensions?.some((x) => x.id === prefState.dim)) dimSel.value = prefState.dim;
    dimSel.addEventListener('change', () => {
      prefState.dim = dimSel.value;
      const nextDim = (d.dimensions || []).find((x) => x.id === prefState.dim);
      if (Array.isArray(nextDim?.options) && nextDim.options.length && !nextDim.options.includes(prefState.value)) {
        prefState.value = nextDim.options.includes('subtle') ? 'subtle' : nextDim.options[0];
      }
      rerenderPref();
    });

    const currentDimObj = (d.dimensions || []).find((x) => x.id === prefState.dim) || null;
    const valInput = el('select', { class: 'ss-select', id: 'ss-pref-value', 'aria-label': '偏好倾向' });
    const valIsStyle = prefState.dim === 'style';
    const dimOptions = Array.isArray(currentDimObj?.options) && currentDimObj.options.length
      ? currentDimObj.options
      : (valIsStyle ? ['auto', 'subtle', 'direct', 'echo'] : []);
    let valControl;
    if (valIsStyle || dimOptions.length > 0) {
      for (const opt of dimOptions) {
        valInput.append(new Option(prefValueLabel(prefState.dim, opt), opt));
      }
      if (prefState.value && !dimOptions.includes(prefState.value)) {
        valInput.append(new Option(prefValueLabel(prefState.dim, prefState.value), prefState.value));
      }
      valInput.value = dimOptions.includes(prefState.value) || prefState.value ? prefState.value : dimOptions[0];
      prefState.value = valInput.value;
      valInput.addEventListener('change', () => { prefState.value = valInput.value; });
      valControl = valInput;
    } else {
      valControl = el('input', {
        class: 'ss-input',
        id: 'ss-pref-value',
        value: prefState.value,
        placeholder: '输入偏好倾向（如含蓄动作、明确对话或自定义值）',
      });
      valControl.addEventListener('input', () => { prefState.value = valControl.value; });
    }

    const expRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;gap:6px' });
    for (const tag of d.explanationTags || []) {
      const lb = el('label', { class: 'ss-pref-chip' });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = prefState.explanations.includes(tag.id);
      cb.addEventListener('change', () => {
        if (cb.checked) prefState.explanations = [...new Set([...prefState.explanations, tag.id])];
        else prefState.explanations = prefState.explanations.filter((x) => x !== tag.id);
      });
      lb.append(cb, tag.label);
      expRow.append(lb);
    }

    const ratingSel = el('select', { class: 'ss-select', id: 'ss-pref-rating', 'aria-label': '反馈类型' });
    [['adopt', '采纳'], ['accept', '接受'], ['modify', '修改后采用'], ['reject', '不采用'], ['note', '仅备注']]
      .forEach(([v, l]) => ratingSel.append(new Option(l, v)));
    ratingSel.value = prefState.rating;
    ratingSel.addEventListener('change', () => { prefState.rating = ratingSel.value; });

    const noteIn = el('input', { class: 'ss-input', id: 'ss-pref-note', value: prefState.note, placeholder: '可选说明（不据此推断作者性格）' });
    noteIn.addEventListener('input', () => { prefState.note = noteIn.value; });

    const btnRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;gap:6px;margin-top:6px' });
    const saveBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-pref-save' }, '保存显式偏好');
    saveBtn.disabled = !currentScopeRef;
    saveBtn.addEventListener('click', async () => {
      await prefRunPost({
        op: 'set_preference',
        scopeType: prefState.scopeType,
        scopeRef: currentScopeRef,
        dimension: prefState.dim,
        value: prefState.value.trim(),
        explanations: prefState.explanations,
        note: prefState.note.trim(),
        actorId: prefState.actorId,
        workId: prefState.workId,
      });
      rerenderPref();
    });

    const fbBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-feedback-btn' }, '记录反馈并应用');
    fbBtn.disabled = !currentScopeRef;
    fbBtn.addEventListener('click', async () => {
      await prefRunPost({
        op: 'feedback',
        scopeType: prefState.scopeType,
        scopeRef: currentScopeRef,
        rating: prefState.rating,
        dimension: prefState.dim,
        value: prefState.value.trim(),
        explanations: prefState.explanations,
        note: prefState.note.trim(),
        applyAsPreference: ['accept', 'adopt', 'modify'].includes(prefState.rating),
        factSnapshotHash: d.factsSnapshotHash,
        actorId: prefState.actorId,
        workId: prefState.workId,
      });
      rerenderPref();
    });

    const toggleBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-toggle-scope' }, scopeRec?.enabled ? '停用此范围' : '开启此范围');
    toggleBtn.disabled = !currentScopeRef;
    toggleBtn.addEventListener('click', async () => {
      await prefRunPost({
        op: 'toggle_scope',
        scopeType: prefState.scopeType,
        scopeRef: currentScopeRef,
        enabled: !(scopeRec?.enabled),
        actorId: prefState.actorId,
        workId: prefState.workId,
      });
      rerenderPref();
    });

    const undoBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-undo' }, '撤销最近一次');
    undoBtn.disabled = !currentScopeRef || !(scopeRec?.history?.length);
    undoBtn.addEventListener('click', async () => {
      await prefRunPost({
        op: 'undo', scopeType: prefState.scopeType, scopeRef: currentScopeRef,
        actorId: prefState.actorId, workId: prefState.workId,
      });
      rerenderPref();
    });

    const clearBtn = el('button', { type: 'button', class: 'ss-btn danger', id: 'ss-pref-clear' }, '清空此范围');
    clearBtn.disabled = !currentScopeRef;
    clearBtn.addEventListener('click', async () => {
      await prefRunPost({
        op: 'clear_scope', scopeType: prefState.scopeType, scopeRef: currentScopeRef,
        actorId: prefState.actorId, workId: prefState.workId,
      });
      rerenderPref();
    });

    btnRow.append(saveBtn, fbBtn, toggleBtn, undoBtn, clearBtn);
    editBox.append(dimSel, valControl, el('div', { class: 'ss-wp-meta' }, '多解释原因（可多选，未选则记为「未指明」）：'), expRow, ratingSel, noteIn, btnRow);
    wrap.append(editBox);

    // Custom dimension form
    const cdBox = el('details', { class: 'ss-details', id: 'ss-pref-custom-dim' });
    cdBox.append(el('summary', {}, '新增自定义偏好维度（不限于预设桶）'));
    const cdId = el('input', { class: 'ss-input', id: 'ss-pref-cd-id', value: prefState.customDimId, placeholder: '维度键如 imagery_density' });
    const cdLbl = el('input', { class: 'ss-input', id: 'ss-pref-cd-label', value: prefState.customDimLabel, placeholder: '显示名如 意象密度' });
    cdId.addEventListener('input', () => { prefState.customDimId = cdId.value; });
    cdLbl.addEventListener('input', () => { prefState.customDimLabel = cdLbl.value; });
    const cdBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-cd-add' }, '添加维度');
    cdBtn.addEventListener('click', async () => {
      await prefRunPost({ op: 'add_dimension', id: prefState.customDimId.trim(), label: prefState.customDimLabel.trim() });
      prefState.customDimId = ''; prefState.customDimLabel = '';
      rerenderPref();
    });
    cdBox.append(cdId, cdLbl, cdBtn);
    wrap.append(cdBox);

    // Policy A vs B deterministic comparison
    const cmpBox = el('div', { class: 'ss-pref-card', id: 'ss-pref-compare-box' });
    cmpBox.append(el('strong', {}, '同事实双策略离线确定性对照'));
    const cmpRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;gap:6px;margin-top:6px' });
    const prevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-preview-btn' }, '预览候选排序');
    prevBtn.addEventListener('click', async () => { await prefRunPreview(); rerenderPref(); });
    const modeSel = el('select', { class: 'ss-select', id: 'ss-pref-cmp-mode', 'aria-label': '对照策略乙' });
    modeSel.append(new Option('对照：关闭偏好（默认）', 'off'), new Option('对照：指定风格', 'override'));
    modeSel.value = prefState.compareModeB;
    modeSel.addEventListener('change', () => { prefState.compareModeB = modeSel.value; rerenderPref(); });
    const styBSel = el('select', { class: 'ss-select', id: 'ss-pref-cmp-style', 'aria-label': '策略乙风格' });
    [['subtle', '含蓄动作'], ['direct', '明确对话'], ['echo', '旧细节回响']].forEach(([v, l]) => styBSel.append(new Option(l, v)));
    styBSel.value = prefState.compareStyleB;
    styBSel.hidden = prefState.compareModeB !== 'override';
    styBSel.addEventListener('change', () => { prefState.compareStyleB = styBSel.value; });
    const cmpBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-pref-compare-btn' }, '对比甲与乙');
    cmpBtn.addEventListener('click', async () => { await prefRunCompare(); rerenderPref(); });
    cmpRow.append(prevBtn, modeSel, styBSel, cmpBtn);
    cmpBox.append(cmpRow);

    if (prefState.preview) {
      const pUl = el('ul', { class: 'ss-wp-list', id: 'ss-pref-preview-list' });
      for (const r of prefState.preview.ranked || []) {
        pUl.append(el('li', {}, `[${r.score}分] ${r.label}（${prefStyleLabel(r.style)}）· ${(r.reasons || []).map(humanizePrefText).join('；')}`));
      }
      cmpBox.append(
        el('div', { class: 'ss-wp-meta' }, '已基于当前公开事实快照预演排序（未写回）。'),
        pUl,
        stMakeTechDetails('技术信息（预演快照）', [['快照哈希', prefState.preview.factsSnapshotHash]]),
      );
    }
    if (prefState.comparison) {
      const c = prefState.comparison;
      const cGrid = el('div', { class: 'ss-pref-compare-grid', id: 'ss-pref-compare-result' });
      const mkCol = (lbl, side) => {
        const col = el('div', { class: 'ss-pref-compare-col' });
        col.append(el('strong', {}, `${lbl} · ${prefStyleLabel(side.style)}（${prefScopeLabel(side.scope)}）`));
        col.append(el('div', { class: 'ss-wp-meta' }, `首位：${side.topCandidateLabel}`));
        const ul = el('ul', { class: 'ss-wp-list' });
        for (const r of side.ranked || []) ul.append(el('li', {}, `[${r.score}分] ${r.label} · ${humanizePrefText(r.reasons?.[0] || '')}`));
        col.append(ul);
        return col;
      };
      cGrid.append(mkCol(c.labelA, c.policyA), mkCol(c.labelB, c.policyB));
      cmpBox.append(
        el('div', { class: 'ss-note', id: 'ss-pref-compare-hash' }, `同一事实核验：${c.sameFactsHash ? '✓ 一致' : '不一致'} · ${humanizePrefText(c.diffSummary)}`),
        cGrid,
        el('div', { class: 'ss-wp-meta' }, c.qualityClaimNotice),
        stMakeTechDetails('技术信息（对照快照）', [['快照哈希', c.factsSnapshotHash]]),
      );
    }
    wrap.append(cmpBox);

    // T24: Blinded same-public-facts readable draft pair review & version-bound adoption
    const blindBox = el('div', { class: 'ss-pref-card', id: 'ss-pref-blind-box' });
    blindBox.append(el('strong', {}, '同事实可读双稿盲评（评分前隐藏来源与风格，不自动写入偏好）'));
    const blindCtrl = el('div', { class: 'ss-row ss-pref-blind-ctrl' });
    const blindActionIn = el('input', { class: 'ss-input', id: 'ss-pref-blind-action', value: prefState.blindAction, placeholder: '当前可见行动（两稿共用）', 'aria-label': '盲评共用行动' });
    blindActionIn.addEventListener('input', () => { prefState.blindAction = blindActionIn.value; });
    const genPairBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-pref-blind-gen' }, '生成同事实盲评双稿');
    genPairBtn.addEventListener('click', async () => { await prefGenerateBlindPair(); rerenderPref(); });
    blindCtrl.append(blindActionIn, genPairBtn);
    blindBox.append(blindCtrl);

    const bp = prefState.blindPair || (d.blindPairs || []).at(-1) || null;
    if (bp) {
      const displayStatus = prefStatusLabel(bp.status);
      const displayScene = bp.sceneLabel || humanizePrefText(bp.baseTask?.scene || bp.sceneRef || '当前场景');
    const blindMeta = el('div', { class: 'ss-wp-meta', id: 'ss-pref-blind-meta' },
      `场景：${displayScene} · 状态：${displayStatus} · 基准作品：${bp.workId ? `第 ${bp.workBaseRev || 0} 版` : '未绑定旧作品'} · 公开事实 ${bp.baseTask?.publicFactCount ?? (bp.publicFactsUsed || []).length} 条`);
    blindBox.append(blindMeta);
    const techRows = [];
      if (bp.unblinded || bp.revoked) {
        techRows.push(
          ['盲评编号', bp.pairId],
          ['事实哈希', String(bp.factsHash || '')],
          ['规则版本', bp.rulesRev],
          ['提供者版本', bp.providerRev],
          ['场景标识', bp.sceneRef || bp.baseTask?.sceneRef || ''],
          ['状态代码', bp.status],
          ['基准版本', `r${bp.workBaseRev || 0}`],
          ['公开事实数', String(bp.baseTask?.publicFactCount ?? (bp.publicFactsUsed || []).length)],
          ['甲稿哈希', bp.slots?.left?.contentHash || ''],
          ['乙稿哈希', bp.slots?.right?.contentHash || ''],
        );
      } else {
        techRows.push(
          ['盲评说明', '评分提交前隐藏编号、规则、提供者与槽位哈希，防止推断来源或顺序。'],
          ['公开事实数', String(bp.baseTask?.publicFactCount ?? (bp.publicFactsUsed || []).length)],
        );
      }
      const blindTechDetails = el('details', { class: 'ss-details ss-st-tech-details', id: 'ss-pref-blind-tech' });
      blindTechDetails.append(el('summary', {}, '技术信息（状态与版本）'));
      const blindTechDl = el('dl', { class: 'ss-st-tech-list' });
      for (const [k, v] of techRows) {
        if (v === undefined || v === null || v === '') continue;
        const row = el('div', { class: 'ss-st-tech-row' });
        row.append(el('dt', {}, k), el('dd', {}, String(v)));
        blindTechDl.append(row);
      }
      blindTechDetails.append(blindTechDl);
      blindBox.append(blindTechDetails);
      const pGrid = el('div', { class: 'ss-pref-compare-grid', id: 'ss-pref-blind-grid' });
      const mkDraftCol = (slotKey, slotData) => {
        const col = el('div', { class: 'ss-pref-compare-col ss-pref-blind-col', id: `ss-pref-blind-${slotKey}` });
        const headText = bp.unblinded && slotData?.revealedLabel
          ? `${slotData.displayLabel}（已解盲：${slotData.revealedLabel}）`
          : `${slotData?.displayLabel || (slotKey === 'left' ? '草稿甲' : '草稿乙')}（盲评中·来源已隐藏）`;
        col.append(el('strong', {}, headText));
        col.append(el('div', { class: 'ss-wp-meta' }, `${slotData?.charCount || 0} 字`));
        col.append(el('pre', { class: 'ss-pref-draft-text' }, humanizePrefText(slotData?.text || '')));
        if (bp.unblinded && slotData?.revealedReason) {
          col.append(el('div', { class: 'ss-wp-meta' }, `解盲说明：${slotData.revealedReason}`));
        }
        return col;
      };
      pGrid.append(mkDraftCol('left', bp.slots?.left), mkDraftCol('right', bp.slots?.right));
      blindBox.append(pGrid);

    if (bp.status === 'blind_open') {
      const noteInB = el('input', { class: 'ss-input', id: 'ss-pref-blind-note', value: prefState.blindNote, placeholder: '可选盲评备注（提交后仅记入盲评证据，不自动写偏好）' });
      noteInB.addEventListener('input', () => { prefState.blindNote = noteInB.value; });
      const rateRow = el('div', { class: 'ss-row ss-pref-blind-actions' });
      const rLeft = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-rate-left' }, '倾向草稿甲');
      const rRight = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-rate-right' }, '倾向草稿乙');
      const rTie = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-rate-tie' }, '差不多');
      const rUnsure = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-rate-unsure' }, '无法判断');
      rLeft.addEventListener('click', async () => { await prefRateBlindPair('prefer_left'); rerenderPref(); });
      rRight.addEventListener('click', async () => { await prefRateBlindPair('prefer_right'); rerenderPref(); });
      rTie.addEventListener('click', async () => { await prefRateBlindPair('tie'); rerenderPref(); });
      rUnsure.addEventListener('click', async () => { await prefRateBlindPair('unsure'); rerenderPref(); });
      rateRow.append(rLeft, rRight, rTie, rUnsure);
      blindBox.append(noteInB, rateRow);
    } else if (bp.status === 'rated' || bp.status === 'adopted') {
        const actRow = el('div', { class: 'ss-row ss-pref-blind-actions' });
        const aLeft = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-adopt-left' }, '采用甲为新作品副本');
        const aRight = el('button', { type: 'button', class: 'ss-btn', id: 'ss-pref-blind-adopt-right' }, '采用乙为新作品副本');
        const rvBtn = el('button', { type: 'button', class: 'ss-btn danger', id: 'ss-pref-blind-revoke' }, '撤回本次盲评');
        aLeft.addEventListener('click', async () => { await prefAdoptBlindDraft('left'); rerenderPref(); });
        aRight.addEventListener('click', async () => { await prefAdoptBlindDraft('right'); rerenderPref(); });
        rvBtn.addEventListener('click', async () => { await prefRevokeBlindPair(); rerenderPref(); });
        actRow.append(aLeft, aRight, rvBtn);
        const winnerLabel = bp.review?.winnerSlot === 'left'
          ? '草稿甲'
          : (bp.review?.winnerSlot === 'right' ? '草稿乙' : '无');
        blindBox.append(el('div', { class: 'ss-note', id: 'ss-pref-blind-unblinded' },
          `已解盲：评分「${prefOutcomeLabel(bp.review?.outcome)}」 · 获胜稿件「${winnerLabel}」（未自动写入任何偏好，旧作品不会被覆盖）`), actRow);
    if (bp.adoptedWork?.workId) {
          blindBox.append(el('a', {
            class: 'ss-btn ss-pref-adopted-link',
            id: 'ss-pref-blind-open-adopted',
            href: `/director?workId=${encodeURIComponent(bp.adoptedWork.workId)}&returnTo=${encodeURIComponent('/?studioCat=story_process#ss-pref-blind-box')}`,
          }, `打开新作品副本「${bp.adoptedWork.title}」（第 ${bp.adoptedWork.workRev} 版）↗`));
        }
      } else if (bp.status === 'revoked') {
        blindBox.append(el('div', { class: 'ss-note high', id: 'ss-pref-blind-revoked' }, '本次盲评已撤回（偏好与旧作品均保持不变）。'));
      }
      blindBox.append(el('div', { class: 'ss-wp-meta' }, bp.qualityClaimNotice));
    }
    wrap.append(blindBox);

    // History & Feedback revocation
    const histBox = el('details', { class: 'ss-details', id: 'ss-pref-history-box' });
    histBox.append(el('summary', {}, `显式反馈与撤回历史（${(d.feedback || []).length} 条）`));
    const fbUl = el('ul', { class: 'ss-wp-list' });
    for (const f of [...(d.feedback || [])].reverse()) {
      const li = el('li', {});
      const tagText = (f.explanations || []).map(prefExpLabel).join(' / ') || '未指明';
      const dimLbl = prefDimLabel(f.dimension);
      const valLbl = prefValueLabel(f.dimension, f.value);
      li.append(el('span', {}, `[${f.revoked ? '已撤回' : prefRatingLabel(f.rating)}] ${prefScopeLabel(f.scopeType, f.scopeRef)} · ${dimLbl}=${valLbl}（原因：${tagText}） `));
      if (!f.revoked) {
        const rv = el('button', { type: 'button', class: 'ss-btn', style: 'padding:1px 6px;font-size:0.68rem' }, '撤回');
        rv.addEventListener('click', async () => {
          await prefRunPost({ op: 'revoke_feedback', scopeType: f.scopeType, scopeRef: f.scopeRef, feedbackId: f.id });
          rerenderPref();
        });
        li.append(rv);
      }
      fbUl.append(li);
    }
    if (!(d.feedback || []).length) fbUl.append(el('li', {}, '暂无显式反馈记录'));
    histBox.append(fbUl);
    wrap.append(histBox);

    // Quality separation panel
    const qData = prefState.quality;
    const qBox = el('div', { class: 'ss-pref-card', id: 'ss-pref-quality-box' });
    qBox.append(el('strong', {}, '质量诊断（严格区分客观越界与主观反馈 / 盲测记录）'));
    if (qData) {
      qBox.append(el('div', { class: 'ss-note high' }, qData.honestyBanner));
      const qGrid = el('div', { class: 'ss-pref-compare-grid' });
      const prefDiagText = (raw) => {
        const s = String(raw || '');
        const m = s.match(/^([a-z_]+)=(.+)$/);
        if (m) return `${prefDimLabel(m[1])}：${prefValueLabel(m[1], m[2])}`;
        return humanizePrefText(s);
      };
      const mkQ = (t, items, cls = '') => {
        const c = el('div', { class: `ss-pref-compare-col ${cls}` });
        c.append(el('strong', {}, `${t}（${items.length}）`));
        const ul = el('ul', { class: 'ss-wp-list' });
        if (!items.length) ul.append(el('li', {}, '无'));
        for (const it of items.slice(0, 6)) {
          const outcomeZh = it.verdictLabel || prefOutcomeLabel(it.verdict);
          const isObjViolation = it.category === 'mechanical_violation'
            || it.category === 'causal_violation'
            || it.category === 'knowledge_violation';
          const rawLabel = isObjViolation
            ? prefWarningLabel(it)
            : (it.message
              ? humanizePrefText(it.message)
              : (it.kind === 'blind_evidence' && it.verdict
                ? `盲评记录：${outcomeZh}${it.note ? ` · ${humanizePrefText(it.note)}` : ''}`
                : (it.rating
                  ? `${prefRatingLabel(it.rating)} · ${prefScopeLabel(it.scopeType, it.scopeRef)} · ${prefDimLabel(it.dimension)}=${prefValueLabel(it.dimension, it.value)}${it.note ? ` · ${humanizePrefText(it.note)}` : ''}`
                  : `${prefDiagText(it.label)}${it.note ? ` · ${humanizePrefText(it.note)}` : ''}`)));
          const li = el('li', {}, rawLabel);
          if (Array.isArray(it.technicalIds) && it.technicalIds.length) {
            const techRows = [['关联编号', it.technicalIds.join('、')]];
            if (it.code) techRows.push(['诊断代码', it.code]);
            if (it.technicalDetail) techRows.push(['原始说明', it.technicalDetail]);
            li.append(stMakeTechDetails('技术详情（事件编号）', techRows));
          }
          ul.append(li);
        }
        c.append(ul);
        return c;
      };
      qGrid.append(
        mkQ('机械/结构违规', qData.mechanicalViolations || []),
        mkQ('因果环路违规', qData.causalViolations || []),
        mkQ('知识越界违规', qData.knowledgeViolations || []),
        mkQ('主观反馈（非盲）', qData.subjectiveFeedback || []),
        mkQ('新增盲测证据', qData.blindEvidence || []),
        mkQ('非盲/对照记录', qData.unblindedEvidence || []),
      );
      qBox.append(qGrid);
      const hb = qData.historicalBlindRecord;
      if (hb) {
        qBox.append(el('div', { class: 'ss-note', id: 'ss-pref-historical-blind' }, `历史盲测档案（只读）：${hb.note}`));
        if (hb.sourcePath) {
          qBox.append(stMakeTechDetails('技术信息（历史档案路径）', [['档案路径', hb.sourcePath]]));
        }
      }
    }
    wrap.append(qBox);

    if (parent) parent.append(wrap);
    return wrap;
  }

  const wpFetch = async (method, url, body = null) => {
    const opts = { method, headers: {}, cache: 'no-store' };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    try {
      const r = await fetch(url, opts);
      let d = null;
      try { d = await r.json(); } catch { d = { ok: false, code: 'BAD_JSON' }; }
      return { ok: r.ok, status: r.status, data: d };
    } catch (err) {
      return { ok: false, status: 0, data: { ok: false, code: 'FETCH_FAILED', message: err?.message || 'Network error' } };
    }
  };

  const wpProviderGate = (provResp) => {
    const prov = provResp?.provider || null;
    const disabled = prov?.enabled === false || provResp?.status === 'disabled';
    const incompatible = provResp?.compatible === false || provResp?.status === 'version_mismatch';
    return {
      prov,
      disabled,
      incompatible,
      blocked: disabled || incompatible,
      statusLabel: incompatible ? '版本不兼容' : (disabled ? '已停用' : '正常'),
    };
  };
  const wpIncompatibleBanner = (label) => `${label}版本不兼容 / 暂停预演和提交 / 草稿保留，恢复后请重新预演`;

  async function wpLoadWorld(nodeId = wpState.nodeId) {
    wpState.worldError = '';
    const prov = await wpFetch('GET', '/api/world-model/provider');
    if (prov.ok) {
      wpState.worldProvider = prov.data;
      if (wpProviderGate(prov.data).blocked) wpState.worldPlan = null;
    }
    const targetId = nodeId || wpState.nodeId || '';
    const res = await wpFetch('POST', '/api/world-model/resolve', {
      nodeId: targetId,
      observer: wpState.observer,
      purpose: 'inspect',
    });
    if (!res.ok) {
      wpState.worldResolved = null;
      if (res.data?.code === 'PROVIDER_DISABLED' || res.data?.code === 'PROVIDER_VERSION_MISMATCH') {
        wpState.worldPlan = null;
      }
      wpState.worldError = res.data?.code === 'PROVIDER_DISABLED'
        ? '世界提供者已停用：写入与推演已暂停，未提交草稿仍保留；独立人格编辑可继续使用。'
        : res.data?.code === 'PROVIDER_VERSION_MISMATCH'
          ? `世界提供者版本不兼容（${res.data.version}，需要主版本 ${res.data.expectedMajor}）：暂停预演和提交 / 草稿保留，恢复后请重新预演。`
          : `读取世界节点失败：${res.data?.code || res.status}`;
      return res;
    }
    wpState.worldResolved = res.data;
    wpState.nodeId = res.data.ref?.id || targetId;
    if (!wpState.worldDraft.from) wpState.worldDraft.from = wpState.nodeId;
    if (!wpState.worldDraft.to) {
      const other = res.data.relations?.outgoing?.[0]?.to || res.data.relations?.incoming?.[0]?.from || '';
      wpState.worldDraft.to = other || wpState.nodeId;
    }
    if (!wpState.worldDraft.deontic) wpState.worldDraft.deontic = (res.data.node?.deontic || []).join('\n');
    if (!wpState.worldDraft.summary) wpState.worldDraft.summary = res.data.node?.summary || '';
    if (!wpState.worldDraft.pressure) wpState.worldDraft.pressure = String(res.data.node?.pressure ?? 40);
    return res;
  }

  async function wpLoadOc(nodeId = wpState.ocNodeId, opts = {}) {
    const mode = opts.mode || wpState.ocEntryMode || 'standalone';
    const seq = ++wpState.ocRequestSeq;
    wpState.ocError = '';
    const prov = await wpFetch('GET', '/api/oc-sim/provider');
    if (seq !== wpState.ocRequestSeq) return { ok: false, stale: true };
    if (prov.ok) {
      wpState.ocProvider = prov.data;
      if (wpProviderGate(prov.data).blocked) wpState.ocPlan = null;
    }
    const targetId = String(nodeId ?? wpState.ocNodeId ?? '').trim();
    if (mode === 'bound' && !targetId) {
      wpState.ocResolved = null;
      wpState.ocNodeId = '';
      wpState.ocPlan = null;
      return { ok: false, code: 'UNLINKED_ACTOR' };
    }
    const res = await wpFetch('POST', '/api/oc-sim/resolve', {
      nodeId: targetId,
      observer: wpState.observer,
      purpose: 'inspect',
    });
    if (seq !== wpState.ocRequestSeq) return { ok: false, stale: true };
    if (!res.ok) {
      wpState.ocResolved = null;
      if (res.data?.code === 'PROVIDER_DISABLED' || res.data?.code === 'PROVIDER_VERSION_MISMATCH') {
        wpState.ocPlan = null;
      }
      wpState.ocError = res.data?.code === 'PROVIDER_DISABLED'
        ? '人格提供者已停用：写入与传播已暂停，未提交草稿仍保留；世界规则编辑可继续使用。'
        : res.data?.code === 'PROVIDER_VERSION_MISMATCH'
          ? `人格提供者版本不兼容（${res.data.version}，需要主版本 ${res.data.expectedMajor}）：暂停预演和提交 / 草稿保留，恢复后请重新预演。`
          : `读取人格节点失败：${res.data?.code || res.status}`;
      return res;
    }
    wpState.ocResolved = res.data;
    wpState.ocNodeId = res.data.ref?.id || targetId;
    if (!wpState.ocDraft.from) wpState.ocDraft.from = wpState.ocNodeId;
    if (!wpState.ocDraft.to) {
      const other = res.data.relations?.outgoing?.[0]?.to || res.data.relations?.incoming?.[0]?.from || '';
      wpState.ocDraft.to = other || wpState.ocNodeId;
    }
    if (!wpState.ocDraft.blindSpot) wpState.ocDraft.blindSpot = res.data.beliefs?.blindSpot || '';
    if (!wpState.ocDraft.autonomy) wpState.ocDraft.autonomy = String(res.data.values?.autonomy ?? 50);
    return res;
  }

  window.addEventListener('p1:oc-node-selected', async (ev) => {
    const det = ev?.detail;
    if (!det?.nodeId) return;
    wpResetOcTarget({
      nodeId: det.nodeId,
      mode: det.linkedActorId ? 'bound' : 'standalone',
      actorId: det.linkedActorId || '',
      studioRev: store.getState()?.snap?.studioRev ?? null,
    });
    if (det.linkedActorId) store.setSelected('actor', det.linkedActorId);
    if (det.openWorkbench) {
      wpState.tab = 'personality';
      store.setCat('oc_lab');
    }
    await wpLoadOc(det.nodeId);
    const old = document.getElementById('ss-wp-workbench');
    if (old && old.parentNode) old.replaceWith(renderWorldPersonalityCard(null, store.getState()));
    if (det.openWorkbench) {
      const wb = document.getElementById('ss-wp-workbench');
      if (wb) wb.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });

  window.addEventListener('p1:oc-lab-mutated', async (ev) => {
    wpState.ocPlan = null;
    await wpLoadOc(ev?.detail?.nodeId || wpState.ocNodeId);
    const old = document.getElementById('ss-wp-workbench');
    if (old && old.parentNode) old.replaceWith(renderWorldPersonalityCard(null, store.getState()));
  });

  function wpBuildWorldEdit() {
    const d = wpState.worldDraft;
    if (d.op === 'update_node_rule') {
      return {
        op: 'update_node_rule',
        nodeId: wpState.nodeId,
        deontic: String(d.deontic || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        summary: String(d.summary || '').trim(),
        pressure: Number(d.pressure),
      };
    }
    return {
      op: 'upsert_edge',
      from: String(d.from || wpState.nodeId).trim(),
      to: String(d.to || '').trim(),
      kind: d.kind || 'tensions',
      weight: Number(d.weight) || 12,
      label: String(d.label || '').trim() || `${d.kind || 'tensions'} 调整`,
    };
  }

  function wpBuildOcPatch() {
    const d = wpState.ocDraft;
    if (d.op === 'update_node') {
      return {
        op: 'update_node',
        nodeId: wpState.ocNodeId,
        beliefs: { blindSpot: String(d.blindSpot || '').trim() },
        values: { autonomy: Number(d.autonomy) || 50 },
        propagate: true,
      };
    }
    return {
      op: 'upsert_edge',
      from: String(d.from || wpState.ocNodeId).trim(),
      to: String(d.to || '').trim(),
      kind: d.kind || 'suspicion',
      weight: Number(d.weight) || 0.7,
      channel: String(d.channel || '传闻').trim(),
      process: String(d.process || '').trim(),
      propagate: true,
    };
  }

  function renderWorldPersonalityCard(parent, st) {
    const wrap = el('section', { class: 'ss-wp-shell', id: 'ss-wp-workbench', 'aria-label': '世界与主体人格工作台' });
    const head = el('div', { class: 'ss-wp-head' });
    const title = el('div', { class: 'ss-wp-title' });
    title.append(
      el('strong', {}, '01-02 世界规则与主体人格'),
      el('small', {}, `当前选中：${st.selected.kind || '未选'} / ${st.selected.id || st.snap?.activeActorId || '—'} · 视角：${wpState.observer === 'author' ? '作者' : '角色受限'}`),
    );
    const nav = el('div', { class: 'ss-row ss-wp-nav' });
    const tabW = el('button', { type: 'button', class: `ss-btn${wpState.tab === 'world' ? ' primary' : ''}`, id: 'ss-wp-tab-world' }, '世界节点与规则');
    const tabP = el('button', { type: 'button', class: `ss-btn${wpState.tab === 'personality' ? ' primary' : ''}`, id: 'ss-wp-tab-personality' }, '主体信念与人格');
    const obsSel = el('select', { class: 'ss-select', id: 'ss-wp-observer', 'aria-label': '观察视角' });
    obsSel.append(new Option('作者视角（全量）', 'author'), new Option('盟友视角（受限）', 'ally'), new Option('对手视角（受限）', 'rival'));
    obsSel.value = wpState.observer;
    const retBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-return-story' }, '返回故事/博弈（保留选区）');
    tabW.addEventListener('click', async () => { wpState.tab = 'world'; await wpLoadWorld(); rerenderWp(); });
    tabP.addEventListener('click', async () => { wpState.tab = 'personality'; await wpLoadOc(); rerenderWp(); });
    obsSel.addEventListener('change', async () => {
      wpState.observer = obsSel.value;
      await Promise.all([wpLoadWorld(), wpLoadOc()]);
      rerenderWp();
    });
    retBtn.addEventListener('click', () => {
      const back = wpState.returnContext || { cat: 'play', selectedKind: st.selected.kind, selectedId: st.selected.id, actorId: st.snap?.activeActorId || '' };
      if (back.selectedKind && back.selectedId) store.setSelected(back.selectedKind, back.selectedId);
      store.setCat(back.cat === 'world_sim' || back.cat === 'oc_lab' ? 'play' : (back.cat || 'play'));
      store.setNotice(`已返回 ${back.cat || 'play'}，保留当前选中对象 ${back.selectedId || back.actorId || '—'}`, 'ok');
    });
    nav.append(tabW, tabP, obsSel, retBtn);
    head.append(title, nav);
    wrap.append(head);

    const rerenderWp = () => {
      const old = document.getElementById('ss-wp-workbench');
      if (old && old.parentNode) old.replaceWith(renderWorldPersonalityCard(null, store.getState()));
    };

    const body = el('div', { class: 'ss-wp-grid' });
    const leftPane = el('div', { class: 'ss-wp-pane' });
    const rightPane = el('div', { class: 'ss-wp-pane' });

    if (wpState.tab === 'world') {
      const wg = wpProviderGate(wpState.worldProvider);
      const prov = wg.prov;
      const statusBar = el('div', { class: `ss-note${wg.blocked ? ' high' : ''}`, id: 'ss-wp-world-provider' });
      statusBar.append(
        el('div', {}, `提供者：${prov?.providerId || 'studio.world'} · 版本 ${prov?.version || '1.0.0'} · 状态：${wg.statusLabel} · simRev ${wpState.worldProvider?.simRev || '—'}`),
      );
      if (wg.incompatible) {
        statusBar.append(el('div', { class: 'ss-wp-meta', id: 'ss-wp-world-incompatible-note' }, wpIncompatibleBanner('世界提供者')));
      }
      const provBtns = el('div', { class: 'ss-row', style: 'margin-top:5px;flex-wrap:wrap;gap:5px' });
      const bDis = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-world-disable' }, '停用提供者');
      const bRep = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-world-replace' }, '替换(v2不兼容)');
      const bRec = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-world-recover' }, '恢复内置');
      bDis.addEventListener('click', async () => {
        const r = await wpFetch('POST', '/api/world-model/provider', { op: 'disable' });
        if (r.ok && wpProviderGate(r.data).blocked) { wpState.worldProvider = r.data; wpState.worldPlan = null; }
        await wpLoadWorld();
        rerenderWp();
      });
      bRep.addEventListener('click', async () => {
        const r = await wpFetch('POST', '/api/world-model/provider', { op: 'replace', providerId: 'studio.world.alt', version: '2.0.0' });
        if (r.ok && wpProviderGate(r.data).blocked) { wpState.worldProvider = r.data; wpState.worldPlan = null; }
        await wpLoadWorld();
        rerenderWp();
      });
      bRec.addEventListener('click', async () => {
        await wpFetch('POST', '/api/world-model/provider', { op: 'recover' });
        wpState.worldPlan = null;
        await wpLoadWorld();
        rerenderWp();
      });
      provBtns.append(bDis, bRep, bRec);
      statusBar.append(provBtns);
      leftPane.append(statusBar);

      if (wpState.worldError) {
        leftPane.append(el('div', { class: 'ss-note high', id: 'ss-wp-world-error' }, wpState.worldError));
      }

      const simRes = wpState.worldResolved;
      const pickRow = el('div', { class: 'ss-row', style: 'margin-bottom:6px' });
      const nodeIn = el('input', { class: 'ss-input', id: 'ss-wp-world-node-id', value: wpState.nodeId || 'inst_knights', placeholder: '节点 ID，如 inst_knights / act_jean' });
      const loadBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-world-load' }, '解析节点');
      loadBtn.addEventListener('click', async () => {
        wpState.nodeId = nodeIn.value.trim();
        wpState.worldDraft.deontic = '';
        wpState.worldDraft.summary = '';
        wpState.worldDraft.pressure = '';
        wpState.worldPlan = null;
        await wpLoadWorld(wpState.nodeId);
        rerenderWp();
      });
      pickRow.append(nodeIn, loadBtn);
      leftPane.append(pickRow);

      if (simRes?.ok) {
        const info = el('div', { class: 'ss-wp-facts', id: 'ss-wp-world-facts' });
        info.append(
          el('strong', {}, `${simRes.ref.label}（${simRes.ref.kind} · 拍 ${simRes.tick}）`),
          el('div', { class: 'ss-wp-meta' }, `态势：${simRes.stance || '—'} · 威胁 ${simRes.threatScore} / 支持 ${simRes.supportScore}`),
          el('div', { class: 'ss-wp-meta' }, `权限：${simRes.permissions.canEditRule ? '可改规则' : '只读'} / ${simRes.permissions.canEditRelation ? '可改关系' : '不可改关系'} · 来源：${simRes.sources.map((s) => s.id).join('、')}`),
        );
        const fList = el('ul', { class: 'ss-wp-list' });
        simRes.facts.forEach((f) => fList.append(el('li', {}, `[${f.kind} · ${f.visibility}] ${f.text}（${f.source}）`)));
        info.append(fList);
        const rHead = el('div', { class: 'ss-wp-meta' }, `关联边：入边 ${simRes.relations.incoming.length} / 出边 ${simRes.relations.outgoing.length}`);
        info.append(rHead);
        leftPane.append(info);
      }

      const d = wpState.worldDraft;
      const opSel = el('select', { class: 'ss-select', id: 'ss-wp-world-op', 'aria-label': '编辑类型' });
      opSel.append(new Option('编辑关系连线 (upsert_edge)', 'upsert_edge'), new Option('编辑节点规则/规范 (update_node_rule)', 'update_node_rule'));
      opSel.value = d.op;
      opSel.addEventListener('change', () => { d.op = opSel.value; wpState.worldPlan = null; rerenderWp(); });
      rightPane.append(el('label', { class: 'ss-field' }, '编辑操作', opSel));

      if (d.op === 'upsert_edge') {
        const fromIn = el('input', { class: 'ss-input', id: 'ss-wp-edge-from', value: d.from });
        const toIn = el('input', { class: 'ss-input', id: 'ss-wp-edge-to', value: d.to });
        const kindSel = el('select', { class: 'ss-select', id: 'ss-wp-edge-kind' });
        ['tensions', 'supports', 'governs', 'initiates', 'terminates'].forEach((k) => kindSel.append(new Option(k, k)));
        kindSel.value = d.kind;
        const wIn = el('input', { class: 'ss-input', id: 'ss-wp-edge-weight', type: 'number', value: d.weight });
        const lIn = el('input', { class: 'ss-input', id: 'ss-wp-edge-label', value: d.label, placeholder: '关系说明' });
        fromIn.addEventListener('input', () => { d.from = fromIn.value; });
        toIn.addEventListener('input', () => { d.to = toIn.value; });
        kindSel.addEventListener('change', () => { d.kind = kindSel.value; });
        wIn.addEventListener('input', () => { d.weight = wIn.value; });
        lIn.addEventListener('input', () => { d.label = lIn.value; });
        rightPane.append(
          el('label', { class: 'ss-field' }, '源节点', fromIn),
          el('label', { class: 'ss-field' }, '目标节点', toIn),
          el('label', { class: 'ss-field' }, '关系类型', kindSel),
          el('label', { class: 'ss-field' }, '权重 (1-30)', wIn),
          el('label', { class: 'ss-field' }, '说明', lIn),
        );
      } else {
        const deIn = el('textarea', { class: 'ss-input', id: 'ss-wp-rule-deontic', rows: '3', placeholder: '每行一条，如 forbid:夜闹 / permit:自由交易 / obliged:巡防' });
        deIn.value = d.deontic;
        const sumIn = el('input', { class: 'ss-input', id: 'ss-wp-rule-summary', value: d.summary });
        const pIn = el('input', { class: 'ss-input', id: 'ss-wp-rule-pressure', type: 'number', value: d.pressure });
        deIn.addEventListener('input', () => { d.deontic = deIn.value; });
        sumIn.addEventListener('input', () => { d.summary = sumIn.value; });
        pIn.addEventListener('input', () => { d.pressure = pIn.value; });
        rightPane.append(
          el('label', { class: 'ss-field' }, '规范条款（deontic）', deIn),
          el('label', { class: 'ss-field' }, '摘要说明', sumIn),
          el('label', { class: 'ss-field' }, '压力值 (0-100)', pIn),
        );
      }

      const actRow = el('div', { class: 'ss-row', style: 'margin-top:8px;flex-wrap:wrap;gap:6px' });
      const prevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-world-preview' }, '预演后果（不写回）');
      const applyBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-wp-world-apply' }, '确认提交并生成回执');
      prevBtn.disabled = wg.blocked;
      applyBtn.disabled = wg.blocked || !wpState.worldPlan?.ok;
      prevBtn.addEventListener('click', async () => {
        if (wg.blocked) {
          wpState.worldPlan = null;
          wpState.worldError = wg.incompatible
            ? wpIncompatibleBanner('世界提供者')
            : '世界提供者已停用：暂停预演和提交 / 草稿保留，恢复后请重新预演。';
          rerenderWp();
          return;
        }
        wpState.worldError = '';
        const r = await wpFetch('POST', '/api/world-model/plan', {
          edit: wpBuildWorldEdit(),
          expectedSimRev: wpState.worldResolved?.simRev || null,
          previewTicks: Number(d.previewTicks) || 2,
          observer: wpState.observer,
        });
        if (!r.ok) {
          wpState.worldPlan = null;
          wpState.worldError = r.data?.code === 'PROVIDER_VERSION_MISMATCH'
            ? wpIncompatibleBanner('世界提供者')
            : `预演被阻止：${r.data?.code || r.status}（草稿已保留）`;
        } else {
          wpState.worldPlan = r.data;
          store.setActivity('preview', '世界规则预演（未写回）', 'world_plan');
        }
        rerenderWp();
      });
      applyBtn.addEventListener('click', async () => {
        if (wg.blocked) {
          wpState.worldPlan = null;
          wpState.worldError = wg.incompatible
            ? wpIncompatibleBanner('世界提供者')
            : '世界提供者已停用：暂停预演和提交 / 草稿保留，恢复后请重新预演。';
          rerenderWp();
          return;
        }
        if (!wpState.worldPlan?.plan) return;
        const cmdId = `wp_w_${wpState.worldPlan.planId}_${wpState.commandSeq}`;
        const r = await wpFetch('POST', '/api/world-model/apply', {
          plan: wpState.worldPlan.plan,
          commandId: cmdId,
          expectedSimRev: wpState.worldPlan.currentRev,
          authorization: { observer: wpState.observer },
        });
        if (!r.ok) {
          if (r.data?.code === 'PROVIDER_DISABLED' || r.data?.code === 'PROVIDER_VERSION_MISMATCH') {
            wpState.worldPlan = null;
          }
          wpState.worldError = r.data?.code === 'PROVIDER_VERSION_MISMATCH'
            ? wpIncompatibleBanner('世界提供者')
            : `提交失败：${r.data?.code || r.status}（草稿已保留）`;
        } else {
          wpState.commandSeq += 1;
          wpState.worldReceipt = r.data.receipt;
          wpState.worldPlan = null;
          store.setActivity('confirmed', `世界规则已确认 r${r.data.receipt?.afterRev ?? ''}`, 'world_apply');
          store.setNotice(`世界回执已确认：${r.data.receipt.commandId}`, 'ok');
          await wpLoadWorld(wpState.nodeId);
        }
        rerenderWp();
      });
      actRow.append(prevBtn, applyBtn);
      rightPane.append(actRow);

      if (wpState.worldPlan?.ok && !wg.blocked) {
        const pBox = el('div', { class: 'ss-note', id: 'ss-wp-world-plan' });
        pBox.append(
          el('strong', {}, `预演结果（未写回 · plan ${wpState.worldPlan.planId}）`),
          el('div', {}, wpState.worldPlan.consequences?.summary || ''),
        );
        rightPane.append(pBox);
      }
      if (wpState.worldReceipt) {
        const rBox = el('div', { class: 'ss-note ss-prov-public', id: 'ss-wp-world-receipt' });
        rBox.append(
          el('strong', {}, `已确认回执 · ${wpState.worldReceipt.commandId}`),
          el('div', {}, `${wpState.worldReceipt.summary}（rev ${wpState.worldReceipt.baseRev} → ${wpState.worldReceipt.afterRev}）`),
        );
        rightPane.append(rBox);
      }
    } else {
      const og = wpProviderGate(wpState.ocProvider);
      const prov = og.prov;
      const statusBar = el('div', { class: `ss-note${og.blocked ? ' high' : ''}`, id: 'ss-wp-oc-provider' });
      statusBar.append(
        el('div', {}, `提供者：${prov?.providerId || 'studio.personality'} · 版本 ${prov?.version || '1.0.0'} · 状态：${og.statusLabel} · ocRev ${wpState.ocProvider?.ocGraphRev || '—'}`),
      );
      if (og.incompatible) {
        statusBar.append(el('div', { class: 'ss-wp-meta', id: 'ss-wp-oc-incompatible-note' }, wpIncompatibleBanner('人格提供者')));
      }
      const provBtns = el('div', { class: 'ss-row', style: 'margin-top:5px;flex-wrap:wrap;gap:5px' });
      const bDis = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-disable' }, '停用提供者');
      const bRep = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-replace' }, '替换(v2不兼容)');
      const bRec = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-recover' }, '恢复内置');
      bDis.addEventListener('click', async () => {
        const r = await wpFetch('POST', '/api/oc-sim/provider', { op: 'disable' });
        if (r.ok && wpProviderGate(r.data).blocked) { wpState.ocProvider = r.data; wpState.ocPlan = null; }
        await wpLoadOc();
        rerenderWp();
      });
      bRep.addEventListener('click', async () => {
        const r = await wpFetch('POST', '/api/oc-sim/provider', { op: 'replace', providerId: 'studio.personality.alt', version: '2.0.0' });
        if (r.ok && wpProviderGate(r.data).blocked) { wpState.ocProvider = r.data; wpState.ocPlan = null; }
        await wpLoadOc();
        rerenderWp();
      });
      bRec.addEventListener('click', async () => {
        await wpFetch('POST', '/api/oc-sim/provider', { op: 'recover' });
        wpState.ocPlan = null;
        await wpLoadOc();
        rerenderWp();
      });
      provBtns.append(bDis, bRep, bRec);
      statusBar.append(provBtns);
      leftPane.append(statusBar);

      if (wpState.ocError) {
        leftPane.append(el('div', { class: 'ss-note high', id: 'ss-wp-oc-error' }, wpState.ocError));
      }

      const ocRes = wpState.ocResolved;
      const isBoundUnlinked = wpState.ocEntryMode === 'bound' && !wpState.ocNodeId;
      if (isBoundUnlinked) {
        const uBox = el('div', { class: 'ss-note high', id: 'ss-wp-oc-unlinked' });
        uBox.append(
          el('strong', {}, '当前选中角色尚未关联稳定人格节点'),
          el('div', {}, `角色 ${wpState.ocBoundActorId || '当前角色'} 当前没有明确关联的 OC 编号，已禁止展示其他人物或提交修改。请先返回角色卡在右侧属性检查器的“关联人物编号”中选择并点击“保存关联”。`),
        );
        const goStandalone = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-open-standalone', style: 'margin-top:6px' }, '改为独立编辑人格图谱');
        goStandalone.addEventListener('click', async () => {
          wpResetOcTarget({ nodeId: '', mode: 'standalone', actorId: '', studioRev: null });
          await wpLoadOc('', { mode: 'standalone' });
          rerenderWp();
        });
        uBox.append(goStandalone);
        leftPane.append(uBox);
      }
      const pickRow = el('div', { class: 'ss-row', style: 'margin-bottom:6px' });
      const ocIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-node-id', value: wpState.ocNodeId, placeholder: isBoundUnlinked ? '未关联（请先绑定角色或切至独立入口）' : '人格节点 ID' });
      const loadBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-load' }, '解析人格');
      loadBtn.addEventListener('click', async () => {
        const nextId = ocIn.value.trim();
        wpResetOcTarget({
          nodeId: nextId,
          mode: 'standalone',
          actorId: '',
          studioRev: null,
        });
        await wpLoadOc(nextId, { mode: 'standalone' });
        rerenderWp();
      });
      pickRow.append(ocIn, loadBtn);
      leftPane.append(pickRow);

      if (ocRes?.ok && !isBoundUnlinked) {
        const info = el('div', { class: 'ss-wp-facts', id: 'ss-wp-oc-facts' });
        info.append(
          el('strong', {}, `${ocRes.ref.label}（${ocRes.ref.kind} · 拍 ${ocRes.tick}）`),
          el('div', { class: 'ss-wp-meta' }, `价值观：自主 ${ocRes.values.autonomy ?? 50} / 秩序 ${ocRes.values.order ?? 50} / 守约 ${ocRes.values.pact ?? 50}`),
          el('div', { class: 'ss-wp-meta' }, `权限：${ocRes.permissions.canInspectPrivateBeliefs ? '含私密盲区' : '仅公开信念'} · 来源：${ocRes.sources.map((s) => s.id).join('、')}`),
        );
        const fList = el('ul', { class: 'ss-wp-list' });
        ocRes.facts.forEach((f) => fList.append(el('li', {}, `[${f.kind} · ${f.visibility}] ${f.text}`)));
        info.append(fList);
        leftPane.append(info);
      }

      const d = wpState.ocDraft;
      const opSel = el('select', { class: 'ss-select', id: 'ss-wp-oc-op', 'aria-label': '人格编辑类型' });
      opSel.append(new Option('编辑心理关系 (upsert_edge)', 'upsert_edge'), new Option('编辑信念/价值观 (update_node)', 'update_node'));
      opSel.value = d.op;
      opSel.addEventListener('change', () => { d.op = opSel.value; wpState.ocPlan = null; rerenderWp(); });
      rightPane.append(el('label', { class: 'ss-field' }, '编辑操作', opSel));

      if (d.op === 'upsert_edge') {
        const fromIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-from', value: d.from });
        const toIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-to', value: d.to });
        const kindSel = el('select', { class: 'ss-select', id: 'ss-wp-oc-kind' });
        ['suspicion', 'trust', 'conceal', 'conflict', 'debt', 'constrain'].forEach((k) => kindSel.append(new Option(k, k)));
        kindSel.value = d.kind;
        const wIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-weight', type: 'number', step: '0.1', value: d.weight });
        const chIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-channel', value: d.channel });
        fromIn.addEventListener('input', () => { d.from = fromIn.value; });
        toIn.addEventListener('input', () => { d.to = toIn.value; });
        kindSel.addEventListener('change', () => { d.kind = kindSel.value; });
        wIn.addEventListener('input', () => { d.weight = wIn.value; });
        chIn.addEventListener('input', () => { d.channel = chIn.value; });
        rightPane.append(
          el('label', { class: 'ss-field' }, '发起者', fromIn),
          el('label', { class: 'ss-field' }, '对象', toIn),
          el('label', { class: 'ss-field' }, '关系类型', kindSel),
          el('label', { class: 'ss-field' }, '权重 (0.1-1.5)', wIn),
          el('label', { class: 'ss-field' }, '传导渠道', chIn),
        );
      } else {
        const bsIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-blindspot', value: d.blindSpot });
        const auIn = el('input', { class: 'ss-input', id: 'ss-wp-oc-autonomy', type: 'number', value: d.autonomy });
        bsIn.addEventListener('input', () => { d.blindSpot = bsIn.value; });
        auIn.addEventListener('input', () => { d.autonomy = auIn.value; });
        rightPane.append(
          el('label', { class: 'ss-field' }, '认知盲区（作者私有）', bsIn),
          el('label', { class: 'ss-field' }, '自主价值观 (0-100)', auIn),
        );
      }

      const actRow = el('div', { class: 'ss-row', style: 'margin-top:8px;flex-wrap:wrap;gap:6px' });
      const prevBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wp-oc-preview' }, '预演传播后果（不写回）');
      const applyBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-wp-oc-apply' }, '确认提交并生成回执');
      const ocBoundBlocked = wpState.ocEntryMode === 'bound' && !wpState.ocNodeId;
      prevBtn.disabled = ocBoundBlocked || og.blocked;
      applyBtn.disabled = ocBoundBlocked || og.blocked || !wpState.ocPlan?.ok;
      prevBtn.addEventListener('click', async () => {
        if (wpState.ocEntryMode === 'bound' && !wpState.ocNodeId) {
          wpState.ocPlan = null;
          wpState.ocError = '当前选中角色尚未关联稳定人格节点，已阻止预演；请先保存关联或切换为独立编辑。';
          rerenderWp();
          return;
        }
        if (og.blocked) {
          wpState.ocPlan = null;
          wpState.ocError = og.incompatible
            ? wpIncompatibleBanner('人格提供者')
            : '人格提供者已停用：暂停预演和提交 / 草稿保留，恢复后请重新预演。';
          rerenderWp();
          return;
        }
        wpState.ocError = '';
        const boundExtra = wpState.ocEntryMode === 'bound' && wpState.ocBoundActorId
          ? { linkedActorId: wpState.ocBoundActorId, expectedRev: wpState.ocBoundStudioRev }
          : {};
        const r = await wpFetch('POST', '/api/oc-sim/plan', {
          patch: wpBuildOcPatch(),
          expectedOcGraphRev: wpState.ocResolved?.ocGraphRev || null,
          observer: wpState.observer,
          ...boundExtra,
        });
        if (!r.ok) {
          wpState.ocPlan = null;
          wpState.ocError = r.data?.code === 'STALE_OC_BINDING'
            ? '预演被阻止：STALE_OC_BINDING（角色关联已变更，未覆盖新绑定）'
            : r.data?.code === 'PROVIDER_VERSION_MISMATCH'
              ? wpIncompatibleBanner('人格提供者')
              : `预演被阻止：${r.data?.code || r.status}（草稿已保留）`;
        } else {
          wpState.ocPlan = r.data;
          store.setActivity('preview', '人格传播预演（未写回）', 'oc_plan');
        }
        rerenderWp();
      });
      applyBtn.addEventListener('click', async () => {
        if (wpState.ocEntryMode === 'bound' && !wpState.ocNodeId) {
          wpState.ocPlan = null;
          wpState.ocError = '当前选中角色尚未关联稳定人格节点，已阻止提交；请先保存关联或切换为独立编辑。';
          rerenderWp();
          return;
        }
        if (og.blocked) {
          wpState.ocPlan = null;
          wpState.ocError = og.incompatible
            ? wpIncompatibleBanner('人格提供者')
            : '人格提供者已停用：暂停预演和提交 / 草稿保留，恢复后请重新预演。';
          rerenderWp();
          return;
        }
        if (!wpState.ocPlan?.plan) return;
        const cmdId = `wp_o_${wpState.ocPlan.planId}_${wpState.commandSeq}`;
        const boundExtra = wpState.ocEntryMode === 'bound' && wpState.ocBoundActorId
          ? { linkedActorId: wpState.ocBoundActorId, expectedRev: wpState.ocBoundStudioRev }
          : {};
        const r = await wpFetch('POST', '/api/oc-sim/apply', {
          plan: wpState.ocPlan.plan,
          commandId: cmdId,
          expectedOcGraphRev: wpState.ocPlan.currentRev,
          authorization: { observer: wpState.observer },
          ...boundExtra,
        });
        if (!r.ok) {
          if (r.data?.code === 'PROVIDER_DISABLED' || r.data?.code === 'PROVIDER_VERSION_MISMATCH') {
            wpState.ocPlan = null;
          }
          wpState.ocError = r.data?.code === 'STALE_OC_BINDING'
            ? '提交失败：STALE_OC_BINDING（角色关联已变更，已拒绝错写）'
            : r.data?.code === 'PROVIDER_VERSION_MISMATCH'
              ? wpIncompatibleBanner('人格提供者')
              : `提交失败：${r.data?.code || r.status}（草稿已保留）`;
        } else {
          wpState.commandSeq += 1;
          wpState.ocReceipt = r.data.receipt;
          wpState.ocPlan = null;
          store.setActivity('confirmed', `人格图谱已确认 r${r.data.receipt?.afterRev ?? ''}`, 'oc_apply');
          store.setNotice(`人格回执已确认：${r.data.receipt.commandId}`, 'ok');
          await wpLoadOc(wpState.ocNodeId);
          window.dispatchEvent(new CustomEvent('p1:oc-graph-changed', { detail: { nodeId: wpState.ocNodeId } }));
        }
        rerenderWp();
      });
      actRow.append(prevBtn, applyBtn);
      rightPane.append(actRow);

      if (wpState.ocPlan?.ok && !og.blocked) {
        const pBox = el('div', { class: 'ss-note', id: 'ss-wp-oc-plan' });
        pBox.append(
          el('strong', {}, `预演结果（未写回 · plan ${wpState.ocPlan.planId}）`),
          el('div', {}, wpState.ocPlan.consequences?.summary || ''),
        );
        rightPane.append(pBox);
      }
      if (wpState.ocReceipt) {
        const rBox = el('div', { class: 'ss-note ss-prov-public', id: 'ss-wp-oc-receipt' });
        rBox.append(
          el('strong', {}, `已确认回执 · ${wpState.ocReceipt.commandId}`),
          el('div', {}, `${wpState.ocReceipt.summary}（rev ${wpState.ocReceipt.baseRev} → ${wpState.ocReceipt.afterRev}）`),
        );
        rightPane.append(rBox);
      }
    }

    body.append(leftPane, rightPane);
    wrap.append(body);
    if (parent) parent.append(wrap);
    return wrap;
  }

  const makeEventKey = (ev) => (ev?.id ? `${ev.id}@${ev.version || 1}` : '');
  const getReturnContext = (st = store.getState()) => ({
    cat: st.activeCat || 'gamelet',
    selectedKind: st.selected?.kind || '',
    selectedId: st.selected?.id || '',
    actorId: st.snap?.activeActorId || '',
    sceneId: st.snap?.activeSceneId || '',
    eventKey: selectedEventKey || '',
  });
  const saveReturnContext = (ctx) => {
    try { sessionStorage.setItem(STUDIO_CTX_KEY, JSON.stringify(ctx)); } catch { /* ignore */ }
  };
  const restoreReturnContext = () => {
    let ctx = null;
    if (pageScope && pageScope.cat) {
      const q = new URLSearchParams(location.search);
      return {
        cat: pageScope.cat,
        selectedKind: q.get('selectedKind') || '',
        selectedId: q.get('selectedId') || '',
        actorId: q.get('actorId') || '',
        sceneId: q.get('sceneId') || '',
        eventKey: q.get('eventKey') || '',
      };
    }
    try {
      const q = new URLSearchParams(location.search);
      const fromUrl = q.get('studioCat') || q.get('returnCat');
      if (fromUrl) {
        ctx = {
          cat: fromUrl,
          selectedKind: q.get('selectedKind') || '',
          selectedId: q.get('selectedId') || '',
          actorId: q.get('actorId') || '',
          sceneId: q.get('sceneId') || '',
          eventKey: q.get('eventKey') || '',
        };
      }
    } catch { /* ignore */ }
    if (!ctx) {
      try {
        const raw = sessionStorage.getItem(STUDIO_CTX_KEY);
        if (raw) {
          ctx = JSON.parse(raw);
          sessionStorage.removeItem(STUDIO_CTX_KEY);
        }
      } catch { /* ignore */ }
    }
    return ctx;
  };
  const buildReturnHref = (ctx) => {
    const q = new URLSearchParams();
    if (ctx.cat) q.set('studioCat', ctx.cat);
    if (ctx.selectedKind) q.set('selectedKind', ctx.selectedKind);
    if (ctx.selectedId) q.set('selectedId', ctx.selectedId);
    if (ctx.actorId) q.set('actorId', ctx.actorId);
    if (ctx.sceneId) q.set('sceneId', ctx.sceneId);
    if (ctx.eventKey) q.set('eventKey', ctx.eventKey);
    return `/?${q.toString()}`;
  };
  const findEventForContext = (snap, actorId, preferredKey = '') => {
    const events = Array.isArray(snap?.gameletEvents) ? snap.gameletEvents : [];
    if (preferredKey) {
      const hit = events.find(e => makeEventKey(e) === preferredKey);
      if (hit) return hit;
    }
    if (actorId) {
      const actorEvents = events.filter(e => e.actorId === actorId);
      if (actorEvents.length) return actorEvents[actorEvents.length - 1];
    }
    return null;
  };
  async function saveGameletEventAsWork(ev, btn) {
    if (!ev || !ev.canSave || savingProvenanceKey) return;
    const key = makeEventKey(ev);
    const snap = store.getState().snap;
    const ctx = {
      ...getReturnContext(store.getState()),
      actorId: ev.actorId || snap?.activeActorId || '',
      sceneId: ev.sceneId || snap?.activeSceneId || '',
      eventKey: key,
    };
    selectedEventKey = key;
    saveReturnContext(ctx);
    savingProvenanceKey = key;
    if (btn) btn.disabled = true;
    try {
      const catalogRes = await fetch('/api/works?catalog=1', { cache: 'no-store' });
      const catalog = await catalogRes.json();
      if (!catalogRes.ok || !catalog.projectId || !catalog.preset) {
        throw new Error(catalog.code || 'CATALOG_UNAVAILABLE');
      }
      const cmdStoreKey = `p1_prov_cmd_v1:${catalog.projectId}:${catalog.preset}:${key}`;
      let commandId = '';
      try { commandId = sessionStorage.getItem(cmdStoreKey) || ''; } catch { /* ignore */ }
      if (!commandId) {
        commandId = (globalThis.crypto?.randomUUID?.() || `prov-${Date.now()}-${Math.random().toString(16).slice(2)}`);
        try { sessionStorage.setItem(cmdStoreKey, commandId); } catch { /* ignore */ }
      }
      const title = (ev.title || '博弈获准片段').slice(0, 48);
      const res = await fetch('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'copy',
          preset: catalog.preset,
          projectId: catalog.projectId,
          epoch: snap?.epoch || 'studio-prov',
          commandId,
          title,
          sourceEventId: ev.id,
          sourceVersion: ev.version,
        }),
      });
      const saved = await res.json();
      if (!res.ok || !saved.workId) {
        const msg = saved.code === 'SOURCE_NOT_PUBLIC' ? '该事件非公开，服务端已拒绝另存'
          : saved.code === 'SOURCE_TRACE_MISSING' ? '对应场景痕迹已缺失，服务端已阻止绑定'
          : saved.code === 'SOURCE_CONTAINS_SECRET' ? '正文含私密内容，服务端已阻止公开另存'
          : `另存未完成：${saved.code || `HTTP_${res.status}`}`;
        store.setNotice(msg, 'warn');
        await store.refresh();
        return;
      }
      const returnUrl = buildReturnHref(ctx);
      const dirUrl = `/director?workId=${encodeURIComponent(saved.workId)}&returnTo=${encodeURIComponent(returnUrl)}`;
      store.setNotice(saved.replayed ? '已复用原回执打开独立作品' : '已按获准来源另存为独立作品', 'ok');
      location.assign(dirUrl);
    } catch (err) {
      store.setNotice(`另存失败：${err?.message || '网络错误'}`, 'warn');
    } finally {
      savingProvenanceKey = '';
      if (btn) btn.disabled = !ev.canSave;
    }
  }
  function renderProvenanceBlock(ev, { compact = false, onSelect = null, label = '事件来源与公开状态' } = {}) {
    const box = el('div', {
      class: `ss-note${ev?.canSave ? ' ss-prov-public' : ' high ss-prov-blocked'}`,
      'data-prov-card': ev ? makeEventKey(ev) : 'none',
      'data-prov-can-save': String(Boolean(ev?.canSave)),
    });
    if (!ev) {
      box.append(
        el('div', { class: 'ss-card-head' }, label),
        el('div', { class: 'ss-prov-reason', 'data-prov-reason': 'NO_ACTOR_EVENT' }, '当前角色尚无已结算的绑定博弈事件（无 actor-bound event），无法另存为独立作品。'),
      );
      const btn = el('button', {
        type: 'button', class: 'ss-btn', disabled: '',
        'data-prov-save': '', 'aria-disabled': 'true',
      }, '将获准片段另存为独立作品');
      box.append(btn);
      return box;
    }
    const isSelected = selectedEventKey === makeEventKey(ev);
    if (isSelected) box.classList.add('is-selected');
    const hd = el('div', { class: 'ss-card-head' });
    hd.append(
      el('strong', {}, `${ev.title || '博弈结算事件'} · v${ev.version}`),
      el('span', {
        class: `ss-pill ${ev.canSave ? 'ss-pill-public' : 'emerged'}`,
        'data-prov-visibility': ev.visibility,
        'data-prov-status': ev.canSave ? 'public' : (ev.blockCode || 'blocked'),
      }, ev.canSave ? '可公开 · 已核准' : (ev.visibility === 'public' ? '暂不可公开另存' : '不可公开（私密）')),
    );
    box.append(hd);
    const meta = el('div', { class: 'ss-prov-meta' });
    meta.textContent = `来源：${ev.sceneName || ev.sceneId || '未知场景'} · 第 ${ev.tick ?? 0} 拍 · ${ev.id} (v${ev.version})`;
    box.append(meta);
    if (ev.canSave) {
      box.append(el('div', { class: 'ss-prov-preview' }, `获准公开片段：${ev.publicText}`));
    } else {
      box.append(el('div', {
        class: 'ss-prov-reason',
        'data-prov-reason': ev.blockCode || 'BLOCKED',
      }, `不可另存原因：${ev.blockReason || '非公开或来源缺失'}`));
      if (!compact && ev.publicText) {
        box.append(el('div', { class: 'ss-prov-meta' }, `摘要：${ev.summary || ev.publicText}`));
      }
    }
    const actions = el('div', { class: 'ss-row ss-prov-actions' });
    if (onSelect) {
      const selBtn = el('button', {
        type: 'button', class: `ss-btn${isSelected ? ' primary' : ''}`,
        'data-prov-select': makeEventKey(ev),
      }, isSelected ? '已选中此事件' : '选中此事件');
      selBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectedEventKey = makeEventKey(ev);
        onSelect(ev);
      });
      actions.append(selBtn);
    }
    const saveBtn = el('button', {
      type: 'button',
      class: `ss-btn${ev.canSave ? ' primary' : ''}`,
      'data-prov-save': makeEventKey(ev),
      'aria-disabled': String(!ev.canSave),
      ...(ev.canSave ? {} : { disabled: '' }),
    }, '将获准片段另存为独立作品');
    if (ev.canSave) {
      saveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        saveGameletEventAsWork(ev, saveBtn);
      });
    }
    actions.append(saveBtn);
    box.append(actions);
    return box;
  }

  const legacyHome = el('div', { id: 'ss-legacy-pool', hidden: '' });
  const legacySlot = el('div', { id: 'ss-legacy-slot', hidden: '' });

  const getLegacy = () => {
    if (!activeLegacyNodes) {
      const panels = {};
      for (const spec of LEGACY_DOM_PANELS) {
        const node = document.getElementById(spec.domId);
        if (!node) continue;
        if (scopedKeepPanels && !scopedKeepPanels.has(spec.id)) {
          node.remove();
          continue;
        }
        panels[spec.id] = node;
      }
      activeLegacyNodes = {
        topbar: theater.querySelector('.topbar-minimal'),
        shell: document.getElementById('rm-studio-shell'),
        status: document.getElementById('rm-status-bar'),
        leftDock: document.getElementById('rm-left-dock'),
        dbDrawer: document.getElementById('rm-db-drawer'),
        panels,
      };
    }
    return activeLegacyNodes;
  };

  // Mount clean 4-zone CSS Grid shell above legacy DOM (legacy stage stays reusable for 'play' mode).
  const app = el('div', {
    class: `ss-app${isStrippedStandalone ? ' is-stripped-shell' : ''}`,
    id: 'ss-app',
    ...(isStrippedStandalone ? { 'data-standalone-route': pageScope.route } : {}),
  });
  const topbar = el('header', { class: 'ss-topbar', id: 'ss-topbar' });
  const contextBar = el('div', {
    class: 'ss-context-bar',
    id: 'ss-context-bar',
    role: 'region',
    'aria-label': '工作台当前上下文与状态',
  });
  const backboneBar = el('div', {
    class: 'ss-backbone-bar',
    id: 'ss-backbone-bar',
    role: 'region',
    'aria-label': '主干运行状态',
  });
  const noticeBar = el('div', { class: 'ss-notice', id: 'ss-notice', hidden: '' });
  const body = el('div', { class: 'ss-body' });
  const left = el('aside', { class: 'ss-left', id: 'ss-left', 'aria-label': '功能分类树' });
  const navSearch = el('input', {
    type: 'search', class: 'ss-input ss-nav-search', id: 'ss-nav-search',
    placeholder: '搜索功能… (Ctrl+K)', 'aria-label': '搜索功能',
  });
  navSearch.addEventListener('input', applyNavFilter);
  navSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { navSearch.value = ''; applyNavFilter(); navSearch.blur(); }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      openMenu();
      navSearch.select();
    }
  });
  const center = el('main', { class: 'ss-center', id: 'ss-center' });
  const right = el('aside', { class: 'ss-right', id: 'ss-right', 'aria-label': '属性检查器' });
  const timeline = el('section', { class: 'ss-timeline', id: 'ss-timeline', 'aria-label': '纯摆放剪辑轴' });
  const modalHost = el('div', { id: 'ss-modal-host' });

  // Persistent monitor container (canvas is created ONCE and never destroyed on state updates).
  const monBox = el('div', { class: 'ss-monitor-box', id: 'ss-monitor-box' });
  const canvas = el('canvas', { class: 'ss-monitor-canvas', id: 'ss-monitor-canvas' });
  const transport = el('div', { class: 'ss-transport' });
  const trLeft = el('div', { class: 'ss-row' });
  const btnPlay = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-btn-play' }, '▶ 播放');
  const btnZero = el('button', { type: 'button', class: 'ss-btn' }, '回开头');
  const speedSel = el('select', { class: 'ss-select', style: 'width:auto' });
  [['0.5', '0.5x'], ['1', '1x'], ['2', '2x']].forEach(([v, l]) => speedSel.append(el('option', { value: v }, l)));
  speedSel.value = '1';
  const tickBadge = el('span', { class: 'ss-pill', id: 'ss-mon-tick' }, 't=0.00');
  trLeft.append(btnPlay, btnZero, speedSel, tickBadge);
  const trRight = el('div', { class: 'ss-row' });
  const btnDoorSfx = el('button', { type: 'button', class: 'ss-btn' }, '门声');
  const btnPulseSfx = el('button', { type: 'button', class: 'ss-btn' }, '警戒音');
  trRight.append(btnDoorSfx, btnPulseSfx);
  transport.append(trLeft, trRight);
  monBox.append(canvas, transport);

  const stageSlot = el('div', { class: 'ss-stage-slot', id: 'ss-stage-slot', hidden: '' });
  const playDrawer = el('aside', {
    class: 'ss-play-drawer',
    id: 'ss-play-drawer',
    'aria-label': '舞台工具与状态抽屉',
    hidden: '',
  });
  const playDrawerHead = el('div', { class: 'ss-play-drawer-head' });
  const playDrawerTitle = el('strong', {}, '舞台工具与状态');
  const playDrawerClose = el('button', { type: 'button', class: 'ss-btn', id: 'ss-play-drawer-close' }, '收起');
  playDrawerHead.append(playDrawerTitle, playDrawerClose);
  const playDrawerBody = el('div', { class: 'ss-play-drawer-body', id: 'ss-play-drawer-body' });
  playDrawer.append(playDrawerHead, playDrawerBody);

  const cardHost = el('div', { id: 'ss-card-host' });
  center.append(monBox, stageSlot, legacySlot, cardHost);
  center.append(legacyHome);

  // Moveable play-stage extras (status, map, quick tools, media, dock) when in play mode.
  // They stay in the DOM inside playDrawerBody when collapsed, keeping all capabilities alive.
  let playDrawerOpen = false;
  let playToolsMounted = false;
  const playRestoreAnchors = new Map();
  const PLAY_DRAWER_SECTIONS = [
    { key: 'presets', title: '剧本', sel: '.topbar-minimal' },
    { key: 'story', title: '剧作', sel: '#sg-mini-hud' },
    { key: 'debug', title: '调试', sel: '#gear-mini-hud' },
    { key: 'mode', title: '当前模式', sel: '#orange-mode-badge' },
    { key: 'status', title: '实时状态', sel: '#orange-nested-ui' },
    { key: 'detail', title: '场景信息', sel: '#rm-status-bar' },
    { key: 'map', title: '地点与事件格', sel: '#vn-event-map' },
    { key: 'tools', title: '快捷操作与存档', sel: '.vn-quick-tools' },
    { key: 'media', title: '换图与转场', sel: '.vn-quick-media' },
    { key: 'dock', title: '功能图标坞', sel: '.vn-corner-dock' },
    { key: 'lore', title: '世界书 · 资料与知情范围', sel: '#rp-lore-editor' },
  ];
  const syncPlayDrawer = () => {
    const isPlay = store.getState().activeCat === 'play';
    playDrawer.hidden = !isPlay || !playDrawerOpen;
    app.classList.toggle('play-drawer-open', isPlay && playDrawerOpen);
    const btn = document.getElementById('ss-btn-play-tools');
    if (btn) {
      btn.setAttribute('aria-expanded', String(playDrawerOpen));
      btn.classList.toggle('primary', playDrawerOpen);
      btn.textContent = playDrawerOpen ? '收起工具栏' : '展开工具栏';
    }
  };
  const setPlayDrawerOpen = (open) => {
    playDrawerOpen = Boolean(open);
    syncPlayDrawer();
  };
  playDrawerClose.addEventListener('click', () => setPlayDrawerOpen(false));

  const mountPlayToolsToDrawer = () => {
    if (playToolsMounted) return;
    playDrawerBody.replaceChildren();
    for (const sec of PLAY_DRAWER_SECTIONS) {
      const node = sec.key === 'lore' ? document.querySelector(sec.sel) : stageSlot.querySelector(sec.sel);
      if (!node) continue;
      if (!playRestoreAnchors.has(node)) {
        const marker = document.createComment(`anchor:${sec.key}`);
        node.parentNode?.insertBefore(marker, node);
        playRestoreAnchors.set(node, marker);
      }
      const box = el('div', { class: 'ss-play-sec', 'data-play-sec': sec.key });
      box.append(el('div', { class: 'ss-play-sec-title' }, sec.title), node);
      playDrawerBody.append(box);
    }
    const toast = document.getElementById('vn-toast');
    if (toast) {
      if (!playRestoreAnchors.has(toast)) {
        const marker = document.createComment('anchor:toast');
        toast.parentNode?.insertBefore(marker, toast);
        playRestoreAnchors.set(toast, marker);
      }
      stageSlot.querySelector('.vn-speaker-row')?.append(toast);
    }
    playToolsMounted = true;
  };
  const restorePlayToolsFromDrawer = () => {
    if (!playToolsMounted) return;
    for (const [node, marker] of playRestoreAnchors.entries()) {
      if (marker.parentNode) marker.parentNode.insertBefore(node, marker);
    }
    playDrawerBody.replaceChildren();
    playToolsMounted = false;
  };

  const mobileMq = window.matchMedia('(max-width: 760px)');
  const isMobile = () => mobileMq.matches;
  const mobileDrawers = { left: false, right: false, timeline: false };
  let drawerReturnFocus = null;
  let mobileBackdrop = null;
  let mobileDrawerButtons = { left: null, right: null, timeline: null };
  let lastMobileState = isMobile();

  function syncMobileDrawers() {
    const mobile = isMobile();
    app.classList.toggle('is-mobile', mobile);
    if (!mobile) {
      mobileDrawers.left = false;
      mobileDrawers.right = false;
      mobileDrawers.timeline = false;
    }
    const anyOpen = mobile && (mobileDrawers.left || mobileDrawers.right || mobileDrawers.timeline);
    app.classList.toggle('ss-drawer-open', anyOpen);
    app.classList.toggle('ss-mobile-left-open', mobile && mobileDrawers.left);
    app.classList.toggle('ss-mobile-right-open', mobile && mobileDrawers.right);
    app.classList.toggle('ss-mobile-tl-open', mobile && mobileDrawers.timeline);
    if (mobileBackdrop) mobileBackdrop.hidden = !anyOpen;
    if (mobileDrawerButtons.left) mobileDrawerButtons.left.setAttribute('aria-expanded', String(mobile && mobileDrawers.left));
    if (mobileDrawerButtons.right) mobileDrawerButtons.right.setAttribute('aria-expanded', String(mobile && mobileDrawers.right));
    if (mobileDrawerButtons.timeline) mobileDrawerButtons.timeline.setAttribute('aria-expanded', String(mobile && mobileDrawers.timeline));
  }

  function closeMobileDrawers({ restoreFocus = false } = {}) {
    const hadAny = mobileDrawers.left || mobileDrawers.right || mobileDrawers.timeline;
    mobileDrawers.left = false;
    mobileDrawers.right = false;
    mobileDrawers.timeline = false;
    syncMobileDrawers();
    if (hadAny && restoreFocus && drawerReturnFocus?.isConnected) {
      try { drawerReturnFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    drawerReturnFocus = null;
  }

  function openMobileDrawer(name, openerEl = null) {
    if (!isMobile()) return;
    drawerReturnFocus = openerEl || document.activeElement;
    mobileDrawers.left = name === 'left';
    mobileDrawers.right = name === 'right';
    mobileDrawers.timeline = name === 'timeline';
    if (name === 'timeline' && !store.getState().timelineOpen) store.setTimelineOpen(true);
    closeMenu();
    setPlayDrawerOpen(false);
    syncMobileDrawers();
    const target = name === 'left' ? left : name === 'right' ? right : timeline;
    const closeBtn = target.querySelector('.ss-drawer-close');
    if (closeBtn) {
      try { closeBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  function toggleMobileDrawer(name, openerEl = null) {
    if (!isMobile()) return;
    if (mobileDrawers[name]) closeMobileDrawers({ restoreFocus: true });
    else openMobileDrawer(name, openerEl);
  }

  const mkMobileDrawerHead = (title, drawerName) => {
    const hd = el('div', { class: 'ss-drawer-head' });
    const cls = el('button', { type: 'button', class: 'ss-btn ss-drawer-close', 'data-drawer-close': drawerName, 'aria-label': `收起${title}` }, '收起');
    cls.addEventListener('click', () => closeMobileDrawers({ restoreFocus: true }));
    hd.append(el('strong', {}, title), cls);
    return hd;
  };
  const leftDrawerHead = mkMobileDrawerHead('功能导航', 'left');
  const rightDrawerHead = mkMobileDrawerHead('属性检查器', 'right');
  mobileBackdrop = el('div', { class: 'ss-drawer-backdrop', id: 'ss-drawer-backdrop', hidden: '' });
  mobileBackdrop.addEventListener('click', () => closeMobileDrawers({ restoreFocus: true }));

  const mkSplit = (cls, id, orient, title) => el('div', {
    class: cls, id, role: 'separator', 'aria-orientation': orient, title,
  });
  const splitL = mkSplit('ss-split-v', 'ss-split-left', 'vertical', '拖拉调整左栏宽度');
  const splitR = mkSplit('ss-split-v', 'ss-split-right', 'vertical', '拖拉调整右栏宽度');
  const splitT = mkSplit('ss-split-h', 'ss-split-tl', 'horizontal', '拖拉调整时间轴高度');
  body.append(left, splitL, center, splitR, right);
  app.append(topbar, contextBar, backboneBar, noticeBar, body, splitT, timeline, playDrawer, mobileBackdrop);
  if (isStrippedStandalone) {
    [left, splitL, splitR, right, splitT, timeline, contextBar, backboneBar, playDrawer, monBox, stageSlot]
      .forEach((n) => n.remove());
  }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (mobileMoreMenuOpen) {
      closeMobileMoreMenu({ restoreFocus: true });
      return;
    }
    if (mobileDrawers.left || mobileDrawers.right || mobileDrawers.timeline) {
      closeMobileDrawers({ restoreFocus: true });
      return;
    }
    if (!playDrawer.hidden) setPlayDrawerOpen(false);
  });
  document.addEventListener('click', (event) => {
    if (!mobileMoreMenuOpen) return;
    if (mobileMoreMenuEl?.contains(event.target) || mobileMoreBtnEl?.contains(event.target)) return;
    closeMobileMoreMenu();
  });
  mobileMq.addEventListener?.('change', () => {
    const next = isMobile();
    if (next !== lastMobileState) {
      lastMobileState = next;
      if (!next) closeMobileDrawers({ restoreFocus: false });
      else syncMobileDrawers();
      renderTopbar(store.getState());
    }
  });
  syncMobileDrawers();

  // Draggable splitters + pane collapse, persisted in localStorage ('p1_ss_layout_v1').
  const LAYOUT_KEY = 'p1_ss_layout_v1';
  const layout = { leftW: null, rightW: null, tlH: null, hideLeft: false, hideRight: false };
  try { Object.assign(layout, JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}')); } catch { /* ignore */ }
  const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const saveLayout = () => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* ignore */ } };
  function applyLayout() {
    const set = (k, v, lo, hi) => {
      if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
        app.style.setProperty(k, `${clampN(Number(v), lo, hi)}px`);
      } else app.style.removeProperty(k);
    };
    set('--ss-left-w', layout.leftW, 130, 380);
    set('--ss-right-w', layout.rightW, 180, 480);
    set('--ss-tl-h', layout.tlH, 40, 420);
    app.classList.toggle('no-left', Boolean(layout.hideLeft));
    app.classList.toggle('no-right', Boolean(layout.hideRight));
  }
  function bindSplit(node, axis, sign, key, lo, hi, startSize) {
    node.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const start = axis === 'x' ? e.clientX : e.clientY;
      const base = startSize();
      node.classList.add('is-drag');
      try { node.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      const move = (ev) => {
        const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
        layout[key] = clampN(Math.round(base + sign * d), lo, hi);
        applyLayout();
      };
      const up = () => {
        node.classList.remove('is-drag');
        node.removeEventListener('pointermove', move);
        node.removeEventListener('pointerup', up);
        node.removeEventListener('pointercancel', up);
        saveLayout();
      };
      node.addEventListener('pointermove', move);
      node.addEventListener('pointerup', up);
      node.addEventListener('pointercancel', up);
    });
    node.addEventListener('dblclick', () => { layout[key] = null; applyLayout(); saveLayout(); });
  }
  bindSplit(splitL, 'x', 1, 'leftW', 130, 380, () => left.getBoundingClientRect().width);
  bindSplit(splitR, 'x', -1, 'rightW', 180, 480, () => right.getBoundingClientRect().width);
  bindSplit(splitT, 'y', -1, 'tlH', 40, 420, () => timeline.getBoundingClientRect().height);
  splitT.addEventListener('pointerdown', () => { if (!store.getState().timelineOpen) store.setTimelineOpen(true); });
  const togglePane = (key) => { layout[key] = !layout[key]; applyLayout(); saveLayout(); renderTopbar(store.getState()); };
  applyLayout();
  theater.prepend(app);
  document.body.append(modalHost);

  // Ensure legacy #governor-hud stays hidden inside legacyHome when studio shell owns the viewport
  // so it never renders below #ss-app or overlaps mobile/desktop bottom space.
  const ensureLegacyHudHidden = () => {
    const legacyHud = document.getElementById('governor-hud');
    if (legacyHud && legacyHud.parentNode !== legacyHome && !legacySlot.contains(legacyHud)) {
      legacyHome.append(legacyHud);
    }
    if (legacyHud) {
      legacyHud.hidden = true;
      legacyHud.inert = true;
    }
  };
  ensureLegacyHudHidden();

  // Move existing RP stage nodes smoothly into stageSlot when 'play' is active (zero duplication).
  const syncLegacyVisibility = (cat) => {
    const L = getLegacy();
    const isPlay = cat === 'play';
    if (L.leftDock) L.leftDock.hidden = true;
    ensureLegacyHudHidden();
    const spec = findLegacyPanelById(cat);
    const wantIds = new Set();
    if (spec) wantIds.add(spec.id);
    for (const ps of LEGACY_DOM_PANELS) {
      const node = L.panels[ps.id];
      if (!node) continue;
      if (wantIds.has(ps.id)) {
        if (node.parentNode !== legacySlot) legacySlot.append(node);
        node.hidden = false;
      } else {
        if (node.parentNode !== legacyHome) legacyHome.append(node);
        node.hidden = true;
      }
    }
    if (isStrippedStandalone) {
      L.shell?.remove();
      L.topbar?.remove();
      L.status?.remove();
      L.leftDock?.remove();
      L.dbDrawer?.remove();
      const legacyHud = document.getElementById('governor-hud');
      if (legacyHud) legacyHud.remove();
      const legacyOther = ['detail-drawer', 'log-drawer', 'project-hub-drawer', 'vn-shortcuts', 'p1-view-switcher'];
      for (const oid of legacyOther) document.getElementById(oid)?.remove();
      legacySlot.hidden = wantIds.size === 0;
      legacyHome.remove();
      if (pageScope?.route === '/world' || pageScope?.route === '/story-map') {
        const keepSet = scopedKeepPanels || new Set();
        for (const ps of LEGACY_DOM_PANELS) {
          if (!keepSet.has(ps.id)) document.getElementById(ps.domId)?.remove();
        }
        if (pageScope.route === '/world') {
          for (const wid of ['smv-factors-panel', 'smv-mode-machine-panel', 'smv-four-axis-panel', 'qr-blind-review-panel']) {
            document.getElementById(wid)?.remove();
          }
        }
      }
      return;
    }
    legacySlot.hidden = wantIds.size === 0;
    if (L.topbar) {
      L.topbar.hidden = !isPlay;
      if (isPlay && !playToolsMounted && !stageSlot.contains(L.topbar)) stageSlot.append(L.topbar);
    }
    if (L.shell) {
      L.shell.hidden = !isPlay;
      if (isPlay) {
        L.shell.style.gridTemplateColumns = '1fr';
        if (!stageSlot.contains(L.shell)) stageSlot.append(L.shell);
      }
    }
    if (L.status) {
      L.status.hidden = !isPlay;
      if (isPlay && !playToolsMounted && !stageSlot.contains(L.status)) stageSlot.append(L.status);
    }
    if (isPlay) mountPlayToolsToDrawer();
    else { restorePlayToolsFromDrawer(); playDrawerOpen = false; }
    syncPlayDrawer();
    stageSlot.hidden = !isPlay;
    monBox.hidden = cat !== 'monitor';
  };
  function syncAudio(snap) {
    const p = snap?.pluginRegistry?.plugins?.core_audio_foley;
    const on = p ? p.enabled !== false : true;
    const muted = !on || Boolean(p?.params?.muted?.value);
    const vol = Number.isFinite(Number(p?.params?.volume?.value)) ? Number(p.params.volume.value) : 0.35;
    audio.setConfig({ muted, volume: vol });
    const sceneMusic = document.getElementById('live-orange-stage')?.dataset.music;
    const sa = sceneMusic ? { url:sceneMusic } : snap?.stageAudio || (lastBgmUrl ? {url:''} : null);
    if (sa && sa.url !== undefined) {
      const nextUrl = String(sa.url || '');
      if (nextUrl !== lastBgmUrl) {
        lastBgmUrl = nextUrl;
        const fadeMs = Math.max(0, Number(sa.fadeMs) || 600);
        audio.setBgmUrl(nextUrl, Boolean(nextUrl), { fadeMs });
      }
    }
  }

  window.addEventListener('p1:stage-audio', () => syncAudio(store.getState().snap));

  function ensureCompositor() {
    if (compositor) return compositor;
    compositor = createStageCompositor(canvas, {
      getClockSeconds: () => audio.getClockSeconds(),
      onFrame({ tick, frame, enteredDoor, playing, weatherMode }) {
        tickBadge.textContent = `t=${tick.toFixed(2)} · ${playing ? '播放中' : '暂停'}`;
        if (playing) {
          store.setPlayhead(tick);
          if (enteredDoor) audio.playDoorCreak();
          audio.updateAmbience(weatherMode, frame.weather.intensity);
        }
      },
    });
    compositor.setMaxTick(AXIS_TICKS);
    compositor.start();
    return compositor;
  }

  btnPlay.addEventListener('click', () => {
    const c = ensureCompositor();
    const next = !c.isPlaying();
    c.setPlaying(next);
    btnPlay.textContent = next ? '⏸ 暂停' : '▶ 播放';
    if (!next) audio.updateAmbience('dust', 0);
    audio.playTickClick();
  });
  btnZero.addEventListener('click', () => {
    ensureCompositor().setPlayhead(0);
    store.setPlayhead(0);
    audio.playTickClick();
  });
  speedSel.addEventListener('change', () => ensureCompositor().setSpeed(Number(speedSel.value) || 1));
  btnDoorSfx.addEventListener('click', () => audio.playDoorCreak());
  btnPulseSfx.addEventListener('click', () => audio.playPulse());

  // Global Undo/Redo hotkeys
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      doUndo();
    } else if (e.key.toLowerCase() === 'z' && e.shiftKey) {
      e.preventDefault();
      doRedo();
    }
  });

  async function doUndo() {
    try { await store.dispatch({ op: 'studio_undo' }, { skipUndo: true, silentNotice: true }); }
    catch { await store.undo(); }
  }
  async function doRedo() {
    try { await store.dispatch({ op: 'studio_redo' }, { skipUndo: true, silentNotice: true }); }
    catch { await store.redo(); }
  }

  function summarizeVmStep(t) {
    const target = t?.target ?? t?.key ?? t?.url ?? t?.stockId ?? t?.id ?? t?.actorId ?? t?.sceneId
      ?? t?.gameletType ?? t?.traceId ?? '';
    const result = t?.ok === false ? `✗ ${t?.code || '失败'}` : '✓';
    return { op: String(t?.op || '?'), target: String(target ?? ''), result };
  }
  function recordVmHistory(trace, pageLabel) {
    const steps = Array.isArray(trace) ? trace : [];
    const page = pageLabel || '—';
    if (!steps.length) {
      vmHistory = [...vmHistory, { page, op: '（无命中）', target: '', result: '无指令' }].slice(-8);
      return;
    }
    steps.forEach((t) => {
      const s = summarizeVmStep(t);
      vmHistory = [...vmHistory, { page, op: s.op, target: s.target, result: s.result }].slice(-8);
    });
  }

  async function runOp(body) {
    try {
      const d = await store.dispatch(body);
      refGuard = null;
      if (d.actionResult?.castAssignments) lastCast = d.actionResult.castAssignments;
      if (body?.op === 'run_vm' && Array.isArray(d.actionResult?.vmTrace)) {
        lastVmTrace = d.actionResult.vmTrace;
        recordVmHistory(lastVmTrace, d.vmMatch?.winner?.label || d.vmMatch?.winner?.id || '');
        renderRight(store.getState());
      }
      return d;
    } catch (err) {
      if (err?.message === 'HAS_ACTIVE_REFS' && err.payload?.refs) {
        refGuard = { body, refs: err.payload.refs };
        renderRight(store.getState());
      }
      return null;
    }
  }

  // Read-only engine ops: no undo entry; returns the server actionResult (or null on error, notice already shown by store).
  async function readOp(body) {
    try {
      const d = await store.dispatch(body, { skipUndo: true });
      return d.actionResult || {};
    } catch { return null; }
  }
  function rerenderCenter() {
    guardPanel('中央面板', cardHost, () => renderCenterCards(store.getState()));
  }

  let mobileMoreMenuOpen = false;
  let mobileMoreMenuEl = null;
  let mobileMoreBtnEl = null;
  const backboneState = {
    loading: false,
    loaded: false,
    error: '',
    expanded: false,
    busyModuleId: '',
    pendingRecoverId: '',
    lastFeedback: '',
    lastFeedbackKind: '',
    data: null,
  };
  const BACKBONE_LEVEL_LABEL = {
    full: '完整主干契约',
    domain_plan: '域内预演/回执',
    partial: '局部持久化/硬闸',
    readonly: '只读聚合',
  };
  const BACKBONE_STATUS_LABEL = {
    active: '运行中',
    disabled: '已停用',
    version_mismatch: '版本不兼容',
  };

  function closeMobileMoreMenu({ restoreFocus = false } = {}) {
    if (!mobileMoreMenuOpen) return;
    mobileMoreMenuOpen = false;
    if (mobileMoreMenuEl) mobileMoreMenuEl.hidden = true;
    if (mobileMoreBtnEl) {
      mobileMoreBtnEl.setAttribute('aria-expanded', 'false');
      if (restoreFocus && mobileMoreBtnEl.isConnected) {
        try { mobileMoreBtnEl.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  }

  function navigateToBackboneModule(mod) {
    if (!mod) return;
    const raw = String(mod.uiEntry || '/');
    const st = store.getState();
    const baseCtx = getReturnContext(st);
    const returnUrl = buildReturnHref(baseCtx);
    if (raw.startsWith('/director')) {
      saveReturnContext(baseCtx);
      const sep = raw.includes('?') ? '&' : '?';
      const actorPart = baseCtx.actorId ? `actorId=${encodeURIComponent(baseCtx.actorId)}&` : '';
      location.assign(`${raw}${sep}${actorPart}returnTo=${encodeURIComponent(returnUrl)}`);
      return;
    }
    try {
      const u = new URL(raw, location.origin);
      const cat = u.searchParams.get('studioCat');
      if (cat && findPanel(cat)) {
        if (baseCtx.selectedKind && baseCtx.selectedId) {
          store.setSelected(baseCtx.selectedKind, baseCtx.selectedId);
        }
        store.setCat(cat);
        if (u.hash) {
          const targetId = u.hash.slice(1);
          requestAnimationFrame(() => {
            const target = document.getElementById(targetId);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
        }
        store.setNotice(`已跳转至「${mod.moduleCode} ${mod.title}」，原有上下文已保留。`, 'ok');
        return;
      }
      if (mod.id === 'rp' && u.pathname === '/') {
        store.setCat('play');
        store.setNotice('已切到开演舞台（主线 RP 入口）。', 'ok');
        return;
      }
    } catch { /* fall through */ }
    location.assign(raw);
  }

  async function refreshBackboneStatus({ quiet = false } = {}) {
    if (backboneState.loading) return backboneState.data;
    backboneState.loading = true;
    if (!quiet) backboneState.error = '';
    renderBackboneBar();
    try {
      const res = await fetch('/api/backbone/status', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok || !Array.isArray(data.modules)) {
        throw new Error(data?.reason || data?.code || `HTTP_${res.status}`);
      }
      backboneState.data = data;
      backboneState.loaded = true;
      backboneState.error = '';
    } catch (err) {
      backboneState.error = `读取主干运行状态失败：${err?.message || '网络错误'}`;
    } finally {
      backboneState.loading = false;
      renderBackboneBar();
    }
    return backboneState.data;
  }

  async function recoverBackboneModule(mod) {
    if (!mod || backboneState.busyModuleId) return;
    backboneState.busyModuleId = mod.id;
    backboneState.lastFeedback = '';
    backboneState.lastFeedbackKind = '';
    renderBackboneBar();
    try {
      const res = await fetch('/api/backbone/provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          moduleId: mod.id,
          op: 'recover',
          authorization: {
            observer: 'author',
            scope: 'backbone_provider',
            confirmed: true,
          },
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        const msg = data?.reason || data?.code || `HTTP_${res.status}`;
        backboneState.lastFeedback = `恢复「${mod.moduleCode} ${mod.title}」未成功：${msg}`;
        backboneState.lastFeedbackKind = 'err';
        store.setNotice(backboneState.lastFeedback, 'warn');
        return;
      }
      if (data.runtime && Array.isArray(data.runtime.modules)) {
        backboneState.data = data.runtime;
        backboneState.loaded = true;
      }
      backboneState.pendingRecoverId = '';
      backboneState.lastFeedback = `已恢复「${mod.moduleCode} ${mod.title}」默认提供者（${data.provider?.version || mod.expectedVersion}），本地草稿与独立数据未受影响。`;
      backboneState.lastFeedbackKind = 'ok';
      store.setNotice(backboneState.lastFeedback, 'ok');
      await refreshBackboneStatus({ quiet: true });
    } catch (err) {
      backboneState.lastFeedback = `恢复失败：${err?.message || '网络错误'}`;
      backboneState.lastFeedbackKind = 'err';
      store.setNotice(backboneState.lastFeedback, 'warn');
    } finally {
      backboneState.busyModuleId = '';
      renderBackboneBar();
    }
  }

  function renderBackboneBar() {
    backboneBar.replaceChildren();
    const data = backboneState.data;
    const mods = Array.isArray(data?.modules) ? data.modules : [];
    const sum = data?.summary || {};
    const degraded = mods.filter((m) => m.status !== 'active');
    backboneBar.dataset.loaded = String(backboneState.loaded);
    backboneBar.dataset.total = String(mods.length);
    backboneBar.dataset.degraded = String(degraded.length);

    const head = el('div', { class: 'ss-bb-head' });
    const summaryWrap = el('div', { class: 'ss-bb-summary' });
    summaryWrap.append(el('span', { class: 'ss-bb-title' }, '主干运行状态'));

    if (backboneState.loading && !backboneState.loaded) {
      summaryWrap.append(el('span', { class: 'ss-bb-pill is-loading' }, '读取中…'));
    } else if (backboneState.error && !backboneState.loaded) {
      summaryWrap.append(el('span', { class: 'ss-bb-pill is-err', role: 'alert' }, backboneState.error));
    } else {
      summaryWrap.append(
        el('span', { class: `ss-bb-pill${degraded.length ? ' is-warn' : ' is-ok'}`, id: 'ss-bb-active-pill' },
          `${sum.active ?? 0}/${sum.total ?? mods.length} 运行`),
      );
      if (sum.disabled) {
        summaryWrap.append(el('span', { class: 'ss-bb-pill is-err', id: 'ss-bb-disabled-pill' }, `停用 ${sum.disabled}`));
      }
      if (sum.versionMismatch) {
        summaryWrap.append(el('span', { class: 'ss-bb-pill is-err', id: 'ss-bb-mismatch-pill' }, `不兼容 ${sum.versionMismatch}`));
      }
      summaryWrap.append(
        el('span', { class: 'ss-bb-meta' },
          `完整 ${sum.fullContract ?? 0} · 域内 ${sum.domainPlanContract ?? 0} · 局部 ${sum.partialContract ?? 0} · 只读 ${sum.readonlyContract ?? 0}`),
      );
    }

    const ctrlWrap = el('div', { class: 'ss-bb-controls' });
    const refreshBtn = el('button', {
      type: 'button', class: 'ss-btn ss-bb-btn', id: 'ss-bb-refresh',
      ...(backboneState.loading ? { disabled: '' } : {}),
    }, backboneState.loading ? '刷新中' : '刷新状态');
    refreshBtn.addEventListener('click', () => refreshBackboneStatus());

    const toggleBtn = el('button', {
      type: 'button',
      class: `ss-btn ss-bb-btn${degraded.length ? ' warn' : ''}`,
      id: 'ss-bb-toggle',
      'aria-expanded': String(backboneState.expanded),
      'aria-controls': 'ss-bb-details',
    }, backboneState.expanded ? '收起明细' : (degraded.length ? `处理异常 (${degraded.length})` : `查看 ${mods.length || 12} 模块`));
    toggleBtn.addEventListener('click', () => {
      backboneState.expanded = !backboneState.expanded;
      renderBackboneBar();
    });
    ctrlWrap.append(refreshBtn, toggleBtn);
    head.append(summaryWrap, ctrlWrap);
    backboneBar.append(head);

    if (degraded.length && !backboneState.expanded) {
      const alertStrip = el('div', { class: 'ss-bb-alert', role: 'alert' });
      const names = degraded.map((m) => `${m.moduleCode} ${m.title}（${BACKBONE_STATUS_LABEL[m.status] || m.status}）`).join('、');
      alertStrip.append(
        el('span', {}, `受影响模块：${names}。写入将被拦截，草稿与独立生活数据已保留。`),
      );
      backboneBar.append(alertStrip);
    }

    if (backboneState.lastFeedback) {
      backboneBar.append(
        el('div', {
          class: `ss-bb-feedback is-${backboneState.lastFeedbackKind || 'ok'}`,
          id: 'ss-bb-feedback',
          role: 'status',
          'aria-live': 'polite',
        }, backboneState.lastFeedback),
      );
    }

    const details = el('div', {
      class: 'ss-bb-details',
      id: 'ss-bb-details',
      ...(backboneState.expanded ? {} : { hidden: '' }),
    });
    if (backboneState.error && backboneState.loaded) {
      details.append(el('div', { class: 'ss-bb-feedback is-err', role: 'alert' }, backboneState.error));
    }
    const grid = el('div', { class: 'ss-bb-grid' });
    for (const mod of mods) {
      const isDegraded = mod.status !== 'active';
      const card = el('article', {
        class: `ss-bb-card is-${mod.status}`,
        'data-bb-module': mod.id,
        'data-bb-status': mod.status,
        'data-bb-level': mod.contractLevel,
      });
      const cHead = el('div', { class: 'ss-bb-card-head' });
      cHead.append(
        el('strong', { class: 'ss-bb-card-title' }, `${mod.moduleCode} ${mod.title}`),
        el('span', { class: `ss-bb-status is-${mod.status}` }, BACKBONE_STATUS_LABEL[mod.status] || mod.status),
      );
      const cMeta = el('div', { class: 'ss-bb-card-meta' });
      cMeta.append(
        el('span', { class: `ss-bb-lvl is-${mod.contractLevel}` }, BACKBONE_LEVEL_LABEL[mod.contractLevel] || mod.contractLevel),
        el('span', { class: 'ss-bb-ver' }, `v${mod.version}${mod.expectedVersion && mod.version !== mod.expectedVersion ? ` / 预期 v${mod.expectedVersion}` : ''}`),
      );
      card.append(cHead, cMeta);
      if (isDegraded) {
        card.append(el('div', { class: 'ss-bb-reason' }, mod.reason || mod.degradationNote || '模块当前不可写。'));
        if (Array.isArray(mod.affectedOps) && mod.affectedOps.length) {
          card.append(el('div', { class: 'ss-bb-ops' }, `受影响写入：${mod.affectedOps.join(', ')}`));
        }
      } else if (mod.degradationNote) {
        card.append(el('div', { class: 'ss-bb-note' }, mod.degradationNote));
      }
      const actions = el('div', { class: 'ss-bb-actions' });
      const navBtn = el('button', {
        type: 'button',
        class: 'ss-btn ss-bb-btn',
        'data-bb-nav': mod.id,
      }, mod.uiEntry === '/director' ? '打开导演台 ↗' : '前往面板');
      navBtn.addEventListener('click', () => navigateToBackboneModule(mod));
      actions.append(navBtn);

      if (isDegraded) {
        if (backboneState.pendingRecoverId === mod.id) {
          const confirmBtn = el('button', {
            type: 'button',
            class: 'ss-btn primary ss-bb-btn',
            'data-bb-recover-confirm': mod.id,
            ...(backboneState.busyModuleId === mod.id ? { disabled: '' } : {}),
          }, backboneState.busyModuleId === mod.id ? '恢复中…' : '确认作者授权恢复');
          confirmBtn.addEventListener('click', () => recoverBackboneModule(mod));
          const cancelBtn = el('button', {
            type: 'button',
            class: 'ss-btn ss-bb-btn',
            'data-bb-recover-cancel': mod.id,
          }, '取消');
          cancelBtn.addEventListener('click', () => {
            backboneState.pendingRecoverId = '';
            renderBackboneBar();
          });
          actions.append(confirmBtn, cancelBtn);
        } else {
          const recBtn = el('button', {
            type: 'button',
            class: 'ss-btn warn ss-bb-btn',
            'data-bb-recover': mod.id,
          }, '恢复默认提供者');
          recBtn.addEventListener('click', () => {
            backboneState.pendingRecoverId = mod.id;
            renderBackboneBar();
          });
          actions.append(recBtn);
        }
      }
      card.append(actions);
      grid.append(card);
    }
    details.append(grid);
    backboneBar.append(details);
  }

  function renderTopbar(st) {
    topbar.replaceChildren();
    closeMobileMoreMenu();
    if (isStrippedStandalone) {
      const brand = el('span', { class: 'ss-brand' },
        pageScope.route === '/world' ? '世界沙盘 · P1' : '故事图谱 · P1');
      topbar.append(brand, renderStandaloneNav(pageScope.route));
      return;
    }
    const mobile = isMobile();
    const mid = el('div', { class: 'ss-top-mid' });
    const bMon = el('button', { type: 'button', class: `ss-btn${st.activeCat !== 'play' ? ' primary' : ''}` }, mobile ? '编辑' : '监视器 · 编辑');
    bMon.addEventListener('click', () => store.setCat('monitor'));
    const bPlay = el('button', { type: 'button', class: `ss-btn${st.activeCat === 'play' ? ' primary' : ''}` }, mobile ? '舞台' : '开演舞台');
    bPlay.addEventListener('click', () => store.setCat('play'));
    const bTick = el('button', { type: 'button', class: 'ss-btn warn' }, mobile ? `+1拍(${st.snap?.tick || 0})` : `推进 +1 拍 (第${st.snap?.tick || 0}拍)`);
    bTick.addEventListener('click', () => runOp({ op: 'tick_world', ticks: 1 }));
    mid.append(bMon, bPlay, bTick);

    const rt = el('div', { class: 'ss-top-right' });
    const uCnt = st.snap?.undoCount ?? st.undoCount;
    const rCnt = st.snap?.redoCount ?? st.redoCount;
    const bUndo = el('button', { type: 'button', class: 'ss-btn', id: 'ss-undo', title: '撤销 Ctrl+Z' }, `撤销${uCnt ? `(${uCnt})` : ''}`);
    if (!uCnt) bUndo.disabled = true;
    bUndo.addEventListener('click', doUndo);
    const bRedo = el('button', { type: 'button', class: 'ss-btn', id: 'ss-redo', title: '重做 Ctrl+Shift+Z' }, `重做${rCnt ? `(${rCnt})` : ''}`);
    if (!rCnt) bRedo.disabled = true;
    bRedo.addEventListener('click', doRedo);
    const bDisp = el('button', { type: 'button', class: 'ss-btn plus', id: 'ss-btn-dispatch' }, '＋ 扔TXT/图');
    bDisp.addEventListener('click', () => { closeMobileMoreMenu(); pendingDraft = null; openDispatchModal(); });
    const bDb = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-db', title: '数据库 (F9)' }, 'F9 数据库');
    bDb.addEventListener('click', () => {
      closeMobileMoreMenu();
      const dr = getLegacy().dbDrawer;
      if (!dr) return;
      const opener = document.getElementById('btn-open-db');
      if (dr.hidden && opener) opener.click();
      else dr.hidden = !dr.hidden;
      if (dr.hidden && !opener) dr.hidden = false;
    });
    const mkTog = (label, off, title, fn, extraAttrs = {}) => {
      const b = el('button', { type: 'button', class: `ss-btn${off ? ' is-off' : ''}`, title, 'aria-pressed': String(!off), ...extraAttrs }, label);
      b.addEventListener('click', (e) => { closeMobileMoreMenu(); fn(e.currentTarget); });
      return b;
    };
    const bLeftTog = mkTog('左栏', mobile ? !mobileDrawers.left : layout.hideLeft, '显示/隐藏左栏', (btn) => {
      if (isMobile()) toggleMobileDrawer('left', btn);
      else togglePane('hideLeft');
    }, { id: 'ss-tog-left', 'aria-controls': left.id, ...(mobile ? { 'aria-expanded': String(mobileDrawers.left) } : {}) });
    const bRightTog = mkTog('右栏', mobile ? !mobileDrawers.right : layout.hideRight, '显示/隐藏右栏', (btn) => {
      if (isMobile()) toggleMobileDrawer('right', btn);
      else togglePane('hideRight');
    }, { id: 'ss-tog-right', 'aria-controls': right.id, ...(mobile ? { 'aria-expanded': String(mobileDrawers.right) } : {}) });
    const bTlTog = mkTog('时间轴', mobile ? !mobileDrawers.timeline : !st.timelineOpen, '展开/收起时间轴', (btn) => {
      if (isMobile()) toggleMobileDrawer('timeline', btn);
      else store.setTimelineOpen(!store.getState().timelineOpen);
    }, { id: 'ss-tog-timeline', 'aria-controls': timeline.id, ...(mobile ? { 'aria-expanded': String(mobileDrawers.timeline) } : {}) });
    mobileDrawerButtons = { left: bLeftTog, right: bRightTog, timeline: bTlTog };

    if (mobile) {
      const moreMenu = el('div', {
        class: 'ss-top-more-menu',
        id: 'ss-top-more-menu',
        role: 'region',
        'aria-label': '更多工具',
        hidden: '',
      });
      moreMenu.append(bUndo, bRedo, bDisp, bDb);
      const moreBtn = el('button', {
        type: 'button',
        class: 'ss-btn ss-top-more-btn',
        id: 'ss-top-more-btn',
        'aria-expanded': 'false',
        'aria-controls': 'ss-top-more-menu',
        'aria-label': '更多操作（撤销、重做、导入、F9 数据库）',
      }, '更多 ▾');
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        mobileMoreMenuOpen = !mobileMoreMenuOpen;
        moreMenu.hidden = !mobileMoreMenuOpen;
        moreBtn.setAttribute('aria-expanded', String(mobileMoreMenuOpen));
      });
      mobileMoreMenuEl = moreMenu;
      mobileMoreBtnEl = moreBtn;
      rt.append(bLeftTog, bRightTog, bTlTog, moreBtn, moreMenu);
    } else {
      mobileMoreMenuEl = null;
      mobileMoreBtnEl = null;
      rt.append(bLeftTog, bRightTog, bTlTog, bUndo, bRedo, bDisp, bDb);
    }

    if (st.activeCat === 'play') {
      const tools = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-play-tools', 'aria-controls': playDrawer.id });
      tools.addEventListener('click', () => { closeMobileDrawers(); setPlayDrawerOpen(!playDrawerOpen); });
      const encounter = st.snap?.activeGamelet;
      const menu = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-menu', 'aria-controls': left.id,
        'aria-expanded': String(app.classList.contains('ss-menu-open') || (isMobile() && mobileDrawers.left)) }, '菜单');
      menu.addEventListener('click', (e) => {
        if (isMobile()) toggleMobileDrawer('left', e.currentTarget);
        else app.classList.contains('ss-menu-open') ? closeMenu() : openMenu();
      });
      tools.addEventListener('click', closeMenu);
      topbar.append(menu, bMon, subjectButton('人物与场景', 'scene'));
      const count = st.snap?.pendingGamelets?.length || 0;
      if ((encounter && !encounter.settled) || count) {
        const resume = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-resume-gamelet' },
          encounter && !encounter.settled ? `继续博弈 · ${encounter.title}${count ? `（另有 ${count} 局）` : ''}` : `待处理博弈 ${count} 局`);
        resume.addEventListener('click', () => store.setCat('gamelet'));
        topbar.append(resume);
      }
      topbar.append(tools);
      syncPlayDrawer();
    } else {
      const brand = el('span', { class: 'ss-brand' }, mobile ? 'P1 工作台' : 'P1 故事工作台');
      topbar.append(brand, mid, rt);
    }
    syncMobileDrawers();
  }

  function renderContextBar(st) {
    const ctx = formatStudioContextSummary(st);
    contextBar.replaceChildren();
    contextBar.dataset.projectId = ctx.projectId;
    contextBar.dataset.preset = ctx.presetRaw || '';
    contextBar.dataset.studioRev = ctx.rev;
    contextBar.dataset.writePhase = ctx.writeState.phase;
    contextBar.dataset.dirtyTracking = 'false';

    const items = el('div', { class: 'ss-ctx-items' });
    const mkItem = (label, value, extraClass = '', id = '', title = '') => {
      const node = el('span', { class: `ss-ctx-item${extraClass ? ` ${extraClass}` : ''}`, ...(id ? { id } : {}), ...(title ? { title } : {}) });
      node.append(el('span', { class: 'ss-ctx-lbl' }, label), el('strong', { class: 'ss-ctx-val' }, value));
      return node;
    };
    items.append(
      mkItem('工程', ctx.projectLabel, '', 'ss-ctx-project', `工程标识：${ctx.projectId}`),
      mkItem('剧本', ctx.presetLabel, '', 'ss-ctx-preset', ctx.presetRaw ? `剧本标识：${ctx.presetRaw}` : ''),
      mkItem('修订', ctx.rev, 'is-num', 'ss-ctx-rev', '服务端已提交修订号'),
      mkItem('选中', ctx.selectedLabel, 'is-sel', 'ss-ctx-selected', ctx.selectedId ? `${ctx.selectedKind}:${ctx.selectedId}` : '当前未选中对象'),
      mkItem('撤销/重做', `${ctx.undoCount}/${ctx.redoCount}`, 'is-num', 'ss-ctx-history', '可用撤销 / 重做步数'),
    );

    const statusWrap = el('div', { class: 'ss-ctx-status' });
    const phaseBadge = el('span', {
      class: `ss-ctx-badge is-${ctx.writeState.phase}`,
      id: 'ss-ctx-write-state',
      title: ctx.writeState.detail,
    }, ctx.writeState.label);
    const liveNotice = el('span', {
      class: `ss-ctx-notice${ctx.noticeText ? ` is-${ctx.noticeKind}` : ' is-empty'}`,
      id: 'ss-ctx-notice',
      role: 'status',
      'aria-live': 'polite',
    }, ctx.contextNoticeText);
    statusWrap.append(phaseBadge, liveNotice);

    contextBar.append(items, statusWrap);
  }

  function renderNotice(st) {
    noticeBar.replaceChildren();
    if (!st.notice?.text) { noticeBar.hidden = true; return; }
    noticeBar.className = `ss-notice is-${st.notice.kind || 'warn'}`;
    noticeBar.setAttribute('role', st.notice.kind === 'warn' || st.notice.kind === 'err' ? 'alert' : 'status');
    noticeBar.setAttribute('aria-live', st.notice.kind === 'warn' || st.notice.kind === 'err' ? 'assertive' : 'polite');
    noticeBar.append(el('span', {}, st.notice.text));
    const close = el('button', { type: 'button', class: 'ss-btn' }, '知道了');
    close.addEventListener('click', () => store.setNotice(''));
    noticeBar.append(close);
    noticeBar.hidden = false;
  }

  function badgeFor(cat, snap) {
    if (!snap) return '';
    const c = snap.cube || {};
    if (cat === 'actors') return String((snap.actors || []).length);
    if (cat === 'scenes') return String((snap.scenes || []).length);
    if (cat === 'iceberg') return String(Object.keys(c.icebergNodes || {}).length);
    if (cat === 'bundle' || cat === 'art') return String(Object.keys(c.facetBundles || {}).length);
    if (cat === 'composite') return String(Object.keys(c.composites || {}).length);
    if (cat === 'rules') return String((snap.pages || []).length);
    if (cat === 'ego') {
      const a = snap.ego?.lastAudit;
      return a ? `${a.healthScore}` : '';
    }
    if (cat === 'plugins') return String(Object.keys(snap.pluginRegistry?.plugins || {}).length);
    return '';
  }

  function subjectButton(label, kind, id) {
    if (!document.getElementById('subject-panel')) return document.createDocumentFragment();
    const button = el('button', { type: 'button', class: 'ss-btn', 'data-ss-subjects': kind || 'all' }, label);
    button.addEventListener('click', () => {
      closeMenu();
      window.dispatchEvent(new CustomEvent('p1:subjects', { detail: id ? { kind, id } : {} }));
    });
    return button;
  }
  function closeMenu() {
    app.classList.remove('ss-menu-open');
    document.getElementById('ss-btn-menu')?.setAttribute('aria-expanded', 'false');
  }
  function openMenu() {
    if (isMobile()) {
      openMobileDrawer('left', document.activeElement);
      left.scrollTop = 0;
      navSearch.focus();
      return;
    }
    if (store.getState().activeCat === 'play') {
      setPlayDrawerOpen(false);
      app.classList.add('ss-menu-open');
      document.getElementById('ss-btn-menu')?.setAttribute('aria-expanded', 'true');
    } else if (layout.hideLeft) togglePane('hideLeft');
    left.scrollTop = 0;
    navSearch.focus();
  }
  function navigate(cat, kind, id) {
    if (!findPanel(cat)) return;
    closeMenu();
    closeMobileDrawers({ restoreFocus: false });
    navSearch.value = '';
    if (kind && id) {
      if (isMobile()) openMobileDrawer('right', document.activeElement);
      else if (layout.hideRight) togglePane('hideRight');
    }
    store.setCat(cat);
    if (kind && id) store.setSelected(kind === 'event' && cat === 'bundle' ? 'bundle' : kind, id);
    if (cat !== 'play') {
      center.scrollTop = 0;
      if (kind && id) {
        right.scrollTop = 0;
        cardHost.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
      }
    }
  }
  window.addEventListener('p1:studio-jump', async ({ detail }) => {
    const {cat,kind,id} = detail || {};
    try {
      const snap = await store.refresh();
      if (kind === 'actor' || kind === 'scene') {
        if (!snap[`${kind}s`]?.some(c=>c.id===id)) throw Error('该资料卡已变更，请重新选择');
        if (!await runOp({op:'select_focus',[`${kind}Id`]:id,expectedRev:snap.studioRev})) return;
      }
      navigate(cat,kind,id);
    } catch (err) { store.setNotice(err.message,'warn'); }
  });
  const spaces = el('div', { class: 'ss-spaces', role: 'group', 'aria-label': '工作空间' });
  const resultCount = el('div', { role: 'status', class: 'ss-note' });
  const clearSearch = el('button', { type: 'button', class: 'ss-btn' }, '清空搜索');
  clearSearch.addEventListener('click', () => { navSearch.value = ''; applyNavFilter(); navSearch.focus(); });
  const groups = new Map();
  let currentSpace, currentCat;
  left.append(leftDrawerHead, subjectButton('人物、场景与事件'), navSearch, spaces, resultCount, clearSearch);
  for (const [title, rawItems] of NAV_GROUPS) {
    const items = title === '演出' && !rawItems.some(([id]) => id === 'style')
      ? [...rawItems, ['style', '风格参数']]
      : rawItems;
    const tab = el('button', { type: 'button', class: 'ss-btn', 'data-ss-space': title }, title);
    tab.addEventListener('click', () => {
      currentSpace = title;
      navSearch.value = '';
      applyNavFilter();
    });
    spaces.append(tab);
    const group = el('section', { class: 'ss-tree-group', 'aria-label': title });
    const heading = el('div', { class: 'ss-tree-title' }, title);
    const more = el('details', { class: 'ss-advanced' });
    more.append(el('summary', {}, '高级工具'));
    group.append(heading);
    for (const [id, label] of items) {
      const button = el('button', { type: 'button', class: 'ss-tree-item', 'data-ss-cat': id, 'data-label': label });
      button.append(el('span', {}, label), el('span', { class: 'ss-tree-badge' }));
      button.addEventListener('click', () => (id === 'style' ? store.setCat('style') : navigate(id)));
      ((id === 'style' ? false : findPanel(id).advanced) ? more : group).append(button);
    }
    group.append(more);
    groups.set(title, { tab, group, heading, more });
    left.append(group);
  }
  function applyNavFilter() {
    const q = navSearch.value.trim();
    let count = 0;
    for (const [title, { tab, group, heading, more }] of groups) {
      tab.setAttribute('aria-pressed', String(!q && title === currentSpace));
      heading.hidden = !q;
      let hits = 0;
      for (const item of group.querySelectorAll('.ss-tree-item')) {
        item.hidden = !!q && !matchesPanel(item.dataset.ssCat, q);
        if (!item.hidden) hits++;
      }
      group.hidden = q ? !hits : title !== currentSpace;
      count += hits;
      if (q) {
        if (!more.hasAttribute('data-before-search')) more.dataset.beforeSearch = String(more.open);
        more.hidden = !more.querySelector('.ss-tree-item:not([hidden])');
        more.open = !more.hidden;
      } else {
        more.hidden = false;
        if (more.hasAttribute('data-before-search')) {
          more.open = more.dataset.beforeSearch === 'true';
          delete more.dataset.beforeSearch;
        }
      }
    }
    resultCount.hidden = clearSearch.hidden = !q;
    resultCount.textContent = count ? `找到 ${count} 个工具` : '没有匹配的工具。试试“角色”“时间轴”或“事件”。';
  }
  navSearch.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && navSearch.value.trim()) {
      event.preventDefault();
      left.querySelector('.ss-tree-item:not([hidden])')?.click();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && app.classList.contains('ss-menu-open')) {
      closeMenu();
      document.getElementById('ss-btn-menu')?.focus();
    }
  });
  function renderLeft(st) {
    const active = findPanel(st.activeCat);
    const changed = currentCat !== st.activeCat;
    if (changed || !currentSpace) {
      currentSpace = active?.group || '演出';
      currentCat = st.activeCat;
      closeMenu();
      navSearch.value = '';
    }
    for (const item of left.querySelectorAll('.ss-tree-item')) {
      const id = item.dataset.ssCat;
      item.classList.toggle('is-active', id === currentCat);
      if (id === currentCat) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
      item.querySelector('.ss-tree-badge').textContent = badgeFor(id, st.snap);
    }
    applyNavFilter();
    if (changed && active?.advanced) groups.get(currentSpace).more.open = true;
  }

  function renderCenterCards(st) {
    cardHost.replaceChildren();
    const snap = st.snap;
    if (!snap || st.activeCat === 'play') return;
    const cat = st.activeCat;
    const cube = snap.cube || { icebergNodes: {}, facetBundles: {}, composites: {}, timelinePlacements: [] };
    const actorId = ['actors', 'memories'].includes(cat) && st.selected.kind === 'actor' ? st.selected.id : snap.activeActorId;
    const act = (snap.actors || []).find(a => a.id === actorId) || snap.actors?.[0];
    const sceneId = ['scenes', 'flows'].includes(cat) && st.selected.kind === 'scene' ? st.selected.id : snap.activeSceneId;
    const sc = (snap.scenes || []).find(s => s.id === sceneId) || snap.scenes?.[0];

    const panel = el('div', { class: 'ss-panel' });
    const head = el('div', { class: 'ss-panel-head' });
    function nextSteps(message, ...targets) {
      const box = el('div', { class: 'ss-next' });
      const row = el('div', { class: 'ss-row' });
      for (const target of targets) {
        const button = el('button', { type: 'button', class: 'ss-btn', 'data-ss-related': target }, findPanel(target).label);
        button.addEventListener('click', () => navigate(target));
        row.append(button);
      }
      if (message) box.append(el('p', {}, message));
      box.append(row);
      cardHost.append(box);
      return row;
    }
    if (cat === 'actors') {
      const row = nextSteps(act ? '' : '输入名字创建第一名角色，再选择一个场景让角色登场。', 'scenes', 'memories');
      if (act) row.prepend(subjectButton(`查看人物 · ${act.name}`, 'actor', act.id));
    } else if (cat === 'scenes') {
      const row = nextSteps(sc ? '' : '输入地点名创建场景。建好两个地点后，可以为它们连接道路。', 'actors', 'flows');
      if (sc) row.prepend(subjectButton(`查看场景 · ${sc.name}`, 'scene', sc.id));
    } else if (cat === 'bundle') {
      const selected = st.selected.kind === 'bundle' && cube.facetBundles?.[st.selected.id];
      if (selected) nextSteps('', 'rules', 'monitor').prepend(subjectButton(`查看事件 · ${selected.label}`, 'event', selected.id));
      else if (!Object.keys(cube.facetBundles || {}).length) nextSteps('还没有演出事件。先建立一个组合，再安排触发条件和演出内容。', 'actors', 'asset_upload');
    } else if (cat === 'memories') {
      const empty = !act?.memories?.length && !sc?.traces?.length;
      nextSteps(`${act?.name || '未选角色'} · ${sc?.name || '未选场景'}${empty ? '　还没有记录。用「记经历」写下角色遇到的事，用「留痕迹」放一条能在这里发现的线索。' : ''}`,
        'actors', 'scenes', 'chat_view', 'dossier_view');
    } else if (cat === 'iceberg' && !Object.keys(cube.icebergNodes || {}).length) {
      nextSteps('还没有暗线。给伏笔起个名字，例如“失踪的信”，添加后可设置它何时显露。', 'rules', 'monitor');
    } else if (cat === 'deduce' && !snap.causalTraceCount) {
      nextSteps('还没有可追溯的事件。先回舞台推进剧情，再来查看消息的来源和去向。', 'play', 'memories');
    } else if (cat === 'art' && !Object.keys(cube.facetBundles || {}).length) {
      nextSteps('还没有素材组合。先上传图片或建立组合，再来设置遮罩。', 'asset_upload', 'bundle');
    } else if (cat === 'composite' && !Object.keys(cube.composites || {}).length) {
      nextSteps('还没有演出分组。先准备角色和素材，再安排谁来出演。', 'actors', 'bundle');
    }

    if (cat === 'monitor') {
      head.append(el('strong', {}, '快捷操作 · 总览'));
      head.append(el('a',{class:'ss-btn',href:'/oc-gallery', 'data-shell-oc-entry':''},'人物馆'),el('a',{class:'ss-btn',href:'/director'},'制作一场戏'));
      const r = el('div', { class: 'ss-row' });
      if ((cube.timelinePlacements || []).length === 0 && Object.keys(cube.icebergNodes || {}).length === 0) {
        const starter = el('button', {
          type: 'button', class: 'ss-btn primary', id: 'ss-btn-load-starter', style: 'width:100%;margin-bottom:8px',
        }, '一键载入风花节可玩示例（3角色 · 3冰山 · 3段剧情轴）');
        starter.addEventListener('click', async () => {
          store.setTimelineOpen(true); // open first so the dispatch re-render already shows the clips
          await runOp({ op: 'load_starter_windblume' });
          store.setTimelineOpen(true);
        });
        r.append(starter);
      }
      const b1 = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 扔TXT/图');
      b1.addEventListener('click', () => { pendingDraft = null; openDispatchModal(); });
      const b2 = el('button', { type: 'button', class: 'ss-btn' }, '冰山暗线');
      b2.addEventListener('click', () => store.setCat('iceberg'));
      const b3 = el('button', { type: 'button', class: 'ss-btn' }, '插件中心');
      b3.addEventListener('click', () => store.setCat('plugins'));
      r.append(b1, b2, b3);
      panel.append(head, r);
      const grid = el('div', { class: 'ss-grid', style: 'margin-top:8px' });
      const mkStat = (k, v) => {
        const c = el('div', { class: 'ss-card' });
        c.append(el('small', { class: 'ss-muted' }, k), el('div', { style: 'font-size:1rem;font-weight:700;margin-top:2px' }, v));
        return c;
      };
      grid.append(
        mkStat('当前焦点', `${sc?.name || '—'} · ${act?.name || '—'}`),
        mkStat('冰山暗线', `${Object.keys(cube.icebergNodes || {}).length} 条`),
        mkStat('多侧面结合体', `${Object.keys(cube.facetBundles || {}).length} 个`),
        mkStat('轴上摆放块', `${(cube.timelinePlacements || []).length} 个`),
      );
      panel.append(grid, renderCanonicalOwnershipCard(snap));
      cardHost.append(panel);
      return;
    }

    if (cat === 'terra_atlas') {
      const fromUrl = readAtlasFiltersFromUrl(location.search);
      if (fromUrl.selectedKind && fromUrl.selectedId && !atlasState.detailOpen) {
        atlasState.filters.selectedKind = fromUrl.selectedKind;
        atlasState.filters.selectedId = fromUrl.selectedId;
        atlasState.detailOpen = true;
      }
      panel.replaceChildren();
      mountTerraAtlas(panel, snap);
      cardHost.append(panel);
      atlasLoad(snap);
      return;
    }

    if (cat === 'story_process' || cat === 'constellation') {
      const rawReturnTo = new URLSearchParams(location.search).get('returnTo') || '';
      const isSafeLocalRet = (v) => typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') && !/[\r\n]/.test(v);
      const safeRet = isSafeLocalRet(rawReturnTo) ? rawReturnTo : '';
      if (safeRet && safeRet.startsWith('/director')) {
        const retDirBtn = el('a', {
          class: 'ss-btn',
          id: 'ss-return-director',
          href: safeRet,
          style: 'margin-bottom:8px;display:inline-flex;align-items:center;text-decoration:none',
        }, '← 返回演出制作（保留作品上下文）');
        panel.append(retDirBtn);
      }
      const returnToAtlas = safeRet || atlasState.returnTo || '';
      if (returnToAtlas && returnToAtlas.includes('studioCat=terra_atlas')) {
        const retBtn = el('button', {
          type: 'button',
          class: 'ss-btn',
          id: 'ss-return-terra-atlas',
          style: 'margin-bottom:8px',
        }, '← 返回时间·地点·人物沙盘（保留筛选与选区）');
        retBtn.addEventListener('click', () => {
          atlasState.filters = readAtlasFiltersFromUrl(returnToAtlas.split('?')[1] || '');
          atlasState.detailOpen = Boolean(atlasState.filters.selectedKind && atlasState.filters.selectedId);
          try { history.replaceState(history.state, '', returnToAtlas); } catch { /* ignore */ }
          store.setCat('terra_atlas');
        });
        panel.append(retBtn);
      }
      if (!stState.resolved && !stState.error && !stState.loading && !stState.inflight) {
        stLoad().finally(() => {
          const old = document.getElementById('ss-st-workbench');
          if (old && old.parentNode) old.replaceWith(renderStoryWorkbenchCard(null, store.getState()));
        });
      }
      if (!prefState.loaded && !prefState.loading && !prefState.error) {
        prefLoad().then(() => {
          const old = document.getElementById('ss-pref-panel');
          if (old && old.parentNode) old.replaceWith(renderPreferenceQualityCard(null));
        });
      }
      ensureSmvCss();
      const rerenderViz = () => {
        const oldF = document.getElementById('smv-factors-panel');
        if (oldF && oldF.parentNode) {
          oldF.replaceWith(renderStoryFactorsPanel(storyVizState, rerenderViz, vizOpts));
        }
        const oldM = document.getElementById('smv-mode-machine-panel');
        if (oldM && oldM.parentNode) {
          oldM.replaceWith(renderModeMachinePanel(storyVizState, stState.resolved?.view || null, rerenderViz, modeOpts));
        }
        const oldA = document.getElementById('smv-four-axis-panel');
        if (oldA && oldA.parentNode) {
          oldA.replaceWith(renderFourAxisPanel(storyVizState, rerenderViz, axisOpts));
        }
        const oldQ = document.getElementById('qr-blind-review-panel');
        if (oldQ && oldQ.parentNode) {
          oldQ.replaceWith(renderQualityReviewPanel(qualityReviewState, rerenderViz));
        }
      };
      const vizOpts = {
        onReload: () => {
          storyVizState.loaded = false;
          loadStoryMapVizData(storyVizState, stState.resolved?.view || null).then(rerenderViz);
        },
      };
      const modeOpts = {
        onTransition: (nextVal) => {
          store.setActivity('preview', `Mode 视图预演：${nextVal}`, 'mode_fsm_preview');
        },
      };
      const axisOpts = {
        onSelectAxis: (axisId, viewer) => {
          if (!storyVizState.axisPayloads?.[axisId] || storyVizState.axisLoadedViewer !== viewer) {
            loadFourAxisData(storyVizState, viewer).then(rerenderViz);
          }
        },
        onSelectViewer: (_axisId, nextViewer) => {
          loadFourAxisData(storyVizState, nextViewer).then(rerenderViz);
        },
      };
      if (!storyVizState.loaded && !storyVizState.loading) {
        loadStoryMapVizData(storyVizState, stState.resolved?.view || null).then(rerenderViz);
      }
      if (!qualityReviewState.loaded && !qualityReviewState.loading) {
        loadQualityReviewData(qualityReviewState).then(rerenderViz);
      }
      renderStoryWorkbenchCard(panel, st);
      panel.append(
        renderStoryFactorsPanel(storyVizState, rerenderViz, vizOpts),
        renderModeMachinePanel(storyVizState, stState.resolved?.view || null, rerenderViz, modeOpts),
        renderFourAxisPanel(storyVizState, rerenderViz, axisOpts),
        renderQualityReviewPanel(qualityReviewState, rerenderViz),
      );
      if (!isStrippedStandalone) {
        renderPreferenceQualityCard(panel);
      }
      cardHost.append(panel);
      return;
    }

    if (cat === 'world_sim' || cat === 'oc_lab') {
      const targetTab = wpState.tab || (cat === 'oc_lab' ? 'personality' : 'world');
      if (wpState.lastCat !== cat) {
        const enteringStandaloneOc = cat === 'oc_lab' && wpState.lastCat !== 'world_sim';
        wpState.lastCat = cat;
        wpState.tab = cat === 'oc_lab' ? 'personality' : 'world';
        if (enteringStandaloneOc && wpState.ocEntryMode === 'bound' && !wpState.ocNodeId) {
          wpResetOcTarget({ nodeId: '', mode: 'standalone', actorId: '', studioRev: null });
        }
      }
      const activeTab = wpState.tab || targetTab;
      if (!wpState.worldResolved && !wpState.worldError && activeTab === 'world') {
        wpLoadWorld().then(() => {
          const old = document.getElementById('ss-wp-workbench');
          if (old && old.parentNode) old.replaceWith(renderWorldPersonalityCard(null, store.getState()));
        });
      }
      if (!wpState.ocResolved && !wpState.ocError && activeTab === 'personality' && !(wpState.ocEntryMode === 'bound' && !wpState.ocNodeId)) {
        wpLoadOc().then(() => {
          const old = document.getElementById('ss-wp-workbench');
          if (old && old.parentNode) old.replaceWith(renderWorldPersonalityCard(null, store.getState()));
        });
      }
      renderWorldPersonalityCard(panel, st);
      cardHost.append(panel);
      return;
    }

    if (cat === 'actors') {
      const returnToAtlas = new URLSearchParams(location.search).get('returnTo') || atlasState.returnTo || '';
      if (returnToAtlas && returnToAtlas.includes('studioCat=terra_atlas')) {
        const retBtn = el('button', {
          type: 'button',
          class: 'ss-btn',
          id: 'ss-return-terra-atlas',
          style: 'margin-bottom:8px',
        }, '← 返回时间·地点·人物沙盘（保留筛选与选区）');
        retBtn.addEventListener('click', () => {
          atlasState.filters = readAtlasFiltersFromUrl(returnToAtlas.split('?')[1] || '');
          atlasState.detailOpen = Boolean(atlasState.filters.selectedKind && atlasState.filters.selectedId);
          try { history.replaceState(history.state, '', returnToAtlas); } catch { /* ignore */ }
          store.setCat('terra_atlas');
        });
        panel.append(retBtn);
      }
      head.append(el('strong', {}, '角色卡（点击在右侧编辑）'));
      const inN = el('input', { class: 'ss-input', placeholder: '新角色名…', style: 'width:130px' });
      const add = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 新加');
      add.addEventListener('click', () => { if (inN.value.trim()) runOp({ op: 'create_actor', name: inN.value.trim() }); });
      const r = el('div', { class: 'ss-row' }); r.append(inN, add);
      head.append(r);
      if (act && sc) {
        const contact = el('div', { class: 'ss-row' });
        contact.append(el('strong', {}, `${act.name} · ${sc.name}`));
        const sourceRow = el('div', { class: 'ss-row' });
        const fact = el('input', { class: 'ss-input', id: 'ss-known-fact', placeholder: '角色已知的消息', maxlength: '120' });
        const evidence = el('input', { class: 'ss-input', id: 'ss-fact-source', placeholder: '出处编号，同一份材料填相同编号', maxlength: '96' });
        const record = el('button', { type: 'button', class: 'ss-btn', id: 'ss-add-fact' }, '记入角色认知');
        const bucket=el('select',{class:'ss-select','aria-label':'认知类型',id:'ss-belief-type'});
        for(const [v,t] of [['knows','已知'],['suspects','怀疑'],['misreads','本人信以为真，作者判为误读']])bucket.add(new Option(t,v));
        const audience=el('select',{class:'ss-select','aria-label':'可以告诉谁',id:'ss-disclose'});
        audience.add(new Option('沿用范围（新消息默认公开）',''));
        audience.add(new Option('仅自己知道','private'));audience.add(new Option('可公开','public'));
        for(const p of snap.actors.filter(p=>p.id!==act.id))audience.add(new Option(`仅告诉 ${p.name} · ${p.id}`,`to:${p.id}`));
        const topic=el('input',{class:'ss-input',id:'ss-topic-title',maxlength:'48',placeholder:'话题标题（可选，点选才揭示）',
          'aria-label':'话题标题'});
        bucket.onchange=()=>{topic.disabled=bucket.value==='suspects';};
        record.addEventListener('click', () => {
          const recipient=audience.value.startsWith('to:');
          if (fact.value.trim()) runOp({op:'add_belief_slot',actorId:act.id,text:fact.value,evidenceId:evidence.value,bucket:bucket.value,
            topicTitle:topic.disabled?undefined:topic.value.trim()||undefined,
            disclosure:recipient?'recipient':audience.value||undefined,recipientId:recipient?audience.value.slice(3):undefined});
        });
        sourceRow.append(fact, evidence,bucket,audience,topic,record);
        head.append(sourceRow);
        for(const {text,title} of act.beliefs.topicTitles||[]){
          const row=el('div',{class:'ss-row'});
          const edit=el('input',{class:'ss-input',maxlength:'48','aria-label':`修改标题 ${title}`});
          edit.value=title;
          const update=el('button',{type:'button',class:'ss-btn'},'更新标题');
          update.onclick=()=>{
            if(!edit.value.trim()&&!confirm('移除标题后，可公开的正文将直接显示在话题菜单，也可进入普通对话。继续？'))return;
            runOp({op:'set_topic_title',actorId:act.id,text,topicTitle:edit.value.trim(),expectedRev:snap.studioRev});
          };
          row.append(el('small',{},text),edit,update);head.append(row);
        }
        if (!sc.occupants.includes(act.id)) {
          const place = el('button', { class: 'ss-btn', type: 'button', id: 'ss-place-actor' }, '放入当前场景');
          place.addEventListener('click', () => runOp({ op: 'place_actor', actorId: act.id, sceneId: sc.id }));
          contact.append(place);
        } else {
          const others = snap.actors.filter(a => a.id !== act.id && sc.occupants.includes(a.id));
          const target = el('select', { class: 'ss-select', id: 'ss-contact-target', 'aria-label': '交谈对象' });
          for (const a of others) target.append(new Option(a.name, a.id));
          const msg = el('select', { class: 'ss-select', id: 'ss-contact-message', 'aria-label': '私下传递的消息' });
          msg.append(new Option('普通接触', ''));
          for (const text of act.beliefs.knows) msg.append(new Option(text, text));
          for (const text of act.beliefs.suspects) {
            if (act.heard.some(r => r.text === text) && !act.beliefs.knows.includes(text)) {
              msg.append(new Option(`转述（未证实）· ${text}`, text));
            }
          }
          const send = el('button', { type: 'button', class: 'ss-btn', id: 'ss-contact-send' }, '私下交谈');
          send.addEventListener('click', () => runOp({ op: 'actor_contact', actorId: act.id, sceneId: sc.id,
            recipientId: target.value, message: msg.value }));
          if (others.length) contact.append(target, msg, send);
          else contact.append(el('span', {}, '当前场景没有其他人'));
        }
        head.append(contact);
        const result = snap.lastResult;
        if (result?.kind === 'actor_contact') {
          const name = snap.actors.find(a => a.id === result.to)?.name;
          head.append(el('span', { role: 'status' }, `${name} · ${result.newReport ? '听到新消息，尚未证实' : '接触完成'}`));
        }
      }
      const grid = el('div', { class: 'ss-grid' });
      (snap.actors || []).forEach((a) => {
        const actorEvents = (snap.gameletEvents || []).filter(ev => ev.actorId === a.id);
        const latestEv = actorEvents.length ? actorEvents[actorEvents.length - 1] : null;
        const c = el('div', { class: `ss-card${st.selected.kind === 'actor' && st.selected.id === a.id ? ' is-selected' : ''}` });
        c.dataset.lifeActor = a.id;
        const headRow = el('div', { class: 'ss-card-head' });
        headRow.append(el('strong', {}, a.name));
        if (latestEv) {
          headRow.append(el('span', {
            class: `ss-pill ${latestEv.canSave ? 'ss-pill-public' : 'emerged'}`,
          }, latestEv.canSave ? `亲历 ${actorEvents.length} · 可公开` : `亲历 ${actorEvents.length} · 受限`));
        }
        c.append(headRow, el('div', { class: 'ss-muted', style: 'margin-top:3px' }, a.defense || '未设防御习惯'));
        const ocLinkRow = el('div', { class: 'ss-row', style: 'margin-top:6px;gap:6px' });
        const ocLink = el('a', {
          class: 'ss-btn',
          href: `/oc-gallery?actorId=${encodeURIComponent(a.id)}`,
          'data-oc-link': a.id,
        }, '人物馆 / 时间线 ↗');
        ocLink.addEventListener('click', (e) => {
          e.stopPropagation();
          saveReturnContext({ ...getReturnContext(store.getState()), selectedKind: 'actor', selectedId: a.id, actorId: a.id });
        });
        const storyLink = el('a', {
          class: 'ss-btn',
          href: `/director?actorId=${encodeURIComponent(a.id)}&returnTo=${encodeURIComponent(buildReturnHref({ ...getReturnContext(store.getState()), selectedKind: 'actor', selectedId: a.id, actorId: a.id }))}`,
          'data-story-link': a.id,
        }, '分镜 ↗');
        storyLink.addEventListener('click', (e) => {
          e.stopPropagation();
          saveReturnContext({ ...getReturnContext(store.getState()), selectedKind: 'actor', selectedId: a.id, actorId: a.id });
        });
        ocLinkRow.append(ocLink, storyLink);
        c.append(ocLinkRow);
        if (latestEv) {
          c.append(renderProvenanceBlock(latestEv, {
            compact: true,
            onSelect: async () => {
              selectedEventKey = makeEventKey(latestEv);
              store.setSelected('actor', a.id);
            },
          }));
        }
        c.addEventListener('click', async () => {
          if (right.inert) return;
          right.inert = true;
          right.setAttribute('aria-busy','true');
          try {
            const result = await runOp({ op:'select_focus', actorId:a.id });
            if (result && store.getState().activeCat === 'actors') {
              if (latestEv && (!selectedEventKey || !actorEvents.some(ev => makeEventKey(ev) === selectedEventKey))) {
                selectedEventKey = makeEventKey(latestEv);
              }
              store.setSelected('actor',a.id);
              if (isMobile()) openMobileDrawer('right', c);
            }
          } finally {
            right.inert = false;
            right.removeAttribute('aria-busy');
          }
        });
        grid.append(c);
      });
      panel.append(head, grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'scenes') {
      head.append(el('strong', {}, '地方卡（含道路与衰变）'));
      const inS = el('input', { class: 'ss-input', placeholder: '新地方名…', style: 'width:130px' });
      const add = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 新加');
      add.addEventListener('click', () => { if (inS.value.trim()) runOp({ op: 'create_scene', name: inS.value.trim() }); });
      const r = el('div', { class: 'ss-row' }); r.append(inS, add);
      head.append(r);
      const grid = el('div', { class: 'ss-grid' });
      (snap.scenes || []).forEach((s) => {
        const c = el('div', { class: `ss-card${st.selected.kind === 'scene' && st.selected.id === s.id ? ' is-selected' : ''}` });
        c.append(el('strong', {}, s.name), el('div', { class: 'ss-muted', style: 'margin-top:3px' },
          `谣${Math.round(s.stocks?.rumor?.value ?? 0)} 警${Math.round(s.stocks?.alertLevel?.value ?? 0)} · 痕${(s.traces || []).length} · 路${(s.exits || []).length}`));
        c.addEventListener('click', () => { store.setSelected('scene', s.id); runOp({ op: 'select_focus', sceneId: s.id }); });
        grid.append(c);
      });
      panel.append(head, grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'stocks') {
      head.append(el('strong', {}, `数值格（点任意格在右侧调参）`));
      const addB = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 新加自定义数值');
      addB.addEventListener('click', () => openQuickAdd('stock'));
      head.append(addB);
      panel.append(head);
      const g1 = el('div', { class: 'ss-slots' });
      Object.entries(act?.stocks || {}).forEach(([k, s]) => {
        const id = `stock:actor:${act.id}:${k}`;
        const cell = el('button', { type: 'button', class: `ss-slot${st.selected.id === id ? ' is-selected' : ''}` });
        cell.append(el('small', {}, `${act.name} · ${s.label || k}`), el('strong', {}, fmt(s.value)));
        cell.addEventListener('click', () => store.setSelected('stock', id));
        g1.append(cell);
      });
      const g2 = el('div', { class: 'ss-slots', style: 'margin-top:8px' });
      Object.entries(sc?.stocks || {}).forEach(([k, s]) => {
        const id = `stock:scene:${sc.id}:${k}`;
        const cell = el('button', { type: 'button', class: `ss-slot${st.selected.id === id ? ' is-selected' : ''}` });
        cell.append(el('small', {}, `${sc.name} · ${s.label || k}`), el('strong', {}, fmt(s.value)));
        cell.addEventListener('click', () => store.setSelected('stock', id));
        g2.append(cell);
      });
      panel.append(g1, g2);
      cardHost.append(panel);
      return;
    }

    if (cat === 'switches') {
      head.append(el('strong', {}, '小开关（点击切换）'));
      const addB = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 全局开关');
      addB.addEventListener('click', () => openQuickAdd('switch'));
      head.append(addB);
      const g = el('div', { class: 'ss-slots' });
      if (sc) {
        ['A', 'B', 'C', 'D'].forEach((lt) => {
          const on = Boolean(sc.selfSwitches?.[lt]);
          const b = el('button', { type: 'button', class: `ss-slot${on ? ' is-on' : ''}` });
          b.append(el('small', {}, `${sc.name} ${SW_ZH[lt]}`), el('strong', {}, on ? '开' : '关'));
          b.addEventListener('click', () => runOp({ op: 'toggle_self_switch', letter: lt }));
          g.append(b);
        });
      }
      Object.entries(snap.switches || {}).forEach(([k, v]) => {
        const b = el('button', { type: 'button', class: `ss-slot${v ? ' is-on' : ''}` });
        b.append(el('small', {}, `全局 ${k}`), el('strong', {}, v ? '开' : '关'));
        b.addEventListener('click', () => runOp({ op: 'toggle_global_switch', key: k }));
        g.append(b);
      });
      panel.append(head, g);
      cardHost.append(panel);
      return;
    }

    if (cat === 'memories') {
      head.append(el('strong', {}, '角色经历 & 场景痕迹'));
      const r = el('div', { class: 'ss-row' });
      const bM = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 记经历');
      bM.addEventListener('click', () => openQuickAdd('memory', act?.id));
      const bT = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 留痕迹');
      bT.addEventListener('click', () => openQuickAdd('trace'));
      r.append(bM, bT); head.append(r);
      panel.append(head);
      (act?.memories || []).slice(-5).forEach((m) => panel.append(el('div', { class: 'ss-note' }, `[经历] ${m.event}`)));
      const actorGameletEvents = (snap.gameletEvents || []).filter(ev => ev.actorId === act?.id);
      if (actorGameletEvents.length) {
        const provWrap = el('div', { class: 'ss-prov-section', id: 'ss-memories-provenance' });
        provWrap.append(el('div', { class: 'ss-card-head' }, `${act?.name || '当前角色'} 的博弈亲历来源`));
        for (const ev of [...actorGameletEvents].reverse()) {
          provWrap.append(renderProvenanceBlock(ev, {
            onSelect: () => {
              selectedEventKey = makeEventKey(ev);
              store.setSelected('actor', act.id);
            },
          }));
        }
        panel.append(provWrap);
      } else {
        panel.append(renderProvenanceBlock(null, { label: `${act?.name || '当前角色'} 的博弈亲历来源` }));
      }
      (sc?.traces || []).slice(-5).forEach((t) => {
        const n = el('div', { class: 'ss-note', style: 'display:flex;justify-content:space-between;align-items:center' });
        n.append(el('span', {}, `[痕迹] ${t.text}（新鲜 ${Math.round(t.freshness)}）`));
        const d = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:1px 6px' }, '删');
        d.addEventListener('click', () => runOp({ op: 'remove_trace', traceId: t.id }));
        n.append(d);
        panel.append(n);
      });
      cardHost.append(panel);
      return;
    }

    if (cat === 'iceberg') {
      head.append(el('strong', {}, '伏笔与暗线 · 每推进一拍，暗线都会变化'));
      const inL = el('input', { class: 'ss-input', placeholder: '新暗线名…', style: 'width:150px' });
      const bAdd = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 加暗线');
      bAdd.addEventListener('click', () => {
        if (!inL.value.trim()) return;
        runOp({ op: 'cube_upsert_iceberg', label: inL.value.trim(), emergence: 20, ratePerTick: 12, passiveFactors: [{ target: 'scene.rumor', delta: 3 }] });
      });
      const bDiag = el('button', { type: 'button', class: 'ss-btn', id: 'ss-ice-diagnose', title: '检查死因子 / 卡住 / 缺目标 / 拥挤冒尖' }, '体检诊断');
      bDiag.addEventListener('click', async () => {
        const ar = await readOp({ op: 'iceberg_diagnose' });
        if (ar?.icebergDiagnosis) { icebergReport.diagnosis = ar.icebergDiagnosis; rerenderCenter(); }
      });
      const bRep = el('button', { type: 'button', class: 'ss-btn', id: 'ss-ice-replay', title: '用事件日志从当前节点重放并比对哈希' }, '确定性回放校验');
      bRep.addEventListener('click', async () => {
        const ar = await readOp({ op: 'iceberg_replay' });
        if (ar?.icebergReplay) { icebergReport.replay = ar.icebergReplay; rerenderCenter(); }
      });
      const r = el('div', { class: 'ss-row', style: 'flex-wrap:wrap' }); r.append(inL, bAdd, bDiag, bRep); head.append(r);
      panel.append(head);
      const dg = icebergReport.diagnosis;
      if (dg) {
        const dc = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
        dc.append(el('strong', { class: 'ss-heading-accent' }, dg.ok === false ? `体检失败：${dg.code || '未知'}` : `体检诊断 · ${dg.healthy ? '健康' : '有问题'}（${dg.count ?? (dg.findings || []).length} 条发现）`));
        (dg.findings || []).slice(0, 10).forEach((f) => dc.append(el('div', { class: f.severity === 'info' ? 'ss-note' : 'ss-note high' }, `[${f.severity}] ${f.message}`)));
        if ((dg.findings || []).length > 10) dc.append(el('div', { class: 'ss-note' }, `…另有 ${dg.findings.length - 10} 条未显示`));
        if (!(dg.findings || []).length && dg.ok !== false) dc.append(el('div', { class: 'ss-note' }, '没有发现问题。'));
        panel.append(dc);
      }
      const rp = icebergReport.replay;
      if (rp) {
        const rc = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
        rc.append(el('strong', { class: 'ss-heading-accent' }, rp.ok ? `确定性回放 · 重放 ${rp.applied} 条事件` : `回放在第 ${rp.index} 条事件失败：${rp.code}`));
        rc.append(el('div', { class: rp.matchesCurrent ? 'ss-note' : 'ss-note high' },
          `回放哈希 ${rp.hash} ｜ 当前哈希 ${rp.currentHash} ｜ ${rp.matchesCurrent ? '一致' : '不一致'}`));
        rc.append(el('div', { class: 'ss-note' }, '注意：未存档日志前的初始态，回放以当前节点为基线，仅校验日志可重放，不证明与历史全程一致。'));
        panel.append(rc);
      }
      const grid = el('div', { class: 'ss-grid' });
      Object.values(cube.icebergNodes || {}).forEach((node) => {
        const c = el('div', { class: `ss-card${st.selected.id === node.id && st.selected.kind === 'iceberg' ? ' is-selected' : ''}` });
        const hd = el('div', { class: 'ss-card-head' });
        hd.append(el('strong', {}, node.label), el('span', { class: `ss-pill ${node.waterLevel}` }, WATER_ZH[node.waterLevel] || node.waterLevel));
        const meter = el('div', { class: 'ss-meter' });
        meter.append(el('div', { class: 'ss-meter-fill', style: `width:${Math.round(node.emergence)}%` }));
        c.append(hd, meter, el('div', { class: 'ss-muted', style: 'font-size:0.72rem' }, `浮出度 ${Math.round(node.emergence)}（每拍 +${node.ratePerTick}）`));
        c.addEventListener('click', () => store.setSelected('iceberg', node.id));

        const ctl = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;margin-top:6px' });
        const srcIn = el('input', { class: 'ss-input', placeholder: '来源', style: 'flex:1 1 70px;min-width:0;width:70px' });
        const dIn = el('input', { class: 'ss-input', type: 'number', placeholder: '增量', value: '5', style: 'flex:0 1 56px;min-width:0;width:56px' });
        const bEv = el('button', { type: 'button', class: 'ss-btn plus' }, '录一条证据');
        const bEx = el('button', { type: 'button', class: 'ss-btn' }, '因果解释');
        [srcIn, dIn, bEv, bEx].forEach((x) => x.addEventListener('click', (e) => e.stopPropagation()));
        bEv.addEventListener('click', async () => {
          const source = srcIn.value.trim();
          if (!source) { store.setNotice('请先填证据来源。', 'warn'); return; }
          const delta = Number(dIn.value);
          if (!Number.isFinite(delta)) { store.setNotice('增量必须是数字。', 'warn'); return; }
          const d = await runOp({ op: 'iceberg_record_evidence', id: node.id, source, delta });
          const lr = d?.lastResult;
          if (lr?.kind === 'iceberg_evidence') {
            icebergReport.evidence[node.id] = lr.status === 'applied'
              ? `已记录证据：${source} ${delta > 0 ? '+' : ''}${delta}（实际生效 ${lr.applied}）`
              : `证据未计入（状态：${lr.status}，余波冷却期内新证据不生效）`;
            rerenderCenter();
          }
        });
        bEx.addEventListener('click', async () => {
          const ar = await readOp({ op: 'iceberg_explain', id: node.id });
          if (ar?.icebergExplanation) { icebergReport.explain[node.id] = ar.icebergExplanation; rerenderCenter(); }
        });
        ctl.append(srcIn, dIn, bEv, bEx);
        c.append(ctl);
        if (icebergReport.evidence[node.id]) c.append(el('div', { class: 'ss-note' }, icebergReport.evidence[node.id]));
        const ex = icebergReport.explain[node.id];
        if (ex) {
          c.append(el('div', { class: 'ss-note', style: 'white-space:pre-wrap;word-break:break-word' }, ex.text));
          c.append(el('div', { class: 'ss-note' }, `距冒尖 ${ex.distanceToSurface} · 距出水 ${ex.distanceToEmerge}${(ex.topSources || []).length ? ` · 主来源 ${ex.topSources.map((s) => `${s.source}(${s.total})`).join('、')}` : ''}`));
        }
        grid.append(c);
      });
      panel.append(grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'bundle') {
      head.append(el('strong', {}, '多侧面结合体（5面独立可换）'));
      const inB = el('input', { class: 'ss-input', placeholder: '新结合体名…', style: 'width:150px' });
      const bAdd = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 新建');
      bAdd.addEventListener('click', () => {
        if (!inB.value.trim()) return;
        runOp({ op: 'cube_upsert_bundle', label: inB.value.trim(), category: '过场', form: 'cutscene' });
      });
      const r = el('div', { class: 'ss-row' }); r.append(inB, bAdd); head.append(r);
      const grid = el('div', { class: 'ss-grid' });
      Object.values(cube.facetBundles || {}).forEach((b) => {
        const c = el('div', { class: `ss-card${st.selected.id === b.id && st.selected.kind === 'bundle' ? ' is-selected' : ''}` });
        const hd = el('div', { class: 'ss-card-head' });
        hd.append(el('strong', {}, b.label), el('span', { class: 'ss-pill' }, b.category));
        const btnP = el('button', { type: 'button', class: 'ss-btn primary', style: 'margin-top:6px;width:100%' }, '摆到剪辑轴');
        btnP.addEventListener('click', (e) => {
          e.stopPropagation();
          runOp({
            op: 'cube_place_timeline', refKind: 'bundle', refId: b.id,
            trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event',
            startTick: Math.round(st.playheadTick), duration: 3,
          });
          store.setTimelineOpen(true);
        });
        c.append(hd, el('div', { class: 'ss-muted', style: 'font-size:0.72rem' }, `图帧 ${(b.artFacet?.frames || []).length} · 形态 ${b.form}`), btnP);
        c.addEventListener('click', () => store.setSelected('bundle', b.id));
        grid.append(c);
      });
      panel.append(head, grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'art') {
      head.append(el('strong', {}, '上传遮罩图片 · 不会替换场景背景'));
      panel.append(head);
      const grid = el('div', { class: 'ss-grid' });
      Object.values(cube.facetBundles || {}).forEach((b) => {
        const c = el('div', { class: 'ss-card' });
        c.append(el('strong', { class: 'ss-heading-accent', style: 'display:block;margin-bottom:5px' }, b.label));
        const frames = b.artFacet?.frames || [];
        const thRow = el('div', { class: 'ss-row', style: 'margin-bottom:5px' });
        frames.forEach((fr, idx) => {
          if (fr.url) thRow.append(el('img', { src: fr.url, alt: fr.label || '', class: 'ss-thumb', title: fr.label || '' }));
          else thRow.append(el('span', { class: 'ss-pill' }, fr.label || `帧${idx + 1}`));
        });
        const fIn = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', style: 'font-size:0.7rem;width:100%' });
        fIn.addEventListener('change', async () => {
          const f = fIn.files?.[0];
          if (!f) return;
          try {
            const slotKey = `frame_${b.id}_${frames.length + 1}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
            const url = await uploadImageFile(slotKey, f);
            const nextFrames = [...frames, { state: `frame_${frames.length + 1}`, label: f.name.replace(/\.[^.]+$/, ''), url }];
            await runOp({ op: 'cube_replace_facet', bundleId: b.id, facetName: 'artFacet', value: { ...b.artFacet, frames: nextFrames } });
            store.setNotice(`已上传独立帧槽：${f.name}`, 'ok');
          } catch (e) {
            store.setNotice(`上传失败：${e?.message || '未知'}`, 'warn');
          }
        });
        c.append(thRow, fIn);
        grid.append(c);
      });
      if (!Object.keys(cube.facetBundles || {}).length) grid.append(el('div', { class: 'ss-note' }, '先新建结合体或扔TXT/图分拣，再上传绑定真图。'));
      panel.append(grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'composite') {
      head.append(el('strong', {}, '群组嵌套与选角槽'));
      panel.append(head);
      const grid = el('div', { class: 'ss-grid' });
      Object.values(cube.composites || {}).forEach((cmp) => {
        const c = el('div', { class: 'ss-card' });
        c.append(el('strong', { class: 'ss-heading-gold' }, cmp.label));
        const btn = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%;margin-top:6px' }, '自动按条件挑角色入座');
        btn.addEventListener('click', () => runOp({ op: 'cube_resolve_cast', id: cmp.id }));
        c.append(btn);
        if (lastCast) lastCast.forEach((as) => c.append(el('div', { class: 'ss-note', style: 'margin-top:5px' }, `${as.roleHint} → ${as.actorName}`)));
        grid.append(c);
      });
      panel.append(grid);
      cardHost.append(panel);
      return;
    }

    if (cat === 'rules') {
      head.append(el('strong', {}, '规矩（如果…就…）'));
      const r = el('div', { class: 'ss-row' });
      const addB = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 新建规矩');
      addB.addEventListener('click', () => store.setSelected('rule_new', 'new'));
      const runB = el('button', { type: 'button', class: 'ss-btn primary' }, '试跑命中规矩');
      runB.addEventListener('click', () => runOp({ op: 'run_vm' }));
      r.append(addB, runB);
      const dbgB = el('button', { type: 'button', class: 'ss-btn' }, '单步调试当前命中');
      dbgB.addEventListener('click', async () => {
        const d = await runOp({ op: 'run_vm' });
        // runOp refreshes/re-renders; set the persisted trace after, then re-render once more.
        if (d) {
          lastVmTrace = Array.isArray(d.actionResult?.vmTrace) ? d.actionResult.vmTrace : [];
          renderRight(store.getState());
        }
      });
      r.append(dbgB); head.append(r);
      panel.append(head);

      const boxCard = el('details', { class: 'ss-card', open: 'true', style: 'cursor:default;margin-bottom:8px' });
      boxCard.append(el('summary', { class: 'ss-recipe-summary' },
        '机制配方积木箱（5 套可拆可改 · 点开/收起）'));
      const rgrid = el('div', {
        style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:6px;margin-top:6px',
      });
      (snap.recipes || []).forEach((r) => {
        const w = r.wires || {};
        const parts = [
          (w.stocks || []).length ? `数值格：${w.stocks.join('、')}` : '',
          (w.switches || []).length ? `小开关：${w.switches.join('、')}` : '',
          (w.pages || []).length ? `规矩 ${w.pages.length} 条` : '',
          (w.icebergs || []).length ? `冰山：${w.icebergs.join('、')}` : '',
          w.clips ? `时间轴 ${w.clips} 块` : '',
        ].filter(Boolean).join(' · ');
        const card = el('div', { class: 'ss-recipe-card' });
        const top = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px' });
        top.append(el('strong', { style: 'font-size:0.8rem' }, r.label));
        const ins = el('button', { type: 'button', class: 'ss-btn primary',
          style: 'padding:2px 8px;width:auto;flex:0 0 auto' }, '插入积木');
        ins.addEventListener('click', async () => {
          const d = await runOp({ op: 'apply_recipe', recipeId: r.id });
          if (!d) return;
          const a = d.lastResult?.added || {};
          const total = Object.values(a).reduce((s, n) => s + (Number(n) || 0), 0);
          const msg = total
            ? `已插入「${r.label}」：新增 数值格 ${a.stocks || 0} · 小开关 ${a.switches || 0} · 规矩 ${a.pages || 0} · `
              + `冰山 ${a.icebergs || 0} · 时间轴块 ${a.clips || 0}。可在 数值格 / 小开关 / 规矩 / 冰山 中查看编辑，`
              + '或点「单步调试当前命中」试跑。'
            : `「${r.label}」已在当前工程中，未重复添加。`;
          store.setNotice(msg, total ? 'ok' : 'warn');
        });
        top.append(ins);
        card.append(top);
        const summary = [r.desc, parts].filter(Boolean).join(' · ');
        card.append(el('div', { class: 'ss-muted', style: 'font-size:0.72rem;margin-top:3px;line-height:1.35' }, summary));
        rgrid.append(card);
      });
      boxCard.append(rgrid);
      panel.append(boxCard);

      // Round 3: inline visual rule-chain builder (IF → THEN → 演出/音效) with save + in-place test-run.
      const chainCard = el('details', { class: 'ss-card', style: 'cursor:default;margin-bottom:8px' });
      if (ruleChainOpen) chainCard.setAttribute('open', '');
      chainCard.addEventListener('toggle', () => { ruleChainOpen = chainCard.hasAttribute('open'); });
      chainCard.append(el('summary', { class: 'ss-chain-summary' },
        '可视化串联编辑器（如果 条件 → 那么 改状态 / 切背景乐 / 推冰山）'));
      const cGrid = el('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:6px' });
      const mkRow = (label, nodes) => {
        const row = el('div', { style: 'display:flex;align-items:center;gap:5px;flex-wrap:wrap' });
        row.append(el('span', { class: 'ss-muted', style: 'font-size:0.72rem;flex:0 0 auto' }, label));
        nodes.forEach((n) => row.append(n));
        return row;
      };
      const mkInp = (attrs) => el('input', {
        class: 'ss-input', style: 'width:auto;flex:1 1 96px;min-width:72px;', ...attrs,
      });
      const mkSel = (attrs, opts) => {
        const s = el('select', { class: 'ss-select', style: 'width:auto;flex:0 0 auto;', ...attrs });
        opts.forEach(([v, l]) => s.append(el('option', { value: v }, l)));
        return s;
      };
      const nameIn = mkInp({ id: 'ss-rc-name', placeholder: '规矩名（如：入夜切曲）', value: '新串联规矩' });
      cGrid.append(mkRow('规矩名', [nameIn]));
      const ifScopeSel = mkSel({ id: 'ss-rc-if-scope' }, [['switch', '全局开关'], ['stock', '数值阈值']]);
      const ifKeyIn = mkInp({ id: 'ss-rc-if-key', placeholder: '开关名 / 数值键', value: 'is_night' });
      const ifOpSel = mkSel({ id: 'ss-rc-if-op' }, [['>=', '>='], ['<=', '<='], ['==', '==']]);
      const ifValIn = mkInp({ id: 'ss-rc-if-val', type: 'number', value: '1' });
      const ifTruthSel = mkSel({ id: 'ss-rc-if-truth' }, [['true', '为真'], ['false', '为假']]);
      const syncIfScope = () => {
        const isSwitch = ifScopeSel.value === 'switch';
        ifTruthSel.hidden = !isSwitch;
        ifOpSel.hidden = isSwitch;
        ifValIn.hidden = isSwitch;
      };
      ifScopeSel.addEventListener('change', syncIfScope);
      syncIfScope();
      cGrid.append(mkRow('如果 IF', [ifScopeSel, ifKeyIn, ifTruthSel, ifOpSel, ifValIn]));
      const actSel = mkSel({ id: 'ss-rc-act' }, [
        ['set_switch', '改开关'], ['pulse_stock', '改数值'], ['play_bgm', '切背景乐(play_bgm淡入淡出)'],
        ['add_trace', '记一条线索'],
      ]);
      const tKeyIn = mkInp({ id: 'ss-rc-tkey', placeholder: '开关键 / 数值键', value: 'bgm_playing' });
      const tValIn = mkInp({ id: 'ss-rc-tval', placeholder: 'true/false 或 增减量', value: 'true' });
      const tUrlIn = mkInp({ id: 'ss-rc-url', placeholder: 'BGM 链接（留空=淡出停乐）', value: '' });
      const tFadeIn = mkInp({ id: 'ss-rc-fade', type: 'number', placeholder: '淡入淡出 ms', value: '600' });
      const syncActFields = () => {
        const a = actSel.value;
        tKeyIn.hidden = a === 'play_bgm' || a === 'add_trace';
        tValIn.hidden = a === 'play_bgm' || a === 'add_trace';
        tUrlIn.hidden = a !== 'play_bgm';
        tFadeIn.hidden = a !== 'play_bgm';
        tTextIn.hidden = a !== 'add_trace';
      };
      const tTextIn = mkInp({ id: 'ss-rc-text', placeholder: '线索内容（如：门后有脚印）', value: '' });
      actSel.addEventListener('change', syncActFields);
      syncActFields();
      cGrid.append(mkRow('那么 THEN', [actSel, tKeyIn, tValIn, tUrlIn, tFadeIn, tTextIn]));
      // Build one command from the currently typed THEN fields (null + warn notice when invalid).
      const buildTypedAct = (name) => {
        const act = actSel.value;
        if (act === 'set_switch') {
          const k = tKeyIn.value.trim();
          if (!k) { store.setNotice('请填写要改的开关键', 'warn'); return null; }
          const raw = tValIn.value.trim().toLowerCase();
          const on = !['false', '0', 'off', '关', 'no'].includes(raw);
          return { cmd: { op: 'set_switch', key: k, value: on }, text: `改开关 ${k}=${on ? '真' : '假'}` };
        }
        if (act === 'pulse_stock') {
          const k = tKeyIn.value.trim();
          if (!k) { store.setNotice('请填写要改的数值键', 'warn'); return null; }
          const d = Number(tValIn.value);
          const delta = Number.isFinite(d) ? d : 10;
          return { cmd: { op: 'pulse_stock', scope: 'actor', targetId: snap.activeActorId, key: k, delta, reason: name },
            text: `改数值 ${k} ${delta >= 0 ? '+' : ''}${delta}` };
        }
        if (act === 'add_trace') {
          const t = tTextIn.value.trim();
          if (!t) { store.setNotice('请填写线索内容', 'warn'); return null; }
          return { cmd: { op: 'add_trace', sceneId: snap.activeSceneId, text: t.slice(0, 120), kind: 'clue' },
            text: `记线索「${t.slice(0, 16)}」` };
        }
        const url = tUrlIn.value.trim();
        const fadeMs = Math.max(0, Math.min(10000, Number(tFadeIn.value) || 0));
        return url
          ? { cmd: { op: 'play_bgm', url, fadeMs, label: name }, text: `切背景乐 ${url.slice(0, 24)} (${fadeMs}ms)` }
          : { cmd: { op: 'play_bgm', url: '', fadeMs, label: name, stop: true }, text: `淡出停乐 (${fadeMs}ms)` };
      };
      const queueBox = el('div', { id: 'ss-rc-queue', style: 'display:flex;flex-wrap:wrap;gap:4px;align-items:center' });
      const renderQueue = () => {
        queueBox.replaceChildren();
        queueBox.append(el('span', { class: 'ss-muted', style: 'font-size:0.72rem' },
          chainQueue.length ? `动作队列（${chainQueue.length}/5，按序执行）：` : '动作队列为空（保存时将用上面正在填的这一步）'));
        chainQueue.forEach((q, i) => {
          const chip = el('span', { class: 'ss-chip ss-inline-chip' }, `${i + 1}. ${q.text}`);
          const x = el('button', { type: 'button', title: '移除这一步', class: 'ss-inline-chip-remove' }, '×');
          x.addEventListener('click', () => { chainQueue.splice(i, 1); renderQueue(); });
          chip.append(x);
          queueBox.append(chip);
        });
      };
      renderQueue();
      const addStep = el('button', { type: 'button', id: 'ss-rc-add', class: 'ss-btn', style: 'width:auto;flex:0 0 auto' }, '＋ 加一步动作');
      addStep.addEventListener('click', () => {
        if (chainQueue.length >= 5) { store.setNotice('一条规矩最多串 5 步动作', 'warn'); return; }
        const built = buildTypedAct(nameIn.value.trim() || '可视化串联规矩');
        if (!built) return;
        chainQueue.push(built);
        renderQueue();
      });
      const clearQ = el('button', { type: 'button', id: 'ss-rc-clear', class: 'ss-btn', style: 'width:auto;flex:0 0 auto' }, '清空动作');
      clearQ.addEventListener('click', () => { chainQueue = []; renderQueue(); });
      cGrid.append(mkRow('动作队列', [addStep, clearQ]), queueBox);
      const saveRun = el('button', { type: 'button', id: 'ss-rc-save', class: 'ss-btn primary',
        style: 'width:auto;flex:0 0 auto' }, '保存并就地试演');
      saveRun.addEventListener('click', async () => {
        const name = nameIn.value.trim() || '可视化串联规矩';
        const ifKey = ifKeyIn.value.trim();
        if (!ifKey) { store.setNotice('请填写 IF 条件的开关名或数值键', 'warn'); return; }
        const ifScope = ifScopeSel.value;
        const ifOp = ifOpSel.value;
        const ifVal = Number(ifValIn.value);
        const condition = ifScope === 'switch'
          ? (ifTruthSel.value === 'false' ? { switchFalse: ifKey } : { switchTrue: ifKey })
          : { stockCmp: {
            scope: 'actor', targetId: snap.activeActorId, key: ifKey, op: ifOp, value: Number.isFinite(ifVal) ? ifVal : 0,
          } };
        let cmds = chainQueue.map((q) => q.cmd);
        if (!cmds.length) {
          const built = buildTypedAct(name);
          if (!built) return;
          cmds = [built.cmd];
        }
        const rawId = `pg_chain_${name.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`.replace(/_+$/, '').slice(0, 36);
        const baseId = rawId || 'pg_chain';
        const taken = new Set((snap.pages || []).map((p) => p.id));
        let pageId = baseId;
        for (let n = 2; taken.has(pageId); n += 1) pageId = `${baseId}_${n}`;
        ruleChainOpen = true;
        const saved = await runOp({
          op: 'upsert_page', id: pageId, label: name, priority: 60, trigger: 'autorun', condition, commands: cmds,
        });
        if (!saved) return;
        const ran = await runOp({ op: 'run_vm' });
        lastVmAudio = ran?.stageAudio || ran?.actionResult?.stageAudio || null;
        chainQueue = [];
        const tr = Array.isArray(ran?.actionResult?.vmTrace) ? ran.actionResult.vmTrace : [];
        const bgmStep = tr.filter((t) => t?.op === 'play_bgm' && t.ok !== false).pop();
        if (!lastVmAudio && bgmStep) lastVmAudio = { url: bgmStep.url || '', fadeMs: bgmStep.fadeMs || 0, label: bgmStep.label || '' };
        const hit = ran?.vmMatch?.winner?.id === pageId;
        const lints = ran?.lint?.issues?.length ?? 0;
        lastChainResult = hit
          ? `已保存 ${pageId} 并就地试演：命中「${name}」→ ${tr.length} 步（${tr.map((t) => t.op).join(' → ') || '无指令'}）· Lint ${lints} 项`
          : `已保存 ${pageId}，但当前条件未命中（${tr.length} 步）· 可先拨开关/调数值再试演 · Lint ${lints} 项`;
        store.setNotice(lastChainResult, hit ? 'ok' : 'warn');
        renderRight(store.getState());
      });
      const rcRow = el('div', { class: 'ss-row', style: 'margin-top:2px' });
      rcRow.append(saveRun);
      const rcResult = el('div', { id: 'ss-rc-result', class: 'ss-note', style: 'margin-bottom:0' },
        lastChainResult || '填好 如果 / 那么 后点「保存并就地试演」：保存这条规矩并立刻试跑一遍，下面直接看是否命中、有没有悬空警告和每一步改动。');
      cGrid.append(rcRow, rcResult);
      chainCard.append(cGrid);
      panel.append(chainCard);

      // Group lint issues per page so broken branches / dead-ends are visible at a glance.
      const lint = snap.lint;
      const issues = lint?.issues || [];
      const issuesByPage = {};
      issues.forEach((i) => {
        if (!i?.pageId) return;
        if (!issuesByPage[i.pageId]) issuesByPage[i.pageId] = [];
        issuesByPage[i.pageId].push(i);
      });
      const lintCard = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
      lintCard.append(el('strong', { class: 'ss-heading-accent' }, '规矩体检（静态 Lint）'));
      if (!issues.length) {
        lintCard.append(el('div', { class: 'ss-note' }, '体检干净 · 无错误/警告'));
      } else {
        lintCard.append(el('div', { class: 'ss-note' }, `共 ${issues.length} 项问题（${lint.ok ? '无阻断错误' : '含错误'}）`));
        issues.forEach((i) => {
          const isErr = i.level === 'error';
          const badge = el('span', { class: `ss-lint-badge${isErr ? ' is-err' : ''}` }, '⚠ 悬空/死胡同');
          const line = el('div', { class: `ss-note ss-lint-row${isErr ? ' high is-err' : ''}` });
          line.append(el('span', {}, `${isErr ? '错误' : '警告'} · ${i.code}${i.pageId ? ` · 页 ${i.pageId}` : ''}`
            + `${i.detail ? ` · ${i.detail}` : ''}`), badge);
          lintCard.append(line);
        });
      }
      panel.append(lintCard);

      if (lastVmTrace) {
        const tc = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
        tc.append(el('strong', { class: 'ss-heading-warn' }, `单步调试轨迹（${lastVmTrace.length} 步）`));
        if (!lastVmTrace.length) tc.append(el('div', { class: 'ss-note' }, '本次没有命中规矩，无指令执行。'));
        if (lastVmAudio) {
          tc.append(el('span', { id: 'ss-rc-audio-badge', class: 'ss-inline-badge' },
          `🎵 stageAudio：${lastVmAudio.url ? `${String(lastVmAudio.url).slice(0, 28)} · 淡入 ${lastVmAudio.fadeMs || 0}ms` : `淡出停乐 ${lastVmAudio.fadeMs || 0}ms`}`));
        }
        lastVmTrace.forEach((t, idx) => {
          const { op, ok, ...rest } = t || {};
          const extra = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ');
          tc.append(el('div', { class: `ss-note${ok === false ? ' high' : ''}` },
            `${idx + 1}. ${op} ${ok === false ? '✗ 失败' : '✓'}${extra ? ` · ${extra}` : ''}`));
        });
        const clr = el('button', { type: 'button', class: 'ss-btn' }, '清除轨迹');
        clr.addEventListener('click', () => { lastVmTrace = null; renderRight(store.getState()); });
        tc.append(clr);
        tc.append(el('strong', { class: 'ss-heading-gold', style: 'display:block;margin-top:6px' },
          `隐性分支触发历史（最近 ${vmHistory.length} 步 / 上限 8）`));
        if (!vmHistory.length) tc.append(el('div', { class: 'ss-note' }, '尚未试演：点「试跑命中规矩」或「保存并就地试演」后记录。'));
        vmHistory.forEach((h, idx) => {
          const bad = String(h.result).startsWith('✗');
          tc.append(el('div', { class: `ss-note${bad ? ' high' : ''}` },
            `${idx + 1}. 页「${h.page}」→ ${h.op}${h.target ? ` → ${h.target}` : ''} · ${h.result}`));
        });
        const clrH = el('button', { type: 'button', class: 'ss-btn' }, '清空历史');
        clrH.addEventListener('click', () => { vmHistory = []; renderCenterCards(store.getState()); });
        tc.append(clrH);
        panel.append(tc);
      }
      (snap.vmMatch?.evaluated || []).forEach((ev) => {
        const hit = snap.vmMatch.winner?.id === ev.id;
        const pageIssues = issuesByPage[ev.id] || [];
        const hasErr = pageIssues.some((i) => i.level === 'error');
        const deadEnd = pageIssues.length > 0;
        const row = el('div', {
          class: `ss-note${hit ? ' high' : ''}${deadEnd ? ` ss-lint-row${hasErr ? ' is-err' : ''}` : ''}`,
          style: 'display:flex;justify-content:space-between;align-items:center;',
        });
        const left = el('span', {}, `${ev.label} · ${ev.ok ? (hit ? '正在生效' : '满足') : '未满足'}`);
        if (deadEnd) {
          left.append(el('span', { class: `ss-lint-badge${hasErr ? ' is-err' : ''}` }, '⚠ 悬空/死胡同'));
        }
        row.append(left);
        const del = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:1px 6px' }, '删');
        del.addEventListener('click', () => runOp({ op: 'delete_page', id: ev.id }));
        row.append(del);
        panel.append(row);
      });
      cardHost.append(panel);
      return;
    }

    if (cat === 'flows') {
      head.append(el('strong', {}, '牵线与场景道路'));
      const addFl = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 戒备→张力牵线');
      addFl.addEventListener('click', () => runOp({
        op: 'add_flow_slot', scope: 'actor', fromKey: 'alertness', toKey: 'arousal',
        channel: '沉默', delay: 1, fidelity: 0.85, weight: 0.5, process: '戒备隔1拍带动张力',
      }));
      head.append(addFl);
      panel.append(head);
      const flows = (snap.slots || []).filter((s) => s.kind === 'flow');
      if (!flows.length) panel.append(el('div', { class: 'ss-note' }, '数值之间还没有联系。添加上方示例后，角色的戒备会在下一拍影响张力。'));
      if (!sc?.exits?.length) nextSteps('当前地点还没有出口。选择场景查看道路，或先创建另一个地点。', 'scenes', 'stocks');
      flows.forEach((f) => panel.append(el('div', { class: 'ss-note' }, `${f.zhLabel}（${f.summary}）`)));
      (sc?.exits || []).forEach((ex) => {
        const row = el('div', { class: 'ss-note', style: 'display:flex;justify-content:space-between;align-items:center' });
        row.append(el('span', {}, `↔ ${ex.label || ex.toSceneId} · ${ex.costTicks || 1} 拍${ex.lockSwitch ? ` · 锁=${ex.lockSwitch}` : ''}`));
        const go = el('button', { type: 'button', class: 'ss-btn primary', style: 'padding:2px 8px' }, '前往');
        go.addEventListener('click', () => runOp({ op: 'travel_exit', fromSceneId: sc.id, toSceneId: ex.toSceneId }));
        row.append(go);
        panel.append(row);
      });
      cardHost.append(panel);
      return;
    }

    if (cat === 'deduce') {
      head.append(el('strong', {}, `外部因果轨迹（${snap.causalTraceCount || 0} 条）· 挑戏与在途传话`));
      const bCmp = el('button', { type: 'button', class: 'ss-btn primary' }, '对比安抚/逼问');
      bCmp.addEventListener('click', () => runOp({ op: 'fork_compare' }));
      head.append(bCmp);
      panel.append(head);
      if ((snap.causalTrace || []).length) {
        snap.causalTrace.forEach((tr) => {
          panel.append(el('div', { class: `ss-note${tr.layer === 'T3_DRIFT_ALERT' ? ' high' : ''}` }, `[${tr.layer}] ${tr.summary}`));
        });
      }
      if ((snap.valueChargeHistory || []).length) {
        const lastV = snap.valueChargeHistory[snap.valueChargeHistory.length - 1];
        panel.append(el('div', { class: 'ss-note' },
          `最近外部梯度：${(lastV.polarities || []).join(' / ') || '稳态无明显斜率'}（范数=${lastV.deltaNorm ?? lastV.magnitude} · 主锚=${lastV.frame}）`));
      }
      (snap.beats || []).slice(0, 4).forEach((b) => panel.append(el('div', { class: 'ss-note high' }, `${b.title} — ${b.detail}`)));
      (snap.inFlight || []).slice(0, 4).forEach((s) => panel.append(el('div', { class: 'ss-note' }, `在途 ${s.from} → ${s.to} · 剩 ${s.etaTicks} 拍`)));
      cardHost.append(panel);
      return;
    }

    if (cat === 'pov') {
      head.append(el('strong', {}, '实际发生的事与角色知道的事'));
      panel.append(head);
      const l = snap.dualLens;
      if (!l) {
        nextSteps('先选择一名角色，再对照角色听过的消息与场景中隐藏的线索。', 'actors', 'memories');
        return;
      }
      panel.append(el('div', { class: 'ss-note high' }, `全局真相盲区：${l?.godOnly?.blindSpot || '未设'} · 隐藏痕迹 ${(l?.godOnly?.hiddenTraces || []).length} 条`));
      panel.append(el('div', { class: 'ss-note' }, `「${l?.actorName || ''}」知道：${(l?.actorPov?.knows || []).join('、') || '暂无'}`));
      cardHost.append(panel);
      return;
    }

    if (cat === 'gamelet') {
      actRenderWorkbench(panel, snap);
      head.append(el('strong', {}, '非二分博弈桌面（可选解析器）'));
      const gate = snap.capabilities?.find(c => c.capability === 'gamelet.moves');
      const linked = gate ? gate.ok : snap.pluginRegistry?.plugins?.core_nonbinary_gamelets?.enabled !== false;
      const subject = snap.activeGamelet?.actorId ?? (snap.activeGamelet ? null : snap.activeActorId);
      const bound = subject && snap.actors?.find(a => a.id === subject);
      const inspect = el('button', { type:'button', class:'ss-btn', id:'ss-capabilities' }, '查看当前主体的能力');
      const detail = el('div', { class:'ss-note', id:'ss-cap-status', 'data-subject-id':subject || '', role:'status' });
      const detach = el('button', { type:'button', class:'ss-btn', id:'ss-detach-preview' }, '预览断开联动');
      const restore = el('button', { type:'button', class:'ss-btn', id:'ss-restore-preview' }, '恢复联动');
      const controls = el('div', {class:'ss-row'});
      controls.append(detach,restore);
      controls.hidden = true;
      const show = (preview, restored = false) => {
        const allowed = linked && !preview;
        const moves = (preview ? snap.detachedMoves : snap.gameletMoves) || [];
        const who = bound?.name || (subject ? '原主体缺失' : '未绑定角色');
        const label = preview ? '独立运行预览 · 不写入人物与场景' : restored ? '已联动' : '可用操作';
        detail.textContent = `${who} · ${label} · ${linked ? moves.map(m => m.label).join('、') || '暂无行动' : '原局保留，插件不可用'}`;
        if (preview) for (const move of moves) {
          const clocks = move.preview?.clocks.map(c => `${c.label} ${c.from}→${c.to}`).join(' · ');
          if (clocks) detail.append(el('div', {'data-detached-move':move.label}, `${move.label} · ${clocks}`));
        }
        for (const cost of panel.querySelectorAll('[data-clock-choice] small')) cost.hidden = preview;
        controls.hidden = !linked;
        detach.disabled = !allowed;
        restore.disabled = !preview;
        for (const b of panel.querySelectorAll('[data-gamelet-move],[data-resume-encounter],[data-gamelet-launch]')) {
          b.disabled = !allowed;
        }
      };
      inspect.addEventListener('click', () => show(restore.disabled === false && detach.disabled));
      detach.addEventListener('click', () => show(true));
      restore.addEventListener('click', () => show(false,true));
      head.append(inspect,detail,controls);
      if (!linked) detail.textContent = `博弈不可用 · ${gate?.code || '已关闭'} · 原局保留，请在插件中恢复`;
      const r = el('div', { class: 'ss-row' });
      FORM_OPTS.filter(([v]) => ['progress_clocks', 'wits_duel', 'beat_tension', 'tactical_duel'].includes(v)).forEach(([v, l]) => {
        const b = el('button', { type: 'button', class: `ss-btn${snap.activeGamelet?.type === v ? ' primary' : ''}` }, l);
        b.dataset.gameletLaunch = v;
        b.disabled = !linked;
        b.addEventListener('click', () => runOp({ op: 'launch_gamelet', type: v, expectedRev:snap.studioRev }));
        r.append(b);
      });
      head.append(r); panel.append(head);
      const g = snap.activeGamelet;
      if (snap.pendingGamelets?.length) {
        const queue = el('div', { class: 'ss-row' });
        queue.append(el('span', {}, '等待入场 · 切换会保留未结束的进度'));
        for (const item of snap.pendingGamelets) {
          const button = el('button', { type: 'button', class: 'ss-btn', 'data-resume-encounter': item.instanceId },
            `${item.title} · ${item.round ? `第${item.round}拍` : '进入'}`);
          button.disabled = !linked;
          button.addEventListener('click', () => runOp({ op: 'resume_gamelet', instanceId: item.instanceId, expectedRev: snap.studioRev }));
          queue.append(button);
        }
        panel.append(queue);
      }
      if (g) {
        const partnerName = g.partnerId ? (snap.actors?.find(a => a.id === g.partnerId)?.name || g.partnerId) : '';
        panel.append(el('div', { class: 'ss-note' }, `${g.title} · ${g.settled ? '已结束' : '进行中'} · ${g.log?.at(-1) || '刚开启'}`));
        const participant = snap.actors?.find(a => a.id === g.actorId);
        const who = g.actorId ? participant?.name || g.actorId : '未绑定角色，本局不会改写角色卡';
        const scopeText = partnerName ? `本局参与者 · ${who}（对象：${partnerName}）` : `本局参与者 · ${who}`;
        const person = el('div', { class: 'ss-note', 'data-participant': g.actorId || '', 'data-partner': g.partnerId || '' }, scopeText);
        if (participant && document.getElementById('life-panel')) {
          const inspect = el('button', { class: 'ss-btn', type: 'button', id: 'ss-participant-life' }, '查看人物');
          inspect.addEventListener('click', () => window.dispatchEvent(new CustomEvent('p1:life-open', { detail: { actorId:g.actorId } })));
          person.append(inspect);
        }
        panel.append(person);
        const actions = el('div', { class: 'ss-row' });
        for (const move of snap.gameletMoves || []) {
          const btn = el('button', { type: 'button', class: 'ss-btn', 'data-gamelet-move': move.label }, move.label);
          btn.addEventListener('click', () => runOp({ op: 'step_gamelet', ...move.args, expectedRev:snap.studioRev }));
          const p=move.preview;
          if(!p){actions.append(btn);continue;}
          const row=el('div',{class:'ss-card','data-clock-choice':move.args.move});
          const labels={arousal:'唤醒',fatigue:'疲劳',exposure:'暴露',debt:'人情债',safety:'安全感'};
          const positions={controlled:'有利',risky:'有风险',desperate:'危急'};
          const fmt=n=>Number(n.toFixed(3));
          const effects=p.clocks.map(c=>`${c.label} ${c.from}→${c.to}/${c.size}`);
          if(p.position!==g.position)effects.push(`处境转为${positions[p.position]||p.position}`);
          const costs=p.costs.map(c=>`${labels[c.key]||c.key} ${fmt(c.from)}→${fmt(c.to)}`);
          row.append(btn,el('strong',{'data-clock-result':''},p.settled?'本步结束':'继续行动'),
            el('div',{},effects.join(' · ')),el('small',{},costs.join(' · ')));
          actions.append(row);
        }
        panel.append(actions);
        if (g.settled) {
          const settledEv = (snap.gameletEvents || []).find(ev => ev.instanceId && ev.instanceId === g.instanceId)
            || (snap.lastResult?.eventId
              ? (snap.gameletEvents || []).find(ev => ev.id === snap.lastResult.eventId && ev.version === (snap.lastResult.eventVersion || 1))
              : null);
          const settleBox = el('div', { class: 'ss-prov-section', id: 'ss-gamelet-provenance' });
          settleBox.append(el('div', { class: 'ss-card-head' }, '本局结算 · 角色亲历与公开来源'));
          if (!g.actorId || !participant) {
            settleBox.append(renderProvenanceBlock(null, { label: '无绑定角色事件' }));
          } else {
            settleBox.append(renderProvenanceBlock(settledEv || null, {
              onSelect: () => {
                if (settledEv) selectedEventKey = makeEventKey(settledEv);
                store.setSelected('actor', g.actorId);
              },
            }));
            const goActor = el('button', { type: 'button', class: 'ss-btn', id: 'ss-open-actor-prov' }, `查看 ${participant.name} 亲历卡`);
            goActor.addEventListener('click', () => {
              if (settledEv) selectedEventKey = makeEventKey(settledEv);
              store.setCat('actors');
              store.setSelected('actor', g.actorId);
            });
            settleBox.append(goActor);
          }
          panel.append(settleBox);
        }
        if (g.lastExchange?.comparison) {
          const review = el('details', { class: 'ss-note' });
          review.append(el('summary', {}, '复盘上一拍 · 对手出招不变时，换招会怎样？'));
          const prior = g.lastExchange.prior;
          if (prior) {
            const forecast = g.lastExchange.comparison.map(row => `${row.label} ${Math.round(prior[row.move] * 100)}%`);
            review.append(el('p', { 'data-wits-forecast': '' }, `出招前，对方根据此前交手估计你会选 · ${forecast.join('、')}`));
          }
          for (const row of g.lastExchange.comparison) {
            const title = row.move === g.lastExchange.playerMove ? `你选择了${row.label}` : row.label;
            const cost = `己方损失 ${row.playerLoss}，对方损失 ${row.rivalLoss}，暴露 ${row.exposure > 0 ? '+' : ''}${row.exposure}`;
            review.append(el('p', { 'data-wits-review': row.move }, `${title} · ${cost}`));
          }
          const branches = g.lastExchange.comparison;
          const options = branches.find(row => row.followUps?.length)?.followUps;
          if (options) {
            const picker = el('select', { class: 'ss-input', 'aria-label': '假设下一拍出招', 'data-wits-next': '' });
            for (const option of options) picker.append(el('option', { value: option.playerMove }, option.label));
            const preview = el('div', { 'aria-live': 'polite' });
            const refresh = () => {
              preview.replaceChildren();
              for (const branch of branches) {
                const next = branch.followUps.find(item => item.playerMove === picker.value);
                const summary = next ? `对方${next.replyLabel}，剩余立场 你 ${next.playerDisp} / 对方 ${next.rivalDisp}`
                  + (next.settled ? '（结束）' : '') : '上一拍已结束';
                preview.append(el('p', { 'data-wits-path': branch.move }, `上拍${branch.label} → ${summary}`));
              }
            };
            picker.addEventListener('change', refresh);
            refresh();
            review.append(el('label', {}, '再推演一拍 · 假如接下来选择'), picker, preview);
          }
          panel.append(review);
        }
      }
      cardHost.append(panel);
      return;
    }

    if (cat === 'plugins') {
      head.append(el('strong', {}, '插件中心（RPG Maker 式独立扩展）'));
      panel.append(head);
      const grid = el('div', { class: 'ss-grid' });
      Object.values(snap.pluginRegistry?.plugins || {}).forEach((pl) => {
        const c = el('div', { class: 'ss-card' });
        const hd = el('div', { class: 'ss-card-head' });
        hd.append(el('strong', {}, pl.name), el('span', { class: 'ss-pill' }, pl.category));
        const tb = el('button', { type: 'button', class: `ss-btn${pl.enabled ? ' primary' : ''}`, style: 'width:100%;margin-top:5px', 'data-plugin-toggle': pl.id },
          pl.enabled ? '已启用（点停用）' : '已停用（点启用）');
        tb.addEventListener('click', () => runOp({ op: 'plugin_toggle', pluginId: pl.id }));
        c.append(hd, el('div', { class: 'ss-muted', style: 'font-size:0.72rem' }, pl.description), tb);
        c.addEventListener('click', (e) => { if (e.target !== tb) store.setSelected('plugin', pl.id); });
        grid.append(c);
      });
      panel.append(grid);
      cardHost.append(panel);
      return;
    }

    const extPanel = renderExtendedCenterPanel(cat, st, {
      runOp, store, audio,
      getAssetAudit: () => assetAudit,
      setAssetAudit: (v) => { assetAudit = v; renderCenterCards(store.getState()); },
      getLastDice: () => lastDice,
      setLastDice: (v) => { lastDice = v; renderCenterCards(store.getState()); },
    });
    if (extPanel) cardHost.append(extPanel);
  }

  function renderRight(st) {
    right.replaceChildren();
    right.append(rightDrawerHead);
    right.append(el('div', { class: 'ss-tree-title ss-heading-accent', style: 'padding-left:0;font-size:0.78rem' }, '属性检查器'));

    if (refGuard) {
      const w = el('div', { class: 'ss-note high' });
      w.append(el('strong', {}, '还有别的规则/牵线正盯着它：'));
      refGuard.refs.forEach((rf) => w.append(el('div', {}, `· [${rf.via}] ${rf.label}`)));
      const row = el('div', { class: 'ss-row', style: 'margin-top:5px' });
      const f = el('button', { type: 'button', class: 'ss-btn danger' }, '连引用删除');
      f.addEventListener('click', () => runOp({ ...refGuard.body, forceCascade: true }));
      const k = el('button', { type: 'button', class: 'ss-btn' }, '取消');
      k.addEventListener('click', () => { refGuard = null; renderRight(store.getState()); });
      row.append(f, k); w.append(row); right.append(w);
    }

    const snap = st.snap;
    if (!snap) return;
    const { kind, id } = st.selected;
    const mk = (lbl, ctrl) => { const w = el('label', { class: 'ss-field' }, lbl); w.append(ctrl); return w; };

    if (kind === 'stock') {
      const slot = (snap.slots || []).find((s) => s.uid === id);
      if (slot) {
        const lblIn = el('input', { class: 'ss-input', value: slot.zhLabel });
        const valIn = el('input', { class: 'ss-input', type: 'number', value: String(slot.value) });
        const baseIn = el('input', { class: 'ss-input', type: 'number', value: String(slot.baseline) });
        const laySel = el('select', { class: 'ss-select' });
        LAYER_OPTS.forEach(([v, l]) => laySel.append(el('option', { value: v }, l)));
        laySel.value = slot.layer;
        const decSel = el('select', { class: 'ss-select' });
        DECAY_OPTS.forEach(([v, l]) => decSel.append(el('option', { value: v }, l)));
        decSel.value = slot.decayMode;
        const save = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存这一格');
        save.addEventListener('click', () => runOp({
          op: 'update_stock_slot', scope: slot.scope, ownerId: slot.ownerId, key: slot.key,
          label: lblIn.value.trim(), value: Number(valIn.value), baseline: Number(baseIn.value),
          layer: laySel.value, decayMode: decSel.value,
        }));
        const del = el('button', { type: 'button', class: 'ss-btn danger', style: 'width:100%;margin-top:5px' }, '删掉这一格');
        del.addEventListener('click', () => runOp({ op: 'remove_stock_slot', scope: slot.scope, ownerId: slot.ownerId, key: slot.key }));
        const more = el('details', { class: 'ss-details' });
        more.append(el('summary', {}, '展开更多设置'), mk('回落曲线', decSel));
        right.append(mk('中文名', lblIn), mk('当前值', valIn), mk('常态值', baseIn), mk('回落快慢', laySel), more, save, del);
        return;
      }
    }

    if (kind === 'actor') {
      const a = (snap.actors || []).find((x) => x.id === id);
      if (a) {
        const nIn = el('input', { class: 'ss-input', value: a.name });
        const dIn = el('input', { class: 'ss-input', value: a.defense || '' });
        const bIn = el('input', { class: 'ss-input', value: a.beliefs?.blindSpot || '' });
        const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存角色资料');
        sv.addEventListener('click', () => runOp({ op: 'update_actor_profile', actorId: a.id, name: nIn.value.trim(), defense: dIn.value.trim(), blindSpot: bIn.value.trim() }));
        const inspLinks = el('div', { class: 'ss-row', style: 'margin-top:6px;gap:6px' });
        const inspOc = el('a', {
          class: 'ss-btn',
          href: `/oc-gallery?actorId=${encodeURIComponent(a.id)}`,
          'data-inspector-oc-link': a.id,
        }, '在人物馆打开 ↗');
        inspOc.addEventListener('click', () => {
          saveReturnContext({ ...getReturnContext(store.getState()), selectedKind: 'actor', selectedId: a.id, actorId: a.id });
        });
        const inspWp = el('button', {
          type: 'button',
          class: 'ss-btn',
          id: 'ss-inspector-open-wp',
          'data-inspector-wp-link': a.id,
        }, '检视规则与信念');
        inspWp.addEventListener('click', async () => {
          const curSt = store.getState();
          const bound = wpResolveBoundActorContext(a.id, curSt);
          wpState.returnContext = getReturnContext(curSt);
          wpState.tab = 'world';
          wpState.nodeId = 'inst_knights';
          wpResetOcTarget({
            nodeId: bound.linkedOcId,
            mode: 'bound',
            actorId: a.id,
            studioRev: bound.studioRev,
          });
          store.setSelected('actor', a.id);
          await wpLoadWorld(wpState.nodeId);
          if (bound.linkedOcId) await wpLoadOc(bound.linkedOcId, { mode: 'bound' });
          wpState.lastCat = 'world_sim';
          store.setCat('world_sim');
        });
        inspLinks.append(inspOc, inspWp);
        right.append(mk('角色名', nIn), mk('防御习惯', dIn), mk('盲区（保密）', bIn), sv, inspLinks);
        const actorEvents = (snap.gameletEvents || []).filter(ev => ev.actorId === a.id);
        const provSec = el('div', { class: 'ss-prov-section', id: 'ss-inspector-provenance' });
        provSec.append(el('div', { class: 'ss-card-head' }, `亲历事件与公开来源（${actorEvents.length}）`));
        if (!actorEvents.length) {
          provSec.append(renderProvenanceBlock(null, { compact: true }));
        } else {
          for (const ev of [...actorEvents].reverse()) {
            provSec.append(renderProvenanceBlock(ev, {
              onSelect: () => {
                selectedEventKey = makeEventKey(ev);
                renderRight(store.getState());
                rerenderCenter();
              },
            }));
          }
        }
        right.append(provSec);
        const canonInsp = renderExtendedInspector('actor', a.id, st, { runOp, store });
        if (canonInsp) right.append(canonInsp);
        return;
      }
    }

    if (kind === 'iceberg') {
      const n = snap.cube?.icebergNodes?.[id];
      if (n) {
        const lIn = el('input', { class: 'ss-input', value: n.label });
        const eIn = el('input', { class: 'ss-input', type: 'number', value: String(n.emergence) });
        const rIn = el('input', { class: 'ss-input', type: 'number', value: String(n.ratePerTick) });
        const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存冰山暗线');
        sv.addEventListener('click', () => runOp({ op: 'cube_upsert_iceberg', id: n.id, label: lIn.value.trim(), emergence: Number(eIn.value), ratePerTick: Number(rIn.value) }));
        const sink = el('button', { type: 'button', class: 'ss-btn', style: 'width:100%;margin-top:5px' }, '沉回余波');
        sink.addEventListener('click', () => runOp({ op: 'cube_sink_iceberg', id: n.id, aftermathNote: `${n.label} 已留余波` }));
        right.append(mk('暗线名', lIn), mk('当前浮出度', eIn), mk('每拍增速', rIn), sv, sink);
        return;
      }
    }

    const extInsp = renderExtendedInspector(kind, id, st, { runOp, store });
    if (extInsp) {
      right.append(extInsp);
      return;
    }

    if (kind === 'clip') {
      const p = (snap.cube?.timelinePlacements || []).find((x) => x.id === id);
      if (p) {
        const stIn = el('input', { class: 'ss-input', type: 'number', step: '0.5', value: String(p.startTick) });
        const duIn = el('input', { class: 'ss-input', type: 'number', step: '0.5', value: String(p.duration) });
        const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存摆放坐标');
        sv.addEventListener('click', () => runOp({ op: 'cube_move_timeline', id: p.id, startTick: Number(stIn.value), duration: Number(duIn.value) }));
        const rm = el('button', { type: 'button', class: 'ss-btn danger', style: 'width:100%;margin-top:5px' }, '只从轴上撤下');
        rm.addEventListener('click', () => { runOp({ op: 'cube_remove_timeline', id: p.id }); store.setSelected('', ''); });
        right.append(el('div', { class: 'ss-note' }, '纯摆放记录：改动不影响冰山和侧面'), mk('开始拍', stIn), mk('持续拍数', duIn), sv, rm);
        return;
      }
    }

    if (kind === 'plugin') {
      const pl = snap.pluginRegistry?.plugins?.[id];
      if (pl) {
        right.append(el('div', { class: 'ss-note' }, `${pl.name} · v${pl.version}`));
        Object.entries(pl.params || {}).forEach(([pk, spec]) => {
          if (spec.type === 'boolean') {
            const b = el('button', { type: 'button', class: `ss-btn${spec.value ? ' primary' : ''}`, style: 'width:100%;margin-bottom:5px' }, `${spec.label}：${spec.value ? '开' : '关'}`);
            b.addEventListener('click', () => runOp({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: !spec.value }));
            right.append(b);
          } else if (spec.type === 'select') {
            const sel = el('select', { class: 'ss-select' });
            (spec.options || []).forEach((o) => sel.append(el('option', { value: o }, o)));
            sel.value = spec.value;
            sel.addEventListener('change', () => runOp({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: sel.value }));
            right.append(mk(spec.label || pk, sel));
          } else {
            const inp = el('input', { type: 'number', class: 'ss-input', value: String(spec.value) });
            inp.addEventListener('change', () => runOp({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: Number(inp.value) }));
            right.append(mk(spec.label || pk, inp));
          }
        });
        return;
      }
    }

    right.append(el('div', { class: 'ss-note' }, '点中间卡片或时间轴上的任意块，这里只显示它自己的参数。'));
  }

  // Non-fixed collapsible PURE Timeline with real Pointer Events (drag, edge resize, ruler scrub)
  function renderTimeline(st) {
    timeline.replaceChildren();
    if (isMobile()) {
      const tlCloseHead = el('div', { class: 'ss-drawer-head ss-tl-drawer-head' });
      const tlCloseBtn = el('button', { type: 'button', class: 'ss-btn ss-drawer-close', 'data-drawer-close': 'timeline', 'aria-label': '收起时间轴' }, '收起');
      tlCloseBtn.addEventListener('click', () => closeMobileDrawers({ restoreFocus: true }));
      tlCloseHead.append(el('strong', {}, '剪辑时间轴'), tlCloseBtn);
      timeline.append(tlCloseHead);
    }
    timeline.classList.toggle('is-collapsed', !st.timelineOpen);
    app.classList.toggle('no-tl', !st.timelineOpen);
    const cube = st.snap?.cube || { timelineTracks: [], timelinePlacements: [] };
    const hd = el('div', { class: 'ss-tl-head' });
    const l = el('div', { class: 'ss-row' });
    const tg = el('button', { type: 'button', class: 'ss-btn', id: 'ss-tl-toggle' }, st.timelineOpen ? '▾ 收起剪辑轴' : '▴ 展开剪辑轴（可拖拽）');
    tg.addEventListener('click', () => {
      if (isMobile() && mobileDrawers.timeline) closeMobileDrawers({ restoreFocus: true });
      else store.setTimelineOpen(!st.timelineOpen);
    });
    l.append(tg, el('span', { class: 'ss-pill', id: 'ss-tl-playhead-lbl' }, `播放头 ${st.playheadTick.toFixed(1)} / ${AXIS_TICKS} 拍`));
    // Real NLE engine actions (standalone nle_* ops on the selected clip / whole timeline).
    const selClipId = st.selected.kind === 'clip' ? st.selected.id : '';
    const nleAct = el('div', { class: 'ss-row', style: 'flex-wrap:wrap' });
    const bSplit = el('button', { type: 'button', class: 'ss-btn', id: 'ss-nle-split', title: '在播放头处把选中块一分为二' }, '✂ 在播放头分割');
    bSplit.addEventListener('click', () => {
      if (!selClipId) { store.setNotice('请先点选时间轴上的一个块再分割。', 'warn'); return; }
      runOp({ op: 'nle_split', clipId: selClipId, atTick: st.playheadTick });
    });
    const bRip = el('button', { type: 'button', class: 'ss-btn danger', id: 'ss-nle-ripple', title: '删除选中块并让其后的块前移补位' }, '⟸ 波纹删除');
    bRip.addEventListener('click', () => {
      if (!selClipId) { store.setNotice('请先点选时间轴上的一个块再波纹删除。', 'warn'); return; }
      runOp({ op: 'nle_ripple_delete', clipId: selClipId });
    });
    const bOv = el('button', { type: 'button', class: 'ss-btn', id: 'ss-nle-overlaps', title: '检查同轨同层的重叠' }, '⬒ 检重叠');
    bOv.addEventListener('click', async () => {
      const ar = await readOp({ op: 'nle_overlaps' });
      if (!ar) return;
      const list = Array.isArray(ar.nleOverlaps) ? ar.nleOverlaps : [];
      if (!list.length) { store.setNotice('检重叠完成：没有发现同轨重叠。', 'ok'); return; }
      const show = list.slice(0, 5).map((o) => `${o.a} ↔ ${o.b}（${o.trackId}，${o.overlapStart}-${o.overlapEnd} 拍）`).join('；');
      store.setNotice(`发现 ${list.length} 处重叠：${show}${list.length > 5 ? '…' : ''}`, 'warn');
    });
    const bScript = el('button', { type: 'button', class: 'ss-btn', id: 'ss-nle-script', title: '导出 Markdown 分镜脚本' }, '▤ 导出分镜脚本');
    bScript.addEventListener('click', async () => {
      const ar = await readOp({ op: 'nle_export_script', format: 'markdown' });
      if (ar?.shootingScript?.text !== undefined) openScriptPreview(ar.shootingScript.text);
    });
    nleAct.append(bSplit, bRip, bOv, bScript);
    hd.append(l, nleAct, el('span', { class: 'ss-muted', style: 'font-size:0.7rem' }, `摆放块 ${(cube.timelinePlacements || []).length}（拖块移拍 · 拖右缘调时长 · 撤下不删冰山）`));
    timeline.append(hd);
    if (!st.timelineOpen) return;

    const ruler = el('div', { class: 'ss-tl-ruler', id: 'ss-tl-ruler' });
    for (let t = 0; t <= AXIS_TICKS; t += 1) {
      ruler.append(el('span', { class: 'ss-tl-tick', style: `left:${(t / AXIS_TICKS) * 100}%` }, String(t)));
    }
    const scrubFromClientX = (clientX) => {
      const rect = ruler.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const t = Math.round(ratio * AXIS_TICKS * 2) / 2;
      ensureCompositor().setPlayhead(t);
      store.setPlayhead(t);
    };
    ruler.addEventListener('pointerdown', (e) => {
      scrubFromClientX(e.clientX);
      const onMove = (ev) => scrubFromClientX(ev.clientX);
      const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
    timeline.append(ruler);

    (cube.timelineTracks || []).forEach((trk) => {
      const row = el('div', { class: 'ss-tl-track' });
      row.append(el('div', { class: 'ss-tl-label' }, trk.label));
      const lane = el('div', { class: 'ss-tl-lane', 'data-track-id': trk.id });
      lane.append(el('div', { class: 'ss-tl-playhead', style: `left:${Math.min(100, (st.playheadTick / AXIS_TICKS) * 100)}%` }));

      (cube.timelinePlacements || []).filter((p) => p.trackId === trk.id).forEach((p) => {
        const leftPct = Math.min(96, (p.startTick / AXIS_TICKS) * 100);
        const widthPct = Math.max(6, Math.min(100 - leftPct, (p.duration / AXIS_TICKS) * 100));
        const name = cube.facetBundles?.[p.refId]?.label || cube.icebergNodes?.[p.refId]?.label || p.refId;
        const clip = el('div', {
          class: `ss-tl-clip${trk.id === 'trk_visual' ? ' is-visual' : ''}${st.selected.kind === 'clip' && st.selected.id === p.id ? ' is-selected' : ''}`,
          style: `left:${leftPct}%;width:${widthPct}%`,
          'data-clip-id': p.id,
        });
        clip.append(el('span', { style: 'overflow:hidden;text-overflow:ellipsis' }, name));
        const del = el('button', { type: 'button', class: 'ss-tl-del', title: '只从轴上撤下' }, '×');
        del.addEventListener('pointerdown', (e) => e.stopPropagation());
        del.addEventListener('click', (e) => { e.stopPropagation(); runOp({ op: 'cube_remove_timeline', id: p.id }); });
        const rs = el('div', { class: 'ss-tl-resize', title: '拖拽调整持续拍数' });

        // Drag clip horizontally (0.5-tick snap) AND vertically across tracks!
        clip.addEventListener('pointerdown', (e) => {
          if (e.target === rs || e.target === del) return;
          e.preventDefault();
          store.setSelected('clip', p.id);
          const laneRect = lane.getBoundingClientRect();
          const startX = e.clientX;
          const origStart = p.startTick;
          const origTrack = p.trackId;
          dragState = { id: p.id, nextStart: origStart, nextTrack: origTrack };
          const onMove = (ev) => {
            const dt = ((ev.clientX - startX) / Math.max(1, laneRect.width)) * AXIS_TICKS;
            let snapped = Math.max(0, Math.min(AXIS_TICKS - 0.5, Math.round((origStart + dt) * 2) / 2));
            // Magnetic snap to nearby clip edges within 0.35 tick
            for (const other of cube.timelinePlacements || []) {
              if (other.id === p.id) continue;
              if (Math.abs(snapped - other.startTick) <= 0.35) snapped = other.startTick;
              const otherEnd = other.startTick + other.duration;
              if (Math.abs(snapped - otherEnd) <= 0.35) snapped = otherEnd;
            }
            dragState.nextStart = snapped;
            clip.style.left = `${(snapped / AXIS_TICKS) * 100}%`;
            // Hit-test track lane under pointer for cross-track dragging
            const els = document.elementsFromPoint ? document.elementsFromPoint(ev.clientX, ev.clientY) : [];
            const hitLane = els.find((node) => node?.dataset?.trackId);
            if (hitLane && hitLane.dataset.trackId !== dragState.nextTrack) {
              dragState.nextTrack = hitLane.dataset.trackId;
              timeline.querySelectorAll('.ss-tl-lane').forEach((ln) => ln.classList.remove('is-drop-target'));
              hitLane.classList.add('is-drop-target');
            }
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            timeline.querySelectorAll('.ss-tl-lane').forEach((ln) => ln.classList.remove('is-drop-target'));
            const finalStart = dragState?.nextStart ?? origStart;
            const finalTrack = dragState?.nextTrack ?? origTrack;
            dragState = null;
            if (finalStart !== origStart || finalTrack !== origTrack) {
              runOp({ op: 'cube_move_timeline', id: p.id, startTick: finalStart, trackId: finalTrack });
            }
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        });

        // Resize clip duration via right edge handle
        rs.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          store.setSelected('clip', p.id);
          const laneRect = lane.getBoundingClientRect();
          const startX = e.clientX;
          const origDur = p.duration;
          dragState = { id: p.id, nextDur: origDur };
          const onMove = (ev) => {
            const dd = ((ev.clientX - startX) / Math.max(1, laneRect.width)) * AXIS_TICKS;
            const snapped = Math.max(0.5, Math.min(AXIS_TICKS - p.startTick, Math.round((origDur + dd) * 2) / 2));
            dragState.nextDur = snapped;
            clip.style.width = `${(snapped / AXIS_TICKS) * 100}%`;
          };
          const onUp = () => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            const finalDur = dragState?.nextDur ?? origDur;
            dragState = null;
            if (finalDur !== origDur) runOp({ op: 'cube_move_timeline', id: p.id, duration: finalDur });
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
        });

        clip.append(del, rs);
        lane.append(clip);
      });
      row.append(lane);
      timeline.append(row);
    });
  }

  function openScriptPreview(text) {
    modalHost.replaceChildren();
    const bg = el('div', { class: 'ss-modal-bg' });
    const box = el('div', { class: 'ss-modal', style: 'width:min(720px,100%)' });
    box.append(el('strong', { class: 'ss-heading-accent', style: 'display:block;margin-bottom:8px' }, '分镜脚本预览（Markdown）'));
    const ta = el('textarea', { class: 'ss-input', readonly: 'readonly', rows: '14', style: 'width:100%;box-sizing:border-box;font-family:monospace;font-size:0.72rem;white-space:pre' });
    ta.value = text;
    const row = el('div', { class: 'ss-row', style: 'margin-top:10px;justify-content:flex-end' });
    const cp = el('button', { type: 'button', class: 'ss-btn primary' }, '复制');
    cp.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(ta.value); store.setNotice('分镜脚本已复制到剪贴板。', 'ok'); }
      catch {
        ta.focus(); ta.select();
        store.setNotice('浏览器不允许自动复制，已选中全文，请按 Ctrl+C。', 'warn');
      }
    });
    const cl = el('button', { type: 'button', class: 'ss-btn' }, '关闭');
    cl.addEventListener('click', () => modalHost.replaceChildren());
    row.append(cp, cl);
    box.append(ta, row);
    bg.addEventListener('click', (e) => { if (e.target === bg) modalHost.replaceChildren(); });
    bg.append(box);
    modalHost.append(bg);
  }

  function openQuickAdd(kind, actorId) {
    modalHost.replaceChildren();
    const bg = el('div', { class: 'ss-modal-bg' });
    const box = el('div', { class: 'ss-modal', style: 'width:min(420px,100%)' });
    const lbl = kind === 'stock' ? '新加自定义数值' : (kind === 'switch' ? '新加全局开关' : (kind === 'memory' ? '记一段经历' : '留一条痕迹'));
    box.append(el('strong', { class: 'ss-heading-accent', style: 'display:block;margin-bottom:8px' }, lbl));
    const inp = el('input', { class: 'ss-input', placeholder: '输入中文名称或内容…' });
    const row = el('div', { class: 'ss-row', style: 'margin-top:10px;justify-content:flex-end' });
    const cBtn = el('button', { type: 'button', class: 'ss-btn' }, '取消');
    cBtn.addEventListener('click', () => modalHost.replaceChildren());
    const okBtn = el('button', { type: 'button', class: 'ss-btn primary' }, '加上');
    okBtn.addEventListener('click', () => {
      const txt = inp.value.trim();
      if (!txt) return;
      modalHost.replaceChildren();
      if (kind === 'stock') runOp({ op: 'add_custom_axis', scope: 'actor', key: `ax_${Date.now().toString(36).slice(-4)}`, label: txt, layer: 'L1', value: 50 });
      else if (kind === 'switch') runOp({ op: 'toggle_global_switch', key: txt, value: false });
      else if (kind === 'memory') runOp({ op: 'add_memory', actorId, event: txt });
      else if (kind === 'trace') runOp({ op: 'add_trace', text: txt, kind: 'clue', decayPerTick: 5 });
    });
    row.append(cBtn, okBtn);
    box.append(inp, row);
    bg.addEventListener('click', (e) => { if (e.target === bg) modalHost.replaceChildren(); });
    bg.append(box);
    modalHost.append(bg);
    inp.focus();
  }

  function openDispatchModal() {
    modalHost.replaceChildren();
    const bg = el('div', { class: 'ss-modal-bg' });
    const box = el('div', { class: 'ss-modal' });
    const hd = el('div', { class: 'ss-panel-head' });
    hd.append(el('strong', {}, '扔 TXT 和素材图 → 预览 6 栏分拣，勾选确认再入库'));
    const cl = el('button', { type: 'button', class: 'ss-btn' }, '关闭');
    cl.addEventListener('click', () => modalHost.replaceChildren());
    hd.append(cl);

    const ta = el('textarea', {
      class: 'ss-textarea', rows: '4', id: 'ss-dispatch-txt',
      placeholder: '角色：阿岚、渡鸦\n地方：旧钟楼\n被锁住的铁门在雨夜传出谣言。\n推门过场动画：拿到钥匙靠近门打开，冷风惊动屋内人并留湿脚印。',
    });
    const assetsIn = el('input', { class: 'ss-input', id: 'ss-dispatch-assets', style: 'margin-top:6px', placeholder: '铁门_关.png, 铁门_半开.png, 铁门_全开.png' });
    const br = el('div', { class: 'ss-row', style: 'margin-top:8px' });
    const btnLlm = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-dispatch-llm' }, 'LLM 智能分拣');
    const btnOff = el('button', { type: 'button', class: 'ss-btn', id: 'ss-dispatch-off' }, '快速离线分拣');
    btnLlm.addEventListener('click', async () => {
      btnLlm.disabled = true; btnLlm.textContent = '分拣中…';
      try {
        const r = await fetch('/api/studio/dispatch-llm', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: ta.value, assets: assetsIn.value }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.code || 'DISPATCH_FAILED');
        pendingDraft = d; dispatchMode = d.dispatchMode || 'offline_rule';
        openDispatchModal();
      } catch (e) { store.setNotice(`分拣失败：${e.message}`, 'warn'); modalHost.replaceChildren(); }
    });
    btnOff.addEventListener('click', async () => {
      const d = await runOp({ op: 'dispatch_preview', text: ta.value, assets: assetsIn.value });
      if (d?.actionResult?.dispatchDraft) {
        pendingDraft = d.actionResult.dispatchDraft; dispatchMode = 'offline_rule'; openDispatchModal();
      }
    });
    br.append(btnLlm, btnOff);
    box.append(hd, ta, assetsIn, br);

    if (pendingDraft) {
      const tag = dispatchMode === 'llm_enhanced' ? '真 LLM' : (dispatchMode === 'offline_rule_fallback' ? '离线回退' : '离线规则');
      box.append(el('div', { class: 'ss-note', style: 'margin-top:6px' }, `[${tag}] ${pendingDraft.summary}`));
      const cols = pendingDraft.columns || {};
      const ch = el('div', { class: 'ss-dispatch-cols' });
      const mkC = (t, arr, fn) => {
        const c = el('div', { class: 'ss-card' });
        c.append(el('strong', { class: 'ss-heading-accent', style: 'display:block;margin-bottom:4px' }, `${t} (${arr.length})`));
        arr.forEach((it) => {
          const lb = el('label', { class: 'ss-chk' });
          const ck = el('input', { type: 'checkbox' }); ck.checked = it.selected !== false;
          ck.addEventListener('change', () => { it.selected = ck.checked; });
          lb.append(ck, el('span', {}, fn(it)));
          c.append(lb);
        });
        return c;
      };
      ch.append(
        mkC('① 角色', cols.actors || [], (x) => x.name),
        mkC('② 地方', cols.scenes || [], (x) => x.name),
        mkC('③ 冰山暗线', cols.icebergs || [], (x) => x.label),
        mkC('④ 多侧面结合体', cols.bundles || [], (x) => `${x.label} (图${x.artFacet?.frames?.length || 0})`),
        mkC('⑤ 纯摆放草稿', cols.timeline || [], (x) => `${x.refId} @${x.startTick}+${x.duration}`),
        mkC('⑥ 群组嵌套', cols.composites || [], (x) => x.label),
      );
      const applyB = el('button', { type: 'button', class: 'ss-btn warn', id: 'ss-dispatch-apply', style: 'width:100%;margin-top:8px' }, '确认分拣入库（不覆盖已有内容）');
      applyB.addEventListener('click', async () => {
        const dr = pendingDraft; pendingDraft = null;
        modalHost.replaceChildren();
        await runOp({ op: 'dispatch_apply', draft: dr });
        store.setTimelineOpen(true);
        store.setCat('monitor');
      });
      box.append(ch, applyB);
    }
    bg.addEventListener('click', (e) => { if (e.target === bg) modalHost.replaceChildren(); });
    bg.append(box);
    modalHost.append(bg);
  }

  // Isolate a failing panel: show an error card in its host instead of breaking the whole shell.
  function guardPanel(label, host, fn) {
    try { fn(); } catch (e) {
      try {
        host.replaceChildren(el('div', { class: 'ss-card ss-danger-text' },
          `${label}渲染出错，已隔离，其余面板不受影响。可刷新页面，或用 P1_SAFE_MODE=1 重启。（${e?.message || '未知错误'}）`));
      } catch { /* host unavailable */ }
      try { console.error('[studio_shell] panel failed:', label, e); } catch { /* no console */ }
    }
  }

  // Global error boundary: friendly notice instead of silent breakage.
  let lastBoundaryAt = 0;
  function boundaryNotice(kind, err) {
    const now = Date.now();
    if (now - lastBoundaryAt < 3000) return;
    lastBoundaryAt = now;
    const msg = String(err?.message || err || '未知错误').slice(0, 120);
    try {
      store.setNotice(`页面出现意外错误（${kind}）：${msg}。界面仍可使用；若反复出现，请用安全模式 P1_SAFE_MODE=1 重启服务并导出诊断包。`, 'warn');
    } catch { /* store unavailable */ }
  }
  window.addEventListener('error', (ev) => boundaryNotice('error', ev?.error || ev?.message));
  window.addEventListener('unhandledrejection', (ev) => boundaryNotice('promise', ev?.reason));

  function resolveActiveSubjectId(st) {
    const sel = st?.selected;
    if (sel?.id && (sel.kind === 'actor' || sel.kind === 'scene')) return String(sel.id);
    const actorId = st?.snap?.activeActorId || '';
    return actorId ? String(actorId) : '';
  }
  window.p1ActiveSubjectId = () => resolveActiveSubjectId(store.getState());

  function syncInspectorEntrySubjects(st) {
    const subjectId = resolveActiveSubjectId(st);
    const sel = st?.selected;
    const subjectKind = sel?.id && (sel.kind === 'actor' || sel.kind === 'scene')
      ? String(sel.kind)
      : (subjectId ? 'actor' : '');
    for (const id of ['ss-st-cy', 'subject-panel', 'asset-upload-panel', 'tl-lanes']) {
      const node = document.getElementById(id);
      if (!node) continue;
      node.setAttribute('data-subject-id', subjectId);
      node.setAttribute('data-subject-kind', subjectKind);
    }
  }

  // Subscribe ONCE to the unified store — zero duplicate state!
  let prevSubscribedCat = store.getState().activeCat;
  store.subscribe((st) => {
    if (prevSubscribedCat === 'terra_atlas' && st.activeCat !== 'terra_atlas') {
      clearAtlasUrlIfPresent();
    }
    prevSubscribedCat = st.activeCat;
    syncLegacyVisibility(st.activeCat);
    syncInspectorEntrySubjects(st);
    app.classList.toggle('play-mode-wide', st.activeCat === 'play');
    syncAudio(st.snap);
    const comp = ensureCompositor();
    if (st.snap && st.snap.studioRev != null) {
      app.dataset.studioRev = String(st.snap.studioRev);
    } else {
      delete app.dataset.studioRev;
    }
    if (st.snap) comp.setStudio(st.snap);
    if (!comp.isPlaying()) comp.setPlayhead(st.playheadTick);
    renderTopbar(st);
    if (!isStrippedStandalone) {
      renderContextBar(st);
      renderBackboneBar();
      renderLeft(st);
      guardPanel('右侧属性面板', right, () => renderRight(st));
      if (!dragState) renderTimeline(st);
    }
    renderNotice(st);
    guardPanel('中央面板', cardHost, () => renderCenterCards(st));
  });

  // Refresh after a switch toggle in the RP stage's F8 popover.
  window.addEventListener('p1:studio-changed', () => {
    try { store.refresh(); } catch { /* ignore */ }
  });

  // Hero entry buttons route into the real playable stage (play) or the director/monitor (monitor).
  document.getElementById('btn-enter-stage')?.addEventListener('click', () => {
    store.setTimelineOpen(false);
    store.setCat('play');
  });
  document.getElementById('btn-enter-director')?.addEventListener('click', () => {
    ensureLegacyHudHidden();
    store.setCat('monitor');
  });

  renderBackboneBar();
  refreshBackboneStatus();
  wireInspectorEntries(document);
  if (pageScope && pageScope.cat && findPanel(pageScope.cat)) {
    const hero = document.getElementById('hero-splash');
    if (hero) hero.hidden = true;
    theater.classList.remove('theater-hidden');
    getLegacy();
    store.setCat(pageScope.cat);
    store.setTimelineOpen(false);
  }
  store.refresh().then((snap) => {
    const ctx = restoreReturnContext();
    if (!ctx) return;
    const hero = document.getElementById('hero-splash');
    if (hero) hero.hidden = true;
    theater.classList.remove('theater-hidden');
    if (ctx.eventKey) selectedEventKey = ctx.eventKey;
    const lockCat = pageScope && pageScope.cat ? pageScope.cat : ctx.cat;
    if (lockCat && findPanel(lockCat)) store.setCat(lockCat);
    if (ctx.selectedKind && ctx.selectedId) {
      store.setSelected(ctx.selectedKind, ctx.selectedId);
    } else if (ctx.actorId && (snap?.actors || []).some(a => a.id === ctx.actorId)) {
      store.setSelected('actor', ctx.actorId);
    }
    if (ctx.eventKey && !findEventForContext(snap, ctx.actorId, ctx.eventKey)) {
      store.setNotice('已返回工作台；此前选中的来源事件已变更或缺失。', 'warn');
    } else if (ctx.cat) {
      store.setNotice('已返回原工作台上下文，角色与事件选中状态已保留。', 'ok');
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initStudioShell, { once: true });
else initStudioShell();
