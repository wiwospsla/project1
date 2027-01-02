// studio_shell_panels.js - Full zero-cut feature panels & contextual inspector renderers for studio_shell.js.
// Keeps studio_shell.js compact while connecting EVERY single live backend engine with zero dead stubs:
//   chatBubbles (群聊气泡体) | letterDossier (档案与密信卡) | dice_check (非二分掷骰) |
//   export/import_project_bundle (工程全包) | /api/assets/audit (资产体检) | pluginSlotsMeta (7类插件槽) |
//   upsert_scene_exit / remove_scene_exit / travel_exit (道路) | upsert_page (规矩 all/any/not+指令) |
//   add_flow_slot (牵线延迟保真) | solo_interact (6种单独陪玩) | AU branches + Cross-AU capsule.

import { renderStylePackPanel } from './style_pack_panel.js';

export const el = (tag, attrs = {}, text = null) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (v !== null && v !== undefined) n.setAttribute(k, String(v));
  }
  if (text != null) n.textContent = String(text);
  return n;
};

export const mkField = (lbl, ctrl) => {
  const w = el('label', { class: 'ss-field' }, lbl);
  w.append(ctrl);
  return w;
};

const FORM_OPTS = [
  ['dialogue', '纯对话'], ['cutscene', '过场图'], ['explore', '自由探索'],
  ['progress_clocks', '多钟竞速'], ['wits_duel', '心理暗出'], ['beat_tension', '分寸拉扯'],
  ['tactical_duel', '战术对峙'], ['montage', '快切'], ['summary', '摘要'],
];
const TRIG_OPTS = [['autorun', '一满足就插话'], ['parallel', '后台盯着'], ['action', '点它触发'], ['touch', '走近触发']];

