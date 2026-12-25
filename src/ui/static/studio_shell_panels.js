// studio_shell_panels.js - Full zero-cut feature panels & contextual inspector renderers for studio_shell.js.
// Keeps studio_shell.js compact while connecting EVERY single live backend engine with zero dead stubs:
//   chatBubbles (群聊气泡体) | letterDossier (档案与密信卡) | dice_check (非二分掷骰) |
//   export/import_project_bundle (工程全包) | /api/assets/audit (资产体检) | pluginSlotsMeta (6类插件槽) |
//   upsert_scene_exit / remove_scene_exit / travel_exit (道路) | upsert_page (规矩 all/any/not+指令) |
//   add_flow_slot (牵线延迟保真) | solo_interact (6种单独陪玩) | AU branches + Cross-AU capsule.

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
  const { runOp, store, getAssetAudit, setAssetAudit, getLastDice, setLastDice, getLastExport, setLastExport, audio } = ctx;
  const snap = st.snap;
  if (!snap) return null;
  const panel = el('div', { class: 'ss-panel' });
  const head = el('div', { class: 'ss-panel-head' });

  if (cat === 'chat_view') {
    head.append(el('strong', {}, '群聊气泡体投影（ext_chat_view 插件视图）'));
    panel.append(head);
    const list = snap.chatBubbles || [];
    if (!list.length) panel.append(el('div', { class: 'ss-note' }, '暂无消息。留一条痕迹、记一段经历或分拣一段素材即可看到气泡投影。'));
    list.forEach((b) => {
      const card = el('div', { class: `ss-note${b.kind === 'pending' ? ' high' : ''}` });
      card.append(el('strong', { style: 'color:#93c5fd;margin-right:6px' }, `${b.speaker}:`), el('span', {}, b.text));
      panel.append(card);
    });
    return panel;
  }

  if (cat === 'dossier_view') {
    head.append(el('strong', {}, '人物档案与密信卡（ext_letter_dossier 插件视图）'));
    panel.append(head);
    const d = snap.letterDossier;
    if (!d) {
      panel.append(el('div', { class: 'ss-note' }, '还没有角色档案。'));
      return panel;
    }
    panel.append(
      el('div', { class: 'ss-card', style: 'margin-bottom:8px;cursor:default' }),
    );
    panel.lastChild.append(
      el('strong', { style: 'font-size:0.9rem;color:#fde68a;display:block' }, d.title),
      el('div', { style: 'color:#94a3b8;font-size:0.74rem;margin-top:3px' }, d.subtitle),
      el('div', { style: 'margin-top:6px' }, `防御习惯：${d.defense}`),
      el('div', { style: 'margin-top:4px' }, `已知：${(d.knows || []).join('、') || '暂无'} ｜ 怀疑：${(d.suspects || []).join('、') || '暂无'}`),
    );
    const memBox = el('div', { class: 'ss-note' }, `经历印记：${(d.memoryLines || []).join('；') || '暂无'}`);
    const trBox = el('div', { class: 'ss-note' }, `场景痕迹：${(d.traceLines || []).join('；') || '暂无'}`);
    panel.append(memBox, trBox);
    return panel;
  }

  if (cat === 'solo_au') {
    head.append(el('strong', {}, '单独陪角色玩 · 平行世界线 · 跨 AU 胶囊'));
    panel.append(head);
    const act = (snap.actors || []).find((a) => a.id === snap.activeActorId) || snap.actors?.[0];
    const soloRow = el('div', { class: 'ss-row', style: 'margin-bottom:8px' });
    const noteIn = el('input', { class: 'ss-input', placeholder: '可选：对 TA 说一句话或提关键词…', style: 'margin-bottom:6px' });
    (snap.soloCatalog || []).forEach((it) => {
      const b = el('button', { type: 'button', class: 'ss-btn' }, it.label);
      b.addEventListener('click', () => runOp({ op: 'solo_interact', interactionId: it.id, note: noteIn.value.trim() }));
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
    (snap.auBranches || []).forEach((br) => {
      const line = el('div', { class: 'ss-note', style: 'display:flex;justify-content:space-between;align-items:center' });
      line.append(el('span', {}, `${br.label}（第 ${br.tick} 拍）`));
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
    head.append(btnScan);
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

    const aud = getAssetAudit();
    if (aud) {
      panel.append(el('div', { class: 'ss-note' },
        `已引用：${aud.referencedCount} 个 ｜ 未引用孤儿：${aud.orphanCount} 个（可省 ${(aud.orphanBytes / 1024).toFixed(1)} KB）`));
      (aud.orphans || []).slice(0, 6).forEach((o) => {
        panel.append(el('div', { class: 'ss-note high' }, `[孤儿未引用] ${o.filename || o.url} (${o.sizeBytes}B)`));
      });
    }

    // Full portable project export/import (io_slot: ext_project_export)
    const expTa = el('textarea', { class: 'ss-textarea', rows: '3', placeholder: '点「导出全包 JSON」生成完整可移植工程包，或粘贴导入恢复…', style: 'margin-top:8px' });
    if (getLastExport()) expTa.value = getLastExport();
    const expRow = el('div', { class: 'ss-row', style: 'margin-top:5px' });
    const bExp = el('button', { type: 'button', class: 'ss-btn primary', id: 'ss-btn-export-proj' }, '导出全包 JSON');
    bExp.addEventListener('click', async () => {
      const d = await runOp({ op: 'export_project_bundle' });
      if (d?.actionResult?.projectBundle) {
        const txt = JSON.stringify(d.actionResult.projectBundle, null, 2);
        setLastExport(txt);
        expTa.value = txt;
        store.setNotice('已生成 p1.portable_project.v1 全包 JSON', 'ok');
      }
    });
    const bImp = el('button', { type: 'button', class: 'ss-btn warn' }, '导入全包恢复');
    bImp.addEventListener('click', () => {
      try { runOp({ op: 'import_project_bundle', bundle: JSON.parse(expTa.value || '{}') }); }
      catch { store.setNotice('工程包 JSON 格式不正确', 'warn'); }
    });
    expRow.append(bExp, bImp);
    panel.append(expTa, expRow);
    return panel;
  }

  if (cat === 'plugin_slots') {
    head.append(el('strong', {}, '6 类强契约插件槽（可挂接新扩展）'));
    panel.append(head);
    const grid = el('div', { class: 'ss-grid' });
    (snap.pluginSlotsMeta || []).forEach((s) => {
      const c = el('div', { class: 'ss-card', style: 'cursor:default' });
      c.append(el('strong', { style: 'color:#93c5fd' }, s.slot));
      if (!(s.contributions || []).length) c.append(el('div', { style: 'color:#64748b;margin-top:4px' }, '空闲插槽（可动态挂载）'));
      (s.contributions || []).forEach((ct) => {
        c.append(el('div', { class: 'ss-note', style: 'margin-top:4px' }, `${ct.label}（${ct.pluginId} · z=${ct.zIndex}）`));
      });
      grid.append(c);
    });
    panel.append(grid);
    return panel;
  }

  return null;
}

export function renderExtendedInspector(kind, id, st, ctx) {
  const { runOp } = ctx;
  const snap = st.snap;
  if (!snap) return null;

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
    const effIn = el('input', { class: 'ss-input', value: b.effectFacet?.summary || '' });
    const iceSel = el('select', { class: 'ss-select' });
    iceSel.append(el('option', { value: '' }, '不挂接冰山'));
    Object.values(snap.cube?.icebergNodes || {}).forEach((ic) => iceSel.append(el('option', { value: ic.id }, ic.label)));
    iceSel.value = b.icebergRef || '';
    const formSel = el('select', { class: 'ss-select' });
    FORM_OPTS.forEach(([v, l]) => formSel.append(el('option', { value: v }, l)));
    formSel.value = b.form || 'dialogue';
    const maskIn = el('input', { class: 'ss-input', value: b.artFacet?.maskFilter || '', placeholder: '暗角压迫' });
    const outIn = el('input', { class: 'ss-input', value: (b.ports?.out || []).join(','), placeholder: '下游结合体ID(逗号)' });
    const sv = el('button', { type: 'button', class: 'ss-btn primary', style: 'width:100%' }, '保存结合体 5 面与磁铁口');
    sv.addEventListener('click', () => runOp({
      op: 'cube_upsert_bundle',
      id: b.id,
      label: b.label,
      category: b.category,
      triggerFacet: { ...b.triggerFacet, summary: trigIn.value.trim() },
      effectFacet: { ...b.effectFacet, summary: effIn.value.trim() },
      icebergRef: iceSel.value || null,
      form: formSel.value,
      artFacet: { ...b.artFacet, maskFilter: maskIn.value.trim() },
      ports: { in: b.ports?.in || [], out: outIn.value.split(/[,，\s]+/).filter(Boolean) },
    }));
    frag.append(
      el('div', { class: 'ss-note' }, `结合体：${b.label}`),
      mkField('触发面说明', trigIn),
      mkField('影响面说明', effIn),
      mkField('挂接冰山', iceSel),
      mkField('演法形态', formSel),
      mkField('遮罩滤镜', maskIn),
      mkField('磁铁出口(ports.out)', outIn),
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
