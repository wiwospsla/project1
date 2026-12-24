// studio_app.js - Clean 6-section software shell wiring M1-M4 cores into single-purpose screens.
// Zero external deps; strictly avoids cluttering one screen with unrelated menus.
// Sections: play (演出) | actor (角色室) | scene (场景衰变) | event (事件VM) | deduce (推演与OC图) | world (世界与感觉编译)

function h(tag, attrs = {}, text = null) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else el.setAttribute(k, String(v));
  }
  if (text != null) el.textContent = String(text);
  return el;
}

async function stReq(url, opts = {}) {
  const r = await fetch(url, opts);
  const d = await r.json();
  if (!r.ok) throw new Error(d.code || `HTTP_${r.status}`);
  return d;
}

const stPost = (body) => stReq('/api/studio/action', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

function initStudioApp() {
  const host = document.getElementById('theater');
  if (!host) return;

  let snap = null;
  let activeSection = 'play';
  let extraOut = null;
  let modalOpen = false;

  const topbar = h('nav', { class: 'st-top-bar', id: 'st-top-bar', 'aria-label': 'P1 工作区切换' });
  const brand = h('span', { class: 'st-brand' }, 'P1 Story Engine · 6 分区');
  const tabs = h('div', { class: 'st-tabs' });
  const sectionDefs = [
    ['play', '① 演出与博弈'],
    ['actor', '② 角色室'],
    ['scene', '③ 场景衰变'],
    ['event', '④ 事件 VM'],
    ['deduce', '⑤ 推演与图'],
    ['world', '⑥ 世界与感觉'],
  ];
  const tabBtns = {};
  sectionDefs.forEach(([id, label]) => {
    const b = h('button', { type: 'button', class: 'st-tab', 'data-st-tab': id }, label);
    b.addEventListener('click', () => switchSection(id));
    tabBtns[id] = b;
    tabs.append(b);
  });
  const gameletTrigger = h('button', { type: 'button', class: 'st-btn warn', id: 'st-open-gamelet' }, '⚡ 博弈台');
  gameletTrigger.addEventListener('click', () => {
    modalOpen = !modalOpen;
    if (!modalOpen) {
      modalHost.replaceChildren();
      return;
    }
    if (snap?.activeGamelet) renderGameletModal();
    else stPost({ op: 'launch_gamelet', type: 'progress_clocks' }).then((d) => { snap = d; renderGameletModal(); });
  });
  topbar.append(brand, tabs, gameletTrigger);

  const panelHost = h('div', { class: 'st-panel-host', id: 'st-panel-host', hidden: '' });
  const modalHost = h('div', { id: 'st-gamelet-host' });

  // Insert clean single-row bar at the top of #theater without removing existing stage DOM.
  host.prepend(panelHost);
  host.prepend(topbar);
  document.body.append(modalHost);

  const oldEls = () => ({
    oldHeader: host.querySelector('.topbar-minimal'),
    oldShell: document.getElementById('rm-studio-shell'),
    oldStatus: document.getElementById('rm-status-bar'),
    oldOc: document.getElementById('oc-lab-root'),
    oldSp: document.getElementById('story-process-panel'),
    oldLeft: document.getElementById('rm-left-dock'),
    oldRight: document.getElementById('rm-right-inspector'),
  });

  function switchSection(id) {
    activeSection = id;
    Object.entries(tabBtns).forEach(([k, b]) => b.classList.toggle('is-active', k === id));
    const o = oldEls();
    const isPlay = id === 'play';
    const isDeduce = id === 'deduce';
    if (o.oldHeader) o.oldHeader.hidden = !isPlay;
    if (o.oldShell) o.oldShell.hidden = !isPlay;
    if (o.oldStatus) o.oldStatus.hidden = !isPlay;
    if (o.oldLeft) o.oldLeft.hidden = true;
    if (o.oldRight) o.oldRight.hidden = true;
    if (o.oldShell && isPlay) {
      o.oldShell.style.gridTemplateColumns = '1fr';
    }
    if (o.oldOc) o.oldOc.hidden = !isDeduce;
    if (o.oldSp) o.oldSp.hidden = id !== 'world';
    panelHost.hidden = isPlay;
    if (!isPlay) renderSection();
  }

  function refresh(actionBody = null) {
    const p = actionBody ? stPost(actionBody) : stReq('/api/studio/state', { cache: 'no-store' });
    return p.then((d) => {
      snap = d;
      if (d.actionResult) extraOut = d.actionResult;
      if (activeSection !== 'play') renderSection();
      if (d.activeGamelet && modalOpen) renderGameletModal();
    }).catch(() => {});
  }

  function renderStockGrid(stocks = {}) {
    const g = h('div', { class: 'st-kv-list' });
    const fmtVal = (n) => {
      const num = Number(n);
      return Number.isFinite(num) ? (Math.round(num * 10) / 10).toString() : String(n ?? '0');
    };
    Object.entries(stocks).forEach(([k, s]) => {
      const box = h('div', { class: 'st-kv-box' });
      box.append(h('small', {}, `${s.label || k} · ${s.layer}`), h('strong', {}, fmtVal(s.value)));
      g.append(box);
    });
    return g;
  }

  function renderActorSection() {
    const wrap = h('div', { class: 'st-grid-2' });
    const left = h('div', { class: 'st-card' });
    left.append(h('h3', {}, '角色室（独立活体跑团卡 · 零故事也可养）'));
    const pick = h('div', { class: 'st-row' });
    (snap?.actors || []).forEach((a) => {
      const b = h('button', { type: 'button', class: `st-btn${a.id === snap.activeActorId ? ' primary' : ''}` }, a.name);
      b.addEventListener('click', () => refresh({ op: 'select_focus', actorId: a.id }));
      pick.append(b);
    });
    const newName = h('input', { class: 'st-input', placeholder: '新角色名…', style: 'width:120px' });
    const addBtn = h('button', { type: 'button', class: 'st-btn' }, '＋ 新建空角色');
    addBtn.addEventListener('click', () => {
      if (!newName.value.trim()) return;
      refresh({ op: 'create_actor', name: newName.value.trim() });
    });
    left.append(pick, h('div', { class: 'st-row' }, ''));
    left.lastChild.append(newName, addBtn);

    const cur = (snap?.actors || []).find((a) => a.id === snap.activeActorId);
    if (cur) {
      left.append(h('div', { class: 'st-pill', style: 'margin-bottom:8px' }, `${cur.archetype || '自由档案'} · 防御：${cur.defense}`));
      left.append(renderStockGrid(cur.stocks));
      const relKeys = Object.entries(cur.relations || {});
      if (relKeys.length) {
        const relBox = h('div', { style: 'margin-top:8px;font-size:0.74rem;color:#cbd5e1' });
        relKeys.forEach(([pid, r]) => {
          relBox.append(h('div', {}, `与 ${pid}：信任 ${r.trust} ⊥ 怨恨 ${r.resentment} · 债 ${r.debt} · 熟悉 ${r.familiarity}`));
        });
        left.append(relBox);
      }
    }

    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, 'Solo Spotlight · 单人培养与多维互动'));
    const note = h('input', { class: 'st-input', placeholder: '可选：补充一句互动或旧事关键词…', style: 'width:100%;margin-bottom:8px' });
    right.append(note);
    const catRow = h('div', { class: 'st-row' });
    (snap?.soloCatalog || []).forEach((it) => {
      const b = h('button', { type: 'button', class: 'st-btn' }, it.label);
      b.addEventListener('click', () => refresh({ op: 'solo_interact', interactionId: it.id, note: note.value.trim() }));
      catRow.append(b);
    });
    right.append(catRow);
    if (snap?.vibe?.summary) right.append(h('div', { class: 'st-beat' }, `当前体感：${snap.vibe.summary}`));
    if (snap?.dualLens) {
      const god = snap.dualLens.godOnly;
      right.append(h('pre', { class: 'st-pre' },
        `【视角隔离校验】角色已知=${JSON.stringify(snap.dualLens.actorPov.knows)}\n`
        + `仅上帝可见=${JSON.stringify({ blindSpot: god.blindSpot, secrets: god.secrets, hiddenTraces: god.hiddenTraces.length })}`));
    }
    wrap.append(left, right);
    return wrap;
  }

  function renderSceneSection() {
    const wrap = h('div', { class: 'st-grid-2' });
    const left = h('div', { class: 'st-card' });
    left.append(h('h3', {}, '独立场景卡（L0–L3 多衰变变量组合）'));
    const row = h('div', { class: 'st-row' });
    (snap?.scenes || []).forEach((sc) => {
      const b = h('button', { type: 'button', class: `st-btn${sc.id === snap.activeSceneId ? ' primary' : ''}` }, sc.name);
      b.addEventListener('click', () => refresh({ op: 'select_focus', sceneId: sc.id }));
      row.append(b);
    });
    const newSc = h('input', { class: 'st-input', placeholder: '新场景名…', style: 'width:120px' });
    const addSc = h('button', { type: 'button', class: 'st-btn' }, '＋ 新建空场景');
    addSc.addEventListener('click', () => {
      if (!newSc.value.trim()) return;
      refresh({ op: 'create_scene', name: newSc.value.trim() });
    });
    const tick1 = h('button', { type: 'button', class: 'st-btn warn' }, '背景推进 +1 拍');
    const tick5 = h('button', { type: 'button', class: 'st-btn warn' }, '快进 +5 拍');
    tick1.addEventListener('click', () => refresh({ op: 'tick_world', ticks: 1 }));
    tick5.addEventListener('click', () => refresh({ op: 'tick_world', ticks: 5 }));
    left.append(row, h('div', { class: 'st-row' }, ''));
    left.lastChild.append(newSc, addSc, tick1, tick5);

    const cur = (snap?.scenes || []).find((s) => s.id === snap.activeSceneId);
    if (cur) left.append(renderStockGrid(cur.stocks));

    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, '场景痕迹与新鲜度衰变（环境叙事）'));
    if (cur?.traces?.length) {
      cur.traces.slice(-8).reverse().forEach((tr) => {
        right.append(h('div', { class: 'st-beat' },
          `[${tr.kind}] ${tr.text} · 新鲜度=${tr.freshness}（发现阈=${tr.discoverThreshold}）`));
      });
    } else {
      right.append(h('div', { class: 'st-beat' }, '暂无痕迹；在角色室互动或事件 VM 写入后会按拍衰变。'));
    }
    wrap.append(left, right);
    return wrap;
  }

  function renderEventSection() {
    const wrap = h('div', { class: 'st-grid-2' });
    const left = h('div', { class: 'st-card' });
    left.append(h('h3', {}, 'RM 升级事件 VM（优先级匹配 / 零 eval）'));
    const runBtn = h('button', { type: 'button', class: 'st-btn primary' }, '执行当前命中事件页');
    runBtn.addEventListener('click', () => refresh({ op: 'run_vm' }));
    left.append(h('div', { class: 'st-row' }, ''));
    left.lastChild.append(runBtn, h('span', { class: 'st-pill' },
      `校验=${snap?.lint?.ok ? 'PASS' : 'ERR'} (${snap?.lint?.issueCount || 0})`));
    (snap?.vmMatch?.evaluated || []).forEach((ev) => {
      const hit = snap.vmMatch.winner?.id === ev.id;
      left.append(h('div', { class: `st-beat${hit ? ' high' : ''}` },
        `P${ev.priority} · ${ev.label} [${ev.trigger}] · ${ev.ok ? (hit ? '命中执行' : '条件满足') : '未满足'}`));
    });
    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, 'VM 执行轨迹与诊断'));
    right.append(h('pre', { class: 'st-pre' }, JSON.stringify(extraOut?.vmTrace || snap?.lastResult || {}, null, 2)));
    wrap.append(left, right);
    return wrap;
  }

  function renderDeduceSection() {
    const wrap = h('div', { class: 'st-grid-3', style: 'margin-bottom:12px' });
    const c1 = h('div', { class: 'st-card' });
    c1.append(h('h3', {}, 'Story Sifting · 自动捞戏'));
    if (snap?.beats?.length) {
      snap.beats.slice(0, 5).forEach((b) => {
        c1.append(h('div', { class: `st-beat${b.severity >= 80 ? ' high' : ''}` }, `${b.title} — ${b.detail}`));
      });
    } else {
      c1.append(h('div', { class: 'st-beat' }, '当前风平浪静；推进压力或触发互动后会自动浮现高张力桥段。'));
    }

    const c2 = h('div', { class: 'st-card' });
    c2.append(h('h3', {}, '在途延迟信号 & 因果溯源'));
    const bWhy = h('button', { type: 'button', class: 'st-btn' }, '查张力溯源 Why?');
    const bScrub = h('button', { type: 'button', class: 'st-btn' }, '回看 t=0 快照');
    bWhy.addEventListener('click', () => refresh({ op: 'why', stockKey: 'arousal' }));
    bScrub.addEventListener('click', () => refresh({ op: 'scrub', tick: 0 }));
    c2.append(h('div', { class: 'st-row' }, ''));
    c2.lastChild.append(bWhy, bScrub);
    c2.append(h('div', { class: 'st-beat' }, `在途延迟信号：${snap?.inFlight?.length || 0} 条`));
    if (extraOut?.why) c2.append(h('pre', { class: 'st-pre' }, (extraOut.why.summaryLines || []).join('\n') || '暂无变更记录'));
    if (extraOut?.scrub) c2.append(h('pre', { class: 'st-pre' }, JSON.stringify(extraOut.scrub.snapshot, null, 2)));

    const c3 = h('div', { class: 'st-card' });
    c3.append(h('h3', {}, '反事实分叉对比 (Fork Diff)'));
    const bFork = h('button', { type: 'button', class: 'st-btn primary' }, '对比「降温 vs 高压」3拍后');
    bFork.addEventListener('click', () => refresh({ op: 'fork_compare' }));
    c3.append(h('div', { class: 'st-row' }, ''));
    c3.lastChild.append(bFork);
    if (extraOut?.compare?.branches) {
      extraOut.compare.branches.forEach((br) => {
        const line = (br.diffs || []).slice(0, 3).map((d) => `${d.stockId.split('.')[1]}(${d.delta >= 0 ? '+' : ''}${d.delta})`).join(' ');
        c3.append(h('div', { class: 'st-beat' }, `${br.label}：${line || '无差异'}`));
      });
    }
    wrap.append(c1, c2, c3);
    return wrap;
  }

  function renderWorldSection() {
    const wrap = h('div', { class: 'st-grid-2' });
    const left = h('div', { class: 'st-card' });
    left.append(h('h3', {}, '感觉 ↔ 机制 编译器（输入任何感觉/AU 脑洞）'));
    const inp = h('textarea', {
      class: 'st-textarea', rows: '3', style: 'width:100%;margin-bottom:8px',
      placeholder: '例：表面冷硬护短其实怕欠人情，密信被伪造导致信息差和谣言满天飞…',
    });
    const applyBtn = h('button', { type: 'button', class: 'st-btn primary' }, '编译并应用到当前角色/场景');
    applyBtn.addEventListener('click', () => {
      if (!inp.value.trim()) return;
      refresh({ op: 'apply_vibe', text: inp.value.trim() });
    });
    const resetBtn = h('button', { type: 'button', class: 'st-btn' }, '重置为空白工程');
    resetBtn.addEventListener('click', () => refresh({ op: 'reset_empty' }));
    left.append(inp, h('div', { class: 'st-row' }, ''));
    left.lastChild.append(applyBtn, resetBtn);
    if (extraOut?.patch) {
      left.append(h('pre', { class: 'st-pre' }, JSON.stringify(extraOut.patch, null, 2)));
    }
    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, '当前氛围诊断 & 历史记录'));
    right.append(h('div', { class: 'st-beat' }, snap?.vibe?.summary || '待加载'));
    (snap?.vibeHistory || []).forEach((v) => {
      right.append(h('div', { class: 'st-beat' }, `「${v.text}」 → ${(v.profiles || []).map((p) => p.label).join(' / ')}`));
    });
    wrap.append(left, right);
    return wrap;
  }

  function renderSection() {
    panelHost.replaceChildren();
    if (activeSection === 'actor') panelHost.append(renderActorSection());
    else if (activeSection === 'scene') panelHost.append(renderSceneSection());
    else if (activeSection === 'event') panelHost.append(renderEventSection());
    else if (activeSection === 'deduce') panelHost.append(renderDeduceSection());
    else if (activeSection === 'world') panelHost.append(renderWorldSection());
  }

  function renderGameletModal() {
    modalOpen = true;
    modalHost.replaceChildren();
    const g = snap?.activeGamelet;
    if (!g) return;
    const box = h('div', { class: 'st-gamelet-modal', id: 'st-gamelet-modal' });
    const head = h('div', { class: 'st-row', style: 'justify-content:space-between' });
    head.append(h('strong', { style: 'font-size:0.86rem;color:#93c5fd' }, `非二分博弈台 · ${g.title}`));
    const closeBtn = h('button', { type: 'button', class: 'st-btn' }, '收起');
    closeBtn.addEventListener('click', () => { modalOpen = false; modalHost.replaceChildren(); });
    head.append(closeBtn);

    const switchRow = h('div', { class: 'st-row' });
    [['progress_clocks', '多钟竞速'], ['wits_duel', '心理暗出'], ['beat_tension', '张力四曲线']].forEach(([t, l]) => {
      const b = h('button', { type: 'button', class: `st-btn${g.type === t ? ' primary' : ''}` }, l);
      b.addEventListener('click', () => refresh({ op: 'launch_gamelet', type: t }));
      switchRow.append(b);
    });
    box.append(head, switchRow);

    if (g.type === 'progress_clocks') {
      box.append(h('div', { class: 'st-pill', style: 'margin-bottom:6px' }, `处境=${g.position} × 效果=${g.effect}`));
      (g.clocks || []).forEach((c) => {
        const pct = Math.round((c.filled / Math.max(1, c.size)) * 100);
        const row = h('div', { style: 'margin-bottom:6px;font-size:0.74rem' }, `${c.label} (${c.filled}/${c.size})`);
        const bar = h('div', { class: 'st-clock-bar' });
        bar.append(h('div', { class: `st-clock-fill ${c.role}`, style: `width:${pct}%` }));
        row.append(bar);
        box.append(row);
      });
      const mr = h('div', { class: 'st-row' });
      [['push', '推进'], ['devils_bargain', '恶魔交易'], ['flashback', '闪回'], ['hold_position', '稳住处境']].forEach(([mv, lbl]) => {
        const b = h('button', { type: 'button', class: 'st-btn' }, lbl);
        b.addEventListener('click', () => refresh({ op: 'step_gamelet', move: mv }));
        mr.append(b);
      });
      box.append(mr);
    } else if (g.type === 'wits_duel') {
      box.append(h('div', { class: 'st-pill', style: 'margin-bottom:6px' },
        `己方=${g.playerDisp}/${g.playerMax} · 对方=${g.rivalDisp}/${g.rivalMax} · ${g.compromiseTier}`));
      const mr = h('div', { class: 'st-row' });
      [['press', '强压'], ['guard', '稳守'], ['feint', '佯攻'], ['reframe', '重框']].forEach(([mv, lbl]) => {
        const b = h('button', { type: 'button', class: 'st-btn' }, `出「${lbl}」`);
        b.addEventListener('click', () => refresh({ op: 'step_gamelet', playerMove: mv, rivalMove: 'guard' }));
        mr.append(b);
      });
      box.append(mr);
    } else if (g.type === 'beat_tension') {
      box.append(renderStockGrid(Object.fromEntries(
        Object.entries(g.curves || {}).map(([k, v]) => [k, { label: k, layer: '曲线', value: v }]),
      )));
      const mr = h('div', { class: 'st-row', style: 'margin-top:8px' });
      [['direct', '直说'], ['oblique', '绕弯'], ['silence', '沉默'], ['humor', '幽默'], ['approach', '逼近']].forEach(([mv, lbl]) => {
        const b = h('button', { type: 'button', class: 'st-btn' }, lbl);
        b.addEventListener('click', () => refresh({ op: 'step_gamelet', mode: mv, tact: 1 }));
        mr.append(b);
      });
      box.append(mr);
    }
    if (g.log?.length) box.append(h('div', { class: 'st-beat', style: 'margin-top:6px' }, g.log[g.log.length - 1]));
    modalHost.append(box);
  }

  refresh();
  switchSection('play');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initStudioApp, { once: true });
else initStudioApp();