export function renderExtendedCenterPanel(cat, st, ctx) {
  const { runOp, store, getAssetAudit, setAssetAudit, getLastDice, setLastDice, audio } = ctx;
  const snap = st.snap;
  if (!snap) return null;
  const panel = el('div', { class: 'ss-panel' });
  const head = el('div', { class: 'ss-panel-head' });

  if (cat === 'ego') {
    const ego = snap.ego || { planes: {}, nodes: {}, edges: {}, signalLog: [], lastAudit: null };
    const aud = ego.lastAudit || {
      nodeCount: 0, edgeCount: 0, planeCount: 0, healthScore: 0,
      brokenEdges: [], orphanNodes: [], draftNodes: [], draftEdges: [], deadPlanes: [], recommendations: [],
    };
    head.append(el('strong', {}, `外置 Ego 连接框架 · 健康 ${aud.healthScore}（点${aud.nodeCount}/线${aud.edgeCount}/面${aud.planeCount}）`));
    const headBtns = el('div', { class: 'ss-row' });
    const bSync = el('button', { type: 'button', class: 'ss-btn', id: 'ss-ego-sync' }, '重新同步');
    bSync.addEventListener('click', () => runOp({ op: 'ego_sync' }));
    const bConfirmAll = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-ego-confirm-all' }, '确认全部草案');
    bConfirmAll.addEventListener('click', () => runOp({ op: 'ego_confirm_all' }));
    const bStep = el('button', { type: 'button', class: 'ss-btn warn', id: 'ss-ego-step' }, '推进 1 拍');
    bStep.addEventListener('click', () => runOp({ op: 'ego_step', ticks: 1, eventText: '手动步进检视' }));
    headBtns.append(bSync, bConfirmAll, bStep);
    head.append(headBtns);
    panel.append(head);

    // 1) Interactive SVG topology map FIRST (planes -> nodes -> directed edges)
    const svgNS = 'http://www.w3.org/2000/svg';
    const mkSvg = (t, a = {}, tx = null) => {
      const n = document.createElementNS(svgNS, t);
      for (const [k, v] of Object.entries(a)) n.setAttribute(k, String(v));
      if (tx != null) n.textContent = String(tx);
      return n;
    };
    const planeList = Object.values(ego.planes || {});
    const allNodes = Object.values(ego.nodes || {});
    const edgeList = Object.values(ego.edges || {});
    const svgW = 720;
    const svgH = Math.max(200, planeList.length * 36 + 18);
    const svg = mkSvg('svg', {
      viewBox: `0 0 ${svgW} ${svgH}`,
      class: 'ego-svg',
    });
    const defs = mkSvg('defs');
    [['arrow-blue', 'var(--p1-pine, #24554a)'], ['arrow-green', 'var(--p1-ok-ink, #1e4d42)'], ['arrow-amber', 'var(--p1-gold-bright, #b88446)'], ['arrow-red', 'var(--p1-err-ink, #842919)']].forEach(([id, col]) => {
      const m = mkSvg('marker', {
        id, viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '5', markerHeight: '5', orient: 'auto-start-reverse',
      });
      m.append(mkSvg('path', { d: 'M0,0 L8,4 L0,8 z', fill: col }));
      defs.append(m);
    });
    svg.append(defs);
    const posMap = {};
    planeList.forEach((pl, pi) => {
      const y = 22 + pi * 36;
      svg.append(mkSvg('rect', {
        x: 6, y: y - 14, width: svgW - 12, height: 30, rx: 5,
        class: 'ego-plane-rect',
      }));
      svg.append(mkSvg('text', {
        x: 14, y: y + 4, class: 'ego-plane-label',
      }, pl.label.slice(0, 10)));
      const pNodes = allNodes.filter((n) => n.planeId === pl.id).slice(0, 8);
      const span = svgW - 180;
      pNodes.forEach((nd, ni) => {
        const x = 148 + (pNodes.length > 1 ? (span * ni) / (pNodes.length - 1) : span * 0.5);
        posMap[nd.id] = { x, y };
      });
    });
    edgeList.forEach((e) => {
      const a = posMap[e.from];
      const b = posMap[e.to];
      if (!a || !b) return;
      const stroke = e.status === 'broken' ? 'var(--p1-err-ink, #842919)'
        : (e.status === 'draft' ? 'var(--p1-gold-bright, #b88446)'
          : (!e.enabled ? 'var(--p1-rule-strong, #beb39d)' : (e.fireCount > 0 ? 'var(--p1-ok-ink, #1e4d42)' : 'var(--p1-pine, #24554a)')));
      const markerId = e.status === 'broken' ? 'arrow-red'
        : (e.status === 'draft' ? 'arrow-amber' : (e.fireCount > 0 ? 'arrow-green' : 'arrow-blue'));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2 + (a.y === b.y ? -14 : 0);
      const pathEl = mkSvg('path', {
        d: `M${a.x},${a.y} Q${mx},${my} ${b.x},${b.y}`,
        fill: 'none', stroke, 'stroke-width': e.fireCount > 0 ? 1.8 : 1.15,
        'stroke-dasharray': e.status === 'draft' ? '3,2' : '',
        opacity: e.enabled ? 0.85 : 0.45,
        'marker-end': `url(#${markerId})`,
        style: 'cursor:pointer',
      });
      pathEl.append(mkSvg('title', {}, `${e.label} (w=${e.weight}, d=${e.delayTicks}, 触${e.fireCount || 0})`));
      pathEl.addEventListener('click', () => store.setSelected('ego_edge', e.id));
      svg.append(pathEl);
    });
    allNodes.forEach((nd) => {
      const pt = posMap[nd.id];
      if (!pt) return;
      const isSel = st.selected?.kind === 'ego_node' && st.selected?.id === nd.id;
      const fill = nd.status === 'draft' ? 'var(--p1-gold-bright, #b88446)' : (nd.status === 'disabled' ? 'var(--p1-ink-muted, #5a5243)' : 'var(--p1-pine, #24554a)');
      const g = mkSvg('g', { style: 'cursor:pointer' });
      g.append(mkSvg('title', {}, `${nd.label} = ${nd.value} [${nd.status}]`));
      g.append(mkSvg('circle', {
        cx: pt.x, cy: pt.y, r: isSel ? 7 : 5.2, fill,
        stroke: isSel ? 'var(--p1-focus, #b36b22)' : 'var(--p1-surface, #fffdf8)', 'stroke-width': isSel ? 2.2 : 1.4,
      }));
      g.append(mkSvg('text', {
        x: pt.x, y: pt.y + 12, class: `ego-node-label${isSel ? ' is-selected' : ''}`,
      }, nd.label.replace(/^[^:]+:/, '').slice(0, 7)));
      g.addEventListener('click', () => store.setSelected('ego_node', nd.id));
      svg.append(g);
    });
    panel.append(svg);

    // 2) Audit notes (compact)
    if ((aud.recommendations || []).length) {
      aud.recommendations.forEach((rec) => {
        panel.append(el('div', { class: 'ss-note high' }, `待完善：${rec}`));
      });
    } else {
      panel.append(el('div', { class: 'ss-note' }, '结构体检干净：无断链、无孤立点、无未确认草案。'));
    }

    // 3) Planes overview
    const planeGrid = el('div', { class: 'ss-grid', style: 'margin-bottom:8px' });
    planeList.forEach((pl) => {
      const pNodes = allNodes.filter((n) => n.planeId === pl.id);
      const pEdges = edgeList.filter((e) => e.planeId === pl.id && e.enabled);
      const card = el('div', { class: 'ss-card', style: 'cursor:default' });
      const hd = el('div', { class: 'ss-card-head' });
      hd.append(el('strong', {}, pl.label), el('span', { class: 'ss-pill' }, `${pNodes.length}点/${pEdges.length}线`));
      card.append(hd, el('div', { class: 'ss-author-muted', style: 'font-size:0.72rem' }, pl.note || ''));
      planeGrid.append(card);
    });
    panel.append(planeGrid);

    // 3) Add custom Point (Node) or Line (Edge)
    const nodeRow = el('div', { class: 'ss-row', style: 'margin-bottom:6px' });
    const nLbl = el('input', { class: 'ss-input', placeholder: '新增点（如：行会税负/谣言源头）', style: 'flex:1' });
    const nPlane = el('select', { class: 'ss-select' });
    planeList.forEach((pl) => nPlane.append(el('option', { value: pl.id }, pl.label)));
    const nAdd = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 加点');
    nAdd.addEventListener('click', () => {
      if (!nLbl.value.trim()) return;
      runOp({ op: 'ego_upsert_node', label: nLbl.value.trim(), planeId: nPlane.value, kind: 'custom', status: 'draft', value: 40 });
    });
    nodeRow.append(nLbl, nPlane, nAdd);
    panel.append(nodeRow);

    const edgeRow = el('div', { class: 'ss-row', style: 'margin-bottom:8px' });
    const eFrom = el('select', { class: 'ss-select', style: 'max-width:160px' });
    const eTo = el('select', { class: 'ss-select', style: 'max-width:160px' });
    allNodes.forEach((n) => {
      eFrom.append(el('option', { value: n.id }, n.label));
      eTo.append(el('option', { value: n.id }, n.label));
    });
    const eW = el('input', { class: 'ss-input', type: 'number', step: '0.05', value: '0.25', style: 'width:68px', title: '权重' });
    const eD = el('input', { class: 'ss-input', type: 'number', min: '0', max: '10', value: '0', style: 'width:52px', title: '延迟拍' });
    const eAdd = el('button', { type: 'button', class: 'ss-btn plus' }, '＋ 连线');
    eAdd.addEventListener('click', () => {
      if (!eFrom.value || !eTo.value) return;
      runOp({
        op: 'ego_upsert_edge', from: eFrom.value, to: eTo.value,
        weight: Number(eW.value) || 0.25, delayTicks: Number(eD.value) || 0, status: 'draft',
      });
    });
    edgeRow.append(eFrom, el('span', {}, '→'), eTo, eW, eD, eAdd);
    panel.append(edgeRow);

    // 3) Directed edges table (confirm / disable / delete)
    const statusZh = snap.zhDict?.egoStatus || { draft: '草案', confirmed: '已确认', disabled: '停用', broken: '断链' };
    Object.values(ego.edges || {}).slice(0, 20).forEach((e) => {
      const fName = ego.nodes?.[e.from]?.label || e.from;
      const tName = ego.nodes?.[e.to]?.label || e.to;
      const row = el('div', {
        class: `ss-note${e.status === 'broken' || e.status === 'draft' ? ' high' : ''}`,
        style: 'display:flex;justify-content:space-between;align-items:center;gap:6px',
      });
      row.append(el('span', { style: 'font-size:0.73rem' },
        `[${statusZh[e.status] || e.status}] ${fName} → ${tName}（w=${e.weight} d=${e.delayTicks} 触${e.fireCount || 0}）`));
      const grp = el('div', { class: 'ss-row' });
      if (e.status !== 'confirmed') {
        const okB = el('button', { type: 'button', class: 'ss-btn primary', style: 'padding:1px 6px' }, '确认');
        okB.addEventListener('click', () => runOp({ op: 'ego_confirm', kind: 'edge', id: e.id, status: 'confirmed' }));
        grp.append(okB);
      }
      const tgB = el('button', { type: 'button', class: 'ss-btn', style: 'padding:1px 6px' }, e.enabled ? '停用' : '启用');
      tgB.addEventListener('click', () => runOp({ op: 'ego_confirm', kind: 'edge', id: e.id, status: e.enabled ? 'disabled' : 'confirmed' }));
      const dlB = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:1px 6px' }, '删');
      dlB.addEventListener('click', () => runOp({ op: 'ego_remove', kind: 'edge', id: e.id }));
      grp.append(tgB, dlB);
      row.append(grp);
      panel.append(row);
    });

    // 4) Manual pulse test + recent propagation log
    const pulseRow = el('div', { class: 'ss-row', style: 'margin-top:8px' });
    const pNode = el('select', { class: 'ss-select', style: 'flex:1' });
    allNodes.forEach((n) => pNode.append(el('option', { value: n.id }, `${n.label} (${n.value})`)));
    const pBtn = el('button', { type: 'button', class: 'ss-btn warn', id: 'ss-ego-pulse' }, '发脉冲 +12 测试传播');
    pBtn.addEventListener('click', () => runOp({ op: 'ego_pulse', sourceNodeId: pNode.value, signal: 12 }));
    pulseRow.append(pNode, pBtn);
    panel.append(pulseRow);

    const logs = (ego.signalLog || []).slice(-6).reverse();
    logs.forEach((lg) => {
      const q = lg.queuedForTick != null ? `→ 约第${lg.queuedForTick}拍抵达` : '已落账';
      panel.append(el('div', { class: 'ss-note' },
        `[传导 t=${lg.tick}] ${lg.from} → ${lg.to} (${lg.delta > 0 ? '+' : ''}${lg.delta}) ${q}`));
    });
    return panel;
  }

  function related(label, target) {
    const button = el('button', { type: 'button', class: 'ss-btn', 'data-ss-related': target }, label);
    button.addEventListener('click', () => store.setCat(target));
    return button;
  }
  if (cat === 'chat_view') {
    head.append(el('strong', {}, '消息记录'), related('查看人物档案', 'dossier_view'));
    panel.append(head);
    const list = snap.chatBubbles || [];
    if (!list.length) {
      const empty = el('div', { class: 'ss-next' });
      empty.append(el('p', {}, '还没有消息。为角色记一段经历，或在场景留下一条痕迹，再回来看记录。'),
        related('记录经历或痕迹', 'memories'), related('检查插件', 'plugins'));
      panel.append(empty);
    }
    list.forEach((b) => {
      const card = el('div', { class: `ss-note${b.kind === 'pending' ? ' high' : ''}` });
      card.append(el('strong', { class: 'ss-author-accent', style: 'margin-right:6px' }, `${b.speaker}:`), el('span', {}, b.text));
      panel.append(card);
    });
    return panel;
  }

  if (cat === 'dossier_view') {
    head.append(el('strong', {}, '人物档案与密信'), related('查看消息', 'chat_view'));
    panel.append(head);
    const d = snap.letterDossier;
    if (!d) {
      const empty = el('div', { class: 'ss-next' });
      empty.append(el('p', {}, '还没有档案。先创建或选择一名角色。如果已有角色，请检查档案插件是否启用。'),
        related('选择角色', 'actors'), related('检查插件', 'plugins'));
      panel.append(empty);
      return panel;
    }
    panel.append(
      el('div', { class: 'ss-card', style: 'margin-bottom:8px;cursor:default' }),
    );
    panel.lastChild.append(
      el('strong', { class: 'ss-author-gold', style: 'font-size:0.9rem;display:block' }, d.title),
      el('div', { class: 'ss-author-muted', style: 'font-size:0.74rem;margin-top:3px' }, d.subtitle),
      el('div', { style: 'margin-top:6px' }, `防御习惯：${d.defense}`),
      el('div', { style: 'margin-top:4px' }, `已知：${(d.knows || []).join('、') || '暂无'} ｜ 怀疑：${(d.suspects || []).join('、') || '暂无'}`),
    );
    const memBox = el('div', { class: 'ss-note' }, `经历印记：${(d.memoryLines || []).join('；') || '暂无'}`);
    const trBox = el('div', { class: 'ss-note' }, `场景痕迹：${(d.traceLines || []).join('；') || '暂无'}`);
    panel.append(memBox, trBox);
    return panel;
  }

  if (cat === 'solo_au') {
    const actorId = st.selected?.kind === 'actor' ? st.selected.id : snap.activeActorId;
    const act = (snap.actors || []).find(a => a.id === actorId) || snap.actors?.[0];
    head.append(el('strong', {}, `单独互动 · ${act?.name || '未选角色'}`), related('选择角色', 'actors'));
    panel.append(head);
    const soloRow = el('div', { class: 'ss-row', style: 'margin-bottom:8px' });
    const noteIn = el('input', { class: 'ss-input', placeholder: '可选：对 TA 说一句话或提关键词…', style: 'margin-bottom:6px' });
    (snap.soloCatalog || []).forEach((it) => {
      const b = el('button', { type: 'button', class: 'ss-btn' }, it.label);
      b.addEventListener('click', () => runOp({ op: 'solo_interact', actorId: act?.id, interactionId: it.id, note: noteIn.value.trim() }));
      soloRow.append(b);
    });
    const diceBtn = el('button', { type: 'button', class: 'ss-btn warn', id: 'ss-btn-dice' }, '掷一次非二分检定');
    diceBtn.addEventListener('click', async () => {
      const d = await runOp({ op: 'plugin_run_dice', difficulty: 8, modifier: 1, seed: (snap.tick || 0) + 2 });
      if (d?.actionResult?.diceResult) setLastDice(d.actionResult.diceResult);
    });
    soloRow.append(diceBtn);
    panel.append(noteIn, soloRow);
    const lastDice = getLastDice();
    if (lastDice) {
      panel.append(el('div', { class: 'ss-note high' },
        `掷骰结果：2d6(${lastDice.roll}) + 修正(${lastDice.modifier}) = ${lastDice.total} vs 难度 ${lastDice.difficulty} → ${lastDice.labelZh}`));
    }
    if (act?.relations && Object.keys(act.relations).length > 0) {
      Object.entries(act.relations).forEach(([pid, r]) => {
        panel.append(el('div', { class: 'ss-note' }, `关系[${pid}]：信任 ${r.trust} ⊥ 怨恨 ${r.resentment}（并存不抵消）· 欠账 ${r.debt}`));
      });
    }

    // AU Branch save/load/delete
    const auName = el('input', { class: 'ss-input', placeholder: '给当前状态起个平行线名…', style: 'width:190px' });
    const auSave = el('button', { type: 'button', class: 'ss-btn primary' }, '存为平行世界线');
    auSave.addEventListener('click', () => {
      runOp({ op: 'save_au_branch', label: auName.value.trim() || `平行线${(snap.auBranches?.length || 0) + 1}` });
    });
    const auRow = el('div', { class: 'ss-row', style: 'margin-top:8px' });
    auRow.append(auName, auSave);
    panel.append(auRow);
    (snap.auBranches || []).filter(br => br.kind !== 'world_model').forEach((br) => {
      const line = el('div', { class: 'ss-note', style: 'display:flex;justify-content:space-between;align-items:center' });
      line.append(el('span', {}, `${br.label}（第 ${br.tick} 拍）${br.hasRpFrame ? '含剧情快照' : '仅恢复创作台'}`));
      const grp = el('div', { class: 'ss-row' });
      const ld = el('button', { type: 'button', class: 'ss-btn' }, '切过去');
      ld.addEventListener('click', () => runOp({ op: 'load_au_branch', id: br.id }));
      const dl = el('button', { type: 'button', class: 'ss-btn danger' }, '删');
      dl.addEventListener('click', () => runOp({ op: 'delete_au_branch', id: br.id }));
      grp.append(ld, dl); line.append(grp); panel.append(line);
    });

    // Cross-AU Core Capsule export/import
    const capTa = el('textarea', { class: 'ss-textarea', rows: '2', placeholder: '点「打包角色胶囊」生成灵魂 JSON，或粘贴导入为 AU 新角色…', style: 'margin-top:8px' });
    const capRow = el('div', { class: 'ss-row', style: 'margin-top:5px' });
    const capExp = el('button', { type: 'button', class: 'ss-btn' }, '打包角色胶囊');
    capExp.addEventListener('click', async () => {
      const d = await runOp({ op: 'export_capsule' });
      if (d?.actionResult?.capsule) capTa.value = JSON.stringify(d.actionResult.capsule, null, 2);
    });
    const capImp = el('button', { type: 'button', class: 'ss-btn primary' }, '导入为 AU 新角色');
    capImp.addEventListener('click', () => {
      try { runOp({ op: 'import_capsule', capsule: JSON.parse(capTa.value || '{}') }); }
      catch { store.setNotice('角色胶囊 JSON 格式不正确', 'warn'); }
    });
    capRow.append(capExp, capImp);
    panel.append(capTa, capRow);
    return panel;
  }

  if (cat === 'assets_audit') {
    head.append(el('strong', {}, '资产体检 · 去重审计 · 工程全包导入导出'));
    const btnScan = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-btn-audit' }, '运行孤儿资产体检');
    btnScan.addEventListener('click', async () => {
      const r = await fetch('/api/assets/audit', { cache: 'no-store' });
      const d = await r.json();
      setAssetAudit(d);
      store.setNotice(`体检完成：共 ${d.totalCount} 个文件，引用 ${d.referencedCount} 个，孤儿 ${d.orphanCount} 个`, 'ok');
    });
    const btnPa = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-open-pa' }, '打开素材库与生产助手');
    btnPa.addEventListener('click', () => {
      if (window.p1ProductionAssistant) {
        window.p1ProductionAssistant.open({ tab: 'library', getContext: () => ({ targetType: 'library' }) });
      } else {
        store.setNotice('生产助手模块尚未加载', 'warn');
      }
    });
    head.append(btnScan, btnPa);
    panel.append(head);

    // Local audio BGM file upload rail
    const bgmRow = el('div', { class: 'ss-row', style: 'margin-bottom:8px' });
    const bgmIn = el('input', { class: 'ss-input', placeholder: '输入本地/已上传音频 URL（如 /assets/xxx.mp3）', style: 'flex:1' });
    const bgmPlay = el('button', { type: 'button', class: 'ss-btn' }, '播放 BGM');
    bgmPlay.addEventListener('click', () => audio.setBgmUrl(bgmIn.value.trim(), true));
    const bgmStop = el('button', { type: 'button', class: 'ss-btn' }, '停止 BGM');
    bgmStop.addEventListener('click', () => audio.setBgmUrl('', false));
    bgmRow.append(bgmIn, bgmPlay, bgmStop);
    panel.append(bgmRow);

    // Multi-bus mixer desk
    const mixCard = el('div', { class: 'ss-card', style: 'cursor:default;margin-bottom:8px' });
    mixCard.append(el('strong', {}, '独立音频多总线混音台（Master / BGM / SFX / 环境 · 闪避）'));
    const mixRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;margin-top:6px' });
    const mixStatus = el('div', { class: 'ss-note', style: 'margin-top:6px' });
    const refreshMix = () => {
      const st = audio.getAudioStatus();
      const bs = Object.keys(st.buses)
        .map((k) => `${k}=${st.buses[k].toFixed(2)}${st.busMuted[k] ? '(静音)' : ''}`).join(' ');
      mixStatus.textContent = `ready=${st.ready} ｜ voices=${st.activeVoices}/${st.maxVoices} ｜ ` +
        `ducking=${st.duckingActive} ｜ ${bs}`;
    };
    [['master', 'Master'], ['bgm', 'BGM'], ['sfx', 'SFX'], ['ambience', '环境']].forEach(([bus, label]) => {
      const cell = el('span', { style: 'display:inline-flex;gap:4px;align-items:center;margin-right:10px' });
      const num = el('input', {
        class: 'ss-input', type: 'number', min: '0', max: '1', step: '0.05',
        value: String(audio.getAudioStatus().buses[bus]), style: 'width:64px',
      });
      num.addEventListener('input', () => { audio.setBusGain(bus, Number(num.value)); refreshMix(); });
      const mute = el('button', { type: 'button', class: 'ss-btn' }, '静音');
      mute.addEventListener('click', () => {
        const next = !audio.getAudioStatus().busMuted[bus];
        audio.setBusMuted(bus, next);
        mute.textContent = next ? '取消静音' : '静音';
        refreshMix();
      });
      cell.append(el('span', {}, label), num, mute);
      mixRow.append(cell);
    });
    const duckBtn = el('button', { type: 'button', class: 'ss-btn primary' }, '测试门声闪避');
    duckBtn.addEventListener('click', () => {
      audio.playDoorCreak();
      refreshMix();
      setTimeout(refreshMix, 420);
    });
    mixRow.append(duckBtn);
    refreshMix();
    mixCard.append(mixRow, mixStatus);
    panel.append(mixCard);

    const aud = getAssetAudit();
    if (aud) {
      const kb = ((aud.gcPlan?.reclaimBytes ?? aud.orphanBytes ?? 0) / 1024).toFixed(1);
      panel.append(el('div', { class: 'ss-note' },
        `总计：${aud.totalCount} 个 ｜ 已引用：${aud.referencedCount} 个 ｜ 未引用孤儿：${aud.orphanCount} 个 ｜ 可回收 ${kb} KB`));
      const gcPost = async (payload) => {
        const r = await fetch('/api/assets/gc', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        });
        return { status: r.status, data: await r.json() };
      };
      const orphanIds = aud.gcPlan?.deletableIds || (aud.orphans || []).map((o) => o.assetId);
      if ((aud.orphanCount || 0) > 0) {
        const gcRow = el('div', { class: 'ss-row', style: 'margin:6px 0' });
        const bPrev = el('button', { type: 'button', class: 'ss-btn', id: 'ss-btn-gc-preview' }, '预览孤儿 GC');
        bPrev.addEventListener('click', async () => {
          const { data } = await gcPost({ dryRun: true });
          store.setNotice(
            `GC 预览（未删除任何文件）：可清理 ${(data.deletableIds || []).length} 个，保留引用 ${(data.referencedIds || []).length} 个，` +
            `可回收 ${((data.reclaimBytes || 0) / 1024).toFixed(1)} KB`, 'ok');
        });
        const bClean = el('button', { type: 'button', class: 'ss-btn danger', id: 'ss-btn-gc-run' }, '清理未引用孤儿');
        bClean.addEventListener('click', async () => {
          if (typeof confirm === 'function' && !confirm(`确认永久删除 ${orphanIds.length} 个未引用孤儿文件？`)) return;
          const { status, data } = await gcPost({ dryRun: false, assetIds: orphanIds });
          if (status !== 200 || !data.ok) {
            store.setNotice(`清理被拒绝：${data.code || status}`, 'warn');
            return;
          }
          store.setNotice(`已清理 ${(data.deletedIds || []).length} 个孤儿，回收 ${((data.reclaimBytes || 0) / 1024).toFixed(1)} KB`, 'ok');
          const d2 = await (await fetch('/api/assets/audit', { cache: 'no-store' })).json();
          setAssetAudit(d2);
        });
        gcRow.append(bPrev, bClean);
        panel.append(gcRow);
      }
      (aud.index || []).forEach((a) => {
        const line = el('div', { class: a.orphan ? 'ss-note high' : 'ss-note' });
        const sizeLabel = a.sizeBytes ? `${(a.sizeBytes / 1024).toFixed(1)} KB` : '0 B';
        const head2 = `${a.orphan ? '[孤儿未引用]' : '[已引用]'} ${a.filename || a.url} · ${sizeLabel}`;
        const titleWrap = el('div');
        titleWrap.append(el('strong', {}, head2));
        line.append(titleWrap);
        if (a.refs.length) {
          const ul = el('ul', { style: 'margin:2px 0 0 16px' });
          a.refs.forEach((ref) => ul.append(el('li', {}, ref)));
          line.append(ul);
        } else {
          line.append(el('div', {}, '无任何引用（可经上方孤儿 GC 预览确认后清理）'));
        }
        const tech = el('details', { class: 'ss-details ss-st-tech-details' });
        const sum = el('summary', {}, '技术信息（GUID / MIME / URL）');
        const dl = el('dl', { class: 'ss-st-tech-list' });
        [
          ['GUID', a.guid || '-'],
          ['MIME', a.mime || '-'],
          ['大小', `${a.sizeBytes || 0} B`],
          ['地址', a.url || '-'],
        ].forEach(([k, v]) => {
          const r = el('div', { class: 'ss-st-tech-row' });
          r.append(el('dt', {}, k), el('dd', {}, v));
          dl.append(r);
        });
        tech.append(sum, dl);
        line.append(tech);
        panel.append(line);
      });
      if (!aud.index) {
        (aud.orphans || []).slice(0, 6).forEach((o) => {
          panel.append(el('div', { class: 'ss-note high' }, `[孤儿未引用] ${o.filename || o.url} (${o.sizeBytes}B)`));
        });
      }
    }
    // Full portable project export/import (io_slot: ext_project_export)
    const expTa=el('textarea',{class:'ss-textarea',rows:'3',placeholder:'粘贴工作台备份 JSON 以恢复…'});
    const expRow=el('div',{class:'ss-row',style:'margin-top:5px'});
    const bExp=el('button',{type:'button',class:'ss-btn primary',id:'ss-btn-export-proj'},'工作台备份');
    const scope={projectId:snap.projectId,expectedRev:snap.studioRev};
    bExp.onclick=()=>{
      const dialog=el('dialog',{id:'ss-backup',class:'ss-panel','aria-label':'工作台备份',style:'width:min(520px,90vw);margin:auto'});
      const title=el('h3',{},'工作台备份');
      const output=el('textarea',{class:'ss-textarea',readonly:'',rows:'6',hidden:'','aria-label':'备份 JSON'});
      const generate=el('button',{type:'button',class:'ss-btn primary',id:'ss-backup-create'},'生成备份');
      const close=el('button',{type:'button',class:'ss-btn',id:'ss-backup-close'},'关闭并清空');
      const controller=new AbortController();
      close.onclick=()=>dialog.close();
      dialog.onclose=()=>{controller.abort();output.value='';dialog.remove();};
      generate.onclick=async()=>{
        generate.disabled=true;
        try{
          const r=await fetch('/api/studio/action',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({op:'export_project_bundle',...scope}),signal:controller.signal,cache:'no-store'});
          const data=await r.json();
          if(!dialog.open)return;
          if(!r.ok||!data.actionResult?.projectBundle||data.projectId!==scope.projectId)throw Error();
          output.value=JSON.stringify(data.actionResult.projectBundle,null,2);
          title.textContent='已生成备份';output.hidden=false;output.focus();output.select();
        }catch{if(dialog.open)title.textContent='未能生成，请刷新工作台后重试';}
      };
      dialog.append(title,el('p',{},'含生活手记、角色设定和插件参数。请私下保存，分享给观众请使用导演页的「发布离线作品」。'),
        output,generate,close);
      document.body.append(dialog);dialog.showModal();
    };
    const bImp = el('button', { type: 'button', class: 'ss-btn warn' }, '导入全包恢复');
    bImp.addEventListener('click', () => {
      try { runOp({ op: 'import_project_bundle', ...scope, bundle: JSON.parse(expTa.value || '{}') }); }
      catch { store.setNotice('工程包 JSON 格式不正确', 'warn'); }
    });
    expRow.append(bExp, bImp);
    panel.append(expTa, expRow);
    panel.append(renderFullBackupSection(ctx));
    return panel;
  }

  if (cat === 'plugin_slots') {
    head.append(el('strong', {}, '6 类强契约插件槽（可挂接新扩展）'));
    panel.append(head);
    const grid = el('div', { class: 'ss-grid' });
    (snap.pluginSlotsMeta || []).forEach((s) => {
      const c = el('div', { class: 'ss-card', style: 'cursor:default' });
      c.append(el('strong', { class: 'ss-author-accent' }, s.slot));
      if (!(s.contributions || []).length) c.append(el('div', { class: 'ss-author-muted', style: 'margin-top:4px' }, '空闲插槽（可动态挂载）'));
      (s.contributions || []).forEach((ct) => {
        c.append(el('div', { class: 'ss-note', style: 'margin-top:4px' }, `${ct.label}（${ct.pluginId} · z=${ct.zIndex}）`));
      });
      grid.append(c);
    });
    panel.append(grid);
    panel.append(renderPluginSlotsSection(snap, ctx));
    return panel;
  }

  if (cat === 'world_model') return renderWorldModelPanel(panel, head, ctx);

  if (cat === 'style') return renderStylePanel(panel, head, ctx);

  return null;
}

