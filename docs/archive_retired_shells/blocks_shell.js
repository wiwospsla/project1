// blocks_shell.js - Plain-Chinese atomic-slot workbench & 5-facet composable desktop.
// Zero external deps, zero cut features: preserves every old DOM panel inside collapsed advanced drawers.
// Facets: build (编东西) | cause (连因果) | rule (管规矩) | pov (看视角) | play (开演)
// Key UX: single-slot click editing, [+] add empty slot, block picker (never hand-type English keys),
// reference guard before deleting referenced slots, [+] pin-a-block composable desktop.

function el(tag, attrs = {}, text = null) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (v !== null && v !== undefined) node.setAttribute(k, String(v));
  }
  if (text != null) node.textContent = String(text);
  return node;
}

const fmt = (n) => {
  const num = Number(n);
  return Number.isFinite(num) ? String(Math.round(num * 10) / 10) : String(n ?? '0');
};

const apiGet = (u) => fetch(u, { cache: 'no-store' }).then(async (r) => {
  const d = await r.json();
  if (!r.ok) throw new Error(d.code || `HTTP_${r.status}`);
  return d;
});

const apiPost = (body) => fetch('/api/studio/action', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).then(async (r) => {
  const d = await r.json();
  if (!r.ok) {
    const err = new Error(d.code || `HTTP_${r.status}`);
    err.payload = d;
    throw err;
  }
  return d;
});

const ERR_ZH = {
  EXIT_LOCKED: '这条路被小开关锁住了，请先关掉对应的开关',
  EXIT_NOT_CONNECTED: '这两个地方之间还没连路',
  HAS_ACTIVE_REFS: '还有别的牵线或规矩在盯着它',
  INVALID_CAPSULE: '这份角色包格式不对，请粘贴从「打包角色」导出的内容',
  EMPTY_TRACE_TEXT: '请先写一句痕迹是什么',
  EMPTY_MEMORY_EVENT: '请先写一句发生了什么事',
  EMPTY_AXIS_KEY: '请先给新数值起个名字',
  INVALID_FLOW_ENDPOINTS: '请选两个不同的数值来连线',
  INVALID_SCENE_EXIT: '请选两个不同的地方来连路',
};

const LAYER_OPTIONS = [['L0', '几拍就散'], ['L1', '慢慢淡'], ['L2', '很慢才变'], ['L3', '几乎不变']];
const DECAY_OPTIONS = [['exp', '先快后慢回落'], ['linear', '匀速回落'], ['step', '隔几拍跳一格']];
const TRIG_OPTIONS = [['autorun', '一满足就插话'], ['parallel', '一直在后台盯着'], ['action', '点它才发生'], ['touch', '走过来就触发']];
const GAMELET_OPTS = [
  ['progress_clocks', '多钟竞速（含代价交易）'],
  ['wits_duel', '心理暗出（同时暗押）'],
  ['beat_tension', '分寸拉扯（四条曲线）'],
  ['tactical_duel', '战术对峙（专注打断）'],
];
const SW_ZH = { A: '1号', B: '2号', C: '3号', D: '4号' };

const BLOCK_CATALOG = [
  ['stocks', '数值格'],
  ['switches', '小开关'],
  ['memories', '记忆与痕迹'],
  ['flows', '牵线与道路'],
  ['rules', '规矩条'],
  ['sift', '挑出有戏瞬间'],
  ['inflight', '还在路上的传话'],
  ['fork', '对比两种走法'],
  ['vibe', '写感觉转机制'],
  ['au', '平行世界线'],
  ['pov', '真相 ⊥ 他以为'],
  ['solo', '单独陪他玩'],
];

const FACET_DEFAULTS = {
  build: ['stocks', 'memories', 'switches', 'vibe'],
  cause: ['sift', 'inflight', 'fork', 'flows'],
  rule: ['rules', 'switches'],
  pov: ['pov', 'solo'],
  play: [],
};

