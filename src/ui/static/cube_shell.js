// cube_shell.js - RPG-style Function -> Category addon for blocks_shell.
// Adds the 3 strictly orthogonal V4 pillars without touching existing 52/52 capabilities:
//   1. [扔TXT/图自动分拣] modal -> 6-column editable preview -> confirmed apply
//   2. [冰山 / 结合体 / 美术 / 群组] Function -> Category drawer (one clean category tab at a time)
//   3. Collapsible bottom PURE timeline dock (ONLY placement coords: slide/resize/remove/playhead)

function cbEl(tag, attrs = {}, text = null) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (v !== null && v !== undefined) n.setAttribute(k, String(v));
  }
  if (text != null) n.textContent = String(text);
  return n;
}

const cbPost = (body) => fetch('/api/studio/action', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).then(async (r) => {
  const d = await r.json();
  if (!r.ok) throw new Error(d.code || `HTTP_${r.status}`);
  return d;
});

const cbGet = () => fetch('/api/studio/state', { cache: 'no-store' }).then((r) => r.json());

const WATER_ZH = { submerged: '深水潜伏', surfacing: '冒尖征兆', emerged: '出水显现', aftermath: '余波沉淀' };
const FORM_OPTS = [
  ['dialogue', '纯对话'], ['cutscene', '过场图'], ['explore', '自由探索'],
  ['progress_clocks', '多钟竞速'], ['wits_duel', '心理暗出'], ['beat_tension', '分寸拉扯'],
  ['tactical_duel', '战术对峙'], ['montage', '快切蒙太奇'], ['summary', '后台摘要'],
];
const AXIS_MAX_TICKS = 12;