const SLOT_CODE_ZH = {
  OK: '可用',
  PLUGIN_DISABLED: '已停用',
  INCOMPATIBLE_MAJOR: '主版本不兼容',
  INCOMPATIBLE_MINOR: '次版本过低',
  UNKNOWN_CAPABILITY: '未知能力槽',
  UNKNOWN_PROVIDER: '未知提供方',
  UNKNOWN_SLOT_OP: '不支持的槽位操作',
  NO_PROVIDER: '无可用提供方',
};

function slotCodeLabel(code) {
  return SLOT_CODE_ZH[code] || `异常（${code || 'UNKNOWN'}）`;
}

let slotPanelFeedback = null;

function renderPluginSlotsSection(snap, ctx) {
  const { store } = ctx;
  const wrap = el('div', { style: 'margin-top:12px' });
  wrap.append(el('strong', { style: 'display:block;margin-bottom:6px' }, '渲染器/库插件槽（版本协商与热切换）'));
  if (slotPanelFeedback) {
    const cls = slotPanelFeedback.ok ? 'ss-note' : 'ss-note high';
    wrap.append(el('div', { class: cls, id: 'ss-slot-feedback', style: 'margin-bottom:6px' }, slotPanelFeedback.text));
  }
  const slots = snap.pluginSlotReport?.slots || [];
  if (!slots.length) {
    wrap.append(el('div', { class: 'ss-author-muted' }, '当前快照未包含插件槽协商报告。'));
    return wrap;
  }
  const grid = el('div', { class: 'ss-grid' });
  const callSlotAction = async (payload) => {
    try {
      const r = await fetch('/api/plugins/slot-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) {
        const msg = `操作失败：${slotCodeLabel(data.code || `HTTP_${r.status}`)}`;
        slotPanelFeedback = { ok: false, text: msg };
        store.setNotice(msg, 'warn');
        await store.refresh?.();
        return;
      }
      const actLabel = payload.op === 'bind' ? `已切换为 ${payload.providerId}`
        : (payload.op === 'disable' ? `已停用 ${payload.providerId}` : `已启用 ${payload.providerId}`);
      slotPanelFeedback = { ok: true, text: `${payload.capability} · ${actLabel}` };
      store.setNotice(slotPanelFeedback.text, 'ok');
      await store.refresh?.();
    } catch {
      const msg = '操作失败：网络请求异常';
      slotPanelFeedback = { ok: false, text: msg };
      store.setNotice(msg, 'warn');
      await store.refresh?.();
    }
  };
  slots.forEach((slot) => {
    const c = el('div', { class: 'ss-card', style: 'cursor:default' });
    const statusText = slot.ok ? '可用' : slotCodeLabel(slot.code);
    c.append(
      el('strong', { class: 'ss-author-accent' }, slot.capability),
      el('div', { class: 'ss-note', style: 'margin-top:4px' },
        `当前：${slot.providerId || '无'} · v${slot.version || '—'} · ${statusText}`),
    );
    const btnRow = el('div', { class: 'ss-row', style: 'margin-top:6px;flex-wrap:wrap;gap:4px' });
    const candidates = Array.isArray(slot.candidates) ? slot.candidates : [];
    candidates.forEach((cand) => {
      if (cand.id && cand.id !== slot.providerId) {
        const bSwap = el('button', { type: 'button', class: 'ss-btn' }, `换成 ${cand.id}`);
        bSwap.addEventListener('click', () => callSlotAction({
          op: 'bind',
          capability: slot.capability,
          providerId: cand.id,
        }));
        btnRow.append(bSwap);
      }
    });
    if (slot.providerId) {
      const isDisabled = slot.code === 'PLUGIN_DISABLED';
      const bToggle = el(
        'button',
        { type: 'button', class: isDisabled ? 'ss-btn primary' : 'ss-btn warn' },
        isDisabled ? '启用此 provider' : '停用此 provider',
      );
      bToggle.addEventListener('click', () => callSlotAction({
        op: isDisabled ? 'enable' : 'disable',
        capability: slot.capability,
        providerId: slot.providerId,
      }));
      btnRow.append(bToggle);
    }
    c.append(btnRow);
    grid.append(c);
  });
  wrap.append(grid);
  return wrap;
}

// ---- 投石问路 · 后日推演台: every result lives in this panel's DOM/closure; the server stays the only state owner. ----
async function wmFetch(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok && data.ok !== false, data };
}

const wmNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const wmSigned = (v) => `${wmNum(v) > 0 ? '+' : ''}${wmNum(v)}`;

function wmSummaryCard(title, fin, fp, extra) {
  const c = el('div', { class: 'ss-card', style: 'cursor:default' });
  c.append(el('strong', { class: 'ss-author-accent' }, title));
  c.append(el('div', { class: 'ss-note' }, `终态 张力 ${fin.tension} · 秩序 ${fin.order} · 压力 ${fin.stress}`));
  c.append(el('div', { class: 'ss-note' }, `拐点 ${fp.length} 个${fp.length ? `：${fp.map((f) => `t${f.tick} ${f.kind}(残差${f.residual})`).join('、')}` : ''}`));
  if (extra) c.append(el('div', { class: 'ss-note' }, extra));
  return c;
}

// Last committed summary lives at module level so the panel rebuilt by store.refresh() can still show what changed.
let wmLastCommit = null;
// Queued stacked interventions and the last prediction also live at module level, so store.refresh()
// (e.g. after saving a comparison branch) keeps the queue chips and the baseline-vs-candidate cards.
let wmQueue = [];
let wmLastPredict = null; // { data, stacked }

function wmHorizonWarn(d) {
  if (!d?.delayExceedsHorizon) return null;
  return el('div', { class: 'ss-note high' },
    `⚠ 延迟超出推演范围：该内容的延迟反噬发生在所选拍数之后，这一段推演里看不到它的后果，下面的“不发/发”差值不代表长期影响。${d.horizon?.note ? `（${d.horizon.note}）` : ''}建议加大推演拍数后重新预览。`);
}

function wmRenderCommit(box, c) {
  const card = el('div', { class: 'ss-card', style: 'cursor:default' });
  card.append(el('strong', { id:'wm-review-status', class:'ss-author-ok' },'已合入正史'),
    el('span',{},`（第 ${c.tick ?? '?'} 拍${c.text ? ` · ${c.text}` : ''}）`));
  card.append(el('div', { class: 'ss-note' },
    `唤醒节点 ${c.woken.length} 个${c.woken.length ? `：${c.woken.join('、')}` : ''} · 冷态跳过率 ${c.coldSkipRate} · OC 阈值翻转 ${c.flips.length} 项`));
  c.flips.slice(0, 6).forEach((f) => card.append(el('div', { class: 'ss-note' }, `${f.nodeId} ${f.key}：${f.from} → ${f.to}`)));
  if (c.wakeNote) card.append(el('div', { class: 'ss-note' }, `唤醒映射：${c.wakeNote}`));
  const warn = wmHorizonWarn(c);
  if (warn) card.append(warn);
  box.append(card);
}

function wmRenderStacked(box, steps) {
  const card = el('div', { class: 'ss-card', style: 'cursor:default;margin-top:8px' });
  card.append(el('strong', { class: 'ss-author-gold' }, '叠加干预 · 逐条增量'));
  steps.forEach((s) => {
    const inc = s.incremental || {};
    const cum = s.cumulative || {};
    card.append(el('div', { class: 'ss-note' },
      `第 ${s.step} 条「${String(s.text || '').slice(0, 20)}」（${s.kind === 'event' ? '事件' : '政策'}）增量：张力 ${wmSigned(inc.tension)} · 秩序 ${wmSigned(inc.order)} · 压力 ${wmSigned(inc.stress)} · 拐点 ${wmSigned(inc.flashpointCount)}`
      + ` ｜ 累计：张力 ${wmSigned(cum.tension)} · 秩序 ${wmSigned(cum.order)}`));
  });
  box.append(card);
}

function wmRenderPrediction(box, d) {
  box.replaceChildren();
  const { baseline, candidate, diff, macroConstraintPreview: mc } = d;
  if(d.worldComparison?.ok){
    const w=d.worldComparison;
    const details=el('details',{id:'wm-world-comparison',class:'ss-note'});
    details.append(el('summary',{},`按世界规则试走 ${w.end-w.start} 拍 · ${w.differences.length} 个节点有差异`),
      el('p',{},'假设文字干预立即生效。下方宏观预测另算延迟和趋势，两种推演都不改存档。'));
    for(const row of w.differences){
      details.append(el('div',{},`${row.label} · 末拍压力 ${row.before??'新增'} → ${row.after}${row.converged?'（中途不同，末拍相同）':''}`));
      const trace=row.trace;
      if(!trace)continue;
      const reason=el('details',{'data-world-subject':row.id});
      const labels={tensions:'施压',initiates:'触发',terminates:'终止',supports:'支持',governs:'管辖'};
      reason.append(el('summary',{},'变化来源'),el('strong',{},`第 ${trace.offset} 拍`),
        el('span',{},` · 首次差异，压力相差 ${wmSigned(trace.delta)}`));
      for(const cause of trace.causes)reason.append(el('div',{},`${cause.label} · ${labels[cause.kind]} ${wmSigned(cause.value)}`));
      for(const [label,value] of [['初始变化',trace.prior],['自然调整',trace.natural],['上下限修正',trace.limit]]){
        if(value)reason.append(el('div',{},`${label} ${wmSigned(value)}`));
      }
      details.append(reason);
    }
    box.append(details);
  }
  const hw = wmHorizonWarn(d);
  if (hw) box.append(hw);
  const grid = el('div', { class: 'ss-grid' });
  grid.append(
    wmSummaryCard('不发（基线）', baseline.finalMacro, baseline.flashpoints, `冷态跳过率 ${baseline.skippedColdRatio}`),
    wmSummaryCard('发（干预后）', candidate.finalMacro, candidate.flashpoints, `冷态跳过率 ${candidate.skippedColdRatio}`),
  );
  box.append(grid);
  box.append(el('div', { class: 'ss-note high' },
    `差值（发 − 不发）：张力 ${wmSigned(diff.tension)} · 秩序 ${wmSigned(diff.order)} · 压力 ${wmSigned(diff.stress)}`
    + ` ｜ 延迟反噬拐点：基线 ${diff.baselineFlashpointCount} → 干预 ${(diff.flashpoints || []).length}`
    + ` ｜ 冷态跳过率变化 ${wmSigned(diff.skippedColdRatioDelta)}`));
  const unfold = diff.unfoldRequests || [];
  box.append(el('div', { class: 'ss-note' }, unfold.length
    ? `待唤醒节点：${unfold.map((u) => `t${u.tick} → ${(u.nodeIds || []).join('/')}`).join('；')}`
    : '待唤醒节点：无（残差均低于阈值）'));
  if (d.patch?.node) box.append(el('div', { class: 'ss-note' }, `文本解析为节点：${d.patch.node.label || d.patch.node.id}（${d.patch.node.kind}）`));
  else box.append(el('div', { class: 'ss-note' }, '未输入文本：仅按参数推演，无新增节点。'));

  const det = mkDetails('OC 24参数受约束预览（dryRun，不写入）', true);
  if (!mc || mc.ok === false) {
    det.append(el('div', { class: 'ss-note' }, `无法预览：${mc?.code || '没有 OC 图'}`));
  } else {
    const flips = mc.thresholdFlips || [];
    const restricted = Object.entries(mc.constrainedActions || {}).filter(([, v]) => (v.restricted || []).length);
    det.append(el('div', { class: 'ss-note' }, `阈值翻转 ${flips.length} 项；受限行动角色 ${restricted.length} 个。`));
    flips.slice(0, 12).forEach((f) => det.append(el('div', { class: 'ss-note' },
      `${f.nodeId} ${f.key}：${f.from} → ${f.to}${f.activeBefore !== f.activeAfter ? '（触发状态改变）' : ''}`)));
    restricted.slice(0, 12).forEach(([id, v]) => det.append(el('div', { class: 'ss-note' },
      `${id} 禁：${v.restricted.join('、')}（${v.reason}）`)));
  }
  box.append(det);
}

function wmRenderProxy(box, proxy, decode) {
  box.replaceChildren();
  const g = el('div', { class: 'ss-card', style: 'cursor:default' });
  g.append(el('strong', { class: 'ss-author-accent' }, `功能化代理 · ${proxy.nodeId}（${proxy.kind}）`));
  g.append(el('div', { class: 'ss-note' }, `mode：${proxy.mode} · 定性角色：${proxy.qualitativeRole} · 阻力/冲击：${proxy.resistanceOrImpact}`));
  g.append(el('div', { class: proxy.cutoffBlocked ? 'ss-note high' : 'ss-note' },
    proxy.cutoffBlocked ? 'cutoffBlocked：是（该事实晚于认知截止，已屏蔽）' : 'cutoffBlocked：否'));
  if (proxy.summary) g.append(el('div', { class: 'ss-note' }, proxy.summary));
  box.append(g);
  if (decode) {
    const live = decode.mode === 'llm_live';
    const row = el('div', { class: 'ss-row', style: 'margin-top:6px' });
    row.append(el('span', { class: `ss-pill ${live ? 'ss-author-ok' : 'ss-author-warn'}` }, live ? '真 LLM' : '离线回退'));
    if (decode.llmError) row.append(el('span', { class: 'ss-note high' }, `LLM 调用失败，已回退：${decode.llmError}`));
    box.append(row, el('div', { class: 'ss-note', style: 'white-space:pre-wrap' }, decode.narrative));
  }
}

