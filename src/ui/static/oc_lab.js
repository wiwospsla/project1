// src/ui/static/oc_lab.js - Interactive Propagator Canvas for OC/Group/Event real-time simulation.
// Zero external dependencies; clean standalone module decoupled from mondstadt_rpg.js.
// Supports: drag nodes (recomputes proximity weights & propagates!), click edges (process/channel/delay),
// edit deep OC dossier (biography, philosophy value sliders, defense, blindSpot), and 3-branch foresight.

const EDGE_COLOR = {
  trust: '#34d399',
  suspicion: '#fbbf24',
  conceal: '#a78bfa',
  conflict: '#f87171',
  debt: '#fb923c',
  constrain: '#60a5fa',
};
const KIND_LABEL = { oc: '个体 OC', group: '群体/制度', event: '触发事件' };
const VALUE_KEYS = [
  ['autonomy', '自治'],
  ['pact', '契约'],
  ['order', '秩序'],
  ['loyalty', '情义'],
  ['selfProtect', '自保'],
];
const EDGE_LABELS = {
  trust: '信任', suspicion: '怀疑', conceal: '隐瞒', conflict: '冲突', debt: '恩情债', constrain: '制约',
};

function h(tag, attrs = {}, text = null) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text != null) el.textContent = String(text);
  return el;
}
function s(tag, attrs = {}, text = null) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text != null) el.textContent = String(text);
  return el;
}

async function requestOc(url, opts = {}) {
  const r = await fetch(url, opts);
  const data = await r.json();
  if (!r.ok) throw new Error(data.code || `HTTP_${r.status}`);
  return data;
}

