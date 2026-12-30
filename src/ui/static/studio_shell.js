// studio_shell.js - Single unified 4-zone NLE/RPG studio shell (replaces overlapping shells/modals).
// Zones:
//   Top   : Brand · Undo/Redo (Ctrl+Z/Shift+Z) · Tick · [+ 扔TXT/图] · [开演舞台 / 监视器]
//   Left  : Function -> Category nav tree (zero duplicate menus)
//   Center: Persistent HiDPI Canvas2D Monitor (never destroyed on edits) OR RP Play Stage OR Category Cards
//   Right : Single contextual Inspector (with reference guard + collapsed advanced/tech sections)
//   Bottom: Non-fixed collapsible PURE Timeline with real Pointer Events drag, edge resize & ruler scrub

import { createStudioStore } from './studio_store.js';
import { createStageCompositor } from './stage_compositor.js';
import { createStageAudio } from './stage_audio.js';
import {
  renderExtendedCenterPanel, renderExtendedInspector, renderCanonicalOwnershipCard,
} from './studio_shell_panels.js';
import { LEGACY_DOM_PANELS, buildNavGroups, findLegacyPanelById, findPanel, matchesPanel } from './panel_registry.js';

const el = (tag, attrs = {}, text = null) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (v !== null && v !== undefined) n.setAttribute(k, String(v));
  }
  if (text != null) n.textContent = String(text);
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

  const legacyHome = el('div', { id: 'ss-legacy-pool', hidden: '' });
  const legacySlot = el('div', { id: 'ss-legacy-slot', hidden: '' });

  const getLegacy = () => {
    if (!activeLegacyNodes) {
      const panels = {};
      for (const spec of LEGACY_DOM_PANELS) {
        const node = document.getElementById(spec.domId);
        if (node) panels[spec.id] = node;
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
  const app = el('div', { class: 'ss-app', id: 'ss-app' });
  const topbar = el('header', { class: 'ss-topbar', id: 'ss-topbar' });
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

  const mkSplit = (cls, id, orient, title) => el('div', {
    class: cls, id, role: 'separator', 'aria-orientation': orient, title,
  });
  const splitL = mkSplit('ss-split-v', 'ss-split-left', 'vertical', '拖拉调整左栏宽度');
  const splitR = mkSplit('ss-split-v', 'ss-split-right', 'vertical', '拖拉调整右栏宽度');
  const splitT = mkSplit('ss-split-h', 'ss-split-tl', 'horizontal', '拖拉调整时间轴高度');
  body.append(left, splitL, center, splitR, right);
  app.append(topbar, noticeBar, body, splitT, timeline, playDrawer);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !playDrawer.hidden) setPlayDrawerOpen(false);
  });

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

  // Move existing RP stage nodes smoothly into stageSlot when 'play' is active (zero duplication).
  const syncLegacyVisibility = (cat) => {
    const L = getLegacy();
    const isPlay = cat === 'play';
    if (L.leftDock) L.leftDock.hidden = true;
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

  function renderTopbar(st) {
    topbar.replaceChildren();
    const mid = el('div', { class: 'ss-top-mid' });
    const bMon = el('button', { type: 'button', class: `ss-btn${st.activeCat !== 'play' ? ' primary' : ''}` }, '监视器 · 编辑');
    bMon.addEventListener('click', () => store.setCat('monitor'));
    const bPlay = el('button', { type: 'button', class: `ss-btn${st.activeCat === 'play' ? ' primary' : ''}` }, '开演舞台');
    bPlay.addEventListener('click', () => store.setCat('play'));
    const bTick = el('button', { type: 'button', class: 'ss-btn warn' }, `推进 +1 拍 (第${st.snap?.tick || 0}拍)`);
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
    bDisp.addEventListener('click', () => { pendingDraft = null; openDispatchModal(); });
    const bDb = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-db', title: '数据库 (F9)' }, 'F9 数据库');
    bDb.addEventListener('click', () => {
      const dr = getLegacy().dbDrawer;
      if (!dr) return;
      const opener = document.getElementById('btn-open-db');
      if (dr.hidden && opener) opener.click();
      else dr.hidden = !dr.hidden;
      if (dr.hidden && !opener) dr.hidden = false;
    });
    const mkTog = (label, off, title, fn) => {
      const b = el('button', { type: 'button', class: `ss-btn${off ? ' is-off' : ''}`, title, 'aria-pressed': String(!off) }, label);
      b.addEventListener('click', fn);
      return b;
    };
    rt.append(
      mkTog('左栏', layout.hideLeft, '显示/隐藏左栏', () => togglePane('hideLeft')),
      mkTog('右栏', layout.hideRight, '显示/隐藏右栏', () => togglePane('hideRight')),
      mkTog('时间轴', !st.timelineOpen, '展开/收起时间轴', () => store.setTimelineOpen(!store.getState().timelineOpen)),
      bUndo, bRedo, bDisp, bDb,
    );

    if (st.activeCat === 'play') {
      const tools = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-play-tools', 'aria-controls': playDrawer.id });
      tools.addEventListener('click', () => setPlayDrawerOpen(!playDrawerOpen));
      const encounter = st.snap?.activeGamelet;
      const menu = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-menu', 'aria-controls': left.id,
        'aria-expanded': String(app.classList.contains('ss-menu-open')) }, '菜单');
      menu.addEventListener('click', () => app.classList.contains('ss-menu-open') ? closeMenu() : openMenu());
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
    } else topbar.append(el('span', { class: 'ss-brand' }, 'P1 故事工作台'), mid, rt);
  }

  function renderNotice(st) {
    noticeBar.replaceChildren();
    if (!st.notice?.text) { noticeBar.hidden = true; return; }
    noticeBar.className = `ss-notice is-${st.notice.kind || 'warn'}`;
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
    navSearch.value = '';
    if (kind && id && layout.hideRight) togglePane('hideRight');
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
  left.append(subjectButton('人物、场景与事件'), navSearch, spaces, resultCount, clearSearch);
  for (const [title, items] of NAV_GROUPS) {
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
      button.addEventListener('click', () => navigate(id));
      (findPanel(id).advanced ? more : group).append(button);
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
      if (document.getElementById('oc-gallery')) {
        head.append(el('a',{class:'ss-btn',href:'/oc-gallery'},'人物馆'),el('a',{class:'ss-btn',href:'/director'},'制作一场戏'));
      }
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
        c.append(el('small', { style: 'color:#94a3b8' }, k), el('div', { style: 'font-size:1rem;font-weight:700;margin-top:2px' }, v));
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

    if (cat === 'actors') {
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
        const c = el('div', { class: `ss-card${st.selected.kind === 'actor' && st.selected.id === a.id ? ' is-selected' : ''}` });
        c.dataset.lifeActor = a.id;
        c.append(el('strong', {}, a.name), el('div', { style: 'color:#94a3b8;margin-top:3px' }, a.defense || '未设防御习惯'));
        c.addEventListener('click', async () => {
          if (right.inert) return;
          right.inert = true;
          right.setAttribute('aria-busy','true');
          try {
            const result = await runOp({ op:'select_focus', actorId:a.id });
            if (result && store.getState().activeCat === 'actors') store.setSelected('actor',a.id);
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
        c.append(el('strong', {}, s.name), el('div', { style: 'color:#94a3b8;margin-top:3px' },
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
        dc.append(el('strong', { style: 'color:#93c5fd' }, dg.ok === false ? `体检失败：${dg.code || '未知'}` : `体检诊断 · ${dg.healthy ? '健康' : '有问题'}（${dg.count ?? (dg.findings || []).length} 条发现）`));
        (dg.findings || []).slice(0, 10).forEach((f) => dc.append(el('div', { class: f.severity === 'info' ? 'ss-note' : 'ss-note high' }, `[${f.severity}] ${f.message}`)));
        if ((dg.findings || []).length > 10) dc.append(el('div', { class: 'ss-note' }, `…另有 ${dg.findings.length - 10} 条未显示`));
        if (!(dg.findings || []).length && dg.ok !== false) dc.append(el('div', { class: 'ss-note' }, '没有发现问题。'));
        panel.append(dc);
      }
      const rp = icebergReport.replay;
      if (rp) {
        const rc = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
        rc.append(el('strong', { style: 'color:#93c5fd' }, rp.ok ? `确定性回放 · 重放 ${rp.applied} 条事件` : `回放在第 ${rp.index} 条事件失败：${rp.code}`));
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
        c.append(hd, meter, el('div', { style: 'color:#94a3b8;font-size:0.72rem' }, `浮出度 ${Math.round(node.emergence)}（每拍 +${node.ratePerTick}）`));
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
        c.append(hd, el('div', { style: 'color:#94a3b8;font-size:0.72rem' }, `图帧 ${(b.artFacet?.frames || []).length} · 形态 ${b.form}`), btnP);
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
        c.append(el('strong', { style: 'color:#c4b5fd;display:block;margin-bottom:5px' }, b.label));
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
        c.append(el('strong', { style: 'color:#fde68a' }, cmp.label));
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
      boxCard.append(el('summary', { style: 'cursor:pointer;color:#f9a8d4;font-weight:600' },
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
        const card = el('div', {
          style: 'padding:6px 8px;border:1px solid rgba(148,163,184,0.18);border-radius:8px;background:rgba(30,41,59,0.55)',
        });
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
        card.append(el('div', { style: 'font-size:0.72rem;color:#94a3b8;margin-top:3px;line-height:1.35' }, summary));
        rgrid.append(card);
      });
      boxCard.append(rgrid);
      panel.append(boxCard);

      // Round 3: inline visual rule-chain builder (IF → THEN → 演出/音效) with save + in-place test-run.
      const chainCard = el('details', { class: 'ss-card', style: 'cursor:default;margin-bottom:8px' });
      if (ruleChainOpen) chainCard.setAttribute('open', '');
      chainCard.addEventListener('toggle', () => { ruleChainOpen = chainCard.hasAttribute('open'); });
      chainCard.append(el('summary', { style: 'cursor:pointer;color:#86efac;font-weight:600' },
        '可视化串联编辑器（如果 条件 → 那么 改状态 / 切背景乐 / 推冰山）'));
      const cGrid = el('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:6px' });
      const mkRow = (label, nodes) => {
        const row = el('div', { style: 'display:flex;align-items:center;gap:5px;flex-wrap:wrap' });
        row.append(el('span', { style: 'font-size:0.72rem;color:#94a3b8;flex:0 0 auto' }, label));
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
        queueBox.append(el('span', { style: 'font-size:0.72rem;color:#94a3b8' },
          chainQueue.length ? `动作队列（${chainQueue.length}/5，按序执行）：` : '动作队列为空（保存时将用上面正在填的这一步）'));
        chainQueue.forEach((q, i) => {
          const chip = el('span', { class: 'ss-chip', style: 'display:inline-flex;align-items:center;gap:4px;padding:1px 7px;'
            + 'border-radius:999px;font-size:0.72rem;border:1px solid rgba(134,239,172,0.5);color:#bbf7d0' }, `${i + 1}. ${q.text}`);
          const x = el('button', { type: 'button', title: '移除这一步', style: 'cursor:pointer;background:none;border:0;color:#fca5a5' }, '×');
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
      lintCard.append(el('strong', { style: 'color:#93c5fd' }, '规矩体检（静态 Lint）'));
      if (!issues.length) {
        lintCard.append(el('div', { class: 'ss-note' }, '体检干净 · 无错误/警告'));
      } else {
        lintCard.append(el('div', { class: 'ss-note' }, `共 ${issues.length} 项问题（${lint.ok ? '无阻断错误' : '含错误'}）`));
        issues.forEach((i) => {
          const isErr = i.level === 'error';
          const badge = el('span', { style: `flex:0 0 auto;margin-left:6px;padding:0 5px;border-radius:999px;font-size:0.68rem;`
            + `border:1px solid ${isErr ? 'rgba(248,113,113,0.7)' : 'rgba(251,191,36,0.7)'};`
            + `color:${isErr ? '#fca5a5' : '#fcd34d'};` }, '⚠ 悬空/死胡同');
          const line = el('div', { class: `ss-note${isErr ? ' high' : ''}`, style: `display:flex;align-items:center;justify-content:space-between;`
            + `border-left:3px solid ${isErr ? '#f87171' : '#fbbf24'};` });
          line.append(el('span', {}, `${isErr ? '错误' : '警告'} · ${i.code}${i.pageId ? ` · 页 ${i.pageId}` : ''}`
            + `${i.detail ? ` · ${i.detail}` : ''}`), badge);
          lintCard.append(line);
        });
      }
      panel.append(lintCard);

      if (lastVmTrace) {
        const tc = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:6px' });
        tc.append(el('strong', { style: 'color:#fbbf24' }, `单步调试轨迹（${lastVmTrace.length} 步）`));
        if (!lastVmTrace.length) tc.append(el('div', { class: 'ss-note' }, '本次没有命中规矩，无指令执行。'));
        if (lastVmAudio) {
          tc.append(el('span', { id: 'ss-rc-audio-badge', style: 'display:inline-block;margin:2px 0;padding:0 7px;border-radius:999px;'
            + 'font-size:0.7rem;border:1px solid rgba(147,197,253,0.6);color:#93c5fd' },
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
        tc.append(el('strong', { style: 'color:#c4b5fd;display:block;margin-top:6px' },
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
          class: `ss-note${hit ? ' high' : ''}`,
          style: 'display:flex;justify-content:space-between;align-items:center;'
            + (deadEnd ? `border-left:3px solid ${hasErr ? '#f87171' : '#fbbf24'};` : ''),
        });
        const left = el('span', {}, `${ev.label} · ${ev.ok ? (hit ? '正在生效' : '满足') : '未满足'}`);
        if (deadEnd) {
          left.append(el('span', { style: `margin-left:6px;padding:0 5px;border-radius:999px;font-size:0.68rem;`
            + `border:1px solid ${hasErr ? 'rgba(248,113,113,0.7)' : 'rgba(251,191,36,0.7)'};`
            + `color:${hasErr ? '#fca5a5' : '#fcd34d'};` }, '⚠ 悬空/死胡同'));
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
      head.append(el('strong', {}, '非二分博弈桌面'));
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
        panel.append(el('div', { class: 'ss-note' }, `${g.title} · ${g.settled ? '已结束' : '进行中'} · ${g.log?.at(-1) || '刚开启'}`));
        const participant = snap.actors?.find(a => a.id === g.actorId);
        const who = g.actorId ? participant?.name || g.actorId : '未绑定角色，本局不会改写角色卡';
        const person = el('div', { class: 'ss-note', 'data-participant': g.actorId || '' }, `本局参与者 · ${who}`);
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
        c.append(hd, el('div', { style: 'color:#94a3b8;font-size:0.72rem' }, pl.description), tb);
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
    right.append(el('div', { class: 'ss-tree-title', style: 'padding-left:0;font-size:0.78rem;color:#93c5fd' }, '属性检查器'));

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
        right.append(mk('角色名', nIn), mk('防御习惯', dIn), mk('盲区（保密）', bIn), sv);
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
    timeline.classList.toggle('is-collapsed', !st.timelineOpen);
    app.classList.toggle('no-tl', !st.timelineOpen);
    const cube = st.snap?.cube || { timelineTracks: [], timelinePlacements: [] };
    const hd = el('div', { class: 'ss-tl-head' });
    const l = el('div', { class: 'ss-row' });
    const tg = el('button', { type: 'button', class: 'ss-btn', id: 'ss-tl-toggle' }, st.timelineOpen ? '▾ 收起剪辑轴' : '▴ 展开剪辑轴（可拖拽）');
    tg.addEventListener('click', () => store.setTimelineOpen(!st.timelineOpen));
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
    hd.append(l, nleAct, el('span', { style: 'font-size:0.7rem;color:#94a3b8' }, `摆放块 ${(cube.timelinePlacements || []).length}（拖块移拍 · 拖右缘调时长 · 撤下不删冰山）`));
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
    box.append(el('strong', { style: 'color:#93c5fd;display:block;margin-bottom:8px' }, '分镜脚本预览（Markdown）'));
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
    box.append(el('strong', { style: 'color:#93c5fd;display:block;margin-bottom:8px' }, lbl));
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
        c.append(el('strong', { style: 'color:#93c5fd;display:block;margin-bottom:4px' }, `${t} (${arr.length})`));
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
        host.replaceChildren(el('div', { class: 'ss-card', style: 'color:#fca5a5' },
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

  // Subscribe ONCE to the unified store — zero duplicate state!
  store.subscribe((st) => {
    syncLegacyVisibility(st.activeCat);
    app.classList.toggle('play-mode-wide', st.activeCat === 'play');
    syncAudio(st.snap);
    const comp = ensureCompositor();
    app.dataset.studioRev = String(st.snap.studioRev);
    comp.setStudio(st.snap);
    if (!comp.isPlaying()) comp.setPlayhead(st.playheadTick);
    renderTopbar(st);
    renderNotice(st);
    renderLeft(st);
    guardPanel('中央面板', cardHost, () => renderCenterCards(st));
    guardPanel('右侧属性面板', right, () => renderRight(st));
    if (!dragState) renderTimeline(st);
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
  document.getElementById('btn-enter-director')?.addEventListener('click', () => store.setCat('monitor'));

  store.refresh();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initStudioShell, { once: true });
else initStudioShell();