function renderWorldModelPanel(panel, head, ctx) {
  const { store } = ctx;
  head.append(el('strong', {}, '投石问路 · 后日推演台'));
  const refreshBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wm-refresh' }, '刷新三层总览');
  head.append(refreshBtn);
  panel.append(head);

  const overview = el('div', { class: 'ss-note', id: 'ss-wm-overview' }, '尚未加载三层总览。');
  panel.append(overview);

  const rules=el('details',{class:'ss-panel',id:'wm-norms'});
  const agency=el('select',{class:'ss-select',id:'wm-norm-agency','aria-label':'规则来源'});
  const activity=el('select',{class:'ss-select',id:'wm-norm-action','aria-label':'要查的行动'});
  const answer=el('div',{role:'status','aria-live':'polite',id:'wm-norm-answer'});
  const check=el('button',{type:'button',class:'ss-btn',id:'wm-norm-check'},'查询依据');
  rules.append(el('summary',{},'查一项行动的制度依据'),el('p',{class:'ss-note'},'只查所选机构的明确条款。实际执行还需核对资源、时间和当事人意愿。'),
    agency,activity,check,answer);
  panel.append(rules);
  let normSeq=0;
  function coverage(subjectId){
    const box=el('details',{id:'wm-coverage','data-subject':subjectId});
    const result=el('div',{'aria-live':'polite'});
    box.append(el('summary',{},'人员变动后，哪些义务还有人承担？'),
      el('p',{class:'ss-note'},'只读试排班，每人同一班次承担一项。人员覆盖仅核对管辖与条款，意愿、物资和实际履行需另查。'),result);
    let seq=0;
    async function trial(changes={}){
      const current=++seq;
      result.textContent='核对中…';
      try{
        const r=await wmFetch('POST','/api/world-model/continuity',{subjectId,...changes});
        if(current!==seq)return;
        if(!r.ok || r.data.subjectId!==subjectId)throw Error();
        const {members,people,rows,covered,support,absent,deputy,cut}=r.data;
        const names=new Map(people.map(p=>[p.id,p.label]));
        const change=(title,key,patch)=>{
          const b=el('button',{type:'button',class:'ss-btn','data-coverage':key},title);
          b.onclick=()=>trial({...changes,...patch});return b;
        };
        result.replaceChildren(el('strong',{id:'wm-coverage-count'},rows.length?`人员覆盖 ${covered}/${rows.length}`:'未列明履行义务'));
        for(const row of rows){
          const gap=row.status==='conflict'?'条款冲突':row.candidates.length?'本班人手不足':'缺少明确承担者';
          result.append(el('p',{'data-duty':row.action},`${row.action} · ${names.get(row.assigned)||gap}`));
        }
        const toggle=(ids,id)=>ids.includes(id)?ids.filter(k=>k!==id):[...ids,id];
        for(const p of members)result.append(change(`${absent.includes(p.id)?'恢复':'暂离'} · ${p.label}`,'absent',
          {absent:toggle(absent,p.id)}));
        const options=people.filter(p=>!members.some(m=>m.id===p.id));
        if(rows.length && options.length){
          const select=el('select',{'aria-label':'临时替补',class:'ss-select'});
          select.add(new Option('不设替补',''));
          for(const p of options)select.add(new Option(p.label,p.id));
          select.value=deputy||'';
          select.onchange=()=>trial({...changes,deputy:select.value||null});
          result.append(el('div',{},'假设授予临时管辖关系'),select);
        }
        if(support.length)result.append(el('div',{},'支援关系只记录协助，授权和供给能力另查。'));
        for(const edge of support)result.append(change(`${edge.label} · ${edge.available?'支援中':'支援中断'}`,
          'support',{cut:toggle(cut,edge.id)}));
        const reset=el('button',{type:'button',class:'ss-btn','data-coverage':'reset'},'恢复原关系');
        reset.onclick=()=>trial();result.append(reset);
      }catch{if(current===seq)result.textContent='无法核对当前关系，请重新查询。';}
    }
    box.ontoggle=()=>{if(box.open)trial();};return box;
  }
  async function lookup(){
    const ticket=++normSeq;
    const subjectId=agency.value,action=activity.value;
    if(!subjectId || !action)return;
    answer.textContent='查询中…';
    try {
      const r=await wmFetch('POST','/api/world-model/norm',{subjectId,action});
      if(ticket!==normSeq)return;
      if(!r.ok||r.data.subjectId!==subjectId||r.data.action!==action)throw Error();
      const names={obliged:'有履行义务',permit:'明确许可',forbid:'明确禁止',unknown:'未找到适用依据',conflict:'条款冲突'};
      const data=r.data;
      answer.replaceChildren(el('strong',{id:'wm-norm-status'},names[data.status]),
        el('div',{},`${data.label} · ${action} · ${data.options.join(' / ')}`));
      for(const e of data.evidence)answer.append(el('div',{class:'ss-note'},`${names[e.kind]} · ${action}（${e.source}）`));
      if(data.fidelity){
        const {macro,micro}=data.fidelity;
        const note=macro.status==='unresolved'?'当前机构没有可核对的条款，不能据此推定允许。':
          micro.status==='match'?'仅凭全局统计无法判断。已回查机构条款，来源与结论一致。':'需要重新核对制度来源。';
        answer.append(el('small',{id:'wm-norm-fidelity'},note));
      }
      answer.append(coverage(subjectId));
    }catch{if(ticket===normSeq)answer.textContent='无法核对当前条款，请刷新三层总览。';}
  }
  check.onclick=lookup;activity.onchange=agency.onchange=lookup;
  const mandate=el('details',{class:'ss-panel',id:'wm-mandate'});
  mandate.append(el('summary',{},'调令到期后，谁还会送粮？'),
    el('p',{class:'ss-note'},'独立试演 · 首日调令有效，之后由地方决定。以下假设只用于对照，不改存档。'));
  const institution=el('select',{id:'wm-agency',class:'ss-select','aria-label':'试演机构'});
  const controls=el('div',{class:'ss-row'});
  const result=el('div',{id:'wm-result',role:'status','aria-live':'polite'});
  const start=el('button',{type:'button',id:'wm-run',class:'ss-btn'},'推演调令到期');
  let requestId=0;
  function field(id,title,type,value) {
    const input=el('input',{type,id:`wm-${id}`});
    if(type==='checkbox') input.checked=value;
    else {input.min='0';input.max='1000000';input.value=value;input.style.width='6em';}
    const label=el('label',{},title+' ');
    label.append(input);controls.append(label);
    input.onchange=run;
    return input;
  }
  const duty=field('duty','地方有长期承诺','checkbox',true);
  const authorized=field('authorized','地方有调配权','checkbox',true);
  const stock=field('stock','库存（箱）','number',8);
  const demand=field('demand','每日需求','number',4);
  const capacity=field('capacity','每日运力','number',4);
  const blocked=field('blocked','道路中断','checkbox',false);
  const late=field('late','报告晚一天到','checkbox',false);
  const isolated=field('isolated','高地无法到领取点','checkbox',false);
  const rescue=field('rescue','核查次日派队补送','checkbox',false);
  const localCapacity=field('local-capacity','补送运力（箱）','number',2);
  async function run(){
    const ticket=++requestId;
    const subjectId=institution.value;
    result.replaceChildren();
    if(!subjectId){result.textContent='当前世界没有可用机构。';return;}
    if([stock,demand,capacity,localCapacity].some(n=>!n.value || !n.validity.valid)){
      result.textContent='请填写 0 到 1000000 之间的整数。';return;
    }
    result.textContent='推演中…';
    try {
      const r=await wmFetch('POST','/api/world-model/mandate',{subjectId,duty:duty.checked,authorized:authorized.checked,
        stock:+stock.value,demand:+demand.value,capacity:+capacity.value,blocked:blocked.checked,late:late.checked,isolated:isolated.checked,
        rescue:rescue.checked,localCapacity:+localCapacity.value});
      if(ticket!==requestId)return;
      if(!r.ok || r.data.subjectId!==subjectId)throw Error();
      const days=r.data.steps;
      result.replaceChildren(el('strong',{},`${r.data.label} · 次日 `),el('strong',{id:'wm-decision'},days[1].decision));
      const reports=r.data.deliveries;
      result.append(el('div',{},'次日中央所知'),el('strong',{id:'wm-report'},reports[1].central));
      const access=r.data.access;
      if(access){
        const [river,hill]=access.groups;
        result.append(el('div',{},'首批分发 · 次日中央判断'),el('strong',{id:'wm-access'},access.decision),
          el('div',{},`领取点实况 · 河岸领到 ${river.issued}/${river.need} 箱，高地领到 ${hill.issued}/${hill.need} 箱，余 ${access.left} 箱`),
          el('small',{},'按河岸、高地顺序分发，每区各半，奇数时河岸多一箱。'));
        if(access.totalOnly && access.left>0)result.append(el('p',{class:'ss-note'},'总量足够，仍有人没领到。请核对各区通路。'));
        if(r.data.fidelity){
          const verdict={match:'总量与分区一致',expand:'需回查分区缺口',unresolved:'需等待报告'};
          result.append(el('div',{},'仅看总量能判断是否全部领足吗？'),
            el('strong',{id:'wm-fidelity'},verdict[r.data.fidelity.status]));
        }
      }
      const response=r.data.response;
      if(response){
        const hill=response.groups.find(g=>g.id==='hill');
        const outcome=response.waiting?'等待下一日执行':response.added?`补送 ${response.added} 箱`:`留在领取点 ${response.left} 箱`;
        result.append(el('div',{},'第三天 · 首批物资补送'),el('strong',{id:'wm-response'},outcome),
          el('div',{},`高地累计领取 ${hill.issued}/${hill.need} 箱，领取点剩余 ${response.left} 箱`));
      }
      for(const [i,d] of days.entries()){
        const report=reports[i];
        result.append(el('div',{class:'ss-note'},
          `第 ${d.day} 天 · ${d.decision} · 发出 ${d.sent} 箱，余 ${d.remaining} 箱，发运缺口 ${d.shortfall} 箱`),
          el('div',{},`地方 · ${report.local}，在途 ${report.inTransit} 箱，累计收到 ${report.received} 箱`),
          el('div',{},`中央 · ${report.central}，${report.response}`));
      }
    }catch{if(ticket===requestId)result.textContent='未能推演，请刷新机构列表后重试。';}
  }
  start.onclick=run;institution.onchange=run;
  mandate.append(institution,controls,start,result);panel.append(mandate);
  const povSel = el('select', { class: 'ss-select', id: 'ss-wm-node' });
  let hierTick = null;

  const loadHierarchy = async () => {
    overview.textContent = '加载中…';
    try {
      const r = await wmFetch('GET', '/api/world-model/hierarchy');
      if (!r.ok) throw new Error(r.data.code || `HTTP_${r.status}`);
      const h = r.data.hierarchy;
      const mesoKinds = Object.entries(h.meso || {}).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v) && Number(v.count) > 0).length;
      hierTick = h.invariants?.simTick ?? null;
      overview.textContent = `Micro ${h.micro.nodes.length} 节点 · Meso ${mesoKinds} 类 · Macro 1 摘要（张力 ${h.macro.macroTension} / 秩序 ${h.macro.macroOrder} / 压力 ${h.macro.macroStress}）`
        + ` ｜ 压缩比 ${h.compressionRatio} ｜ 守恒压力总和 ${h.invariants.totalPressureSum} ｜ 当前拍 ${hierTick}`;
      const previous=institution.value;
      const agencies=h.micro.nodes.filter(n=>n.kind==='institution');
      const oldAgency=agency.value,oldAction=activity.value;
      const topics=new Set(agencies.flatMap(n=>(n.deontic||[]).map(raw=>/^(?:permit|obliged|forbid):(.+)$/.exec(raw)?.[1].trim()).filter(Boolean)));
      agency.replaceChildren(...agencies.map(n=>el('option',{value:n.id},n.label || n.id)));
      activity.replaceChildren(...[...topics].map(name=>el('option',{value:name},name)));
      if(agencies.some(n=>n.id===oldAgency))agency.value=oldAgency;
      if(topics.has(oldAction))activity.value=oldAction;
      normSeq++;
      check.disabled=!agency.value || !activity.value;
      answer.textContent=check.disabled?'当前世界没有可查的机构条款。':'选择一项行动查看依据。';
      institution.replaceChildren(...agencies.map(n=>el('option',{value:n.id},n.label || n.id)));
      if(agencies.some(n=>n.id===previous))institution.value=previous;
      start.disabled=!agencies.length;
      requestId++;
      result.textContent=agencies.length?'选择机构后试演三天。':'请先在世界中添加机构。';
      const keep = povSel.value;
      povSel.replaceChildren();
      h.micro.nodes.forEach((n) => povSel.append(el('option', { value: n.id }, `${n.label || n.id}（${n.kind} · 压力${n.pressure}）`)));
      if (keep) povSel.value = keep;
    } catch (e) {
      overview.textContent = `三层总览加载失败：${e.message}`;
    }
  };
  refreshBtn.addEventListener('click', loadHierarchy);

  // Unified injection bar
  const inj = el('div', { class: 'ss-panel', style: 'margin-top:8px' });
  inj.append(el('div', { class: 'ss-panel-head' }, null));
  inj.firstChild.append(el('strong', {}, '统一注入（政策 / 事件 / 人物 / 谣言 / 规矩）'));
  const textIn = el('input', {
    class: 'ss-input', id: 'ss-wm-text', placeholder: '塞入任意政策/事件/人物/谣言，例如：全面禁酒令导致地下黑市抬头',
  });
  const kindSel = el('select', { class: 'ss-select', id: 'ss-wm-kind' });
  [['policy', '政策法令'], ['event', '突发事件']].forEach(([v, l]) => kindSel.append(el('option', { value: v }, l)));
  const ticksSel = el('select', { class: 'ss-select', id: 'ss-wm-ticks' });
  [1, 5, 10, 30].forEach((n) => ticksSel.append(el('option', { value: String(n) }, `${n} 拍`)));
  ticksSel.value = '30';
  const previewBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-wm-preview' }, '预览 30 拍发/不发对比');
  const commitBtn = el('button', { type: 'button', class: 'ss-btn warn', id: 'ss-wm-commit' }, '确认合入正史');
  const syncPreviewLabel = () => { previewBtn.textContent = `预览 ${ticksSel.value} 拍发/不发对比`; };
  ticksSel.addEventListener('change', syncPreviewLabel);
  syncPreviewLabel();
  // One compact horizontal row (wraps instead of overflowing) so the comparison below stays on screen.
  const fText = mkField('内容', textIn);
  fText.style.cssText = 'flex:1 1 200px;min-width:0';
  textIn.style.cssText = 'width:100%;box-sizing:border-box';
  const fKind = mkField('类型', kindSel);
  fKind.style.cssText = 'flex:0 1 auto;min-width:0';
  const fTicks = mkField('推演拍数', ticksSel);
  fTicks.style.cssText = 'flex:0 1 auto;min-width:0';
  const injRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;align-items:flex-end' });
  injRow.append(fText, fKind, fTicks, previewBtn, commitBtn);
  inj.append(injRow);
  const exampleRow = el('div', { class: 'ss-row', id: 'ss-wm-examples', style: 'flex-wrap:wrap;gap:4px;margin-top:6px' });
  ['全面禁酒令', '北境粮车断供', '骑士团夜巡戒严'].forEach((t) => {
    exampleRow.append(el('button', {
      type: 'button', class: 'ss-btn', 'data-fill': t, title: '点击填入并立即预览', style: 'padding:1px 8px',
    }, `示例：${t}`));
  });
  inj.append(exampleRow);

  // Stacked-intervention queue (1..5). Empty queue = legacy single-input preview.
  const WM_QUEUE_MAX = 5;
  const queue = wmQueue; // shared module-level array: mutate in place, never reassign
  const addQBtn = el('button', { type: 'button', class: 'ss-btn plus', id: 'ss-wm-queue-add' }, '＋ 叠加干预');
  const clearQBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wm-queue-clear' }, '清空');
  const saveBranchBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wm-save-branch' }, '存为对照世界线');
  const chipBox = el('div', { class: 'ss-row', id: 'ss-wm-queue', style: 'flex-wrap:wrap;gap:4px;margin-top:6px' });
  const renderQueue = () => {
    chipBox.replaceChildren();
    queue.forEach((q, i) => {
      const chip = el('span', { class: 'ss-pill', style: 'display:inline-flex;align-items:center;gap:4px' },
        `${i + 1}. ${q.kind === 'event' ? '事件' : '政策'}：${q.text.length > 16 ? `${q.text.slice(0, 16)}…` : q.text}`);
      const x = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:0 5px', title: '移除此条' }, '×');
      x.addEventListener('click', () => { queue.splice(i, 1); renderQueue(); });
      chip.append(x);
      chipBox.append(chip);
    });
    clearQBtn.disabled = !queue.length;
    addQBtn.textContent = `＋ 叠加干预（${queue.length}/${WM_QUEUE_MAX}）`;
    previewBtn.textContent = queue.length
      ? `预览叠加 ${queue.length} 条 · ${ticksSel.value} 拍` : `预览 ${ticksSel.value} 拍发/不发对比`;
  };
  ticksSel.addEventListener('change', renderQueue);
  addQBtn.addEventListener('click', () => {
    const text = textIn.value.trim();
    if (!text) { store.setNotice('请先在“内容”里输入要叠加的干预。', 'warn'); return; }
    if (queue.length >= WM_QUEUE_MAX) { store.setNotice(`最多叠加 ${WM_QUEUE_MAX} 条干预。`, 'warn'); return; }
    queue.push({ text, kind: kindSel.value });
    textIn.value = '';
    renderQueue();
  });
  clearQBtn.addEventListener('click', () => { queue.length = 0; renderQueue(); });
  const qRow = el('div', { class: 'ss-row', style: 'flex-wrap:wrap;margin-top:6px' });
  qRow.append(addQBtn, clearQBtn, saveBranchBtn);
  inj.append(qRow, chipBox);
  panel.append(inj);

  const resultBox = el('div', { id: 'ss-wm-result', style: 'margin-top:8px' });
  if (wmLastCommit) wmRenderCommit(resultBox, wmLastCommit);
  else if (wmLastPredict) {
    wmRenderPrediction(resultBox, wmLastPredict.data);
    if (Array.isArray(wmLastPredict.stacked)) wmRenderStacked(resultBox, wmLastPredict.stacked);
  } else resultBox.append(el('div', { class: 'ss-note' }, '输入内容后点击预览，这里显示不发/发的对比。'));
  panel.append(resultBox);

  const injBody = () => ({ text: textIn.value.trim(), kind: kindSel.value, ticks: Number(ticksSel.value) });

  renderQueue();

  // Non-empty queue sends interventions[]; otherwise the single-input body.
  const predictBody = () => (queue.length
    ? { interventions: queue.map((q) => ({ text: q.text, kind: q.kind })), ticks: Number(ticksSel.value) }
    : injBody());

  // Saved world-model AU branches (compact cards).
  const branchBox = el('div', { id: 'ss-wm-branches', style: 'margin-top:8px' });
  const loadBranches = async () => {
    branchBox.replaceChildren(el('div', { class: 'ss-note' }, '对照世界线加载中…'));
    try {
      const r = await wmFetch('GET', '/api/world-model/branches');
      if (!r.ok) throw new Error(r.data.code || `HTTP_${r.status}`);
      const list = r.data.branches || [];
      branchBox.replaceChildren(el('strong', {}, `对照世界线（${list.length}）`));
      if (!list.length) branchBox.append(el('div', { class: 'ss-note' }, '暂无已保存的对照世界线。'));
      const grid = el('div', { class: 'ss-grid' });
      list.forEach((b) => {
        const c = el('div', { class: 'ss-card', style: 'cursor:default' });
        c.append(el('strong', { class: 'ss-author-accent' }, b.label || b.id));
        c.append(el('div', { class: 'ss-note' }, `第 ${b.baseTick} 拍 → 推演 ${b.ticks} 拍 · 干预 ${(b.interventions || []).length} 条`));
        const m = b.candidateMacro || {};
        c.append(el('div', { class: 'ss-note' },
          `干预后 张力 ${m.tension} · 秩序 ${m.order} · 拐点 ${(b.flashpoints || []).length} 个`));
        const del = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:1px 6px' }, '删');
        del.addEventListener('click', async () => {
          del.disabled = true;
          try {
            const dr = await wmFetch('POST', '/api/world-model/branches/delete', { id: b.id });
            if (!dr.ok) throw new Error(dr.data.code || `HTTP_${dr.status}`);
            await loadBranches();
          } catch (e) {
            del.disabled = false;
            store.setNotice(`删除对照世界线失败：${e.message}`, 'warn');
          }
        });
        c.append(del);
        grid.append(c);
      });
      branchBox.append(grid);
    } catch (e) {
      branchBox.replaceChildren(el('div', { class: 'ss-note high' }, `对照世界线加载失败：${e.message}`));
    }
  };
  panel.append(branchBox);

  saveBranchBtn.addEventListener('click', async () => {
    const body = predictBody();
    if (!queue.length && !body.text) { store.setNotice('请先输入内容或叠加干预再保存。', 'warn'); return; }
    saveBranchBtn.disabled = true;
    try {
      if (hierTick === null) await loadHierarchy();
      const sentTick = hierTick;
      const r = await wmFetch('POST', '/api/world-model/branches', { ...body, expectedTick: sentTick });
      if (r.status === 409) {
        await loadHierarchy();
        resultBox.replaceChildren(el('div', { class: 'ss-note high' },
          `保存被拒绝（STALE_TICK）：本面板基于第 ${sentTick} 拍，世界已推进到第 ${r.data.currentTick} 拍。总览已刷新，请重新预览后再保存。`));
        store.setNotice('保存失败：世界已推进（STALE_TICK），请重新预览。', 'warn');
        return;
      }
      if (!r.ok) throw new Error(r.data.code || `HTTP_${r.status}`);
      store.setNotice(`已保存对照世界线「${r.data.branch?.label || ''}」。`, 'ok');
      await loadBranches();
    } catch (e) {
      store.setNotice(`保存对照世界线失败：${e.message}`, 'warn');
    } finally {
      saveBranchBtn.disabled = false;
    }
  });

  let reviewed=null;
  const explain=(label,detail)=>{
    resultBox.replaceChildren(el('strong',{id:'wm-review-status'},label),el('p',{},detail));
  };
  const runPreview = async () => {
    if (!queue.length && !textIn.value.trim()) {
      store.setNotice('请先输入政策或事件内容，或点下面示例快速填入！', 'warn');
      textIn.focus();
      return;
    }
    if(commitBtn.disabled || previewBtn.disabled)return;
    reviewed=null;
    previewBtn.disabled = true;
    try {
      const input=predictBody();
      const r = await wmFetch('POST', '/api/world-model/predict', input);
      if(JSON.stringify(input)!==JSON.stringify(predictBody()))return explain('输入已变化','请重新预览当前内容。');
      if(r.ok && r.data.previewBasis)reviewed={input,basis:r.data.previewBasis,tick:r.data.baseTick};
      if (!r.ok) throw new Error(r.data.code || `HTTP_${r.status}`);
      const stacked = queue.length && Array.isArray(r.data.stackedSteps) ? r.data.stackedSteps : null;
      wmLastCommit = null;
      wmLastPredict = { data: r.data, stacked };
      // Publishing a store notice rebuilds this panel and drops its local intervention queue.
      wmRenderPrediction(resultBox, r.data);
      if (stacked) wmRenderStacked(resultBox, stacked);
      if(reviewed)resultBox.prepend(el('strong',{id:'wm-review-status'},'已核对预演'));
    } catch (e) {
      resultBox.replaceChildren(el('div', { class: 'ss-note high' }, `预览失败：${e.message}`));
    } finally {
      previewBtn.disabled = false;
      resultBox.scrollIntoView({ block: 'nearest' });
    }
  };
  previewBtn.addEventListener('click', runPreview);
  exampleRow.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    textIn.value = b.dataset.fill || '';
    runPreview();
  }));

  commitBtn.addEventListener('click', async () => {
    if (queue.length) return explain('当前为叠加预演','可存为对照世界线。合入单条时，请先清空队列并重新预览。');
    if (!textIn.value.trim()) return explain('尚未输入','填写一次干预，再点预览。');
    if (!reviewed || JSON.stringify(injBody())!==JSON.stringify(reviewed.input)) {
      return explain('请先预览当前内容','核对影响后再确认合入。需要支持预演核对的服务版本。');
    }
    const confirmed=reviewed;
    const previousInert=inj.inert;
    inj.inert=true;
    commitBtn.disabled = true;
    try {
      const r = await wmFetch('POST', '/api/world-model/commit', {
        ...confirmed.input,expectedTick:confirmed.tick,previewBasis:confirmed.basis,
      });
      if (r.status === 409) {
        reviewed=null;
        wmLastPredict=null;
        explain('世界依据已变化','没有合入，输入仍保留。请核对工程与当前进度，重新预览后再确认。');
        return;
      }
      if (!r.ok) throw new Error(r.data.code || `HTTP_${r.status}`);
      const d = r.data;
      // Save BEFORE refresh: store.refresh() rebuilds this panel, and the new panel reads wmLastCommit.
      wmLastPredict = null;
      wmLastCommit = {
        tick: d.sim?.tick,
        text: injBody().text.slice(0, 24),
        woken: d.wokenNodeIds || [],
        coldSkipRate: d.coldSkipRate,
        flips: d.thresholdFlips || [],
        wakeNote: d.wakeMapping?.note || '',
        delayExceedsHorizon: !!d.delayExceedsHorizon,
        horizon: d.horizon,
      };
      resultBox.replaceChildren();
      wmRenderCommit(resultBox, wmLastCommit);
      await store.refresh();
      const c = wmLastCommit;
      store.setNotice(
        `已合入正史：唤醒 ${c.woken.length} 个节点 · 冷态跳过率 ${c.coldSkipRate} · OC 阈值翻转 ${c.flips.length} 项`
        + `${c.delayExceedsHorizon ? ' · ⚠ 延迟反噬超出推演范围' : ''}。详情见推演台结果区。`,
        c.delayExceedsHorizon ? 'warn' : 'ok',
      );
    } catch (e) {
      resultBox.replaceChildren(el('div', { class: 'ss-note high' }, `合入失败：${e.message}`));
    } finally {
      inj.inert=previousInert;
      commitBtn.disabled = false;
    }
  });

  // POV qualitative contraction & read-only decode
  const pov = el('div', { class: 'ss-panel', style: 'margin-top:8px' });
  pov.append(el('div', { class: 'ss-panel-head' }, null));
  pov.firstChild.append(el('strong', {}, '视角定性收缩 · 只读解码'));
  const povKind = el('select', { class: 'ss-select', id: 'ss-wm-povkind' });
  [['macro', '宏观制度'], ['ally', '盟友'], ['rival', '对手']].forEach(([v, l]) => povKind.append(el('option', { value: v }, l)));
  const cutoffIn = el('input', { class: 'ss-input', id: 'ss-wm-cutoff', type: 'number', min: '0', step: '1', placeholder: '留空 = 无截止' });
  const proxyBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-wm-proxy' }, '查看功能化代理');
  const decodeBtn = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-wm-decode' }, '按此视角只读解码');
  pov.append(mkField('节点', povSel), mkField('视角', povKind), mkField('知识截止拍（可选）', cutoffIn));
  const povRow = el('div', { class: 'ss-row' });
  povRow.append(proxyBtn, decodeBtn);
  pov.append(povRow);
  panel.append(pov);
  const povBox = el('div', { id: 'ss-wm-pov-result', style: 'margin-top:8px' });
  panel.append(povBox);

  const povBody = () => {
    const b = { nodeId: povSel.value, povKind: povKind.value };
    if (cutoffIn.value.trim() !== '') b.knowledgeCutoff = Number(cutoffIn.value);
    return b;
  };
  const runPov = async (btn, url, decode) => {
    if (!povSel.value) {
      store.setNotice('请先选择节点（先点刷新三层总览）。', 'warn');
      return;
    }
    btn.disabled = true;
    try {
      const r = await wmFetch('POST', url, povBody());
      if (!r.ok) throw new Error(r.data.code || r.data.proxy?.code || `HTTP_${r.status}`);
      wmRenderProxy(povBox, r.data.proxy, decode ? r.data : null);
    } catch (e) {
      povBox.replaceChildren(el('div', { class: 'ss-note high' }, `请求失败：${e.message}`));
    } finally {
      btn.disabled = false;
    }
  };
  proxyBtn.addEventListener('click', () => runPov(proxyBtn, '/api/world-model/proxy', false));
  decodeBtn.addEventListener('click', () => runPov(decodeBtn, '/api/world-model/decode', true));

  loadHierarchy();
  loadBranches();
  return panel;
}