function initOcLab() {
  const root = document.getElementById('oc-lab-root');
  if (!root) return;

  let graph = null;
  let ocRev;
  async function api(url, opts = {}) {
    try {
      if (opts.body) {
        if (!ocRev) throw new Error('请等待人物资料加载');
        opts.body = JSON.stringify({ ...JSON.parse(opts.body), expectedOcRev: ocRev });
      }
      return await requestOc(url, opts);
    } catch (error) {
      const conflict = error.message === 'STALE_OC_GRAPH';
      titleBox.querySelector('#oc-tick-lbl').textContent = conflict
        ? '其他窗口已修改人物资料。当前输入已保留，请先复制草稿，再载入最新资料。' : error.message;
      reload.hidden = false;
      throw error;
    }
  }
  let paramSchema = null;
  let futures = [];
  let lastProp = null;
  let selType = 'node';
  let selId = '';
  let linkMode = false;
  let linkFrom = '';
  let drag = null;

  // Build skeleton
  const bar = h('div', { class: 'oc-lab-bar' });
  const titleBox = h('div', {}, '');
  titleBox.append(
    h('span', { class: 'oc-lab-title' }, 'OC 关系与心理传播推演台'),
    h('span', { class: 'oc-lab-sub', id: 'oc-tick-lbl' }, '拖动节点 / 点连线看过程 / 零 LLM 实时推演'),
  );
  const acts = h('div', { class: 'oc-lab-actions' });
  const btnPulse = h('button', { type: 'button', class: 'oc-btn primary', id: 'oc-btn-pulse' }, '推演一拍');
  const btnLink = h('button', { type: 'button', class: 'oc-btn', id: 'oc-btn-link' }, '＋ 连线模式');
  const btnPreset = h('button', { type: 'button', class: 'oc-btn', id: 'oc-btn-preset' }, '切蒙德/DSMP图');
  const btnReset = h('button', { type: 'button', class: 'oc-btn', id: 'oc-btn-reset' }, '复位图');
  const reload = h('button', { type: 'button', class: 'oc-btn', id: 'oc-reload' }, '载入最新资料');
  reload.hidden = true;
  reload.onclick = () => api('/api/oc-sim/state').then(applyResp).catch(() => {});
  acts.append(btnPulse, btnLink, btnPreset, btnReset, reload);
  bar.append(titleBox, acts);

  const body = h('div', { class: 'oc-lab-body' });
  const wrap = h('div', { class: 'oc-canvas-wrap' });
  const svg = s('svg', { class: 'oc-svg', viewBox: '0 0 980 490', id: 'oc-svg' });
  const legend = h('div', { class: 'oc-canvas-legend' });
  Object.entries(EDGE_LABELS).forEach(([k, lbl]) => {
    const sp = h('span');
    sp.append(h('i', { class: 'oc-dot', style: `background:${EDGE_COLOR[k]}` }), lbl);
    legend.append(sp);
  });
  wrap.append(svg, legend);

  const drawer = h('aside', { class: 'oc-drawer', id: 'oc-drawer' });
  body.append(wrap, drawer);

  const foot = h('div', { class: 'oc-foot-strip', id: 'oc-foot' });
  root.replaceChildren(bar, body, foot);

  const renderSvg = () => {
    if (!graph) return;
    svg.replaceChildren();
    const defs = s('defs');
    Object.entries(EDGE_COLOR).forEach(([kind, color]) => {
      const m = s('marker', {
        id: `oc-arr-${kind}`, viewBox: '0 0 10 10', refX: '9', refY: '5',
        markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse',
      });
      m.append(s('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: color }));
      defs.append(m);
    });
    svg.append(defs);

    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    graph.edges.forEach((e) => {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) return;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ox = -dy / len * 20;
      const oy = dx / len * 20;
      const cx = mx + ox;
      const cy = my + oy;
      const endX = b.x - (dx / len) * 62;
      const endY = b.y - (dy / len) * 32;
      const dPath = `M ${a.x} ${a.y} Q ${cx} ${cy} ${endX} ${endY}`;
      const color = EDGE_COLOR[e.kind] || '#94a3b8';
      const g = s('g', { class: `oc-edge${selType === 'edge' && selId === e.id ? ' is-selected' : ''}` });
      g.append(
        s('path', { d: dPath, class: 'oc-edge-hit' }),
        s('path', {
          d: dPath, class: 'oc-edge-line', stroke: color,
          'stroke-width': Math.max(1.5, e.weight * 3.2),
          opacity: '0.82',
          'marker-end': `url(#oc-arr-${e.kind})`,
          'stroke-dasharray': e.kind === 'conceal' ? '5 4' : '',
        }),
        s('text', { x: cx, y: cy - 4, class: 'oc-edge-tag', 'text-anchor': 'middle' },
          `${EDGE_LABELS[e.kind] || e.kind} · ${e.channel} (${e.weight})`),
      );
      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selType = 'edge';
        selId = e.id;
        renderSvg();
        renderDrawer();
      });
      svg.append(g);
    });

    graph.nodes.forEach((n) => {
      const isSel = selType === 'node' && selId === n.id;
      const w = 132;
      const ht = 62;
      const fill = n.kind === 'group' ? '#162032' : (n.kind === 'event' ? '#261b26' : '#131b2b');
      const stroke = n.kind === 'group' ? '#38bdf8' : (n.kind === 'event' ? '#f59e0b' : '#94a3b8');
      const g = s('g', {
        class: `oc-node${isSel ? ' is-selected' : ''}`,
        transform: `translate(${n.x - w / 2}, ${n.y - ht / 2})`,
        'data-node-id': n.id,
      });
      g.append(
        s('rect', { width: w, height: ht, rx: n.kind === 'group' ? 14 : 9, fill, stroke, 'stroke-width': isSel ? 2.5 : 1.4 }),
        s('text', { x: 10, y: 20, fill: '#f8fafc', 'font-size': '12.5', 'font-weight': '600' }, n.label),
        s('text', { x: 10, y: 36, fill: '#94a3b8', 'font-size': '10' }, KIND_LABEL[n.kind] || n.kind),
        s('text', { x: 10, y: 52, fill: n.metrics.pressure >= 65 ? '#fca5a5' : '#93c5fd', 'font-size': '10' },
          `压${n.metrics.pressure} 凝${n.metrics.cohesion} 曝${n.metrics.exposure}`),
      );
      g.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        if (linkMode) {
          if (!linkFrom) {
            linkFrom = n.id;
            btnLink.textContent = `选目标(源:${n.label})`;
            return;
          }
          if (linkFrom !== n.id) {
            const fromId = linkFrom;
            linkFrom = '';
            linkMode = false;
            btnLink.textContent = '＋ 连线模式';
            api('/api/oc-sim/edit', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                op: 'upsert_edge', from: fromId, to: n.id, kind: 'suspicion',
                channel: '传闻', delay: 1, weight: 0.62, process: `${fromId} 影响 ${n.id}`,
              }),
            }).then(applyResp).catch(() => {});
          }
          return;
        }
        selType = 'node';
        selId = n.id;
        const pt = svg.createSVGPoint();
        pt.x = ev.clientX;
        pt.y = ev.clientY;
        const inv = pt.matrixTransform(svg.getScreenCTM().inverse());
        drag = { id: n.id, dx: n.x - inv.x, dy: n.y - inv.y, moved: false };
        g.setPointerCapture?.(ev.pointerId);
        renderSvg();
        renderDrawer();
      });
      g.addEventListener('pointermove', (ev) => {
        if (!drag || drag.id !== n.id) return;
        const pt = svg.createSVGPoint();
        pt.x = ev.clientX;
        pt.y = ev.clientY;
        const inv = pt.matrixTransform(svg.getScreenCTM().inverse());
        n.x = Math.max(70, Math.min(910, Math.round(inv.x + drag.dx)));
        n.y = Math.max(44, Math.min(446, Math.round(inv.y + drag.dy)));
        drag.moved = true;
        renderSvg();
      });
      g.addEventListener('pointerup', () => {
        if (!drag || drag.id !== n.id) return;
        const moved = drag.moved;
        const nx = n.x;
        const ny = n.y;
        drag = null;
        if (moved) {
          api('/api/oc-sim/edit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: 'move_node', nodeId: n.id, x: nx, y: ny }),
          }).then(applyResp).catch(() => {});
        }
      });
      svg.append(g);
    });
  };

  const renderDrawer = () => {
    drawer.replaceChildren();
    if (!graph) return;
    if (selType === 'edge') {
      const e = graph.edges.find((x) => x.id === selId);
      if (!e) return;
      const card = h('div', { class: 'oc-card' });
      card.append(h('h4', {}, `传导过程连线 · ${e.from} → ${e.to}`));
      const fKind = h('select');
      Object.entries(EDGE_LABELS).forEach(([k, l]) => {
        const opt = h('option', { value: k }, l);
        if (k === e.kind) opt.selected = true;
        fKind.append(opt);
      });
      const fCh = h('input', { value: e.channel || '传闻' });
      const fWt = h('input', { type: 'number', step: '0.05', min: '0.15', max: '1.2', value: e.weight });
      const fDelay = h('input', { type: 'number', step: '1', min: '0', max: '5', value: e.delay });
      const fFid = h('input', { type: 'number', step: '0.05', min: '0.1', max: '1.0', value: e.fidelity ?? 0.8 });
      const fHook = h('input', { type: 'number', step: '5', min: '0', max: '100', value: e.hookStrength ?? 20 });
      const fVis = h('select');
      [['private', '私密(仅当事)'], ['faction', '阵营内可见'], ['public', '公开传闻']].forEach(([vk, vl]) => {
        const opt = h('option', { value: vk }, vl);
        if (vk === (e.visibility || 'faction')) opt.selected = true;
        fVis.append(opt);
      });
      const fProc = h('textarea', { rows: '3' }, e.process || '');
      const wrapF = (lbl, el) => { const d = h('label', { class: 'oc-field' }, lbl); d.append(el); return d; };
      const bSave = h('button', { type: 'button', class: 'oc-btn primary' }, '保存并实时传导');
      const bDel = h('button', { type: 'button', class: 'oc-btn danger' }, '删除连线');
      bSave.addEventListener('click', () => {
        api('/api/oc-sim/edit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            op: 'upsert_edge', edgeId: e.id, from: e.from, to: e.to, kind: fKind.value,
            channel: fCh.value, weight: Number(fWt.value), delay: Number(fDelay.value),
            fidelity: Number(fFid.value), visibility: fVis.value, hookStrength: Number(fHook.value),
            process: fProc.value,
          }),
        }).then(applyResp).catch(() => {});
      });
      bDel.addEventListener('click', () => {
        api('/api/oc-sim/edit', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'delete_edge', edgeId: e.id }),
        }).then((res) => { selType = 'node'; selId = graph.nodes[0]?.id || ''; applyResp(res); }).catch(() => {});
      });
      const row = h('div', { class: 'oc-lab-actions' });
      row.append(bSave, bDel);
      card.append(
        wrapF('关系类型', fKind),
        wrapF('传播渠道', fCh),
        wrapF('影响权重 (0.15–1.2)', fWt),
        wrapF('延迟拍数 (0–5)', fDelay),
        wrapF('保真度 (0.1–1.0，失真程度)', fFid),
        wrapF('可见范围', fVis),
        wrapF('把柄/筹码强度 (0–100)', fHook),
        wrapF('传导过程描述', fProc),
        row,
      );
      drawer.append(card);
      return;
    }

    const n = graph.nodes.find((x) => x.id === selId) || graph.nodes[0];
    if (!n) return;

    const headC = h('div', { class: 'oc-card' });
    headC.append(h('h4', {}, `${n.label} · ${KIND_LABEL[n.kind] || n.kind}`));
    headC.append(h('div', { class: 'oc-kv' }, n.role || ''));
    const bars = h('div', { class: 'oc-bar-strip', style: 'margin-top:6px' });
    [
      ['压力', n.metrics.pressure], ['凝聚', n.metrics.cohesion],
      ['暴露', n.metrics.exposure], ['定力', n.metrics.resolve],
      ['戒备', n.metrics.alertness ?? 35], ['疲惫', n.metrics.fatigue ?? 20],
    ].forEach(([k, v]) => {
      const p = h('div', { class: 'oc-metric-pill' });
      p.append(h('span', {}, k), h('strong', {}, String(v)));
      bars.append(p);
    });
    headC.append(bars);
    drawer.append(headC);

    const valC = h('div', { class: 'oc-card' });
    valC.append(h('h4', {}, '多维参数面板（5 类数值 · 自动影响敏感度与阈值）'));
    const cats = (paramSchema && Array.isArray(paramSchema.nodeCategories))
      ? paramSchema.nodeCategories.filter((c) => c.id !== 'metrics')
      : [{ id: 'values', title: '② 哲学权重', fields: VALUE_KEYS.map(([key, label]) => ({ key, label, min: 0, max: 100, def: 50 })) }];
    const inputsByCat = {};
    cats.forEach((cat) => {
      const det = h('details', { style: 'margin-bottom:6px' });
      if (cat.id === 'values') det.setAttribute('open', '');
      det.append(h('summary', { style: 'cursor:pointer;font-size:0.71rem;color:#cbd5e1;margin-bottom:4px' }, cat.title));
      inputsByCat[cat.id] = {};
      (cat.fields || []).forEach((f) => {
        const curV = (n[cat.id] && n[cat.id][f.key] !== undefined) ? n[cat.id][f.key] : f.def;
      const row = h('div', { class: 'oc-slider-row', title: f.hint || '' });
      const inp = h('input', { type: 'number', min: String(f.min), max: String(f.max), value: String(curV) });
      inputsByCat[cat.id][f.key] = inp;
      row.append(h('span', {}, f.label), inp);
      det.append(row);
      });
      valC.append(det);
    });
    const fDef = h('textarea', { rows: '2' }, n.defense || '');
    const fBlind = h('textarea', { rows: '2' }, n.beliefs?.blindSpot || '');
    const mkL = (t, el) => { const d = h('label', { class: 'oc-field', style: 'margin-top:5px' }, t); d.append(el); return d; };
    const bSaveNode = h('button', { type: 'button', class: 'oc-btn primary' }, '应用全部参数并重算传导');
    bSaveNode.addEventListener('click', () => {
      const patch = { op: 'update_node', nodeId: n.id, defense: fDef.value, beliefs: { blindSpot: fBlind.value } };
      Object.entries(inputsByCat).forEach(([catId, map]) => {
        patch[catId] = {};
        Object.entries(map).forEach(([k, inp]) => { patch[catId][k] = Number(inp.value); });
      });
      api('/api/oc-sim/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }).then(applyResp).catch(() => {});
    });
    valC.append(mkL('受压防御机制', fDef), mkL('认知盲区（Role ≠ God View）', fBlind), bSaveNode);
    drawer.append(valC);

    const bioC = h('div', { class: 'oc-card' });
    bioC.append(h('h4', {}, `经历与心理印记 (${(n.biography || []).length})`));
    (n.biography || []).forEach((b) => {
      const item = h('div', { class: 'oc-bio-item' });
      item.append(h('div', {}, `[t=${b.t}] ${b.event}`), h('div', { class: 'oc-bio-scar' }, `印记：${b.scar}`));
      bioC.append(item);
    });
    const bEvt = h('input', { placeholder: '追加关键经历事件…' });
    const bScar = h('input', { placeholder: '留下的心理印记/执念…' });
    const bAddBio = h('button', { type: 'button', class: 'oc-btn' }, '＋ 记入经历并触发涟漪');
    bAddBio.addEventListener('click', () => {
      if (!bEvt.value.trim()) return;
      api('/api/oc-sim/edit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'update_node', nodeId: n.id, addBio: { event: bEvt.value, scar: bScar.value } }),
      }).then(applyResp).catch(() => {});
    });
    bioC.append(mkL('新经历', bEvt), mkL('新印记', bScar), bAddBio);
    drawer.append(bioC);

    if (lastProp && lastProp.deltas?.length) {
      const propC = h('div', { class: 'oc-card' });
      propC.append(h('h4', {}, `最近传导：${lastProp.sourceLabel}（个体 ${lastProp.individualCount} / 群体 ${lastProp.collectiveCount}）`));
      propC.append(h('div', { class: 'oc-kv', style: 'color:#fbbf24;margin-bottom:4px' }, lastProp.triggeredReaction || ''));
      lastProp.deltas.slice(0, 6).forEach((d) => {
        propC.append(h('div', { class: 'oc-delta-row' },
          `${d.label}: 压${d.pressure >= 0 ? '+' : ''}${d.pressure} 凝${d.cohesion >= 0 ? '+' : ''}${d.cohesion} (${(d.path || []).join('→')})`));
      });
      drawer.append(propC);
    }
  };

  const renderFooter = () => {
    foot.replaceChildren();
    (futures || []).forEach((f) => {
      const card = h('div', { class: 'oc-future' });
      card.append(
        h('strong', {}, f.label),
        h('div', { class: 'oc-kv' }, f.desc),
        h('div', { class: 'oc-kv', style: 'color:#93c5fd;margin-top:3px' }, (f.affectedSummary || []).join(' · ') || '—'),
        h('div', { class: 'oc-kv', style: 'color:#fbbf24;margin-top:2px' }, f.infoShift || ''),
      );
      foot.append(card);
    });
  };

  const applyResp = (res) => {
    if (!res || !res.graph) return;
    graph = res.graph;
    ocRev = res.ocRev;
    reload.hidden = true;
    if (res.paramSchema) paramSchema = res.paramSchema;
    if (Array.isArray(res.futures)) futures = res.futures;
    if (res.propagation) lastProp = res.propagation;
    else if (res.deltas) lastProp = res;
    if (!selId && graph.nodes[0]) selId = graph.nodes[0].id;
    const lbl = document.getElementById('oc-tick-lbl');
    if (lbl) lbl.textContent = `图预设=${graph.preset} · tick=${graph.tick} · 节点=${graph.nodes.length} · 连线=${graph.edges.length}`;
    renderSvg();
    renderDrawer();
    renderFooter();
  };

  btnPulse.addEventListener('click', () => {
    const srcId = (selType === 'node' && selId) || graph?.nodes?.[0]?.id || '';
    if (!srcId) return;
    api('/api/oc-sim/propagate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: srcId, impulse: 22, apply: true, reason: '手动推演一拍' }),
    }).then(applyResp).catch(() => {});
  });
  btnLink.addEventListener('click', () => {
    linkMode = !linkMode;
    linkFrom = '';
    btnLink.textContent = linkMode ? '请先点源节点…' : '＋ 连线模式';
  });
  btnPreset.addEventListener('click', () => {
    const next = graph?.preset === 'dsmp_s2' ? 'windblume' : 'dsmp_s2';
    api('/api/oc-sim/reset', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: next }),
    }).then((res) => { selType = 'node'; selId = res.graph.nodes[0]?.id || ''; applyResp(res); }).catch(() => {});
  });
  btnReset.addEventListener('click', () => {
    api('/api/oc-sim/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then((res) => { selType = 'node'; selId = res.graph.nodes[0]?.id || ''; applyResp(res); }).catch(() => {});
  });

  api('/api/oc-sim/state').then((res) => {
    selId = res.graph?.nodes?.[0]?.id || '';
    applyResp(res);
  }).catch(() => {});
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initOcLab, { once: true });
else initOcLab();