function initCubeShell() {
  const topbar = document.getElementById('bk-topbar');
  if (!topbar) return;

  let snap = null;
  let cubeCat = 'iceberg'; // iceberg | bundle | art | composite
  let timelineOpen = false;
  let playheadTick = 0;
  let sampleResult = null;
  let lastCast = null;
  let pendingDraft = null;
  let statusText = '';

  const actions = topbar.querySelector('.bk-top-actions') || topbar;
  const btnDispatch = cbEl('button', { type: 'button', class: 'bk-btn primary', id: 'cb-btn-dispatch' }, '＋ 扔TXT/图自动分拣');
  const btnCube = cbEl('button', { type: 'button', class: 'bk-btn', id: 'cb-btn-cube' }, '功能分区');
  actions.prepend(btnCube);
  actions.prepend(btnDispatch);

  const modalHost = cbEl('div', { id: 'cb-modal-host' });
  const dock = cbEl('aside', { class: 'cb-dock', id: 'cb-timeline-dock', 'aria-label': '纯摆放剪辑轴' });
  document.body.append(modalHost, dock);

  function loadAndRender(body = null) {
    const p = body ? cbPost(body) : cbGet();
    return p.then((d) => {
      snap = d;
      if (d.actionResult?.cubeSample) sampleResult = d.actionResult.cubeSample;
      if (d.actionResult?.castAssignments) lastCast = d.actionResult.castAssignments;
      if (d.actionResult?.dispatchDraft) pendingDraft = d.actionResult.dispatchDraft;
      renderDock();
      if (modalHost.dataset.mode === 'cube') renderCubeModal();
      else if (modalHost.dataset.mode === 'dispatch') renderDispatchModal();
      return d;
    }).catch((err) => {
      statusText = `操作未完成：${err?.message || '未知错误'}`;
      renderDock();
    });
  }

  function closeModal() {
    modalHost.dataset.mode = '';
    modalHost.replaceChildren();
  }

  // 1. TXT + Assets Auto-Dispatch Modal (6-column preview, zero blind overwrite)
  function renderDispatchModal() {
    modalHost.dataset.mode = 'dispatch';
    modalHost.replaceChildren();
    const bg = cbEl('div', { class: 'bk-modal-bg' });
    const box = cbEl('div', { class: 'bk-modal', style: 'width:min(760px,100%)' });
    const head = cbEl('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(cbEl('strong', { style: 'color:#93c5fd' }, '扔进来一堆 TXT 和图 → 先预览分拣，勾选确认再入库'));
    const close = cbEl('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', closeModal);
    head.append(close);

    const taTxt = cbEl('textarea', {
      class: 'bk-textarea', rows: '4', id: 'cb-dispatch-txt',
      placeholder: '贴进设定/大纲/碎片文字… 例：\n角色：阿岚、渡鸦\n地方：旧钟楼\n被锁住的铁门在雨夜传出谣言，钥匙藏在密信里。\n开门动画：拿到钥匙靠近铁门打开，惊动屋内人并留湿脚印。',
    });
    const taAssets = cbEl('input', {
      class: 'bk-input', id: 'cb-dispatch-assets', style: 'margin-top:6px',
      placeholder: '素材文件名（逗号分隔），例：铁门_关.png, 铁门_半开.png, 铁门_全开.png',
    });
    const row = cbEl('div', { class: 'bk-row', style: 'margin-top:8px' });
    const btnPrev = cbEl('button', { type: 'button', class: 'bk-btn primary', id: 'cb-dispatch-preview' }, '生成 6 栏分拣预览');
    btnPrev.addEventListener('click', () => {
      loadAndRender({ op: 'dispatch_preview', text: taTxt.value, assets: taAssets.value });
    });
    row.append(btnPrev);
    box.append(head, taTxt, taAssets, row);

    if (pendingDraft) {
      box.append(cbEl('div', { class: 'bk-card-note', style: 'margin-top:6px' }, pendingDraft.summary));
      const cols = pendingDraft.columns || {};
      const colHost = cbEl('div', { class: 'cb-dispatch-cols' });
      const mkCol = (title, items, labelFn) => {
        const c = cbEl('div', { class: 'cb-card' });
        c.append(cbEl('strong', { style: 'color:#93c5fd;display:block;margin-bottom:5px' }, `${title}（${items.length}）`));
        if (!items.length) c.append(cbEl('div', { style: 'color:#64748b' }, '未识别到'));
        items.forEach((it) => {
          const line = cbEl('label', { class: 'cb-chk-item' });
          const chk = cbEl('input', { type: 'checkbox' });
          chk.checked = it.selected !== false;
          chk.addEventListener('change', () => { it.selected = chk.checked; });
          line.append(chk, cbEl('span', {}, labelFn(it)));
          c.append(line);
        });
        return c;
      };
      colHost.append(
        mkCol('① 角色', cols.actors || [], (x) => `${x.name}（防御：${x.defense}）`),
        mkCol('② 地方', cols.scenes || [], (x) => x.name),
        mkCol('③ 冰山暗线（水下运行）', cols.icebergs || [], (x) => `${x.label} · ${x.domain}`),
        mkCol('④ 多侧面结合体（5面分开）', cols.bundles || [], (x) => `${x.label} · 图${x.artFacet?.frames?.length || 0}张`),
        mkCol('⑤ 剪辑轴摆放草稿（纯位置）', cols.timeline || [], (x) => `${x.refId} → 第${x.startTick}拍起 · 长${x.duration}拍`),
        mkCol('⑥ 群组嵌套建议', cols.composites || [], (x) => `${x.label}（含${x.memberIds?.length || 0}段）`),
      );
      const applyBtn = cbEl('button', { type: 'button', class: 'bk-btn warn', id: 'cb-dispatch-apply', style: 'margin-top:8px;width:100%' },
        '确认把勾选的项分拣入库（不覆盖已有内容）');
      applyBtn.addEventListener('click', () => {
        const draftToApply = pendingDraft;
        pendingDraft = null;
        loadAndRender({ op: 'dispatch_apply', draft: draftToApply }).then((d) => {
          statusText = `已分拣入库 ${d?.actionResult?.addedCount ?? 0} 项`;
          timelineOpen = true;
          renderCubeModal();
          renderDock();
        });
      });
      box.append(colHost, applyBtn);
    }

    bg.addEventListener('click', (e) => { if (e.target === bg) closeModal(); });
    bg.append(box);
    modalHost.append(bg);
  }

  // 2. RPG-style Function -> Category Drawer (iceberg | bundle | art | composite)
  function renderCubeModal() {
    modalHost.dataset.mode = 'cube';
    modalHost.replaceChildren();
    const cube = snap?.cube || { icebergNodes: {}, facetBundles: {}, timelinePlacements: [], composites: {} };
    const bg = cbEl('div', { class: 'bk-modal-bg' });
    const box = cbEl('div', { class: 'bk-modal', style: 'width:min(880px,100%)' });
    const head = cbEl('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(cbEl('strong', { style: 'color:#93c5fd' }, '功能 → 分类 工作台（冰山 ⊥ 结合体 ⊥ 美术 ⊥ 群组，与剪辑轴彻底分离）'));
    const close = cbEl('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', closeModal);
    head.append(close);

    const catTabs = cbEl('div', { class: 'cb-cat-tabs' });
    [
      ['iceberg', '① 冰山暗线（水下运行）'],
      ['bundle', '② 多侧面结合体（一件事5面）'],
      ['art', '③ 美术遮罩与过场'],
      ['composite', '④ 群组嵌套与选角槽'],
    ].forEach(([id, lbl]) => {
      const b = cbEl('button', { type: 'button', class: `cb-cat-tab${cubeCat === id ? ' is-active' : ''}`, 'data-cb-cat': id }, lbl);
      b.addEventListener('click', () => { cubeCat = id; renderCubeModal(); });
      catTabs.append(b);
    });
    box.append(head, catTabs);

    const grid = cbEl('div', { class: 'cb-grid' });

    if (cubeCat === 'iceberg') {
      const topRow = cbEl('div', { class: 'bk-row' });
      const bStep = cbEl('button', { type: 'button', class: 'bk-btn warn' }, '推进冰山 +1 拍');
      bStep.addEventListener('click', () => loadAndRender({ op: 'cube_step_iceberg', ticks: 1 }));
      const inLbl = cbEl('input', { class: 'bk-input', placeholder: '新暗线名（如：旧钟楼铁门）', style: 'flex:1 1 180px' });
      const bAdd = cbEl('button', { type: 'button', class: 'bk-btn plus' }, '＋ 加一条冰山');
      bAdd.addEventListener('click', () => {
        if (!inLbl.value.trim()) return;
        loadAndRender({ op: 'cube_upsert_iceberg', label: inLbl.value.trim(), emergence: 20, ratePerTick: 12 });
      });
      topRow.append(bStep, inLbl, bAdd);
      box.append(topRow);
      Object.values(cube.icebergNodes || {}).forEach((node) => {
        const c = cbEl('div', { class: 'cb-card' });
        const ch = cbEl('div', { class: 'cb-card-head' });
        ch.append(cbEl('strong', {}, node.label), cbEl('span', { class: `cb-water-pill ${node.waterLevel}` }, WATER_ZH[node.waterLevel] || node.waterLevel));
        const meter = cbEl('div', { class: 'cb-meter' });
        meter.append(cbEl('div', { class: 'cb-meter-fill', style: `width:${Math.round(node.emergence)}%` }));
        c.append(ch, meter, cbEl('div', { style: 'font-size:0.72rem;color:#94a3b8' },
          `浮出度 ${Math.round(node.emergence)}（${node.surfaceAt} 冒尖 / ${node.emergeAt} 出水）· 每拍 +${node.ratePerTick}`));
        if (node.aftermathNote) c.append(cbEl('div', { style: 'font-size:0.7rem;color:#cbd5e1;margin-top:4px' }, `余波：${node.aftermathNote}`));
        const sink = cbEl('button', { type: 'button', class: 'bk-btn', style: 'margin-top:6px;padding:2px 8px;font-size:0.7rem' }, '演完沉为余波');
        sink.addEventListener('click', () => loadAndRender({ op: 'cube_sink_iceberg', id: node.id, aftermathNote: `${node.label} 已留余波` }));
        c.append(sink);
        grid.append(c);
      });
      if (!Object.keys(cube.icebergNodes || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '还没有冰山暗线，点上方「＋」或用「扔TXT/图自动分拣」生成。'));
    } else if (cubeCat === 'bundle') {
      const topRow = cbEl('div', { class: 'bk-row' });
      const inName = cbEl('input', { class: 'bk-input', placeholder: '新结合体名（如：铁门被打开）', style: 'flex:1 1 200px' });
      const bAdd = cbEl('button', { type: 'button', class: 'bk-btn plus' }, '＋ 新建结合体');
      bAdd.addEventListener('click', () => {
        if (!inName.value.trim()) return;
        loadAndRender({ op: 'cube_upsert_bundle', label: inName.value.trim(), category: '过场', form: 'cutscene' });
      });
      topRow.append(inName, bAdd);
      box.append(topRow);
      Object.values(cube.facetBundles || {}).forEach((b) => {
        const c = cbEl('div', { class: 'cb-card' });
        c.append(cbEl('div', { class: 'cb-card-head' }));
        c.lastChild.append(cbEl('strong', {}, b.label), cbEl('span', { class: 'bk-pill cb-pill-keep' }, b.category));
        const f1 = cbEl('div', { class: 'cb-facet-box' }); f1.append(cbEl('strong', {}, '触发面：'), cbEl('span', {}, b.triggerFacet?.summary || '待设'));
        const f2 = cbEl('div', { class: 'cb-facet-box' }); f2.append(cbEl('strong', {}, '美术面：'), cbEl('span', {}, `${b.artFacet?.label || '默认'}（${(b.artFacet?.frames || []).length}帧）`));
        const f3 = cbEl('div', { class: 'cb-facet-box' }); f3.append(cbEl('strong', {}, '影响面：'), cbEl('span', {}, b.effectFacet?.summary || '无'));
        const f4 = cbEl('div', { class: 'cb-facet-box' }); f4.append(cbEl('strong', {}, '冰山面：'), cbEl('span', {}, b.icebergRef ? (cube.icebergNodes?.[b.icebergRef]?.label || b.icebergRef) : '未挂接'));
        const formSel = cbEl('select', { class: 'bk-select', style: 'margin-top:4px' });
        FORM_OPTS.forEach(([v, l]) => formSel.append(cbEl('option', { value: v }, `演法形态：${l}`)));
        formSel.value = b.form || 'dialogue';
        formSel.addEventListener('change', () => loadAndRender({ op: 'cube_replace_facet', bundleId: b.id, facetName: 'form', value: formSel.value }));
        const placeBtn = cbEl('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:6px;width:100%' }, '摆到剪辑轴上（纯摆放）');
        placeBtn.addEventListener('click', () => {
          loadAndRender({ op: 'cube_place_timeline', refKind: 'bundle', refId: b.id, trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event', startTick: playheadTick, duration: 2 });
          timelineOpen = true;
        });
        c.append(f1, f2, f3, f4, formSel, placeBtn);
        grid.append(c);
      });
      if (!Object.keys(cube.facetBundles || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '还没有多侧面结合体。'));
    } else if (cubeCat === 'art') {
      Object.values(cube.facetBundles || {}).forEach((b) => {
        const c = cbEl('div', { class: 'cb-card' });
        c.append(cbEl('strong', { style: 'display:block;margin-bottom:6px;color:#c4b5fd' }, `${b.label} · 美术遮罩面`));
        const inLbl = cbEl('input', { class: 'bk-input', value: b.artFacet?.label || '', placeholder: '图组名' });
        const inIntro = cbEl('input', { class: 'bk-input', value: b.artFacet?.intro || '', placeholder: '开场过场', style: 'margin-top:4px' });
        const inOutro = cbEl('input', { class: 'bk-input', value: b.artFacet?.outro || '', placeholder: '收尾过场', style: 'margin-top:4px' });
        const inMask = cbEl('input', { class: 'bk-input', value: b.artFacet?.maskFilter || '', placeholder: '遮罩/滤镜（如：暗角压迫）', style: 'margin-top:4px' });
        const sv = cbEl('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:6px;width:100%' }, '只替换美术面（不动条件与影响）');
        sv.addEventListener('click', () => loadAndRender({
          op: 'cube_replace_facet', bundleId: b.id, facetName: 'artFacet',
          value: { ...b.artFacet, label: inLbl.value.trim(), intro: inIntro.value.trim(), outro: inOutro.value.trim(), maskFilter: inMask.value.trim() },
        }));
        c.append(inLbl, inIntro, inOutro, inMask, sv);
        grid.append(c);
      });
      if (!Object.keys(cube.facetBundles || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '先新建一个结合体或扔素材自动分拣，再来调它的美术遮罩面。'));
    } else if (cubeCat === 'composite') {
      Object.values(cube.composites || {}).forEach((cmp) => {
        const c = cbEl('div', { class: 'cb-card' });
        c.append(cbEl('strong', { style: 'display:block;margin-bottom:4px;color:#fde68a' }, cmp.label));
        c.append(cbEl('div', { style: 'font-size:0.72rem;color:#94a3b8;margin-bottom:5px' },
          `包含 ${(cmp.memberIds || []).length} 段 · 选角槽 ${(cmp.castSlots || []).length} 个`));
        const btnCast = cbEl('button', { type: 'button', class: 'bk-btn primary', style: 'width:100%' }, '自动按条件挑角色入座');
        btnCast.addEventListener('click', () => loadAndRender({ op: 'cube_resolve_cast', id: cmp.id }));
        c.append(btnCast);
        if (lastCast) {
          lastCast.forEach((as) => c.append(cbEl('div', { class: 'cb-facet-box', style: 'margin-top:4px' }, `${as.roleHint} → ${as.actorName}`)));
        }
        grid.append(c);
      });
      if (!Object.keys(cube.composites || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '还没有群组嵌套，扔一段多句 TXT 自动分拣即可生成。'));
    }

    box.append(grid);
    bg.addEventListener('click', (e) => { if (e.target === bg) closeModal(); });
    bg.append(box);
    modalHost.append(bg);
  }

  // 3. Collapsible PURE Timeline Placement Dock (zero business logic on axis!)
  function renderDock() {
    dock.replaceChildren();
    const cube = snap?.cube || { timelineTracks: [], timelinePlacements: [] };
    const head = cbEl('div', { class: 'cb-dock-head' });
    const left = cbEl('div', { class: 'bk-row', style: 'margin-bottom:0' });
    const toggle = cbEl('button', { type: 'button', class: 'bk-btn', id: 'cb-toggle-dock' }, timelineOpen ? '▾ 收起剪辑轴' : '▴ 展开剪辑轴（纯摆放）');
    toggle.addEventListener('click', () => { timelineOpen = !timelineOpen; renderDock(); });
    const pLeft = cbEl('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 8px' }, '◀');
    pLeft.addEventListener('click', () => { playheadTick = Math.max(0, playheadTick - 1); loadAndRender({ op: 'cube_sample_tick', tick: playheadTick }); });
    const pRight = cbEl('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 8px' }, '▶');
    pRight.addEventListener('click', () => { playheadTick = Math.min(AXIS_MAX_TICKS, playheadTick + 1); loadAndRender({ op: 'cube_sample_tick', tick: playheadTick }); });
    left.append(toggle, pLeft, cbEl('span', { class: 'bk-pill', id: 'cb-playhead-lbl' }, `播放头：第 ${playheadTick} 拍`), pRight);
    if (statusText) left.append(cbEl('span', { style: 'color:#a7f3d0;font-size:0.72rem' }, statusText));
    head.append(left, cbEl('span', { style: 'color:#94a3b8;font-size:0.7rem' }, `轴上摆放块：${(cube.timelinePlacements || []).length}（撤下不删冰山与侧面）`));
    dock.append(head);

    if (!timelineOpen) return;
    const body = cbEl('div', { class: 'cb-dock-body' });
    if (sampleResult) {
      const txt = sampleResult.items?.length
        ? sampleResult.items.map((it) => `${it.label}${it.activeFrame ? `[${it.activeFrame.label}]` : ''}`).join(' ｜ ')
        : '这一拍暂无摆上的片段';
      body.append(cbEl('div', { class: 'cb-sample-strip', id: 'cb-sample-strip' }, `第 ${sampleResult.tick} 拍预览：${txt}`));
    }

    (cube.timelineTracks || []).forEach((trk) => {
      const row = cbEl('div', { class: 'cb-track' });
      row.append(cbEl('div', { class: 'cb-track-lbl' }, trk.label));
      const lane = cbEl('div', { class: 'cb-lane' });
      const headLine = cbEl('div', { class: 'cb-playhead', style: `left:${Math.min(100, (playheadTick / AXIS_MAX_TICKS) * 100)}%` });
      lane.append(headLine);
      (cube.timelinePlacements || []).filter((p) => p.trackId === trk.id).forEach((p) => {
        const leftPct = Math.min(96, (p.startTick / AXIS_MAX_TICKS) * 100);
        const widthPct = Math.max(8, Math.min(100 - leftPct, (p.duration / AXIS_MAX_TICKS) * 100));
        const name = cube.facetBundles?.[p.refId]?.label || cube.icebergNodes?.[p.refId]?.label || p.refId;
        const clip = cbEl('div', {
          class: `cb-clip${trk.id === 'trk_visual' ? ' is-visual' : (p.refKind === 'iceberg' ? ' is-ice' : '')}`,
          style: `left:${leftPct}%;width:${widthPct}%`,
          title: `${name}（第 ${p.startTick}～${p.startTick + p.duration} 拍）`,
        });
        const lbl = cbEl('span', { style: 'overflow:hidden;text-overflow:ellipsis' }, name);
        const mvR = cbEl('button', { type: 'button', style: 'background:transparent;border:0;color:#fde68a;cursor:pointer;padding:0 2px', title: '往右滑 +1 拍' }, '»');
        mvR.addEventListener('click', (ev) => {
          ev.stopPropagation();
          loadAndRender({ op: 'cube_move_timeline', id: p.id, startTick: p.startTick + 1 });
        });
        const rm = cbEl('button', { type: 'button', style: 'background:transparent;border:0;color:#fca5a5;cursor:pointer;padding:0 2px', title: '只从轴上撤下（不删冰山和侧面）' }, '×');
        rm.addEventListener('click', (ev) => {
          ev.stopPropagation();
          loadAndRender({ op: 'cube_remove_timeline', id: p.id });
        });
        clip.append(lbl, mvR, rm);
        lane.append(clip);
      });
      row.append(lane);
      body.append(row);
    });
    dock.append(body);
  }

  btnDispatch.addEventListener('click', () => { pendingDraft = null; renderDispatchModal(); });
  btnCube.addEventListener('click', () => loadAndRender().then(renderCubeModal));
  loadAndRender();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initCubeShell, { once: true });
else initCubeShell();