export function renderExtendedInspector(kind, id, st, ctx) {
  const { runOp } = ctx;
  const snap = st.snap;
  if (!snap) return null;

  if (kind === 'ego_node') {
    const nd = snap.ego?.nodes?.[id];
    if (!nd) return null;
    const frag = document.createDocumentFragment();
    const lblIn = el('input', { class: 'ss-input', value: nd.label || '' });
    const valIn = el('input', { class: 'ss-input', type: 'number', value: String(nd.value ?? 0) });
    const plSel = el('select', { class: 'ss-select' });
    Object.values(snap.ego?.planes || {}).forEach((pl) => plSel.append(el('option', { value: pl.id }, pl.label)));
    plSel.value = nd.planeId || 'plane_state';
    const stSel = el('select', { class: 'ss-select' });
    [['draft', '待确认草案'], ['confirmed', '已确认运行'], ['disabled', '已停用']].forEach(([v, l]) => stSel.append(el('option', { value: v }, l)));
    stSel.value = nd.status || 'draft';
    const noteIn = el('textarea', { class: 'ss-textarea', rows: '2' }, nd.note || '');
    const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存节点属性');
    sv.addEventListener('click', () => runOp({
      op: 'ego_upsert_node',
      id: nd.id, label: lblIn.value.trim(), value: Number(valIn.value) || 0,
      planeId: plSel.value, status: stSel.value, note: noteIn.value.trim(),
    }));
    const pulse = el('button', { type: 'button', class: 'ss-btn warn', style: 'width:100%;margin-top:5px' }, '从此点发脉冲 +12');
    pulse.addEventListener('click', () => runOp({ op: 'ego_pulse', sourceNodeId: nd.id, signal: 12 }));
    const del = el('button', { type: 'button', class: 'ss-btn danger', style: 'width:100%;margin-top:5px' }, '删除此节点');
    del.addEventListener('click', () => runOp({ op: 'ego_remove', kind: 'node', id: nd.id }));
    frag.append(
      el('div', { class: 'ss-note' }, `Ego 点：${nd.id}（${nd.kind} · ${nd.origin || 'auto'}）`),
      mkField('名称', lblIn),
      mkField('当前值', valIn),
      mkField('所属运转面', plSel),
      mkField('确认状态', stSel),
      mkField('备注说明', noteIn),
      sv, pulse, del,
    );
    return frag;
  }

  if (kind === 'ego_edge') {
    const eg = snap.ego?.edges?.[id];
    if (!eg) return null;
    const frag = document.createDocumentFragment();
    const lblIn = el('input', { class: 'ss-input', value: eg.label || '' });
    const wIn = el('input', { class: 'ss-input', type: 'number', step: '0.05', value: String(eg.weight ?? 0.25) });
    const dIn = el('input', { class: 'ss-input', type: 'number', min: '0', max: '20', value: String(eg.delayTicks ?? 0) });
    const gIn = el('input', { class: 'ss-input', value: eg.gateSwitch || '', placeholder: '可选门控开关名' });
    const stSel = el('select', { class: 'ss-select' });
    [['draft', '待确认草案'], ['confirmed', '已确认运行'], ['disabled', '已停用']].forEach(([v, l]) => stSel.append(el('option', { value: v }, l)));
    stSel.value = eg.status || 'draft';
    const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存连线契约');
    sv.addEventListener('click', () => runOp({
      op: 'ego_upsert_edge',
      id: eg.id, from: eg.from, to: eg.to, label: lblIn.value.trim(),
      weight: Number(wIn.value) || 0, delayTicks: Number(dIn.value) || 0,
      gateSwitch: gIn.value.trim(), status: stSel.value, enabled: stSel.value !== 'disabled',
    }));
    const del = el('button', { type: 'button', class: 'ss-btn danger', style: 'width:100%;margin-top:5px' }, '删除此连线');
    del.addEventListener('click', () => runOp({ op: 'ego_remove', kind: 'edge', id: eg.id }));
    frag.append(
      el('div', { class: 'ss-note' }, `Ego 线：${eg.from} → ${eg.to}（触发 ${eg.fireCount || 0} 次 · 上次 Δ=${eg.lastDelta || 0}）`),
      mkField('连线说明', lblIn),
      mkField('传播权重', wIn),
      mkField('延迟拍数', dIn),
      mkField('门控开关', gIn),
      mkField('确认状态', stSel),
      sv, del,
    );
    const ocEdge = findExactOcEdge(snap, eg);
    if (ocEdge) {
      const box = el('div', { class: 'ss-panel', style: 'margin-top:8px;padding:6px' });
      box.append(el('div', { class: 'ss-note' },
        `匹配到 OC 边（${ocEdge.from} → ${ocEdge.to}），8 项参数只读展示；权威写入方是 oc_mind_graph_state，修改请到传播实验室。`));
      [['kind', '类型'], ['channel', '渠道'], ['weight', '权重'], ['delay', '延迟'],
        ['fidelity', '保真'], ['visibility', '可见'], ['hookStrength', '把柄'], ['process', '传导描述']]
        .forEach(([k, l]) => box.append(el('div', { class: 'ss-note' }, `${l}（${k}）：${ocEdge[k] ?? '—'}`)));
      frag.append(box);
    } else {
      frag.append(el('div', { class: 'ss-note', style: 'margin-top:8px' },
        'OC 8 项边参数（类型/渠道/权重/延迟/保真/可见/把柄/传导描述）的权威写入方是 oc_mind_graph_state；'
        + '此处只改 Ego 连线契约，未找到端点 ID/名称完全匹配的 OC 边，OC 边参数请到传播实验室编辑。'));
    }
    frag.append(mkOpenOcLabBtn(ctx));
    return frag;
  }

  if (kind === 'actor') return renderActorCanonicalInspector(
    (snap.actors || []).find((x) => x.id === id), snap, ctx,
  );

  if (kind === 'scene') {
    const sc = (snap.scenes || []).find((x) => x.id === id);
    if (!sc) return null;
    const frag = document.createDocumentFragment();
    frag.append(el('div', { class: 'ss-note' }, `地方：${sc.name} · 痕迹 ${(sc.traces || []).length} · 通路 ${(sc.exits || []).length}`));

    // Self switches A-D
    const swRow = el('div', { class: 'ss-row', style: 'margin-bottom:8px' });
    ['A', 'B', 'C', 'D'].forEach((lt, i) => {
      const on = Boolean(sc.selfSwitches?.[lt]);
      const b = el('button', { type: 'button', class: `ss-btn${on ? ' primary' : ''}` }, `${i + 1}号:${on ? '开' : '关'}`);
      b.addEventListener('click', () => runOp({ op: 'toggle_self_switch', sceneId: sc.id, letter: lt }));
      swRow.append(b);
    });
    frag.append(swRow);

    // Connect bidirectional exit
    const others = (snap.scenes || []).filter((o) => o.id !== sc.id);
    if (others.length > 0) {
      const toSel = el('select', { class: 'ss-select' });
      others.forEach((o) => toSel.append(el('option', { value: o.id }, o.name)));
      const costIn = el('input', { class: 'ss-input', type: 'number', value: '1', min: '1', max: '20' });
      const lockIn = el('input', { class: 'ss-input', placeholder: '可选封锁开关(如 A)' });
      const linkBtn = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '连接双向道路');
      linkBtn.addEventListener('click', () => runOp({
        op: 'upsert_scene_exit', fromSceneId: sc.id, toSceneId: toSel.value,
        costTicks: Number(costIn.value) || 1, lockSwitch: lockIn.value.trim(), bidirectional: true,
      }));
      frag.append(mkField('目标地方', toSel), mkField('耗时拍数', costIn), mkField('封锁开关', lockIn), linkBtn);
    }
    (sc.exits || []).forEach((ex) => {
      const row = el('div', { class: 'ss-note', style: 'margin-top:6px;display:flex;justify-content:space-between;align-items:center' });
      row.append(el('span', {}, `↔ ${ex.label || ex.toSceneId} (${ex.costTicks || 1}拍)`));
      const grp = el('div', { class: 'ss-row' });
      const go = el('button', { type: 'button', class: 'ss-btn primary', style: 'padding:1px 6px' }, '走');
      go.addEventListener('click', () => runOp({ op: 'travel_exit', fromSceneId: sc.id, toSceneId: ex.toSceneId }));
      const rm = el('button', { type: 'button', class: 'ss-btn danger', style: 'padding:1px 6px' }, '断');
      rm.addEventListener('click', () => runOp({ op: 'remove_scene_exit', fromSceneId: sc.id, toSceneId: ex.toSceneId }));
      grp.append(go, rm); row.append(grp); frag.append(row);
    });
    return frag;
  }

  if (kind === 'bundle') {
    const b = snap.cube?.facetBundles?.[id];
    if (!b) return null;
    const frag = document.createDocumentFragment();
    const trigIn = el('input', { class: 'ss-input', value: b.triggerFacet?.summary || '' });
    const condition = b.triggerFacet?.condition;
    const simple = Object.keys(condition || {}).every(k => ['switchTrue', 'reportSources'].includes(k));
    const report = condition?.reportSources;
    const receiver = el('select', { class: 'ss-select', 'data-report-actor': '' });
    receiver.append(new Option('无需消息佐证', ''));
    for (const a of snap.actors) receiver.append(new Option(`${a.name}（${a.id}）`, a.id));
    if (report?.actorId && !snap.actors.some(a => a.id === report.actorId)) {
      receiver.append(new Option(`已缺失角色 ${report.actorId}`, report.actorId));
    }
    receiver.value = report?.actorId || '';
    const claim = el('input', { class: 'ss-input', 'data-report-text': '', value: report?.text || '', maxlength: '120' });
    const minimum = el('input', { type: 'number', class: 'ss-input', 'data-report-min': '', min: '1', value: report?.min ?? 2 });
    const syncReport = () => { claim.disabled = minimum.disabled = !receiver.value; };
    receiver.addEventListener('change', syncReport);
    syncReport();
    const reportPanel = el('div', { class: 'ss-note' });
    if (simple) reportPanel.append(mkField('等谁收到消息', receiver), mkField('消息原文', claim), mkField('最少独立出处数', minimum));
    const readCondition = () => {
      if (!simple) return condition;
      const result = switchIn.value.trim() ? { switchTrue: switchIn.value.trim() } : {};
      if (receiver.value) result.reportSources = { actorId: receiver.value, text: claim.value.trim(), min: Number(minimum.value) };
      return result;
    };
    const switchIn = el('input', { class: 'ss-input', 'data-trigger-switch': '',
      value: simple ? condition?.switchTrue || '' : '', placeholder: simple ? '留空不限制' : '已有复合条件，保留原设定' });
    switchIn.disabled = !simple;
    const pending = snap.cube.emergenceProgress?.[b.icebergRef]?.pending?.includes(id);
    if (pending) frag.append(el('div', { class: 'ss-note' }, '已浮现，正在等待触发条件或下一拍。'));
    const effIn = el('input', { class: 'ss-input', value: b.effectFacet?.summary || '' });
    const iceSel = el('select', { class: 'ss-select' });
    iceSel.append(el('option', { value: '' }, '不挂接冰山'));
    Object.values(snap.cube?.icebergNodes || {}).forEach((ic) => iceSel.append(el('option', { value: ic.id }, ic.label)));
    iceSel.value = b.icebergRef || '';
    const formSel = el('select', { class: 'ss-select' });
    FORM_OPTS.forEach(([v, l]) => formSel.append(el('option', { value: v }, l)));
    formSel.value = b.form || 'dialogue';
    const maskIn = el('input', { class: 'ss-input', value: b.artFacet?.maskFilter || '', placeholder: '暗角压迫' });
    const portEditor = (direction, key) => {
      const existing = b.ports?.[direction] || [];
      const getId = ref => typeof ref === 'string' ? ref : ref?.[key];
      const input = el('input', { class: 'ss-input', 'data-port': direction, value: existing.map(getId).join(','),
        placeholder: '结合体 ID，多个用逗号分隔' });
      const collect = () => [...new Set(input.value.split(/[,，\s]+/).filter(Boolean))]
        .map(id => existing.find(ref => getId(ref) === id) || id);
      return { input, collect };
    };
    const incoming = portEditor('in', 'sourceId');
    const outgoing = portEditor('out', 'targetId');
    const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存结合体 5 面与磁铁口');
    sv.addEventListener('click', () => {
      if (simple && receiver.value) {
        claim.setCustomValidity(claim.value.trim() ? '' : '请填写需要核对的消息原文');
        minimum.required = true;
        if (!claim.reportValidity() || !minimum.reportValidity()) return;
      }
      return runOp({
        op: 'cube_upsert_bundle', id: b.id, label: b.label, category: b.category,
        triggerFacet: { ...b.triggerFacet, summary: trigIn.value.trim(), condition: readCondition() },
        effectFacet: { ...b.effectFacet, summary: effIn.value.trim() },
        icebergRef: iceSel.value || null, form: formSel.value,
        artFacet: { ...b.artFacet, maskFilter: maskIn.value.trim() },
        ports: { in: incoming.collect(), out: outgoing.collect() },
      });
    });
    frag.append(
      el('div', { class: 'ss-note' }, `结合体：${b.label}`),
      mkField('触发面说明', trigIn),
      mkField('等待这个全局开关打开', switchIn),
      reportPanel,
      mkField('影响面说明', effIn),
      mkField('挂接冰山', iceSel),
      mkField('演法形态', formSel),
      mkField('遮罩滤镜', maskIn),
      el('div', { class: 'ss-note' }, `当前 ID ${b.id} · 跨冰山需两端互填，所有入口到齐后执行。`),
      mkField('等待上游事件', incoming.input),
      mkField('通知下游事件', outgoing.input),
      sv,
    );
    return frag;
  }

  if (kind === 'rule_new') {
    const frag = document.createDocumentFragment();
    const lblIn = el('input', { class: 'ss-input', placeholder: '规矩中文名…' });
    const trSel = el('select', { class: 'ss-select' });
    TRIG_OPTS.forEach(([v, l]) => trSel.append(el('option', { value: v }, l)));
    const modeSel = el('select', { class: 'ss-select' });
    [['single', '单条件'], ['all', '全部满足'], ['any', '任一满足'], ['not', '取反']].forEach(([v, l]) => modeSel.append(el('option', { value: v }, l)));
    const keyIn = el('input', { class: 'ss-input', value: 'arousal', placeholder: '如 arousal / rumor' });
    const valIn = el('input', { class: 'ss-input', type: 'number', value: '60' });
    const cmdSel = el('select', { class: 'ss-select' });
    [['launch_gamelet', '开博弈桌'], ['pulse_stock', '拨动数值'], ['set_switch', '拨全局开关'], ['add_trace', '留痕迹']].forEach(([v, l]) => cmdSel.append(el('option', { value: v }, l)));
    const save = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存新规矩');
    save.addEventListener('click', () => runOp({
      op: 'upsert_page',
      label: lblIn.value.trim() || '新规矩',
      priority: 60,
      trigger: trSel.value,
      condMode: modeSel.value,
      condScope: 'actor',
      condKey: keyIn.value.trim() || 'arousal',
      condOp: '>=',
      condVal: Number(valIn.value) || 60,
      cmdOp: cmdSel.value,
      cmdKey: 'rule_flag',
      cmdDelta: 12,
      cmdText: '规矩留痕',
    }));
    frag.append(mkField('规矩名', lblIn), mkField('触发时机', trSel), mkField('条件组合', modeSel), mkField('监测数值键', keyIn), mkField('阈值', valIn), mkField('动作', cmdSel), save);
    return frag;
  }

  return null;
}

