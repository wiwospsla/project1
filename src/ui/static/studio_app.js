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
  let modalDock = 'right';
  let povMode = 'god';
  let noticeMsg = '';
  let noticeKind = 'info';
  const lastOut = { patch: null, vmTrace: null, why: null, scrub: null, compare: null, capsule: null };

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
    const b = h('button', { type: 'button', class: 'st-tab', 'data-st-tab': id, 'aria-pressed': 'false' }, label);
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

  const castStrip = h('div', { class: 'st-cast-strip', id: 'st-cast-strip' });
  const noticeBar = h('div', { class: 'st-notice-bar', id: 'st-notice-bar', hidden: '' });
  const panelHost = h('div', { class: 'st-panel-host', id: 'st-panel-host', hidden: '' });
  const modalHost = h('div', { id: 'st-gamelet-host' });

  // Insert clean single-row bar at the top of #theater without removing existing stage DOM.
  host.prepend(panelHost);
  host.prepend(castStrip);
  host.prepend(noticeBar);
  host.prepend(topbar);
  document.body.append(modalHost);

  function showNotice(msg, kind = 'warn') {
    noticeMsg = String(msg || '').trim();
    noticeKind = kind;
    noticeBar.replaceChildren();
    if (!noticeMsg) {
      noticeBar.hidden = true;
      return;
    }
    noticeBar.className = `st-notice-bar is-${kind}`;
    noticeBar.append(h('span', {}, noticeMsg));
    const close = h('button', { type: 'button', class: 'st-mini-btn' }, '知道了');
    close.addEventListener('click', () => showNotice(''));
    noticeBar.append(close);
    noticeBar.hidden = false;
  }

  function renderCastStrip() {
    castStrip.replaceChildren();
    if (!snap) return;
    const actors = snap.actors || [];
    const activeId = snap.activeActorId;
    const wrapLeft = h('div', { class: 'st-cast-group' });
    wrapLeft.append(h('span', { class: 'st-cast-lbl' }, '同场角色：'));
    actors.forEach((a) => {
      const defOn = Boolean(a.switches?.[`${a.id}_defending`]);
      const chip = h('button', {
        type: 'button',
        class: `st-cast-chip${a.id === activeId ? ' is-focus' : ' is-dim'}${defOn ? ' is-def' : ''}`,
        'data-cast-id': a.id,
      }, `${a.name}${defOn ? ' · 防御' : ''}`);
      chip.addEventListener('click', () => refresh({ op: 'select_focus', actorId: a.id }));
      wrapLeft.append(chip);
    });

    const wrapRight = h('div', { class: 'st-cast-group' });
    const povBtn = h('button', {
      type: 'button',
      class: `st-btn${povMode === 'actor' ? ' primary' : ''}`,
      id: 'st-pov-toggle',
    }, povMode === 'actor' ? '视角：角色第一视角' : '视角：上帝真相');
    povBtn.addEventListener('click', () => {
      povMode = povMode === 'god' ? 'actor' : 'god';
      renderCastStrip();
    });
    wrapRight.append(povBtn);
    castStrip.append(wrapLeft, wrapRight);

    const povBanner = h('div', { class: `st-pov-banner${povMode === 'actor' ? ' is-actor' : ''}`, id: 'st-pov-banner' });
    const lens = snap.dualLens;
    if (lens) {
      if (povMode === 'actor') {
        const knows = (lens.actorPov?.knows || []).join('、') || '暂无明确已知情报';
        const susp = (lens.actorPov?.suspects || []).join('、') || '暂无怀疑';
        const visTr = (lens.actorPov?.visibleSceneTraces || []).length;
        povBanner.append(
          h('strong', {}, `第一视角 · ${lens.actorName}（盲区与秘密已遮蔽）`),
          h('span', {}, `已知：${knows} ｜ 怀疑：${susp} ｜ 可见痕迹：${visTr}`),
        );
      } else {
        const g = lens.godOnly || {};
        const blindTxt = g.blindSpot || '未设盲区';
        povBanner.append(
          h('strong', {}, `上帝真相 · ${lens.actorName}`),
          h('span', {}, `盲区：${blindTxt} ｜ 隐藏痕迹：${(g.hiddenTraces || []).length} ｜ 体感：${snap.vibe?.summary || '平稳'}`),
        );
      }
      castStrip.append(povBanner);
    }
  }

  const oldEls = () => ({
    oldHeader: host.querySelector('.topbar-minimal'),
    oldShell: document.getElementById('rm-studio-shell'),
    oldStatus: document.getElementById('rm-status-bar'),
    oldOc: document.getElementById('oc-lab-root'),
    oldSp: document.getElementById('story-process-panel'),
    oldLeft: document.getElementById('rm-left-dock'),
    oldRight: document.getElementById('rm-right-inspector'),
  });

  function syncActiveTabs(id) {
    Object.entries(tabBtns).forEach(([k, b]) => {
      const on = k === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function switchSection(id) {
    activeSection = id;
    syncActiveTabs(id);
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
    castStrip.hidden = !isPlay;
    panelHost.hidden = isPlay;
    if (isPlay) renderCastStrip();
    else renderSection();
  }

  function refresh(actionBody = null) {
    const p = actionBody ? stPost(actionBody) : stReq('/api/studio/state', { cache: 'no-store' });
    return p.then((d) => {
      snap = d;
      if (d.actionResult) {
        Object.keys(lastOut).forEach((k) => { if (d.actionResult[k]) lastOut[k] = d.actionResult[k]; });
        extraOut = { ...lastOut };
      }
      if (d.lastResult?.kind === 'scene_traveled') {
        const trNote = d.lastResult.triggeredCount > 0 ? `，唤醒了 ${d.lastResult.triggeredCount} 条记忆/痕迹` : '';
        showNotice(`已沿路径前往目标场景 · 推进 ${d.lastResult.costTicks} 拍（背景衰变已同步）${trNote}`, 'ok');
      } else if (actionBody) {
        showNotice('');
      }
      renderCastStrip();
      if (activeSection !== 'play') renderSection();
      if (d.activeGamelet && modalOpen) renderGameletModal();
    }).catch((err) => {
      const code = String(err?.message || 'REQUEST_FAILED');
      const friendly = code === 'EXIT_LOCKED'
        ? '该路径当前被封锁开关锁住：请先在对应场景/全局关闭封锁开关后再前往。'
        : (code === 'EXIT_NOT_CONNECTED' ? '这两个场景之间还没有连接路径。'
          : (code === 'INVALID_CAPSULE' ? '灵魂胶囊格式无效（需要 p1.oc_core_capsule.v1）。'
            : `操作未完成：${code}`));
      showNotice(friendly, 'warn');
    });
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
    if (cur) {
      const memBox = h('div', { style: 'margin-top:8px' });
      memBox.append(h('div', { style: 'font-size:0.74rem;color:#93c5fd;margin-bottom:4px' }, `经历与印记 (${(cur.memories || []).length})`));
      (cur.memories || []).slice(-4).reverse().forEach((m) => {
        memBox.append(h('div', { class: 'st-beat' },
          `[t=${m.tick}] ${m.event}${m.scar ? ` · 印记「${m.scar}」` : ''}（关键词：${(m.keywords || []).join(',') || '无'}）`));
      });
      const mEvt = h('input', { class: 'st-input', placeholder: '新增经历事件…' });
      const mKw = h('input', { class: 'st-input', placeholder: '触发词(逗号分隔)' });
      const mScar = h('input', { class: 'st-input', placeholder: '心理印记/执念…' });
      const mAdd = h('button', { type: 'button', class: 'st-btn' }, '＋ 写入经历');
      mAdd.addEventListener('click', () => {
        if (!mEvt.value.trim()) return;
        refresh({ op: 'add_memory', event: mEvt.value.trim(), keywords: mKw.value.trim(), scar: mScar.value.trim() });
      });
      const mRow = h('div', { class: 'st-edit-row' });
      mRow.append(mEvt, mKw, mScar);
      memBox.append(mRow, mAdd);
      right.append(memBox);

      const axBox = h('div', { style: 'margin-top:10px;border-top:1px solid rgba(148,163,184,0.14);padding-top:8px' });
      axBox.append(h('div', { style: 'font-size:0.74rem;color:#93c5fd;margin-bottom:4px' }, '＋ 自定义扩展轴（零改引擎代码）'));
      const axKey = h('input', { class: 'st-input', placeholder: '键名(如 sanity)' });
      const axLbl = h('input', { class: 'st-input', placeholder: '显示名(如 理智)' });
      const axLayer = h('select', { class: 'st-select' });
      ['L0', 'L1', 'L2', 'L3'].forEach((lv) => axLayer.append(h('option', { value: lv }, lv)));
      axLayer.value = 'L1';
      const axBtn = h('button', { type: 'button', class: 'st-btn' }, '新增轴');
      axBtn.addEventListener('click', () => {
        if (!axKey.value.trim()) return;
        refresh({
          op: 'add_custom_axis', scope: 'actor', key: axKey.value.trim(),
          label: axLbl.value.trim() || axKey.value.trim(), layer: axLayer.value, value: 70,
        });
      });
      const axRow = h('div', { class: 'st-edit-row' });
      axRow.append(axKey, axLbl, axLayer);
      axBox.append(axRow, axBtn);
      right.append(axBox);

      const capBox = h('div', { style: 'margin-top:10px;border-top:1px solid rgba(148,163,184,0.14);padding-top:8px' });
      capBox.append(h('div', { style: 'font-size:0.74rem;color:#93c5fd;margin-bottom:4px' }, '跨 AU 灵魂胶囊（p1.oc_core_capsule.v1）'));
      const capJson = h('textarea', {
        class: 'st-textarea', rows: '2', style: 'width:100%;margin-bottom:6px',
        placeholder: '点「导出胶囊」生成灵魂 JSON，或粘贴胶囊 JSON 一键导入为 AU 新角色…',
      });
      if (extraOut?.capsule) capJson.value = JSON.stringify(extraOut.capsule, null, 2);
      const capRow = h('div', { class: 'st-row', style: 'margin-bottom:0' });
      const bExp = h('button', { type: 'button', class: 'st-btn' }, '导出胶囊');
      bExp.addEventListener('click', () => refresh({ op: 'export_capsule' }));
      const bImp = h('button', { type: 'button', class: 'st-btn primary' }, '导入为 AU 新角色');
      bImp.addEventListener('click', () => {
        try {
          const parsed = JSON.parse(capJson.value || '{}');
          refresh({ op: 'import_capsule', capsule: parsed });
        } catch {
          capJson.value = 'JSON 格式不正确，请粘贴有效的 p1.oc_core_capsule.v1 对象。';
        }
      });
      capRow.append(bExp, bImp);
      capBox.append(capJson, capRow);
      right.append(capBox);
    }
    if (snap?.dualLens) {
      const god = snap.dualLens.godOnly;
      right.append(h('pre', { class: 'st-pre', style: 'margin-top:8px' },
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
    if (cur) {
      left.append(renderStockGrid(cur.stocks));
      const swRow = h('div', { class: 'st-row', style: 'margin-top:8px' });
      const ss = cur.selfSwitches || {};
      swRow.append(h('span', { style: 'font-size:0.72rem;color:#94a3b8' }, '独立开关（点击切换）：'));
      ['A', 'B', 'C', 'D'].forEach((lt) => {
        const bSw = h('button', {
          type: 'button',
          class: `st-btn${ss[lt] ? ' primary' : ''}`,
          style: 'padding:2px 8px;font-size:0.7rem',
        }, `${lt}:${ss[lt] ? 'ON' : 'OFF'}`);
        bSw.addEventListener('click', () => refresh({ op: 'toggle_self_switch', letter: lt }));
        swRow.append(bSw);
      });
      left.append(swRow);

      // Scene topology exits (target scene, travel ticks, optional lock switch)
      const exBox = h('div', { style: 'margin-top:10px;border-top:1px solid rgba(148,163,184,0.14);padding-top:8px' });
      exBox.append(h('div', { style: 'font-size:0.74rem;color:#93c5fd;margin-bottom:4px' }, '场景连通路径（耗时拍数 / 封锁开关）'));
      const others = (snap?.scenes || []).filter((s) => s.id !== cur.id);
      if (others.length > 0) {
        const toSel = h('select', { class: 'st-select' });
        others.forEach((o) => toSel.append(h('option', { value: o.id }, o.name)));
        const costIn = h('input', { class: 'st-input', type: 'number', value: '1', min: '1', max: '20', title: '耗时拍数' });
        const lockIn = h('input', { class: 'st-input', placeholder: '如 A 或 gate_key' });
        const addEx = h('button', { type: 'button', class: 'st-btn' }, '连接路径');
        addEx.addEventListener('click', () => {
          refresh({
            op: 'upsert_scene_exit', fromSceneId: cur.id, toSceneId: toSel.value,
            costTicks: Number(costIn.value) || 1, lockSwitch: lockIn.value.trim(), bidirectional: true,
          });
        });
        const exLbl = (txt, ctrl) => { const w = h('label', { class: 'st-form-lbl' }, txt); w.append(ctrl); return w; };
        const exRow = h('div', { class: 'st-edit-row' });
        exRow.append(exLbl('目标场景', toSel), exLbl('耗时拍数', costIn), exLbl('封锁开关(可选)', lockIn));
        exBox.append(exRow, addEx);
      } else {
        exBox.append(h('div', { style: 'font-size:0.72rem;color:#94a3b8;margin-bottom:4px' }, '再新建一个场景即可连接双向路径。'));
      }
      if ((cur.exits || []).length > 0) {
        cur.exits.forEach((ex) => {
          const line = h('div', { class: 'st-beat', style: 'margin-top:6px;display:flex;justify-content:space-between;align-items:center;gap:6px' });
          const lockTxt = ex.lockSwitch ? ` · 封锁=${ex.lockSwitch}` : '';
          line.append(h('span', {}, `↔ ${ex.label || ex.toSceneId} · 耗时 ${ex.costTicks || 1} 拍${lockTxt}`));
          const btnGrp = h('div', { class: 'st-row', style: 'margin-bottom:0' });
          const goEx = h('button', { type: 'button', class: 'st-btn primary', style: 'padding:2px 8px;font-size:0.7rem' }, '前往');
          goEx.addEventListener('click', () => {
            refresh({ op: 'travel_exit', fromSceneId: cur.id, toSceneId: ex.toSceneId });
          });
          const rmEx = h('button', { type: 'button', class: 'st-mini-btn' }, '断开');
          rmEx.addEventListener('click', () => refresh({ op: 'remove_scene_exit', fromSceneId: cur.id, toSceneId: ex.toSceneId }));
          btnGrp.append(goEx, rmEx);
          line.append(btnGrp);
          exBox.append(line);
        });
      }
      left.append(exBox);

      // Multi-scene background clock overview (all scenes evolve together)
      const allScenes = snap?.scenes || [];
      if (allScenes.length > 0) {
        const ovBox = h('div', { style: 'margin-top:10px;border-top:1px solid rgba(148,163,184,0.14);padding-top:8px' });
        ovBox.append(h('div', { style: 'font-size:0.74rem;color:#93c5fd;margin-bottom:4px' }, `全图后台时钟总览（t=${snap?.tick || 0}）`));
        allScenes.forEach((sc) => {
          const isCur = sc.id === cur.id;
          const r = Math.round(sc.stocks?.rumor?.value ?? 0);
          const a = Math.round(sc.stocks?.alertLevel?.value ?? 0);
          const hVal = Math.round(sc.stocks?.heat?.value ?? 0);
          const trCnt = (sc.traces || []).length;
          const occCnt = (sc.occupants || []).length;
          const rowLine = h('div', {
            class: 'st-scene-ov-row' + (isCur ? ' is-cur' : ''),
          });
          rowLine.append(
            h('span', { class: 'st-scene-ov-name' }, `${isCur ? '● ' : '○ '}${sc.name}`),
            h('span', { class: 'st-scene-ov-meta' }, `温${hVal} 谣${r} 警${a} · 痕${trCnt} · 人${occCnt}`),
          );
          if (!isCur) {
            rowLine.addEventListener('click', () => refresh({ op: 'select_focus', sceneId: sc.id }));
            rowLine.title = `切换到场景：${sc.name}`;
          }
          ovBox.append(rowLine);
        });
        left.append(ovBox);
      }
    }

    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, '场景痕迹与新鲜度衰变（可直接增删）'));
    const trText = h('input', { class: 'st-input', placeholder: '痕迹描述（如：窗台沾湿的蜡封）' });
    const trKind = h('input', { class: 'st-input', placeholder: '类型(scuff/note)' });
    const trKw = h('input', { class: 'st-input', placeholder: '触发词(逗号)' });
    const trDec = h('input', { class: 'st-input', type: 'number', value: '5', min: '1', max: '25', title: '每拍衰变速度' });
    const trAdd = h('button', { type: 'button', class: 'st-btn primary' }, '＋ 留下痕迹');
    trAdd.addEventListener('click', () => {
      if (!trText.value.trim()) return;
      refresh({
        op: 'add_trace', text: trText.value.trim(), kind: trKind.value.trim() || 'residue',
        keywords: trKw.value.trim(), decayPerTick: Number(trDec.value) || 5,
      });
    });
    const trLbl = (txt, ctrl) => { const w = h('label', { class: 'st-form-lbl' }, txt); w.append(ctrl); return w; };
    const trRow = h('div', { class: 'st-edit-row' });
    trRow.append(trLbl('痕迹描述', trText), trLbl('类型', trKind), trLbl('触发词', trKw), trLbl('每拍衰变', trDec));
    right.append(trRow, h('div', { class: 'st-row' }, ''));
    right.lastChild.append(trAdd);

    if (cur?.traces?.length) {
      cur.traces.slice(-8).reverse().forEach((tr) => {
        const card = h('div', { class: 'st-beat' });
        const head = h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' });
        head.append(h('span', {}, `[${tr.kind}] ${tr.text} · 新鲜度=${Math.round(tr.freshness)}（发现阈=${tr.discoverThreshold}）`));
        const del = h('button', { type: 'button', class: 'st-mini-btn' }, '删除');
        del.addEventListener('click', () => refresh({ op: 'remove_trace', traceId: tr.id }));
        head.append(del);
        const bar = h('div', { class: 'st-trace-bar' });
        bar.append(h('div', {
          class: `st-trace-fill${tr.freshness < tr.discoverThreshold ? ' stale' : ''}`,
          style: `width:${Math.max(0, Math.min(100, Math.round(tr.freshness)))}%`,
        }));
        card.append(head, bar);
        right.append(card);
      });
    } else {
      right.append(h('div', { class: 'st-beat' }, '暂无痕迹；在上方添加或在角色室互动后会自动按拍衰变。'));
    }
    wrap.append(left, right);
    return wrap;
  }

  function renderEventSection() {
    const wrap = h('div', { class: 'st-grid-2' });
    const left = h('div', { class: 'st-card' });
    left.append(h('h3', {}, 'RM 升级事件 VM（可视化增删事件页 / 零 eval）'));
    const runBtn = h('button', { type: 'button', class: 'st-btn primary' }, '执行当前命中事件页');
    runBtn.addEventListener('click', () => refresh({ op: 'run_vm' }));
    left.append(h('div', { class: 'st-row' }, ''));
    left.lastChild.append(runBtn, h('span', { class: 'st-pill' },
      `校验=${snap?.lint?.ok ? 'PASS' : 'ERR'} (${snap?.lint?.issueCount || 0})`));
    (snap?.vmMatch?.evaluated || []).forEach((ev) => {
      const hit = snap.vmMatch.winner?.id === ev.id;
      const fullPg = (snap?.pages || []).find((p) => p.id === ev.id);
      const box = h('div', { class: `st-beat${hit ? ' high' : ''}` });
      const top = h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' });
      top.append(h('span', {}, `P${ev.priority} · ${ev.label} [${ev.trigger}] · ${ev.ok ? (hit ? '命中执行' : '条件满足') : '未满足'}`));
      const del = h('button', { type: 'button', class: 'st-mini-btn' }, '删除');
      del.addEventListener('click', () => refresh({ op: 'delete_page', id: ev.id }));
      top.append(del);
      box.append(top);
      const condObj = fullPg?.condition || {};
      const condTag = condObj.all ? `all(${condObj.all.length})` : (condObj.any ? `any(${condObj.any.length})` : (condObj.not ? 'not(...)' : (condObj.stockCmp ? `${condObj.stockCmp.scope}.${condObj.stockCmp.key}${condObj.stockCmp.op}${condObj.stockCmp.value}` : '无条件')));
      const cmdList = fullPg?.commands || [];
      box.append(h('div', { style: 'font-size:0.7rem;color:#94a3b8;margin-top:3px' }, `条件=${condTag} · 指令数=${cmdList.length}`));
      cmdList.forEach((cmd, idx) => {
        const cr = h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:0.7rem;color:#cbd5e1;margin-top:2px' });
        const desc = cmd.op === 'launch_gamelet' ? `博弈(${cmd.gameletType})`
          : (cmd.op === 'pulse_stock' ? `存量(${cmd.key}${cmd.delta >= 0 ? '+' : ''}${cmd.delta})`
            : (cmd.op === 'set_switch' ? `开关(${cmd.key}=${cmd.value})`
              : (cmd.op === 'add_trace' ? `痕迹(${cmd.text})` : cmd.op)));
        cr.append(h('span', {}, `  ${idx + 1}. ${desc}`));
        const rmb = h('button', { type: 'button', class: 'st-mini-btn' }, '×');
        rmb.addEventListener('click', () => refresh({ op: 'remove_page_cmd', id: ev.id, index: idx }));
        cr.append(rmb);
        box.append(cr);
      });
      const addCr = h('div', { class: 'st-row', style: 'margin-top:5px;margin-bottom:0' });
      const acSel = h('select', { class: 'st-select', style: 'font-size:0.7rem;padding:2px 4px' });
      [['set_switch', '+开关'], ['pulse_stock', '+张力(+10)'], ['add_trace', '+痕迹'], ['launch_gamelet', '+博弈']].forEach(([v, l]) => {
        acSel.append(h('option', { value: v }, l));
      });
      const acArg = h('input', { class: 'st-input', placeholder: '开关名/痕迹/博弈类型', style: 'font-size:0.7rem;padding:2px 6px;width:130px' });
      const acBtn = h('button', { type: 'button', class: 'st-btn', style: 'font-size:0.7rem;padding:2px 8px' }, '追加指令');
      acBtn.addEventListener('click', () => {
        const arg = acArg.value.trim();
        const body = { op: 'append_page_cmd', id: ev.id, cmdOp: acSel.value };
        if (acSel.value === 'set_switch') body.cmdKey = arg || 'flag_on';
        else if (acSel.value === 'pulse_stock') { body.cmdKey = arg || 'arousal'; body.cmdDelta = 10; }
        else if (acSel.value === 'add_trace') body.cmdText = arg || `${ev.label}留痕`;
        else if (acSel.value === 'launch_gamelet') body.gameletType = arg || 'beat_tension';
        refresh(body);
      });
      addCr.append(acSel, acArg, acBtn);
      box.append(addCr);
      left.append(box);
    });

    const right = h('div', { class: 'st-card' });
    right.append(h('h3', {}, '＋ 新增/更新事件页 & VM 执行轨迹'));
    const pgLabel = h('input', { class: 'st-input', placeholder: '事件页名称（如：警戒拉响）' });
    const pgPri = h('input', { class: 'st-input', type: 'number', value: '50', placeholder: '优先级', title: '优先级（数值越大越优先）' });
    const pgTrig = h('select', { class: 'st-select' });
    [['autorun', '自动抢占(autorun)'], ['parallel', '并行(parallel)'], ['action', '交互(action)'], ['touch', '触碰(touch)']].forEach(([v, l]) => {
      pgTrig.append(h('option', { value: v }, l));
    });
    const cScope = h('select', { class: 'st-select' });
    [['actor', '角色存量'], ['scene', '场景存量']].forEach(([v, l]) => cScope.append(h('option', { value: v }, l)));
    const cKey = h('input', { class: 'st-input', placeholder: '存量键(arousal/rumor)', value: 'arousal' });
    const cVal = h('input', { class: 'st-input', type: 'number', value: '50', placeholder: '阈值', title: '触发阈值' });
    const cMode = h('select', { class: 'st-select' });
    [['all', '全部满足(all)'], ['any', '任一满足(any)'], ['not', '取反(not)']].forEach(([v, l]) => cMode.append(h('option', { value: v }, l)));
    const cKey2 = h('input', { class: 'st-input', placeholder: '如 rumor' });
    const cVal2 = h('input', { class: 'st-input', type: 'number', value: '', placeholder: '阈值2' });
    const cmdOp = h('select', { class: 'st-select' });
    [['launch_gamelet', '弹出博弈台'], ['pulse_stock', '增减存量'], ['set_switch', '置位开关'], ['add_trace', '写入痕迹']].forEach(([v, l]) => {
      cmdOp.append(h('option', { value: v }, l));
    });
    const cmdArg = h('input', { class: 'st-input', placeholder: '博弈类型/开关名/痕迹词', value: 'beat_tension' });
    const cmdDelta = h('input', { class: 'st-input', type: 'number', value: '12', placeholder: '变化量', title: 'pulse_stock 变化量' });
    const savePg = h('button', { type: 'button', class: 'st-btn primary' }, '保存事件页并立即校验');
    savePg.addEventListener('click', () => {
      if (!pgLabel.value.trim()) return;
      const condItems = [];
      if (cKey.value.trim() && cVal.value !== '') {
        condItems.push({ scope: cScope.value, key: cKey.value.trim(), op: '>=', value: Number(cVal.value) || 0 });
      }
      if (cKey2.value.trim() && cVal2.value !== '') {
        condItems.push({ scope: cScope.value === 'scene' ? 'actor' : 'scene', key: cKey2.value.trim(), op: '>=', value: Number(cVal2.value) || 0 });
      }
      const body = {
        op: 'upsert_page',
        label: pgLabel.value.trim(),
        priority: Number(pgPri.value) || 30,
        trigger: pgTrig.value,
        condMode: cMode.value,
        condItems,
        condScope: cScope.value,
        condKey: cKey.value.trim(),
        condOp: '>=',
        condVal: Number(cVal.value) || 0,
        cmdOp: cmdOp.value,
      };
      if (cmdOp.value === 'launch_gamelet') body.gameletType = cmdArg.value.trim() || 'beat_tension';
      else if (cmdOp.value === 'set_switch') body.cmdKey = cmdArg.value.trim() || 'event_flag';
      else if (cmdOp.value === 'add_trace') body.cmdText = cmdArg.value.trim() || pgLabel.value.trim();
      else if (cmdOp.value === 'pulse_stock') {
        body.cmdKey = cKey.value.trim() || 'arousal';
        body.cmdDelta = Number(cmdDelta.value) || 12;
      }
      refresh(body);
    });
    const lblWrap = (txt, ctrl) => { const w = h('label', { class: 'st-form-lbl' }, txt); w.append(ctrl); return w; };
    const r1 = h('div', { class: 'st-edit-row' });
    r1.append(lblWrap('事件页名称', pgLabel), lblWrap('优先级', pgPri), lblWrap('触发模式', pgTrig));
    const r2 = h('div', { class: 'st-edit-row' });
    r2.append(lblWrap('条件作用域', cScope), lblWrap('存量键1', cKey), lblWrap('阈值1(>=)', cVal));
    const r2b = h('div', { class: 'st-edit-row' });
    r2b.append(lblWrap('条件组合', cMode), lblWrap('可选键2(反域)', cKey2), lblWrap('阈值2(>=)', cVal2));
    const r3 = h('div', { class: 'st-edit-row' });
    r3.append(lblWrap('指令动作', cmdOp), lblWrap('参数(类型/开关/痕迹)', cmdArg), lblWrap('增减值', cmdDelta));
    right.append(r1, r2, r2b, r3, h('div', { class: 'st-row' }, ''));
    right.lastChild.append(savePg);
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
        const card = h('div', { class: `st-beat${b.severity >= 80 ? ' high' : ''}` });
        card.append(h('div', {}, `${b.title} — ${b.detail}`));
        const row = h('div', { class: 'st-row', style: 'margin-top:5px;margin-bottom:0' });
        const stageBtn = h('button', { type: 'button', class: 'st-btn primary' }, '演这一幕');
        stageBtn.addEventListener('click', () => {
          const seedAction = `切入张力瞬间：${b.title}（${b.detail}）`;
          const recommended = b.kind === 'ambivalent_bond' ? 'wits_duel'
            : (b.kind === 'scene_pressure' ? 'progress_clocks' : 'beat_tension');
          stPost({ op: 'launch_gamelet', type: recommended }).then((d) => {
            snap = d;
            switchSection('play');
            const inp = document.getElementById('rp-free-input') || document.querySelector('#rp-mainline-panel textarea');
            if (inp) {
              inp.value = seedAction;
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.focus();
            }
            renderGameletModal();
          }).catch(() => switchSection('play'));
        });
        row.append(stageBtn);
        card.append(row);
        c1.append(card);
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
    (snap?.inFlight || []).slice(0, 5).forEach((sig) => {
      const box = h('div', { class: 'st-beat' });
      const amtFmt = Math.round(Number(sig.amount || 0) * 10) / 10;
      const fromShort = String(sig.from || '').split('.')[1] || sig.from;
      const toShort = String(sig.to || '').split('.')[1] || sig.to;
      box.append(h('div', {}, `${fromShort} → ${toShort} (${sig.channel}) · Δ${amtFmt >= 0 ? '+' : ''}${amtFmt} · ETA=${sig.etaTicks}拍`));
      const row = h('div', { class: 'st-row', style: 'margin-top:4px;margin-bottom:0' });
      [['drop', '拦截'], ['accelerate', '加速'], ['dampen', '削弱']].forEach(([act, lbl]) => {
        const b = h('button', { type: 'button', class: 'st-btn' }, lbl);
        b.addEventListener('click', () => refresh({
          op: 'intercept_signal', scope: sig.scope || 'scene', signalId: sig.id, action: act, fidelityScale: 0.5,
        }));
        row.append(b);
      });
      box.append(row);
      c2.append(box);
    });
    if (extraOut?.why) {
      c2.append(h('div', { style: 'font-size:0.7rem;color:#93c5fd;margin-top:6px' }, '因果溯源（Why?）'));
      c2.append(h('pre', { class: 'st-pre' }, (extraOut.why.summaryLines || []).join('\n') || '暂无变更记录'));
    }
    if (extraOut?.scrub) {
      c2.append(h('div', { style: 'font-size:0.7rem;color:#93c5fd;margin-top:6px' }, `历史快照 t=${extraOut.scrub.tick}`));
      c2.append(h('pre', { class: 'st-pre' }, JSON.stringify(extraOut.scrub.snapshot, null, 2)));
    }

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
    right.append(h('h3', {}, '当前氛围诊断 & AU 平行世界管理'));
    right.append(h('div', { class: 'st-beat' }, snap?.vibe?.summary || '待加载'));
    const auName = h('input', { class: 'st-input', placeholder: 'AU 分叉名（如：原著线 / 改命线）', style: 'flex:1 1 180px' });
    const auSave = h('button', { type: 'button', class: 'st-btn primary' }, '保存为 AU 分叉');
    auSave.addEventListener('click', () => {
      refresh({ op: 'save_au_branch', label: auName.value.trim() || `AU_${(snap?.auBranches?.length || 0) + 1}` });
    });
    const auRow = h('div', { class: 'st-row', style: 'margin-top:8px' });
    auRow.append(auName, auSave);
    right.append(auRow);
    if (snap?.auBranches?.length) {
      snap.auBranches.forEach((br) => {
        const box = h('div', { class: 'st-beat' });
        const line = h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' });
        line.append(h('span', {}, `${br.label} · t=${br.tick} · 角色${br.actorCount} / 场景${br.sceneCount}`));
        const ctrls = h('div', { class: 'st-row', style: 'margin-bottom:0' });
        const bLoad = h('button', { type: 'button', class: 'st-btn' }, '切入');
        bLoad.addEventListener('click', () => refresh({ op: 'load_au_branch', id: br.id }));
        const bDel = h('button', { type: 'button', class: 'st-mini-btn' }, '删除');
        bDel.addEventListener('click', () => refresh({ op: 'delete_au_branch', id: br.id }));
        ctrls.append(bLoad, bDel);
        line.append(ctrls);
        box.append(line);
        right.append(box);
      });
    }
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
    const box = h('div', {
      class: `st-gamelet-modal${modalDock === 'right' ? ' dock-right' : ''}`,
      id: 'st-gamelet-modal',
    });
    const head = h('div', { class: 'st-row', style: 'justify-content:space-between' });
    head.append(h('strong', { style: 'font-size:0.86rem;color:#93c5fd' }, `非二分博弈台 · ${g.title}`));
    const ctrl = h('div', { class: 'st-row', style: 'margin-bottom:0' });
    const dockBtn = h('button', { type: 'button', class: 'st-btn' }, modalDock === 'right' ? '置底' : '靠右上');
    dockBtn.addEventListener('click', () => {
      modalDock = modalDock === 'right' ? 'bottom' : 'right';
      renderGameletModal();
    });
    const closeBtn = h('button', { type: 'button', class: 'st-btn' }, '收起');
    closeBtn.addEventListener('click', () => { modalOpen = false; modalHost.replaceChildren(); });
    ctrl.append(dockBtn, closeBtn);
    head.append(ctrl);

    const switchRow = h('div', { class: 'st-row' });
    [
      ['progress_clocks', '多钟竞速'],
      ['wits_duel', '心理暗出'],
      ['beat_tension', '张力四曲线'],
      ['tactical_duel', '战术对峙'],
    ].forEach(([t, l]) => {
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
    } else if (g.type === 'tactical_duel' && g.duel) {
      const d = g.duel;
      box.append(h('div', { class: 'st-pill', style: 'margin-bottom:6px' },
        `HP ${d.player.hp}/${d.player.maxHp} ⊥ 敌 ${d.enemy.hp}/${d.enemy.maxHp} · 专注${d.player.focus} · 意图=${d.enemy.intent}`));
      const mr = h('div', { class: 'st-row' });
      [['STRIKE', '进攻'], ['GUARD', '稳守'], ['INTERRUPT', '打断']].forEach(([mv, lbl]) => {
        const b = h('button', { type: 'button', class: 'st-btn' }, lbl);
        b.addEventListener('click', () => refresh({ op: 'step_gamelet', action: mv }));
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
