// cube_shell.js - Unified RPG-style Function -> Category addon with REAL Canvas2D Monitor,
// procedural Web Audio foley/ambience, Plugin Manager, real local image upload, LLM auto-dispatch,
// and collapsible bottom PURE timeline dock (placement coords only, 60fps continuous playhead).

import { createStageCompositor } from './stage_compositor.js';
import { createStageAudio } from './stage_audio.js';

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
  let cubeCat = 'monitor'; // monitor | iceberg | bundle | art | composite | plugins
  let timelineOpen = false;
  let playheadTick = 0;
  let sampleResult = null;
  let lastCast = null;
  let pendingDraft = null;
  let statusText = '';
  let dispatchMode = '';
  let compositor = null;
  const audio = createStageAudio();

  const actions = topbar.querySelector('.bk-top-actions') || topbar;
  const btnDispatch = cbEl('button', { type: 'button', class: 'bk-btn primary', id: 'cb-btn-dispatch' }, '＋ 扔TXT/图');
  const btnCube = cbEl('button', { type: 'button', class: 'bk-btn', id: 'cb-btn-cube' }, '监视器 · 插件');
  actions.prepend(btnCube);
  actions.prepend(btnDispatch);

  const modalHost = cbEl('div', { id: 'cb-modal-host' });
  const dock = cbEl('aside', { class: 'cb-dock', id: 'cb-timeline-dock', 'aria-label': '纯摆放剪辑轴' });
  document.body.append(modalHost, dock);

  function syncAudioCfg(s) {
    const p = s?.pluginRegistry?.plugins?.core_audio_foley;
    const enabled = p ? p.enabled !== false : true;
    const muted = !enabled || Boolean(p?.params?.muted?.value);
    const vol = Number.isFinite(Number(p?.params?.volume?.value)) ? Number(p.params.volume.value) : 0.35;
    audio.setConfig({ muted, volume: vol });
  }

  function loadAndRender(body = null) {
    const p = body ? cbPost(body) : cbGet();
    return p.then((d) => {
      snap = d;
      syncAudioCfg(d);
      if (compositor) compositor.setStudio(d);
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

  function stopCompositor() {
    if (compositor) { compositor.stop(); compositor = null; }
  }

  function closeModal() {
    stopCompositor();
    modalHost.dataset.mode = '';
    modalHost.replaceChildren();
  }

  function uploadImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const r = await fetch('/api/assets/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              slot: 'bg',
              filename: file.name,
              dataUrl: String(reader.result || ''),
            }),
          });
          const d = await r.json();
          if (!r.ok || !d.url) reject(new Error(d.code || 'UPLOAD_FAILED'));
          else resolve(d.url);
        } catch (e) { reject(e); }
      };
      reader.onerror = () => reject(new Error('READ_FILE_FAILED'));
      reader.readAsDataURL(file);
    });
  }

  // 1. TXT + Assets Auto-Dispatch Modal (calls real LLM endpoint /api/studio/dispatch-llm)
  function renderDispatchModal() {
    stopCompositor();
    modalHost.dataset.mode = 'dispatch';
    modalHost.replaceChildren();
    const bg = cbEl('div', { class: 'bk-modal-bg' });
    const box = cbEl('div', { class: 'bk-modal', style: 'width:min(760px,100%)' });
    const head = cbEl('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(cbEl('strong', { style: 'color:#93c5fd' }, '扔进来 TXT 和素材图 → 先预览 6 栏分拣，勾选确认再入库'));
    const close = cbEl('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', closeModal);
    head.append(close);

    const taTxt = cbEl('textarea', {
      class: 'bk-textarea', rows: '4', id: 'cb-dispatch-txt',
      placeholder: '角色：阿岚、渡鸦\n地方：旧钟楼\n被锁住的铁门在雨夜传出谣言。\n推门过场动画：拿到钥匙靠近门打开，冷风惊动屋内人并留湿脚印。',
    });
    const taAssets = cbEl('input', {
      class: 'bk-input', id: 'cb-dispatch-assets', style: 'margin-top:6px',
      placeholder: '素材文件名（逗号分隔），例：铁门_关.png, 铁门_半开.png, 铁门_全开.png',
    });
    const row = cbEl('div', { class: 'bk-row', style: 'margin-top:8px' });
    const btnRule = cbEl('button', { type: 'button', class: 'bk-btn', id: 'cb-dispatch-preview' }, '快速离线分拣');
    btnRule.addEventListener('click', () => {
      dispatchMode = 'offline_rule';
      loadAndRender({ op: 'dispatch_preview', text: taTxt.value, assets: taAssets.value });
    });
    const btnLlm = cbEl('button', { type: 'button', class: 'bk-btn primary', id: 'cb-dispatch-llm' }, 'LLM 智能分拣');
    btnLlm.addEventListener('click', async () => {
      btnLlm.disabled = true;
      btnLlm.textContent = '正在调用 LLM…';
      try {
        const r = await fetch('/api/studio/dispatch-llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: taTxt.value, assets: taAssets.value }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.code || 'DISPATCH_FAILED');
        pendingDraft = d;
        dispatchMode = d.dispatchMode || 'offline_rule';
        renderDispatchModal();
      } catch (err) {
        statusText = `分拣失败：${err?.message || '未知'}`;
        renderDock();
        renderDispatchModal();
      }
    });
    row.append(btnLlm, btnRule);
    box.append(head, taTxt, taAssets, row);

    if (pendingDraft) {
      const modeZh = dispatchMode === 'llm_enhanced' ? '真 LLM 增强'
        : (dispatchMode === 'offline_rule_fallback' ? '离线规则保底（LLM 回退）' : '离线规则');
      box.append(cbEl('div', { class: 'bk-card-note', style: 'margin-top:6px' }, `[${modeZh}] ${pendingDraft.summary}`));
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
      const applyBtn = cbEl('button', {
        type: 'button', class: 'bk-btn warn', id: 'cb-dispatch-apply', style: 'margin-top:8px;width:100%',
      }, '确认把勾选项分拣入库（不覆盖已有内容）');
      applyBtn.addEventListener('click', () => {
        const draftToApply = pendingDraft;
        pendingDraft = null;
        loadAndRender({ op: 'dispatch_apply', draft: draftToApply }).then((d) => {
          statusText = `已分拣入库 ${d?.actionResult?.addedCount ?? 0} 项`;
          timelineOpen = true;
          cubeCat = 'monitor';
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

  // 2. Unified Function -> Category Studio Modal (Monitor / Iceberg / Bundle / Art+Upload / Composite / Plugins)
  function renderCubeModal() {
    stopCompositor();
    modalHost.dataset.mode = 'cube';
    modalHost.replaceChildren();
    const cube = snap?.cube || { icebergNodes: {}, facetBundles: {}, timelinePlacements: [], composites: {} };
    const bg = cbEl('div', { class: 'bk-modal-bg' });
    const box = cbEl('div', { class: 'bk-modal', style: 'width:min(920px,100%)' });
    const head = cbEl('div', { class: 'bk-row', style: 'justify-content:space-between' });
    head.append(cbEl('strong', { style: 'color:#93c5fd' }, '功能 → 分类 工作台（渲染监视器 · 冰山 · 结合体 · 真图遮罩 · 插件）'));
    const close = cbEl('button', { type: 'button', class: 'bk-btn' }, '关闭');
    close.addEventListener('click', closeModal);
    head.append(close);

    const catTabs = cbEl('div', { class: 'cb-cat-tabs' });
    [
      ['monitor', '监视器（实时合成）'],
      ['iceberg', '冰山暗线'],
      ['bundle', '多侧面结合体'],
      ['art', '美术遮罩（真传图）'],
      ['composite', '群组与选角槽'],
      ['plugins', '插件中心'],
    ].forEach(([id, lbl]) => {
      const b = cbEl('button', {
        type: 'button', class: `cb-cat-tab${cubeCat === id ? ' is-active' : ''}`, 'data-cb-cat': id,
      }, lbl);
      b.addEventListener('click', () => { cubeCat = id; renderCubeModal(); });
      catTabs.append(b);
    });
    box.append(head, catTabs);

    if (cubeCat === 'monitor') {
      const canvasWrap = cbEl('div', { class: 'cb-monitor-wrap' });
      const canvas = cbEl('canvas', { id: 'cb-monitor-canvas', width: '860', height: '360', class: 'cb-monitor-canvas' });
      const ctrl = cbEl('div', { class: 'bk-row', style: 'margin-top:8px;justify-content:space-between' });
      const leftC = cbEl('div', { class: 'bk-row', style: 'margin-bottom:0' });
      const btnPlay = cbEl('button', { type: 'button', class: 'bk-btn primary', id: 'cb-btn-play' }, '▶ 播放');
      const btnStop = cbEl('button', { type: 'button', class: 'bk-btn' }, '回到开头');
      const btnDoor = cbEl('button', { type: 'button', class: 'bk-btn' }, '试听门吱呀');
      const btnPulse = cbEl('button', { type: 'button', class: 'bk-btn' }, '试听警戒脉冲');
      const scrubLbl = cbEl('span', { class: 'bk-pill', id: 'cb-mon-tick' }, `t=${playheadTick.toFixed(2)}`);
      const speedSel = cbEl('select', { class: 'bk-select', style: 'width:auto' });
      [['0.5', '0.5x'], ['1', '1x'], ['2', '2x']].forEach(([v, l]) => speedSel.append(cbEl('option', { value: v }, l)));
      speedSel.value = '1';
      leftC.append(btnPlay, btnStop, speedSel, scrubLbl);
      const rightC = cbEl('div', { class: 'bk-row', style: 'margin-bottom:0' });
      rightC.append(btnDoor, btnPulse);
      ctrl.append(leftC, rightC);
      canvasWrap.append(canvas, ctrl);
      box.append(canvasWrap);

      compositor = createStageCompositor(canvas, {
        onFrame({ tick, frame, enteredDoor, playing }) {
          scrubLbl.textContent = `t=${tick.toFixed(2)} / ${playing ? '播放中' : '暂停'}`;
          playheadTick = tick;
          const lblEl = document.getElementById('cb-playhead-lbl');
          if (lblEl) lblEl.textContent = `播放头：第 ${tick.toFixed(1)} 拍`;
          if (playing && enteredDoor) audio.playDoorCreak();
          audio.updateAmbience(frame.weather.mode, frame.weather.intensity);
        },
      });
      compositor.setStudio(snap);
      compositor.setPlayhead(playheadTick);
      compositor.start();

      btnPlay.addEventListener('click', () => {
        const next = !compositor.isPlaying();
        compositor.setPlaying(next);
        btnPlay.textContent = next ? '⏸ 暂停' : '▶ 播放';
        audio.playTickClick();
      });
      btnStop.addEventListener('click', () => {
        compositor.setPlayhead(0);
        playheadTick = 0;
        audio.playTickClick();
      });
      speedSel.addEventListener('change', () => compositor.setSpeed(Number(speedSel.value) || 1));
      btnDoor.addEventListener('click', () => audio.playDoorCreak());
      btnPulse.addEventListener('click', () => audio.playPulse());
    } else {
      const grid = cbEl('div', { class: 'cb-grid' });
      if (cubeCat === 'iceberg') {
        const topRow = cbEl('div', { class: 'bk-row' });
        const bStep = cbEl('button', { type: 'button', class: 'bk-btn warn' }, '推进世界与冰山 +1 拍');
        bStep.addEventListener('click', () => loadAndRender({ op: 'tick_world', ticks: 1 }));
        const inLbl = cbEl('input', { class: 'bk-input', placeholder: '新暗线名（如：旧钟楼铁门）', style: 'flex:1 1 180px' });
        const bAdd = cbEl('button', { type: 'button', class: 'bk-btn plus' }, '＋ 加一条冰山');
        bAdd.addEventListener('click', () => {
          if (!inLbl.value.trim()) return;
          loadAndRender({
            op: 'cube_upsert_iceberg', label: inLbl.value.trim(), emergence: 20, ratePerTick: 12,
            passiveFactors: [{ target: 'scene.rumor', delta: 3 }],
          });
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
        if (!Object.keys(cube.icebergNodes || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '还没有冰山暗线。'));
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
          const hd = cbEl('div', { class: 'cb-card-head' });
          hd.append(cbEl('strong', {}, b.label), cbEl('span', { class: 'bk-pill cb-pill-keep' }, b.category));
          const f1 = cbEl('div', { class: 'cb-facet-box' }); f1.append(cbEl('strong', {}, '触发面：'), cbEl('span', {}, b.triggerFacet?.summary || '待设'));
          const f2 = cbEl('div', { class: 'cb-facet-box' }); f2.append(cbEl('strong', {}, '美术面：'), cbEl('span', {}, `${b.artFacet?.label || '默认'}（${(b.artFacet?.frames || []).length}帧）`));
          const f3 = cbEl('div', { class: 'cb-facet-box' }); f3.append(cbEl('strong', {}, '影响面：'), cbEl('span', {}, b.effectFacet?.summary || '无'));
          const formSel = cbEl('select', { class: 'bk-select', style: 'margin-top:4px' });
          FORM_OPTS.forEach(([v, l]) => formSel.append(cbEl('option', { value: v }, `演法形态：${l}`)));
          formSel.value = b.form || 'dialogue';
          formSel.addEventListener('change', () => loadAndRender({ op: 'cube_replace_facet', bundleId: b.id, facetName: 'form', value: formSel.value }));
          const placeBtn = cbEl('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:6px;width:100%' }, '摆到剪辑轴上（纯摆放）');
          placeBtn.addEventListener('click', () => {
            loadAndRender({ op: 'cube_place_timeline', refKind: 'bundle', refId: b.id, trackId: b.form === 'cutscene' ? 'trk_visual' : 'trk_event', startTick: playheadTick, duration: 3 });
            timelineOpen = true;
          });
          c.append(hd, f1, f2, f3, formSel, placeBtn);
          grid.append(c);
        });
      } else if (cubeCat === 'art') {
        Object.values(cube.facetBundles || {}).forEach((b) => {
          const c = cbEl('div', { class: 'cb-card' });
          c.append(cbEl('strong', { style: 'display:block;margin-bottom:6px;color:#c4b5fd' }, `${b.label} · 真图上传与遮罩面`));
          const frames = b.artFacet?.frames || [];
          const thumbRow = cbEl('div', { class: 'bk-row' });
          frames.forEach((fr) => {
            const cell = cbEl('div', { class: 'cb-thumb-cell' });
            if (fr.url) cell.append(cbEl('img', { src: fr.url, alt: fr.label || '', class: 'cb-thumb' }));
            cell.append(cbEl('small', {}, fr.label || fr.state || '帧'));
            thumbRow.append(cell);
          });
          const fileIn = cbEl('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', style: 'font-size:0.72rem;width:100%;margin:4px 0' });
          fileIn.addEventListener('change', async () => {
            const f = fileIn.files?.[0];
            if (!f) return;
            try {
              const url = await uploadImageFile(f);
              const nextFrames = [...frames, { state: `frame_${frames.length + 1}`, label: f.name.replace(/\.[^.]+$/, ''), url }];
              await loadAndRender({
                op: 'cube_replace_facet', bundleId: b.id, facetName: 'artFacet',
                value: { ...b.artFacet, label: b.artFacet?.label || '上传图组', frames: nextFrames },
              });
              statusText = `已上传并绑定图片：${f.name}`;
              renderDock();
            } catch (e) {
              statusText = `传图失败：${e?.message || '未知'}`;
              renderDock();
            }
          });
          const inMask = cbEl('input', { class: 'bk-input', value: b.artFacet?.maskFilter || '', placeholder: '遮罩/滤镜（如：暗角压迫）', style: 'margin-top:4px' });
          const sv = cbEl('button', { type: 'button', class: 'bk-btn primary', style: 'margin-top:6px;width:100%' }, '保存遮罩滤镜（不动条件与影响）');
          sv.addEventListener('click', () => loadAndRender({
            op: 'cube_replace_facet', bundleId: b.id, facetName: 'artFacet',
            value: { ...b.artFacet, maskFilter: inMask.value.trim() },
          }));
          c.append(thumbRow, fileIn, inMask, sv);
          grid.append(c);
        });
        if (!Object.keys(cube.facetBundles || {}).length) grid.append(cbEl('div', { class: 'cb-card' }, '先建一个结合体或扔素材分拣，即可上传真实图片绑定。'));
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
      } else if (cubeCat === 'plugins') {
        const reg = snap?.pluginRegistry?.plugins || {};
        Object.values(reg).forEach((pl) => {
          const c = cbEl('div', { class: 'cb-card' });
          const hd = cbEl('div', { class: 'cb-card-head' });
          hd.append(cbEl('strong', {}, pl.name), cbEl('span', { class: 'bk-pill cb-pill-keep' }, pl.category));
          c.append(hd, cbEl('div', { style: 'font-size:0.72rem;color:#94a3b8;margin-bottom:6px' }, pl.description));
          const tBtn = cbEl('button', {
            type: 'button', class: `bk-btn${pl.enabled ? ' primary' : ''}`, style: 'width:100%;margin-bottom:6px',
            'data-plugin-toggle': pl.id,
          }, pl.enabled ? '已启用（点停用）' : '已停用（点启用）');
          tBtn.addEventListener('click', () => loadAndRender({ op: 'plugin_toggle', pluginId: pl.id }));
          c.append(tBtn);
          Object.entries(pl.params || {}).forEach(([pk, spec]) => {
            const pr = cbEl('div', { class: 'bk-row', style: 'justify-content:space-between;font-size:0.72rem' });
            pr.append(cbEl('span', {}, spec.label || pk));
            if (spec.type === 'boolean') {
              const b = cbEl('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 8px' }, spec.value ? '开' : '关');
              b.addEventListener('click', () => loadAndRender({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: !spec.value }));
              pr.append(b);
            } else if (spec.type === 'select') {
              const sel = cbEl('select', { class: 'bk-select', style: 'width:120px' });
              (spec.options || []).forEach((o) => sel.append(cbEl('option', { value: o }, o)));
              sel.value = spec.value;
              sel.addEventListener('change', () => loadAndRender({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: sel.value }));
              pr.append(sel);
            } else {
              const inp = cbEl('input', { type: 'number', class: 'bk-input', style: 'width:80px', value: String(spec.value) });
              inp.addEventListener('change', () => loadAndRender({ op: 'plugin_set_param', pluginId: pl.id, paramKey: pk, value: Number(inp.value) }));
              pr.append(inp);
            }
            c.append(pr);
          });
          grid.append(c);
        });
      }
      box.append(grid);
    }

    bg.addEventListener('click', (e) => { if (e.target === bg) closeModal(); });
    bg.append(box);
    modalHost.append(bg);
  }

  // 3. Collapsible PURE Timeline Placement Dock (zero business logic on axis)
  function renderDock() {
    dock.replaceChildren();
    const cube = snap?.cube || { timelineTracks: [], timelinePlacements: [] };
    const head = cbEl('div', { class: 'cb-dock-head' });
    const left = cbEl('div', { class: 'bk-row', style: 'margin-bottom:0' });
    const toggle = cbEl('button', { type: 'button', class: 'bk-btn', id: 'cb-toggle-dock' }, timelineOpen ? '▾ 收起剪辑轴' : '▴ 展开剪辑轴（纯摆放）');
    toggle.addEventListener('click', () => { timelineOpen = !timelineOpen; renderDock(); });
    const pLeft = cbEl('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 8px' }, '◀');
    pLeft.addEventListener('click', () => {
      playheadTick = Math.max(0, playheadTick - 1);
      if (compositor) compositor.setPlayhead(playheadTick);
      loadAndRender({ op: 'cube_sample_tick', tick: playheadTick });
    });
    const pRight = cbEl('button', { type: 'button', class: 'bk-btn', style: 'padding:2px 8px' }, '▶');
    pRight.addEventListener('click', () => {
      playheadTick = Math.min(AXIS_MAX_TICKS, playheadTick + 1);
      if (compositor) compositor.setPlayhead(playheadTick);
      loadAndRender({ op: 'cube_sample_tick', tick: playheadTick });
    });
    left.append(toggle, pLeft, cbEl('span', { class: 'bk-pill', id: 'cb-playhead-lbl' }, `播放头：第 ${playheadTick.toFixed(1)} 拍`), pRight);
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
      lane.append(cbEl('div', { class: 'cb-playhead', style: `left:${Math.min(100, (playheadTick / AXIS_MAX_TICKS) * 100)}%` }));
      (cube.timelinePlacements || []).filter((p) => p.trackId === trk.id).forEach((p) => {
        const leftPct = Math.min(96, (p.startTick / AXIS_MAX_TICKS) * 100);
        const widthPct = Math.max(8, Math.min(100 - leftPct, (p.duration / AXIS_MAX_TICKS) * 100));
        const name = cube.facetBundles?.[p.refId]?.label || cube.icebergNodes?.[p.refId]?.label || p.refId;
        const clip = cbEl('div', {
          class: `cb-clip${trk.id === 'trk_visual' ? ' is-visual' : (p.refKind === 'iceberg' ? ' is-ice' : '')}`,
          style: `left:${leftPct}%;width:${widthPct}%`,
        });
        clip.append(cbEl('span', { style: 'overflow:hidden;text-overflow:ellipsis' }, name));
        const mvR = cbEl('button', { type: 'button', style: 'background:transparent;border:0;color:#fde68a;cursor:pointer;padding:0 2px', title: '右滑 +1 拍' }, '»');
        mvR.addEventListener('click', (ev) => { ev.stopPropagation(); loadAndRender({ op: 'cube_move_timeline', id: p.id, startTick: p.startTick + 1 }); });
        const rm = cbEl('button', { type: 'button', style: 'background:transparent;border:0;color:#fca5a5;cursor:pointer;padding:0 2px', title: '只撤下摆放' }, '×');
        rm.addEventListener('click', (ev) => { ev.stopPropagation(); loadAndRender({ op: 'cube_remove_timeline', id: p.id }); });
        clip.append(mvR, rm);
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