// Exact match only: both endpoints must equal an OC edge's from/to by id or (case-insensitive) label.
function findExactOcEdge(snap, eg) {
  const edges = snap?.canonical?.ocEdges;
  if (!Array.isArray(edges) || !eg) return null;
  const norm = (s) => String(s ?? '').trim().toLowerCase();
  const ocNodes = snap.canonical.ocNodes || [];
  const idsFor = (egoId) => {
    const out = new Set([norm(egoId)]);
    const label = norm(snap.ego?.nodes?.[egoId]?.label);
    if (label) {
      out.add(label);
      ocNodes.forEach((n) => { if (norm(n.label) === label) out.add(norm(n.id)); });
    }
    return out;
  };
  const fromSet = idsFor(eg.from);
  const toSet = idsFor(eg.to);
  const labelOf = (id) => norm(ocNodes.find((n) => n.id === id)?.label);
  return edges.find((e) => (fromSet.has(norm(e.from)) || fromSet.has(labelOf(e.from)))
    && (toSet.has(norm(e.to)) || toSet.has(labelOf(e.to)))) || null;
}

function mkOpenOcLabBtn(ctx) {
  const b = el('button', { type: 'button', class: 'ss-btn', style: 'width:100%;margin-top:6px' }, '打开 OC 24参数传播实验室');
  b.addEventListener('click', () => ctx.store.setCat('oc_lab'));
  return b;
}