function initBlocksShell() {
  const host = document.getElementById('theater');
  if (!host) return;

  let snap = null;
  let facet = 'build';
  let selectedUid = null;
  let modalOpen = false;
  let povMode = 'god';
  let refGuard = null;
  const pinnedByFacet = Object.fromEntries(Object.entries(FACET_DEFAULTS).map(([k, v]) => [k, [...v]]));
  const lastOut = { patch: null, vmTrace: null, why: null, scrub: null, compare: null, capsule: null };

  const topbar = el('nav', { class: 'bk-topbar', id: 'bk-topbar', 'aria-label': '工作区侧面切换' });
  const brand = el('span', { class: 'bk-brand' }, '故事积木台');
  const facetRow = el('div', { class: 'bk-facets' });
  const facetDefs = [
    ['build', '① 编东西'],
    ['cause', '② 连因果'],
    ['rule', '③ 管规矩'],
    ['pov', '④ 看视角'],
    ['play', '⑤ 开演'],
  ];
  const facetBtns = {};
  facetDefs.forEach(([id, label]) => {
    const b = el('button', { type: 'button', class: 'bk-facet-btn', 'data-bk-facet': id, 'aria-pressed': 'false' }, label);
    b.addEventListener('click', () => setFacet(id));
    facetBtns[id] = b;
    facetRow.append(b);
  });

  const topActions = el('div', { class: 'bk-top-actions' });
  const pinAddBtn = el('button', { type: 'button', class: 'bk-btn plus', id: 'bk-pin-block' }, '＋ 摆一块');
  pinAddBtn.addEventListener('click', () => openPinPicker());
  const gameletBtn = el('button', { type: 'button', class: 'bk-btn warn', id: 'bk-open-gamelet' }, '开一局博弈');
  gameletBtn.addEventListener('click', () => {
    modalOpen = !modalOpen;
    if (!modalOpen) { gameletHost.replaceChildren(); return; }
    if (snap?.activeGamelet) renderGameletDock();
    else runAction({ op: 'launch_gamelet', type: 'progress_clocks' }).then(() => renderGameletDock());
  });
  topActions.append(pinAddBtn, gameletBtn);
  topbar.append(brand, facetRow, topActions);

  const notice = el('div', { class: 'bk-notice', id: 'bk-notice', hidden: '' });
  const castBar = el('div', { class: 'bk-cast-bar', id: 'bk-cast-bar', hidden: '' });
  const workspace = el('div', { class: 'bk-workspace', id: 'bk-workspace' });
  const leftPane = el('aside', { class: 'bk-pane', id: 'bk-left-pane' });
  const desk = el('section', { class: 'bk-desk', id: 'bk-desk' });
  const rightPane = el('aside', { class: 'bk-pane', id: 'bk-right-pane' });
  workspace.append(leftPane, desk, rightPane);

  const pickerHost = el('div', { id: 'bk-picker-host' });
  const gameletHost = el('div', { id: 'bk-gamelet-host' });

  host.prepend(workspace);
  host.prepend(castBar);
  host.prepend(notice);
  host.prepend(topbar);
  document.body.append(pickerHost, gameletHost);

  const legacy = () => ({
    header: host.querySelector('.topbar-minimal'),
    shell: document.getElementById('rm-studio-shell'),
    status: document.getElementById('rm-status-bar'),
    oc: document.getElementById('oc-lab-root'),
    sp: document.getElementById('story-process-panel'),
    leftDock: document.getElementById('rm-left-dock'),
    rightInsp: document.getElementById('rm-right-inspector'),
  });

  function showNotice(msg, kind = 'warn') {
    notice.replaceChildren();
    if (!msg) { notice.hidden = true; return; }
    notice.className = `bk-notice is-${kind}`;
    notice.append(el('span', {}, msg));
    const close = el('button', { type: 'button', class: 'bk-btn' }, '知道了');
    close.addEventListener('click', () => showNotice(''));
    notice.append(close);
    notice.hidden = false;
  }

  function runAction(body = null) {
    const p = body ? apiPost(body) : apiGet('/api/studio/state');
    return p.then((d) => {
      snap = d;
      refGuard = null;
      if (d.actionResult) {
        Object.keys(lastOut).forEach((k) => { if (d.actionResult[k]) lastOut[k] = d.actionResult[k]; });
      }
      if (d.lastResult?.kind === 'scene_traveled') {
        showNotice(`已走过去 · 时间推进了 ${d.lastResult.costTicks} 拍，各处状态已跟着变`, 'ok');
      } else if (body && body.op !== 'select_focus') {
        showNotice('');
      }
      renderAll();
      if (modalOpen && d.activeGamelet) renderGameletDock();
      return d;
    }).catch((err) => {
      const code = err?.message || '未知错误';
      if (code === 'HAS_ACTIVE_REFS' && err.payload?.refs) {
        refGuard = { body, refs: err.payload.refs };
        renderRight();
      }
      showNotice(ERR_ZH[code] || `操作没成功：${code}`, 'warn');
    });
  }

  function setFacet(id) {
    facet = id;
    Object.entries(facetBtns).forEach(([k, b]) => {
      const on = k === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const L = legacy();
    const isPlay = id === 'play';
    const isCause = id === 'cause';
    const isRule = id === 'rule';
    if (L.header) L.header.hidden = !isPlay;
    if (L.shell) {
      L.shell.hidden = !isPlay;
      if (isPlay) L.shell.style.gridTemplateColumns = '1fr';
    }
    if (L.status) L.status.hidden = !isPlay;
    if (L.leftDock) L.leftDock.hidden = true;
    if (L.rightInsp) L.rightInsp.hidden = true;
    if (L.oc) L.oc.hidden = !isCause;
    if (L.sp) L.sp.hidden = !isRule;
    castBar.hidden = !isPlay;
    workspace.hidden = isPlay && (pinnedByFacet.play || []).length === 0;
    pinAddBtn.hidden = false;
    renderAll();
  }

  function activeActor() {
    return (snap?.actors || []).find((a) => a.id === snap.activeActorId) || snap?.actors?.[0] || null;
  }
  function activeScene() {
    return (snap?.scenes || []).find((s) => s.id === snap.activeSceneId) || snap?.scenes?.[0] || null;
  }

  function openSlotPicker(filterKinds, onPick, title = '挑一块积木') {
    pickerHost.replaceChildren();
    const bg = el('div', { class: 'bk-modal-bg' });
    const box = el('div', { class: 'bk-modal' });
    const head = el('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(el('strong', {}, title));
    const close = el('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', () => pickerHost.replaceChildren());
    head.append(close);
    box.append(head);
    const list = (snap?.slots || []).filter((s) => !filterKinds || filterKinds.includes(s.kind));
    if (list.length === 0) {
      box.append(el('div', { class: 'bk-card-note' }, '还没有可选的积木，先点「＋」新加一格。'));
    } else {
      list.forEach((s) => {
        const item = el('div', { class: 'bk-list-item' });
        const left = el('div', {}, s.summary || s.zhLabel);
        left.append(el('small', {}, s.ownerName ? `属于：${s.ownerName}` : '全局'));
        item.append(left, el('span', { class: 'bk-pill' }, s.kind === 'stock' ? '数值' : (s.kind === 'switch' ? '开关' : '积木')));
        item.addEventListener('click', () => {
          pickerHost.replaceChildren();
          onPick(s);
        });
        box.append(item);
      });
    }
    bg.addEventListener('click', (e) => { if (e.target === bg) pickerHost.replaceChildren(); });
    bg.append(box);
    pickerHost.append(bg);
  }

  function openPinPicker() {
    pickerHost.replaceChildren();
    const bg = el('div', { class: 'bk-modal-bg' });
    const box = el('div', { class: 'bk-modal' });
    const head = el('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(el('strong', {}, '往当前桌面摆一块（想看哪块点哪块）'));
    const close = el('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', () => pickerHost.replaceChildren());
    head.append(close);
    box.append(head);
    const curPins = pinnedByFacet[facet] || [];
    BLOCK_CATALOG.forEach(([id, label]) => {
      const has = curPins.includes(id);
      const row = el('div', { class: `bk-list-item${has ? ' is-selected' : ''}` });
      row.append(el('span', {}, label), el('span', { class: 'bk-pill' }, has ? '已摆上（点移走）' : '点一下摆上来'));
      row.addEventListener('click', () => {
        pinnedByFacet[facet] = has ? curPins.filter((x) => x !== id) : [...curPins, id];
        pickerHost.replaceChildren();
        workspace.hidden = facet === 'play' && pinnedByFacet.play.length === 0;
        renderAll();
      });
      box.append(row);
    });
    bg.addEventListener('click', (e) => { if (e.target === bg) pickerHost.replaceChildren(); });
    bg.append(box);
    pickerHost.append(bg);
  }

  function openCreateDialog(kind) {
    pickerHost.replaceChildren();
    const bg = el('div', { class: 'bk-modal-bg' });
    const box = el('div', { class: 'bk-modal' });
    const title = kind === 'actor' ? '新加一个角色' : (kind === 'scene' ? '新加一个地方'
      : (kind === 'stock' ? '新加一项数值' : (kind === 'switch' ? '新加一个全局开关'
        : (kind === 'memory' ? '记一段角色经历' : (kind === 'trace' ? '留一条现场痕迹' : '新建一条规矩')))));
    box.append(el('strong', { style: 'display:block;margin-bottom:8px;color:#93c5fd' }, title));
    const mk = (lbl, node) => { const w = el('label', { class: 'bk-field' }, lbl); w.append(node); return w; };
    const nameIn = el('input', { class: 'bk-input', placeholder: '起个好记的中文名…' });
    const extra1 = el('input', { class: 'bk-input', placeholder: '补充说明（可选）' });
    const extra2 = el('input', { class: 'bk-input', placeholder: '提到哪些词会勾起它（逗号分隔）' });
    const layerSel = el('select', { class: 'bk-select' });
    LAYER_OPTIONS.forEach(([v, l]) => layerSel.append(el('option', { value: v }, l)));
    layerSel.value = 'L1';
    const scopeSel = el('select', { class: 'bk-select' });
    [['actor', '挂在当前角色上'], ['scene', '挂在当前地方上']].forEach(([v, l]) => scopeSel.append(el('option', { value: v }, l)));

    box.append(mk(kind === 'trace' ? '发生了什么/留下了什么' : (kind === 'memory' ? '发生过什么事' : '叫什么'), nameIn));
    if (kind === 'stock') box.append(mk('放在哪', scopeSel), mk('多久会回落', layerSel));
    if (kind === 'memory' || kind === 'trace') box.append(mk('触发关键词', extra2));
    if (kind === 'memory') box.append(mk('留下的心里疙瘩或印记', extra1));
    if (kind === 'actor') box.append(mk('紧张时会怎么保护自己', extra1));

    const actRow = el('div', { class: 'bk-row', style: 'margin-top:10px;justify-content:flex-end' });
    const cancel = el('button', { type: 'button', class: 'bk-btn' }, '算了');
    cancel.addEventListener('click', () => pickerHost.replaceChildren());
    const okBtn = el('button', { type: 'button', class: 'bk-btn primary' }, '加上');
    okBtn.addEventListener('click', () => {
      const txt = nameIn.value.trim();
      if (!txt) { showNotice('先填个名字再点「加上」', 'warn'); return; }
      pickerHost.replaceChildren();
      if (kind === 'actor') runAction({ op: 'create_actor', name: txt, defense: extra1.value.trim() || '先沉默再核对事实' });
      else if (kind === 'scene') runAction({ op: 'create_scene', name: txt });
      else if (kind === 'stock') {
        const key = txt.replace(/[^a-z0-9_]/gi, '') || `stat_${Date.now().toString(36).slice(-4)}`;
        runAction({ op: 'add_custom_axis', scope: scopeSel.value, key, label: txt, layer: layerSel.value, value: 50 });
      } else if (kind === 'switch') runAction({ op: 'toggle_global_switch', key: txt, value: false });
      else if (kind === 'memory') runAction({ op: 'add_memory', event: txt, keywords: extra2.value.trim(), scar: extra1.value.trim() });
      else if (kind === 'trace') runAction({ op: 'add_trace', text: txt, keywords: extra2.value.trim(), kind: 'clue', decayPerTick: 5 });
    });
    actRow.append(cancel, okBtn);
    box.append(actRow);
    bg.addEventListener('click', (e) => { if (e.target === bg) pickerHost.replaceChildren(); });
    bg.append(box);
    pickerHost.append(bg);
    nameIn.focus();
  }

  function renderCastBar() {
    castBar.replaceChildren();
    if (!snap) return;
    const left = el('div', { class: 'bk-row', style: 'margin-bottom:0' });
    left.append(el('span', { style: 'font-size:0.74rem;color:#94a3b8' }, '在场：'));
    (snap.actors || []).forEach((a) => {
      const c = el('button', { type: 'button', class: `bk-chip${a.id === snap.activeActorId ? ' is-focus' : ' is-dim'}` }, a.name);
      c.addEventListener('click', () => runAction({ op: 'select_focus', actorId: a.id }));
      left.append(c);
    });
    const povBtn = el('button', { type: 'button', class: `bk-btn${povMode === 'actor' ? ' primary' : ''}`, id: 'bk-pov-btn' },
      povMode === 'actor' ? '当前：只看他以为的' : '当前：看全局真相');
    povBtn.addEventListener('click', () => { povMode = povMode === 'god' ? 'actor' : 'god'; renderCastBar(); });
    castBar.append(left, povBtn);
    if (snap.dualLens) {
      const l = snap.dualLens;
      const msg = povMode === 'actor'
        ? `只看「${l.actorName}」知道的：${(l.actorPov?.knows || []).join('、') || '暂无'}（他不知道的已遮住）`
        : `全局真相：${snap.vibe?.summary || '风平浪静'}`;
      castBar.append(el('div', { style: 'flex:1 1 100%;font-size:0.72rem;color:#93c5fd' }, msg));
    }
  }

  function renderLeft() {
    leftPane.replaceChildren();
    if (!snap) { leftPane.append(el('div', {}, '正在读取工程…')); return; }

    leftPane.append(el('div', { class: 'bk-group-title' }, '角色'));
    (snap.actors || []).forEach((a) => {
      const it = el('div', { class: `bk-list-item${a.id === snap.activeActorId ? ' is-selected' : ''}` });
      it.append(el('span', {}, a.name), el('small', {}, `记忆 ${(a.memories || []).length}`));
      it.addEventListener('click', () => {
        selectedUid = `actor:${a.id}`;
        runAction({ op: 'select_focus', actorId: a.id });
      });
      leftPane.append(it);
    });
    const addA = el('button', { type: 'button', class: 'bk-btn plus', style: 'width:100%;margin-bottom:6px' }, '＋ 新加角色');
    addA.addEventListener('click', () => openCreateDialog('actor'));
    leftPane.append(addA);

    leftPane.append(el('div', { class: 'bk-group-title' }, '地方'));
    (snap.scenes || []).forEach((sc) => {
      const it = el('div', { class: `bk-list-item${sc.id === snap.activeSceneId ? ' is-selected' : ''}` });
      it.append(el('span', {}, sc.name), el('small', {}, `痕迹 ${(sc.traces || []).length}`));
      it.addEventListener('click', () => {
        selectedUid = `scene:${sc.id}`;
        runAction({ op: 'select_focus', sceneId: sc.id });
      });
      leftPane.append(it);
    });
    const addS = el('button', { type: 'button', class: 'bk-btn plus', style: 'width:100%;margin-bottom:8px' }, '＋ 新加地方');
    addS.addEventListener('click', () => openCreateDialog('scene'));
    leftPane.append(addS);

    const tickRow = el('div', { class: 'bk-row' });
    const t1 = el('button', { type: 'button', class: 'bk-btn warn', style: 'flex:1' }, '往前过 1 拍');
    const t5 = el('button', { type: 'button', class: 'bk-btn warn', style: 'flex:1' }, '过 5 拍');
    t1.addEventListener('click', () => runAction({ op: 'tick_world', ticks: 1 }));
    t5.addEventListener('click', () => runAction({ op: 'tick_world', ticks: 5 }));
    tickRow.append(t1, t5);
    leftPane.append(el('div', { class: 'bk-group-title' }, `当前时间：第 ${snap.tick || 0} 拍`), tickRow);
  }

  function makeBlock(id, title, bodyNode, wide = false) {
    const b = el('div', { class: `bk-block${wide ? ' is-wide' : ''}`, 'data-bk-block': id });
    const head = el('div', { class: 'bk-block-head' });
    head.append(el('strong', {}, title));
    const rm = el('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 7px;font-size:0.68rem', title: '从当前桌面收起这一块' }, '收起');
    rm.addEventListener('click', () => {
      pinnedByFacet[facet] = (pinnedByFacet[facet] || []).filter((x) => x !== id);
      workspace.hidden = facet === 'play' && pinnedByFacet.play.length === 0;
      renderAll();
    });
    head.append(rm);
    b.append(head, bodyNode);
    return b;
  }

  function buildBlock(id) {
    const a = activeActor();
    const sc = activeScene();

    if (id === 'stocks') {
      const wrap = el('div');
      wrap.append(el('div', { class: 'bk-group-title' }, `角色「${a?.name || ''}」的数值（点哪格就改哪格）`));
      const g1 = el('div', { class: 'bk-slots' });
      Object.entries(a?.stocks || {}).forEach(([k, s]) => {
        const uid = `stock:actor:${a.id}:${k}`;
        const cell = el('button', { type: 'button', class: `bk-slot${selectedUid === uid ? ' is-selected' : ''}` });
        cell.append(el('small', {}, s.label || k), el('strong', {}, fmt(s.value)));
        cell.addEventListener('click', () => { selectedUid = uid; renderAll(); });
        g1.append(cell);
      });
      const plus1 = el('button', { type: 'button', class: 'bk-slot is-plus' }, '＋ 新加数值');
      plus1.addEventListener('click', () => openCreateDialog('stock'));
      g1.append(plus1);
      wrap.append(g1);

      if (sc) {
        wrap.append(el('div', { class: 'bk-group-title' }, `地方「${sc.name}」的状态（离开也会自己变）`));
        const g2 = el('div', { class: 'bk-slots' });
        Object.entries(sc.stocks || {}).forEach(([k, s]) => {
          const uid = `stock:scene:${sc.id}:${k}`;
          const cell = el('button', { type: 'button', class: `bk-slot${selectedUid === uid ? ' is-selected' : ''}` });
          cell.append(el('small', {}, s.label || k), el('strong', {}, fmt(s.value)));
          cell.addEventListener('click', () => { selectedUid = uid; renderAll(); });
          g2.append(cell);
        });
        wrap.append(g2);
      }
      return makeBlock(id, '数值格', wrap, true);
    }

    if (id === 'switches') {
      const wrap = el('div');
      if (sc) {
        wrap.append(el('div', { class: 'bk-group-title' }, `「${sc.name}」的小开关（点一下切换开/关）`));
        const g = el('div', { class: 'bk-slots' });
        ['A', 'B', 'C', 'D'].forEach((lt) => {
          const on = Boolean(sc.selfSwitches?.[lt]);
          const b = el('button', { type: 'button', class: `bk-slot${on ? ' is-on' : ''}` });
          b.append(el('small', {}, `${SW_ZH[lt]}开关`), el('strong', {}, on ? '开着' : '关着'));
          b.addEventListener('click', () => runAction({ op: 'toggle_self_switch', letter: lt }));
          g.append(b);
        });
        wrap.append(g);
      }
      wrap.append(el('div', { class: 'bk-group-title' }, '全局小开关'));
      const gg = el('div', { class: 'bk-slots' });
      Object.entries(snap?.switches || {}).forEach(([k, v]) => {
        const b = el('button', { type: 'button', class: `bk-slot${v ? ' is-on' : ''}` });
        b.append(el('small', {}, k), el('strong', {}, v ? '开着' : '关着'));
        b.addEventListener('click', () => runAction({ op: 'toggle_global_switch', key: k }));
        gg.append(b);
      });
      const plusSw = el('button', { type: 'button', class: 'bk-slot is-plus' }, '＋ 新加开关');
      plusSw.addEventListener('click', () => openCreateDialog('switch'));
      gg.append(plusSw);
      wrap.append(gg);
      return makeBlock(id, '小开关', wrap);
    }

    if (id === 'memories') {
      const wrap = el('div');
      const r1 = el('div', { class: 'bk-row', style: 'justify-content:space-between' });
      r1.append(el('span', { class: 'bk-group-title', style: 'margin:0' }, `「${a?.name || ''}」的经历`));
      const addM = el('button', { type: 'button', class: 'bk-btn plus' }, '＋ 记一段经历');
      addM.addEventListener('click', () => openCreateDialog('memory'));
      r1.append(addM);
      wrap.append(r1);
      (a?.memories || []).slice(-5).reverse().forEach((m) => {
        wrap.append(el('div', { class: 'bk-card-note' }, `${m.event}${m.scar ? `（印记：${m.scar}）` : ''}`));
      });
      if (!(a?.memories || []).length) wrap.append(el('div', { class: 'bk-card-note' }, '还没记过经历。点右上角「＋ 记一段经历」。'));

      const r2 = el('div', { class: 'bk-row', style: 'justify-content:space-between;margin-top:8px' });
      r2.append(el('span', { class: 'bk-group-title', style: 'margin:0' }, `「${sc?.name || ''}」的痕迹（会慢慢淡）`));
      const addT = el('button', { type: 'button', class: 'bk-btn plus' }, '＋ 留一条痕迹');
      addT.addEventListener('click', () => openCreateDialog('trace'));
      r2.append(addT);
      wrap.append(r2);
      (sc?.traces || []).slice(-5).reverse().forEach((t) => {
        const card = el('div', { class: 'bk-card-note' });
        const top = el('div', { style: 'display:flex;justify-content:space-between;gap:6px;align-items:center' });
        top.append(el('span', {}, `${t.text} · 新鲜 ${Math.round(t.freshness)}`));
        const del = el('button', { type: 'button', class: 'bk-btn danger', style: 'padding:1px 6px;font-size:0.68rem' }, '擦掉');
        del.addEventListener('click', () => runAction({ op: 'remove_trace', traceId: t.id }));
        top.append(del);
        const bar = el('div', { class: 'bk-trace-bar' });
        bar.append(el('div', { class: `bk-trace-fill${t.freshness < t.discoverThreshold ? ' stale' : ''}`, style: `width:${Math.round(t.freshness)}%` }));
        card.append(top, bar);
        wrap.append(card);
      });
      return makeBlock(id, '记忆与痕迹', wrap);
    }

    if (id === 'flows') {
      const wrap = el('div');
      wrap.append(el('div', { class: 'bk-group-title' }, '数值之间的牵线（隔几拍互相带偏）'));
      const addFl = el('button', { type: 'button', class: 'bk-btn plus', style: 'margin-bottom:6px' }, '＋ 拉一根新牵线');
      addFl.addEventListener('click', () => {
        openSlotPicker(['stock'], (src) => {
          openSlotPicker(['stock'], (dst) => {
            if (src.ownerId !== dst.ownerId || src.scope !== dst.scope) {
              showNotice('目前请先选同一个角色或同一个地方里的两项数值来连线', 'warn');
              return;
            }
            runAction({
              op: 'add_flow_slot', scope: src.scope, ownerId: src.ownerId,
              fromKey: src.key, toKey: dst.key, channel: '悄悄影响', delay: 1, fidelity: 0.8,
              process: `${src.zhLabel} 会隔 1 拍带动 ${dst.zhLabel}`,
            });
          }, `把「${src.zhLabel}」连到哪一项？`);
        }, '先挑源头那一项数值');
      });
      wrap.append(addFl);
      const flows = (snap?.slots || []).filter((s) => s.kind === 'flow');
      const stockLabelMap = new Map();
      (snap?.slots || []).filter((s) => s.kind === 'stock').forEach((st) => {
        if (st.techMeta?.fullId) stockLabelMap.set(st.techMeta.fullId, st.zhLabel);
        stockLabelMap.set(st.key, st.zhLabel);
      });
      const prettyFlowText = (raw) => {
        const s = String(raw || '');
        const m = s.match(/^(.+?)\s*(?:->|→)\s*(.+)$/);
        if (m) {
          const aName = stockLabelMap.get(m[1].trim()) || m[1].trim().split('.').pop();
          const bName = stockLabelMap.get(m[2].trim()) || m[2].trim().split('.').pop();
          return `${aName} → ${bName}`;
        }
        return s;
      };
      if (flows.length === 0) wrap.append(el('div', { class: 'bk-card-note' }, '还没手动拉牵线，点上面按钮挑两项就能连。'));
      flows.forEach((f) => wrap.append(el('div', { class: 'bk-card-note' }, `${prettyFlowText(f.zhLabel)}（${f.summary}）`)));

      if ((snap?.scenes || []).length >= 2 && sc) {
        wrap.append(el('div', { class: 'bk-group-title' }, `从「${sc.name}」通向别处的路`));
        (sc.exits || []).forEach((ex) => {
          const card = el('div', { class: 'bk-card-note', style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' });
          card.append(el('span', {}, `↔ ${ex.label || ex.toSceneId} · 要走 ${ex.costTicks || 1} 拍${ex.lockSwitch ? ` · 门锁：${ex.lockSwitch}` : ''}`));
          const go = el('button', { type: 'button', class: 'bk-btn primary', style: 'padding:2px 8px;font-size:0.7rem' }, '走过去');
          go.addEventListener('click', () => runAction({ op: 'travel_exit', fromSceneId: sc.id, toSceneId: ex.toSceneId }));
          card.append(go);
          wrap.append(card);
        });
      }
      return makeBlock(id, '牵线与道路', wrap);
    }

    if (id === 'rules') {
      const wrap = el('div');
      const headRow = el('div', { class: 'bk-row', style: 'justify-content:space-between' });
      const runBtn = el('button', { type: 'button', class: 'bk-btn primary' }, '试跑一遍命中的规矩');
      runBtn.addEventListener('click', () => runAction({ op: 'run_vm' }));
      const addRule = el('button', { type: 'button', class: 'bk-btn plus' }, '＋ 新建一条规矩');
      addRule.addEventListener('click', () => {
        openSlotPicker(['stock'], (s) => {
          runAction({
            op: 'upsert_page',
            label: `当「${s.zhLabel}」过高时`,
            priority: 60,
            trigger: 'autorun',
            condScope: s.scope,
            condKey: s.key,
            condOp: '>=',
            condVal: 60,
            cmdOp: 'launch_gamelet',
            gameletType: 'beat_tension',
          });
        }, '这条规矩先盯着哪一项数值？');
      });
      headRow.append(runBtn, addRule, el('span', { class: 'bk-pill' }, snap?.lint?.ok ? '体检：没有死路' : `有 ${snap?.lint?.issueCount} 处要注意`));
      wrap.append(headRow);
      (snap?.vmMatch?.evaluated || []).forEach((ev) => {
        const pg = (snap?.pages || []).find((p) => p.id === ev.id);
        const hit = snap.vmMatch.winner?.id === ev.id;
        const card = el('div', { class: `bk-card-note${hit ? ' high' : ''}` });
        const top = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' });
        const trigZh = { autorun: '一满足就插话', parallel: '后台盯着', action: '点它触发', touch: '走近触发' }[ev.trigger] || ev.trigger;
        top.append(el('strong', {}, `${ev.label}（${trigZh} · ${ev.ok ? (hit ? '正在生效' : '满足') : '未满足'}）`));
        const del = el('button', { type: 'button', class: 'bk-btn danger', style: 'padding:1px 7px;font-size:0.68rem' }, '删掉');
        del.addEventListener('click', () => runAction({ op: 'delete_page', id: ev.id }));
        top.append(del);
        card.append(top);
        (pg?.commands || []).forEach((cm, idx) => {
          const line = el('div', { style: 'display:flex;justify-content:space-between;font-size:0.72rem;margin-top:3px;color:#cbd5e1' });
          const txt = cm.op === 'launch_gamelet' ? '开一局博弈' : (cm.op === 'set_switch' ? `拨开关「${cm.key}」`
            : (cm.op === 'add_trace' ? `留痕迹「${cm.text}」` : (cm.op === 'pulse_stock' ? `拨动「${cm.key}」${cm.delta >= 0 ? '+' : ''}${cm.delta}` : cm.op)));
          line.append(el('span', {}, `${idx + 1}. ${txt}`));
          const x = el('button', { type: 'button', class: 'bk-btn', style: 'padding:0 5px;font-size:0.66rem' }, '×');
          x.addEventListener('click', () => runAction({ op: 'remove_page_cmd', id: ev.id, index: idx }));
          line.append(x);
          card.append(line);
        });
        const ap = el('button', { type: 'button', class: 'bk-btn plus', style: 'margin-top:5px;padding:2px 8px;font-size:0.7rem' }, '＋ 再加一个动作');
        ap.addEventListener('click', () => {
          runAction({ op: 'append_page_cmd', id: ev.id, cmdOp: 'add_trace', cmdText: `触发了「${ev.label}」` });
        });
        card.append(ap);
        wrap.append(card);
      });
      return makeBlock(id, '规矩（如果…就…）', wrap, true);
    }

    if (id === 'sift') {
      const wrap = el('div');
      if (snap?.beats?.length) {
        snap.beats.slice(0, 4).forEach((b) => {
          const card = el('div', { class: `bk-card-note${b.severity >= 80 ? ' high' : ''}` });
          card.append(el('div', {}, `${b.title} — ${b.detail}`));
          const go = el('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:4px;padding:2px 9px;font-size:0.72rem' }, '演这一幕');
          go.addEventListener('click', () => {
            const tp = b.kind === 'ambivalent_bond' ? 'wits_duel' : (b.kind === 'scene_pressure' ? 'progress_clocks' : 'beat_tension');
            runAction({ op: 'launch_gamelet', type: tp }).then(() => { setFacet('play'); modalOpen = true; renderGameletDock(); });
          });
          card.append(go);
          wrap.append(card);
        });
      } else {
        wrap.append(el('div', { class: 'bk-card-note' }, '现在还很平静；去陪角色互动或往前过几拍，有戏的瞬间会自动冒出来。'));
      }
      return makeBlock(id, '挑出有戏的瞬间', wrap);
    }

    if (id === 'inflight') {
      const wrap = el('div');
      const r = el('div', { class: 'bk-row' });
      const bw = el('button', { type: 'button', class: 'bk-btn' }, '查为什么会这样');
      bw.addEventListener('click', () => runAction({ op: 'why', stockKey: 'arousal' }));
      const bs = el('button', { type: 'button', class: 'bk-btn' }, '倒回刚开局看看');
      bs.addEventListener('click', () => runAction({ op: 'scrub', tick: 0 }));
      r.append(bw, bs);
      wrap.append(r);
      const list = snap?.inFlight || [];
      if (!list.length) wrap.append(el('div', { class: 'bk-card-note' }, '目前没有还在路上的传话。'));
      list.slice(0, 4).forEach((sig) => {
        const card = el('div', { class: 'bk-card-note' });
        const fromS = String(sig.from || '').split('.')[1] || sig.from;
        const toS = String(sig.to || '').split('.')[1] || sig.to;
        card.append(el('div', {}, `${fromS} → ${toS} · 力道 ${fmt(sig.amount)} · 还有 ${sig.etaTicks} 拍送到`));
        const act = el('div', { class: 'bk-row', style: 'margin-top:4px;margin-bottom:0' });
        [['drop', '拦下来'], ['accelerate', '马上送到'], ['dampen', '说轻一点']].forEach(([opv, lbl]) => {
          const btn = el('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 7px;font-size:0.7rem' }, lbl);
          btn.addEventListener('click', () => runAction({ op: 'intercept_signal', scope: sig.scope || 'scene', signalId: sig.id, action: opv, fidelityScale: 0.5 }));
          act.append(btn);
        });
        card.append(act);
        wrap.append(card);
      });
      if (lastOut.why) wrap.append(el('pre', { class: 'bk-pre' }, (lastOut.why.summaryLines || []).join('\n') || '还没变动过'));
      if (lastOut.scrub) wrap.append(el('pre', { class: 'bk-pre' }, JSON.stringify(lastOut.scrub.snapshot, null, 2)));
      return makeBlock(id, '还在路上的传话', wrap);
    }

    if (id === 'fork') {
      const wrap = el('div');
      const b = el('button', { type: 'button', class: 'bk-btn primary', style: 'margin-bottom:6px' }, '试推「安抚 vs 逼问」3 拍后差异');
      b.addEventListener('click', () => runAction({ op: 'fork_compare' }));
      wrap.append(b);
      (lastOut.compare?.branches || []).forEach((br) => {
        const line = (br.diffs || []).slice(0, 3).map((d) => `${d.stockId.split('.')[1]}(${d.delta >= 0 ? '+' : ''}${fmt(d.delta)})`).join(' ');
        wrap.append(el('div', { class: 'bk-card-note' }, `${br.label}：${line || '暂时没变化'}`));
      });
      return makeBlock(id, '对比两种走法', wrap);
    }

    if (id === 'vibe') {
      const wrap = el('div');
      const ta = el('textarea', { class: 'bk-textarea', rows: '2', placeholder: '用大白话写你想要的感觉（例：嘴硬护短但怕欠人情，雨夜谣言乱飞）' });
      const row = el('div', { class: 'bk-row', style: 'margin-top:6px' });
      const go = el('button', { type: 'button', class: 'bk-btn primary' }, '按这感觉摆好参数');
      go.addEventListener('click', () => { if (ta.value.trim()) runAction({ op: 'apply_vibe', text: ta.value.trim() }); });
      const rst = el('button', { type: 'button', class: 'bk-btn' }, '清空成空白工程');
      rst.addEventListener('click', () => runAction({ op: 'reset_empty' }));
      row.append(go, rst);
      wrap.append(ta, row, el('div', { class: 'bk-card-note' }, `当前体感：${snap?.vibe?.summary || '平静'}`));
      return makeBlock(id, '写一句感觉自动摆参数', wrap);
    }

    if (id === 'au') {
      const wrap = el('div');
      const nm = el('input', { class: 'bk-input', placeholder: '给这条平行世界起个名…' });
      const sv = el('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:6px' }, '存成一条平行线');
      sv.addEventListener('click', () => runAction({ op: 'save_au_branch', label: nm.value.trim() || `平行线${(snap?.auBranches?.length || 0) + 1}` }));
      wrap.append(nm, sv);
      (snap?.auBranches || []).forEach((br) => {
        const line = el('div', { class: 'bk-card-note', style: 'display:flex;justify-content:space-between;align-items:center;margin-top:6px' });
        line.append(el('span', {}, `${br.label}（第 ${br.tick} 拍）`));
        const grp = el('div', { class: 'bk-row', style: 'margin-bottom:0' });
        const ld = el('button', { type: 'button', class: 'bk-btn' }, '切过去');
        ld.addEventListener('click', () => runAction({ op: 'load_au_branch', id: br.id }));
        const dl = el('button', { type: 'button', class: 'bk-btn danger' }, '删');
        dl.addEventListener('click', () => runAction({ op: 'delete_au_branch', id: br.id }));
        grp.append(ld, dl);
        line.append(grp);
        wrap.append(line);
      });
      return makeBlock(id, '平行世界线', wrap);
    }

    if (id === 'pov') {
      const wrap = el('div', { class: 'bk-dual' });
      const l = snap?.dualLens;
      const truth = el('div', { class: 'bk-card-note high' });
      truth.append(el('strong', {}, '真实情况（作者全知）'), el('div', {}, `盲区：${l?.godOnly?.blindSpot || '还没写'}`),
        el('div', {}, `隐藏痕迹：${(l?.godOnly?.hiddenTraces || []).length} 条`));
      const view = el('div', { class: 'bk-card-note' });
      view.append(el('strong', {}, `「${l?.actorName || ''}」以为的`), el('div', {}, `知道：${(l?.actorPov?.knows || []).join('、') || '暂无'}`),
        el('div', {}, `怀疑：${(l?.actorPov?.suspects || []).join('、') || '暂无'}`));
      wrap.append(truth, view);
      return makeBlock(id, '真相 ⊥ 他以为', wrap, true);
    }

    if (id === 'solo') {
      const wrap = el('div');
      const note = el('input', { class: 'bk-input', placeholder: '可选：说一句话或提某个关键词…', style: 'margin-bottom:6px' });
      const row = el('div', { class: 'bk-row' });
      (snap?.soloCatalog || []).forEach((it) => {
        const b = el('button', { type: 'button', class: 'bk-btn' }, it.label);
        b.addEventListener('click', () => runAction({ op: 'solo_interact', interactionId: it.id, note: note.value.trim() }));
        row.append(b);
      });
      wrap.append(note, row);
      if (a?.relations && Object.keys(a.relations).length > 0) {
        Object.entries(a.relations).forEach(([pid, r]) => {
          wrap.append(el('div', { class: 'bk-card-note' }, `关系：信任 ${r.trust} ⊥ 怨恨 ${r.resentment}（并存不抵消）· 欠账 ${r.debt}`));
        });
      }
      return makeBlock(id, '单独陪这个角色玩', wrap);
    }

    return el('div');
  }

  function renderDesk() {
    desk.replaceChildren();
    if (!snap) return;
    const pins = pinnedByFacet[facet] || [];
    if (pins.length === 0 && facet !== 'play') {
      desk.append(el('div', { class: 'bk-block is-wide' }, '桌面还是空的。点右上角「＋ 摆一块」挑选要用的小积木。'));
      return;
    }
    pins.forEach((pid) => desk.append(buildBlock(pid)));
  }

  function renderRight() {
    rightPane.replaceChildren();
    if (!snap) return;
    rightPane.append(el('div', { class: 'bk-pane-title' }, '这一格的设置'));

    if (refGuard) {
      const warn = el('div', { class: 'bk-card-note high' });
      warn.append(el('strong', {}, '还有别的地方正盯着它：'));
      refGuard.refs.forEach((r) => warn.append(el('div', {}, `· [${r.via}] ${r.label}`)));
      const row = el('div', { class: 'bk-row', style: 'margin-top:6px;margin-bottom:0' });
      const force = el('button', { type: 'button', class: 'bk-btn danger' }, '连引用一起删掉');
      force.addEventListener('click', () => runAction({ ...refGuard.body, forceCascade: true }));
      const keep = el('button', { type: 'button', class: 'bk-btn' }, '保留不删');
      keep.addEventListener('click', () => { refGuard = null; renderRight(); });
      row.append(force, keep);
      warn.append(row);
      rightPane.append(warn);
    }

    const slot = (snap.slots || []).find((s) => s.uid === selectedUid);
    if (!slot) {
      rightPane.append(el('div', { class: 'bk-card-note' }, '点左边或中间任意一个小格子，这里只弹出它自己的设置。'));
      return;
    }

    const mk = (lbl, node) => { const w = el('label', { class: 'bk-field' }, lbl); w.append(node); return w; };

    if (slot.kind === 'stock') {
      const lblIn = el('input', { class: 'bk-input', value: slot.zhLabel });
      const valIn = el('input', { class: 'bk-input', type: 'number', value: String(slot.value) });
      const baseIn = el('input', { class: 'bk-input', type: 'number', value: String(slot.baseline) });
      const layerSel = el('select', { class: 'bk-select' });
      LAYER_OPTIONS.forEach(([v, l]) => layerSel.append(el('option', { value: v }, l)));
      layerSel.value = slot.layer;
      const tauIn = el('input', { class: 'bk-input', type: 'number', value: String(slot.tau) });
      const decSel = el('select', { class: 'bk-select' });
      DECAY_OPTIONS.forEach(([v, l]) => decSel.append(el('option', { value: v }, l)));
      decSel.value = slot.decayMode;
      const save = el('button', { type: 'button', class: 'bk-btn primary', style: 'width:100%' }, '保存这一格');
      save.addEventListener('click', () => runAction({
        op: 'update_stock_slot', scope: slot.scope, ownerId: slot.ownerId, key: slot.key,
        label: lblIn.value.trim(), value: Number(valIn.value), baseline: Number(baseIn.value),
        layer: layerSel.value, tau: Number(tauIn.value), decayMode: decSel.value,
      }));
      const del = el('button', { type: 'button', class: 'bk-btn danger', style: 'width:100%;margin-top:6px' }, '删掉这一格');
      del.addEventListener('click', () => runAction({
        op: 'remove_stock_slot', scope: slot.scope, ownerId: slot.ownerId, key: slot.key,
      }));
      rightPane.append(mk('中文名字', lblIn), mk('当前值', valIn), mk('平时大概停在哪（常态值）', baseIn), mk('回落快慢', layerSel));
      const more = el('details', { class: 'bk-details' });
      more.append(el('summary', {}, '展开更多设置'), mk('回落曲线', decSel), mk('精确周期（拍数）', tauIn));
      const tech = el('details', { class: 'bk-details' });
      tech.append(el('summary', {}, '技术编号（排查用）'), el('pre', { class: 'bk-pre' }, JSON.stringify(slot.techMeta, null, 2)));
      rightPane.append(more, save, del, tech);
      return;
    }

    if (slot.kind === 'actor') {
      const a = (snap.actors || []).find((x) => x.id === slot.ownerId);
      if (!a) return;
      const nIn = el('input', { class: 'bk-input', value: a.name });
      const dIn = el('input', { class: 'bk-input', value: a.defense || '' });
      const bIn = el('input', { class: 'bk-input', value: a.beliefs?.blindSpot || '' });
      const sv = el('button', { type: 'button', class: 'bk-btn primary', style: 'width:100%' }, '保存角色资料');
      sv.addEventListener('click', () => runAction({
        op: 'update_actor_profile', actorId: a.id, name: nIn.value.trim(), defense: dIn.value.trim(), blindSpot: bIn.value.trim(),
      }));
      const pack = el('details', { class: 'bk-details' });
      pack.append(el('summary', {}, '打包带去别的世界 / 换个世界导入'));
      const capTa = el('textarea', { class: 'bk-textarea', rows: '2', placeholder: '点导出生成角色包，或粘贴导入…' });
      if (lastOut.capsule) capTa.value = JSON.stringify(lastOut.capsule, null, 2);
      const r = el('div', { class: 'bk-row', style: 'margin-top:5px' });
      const be = el('button', { type: 'button', class: 'bk-btn' }, '打包角色');
      be.addEventListener('click', () => runAction({ op: 'export_capsule' }));
      const bi = el('button', { type: 'button', class: 'bk-btn primary' }, '导入成新角色');
      bi.addEventListener('click', () => {
        try { runAction({ op: 'import_capsule', capsule: JSON.parse(capTa.value || '{}') }); }
        catch { showNotice('粘贴的内容不是有效的 JSON 格式', 'warn'); }
      });
      r.append(be, bi);
      pack.append(capTa, r);
      rightPane.append(mk('角色名字', nIn), mk('紧张时会怎么防御', dIn), mk('他的盲区（他自己不知道）', bIn), sv, pack);
      return;
    }

    rightPane.append(el('div', { class: 'bk-card-note' }, `${slot.zhLabel} — ${slot.summary}`));
  }

  function renderGameletDock() {
    gameletHost.replaceChildren();
    const g = snap?.activeGamelet;
    if (!g) return;
    const box = el('div', { class: 'bk-gamelet-dock', id: 'bk-gamelet-dock' });
    const head = el('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(el('strong', { style: 'font-size:0.86rem;color:#fde68a' }, `博弈桌 · ${g.title}`));
    const close = el('button', { type: 'button', class: 'bk-btn' }, '收起');
    close.addEventListener('click', () => { modalOpen = false; gameletHost.replaceChildren(); });
    head.append(close);
    const tabs = el('div', { class: 'bk-row' });
    GAMELET_OPTS.forEach(([t, l]) => {
      const b = el('button', { type: 'button', class: `bk-btn${g.type === t ? ' primary' : ''}`, style: 'padding:3px 8px;font-size:0.72rem' }, l.split('（')[0]);
      b.addEventListener('click', () => runAction({ op: 'launch_gamelet', type: t }));
      tabs.append(b);
    });
    box.append(head, tabs);
    if (g.type === 'progress_clocks') {
      (g.clocks || []).forEach((c) => {
        const pct = Math.round((c.filled / Math.max(1, c.size)) * 100);
        const r = el('div', { style: 'font-size:0.74rem;margin-bottom:6px' }, `${c.label}（${c.filled}/${c.size}）`);
        const bar = el('div', { class: 'bk-clock-bar' });
        bar.append(el('div', { class: `bk-clock-fill ${c.role}`, style: `width:${pct}%` }));
        r.append(bar);
        box.append(r);
      });
      const mr = el('div', { class: 'bk-row' });
      [['push', '推进'], ['devils_bargain', '付代价换进度'], ['flashback', '补写前情'], ['hold_position', '稳住局面']].forEach(([mv, lbl]) => {
        const b = el('button', { type: 'button', class: 'bk-btn' }, lbl);
        b.addEventListener('click', () => runAction({ op: 'step_gamelet', move: mv }));
        mr.append(b);
      });
      box.append(mr);
    } else if (g.type === 'wits_duel') {
      box.append(el('div', { class: 'bk-pill', style: 'margin-bottom:6px' }, `己方 ${g.playerDisp}/${g.playerMax} ⊥ 对方 ${g.rivalDisp}/${g.rivalMax}`));
      const mr = el('div', { class: 'bk-row' });
      [['press', '逼压'], ['guard', '稳守'], ['feint', '虚晃'], ['reframe', '换个角度']].forEach(([mv, lbl]) => {
        const b = el('button', { type: 'button', class: 'bk-btn' }, lbl);
        b.addEventListener('click', () => runAction({ op: 'step_gamelet', playerMove: mv, rivalMove: 'guard' }));
        mr.append(b);
      });
      box.append(mr);
    } else if (g.type === 'beat_tension') {
      const g4 = el('div', { class: 'bk-slots' });
      const nm = { safety: '安全感', alertness: '戒备', dignity: '尊严', suppression: '压抑' };
      Object.entries(g.curves || {}).forEach(([k, v]) => {
        const c = el('div', { class: 'bk-slot' });
        c.append(el('small', {}, nm[k] || k), el('strong', {}, fmt(v)));
        g4.append(c);
      });
      const mr = el('div', { class: 'bk-row', style: 'margin-top:8px' });
      [['direct', '直说'], ['oblique', '绕弯'], ['silence', '沉默'], ['humor', '玩笑'], ['approach', '靠近']].forEach(([mv, lbl]) => {
        const b = el('button', { type: 'button', class: 'bk-btn' }, lbl);
        b.addEventListener('click', () => runAction({ op: 'step_gamelet', mode: mv, tact: 1 }));
        mr.append(b);
      });
      box.append(g4, mr);
    } else if (g.type === 'tactical_duel' && g.duel) {
      const d = g.duel;
      box.append(el('div', { class: 'bk-pill', style: 'margin-bottom:6px' }, `己方 ${d.player.hp}/${d.player.maxHp} ⊥ 对方 ${d.enemy.hp}/${d.enemy.maxHp} · 专注 ${d.player.focus}`));
      const mr = el('div', { class: 'bk-row' });
      [['STRIKE', '出手'], ['GUARD', '架住'], ['INTERRUPT', '打断']].forEach(([mv, lbl]) => {
        const b = el('button', { type: 'button', class: 'bk-btn' }, lbl);
        b.addEventListener('click', () => runAction({ op: 'step_gamelet', action: mv }));
        mr.append(b);
      });
      box.append(mr);
    }
    if (g.log?.length) box.append(el('div', { class: 'bk-card-note', style: 'margin-top:6px' }, g.log[g.log.length - 1]));
    gameletHost.append(box);
  }

  function renderAll() {
    renderCastBar();
    renderLeft();
    renderDesk();
    renderRight();
  }

  setFacet('build');
  runAction();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initBlocksShell, { once: true });
else initBlocksShell();