// Single writer for OC data: POST /api/oc-sim/edit with flat body { op: 'update_node', nodeId, ...fields }.
function showOcSaveError(store, error) {
  if (['STALE_OC_GRAPH', 'STALE_OC_BINDING'].includes(error.message)) {
    const warning = document.getElementById('ss-oc-conflict');
    if (warning) {
      warning.hidden = false;
      warning.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  store.setNotice(`OC 保存失败：${error.message}`, 'warn');
}

async function postOcNodeEdit(ca, fields, store, okText) {
  const { linkedOcId: nodeId, actorId: linkedActorId, expectedRev } = ca;
  try {
    const r = await fetch('/api/oc-sim/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'update_node', nodeId, linkedActorId, expectedRev, expectedOcRev: ca.expectedOcRev, propagate: false, ...fields }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) throw new Error(d.code || `HTTP_${r.status}`);
    await store.refresh();
    store.setNotice(okText, 'ok');
  } catch (e) {
    showOcSaveError(store, e);
  }
}

function mkDetails(title, open = false) {
  const d = el('details', { class: 'ss-details' });
  if (open) d.setAttribute('open', '');
  d.append(el('summary', {}, title));
  return d;
}

const lines = (v) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

function buildParamSection(canon, ca, ctx) {
  const inputs = {};
  const box = el('div', {});
  (canon.paramCategories || []).forEach((cat) => {
    const d = mkDetails(`${cat.title}（${cat.fields.length}项）`);
    inputs[cat.id] = {};
    cat.fields.forEach((f) => {
      const cur = ca.ocParams?.[cat.id]?.[f.key];
      const inp = el('input', {
        class: 'ss-input', type: 'number', min: f.min, max: f.max, step: '1', value: String(cur ?? f.def), title: f.hint || '',
      });
      inputs[cat.id][f.key] = inp;
      d.append(mkField(`${f.label}（${f.min}-${f.max}）`, inp));
    });
    box.append(d);
  });
  const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%;margin-top:6px' }, '保存到 OC 权威源');
  sv.addEventListener('click', () => {
    const fields = {};
    for (const [cid, group] of Object.entries(inputs)) {
      fields[cid] = {};
      for (const [k, inp] of Object.entries(group)) fields[cid][k] = Number(inp.value);
    }
    postOcNodeEdit(ca, fields, ctx.store, `已写入 OC 权威源：${ca.linkedOcLabel || ca.linkedOcId} 的 24 项参数`);
  });
  box.append(sv);
  return box;
}

function buildTextSection(ca, ctx) {
  const t = ca.ocTexts || {};
  const d = mkDetails('⑥⑦⑧ 文本类别（经历 / 认知账本 / 表达防御）');
  const bio = (t.biography || []).map((b) => `t${b.t ?? '?'} ${b.event || ''}${b.scar ? `（${b.scar}）` : ''}`);
  d.append(el('div', { class: 'ss-note' }, bio.length ? `经历印记（已有记录只读，新增见下方表单）：${bio.join('；')}` : '经历印记：暂无'));
  const knows = el('textarea', { class: 'ss-textarea', rows: '2' }, (t.beliefs?.knows || []).join('\n'));
  const susp = el('textarea', { class: 'ss-textarea', rows: '2' }, (t.beliefs?.suspects || []).join('\n'));
  const blind = el('input', { class: 'ss-input', value: t.beliefs?.blindSpot || '' });
  const tone = el('input', { class: 'ss-input', value: t.voice?.tone || '' });
  const taboo = el('input', { class: 'ss-input', value: t.voice?.tabooLine || '' });
  const def = el('input', { class: 'ss-input', value: t.defense || '' });
  const weak = el('input', { class: 'ss-input', value: t.weakness || '' });
  const need = el('input', { class: 'ss-input', value: t.moralNeed || '' });
  d.append(
    mkField('已知（每行一条）', knows), mkField('怀疑（每行一条）', susp), mkField('盲区', blind),
    mkField('口吻', tone), mkField('禁忌线', taboo), mkField('防御机制', def), mkField('弱点', weak), mkField('道德需求', need),
  );
  const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存文本到 OC 权威源');
  sv.addEventListener('click', () => postOcNodeEdit(ca, {
    beliefs: { knows: lines(knows.value), suspects: lines(susp.value), blindSpot: blind.value.trim() },
    voice: { tone: tone.value.trim(), tabooLine: taboo.value.trim() },
    defense: def.value.trim(), weakness: weak.value.trim(), moralNeed: need.value.trim(),
  }, ctx.store, `已写入 OC 权威源：${ca.linkedOcLabel || ca.linkedOcId} 的文本类别`));
  d.append(
    sv,
    el('div', { class: 'ss-note', style: 'margin-top:4px' },
      '提示：过长文本按引擎上限截断：voice 80/120字、beliefs 140字、knows/suspects 各8条'),
  );
  return d;
}

function buildAddBioForm(ca, ctx) {
  const d = mkDetails('＋ 新增经历印记');
  const ev = el('input', { class: 'ss-input', placeholder: '经历事件（上限 100 字）' });
  const sc = el('input', { class: 'ss-input', placeholder: '印记/备注（上限 80 字，留空为“新增印记”）' });
  const btn = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '添加经历');
  btn.addEventListener('click', async () => {
    const event = ev.value.trim();
    if (!event) { ctx.store.setNotice('请先填写经历事件', 'warn'); return; }
    try {
      const r = await fetch('/api/oc-sim/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'update_node', nodeId: ca.linkedOcId, linkedActorId: ca.actorId,
          expectedRev: ca.expectedRev, expectedOcRev: ca.expectedOcRev, propagate: false,
          addBio: { event, scar: sc.value.trim() },
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) throw new Error(j.code || `HTTP_${r.status}`);
      await ctx.store.refresh();
      ctx.store.setNotice(`已为 ${ca.linkedOcLabel || ca.linkedOcId} 添加经历印记`, 'ok');
    } catch (e) {
      showOcSaveError(ctx.store, e);
    }
  });
  d.append(mkField('事件', ev), mkField('印记/备注', sc), btn);
  return d;
}

function buildBdiSection(ca) {
  const d = mkDetails('StoryProcess BDI（只读，权威源 story_process_state）');
  const b = ca.storyBdi;
  if (!b) {
    d.append(el('div', { class: 'ss-note' }, '该角色在 StoryProcess 中没有对应人物，暂无 BDI。'));
    return d;
  }
  [['philosophy', '哲学'], ['desire', '欲望'], ['intention', '意图'], ['lever', '杠杆']].forEach(([k, l]) => {
    d.append(el('div', { class: 'ss-note' }, `${l}：${b[k] || '—'}`));
  });
  return d;
}

export function renderActorCanonicalInspector(actor, snap, ctx) {
  if (!actor || !snap) return null;
  const frag = document.createDocumentFragment();
  const canon = snap.canonical;
  const owner = (canon?.actors || []).find((x) => x.actorId === actor.id);
  const ca = owner && { ...owner, expectedRev: snap.studioRev, expectedOcRev: snap.ocRev };
  if (canon && ca) {
    const pick = el('select', { class: 'ss-select', id: 'ss-oc-link', 'aria-label': '关联人物编号' });
    pick.append(new Option('独立角色（解除关联）', ''));
    const taken = new Set(canon.actors.filter(a => a.actorId !== actor.id).map(a => a.linkedOcId));
    for (const n of canon.ocNodes.filter(n => n.kind === 'oc')) {
      const opt = new Option(`${n.label} · ${n.id}${taken.has(n.id) ? '（已关联）' : ''}`, n.id);
      opt.disabled = taken.has(n.id);
      pick.append(opt);
    }
    pick.value = ca.linkedOcId || '';
    const save = el('button', { type: 'button', class: 'ss-btn', id: 'ss-oc-bind' }, '保存关联');
    save.addEventListener('click', () => ctx.runOp({ op: 'link_actor_oc', actorId: actor.id,
      ocId: pick.value || null, expectedRev: snap.studioRev }));
    const warning = el('div', { id: 'ss-oc-conflict', class: 'ss-note high', role: 'alert', hidden: '' },
      '人物资料或关联已更新，未覆盖新内容。请先复制草稿，再载入最新资料。');
    const refresh = el('button', { type: 'button', class: 'ss-btn' }, '载入最新资料');
    refresh.addEventListener('click', () => ctx.store.refresh());
    warning.append(refresh);
    frag.append(pick, save, warning);
  }
  if (!canon || !ca || !ca.linkedOcId || ca.exactOcMatch === false || !ca.ocParams) {
    frag.append(
      el('div', { class: 'ss-note high', style: 'margin-top:8px' },
        '当前角色没有明确关联的 OC 编号。仅凭同名无法编辑 OC 参数。可在传播实验室查看已有人物。'),
      mkOpenOcLabBtn(ctx),
    );
    return frag;
  }
  frag.append(
    el('div', { class: 'ss-note', style: 'margin-top:10px' },
      `OC 权威源：${ca.linkedOcLabel || ca.linkedOcId}（${ca.linkedOcId}）。以下写入走 /api/oc-sim/edit。`),
  );
  frag.append(buildParamSection(canon, ca, ctx), buildTextSection(ca, ctx), buildAddBioForm(ca, ctx), buildBdiSection(ca), mkOpenOcLabBtn(ctx));
  return frag;
}

export function renderCanonicalOwnershipCard(snap) {
  const rows = snap?.canonical?.ownership;
  const card = el('details', { class: 'ss-panel ss-details ss-tech-details', id: 'ss-canonical-ownership', style: 'margin-top:8px' });
  card.append(el('summary', { class: 'ss-panel-head', style: 'cursor:pointer;list-style:none' }, '技术细节：单一写入方与权威表（默认折叠）'));
  if (!Array.isArray(rows) || !rows.length) {
    card.append(el('div', { class: 'ss-note' }, '服务端暂未返回所有权表。'));
    return card;
  }
  const tb = el('table', { class: 'ss-author-table' });
  const hr = el('tr', {});
  ['领域', '唯一写入方', '模块'].forEach((h) => hr.append(el('th', {}, h)));
  tb.append(hr);
  rows.forEach((r) => {
    const tr = el('tr', {});
    [r.domain, r.writer, r.module].forEach((v) => tr.append(el('td', {}, v)));
    tb.append(tr);
  });
  card.append(tb);
  return card;
}

// Module 12: Full local private backup / verify / preview / download / import / isolated recovery UI.
function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

let cachedFullBackups = null;
let cachedRecoveries = null;
let cachedFbkStatus = null;
let cachedFbkPreview = null;
let cachedPrivacyNotice = '私有全量备份包含完整 SQLite 快照与原始素材，不含应用设置与外部会话日志。创建备份时会拦截显式凭证配置键与已知密钥格式，但不删除自由叙事正文；仅保存在本机，请勿公开上传。';

function renderFullBackupSection(ctx) {
  const { store } = ctx;
  const sec = el('section', {
    class: 'ss-fbk-section',
    id: 'ss-full-backup-panel',
    'aria-label': '私有全量环境备份与隔离恢复',
  });

  const head = el('div', { class: 'ss-fbk-head' });
  head.append(
    el('strong', {}, '私有全量备份与隔离恢复（本机专用）'),
    el('span', { class: 'ss-fbk-badge' }, '与公开分享导出分离'),
  );
  sec.append(head);

  const notice = el('p', { class: 'ss-fbk-notice', id: 'ss-fbk-privacy' }, cachedPrivacyNotice);
  sec.append(notice);

  const controls = el('div', { class: 'ss-fbk-controls' });
  const labelWrap = el('label', {
    class: 'ss-fbk-label-wrap',
    for: 'ss-fbk-label',
  }, '备份标签');
  const labelInput = el('input', {
    class: 'ss-input',
    id: 'ss-fbk-label',
    type: 'text',
    maxlength: '24',
    placeholder: '备份标签（如 pre_edit）',
    'aria-label': '备份标签',
  });
  const btnCreate = el('button', {
    type: 'button', class: 'ss-btn primary', id: 'ss-fbk-create',
  }, '创建私有全量备份');
  const btnRefresh = el('button', {
    type: 'button', class: 'ss-btn', id: 'ss-fbk-refresh',
  }, '刷新列表');
  const fileInput = el('input', {
    type: 'file',
    id: 'ss-fbk-import-file',
    accept: '.json,application/json',
    'aria-label': '选择便携备份 JSON 文件',
    hidden: '',
  });
  const btnImport = el('button', {
    type: 'button', class: 'ss-btn', id: 'ss-fbk-import-btn',
  }, '导入备份包');
  controls.append(labelWrap, labelInput, btnCreate, btnRefresh, btnImport, fileInput);
  sec.append(controls);

  const statusBox = el('div', {
    class: `ss-fbk-status${cachedFbkStatus?.tone === 'err' ? ' is-err' : (cachedFbkStatus?.tone === 'warn' ? ' is-warn' : '')}`,
    id: 'ss-fbk-status',
    role: 'status',
    ...(cachedFbkStatus?.backupId ? { 'data-backup-id': cachedFbkStatus.backupId } : {}),
    ...(cachedFbkStatus ? {} : { hidden: '' }),
  }, cachedFbkStatus?.text || '');
  sec.append(statusBox);

  const previewBox = el('div', {
    class: 'ss-fbk-preview',
    id: 'ss-fbk-preview',
    ...(cachedFbkPreview ? {} : { hidden: '' }),
  });
  const listBox = el('div', { class: 'ss-fbk-list', id: 'ss-fbk-list' });
  const recBox = el('div', { class: 'ss-fbk-list', id: 'ss-fbk-recoveries' });
  sec.append(previewBox, listBox, recBox);

  const setStatus = (text, tone = 'ok', backupId = null) => {
    cachedFbkStatus = { text, tone, backupId };
    statusBox.hidden = false;
    statusBox.textContent = text;
    if (backupId) statusBox.setAttribute('data-backup-id', backupId);
    else statusBox.removeAttribute('data-backup-id');
    statusBox.className = `ss-fbk-status${tone === 'err' ? ' is-err' : (tone === 'warn' ? ' is-warn' : '')}`;
    if (tone === 'err' || tone === 'warn') store?.setNotice?.(text, 'warn');
  };

  const renderPreview = (data) => {
    cachedFbkPreview = data;
    previewBox.replaceChildren();
    if (!data) { previewBox.hidden = true; return; }
    previewBox.hidden = false;
    const s = data.summary || {};
    const c = s.counts || {};
    const media = s.media || {};
    const missingDeps = Array.isArray(data.missingDependencies) ? data.missingDependencies : [];
    const mediaIncomplete = media.complete === false
      || Number(media.missingCount || 0) > 0
      || Number(media.omittedCount || 0) > 0
      || missingDeps.length > 0;
    const statusLabel = !data.verified
      ? '存在错误'
      : (mediaIncomplete ? '校验通过但媒体不完整' : '校验通过');
    const title = el('strong', {}, `快照预览：${s.label || data.backupId}（${statusLabel}）`);
    previewBox.append(title);
    const ul = el('ul');
    ul.append(
      el('li', {}, `当前工程：${s.activeProjectId || 'default'} · 停泊工程：${(s.parkedProjects || []).length} 个`),
      el('li', {}, `大小：${formatBytes(s.totalBytes)} · 表 ${c.tables || 0} 张 · 作品 ${c.works || 0} · 人物馆 ${c.gallery || 0}`),
      el('li', {}, `媒体覆盖：已包含 ${media.includedCount || 0} / ${media.dbAssetCount || 0}`
        + `（缺失 ${media.missingCount || 0}，超限省略 ${media.omittedCount || 0}）`),
      el('li', {}, `任务记录：共 ${c.jobs || 0} 个（排队/进行中 ${c.interruptedJobs || 0} 个将在恢复副本中标记待处理且绝不自动重试）`),
      el('li', {}, `原运行代次：${s.sourceEpoch || 'initial'}（恢复时将轮换为新代次）`),
      el('li', {}, `恢复方式：服务端分配全新隔离目录，不会覆盖当前运行实例与原始备份`),
    );
    previewBox.append(ul);
    if (Array.isArray(data.errors) && data.errors.length) {
      previewBox.append(el('div', { class: 'ss-fbk-status is-err' }, `错误：${data.errors.join('；')}`));
    }
    if (Array.isArray(data.missingDependencies) && data.missingDependencies.length) {
      const names = data.missingDependencies.slice(0, 5).map((d) => d.filename || d.storedName || d.assetId).join('、');
      previewBox.append(el('div', { class: 'ss-fbk-status is-warn' }, `缺失依赖：${names}`));
    }
  };

  const openRestoreConfirm = (item) => {
    const dialog = el('dialog', {
      class: 'ss-fbk-confirm-dialog',
      id: 'ss-fbk-restore-dialog',
      'aria-label': '确认恢复为新隔离副本',
    });
    const h3 = el('h3', {}, `确认恢复「${item.label || item.backupId}」为新隔离副本`);
    const desc = el('p', { class: 'ss-fbk-meta' },
      '服务端将把该备份解压到全新的隔离目录，轮换运行代次（epoch），'
      + '并将中断的 queued/running 外部任务标记为 failed/待处理（不会自动重试付费调用）。'
      + '当前运行数据库、当前会话与原始备份均不会被修改或覆盖。');
    const chkWrap = el('label', { class: 'ss-fbk-check' });
    const chk = el('input', { type: 'checkbox', id: 'ss-fbk-confirm-check' });
    chkWrap.append(chk, el('span', {}, '我已了解：本次仅创建新的独立恢复副本，不覆盖当前数据，也不会替换正在运行的服务。'));
    const actions = el('div', { class: 'ss-fbk-actions' });
    const btnOk = el('button', {
      type: 'button', class: 'ss-btn primary', id: 'ss-fbk-confirm-restore', disabled: '',
    }, '确认恢复到新副本');
    const btnCancel = el('button', {
      type: 'button', class: 'ss-btn', id: 'ss-fbk-cancel-restore',
    }, '取消');
    chk.addEventListener('change', () => {
      if (chk.checked) btnOk.removeAttribute('disabled');
      else btnOk.setAttribute('disabled', '');
    });
    btnCancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove());
    btnOk.addEventListener('click', async () => {
      if (!chk.checked) return;
      btnOk.disabled = true;
      try {
        const r = await fetch('/api/ops/full-backup/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backupId: item.backupId, confirm: true }),
          cache: 'no-store',
        });
        const data = await r.json();
        dialog.close();
        if (!r.ok || !data.ok) {
          setStatus(`恢复被拒绝（${data.code || r.status}）：${data.error || '校验未通过，未创建部分副本。'}`, 'err', item.backupId);
          return;
        }
        const rec = data.receipt || {};
        const missingDeps = Array.isArray(rec.missingDependencies) ? rec.missingDependencies : [];
        const hasIncomplete = missingDeps.length > 0 || rec.verify?.mediaComplete === false;
        const statusTone = hasIncomplete ? 'warn' : 'ok';
        const statusPrefix = hasIncomplete
          ? `已恢复为不完整隔离副本（缺/省略 ${missingDeps.length} 项媒体）`
          : '已恢复为新隔离副本';
        const parkedInfo = Number(rec.parkedEpochsRotated || 0) > 0
          ? ` ｜ 停泊工程 epoch 已轮换：${rec.parkedEpochsRotated} 个`
          : '';
        const listRes = await loadBackups();
        if (!listRes.ok) {
          setStatus(
            `${statusPrefix}：${rec.recoveryDir}，但恢复列表刷新失败，请点击「刷新列表」重试`,
            'warn',
            item.backupId,
          );
          return;
        }
        setStatus(
          `${statusPrefix}：${rec.recoveryDir} ｜ DB：${rec.recoveryDbPath}`
          + ` ｜ 新 epoch：${String(rec.newEpoch || '').slice(0, 8)}…${parkedInfo}`
          + ` ｜ 已标记中断任务：${rec.recoveredJobsCount || 0} 个（未自动重试）`,
          statusTone,
          item.backupId,
        );
      } catch (err) {
        dialog.close();
        setStatus(`恢复请求失败：${err?.message || err}`, 'err', item.backupId);
      }
    });
    actions.append(btnOk, btnCancel);
    dialog.append(h3, desc, chkWrap, actions);
    document.body.append(dialog);
    dialog.showModal();
  };

  const renderLists = () => {
    listBox.replaceChildren();
    const backups = Array.isArray(cachedFullBackups) ? cachedFullBackups : [];
    if (!backups.length) {
      listBox.append(el('div', { class: 'ss-fbk-meta' }, '暂无私有全量备份。点击「创建私有全量备份」生成第一份快照。'));
    } else {
      for (const item of backups) {
        const card = el('article', { class: 'ss-fbk-card', 'data-backup-id': item.backupId });
        const top = el('div', { class: 'ss-fbk-card-top' });
        const isMediaComplete = Boolean(item.mediaComplete)
          && Number(item.missingAssetsCount || 0) === 0
          && Number(item.omittedAssetsCount || 0) === 0;
        const badgeCls = isMediaComplete ? 'ss-fbk-badge is-ok' : 'ss-fbk-badge is-warn';
        const badgeTxt = isMediaComplete
          ? '媒体完整'
          : `媒体不完整：缺失 ${item.missingAssetsCount || 0} / 省略 ${item.omittedAssetsCount || 0}`;
        if (!isMediaComplete) card.classList.add('is-incomplete');
        top.append(
          el('strong', {}, `${item.label || 'manual'} · ${item.backupId}`),
          el('span', { class: badgeCls }, badgeTxt),
        );
        const c = item.counts || {};
        const meta = el('div', { class: 'ss-fbk-meta' },
          `${formatBytes(item.totalBytes)} · 工程 ${item.activeProjectId}`
          + `（停泊 ${c.parkedProjects || 0}）· 素材 ${c.assets || 0} · 作品 ${c.works || 0}`
          + ` · 任务 ${c.jobs || 0}（中断 ${item.interruptedJobsCount || 0}）`);
        const acts = el('div', { class: 'ss-fbk-actions' });
        const bVerify = el('button', { type: 'button', class: 'ss-btn', 'data-fbk-action': 'verify' }, '校验');
        const bPrev = el('button', { type: 'button', class: 'ss-btn', 'data-fbk-action': 'preview' }, '预览');
        const bDl = el('a', {
          class: 'ss-btn',
          href: `/api/ops/full-backup/download?backupId=${encodeURIComponent(item.backupId)}`,
          download: `${item.backupId}.p1backup.json`,
          'data-fbk-action': 'download',
        }, '下载便携包');
        const bRestore = el('button', {
          type: 'button', class: 'ss-btn warn', 'data-fbk-action': 'restore',
        }, '恢复为新副本');
        bVerify.addEventListener('click', async () => {
          try {
            const r = await fetch('/api/ops/full-backup/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ backupId: item.backupId }),
              cache: 'no-store',
            });
            const data = await r.json();
            if (!r.ok || !data.ok) {
              setStatus(
                `校验失败（${data.code || r.status}）：${(data.errors || [data.error]).filter(Boolean).join('；')}`,
                'err',
                item.backupId,
              );
              return;
            }
            const hasMissingDeps = Array.isArray(data.missingDependencies) && data.missingDependencies.length > 0;
            const mediaIncomplete = data.manifest?.coverage?.media?.complete === false || hasMissingDeps;
            const warnTxt = data.warnings?.length ? `（提示：${data.warnings.join('；')}）` : '';
            if (mediaIncomplete) {
              setStatus(
                `校验通过但媒体不完整（缺/省略 ${data.missingDependencies?.length || 0} 项）：`
                  + `SQLite integrity=${data.sqliteVerify?.integrity || 'ok'}，`
                  + `素材 ${data.assetsVerified}/${data.assetsTotal} 摘要一致${warnTxt}`,
                'warn',
                item.backupId,
              );
            } else {
              setStatus(`校验通过：SQLite integrity=${data.sqliteVerify?.integrity || 'ok'}，`
                + `素材 ${data.assetsVerified}/${data.assetsTotal} 摘要一致${warnTxt}`, 'ok', item.backupId);
            }
          } catch (err) {
            setStatus(`校验请求失败：${err?.message || err}`, 'err');
          }
        });
        bPrev.addEventListener('click', async () => {
          try {
            const r = await fetch(`/api/ops/full-backup/preview?backupId=${encodeURIComponent(item.backupId)}`, {
              cache: 'no-store',
            });
            const data = await r.json();
            if (!data?.summary) {
              setStatus(`预览失败（${data.code || r.status}）：${(data.errors || []).join('；')}`, 'err');
              return;
            }
            const hasMissingDeps = Array.isArray(data.missingDependencies) && data.missingDependencies.length > 0;
            const mediaIncomplete = data.summary?.media?.complete === false || hasMissingDeps;
            renderPreview(data);
            setStatus(
              mediaIncomplete
                ? `已加载快照预览（媒体不完整）：${item.backupId}`
                : `已加载快照预览：${item.backupId}`,
              data.verified && !mediaIncomplete ? 'ok' : 'warn',
              item.backupId,
            );
          } catch (err) {
            setStatus(`预览请求失败：${err?.message || err}`, 'err');
          }
        });
        bRestore.addEventListener('click', () => openRestoreConfirm(item));
        acts.append(bVerify, bPrev, bDl, bRestore);
        card.append(top, meta, acts);
        listBox.append(card);
      }
    }

    recBox.replaceChildren();
    const recs = Array.isArray(cachedRecoveries) ? cachedRecoveries : [];
    if (recs.length) {
      recBox.append(el('strong', { class: 'ss-fbk-meta' }, `已创建的隔离恢复副本（${recs.length}）`));
      for (const rec of recs.slice(0, 5)) {
        const missingDeps = Array.isArray(rec.missingDependencies) ? rec.missingDependencies : [];
        const hasIncomplete = missingDeps.length > 0 || rec.verify?.mediaComplete === false;
        const card = el('div', {
          class: `ss-fbk-card${hasIncomplete ? ' is-incomplete' : ''}`,
          'data-recovery-id': rec.recoveryId || rec.backupId,
          'data-backup-id': rec.backupId || '',
        });
        const top = el('div', { class: 'ss-fbk-card-top' });
        top.append(
          el('strong', {}, `隔离副本：${rec.recoveryId || rec.backupId}`),
          el('span', {
            class: hasIncomplete ? 'ss-fbk-badge is-warn' : 'ss-fbk-badge is-ok',
          }, hasIncomplete ? `媒体不完整（缺/省略 ${missingDeps.length} 项）` : '媒体完整'),
        );
        card.append(
          top,
          el('div', { class: 'ss-fbk-meta' },
            `路径：${rec.recoveryDir} ｜ DB：${rec.recoveryDbPath} ｜ 素材：${rec.restoredAssetCount}`
            + ` ｜ 中断任务已标记：${rec.recoveredJobsCount}（未自动重试）`),
          el('div', { class: 'ss-fbk-meta' },
            `epoch 已轮换：${String(rec.sourceEpoch || '').slice(0, 8)}… → ${String(rec.newEpoch || '').slice(0, 8)}…`
            + (Number(rec.parkedEpochsRotated || 0) > 0 ? ` ｜ 停泊工程轮换：${rec.parkedEpochsRotated} 个` : '')),
        );
        recBox.append(card);
      }
    }
  };

  const loadBackups = async () => {
    try {
      const r = await fetch('/api/ops/full-backups', { cache: 'no-store' });
      const data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.code || String(r.status));
      cachedFullBackups = data.backups || [];
      cachedRecoveries = data.recoveries || [];
      if (data.privacyNotice) {
        cachedPrivacyNotice = data.privacyNotice;
        notice.textContent = data.privacyNotice;
      }
      renderLists();
      return { ok: true, backups: cachedFullBackups, recoveries: cachedRecoveries };
    } catch (err) {
      setStatus(`无法读取全量备份列表：${err?.message || err}`, 'err');
      return { ok: false, error: err };
    }
  };

  btnCreate.addEventListener('click', async () => {
    const bCreate = btnCreate;
    if (bCreate.disabled) return;
    btnCreate.disabled = true;
    try {
      const r = await fetch('/api/ops/full-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: labelInput.value.trim() || 'manual' }),
        cache: 'no-store',
      });
      const data = await r.json();
      if (!r.ok || !data.ok) {
        setStatus(`创建失败（${data.code || r.status}）：${data.error || '未知错误'}`, 'err');
        return;
      }
      const m = data.manifest || {};
      const missingCount = Number(m.counts?.missingAssets || 0);
      const omittedCount = Number(m.counts?.omittedAssets || 0);
      const incomplete = missingCount > 0 || omittedCount > 0 || m.coverage?.media?.complete === false;
      const listRes = await loadBackups();
      if (!listRes.ok) {
        setStatus(
          `已创建私有全量备份：${data.backupId}，但列表刷新失败，请点击「刷新列表」重试`,
          'warn',
          data.backupId,
        );
        return;
      }
      setStatus(
        `已创建私有全量备份：${data.backupId}（${formatBytes(m.counts?.totalBytes || 0)}，`
          + `素材 ${m.counts?.assets || 0} 个，缺失 ${missingCount} 个，省略 ${omittedCount} 个）`,
        incomplete ? 'warn' : 'ok',
        data.backupId,
      );
    } catch (err) {
      setStatus(`创建请求失败：${err?.message || err}`, 'err');
    } finally {
      btnCreate.disabled = false;
    }
  });

  btnRefresh.addEventListener('click', loadBackups);

  btnImport.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const r = await fetch('/api/ops/full-backup/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: parsed }),
        cache: 'no-store',
      });
      const data = await r.json();
      if (!r.ok || !data.ok) {
        setStatus(`导入被拒绝（${data.code || r.status}）：${data.error || '校验失败'}`, 'err');
        return;
      }
      const listRes = await loadBackups();
      if (!listRes.ok) {
        setStatus(
          `已导入私有全量备份：${data.backupId}，但列表刷新失败，请点击「刷新列表」重试`,
          'warn',
          data.backupId,
        );
        return;
      }
      const m = data.manifest || {};
      const missingCount = Number(m.counts?.missingAssets || 0);
      const omittedCount = Number(m.counts?.omittedAssets || 0);
      const incomplete = missingCount > 0 || omittedCount > 0 || m.coverage?.media?.complete === false;
      setStatus(
        incomplete
          ? `已导入私有全量备份（媒体不完整：缺失 ${missingCount} / 省略 ${omittedCount}）：${data.backupId}`
          : `已导入私有全量备份：${data.backupId}`,
        incomplete ? 'warn' : 'ok',
        data.backupId,
      );
    } catch (err) {
      setStatus(`导入失败：${err?.message || err}`, 'err');
    }
  });

  if (cachedFbkPreview) renderPreview(cachedFbkPreview);
  renderLists();
  if (!cachedFullBackups) void loadBackups();
  return sec;
}

// ---- 风格包面板 (cat === 'style'): mounts shared renderStylePackPanel wired to /api/style/* ----
const stylePanelState = {
  catalog: [],
  selection: null,
  projectId: 'default',
  scopeId: 'project:default',
  loaded: false,
  loading: false,
  routesReady: true,
  compilerRev: '',
  effectHash: '',
  statusText: '',
  statusError: false,
  previewNote: '',
};

function ensureStylePackCss() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.querySelector('link[href="/style_pack_panel.css"]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/style_pack_panel.css';
  document.head.append(link);
}

function buildStyleSelectionPayload(draft) {
  const packs = Array.isArray(draft?.packs) ? draft.packs : [];
  return packs
    .filter((entry) => entry && entry.enabled !== false && typeof entry.packId === 'string')
    .map((entry) => ({
      packId: entry.packId,
      packVersion: typeof entry.packVersion === 'string' ? entry.packVersion : '1.0.0',
      enabled: true,
      params: entry.params && typeof entry.params === 'object' ? { ...entry.params } : {},
    }));
}

async function styleFetchJson(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok && data.ok !== false, data };
}

function renderStylePanel(panel, head, ctx) {
  ensureStylePackCss();
  panel.style.width = '100%';
  panel.style.minWidth = '0';
  panel.style.maxWidth = '100%';
  panel.style.boxSizing = 'border-box';
  head.style.minWidth = '0';
  head.style.maxWidth = '100%';
  head.append(el('strong', {}, '风格参数（Schema 驱动 · 预览不写回）'));
  const statusEl = el('div', { class: 'ss-note', role: 'status' });
  const previewEl = el('div', { class: 'ss-note' });
  const host = el('div', { class: 'ss-style-pack-host spp-host', id: 'ss-style-pack-host' });
  host.style.width = '100%';
  host.style.minWidth = '0';
  host.style.maxWidth = '100%';
  host.style.boxSizing = 'border-box';

  const setBanner = (msg, isErr = false) => {
    stylePanelState.statusText = msg || '';
    stylePanelState.statusError = Boolean(isErr);
    statusEl.textContent = stylePanelState.statusText;
    statusEl.className = isErr ? 'ss-note high' : 'ss-note';
    statusEl.hidden = !stylePanelState.statusText;
  };
  const setPreviewNote = (msg) => {
    stylePanelState.previewNote = msg || '';
    previewEl.textContent = stylePanelState.previewNote;
    previewEl.hidden = !stylePanelState.previewNote;
  };

  const mount = () => {
    renderStylePackPanel(host, {
      catalog: stylePanelState.catalog,
      selection: stylePanelState.selection,
      scope: { scopeType: 'project', scopeId: stylePanelState.scopeId },
      compilerRev: stylePanelState.compilerRev,
      effectHash: stylePanelState.effectHash,
      capabilities: {
        routesReady: stylePanelState.routesReady,
        canApply: stylePanelState.routesReady,
        canPreview: stylePanelState.routesReady,
      },
      callbacks: {
        onPreview: async (draft) => {
          setBanner('');
          try {
            const res = await styleFetchJson('POST', '/api/style/plan', {
              projectId: stylePanelState.projectId,
              scopeId: stylePanelState.scopeId,
              packs: buildStyleSelectionPayload(draft),
              expectedRev: Number.isInteger(stylePanelState.selection?.rev)
                ? stylePanelState.selection.rev
                : 0,
            });
            if (!res.ok) {
              const code = res.data?.code || `HTTP_${res.status}`;
              setBanner(`预演失败（${code}）：未写回存档。`, true);
              return;
            }
            stylePanelState.compilerRev = String(res.data?.compilerRev || '');
            stylePanelState.effectHash = String(res.data?.effectHash || '');
            const sum = `预演完成（persisted: false）：预计 r${res.data?.nextRev ?? '?'}`;
            setPreviewNote(sum);
            mount();
          } catch (err) {
            setBanner(`预演失败：${err?.message || err}`, true);
          }
        },
        onApply: async (draft, expectedRev) => {
          setBanner('');
          try {
            const res = await styleFetchJson('POST', '/api/style/apply', {
              projectId: stylePanelState.projectId,
              scopeId: stylePanelState.scopeId,
              packs: buildStyleSelectionPayload(draft),
              expectedRev,
              authorConfirmed: true,
            });
            if (res.status === 409 || res.data?.code === 'STYLE_REV_CONFLICT') {
              setBanner('版本已变化，请刷新后重试', true);
              await loadStyleState(true);
              return;
            }
            if (!res.ok) {
              const code = res.data?.code || `HTTP_${res.status}`;
              setBanner(`保存失败（${code}）：未覆盖当前配置。`, true);
              return;
            }
            const nextSel = res.data?.selection || stylePanelState.selection;
            stylePanelState.selection = nextSel;
            stylePanelState.compilerRev = String(res.data?.compilerRev || '');
            stylePanelState.effectHash = String(res.data?.effectHash || '');
            const h = String(nextSel?.selectionHash || '').slice(0, 12);
            const msg = `已保存 r${res.data?.rev ?? nextSel?.rev ?? 0}`
              + (h ? `（${h}）` : '');
            setBanner(msg, false);
            if (typeof ctx?.store?.setNotice === 'function') {
              ctx.store.setNotice(msg, 'ok');
            }
            mount();
          } catch (err) {
            setBanner(`保存失败：${err?.message || err}`, true);
          }
        },
        onRollback: async (targetRev) => {
          setBanner('');
          try {
            const res = await styleFetchJson('POST', '/api/style/rollback', {
              projectId: stylePanelState.projectId,
              scopeId: stylePanelState.scopeId,
              expectedRev: Number.isInteger(stylePanelState.selection?.rev)
                ? stylePanelState.selection.rev
                : 0,
              targetRev,
              authorConfirmed: true,
            });
            if (res.status === 409 || res.data?.code === 'STYLE_REV_CONFLICT') {
              setBanner('版本已变化，请刷新后重试', true);
              await loadStyleState(true);
              return;
            }
            if (!res.ok) {
              const code = res.data?.code || `HTTP_${res.status}`;
              setBanner(`回滚失败（${code}）`, true);
              return;
            }
            stylePanelState.selection = res.data?.selection || stylePanelState.selection;
            setBanner(`已回滚至 r${targetRev}（新版本 r${res.data?.rev ?? '?'}）`, false);
            mount();
          } catch (err) {
            setBanner(`回滚失败：${err?.message || err}`, true);
          }
        },
      },
    });
  };

  const loadStyleState = async (silent = false) => {
    if (stylePanelState.loading) return;
    stylePanelState.loading = true;
    try {
      const [packsRes, selRes] = await Promise.all([
        styleFetchJson('GET', '/api/style/packs'),
        styleFetchJson('GET', '/api/style/selection'),
      ]);
      if (!packsRes.ok || !selRes.ok) {
        stylePanelState.routesReady = false;
        if (!silent) setBanner('风格服务尚未接通（仅显示定义）', true);
      } else {
        stylePanelState.routesReady = true;
        stylePanelState.catalog = Array.isArray(packsRes.data?.packs)
          ? packsRes.data.packs
          : [];
        stylePanelState.selection = selRes.data?.selection || null;
        if (selRes.data?.projectId) stylePanelState.projectId = selRes.data.projectId;
        if (selRes.data?.scopeId) stylePanelState.scopeId = selRes.data.scopeId;
      }
      stylePanelState.loaded = true;
    } catch {
      stylePanelState.routesReady = false;
      stylePanelState.loaded = true;
      if (!silent) setBanner('风格服务尚未接通（仅显示定义）', true);
    } finally {
      stylePanelState.loading = false;
      mount();
    }
  };

  const refreshBtn = el('button', { type: 'button', class: 'ss-btn', id: 'ss-style-refresh' }, '刷新风格');
  refreshBtn.addEventListener('click', () => {
    setBanner('');
    void loadStyleState(false);
  });
  head.append(refreshBtn);

  setBanner(stylePanelState.statusText, stylePanelState.statusError);
  setPreviewNote(stylePanelState.previewNote);
  panel.append(head, statusEl, previewEl, host);
  mount();
  if (!stylePanelState.loaded && !stylePanelState.loading) {
    void loadStyleState(false);
  }
  return panel;
}
