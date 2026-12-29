let currentPortraitSlot = 'actor_venti';
let currentBgSlot = 'scene_windblume_plaza';
const VN_TRANSITION_KEY = 'p1_vn_transition_v1';
let transitionSpecs = {};
const hasTransition = (k) => Object.prototype.hasOwnProperty.call(transitionSpecs, k);
const readVnTransition = () => {
  try {
    const v = localStorage.getItem(VN_TRANSITION_KEY);
    return v && hasTransition(v) ? v : 'fade';
  } catch { return 'fade'; }
};
const state = {
  viewerId: 'player', opSeq: 1, fest: null, assets: null, textMapping: null, em: null, emFocusId: '',
  dir: null, activeOffer: null, trustBelief: 0.5,
  graph: null, selectedNodeId: null, manualExpr: null
};
function nextOp(prefix) { return `${prefix}_${Date.now()}_${state.opSeq++}`; }
function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text != null) node.textContent = String(text);
  return node;
}
const $ = id => document.getElementById(id);
function fmt(v) { return typeof v === 'string' ? v : JSON.stringify(v ?? null, null, 2); }
function plain(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(plain).filter(Boolean).join(' / ');
  if (typeof v === 'object') {
    const t = v.text ?? v.message ?? v.line ?? v.summary ?? v.description ?? v.reason;
    return t == null ? fmt(v) : plain(t);
  }
  return String(v);
}
function report(e) { $('dialogue-text').textContent = e.message ?? String(e); }
async function req(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    if (detail?.code === 'STALE_PROJECT') throw new Error(staleStageMessage);
    const reason = detail?.code ?? detail?.error ?? detail?.message;
    throw new Error(`${path} 失败 (${res.status})${reason == null ? '' : `：${fmt(reason)}`}`);
  }
  const data = res.status === 204 ? {} : await res.json();
  if (data.error) throw new Error(fmt(data.error));
  return data;
}
let stageProject, stageEpoch, pendingTurn;
const stageHeaders = () => stageProject ? {'X-P1-Project':stageProject} : {};
const staleStageMessage = '工程已切换，本次操作未提交。请切回原工程，输入仍保留。';
function post(path, body = {}) {
  const headers = { 'Content-Type':'application/json', ...(path.startsWith('/api/rp/') ? stageHeaders() : {}) };
  return req(path, { method: 'POST', headers, body: JSON.stringify(body) });
}
let pending = Promise.resolve();
function enqueue(task, onError = report) { pending = pending.then(task).catch(onError); return pending; }
function onClick(node, action) { node.addEventListener('click', e => { e.preventDefault(); action(); }); }
function btn(text, action) { const node = el('button', text, { type: 'button' }); onClick(node, action); return node; }
async function loadEmergence() {
  const data = await req(`/api/emergence/state?focusId=${encodeURIComponent(state.emFocusId)}`, { cache: 'no-store' });
  state.em = data;
  renderEmergence();
  return '自然涌现状态已刷新。';
}
function renderEmergence() {
  const lanes = state.em?.lanes ?? {};
  const metrics = lanes.metrics ?? {};
  const hash = String(state.em?.emergenceHash || '').slice(0, 8);
  $('em-metrics').textContent =
    `Tick ${lanes.tick} · 堆 ${metrics.heapSize} · 累计气泡 ${metrics.totalPopped} · 哈希 ${hash}`;
  const streams = lanes.streams ?? lanes;
  const names = { story: '故事流', event: '事件流', task: '任务流' };
  const target = $('em-route-target');
  const previousTarget = target.value;
  const options = [];
  const rows = Object.entries(names).map(([key, name]) => {
    const stream = Array.isArray(streams)
      ? streams.find(s => (s.name ?? s.stream ?? s.id ?? s.key) === key)
      : streams[key];
    const row = el('div', null, { class: 'em-lane' });
    row.append(el('strong', name, { class: 'em-lane-label' }));
    for (const n of stream?.nodes ?? []) {
      const text = `${n.label} [${n.p}/${n.threshold}] → ${n.targetId || '终点'}`;
      const bubble = el('button', text, {
        type: 'button',
        class: 'em-bubble ' + (n.scale === 'macro' ? 'em-macro' : 'em-micro')
      });
      onClick(bubble, () => {
        state.emFocusId = n.id;
        $('em-node-id').value = n.id;
        target.value = n.id;
        $('em-status').textContent = `${n.label} (${n.id}) · 当前速率 ${n.rate} · 目标 ${n.targetId || '终点'}`;
      });
      row.append(bubble);
      options.push(el('option', n.label + ' (' + n.id + ')', { value: n.id }));
    }
    return row;
  });
  $('em-lanes').replaceChildren(...rows);
  target.replaceChildren(...options);
  if (options.some(option => option.value === previousTarget)) target.value = previousTarget;
  const bubbles = lanes.latestBubbles ?? state.em?.latestBubbles ?? lanes.bubbles ?? state.em?.bubbles ?? [];
  $('em-bubbles').textContent = bubbles.map(b =>
    `#${b.id} t=${b.tick} [${b.stream}/${b.scale}] ${b.sourceId} (p=${b.pAtPop}) → ${b.targetId || '无'}`
  ).join('\n');
}
async function updateEmergence(path, body) {
  const data = await post(path, body);
  state.em = data;
  renderEmergence();
  return '自然涌现状态已更新。';
}
function renderDirectorPanel() {
  $('stag-out').textContent = '信任信念 p = ' + Number(state.trustBelief ?? 0.5).toFixed(2);
  const o = state.activeOffer;
  $('dir-offer-out').textContent = o
    ? `当前提议：${o.label} (${o.eventId}) | 截止 Tick ${o.deadlineTick}`
    : `待处理提议数：${Object.keys(state.dir?.pendingOffers ?? {}).length}`;
}
function updateDirectorState(data) {
  state.dir = data.director ?? data.dir ?? data.state ?? data;
  state.trustBelief = data.trustBelief ?? state.dir.trustBelief ?? state.trustBelief ?? 0.5;
  const activeOfferId = state.dir.activeOfferId;
  const offers = state.dir.pendingOffers ?? {};
  state.activeOffer = activeOfferId == null ? null
    : offers[activeOfferId] ?? Object.values(offers).find(o => o.eventId === activeOfferId) ?? null;
}
async function loadDirector() {
  const data = await req('/api/director/state', { cache: 'no-store' });
  updateDirectorState(data);
  renderDirectorPanel();
}
async function dirSync() {
  const data = await post('/api/director/sync', {});
  updateDirectorState(data);
  renderDirectorPanel();
  return $('dir-offer-out').textContent;
}
async function dirOffer() {
  const data = await post('/api/director/offer', {});
  updateDirectorState(data);
  state.activeOffer = data.offer ?? null;
  renderDirectorPanel();
  return $('dir-offer-out').textContent;
}
async function dirResolve(choice) {
  const eventId = state.activeOffer?.eventId;
  if (!eventId) return '当前没有可处理的提议';
  const data = await post('/api/director/resolve', { eventId, choice });
  updateDirectorState(data);
  state.activeOffer = null;
  renderDirectorPanel();
  return $('dir-offer-out').textContent;
}
async function playStag(playerAction) {
  const partnerAction = (state.trustBelief ?? 0.5) >= 0.5 ? 'cooperate' : 'solo';
  const data = await post('/api/director/stag-hunt', { playerAction, partnerAction });
  state.trustBelief = data.trustBelief;
  renderDirectorPanel();
  return `本局 (${playerAction} vs ${partnerAction}) → 收益 ${data.round.playerPayoff}:${data.round.partnerPayoff}` +
    ` · 新信念 p=${Number(data.trustBelief).toFixed(2)}`;
}
async function quickOffer() {
  await dirSync();
  const summary = await dirOffer();
  return `气泡已同步 · ${summary}`;
}
async function quickStag(playerAction) {
  return playStag(playerAction);
}
async function checkProposition() {
  const rawText = $('prop-text').value;
  const data = await post('/api/director/proposition', {
    rawText, facts: { promised: false, present: true, materialsReady: true }
  });
  const polarity = data.candidate?.polarity ?? data.proposition?.polarity ?? data.polarity ?? 'unknown';
  const confirmed = data.candidate?.confirmed === true;
  const result = data.evaluation?.derivation ?? data.derived ?? data.derivation ?? data.result ?? data;
  const output = `极性：${plain(polarity)} / 自动确认=${confirmed} / 推导结果：${plain(result)}`;
  $('prop-out').textContent = output;
  return output;
}
async function loadAll() {
  const [festData, snapData, graphData] = await Promise.all([
    req(`/api/festival/state?viewerId=${encodeURIComponent(state.viewerId)}`, { cache: 'no-store' }),
    req('/snapshot', { cache: 'no-store' }),
    req('/api/festival/narrative-graph?actorFilter=all', { cache: 'no-store' })
  ]);
  state.fest = festData.festival ?? festData.fest ?? festData;
  state.assets = snapData.assets ?? snapData.snapshot?.assets ?? snapData.snap?.assets ?? {};
  state.textMapping = snapData.textMapping ?? snapData.snapshot?.textMapping ?? snapData.snap?.textMapping ?? {};
  state.graph = graphData.graph ?? graphData.narrativeGraph ?? graphData;
  renderAll();
  renderConstellation();
  renderSwitches();
  applyExpression(state.manualExpr || state.graph?.activeExpression || 'neutral');
  if ($('emergence-panel')) {
    await loadEmergence().catch(e => { $('em-status').textContent = e.message ?? String(e); });
  }
  if ($('storylet-stag-panel')) {
    await loadDirector().catch(e => { $('dir-offer-out').textContent = e.message ?? String(e); });
  }
}
function enterTheater(openDirector = false) {
  const splash = $('hero-splash');
  const theater = $('theater');
  if (splash) {
    splash.classList.add('zoom-out');
    splash.hidden = true;
  }
  if (theater) {
    theater.classList.remove('theater-hidden');
    theater.classList.add('theater-entered');
  }
  if (openDirector && $('governor-hud')?.hidden) toggleDirector();
}
function renderConstellation() {
  const graph = state.graph ?? {};
  const nodes = graph.constellationNodes ?? [];
  const edges = graph.constellationEdges ?? [];
  const switches = graph.switches ?? {};
  const stages = graph.storyStages ?? [];
  const strip = $('story-stage-strip');
  if (strip) {
    const pills = stages.map(stage => {
      const label = stage.label ?? stage.title ?? stage.name ?? stage.id ?? stage;
      const active = stage.active ?? stage.current ?? false;
      const pill = el('span', label, { class: 'stage-pill' + (active ? ' active' : '') });
      if (active) pill.setAttribute('aria-current', 'step');
      return pill;
    });
    strip.replaceChildren(...pills);
  }
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (state.selectedNodeId != null) {
    const selected = byId.get(state.selectedNodeId);
    if (!selected) {
      state.selectedNodeId = null;
      if ($('node-bubble')) $('node-bubble').hidden = true;
    } else if ($('node-bubble') && !$('node-bubble').hidden) {
      openNodeBubble(selected);
    }
  }
  const svg = $('constellation-svg') ?? $('constellation-map') ?? document.querySelector('svg.constellation');
  if (!svg) return;
  function svgEl(tag, attrs, text) {
    const element = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
    if (text != null) element.textContent = String(text);
    return element;
  }
  const children = [];
  for (const edge of edges) {
    const from = byId.get(edge.from ?? edge.source ?? edge.fromId);
    const to = byId.get(edge.to ?? edge.target ?? edge.toId);
    if (!from || !to) continue;
    const x1 = Number(from.x);
    const y1 = Number(from.y);
    const x2 = Number(to.x);
    const y2 = Number(to.y);
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
    const broken = edge.relation === 'dusk_mutex' && switches.promise_broken;
    children.push(svgEl('line', {
      class: 'star-edge' + (broken ? ' broken' : ''), x1, y1, x2, y2
    }));
    children.push(svgEl('text', {
      class: 'star-edge-label', x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 8, 'text-anchor': 'middle'
    }, edge.label ?? edge.relation ?? ''));
  }
  for (const node of nodes) {
    const x = Number(node.x);
    const y = Number(node.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const group = svgEl('g', {
      class: `star-node stage-${node.stage}`,
      transform: `translate(${x} ${y})`,
      role: 'button', tabindex: 0, 'aria-label': node.title, 'data-node-id': node.id
    });
    group.append(
      svgEl('circle', { r: 34, fill: 'none', stroke: 'rgba(212,178,114,0.2)' }),
      svgEl('circle', { class: 'core', r: 24 }),
      svgEl('text', { class: 'label', x: 0, y: 49, 'text-anchor': 'middle' }, node.title),
      svgEl('text', { class: 'sub', x: 0, y: 67, 'text-anchor': 'middle' }, `${node.actorId} · ${node.effect}`)
    );
    const select = () => {
      state.selectedNodeId = node.id;
      openNodeBubble(node);
    };
    onClick(group, select);
    group.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      select();
    });
    children.push(group);
  }
  svg.replaceChildren(...children);
}
function openNodeBubble(node) {
  const bubble = $('node-bubble');
  if (!bubble) return;
  $('bubble-title').textContent = node.title;
  $('bubble-meta').textContent =
    `流：${node.flow} ｜ 时段：${node.slot} ｜ 作用：${node.effect} ｜ 主体：${node.actorId}`;
  $('bubble-triggers').textContent = '触发：' + (node.triggers || []).join('、');
  bubble.hidden = false;
}
function festivalAction(type, nodeId) {
  if (nodeId == null) return;
  const node = state.graph?.constellationNodes?.find(item => item.id === nodeId);
  const inviteId = node?.inviteId ?? nodeId;
  return enqueue(() => {
    if (type === 'LISTEN_RUMOR') return sendAction('OBSERVE_RUMOR', inviteId);
    if (type === 'WITNESS') return sendAction('WITNESS_EVENT', null, inviteId);
    return sendAction(type, inviteId);
  });
}
function renderSwitches() {
  const out = $('rm-switches-out');
  if (!out) return;
  const switches = state.graph?.switches ?? {};
  const variables = state.graph?.variables ?? {};
  const keys = ['has_dusk_promise', 'promise_broken', 'substitute_needed', 'secret_seen', 'poem_submitted'];
  const chips = keys.map(key => {
    const enabled = Boolean(switches[key]);
    return el('span', `${key}: ${enabled ? 'ON' : 'OFF'}`, {
      class: 'rm-chip ' + (enabled ? 'on' : 'off')
    });
  });
  for (const key of ['act', 'fact_count', 'poem_count']) {
    chips.push(el('span', `${key}: ${variables[key] ?? 0}`, { class: 'rm-chip variable' }));
  }
  out.replaceChildren(...chips);
}
function applyExpression(expr) {
  const names = {
    neutral: '平静', happy: '欣悦', joyful: '欣悦', joy: '欣悦', smile: '欣悦',
    thoughtful: '沉思', thinking: '沉思', think: '沉思', pensive: '沉思', contemplative: '沉思',
    sad: '怅然', wistful: '怅然', melancholy: '怅然', regret: '怅然',
    surprised: '惊觉', surprise: '惊觉', startled: '惊觉', alert: '惊觉', shocked: '惊觉'
  };
  const label = Object.hasOwn(names, expr) ? names[expr] : names.neutral;
  const badge = $('expression-badge');
  const caption = $('portrait-caption');
  if (badge) badge.textContent = `神态 · ${label}`;
  if (caption) caption.textContent = `神态 · ${label}`;
  for (const button of document.querySelectorAll('#expression-switcher button[data-expr]')) {
    button.setAttribute('aria-pressed', String(button.dataset.expr === expr));
  }
  const slots = state.assets?.slots ?? {};
  const url = slots['portrait_' + expr]?.url || slots.portrait?.url;
  if (url && $('rival-portrait')) $('rival-portrait').src = url;
}
function playBgm(url, refresh = false) {
  const player = $('bgm-player');
  if (!player || !url) return;
  if (!refresh && player.getAttribute('src') === url) return;
  player.src = url;
  player.play()?.catch(() => {});
}
function renderAll() {
  const fest = state.fest ?? {};
  const view = fest.view ?? {};
  const assets = state.assets ?? {};
  const slots = assets.slots ?? {};
  if (slots.bg?.url) $('stage-bg').src = slots.bg.url;
  if (slots.bg?.url && $('hero-bg')) $('hero-bg').src = slots.bg.url;
  if (slots.portrait?.url) $('rival-portrait').src = slots.portrait.url;
  if (slots.avatar?.url) $('player-avatar').src = slots.avatar.url;
  if (slots.bgm?.url) playBgm(slots.bgm.url);
  const actNum = fest.currentAct ?? fest.act ?? 1;
  const actNames = ['', '启', '会', '散'];
  if ($('festival-act')) $('festival-act').textContent = `第 ${actNum} 幕 · ${actNames[actNum] ?? ''}`;
  const commits = view.visibleCommitments ?? {};
  const slotTags = Object.entries(commits).map(([s, c]) => `${s}:${c.inviteId}`).join(', ') || '空闲';
  if ($('festival-slot')) $('festival-slot').textContent = `已约: ${slotTags}`;
  if ($('viewer-label')) $('viewer-label').textContent = `视角: ${state.viewerId}`;
  $('dialogue-text').textContent = plain(view.summaryLine) || '风花节邀约正在进行中。';
  const causalEl = $('dialogue-causal');
  if (view.causalTrace == null) { causalEl.hidden = true; causalEl.textContent = ''; }
  else { causalEl.hidden = false; causalEl.textContent = plain(view.causalTrace); }
  renderInvites(view.visibleInvites ?? []);
  renderDetail(view);
  const governor = $('governor-hud');
  if (!governor.hidden) {
    const hash = String(fest.worldHash ?? '').slice(0, 8);
    $('world-hash-badge').textContent = hash ? `世界哈希: ${hash}` : '';
  }
}
function renderInvites(invites) {
  const cards = invites.map(inv => {
    const card = el('div', null, { class: 'invite-card' });
    const title = el('div', inv.title ?? inv.eventTitle ?? inv.id, { class: 'invite-title' });
    const slotBadge = el('span', `时段 ${inv.slot ?? '?'}`, { class: 'slot-badge' });
    const rumorEl = el('div', `传闻：${plain(inv.rumor ?? '无')}`, { class: 'invite-rumor' });
    const nodes = [title, slotBadge, rumorEl];
    const committed = inv.committed ?? false;
    const observed = inv.observed ?? false;
    if (inv.visibility === 'private') nodes.push(el('span', '私密', { class: 'privacy-badge' }));
    if (committed || observed) {
      const truthEl = el('div', `真相：${plain(inv.truth ?? '未知')}`, { class: 'invite-truth' });
      nodes.push(truthEl);
    }
    const btnWrap = el('div', null, { class: 'invite-buttons' });
    btnWrap.append(
      btn('听传闻', () => sendAction('OBSERVE_RUMOR', inv.id)),
      btn('答应', () => sendAction('ACCEPT_INVITE', inv.id)),
      btn('改约至此', () => sendAction('RESCHEDULE_INVITE', inv.id)),
      btn('见证', () => sendAction('WITNESS_EVENT', null, inv.id))
    );
    nodes.push(btnWrap);
    card.replaceChildren(...nodes);
    return card;
  });
  $('invite-list').replaceChildren(...cards);
}
function renderDetail(view) {
  const commitments = Object.entries(view.visibleCommitments ?? {});
  const memory = view.memoryLines ?? [];
  const causal = view.causalTrace;
  const facts = view.visibleFacts ?? [];
  $('detail-commitments').textContent = commitments.length
    ? commitments.map(([s, c]) => `${s} → ${c.inviteId} (${c.actorId})`).join('\n') : '暂无约定。';
  $('detail-memory').textContent = memory.length ? memory.map(plain).join('\n') : '暂无回响记忆。';
  $('detail-causal').textContent = causal ? plain(causal) : '当前已隐藏因果链。';
  $('detail-facts').textContent = facts.length
    ? facts.map(f => `${f.kind}: ${f.inviteId ?? f.targetRef ?? f.poemId ?? f.act ?? ''}`).join('\n') : '暂无可见事实。';
}
async function sendAction(type, inviteId = null, targetRef = null) {
  const opId = nextOp(type);
  const body = { opId, actorId: state.viewerId, type };
  if (inviteId != null) body.inviteId = inviteId;
  if (targetRef != null) body.targetRef = targetRef;
  try {
    await post('/api/festival/action', body);
    await loadAll();
  } catch (e) {
    if (e.message && e.message.includes('400')) {
      const msg = e.message.includes('SLOT_ALREADY_COMMITTED')
        ? '该时段已有约定，请先点"改约至此"明确承担爽约后果。'
        : e.message;
      $('dialogue-text').textContent = msg;
    } else { throw e; }
  }
}
function submitPoem() {
  const text = $('poem-input').value.trim();
  const tagsRaw = $('poem-tags').value.trim();
  const tags = tagsRaw ? tagsRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [];
  if (!text) { report(new Error('请输入诗文内容。')); return; }
  enqueue(async () => {
    const opId = nextOp('SUBMIT_POEM');
    await post('/api/festival/action', { opId, actorId: state.viewerId, type: 'SUBMIT_POEM', text, tags });
    await loadAll();
    $('poem-input').value = '';
    $('poem-tags').value = '';
  });
}
function advanceAct() {
  enqueue(async () => {
    const opId = nextOp('ADVANCE_ACT');
    await post('/api/festival/action', { opId, actorId: state.viewerId, type: 'ADVANCE_ACT' });
    await loadAll();
  });
}
function resetFest() {
  enqueue(async () => { await post('/api/festival/reset'); await loadAll(); });
}
function toggleDetail() {
  const drawer = $('detail-drawer');
  const btn = $('btn-toggle-detail');
  drawer.hidden = !drawer.hidden;
  btn.setAttribute('aria-expanded', String(!drawer.hidden));
}
function toggleDirector() {
  const hud = $('governor-hud');
  const btn = $('btn-toggle-director');
  hud.hidden = !hud.hidden;
  if (hud.hidden) hud.inert = true; else {
    hud.inert = false;
    hud.removeAttribute('inert');
    const hash = String(state.fest?.worldHash ?? '').slice(0, 8);
    if (hash && $('world-hash-badge')) $('world-hash-badge').textContent = `世界哈希: ${hash}`;
  }
  btn.setAttribute('aria-expanded', String(!hud.hidden));
}
function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      const comma = data.indexOf(',');
      if (comma < 0) reject(new Error('无法读取文件数据。'));
      else resolve(data.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败。'));
    reader.onabort = () => reject(new Error('文件读取已取消。'));
    reader.readAsDataURL(file);
  });
}
function bindOp(btnId, statusId, operation) {
  const ctrl = $(btnId);
  const status = $(statusId);
  onClick(ctrl, () => {
    if (ctrl.disabled) return;
    ctrl.disabled = true;
    status.textContent = '处理中…';
    enqueue(async () => {
      try { status.textContent = await operation(); } finally { ctrl.disabled = false; }
    }, e => { status.textContent = e.message ?? String(e); });
  });
}
async function uploadAsset() {
  const slot = $('asset-slot').value;
  const file = $('asset-file').files?.[0];
  if (!file) throw new Error('请先选择图片文件。');
  const dataBase64 = await readBase64(file);
  const data = await post('/api/assets/upload', { slot, filename: file.name, mime: file.type, dataBase64 });
  const assets = data.assets ?? data.snapshot?.assets ?? data.snap?.assets ?? {};
  const updated = assets.slots?.[slot] ?? data.asset ?? data.slot ?? {};
  const url = updated.url ?? data.url;
  if (url) {
    const prev = state.assets ?? {};
    const slots = { ...prev.slots, ...assets.slots, [slot]: { url } };
    state.assets = { ...prev, ...assets, slots };
    if (slot === 'bg') $('stage-bg').src = url;
    if (slot === 'bg' && $('hero-bg')) $('hero-bg').src = url;
    if (slot === 'portrait') $('rival-portrait').src = url;
    if (slot === 'portrait' || slot.startsWith('portrait_')) {
      applyExpression(state.manualExpr || state.graph?.activeExpression || 'neutral');
    }
    if (slot === 'avatar') $('player-avatar').src = url;
    if (slot === 'bgm') playBgm(url, true);
  } else { await loadAll(); }
  return `素材上传成功：${file.name}`;
}
async function applyPhil() {
  const actorId = $('phil-actor').value.trim();
  const philosophyText = $('phil-text').value.trim();
  if (!actorId || !philosophyText) throw new Error('请填写角色ID和哲学文本。');
  const data = await post('/api/festival/actor', { actorId, philosophyText });
  const matched = (data.matchedRules ?? []).map(r => `${r.rule}(${r.dim}+${r.delta})`);
  const weights = data.actor?.philosophy ?? {};
  const lines = [`匹配规则：${matched.length ? matched.join(', ') : '无'}`, `哲学权重：${fmt(weights)}`];
  return lines.join('\n');
}
async function autoTick() {
  const actorId = $('phil-actor').value.trim();
  if (!actorId) throw new Error('请填写角色ID。');
  const data = await post('/api/festival/auto-tick', { actorId });
  await loadAll();
  const d = data.autonomousDecision ?? {};
  return `自动演化完成：${d.actorId ?? actorId} → ${d.actionType ?? 'UNKNOWN'}`;
}
function readNum(input) {
  const value = Number(input.value);
  if (!input.reportValidity() || !input.value.trim() || !Number.isFinite(value)) throw new Error('请输入有效的数值。');
  return value;
}
async function applyTM() {
  const pov = $('tm-pov').value;
  const causalLayer = $('tm-causal').value;
  const detailLevel = $('tm-detail').value;
  const memoryWindow = readNum($('tm-memory'));
  const focusFilter = $('tm-focus').value;
  const data = await post('/api/text-mapping', { pov, causalLayer, detailLevel, memoryWindow, focusFilter });
  await loadAll();
  const hash = String(state.fest?.worldHash ?? '').slice(0, 8);
  return `文本映射已更新，世界哈希: ${hash}`;
}
async function runOverlay() {
  const condText = $('ov-conds').value.trim();
  if (!condText) throw new Error('请输入条件JSON。');
  const conditions = JSON.parse(condText);
  const data = await post('/api/festival/overlay', { conditions, opts: { mode: 'explain' } });
  return fmt(data);
}
function fetchChunk(inviteId) {
  return req(`/api/festival/chunk/export?inviteId=${encodeURIComponent(inviteId)}`, { cache: 'no-store' });
}
async function exportChunk() {
  const data = await fetchChunk($('chunk-invite-id').value);
  $('chunk-json').value = JSON.stringify(data.chunk, null, 2);
  return '已导出 ' + data.chunk.inviteId + ' (sha=' + data.chunk.sha256.slice(0, 8) + ')';
}
async function detachChunk() {
  const inviteId = $('chunk-invite-id').value;
  await post('/api/festival/chunk/detach', { inviteId });
  await loadAll();
  return '已摘出 ' + inviteId;
}
async function importChunk() {
  const chunk = JSON.parse($('chunk-json').value);
  const data = await post('/api/festival/chunk/import', { chunk });
  await loadAll();
  return '已安全导入 ' + data.inviteId;
}
async function mergeChunks() {
  const [c1, c2] = await Promise.all([
    fetchChunk('inv_dusk_bard'),
    fetchChunk('inv_morning_poem')
  ]);
  const data = await post('/api/festival/chunk/merge', {
    chunks: [c1.chunk, c2.chunk], bundleTitle: '风花双事件合辑'
  });
  const bundle = data.bundle ?? data;
  $('chunk-json').value = JSON.stringify(bundle, null, 2);
  return '已合并 2 个独立事件包';
}
async function splitChunk() {
  const bundle = JSON.parse($('chunk-json').value);
  const res = await post('/api/festival/chunk/split', { bundle });
  $('chunk-json').value = JSON.stringify(res.chunks[0], null, 2);
  return '已拆回 ' + res.chunks.length + ' 个单事件快照';
}
function viewerChange() { state.viewerId = $('viewer-select').value; enqueue(() => loadAll()); }
function bindTheater() {
  const enter = $('btn-enter-stage') ?? $('btn-enter-theater') ?? $('btn-hero-enter') ?? $('hero-btn-enter');
  const director = $('btn-enter-director') ?? $('btn-hero-director') ?? $('hero-btn-director');
  if (enter) onClick(enter, () => enterTheater());
  if (director) onClick(director, () => enterTheater(true));
  const actions = {
    'bubble-btn-rumor': 'LISTEN_RUMOR',
    'bubble-btn-accept': 'ACCEPT_INVITE',
    'bubble-btn-resched': 'RESCHEDULE_INVITE',
    'bubble-btn-witness': 'WITNESS'
  };
  for (const [id, type] of Object.entries(actions)) {
    if ($(id)) onClick($(id), () => festivalAction(type, state.selectedNodeId));
  }
  if ($('bubble-btn-close')) {
    onClick($('bubble-btn-close'), () => {
      $('node-bubble').hidden = true;
      state.selectedNodeId = null;
    });
  }
  for (const button of document.querySelectorAll('#expression-switcher button[data-expr]')) {
    onClick(button, () => {
      const expr = button.dataset.expr;
      state.manualExpr = expr === 'auto' ? null : expr;
      applyExpression(state.manualExpr || state.graph?.activeExpression || 'neutral');
    });
  }
  if ($('quick-play-out')) {
    if ($('btn-quick-offer')) bindOp('btn-quick-offer', 'quick-play-out', quickOffer);
    if ($('btn-quick-coop')) bindOp('btn-quick-coop', 'quick-play-out', () => quickStag('cooperate'));
    if ($('btn-quick-solo')) bindOp('btn-quick-solo', 'quick-play-out', () => quickStag('solo'));
  }
  loadDailyRhythm();
  if ($('btn-txt-preview')) {
    bindOp('btn-txt-preview', 'txt-draft-status', async () => {
      const text = $('txt-draft-input')?.value || '';
      const d = await post('/api/festival/txt-draft/preview', { text });
      state.lastTxtDraft = d;
      const confBtn = $('btn-txt-confirm');
      if (confBtn) confBtn.disabled = !(d.proposals && d.proposals.length > 0);
      return `预览完成：提案 ${d.summary.proposalCount} 条 ｜ 原文保留 ${d.summary.rawCount} 条（未改存档）`;
    });
  }
  if ($('btn-txt-confirm')) {
    bindOp('btn-txt-confirm', 'txt-draft-status', async () => {
      const prop = state.lastTxtDraft?.proposals?.[0];
      if (!prop) throw new Error('请先预览生成有效提案。');
      const r = await post('/api/festival/txt-draft/confirm', { proposal: prop });
      await loadAll();
      await loadDailyRhythm();
      return `已安全导入独立事件：${r.inviteId}`;
    });
  }
}
async function loadDailyRhythm() {
  const out = $('daily-rhythm-out');
  if (!out) return;
  try {
    const t = Math.floor((Date.now() / 60000) % 10000);
    const d = await req(`/api/festival/daily?t=${t}`, { cache: 'no-store' });
    const s = d.snapshot || {};
    const chips = [
      ['活力', s.vitality], ['松弛', s.ease], ['熟稔', s.warmth], ['传闻余热', s.buzz],
      ['主干态', d.branch?.mode || 'DAILY']
    ].map(([k, v]) => el('span', `${k}: ${v}`, { class: 'rm-chip ' + (v === 'GAME' ? 'warn' : 'on') }));
    out.replaceChildren(...chips);
    if ($('daily-mood-line')) $('daily-mood-line').textContent = s.moodLine || '微风拂过广场，日常稳态运行中。';
  } catch (e) {
    if ($('daily-mood-line')) $('daily-mood-line').textContent = e.message || String(e);
  }
}
function init() {
  bindTheater();
  if (new URLSearchParams(window.location.search).get('debug') === '1') {
    enterTheater(true);
    const hud = $('governor-hud');
    hud.hidden = false;
    hud.inert = false;
    hud.removeAttribute('inert');
    $('btn-toggle-director').setAttribute('aria-expanded', 'true');
  }
  onClick($('btn-submit-poem'), submitPoem);
  onClick($('btn-advance-act'), advanceAct);
  onClick($('btn-fest-reset'), resetFest);
  onClick($('btn-toggle-detail'), toggleDetail);
  onClick($('btn-toggle-director'), toggleDirector);
  bindOp('btn-asset-upload', 'asset-status', uploadAsset);
  bindOp('btn-phil-apply', 'phil-status', applyPhil);
  bindOp('btn-auto-tick', 'phil-status', autoTick);
  bindOp('btn-tm-apply', 'tm-status', applyTM);
  bindOp('btn-ov-run', 'ov-out', runOverlay);
  if ($('event-chunk-panel')) {
    const statusId = $('chunk-status') ? 'chunk-status' : 'chunk-out';
    bindOp('btn-chunk-export', statusId, exportChunk);
    bindOp('btn-chunk-detach', statusId, detachChunk);
    bindOp('btn-chunk-import', statusId, importChunk);
    bindOp('btn-chunk-merge', statusId, mergeChunks);
    bindOp('btn-chunk-split', statusId, splitChunk);
  }
  if ($('emergence-panel')) {
    bindOp('btn-em-refresh', 'em-status', loadEmergence);
    bindOp('btn-em-step5', 'em-status', () => updateEmergence('/api/emergence/step', {
      ticks: 5, focusId: state.emFocusId
    }));
    bindOp('btn-em-step20', 'em-status', () => updateEmergence('/api/emergence/step', {
      ticks: 20, focusId: state.emFocusId
    }));
    bindOp('btn-em-reset', 'em-status', () => updateEmergence('/api/emergence/reset'));
    bindOp('btn-em-tune', 'em-status', () => updateEmergence('/api/emergence/tune', {
      id: $('em-node-id').value,
      deltaRate: Number($('em-delta-rate').value || 0),
      targetId: $('em-route-target').value || undefined,
      deltaP: 35,
      focusId: state.emFocusId
    }));
    bindOp('btn-em-route', 'em-status', () => updateEmergence('/api/emergence/route', {
      scope: 'event',
      id: $('em-node-id').value,
      targetId: $('em-route-target').value,
      deltaP: 35,
      focusId: state.emFocusId
    }));
  }
  if ($('storylet-stag-panel')) {
    bindOp('btn-dir-sync', 'dir-offer-out', dirSync);
    bindOp('btn-dir-offer', 'dir-offer-out', dirOffer);
    bindOp('btn-dir-accept', 'dir-offer-out', () => dirResolve('accept'));
    bindOp('btn-dir-defer', 'dir-offer-out', () => dirResolve('defer'));
    bindOp('btn-dir-decline', 'dir-offer-out', () => dirResolve('decline'));
    bindOp('btn-stag-coop', 'stag-out', () => playStag('cooperate'));
    bindOp('btn-stag-solo', 'stag-out', () => playStag('solo'));
    bindOp('btn-prop-check', 'prop-out', checkProposition);
  }
  if ($('rpgplus-panel')) {
    const runPlus = (endpoint) => post(endpoint, { script: $('rpgplus-script').value }).then((r) => {
      return JSON.stringify(r, null, 2);
    });
    bindOp('btn-rpgplus-compile', 'rpgplus-out', () => runPlus('/api/rpgmaker/compile'));
    bindOp('btn-rpgplus-run', 'rpgplus-out', () => runPlus('/api/rpgmaker/run'));
  }
  initFontScale();
  initViewSwitcher();
  initStoryProcess();
  initWorldSimPlus();
  initRpMainline();
  initStoryDeck();
  $('viewer-select').addEventListener('change', viewerChange);
  pending = loadAll().catch(report);
}
function initStoryProcess() {
  if (!$('story-process-panel')) return;
  const renderSp = (payload) => {
    const sp = payload?.storyProcess;
    const aud = payload?.audit;
    if (!sp) return;
    if ($('sp-syuzhet')) $('sp-syuzhet').value = sp.syuzhetMode || 'dramatic_irony';
    if ($('sp-audit-bar') && aud) {
      const warnTxt = (aud.warnings || []).length ? ` · ⚠ ${(aud.warnings || []).length} 条写作告警` : ' · ✓ 无结构告警';
      $('sp-audit-bar').textContent = `编排：${aud.syuzhetMode} · 未收伏笔：${aud.openGunCount} · 已收：${aud.paidGunCount} · 纠偏红线：${aud.overrideCount}${warnTxt}`;
    }
    const sel = $('sp-actor');
    const charEntries = Object.entries(sp.characters || {});
    if (sel && charEntries.length) {
      const sig = charEntries.map(([id]) => id).join(',');
      if (sel.dataset.charSig !== sig) {
        const prev = sel.value;
        sel.replaceChildren(
          ...charEntries.map(([id, ch]) => el('option', `${ch.name}（${ch.lever}）`, { value: id })),
        );
        sel.dataset.charSig = sig;
        if (sp.characters[prev]) sel.value = prev;
      }
    }
    const actorId = (sel?.value || charEntries[0]?.[0] || 'jean');
    const c = sp.characters?.[actorId] || charEntries[0]?.[1];
    if ($('sp-bdi-box') && c) {
      $('sp-bdi-box').replaceChildren(
        el('strong', `${c.name}（${c.lever}）`, { style: 'color:#f0cf6e;display:block;margin-bottom:3px' }),
        el('div', `哲学/立场：${c.philosophy}`),
        el('div', `信念(B)：${(c.belief || []).join('；')}`),
        el('div', `欲望(D)：${c.desire}`),
        el('div', `意图(I)：${c.intention}`),
        el('div', `认知盲区(防全知)：${c.blindSpot}`, { style: 'color:#e87a7a' }),
      );
    }
    if ($('sp-gun-box')) {
      const nodes = [el('strong', '伏笔与回收账本（契诃夫之枪）', { style: 'color:#f0cf6e;display:block;margin-bottom:3px' })];
      (sp.foreshadows || []).forEach((f) => {
        nodes.push(el('div', `[${f.status === 'paid_off' ? '✓已收' : '○未收'}] ${f.plant} → ${f.target}`));
      });
      $('sp-gun-box').replaceChildren(...nodes);
    }
    if ($('sp-inst-box')) {
      const nodes = [el('strong', '现实国家体制摩擦', { style: 'color:#f0cf6e;display:block;margin-bottom:3px' })];
      (sp.institutions || []).forEach((i) => {
        nodes.push(el('div', `• ${i.name}：${i.failureMode}`, { style: 'margin-bottom:3px' }));
      });
      $('sp-inst-box').replaceChildren(...nodes);
    }
    if ($('sp-steer-out')) {
      $('sp-steer-out').textContent = payload.steeringBlock || '';
    }
  };
  const load = () => {
    const actorId = encodeURIComponent($('sp-actor')?.value || 'jean');
    return req(`/api/story-process/state?actorId=${actorId}`, { cache: 'no-store' }).then(renderSp).catch(() => {});
  };
  if ($('btn-sp-load')) onClick($('btn-sp-load'), load);
  if ($('sp-actor')) $('sp-actor').addEventListener('change', load);
  if ($('btn-sp-syuzhet')) {
    onClick($('btn-sp-syuzhet'), () => post('/api/story-process/update', {
      op: 'syuzhet', mode: $('sp-syuzhet')?.value, actorId: $('sp-actor')?.value || 'jean',
    }).then(renderSp));
  }
  if ($('btn-sp-override')) {
    onClick($('btn-sp-override'), () => {
      const rule = ($('sp-override-input')?.value || '').trim();
      if (!rule) return;
      post('/api/story-process/update', {
        op: 'override', rule, actorId: $('sp-actor')?.value || 'jean',
      }).then((r) => {
        if ($('sp-override-input')) $('sp-override-input').value = '';
        renderSp(r);
      });
    });
  }
  load();
}
function initViewSwitcher() {
  const nav = $('p1-view-switcher');
  if (!nav) return;
  const groups = {
    orange: ['live-orange-stage'],
    stage: ['constellation-section', 'festival-stage', 'dialogue-box', 'quick-play-strip', 'festival-command-bar'],
    sim: ['world-sim-plus-panel', 'constellation-section'],
    rp: ['live-orange-stage', 'rp-mainline-panel', 'story-cards-strip'],
    story: ['story-process-panel', 'world-sim-plus-panel'],
  };
  const allIds = [
    'live-orange-stage', 'story-process-panel', 'world-sim-plus-panel', 'rp-mainline-panel',
    'constellation-section', 'festival-stage', 'dialogue-box', 'quick-play-strip',
    'story-cards-strip', 'festival-command-bar',
  ];
  const hideDirector = () => {
    const hud = $('governor-hud');
    if (hud && !hud.hidden) {
      hud.hidden = true;
      hud.inert = true;
      hud.setAttribute('inert', '');
      if ($('btn-toggle-director')) $('btn-toggle-director').setAttribute('aria-expanded', 'false');
    }
  };
  const apply = (view) => {
    nav.querySelectorAll('button[data-p1-view]').forEach((b) => {
      b.setAttribute('aria-pressed', b.dataset.p1View === view ? 'true' : 'false');
    });
    if (view === 'dir') {
      allIds.forEach((id) => { if ($(id)) $(id).hidden = true; });
      if ($('governor-hud')?.hidden) toggleDirector();
      return;
    }
    hideDirector();
    const keep = view === 'all' ? null : (groups[view] || null);
    allIds.forEach((id) => {
      if (!$(id)) return;
      $(id).hidden = keep ? !keep.includes(id) : false;
    });
  };
  nav.querySelectorAll('button[data-p1-view]').forEach((b) => {
    onClick(b, () => {
      apply(b.dataset.p1View || 'orange');
      if (b.dataset.p1View === 'orange' && $('btn-p1-menu')) {
        nav.hidden = true;
        $('btn-p1-menu').setAttribute('aria-expanded', 'false');
      }
    });
  });
  const initView = new URLSearchParams(window.location.search).get('debug') === '1' ? 'all' : 'orange';
  const menuBtn = $('btn-p1-menu');
  if (menuBtn) {
    onClick(menuBtn, () => {
      const nextHidden = !nav.hidden;
      nav.hidden = nextHidden;
      menuBtn.setAttribute('aria-expanded', nextHidden ? 'false' : 'true');
    });
  }
  apply(initView);
  if (initView === 'all') { nav.hidden = false; if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true'); }
}
let twState = { beats: [], idx: 0, shown: 0, timer: null, fullKey: '' };

function splitVnBeats(rawText) {
  const clean = String(rawText ?? '').replace(/\r/g, '').trim();
  if (!clean) return ['……'];
  const paras = clean.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const p of paras) {
    if (p.length <= 74) { out.push(p); continue; }
    const sents = p.match(/[^。！？!?…]+[。！？!?…]*|[^。！？!?…]+$/g) || [p];
    let buf = '';
    for (const s of sents) {
      if (buf && (buf + s).length > 74) { out.push(buf.trim()); buf = s; }
      else buf += s;
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out.length ? out : [clean];
}

function updateBeatPager() {
  const cnt = $('vn-beat-counter');
  const arr = $('btn-vn-next-beat');
  const total = Math.max(1, twState.beats.length);
  const curBeat = twState.beats[twState.idx] || '';
  const typing = twState.shown < curBeat.length;
  if (cnt) cnt.textContent = `${twState.idx + 1} / ${total}`;
  if (arr) {
    const more = typing || twState.idx < total - 1;
    arr.classList.toggle('is-done', !more);
    arr.textContent = typing ? '»' : (twState.idx < total - 1 ? '▼' : '●');
  }
  scheduleVnAuto();
}

// Typewriter speed (ms/char), Auto-advance and Skip state for the VN stage.
const VN_SPEEDS = [[42, '慢'], [22, '中'], [8, '快'], [0, '即时']];
const VN_SPEED_KEY = 'p1_rp_speed_v1';
const vnPlay = { speedIdx: 1, auto: false, skip: false, autoTimer: null, skipTimer: null, lastScene: null, veilT: null };
try {
  const saved = Number(localStorage.getItem(VN_SPEED_KEY));
  if (Number.isInteger(saved) && saved >= 0 && saved < VN_SPEEDS.length) vnPlay.speedIdx = saved;
} catch { /* ignore */ }

const vnHasChoices = () => document.querySelectorAll('#orange-choices button').length > 0;

function scheduleVnAuto() {
  clearTimeout(vnPlay.autoTimer);
  vnPlay.autoTimer = null;
  if (!vnPlay.auto || vnPlay.skip) return;
  const curBeat = twState.beats[twState.idx] || '';
  if (twState.shown < curBeat.length || twState.idx >= twState.beats.length - 1 || vnHasChoices()) return;
  vnPlay.autoTimer = setTimeout(() => {
    vnPlay.autoTimer = null;
    if (vnPlay.auto && !vnHasChoices()) advanceVnDialogue();
  }, 1600);
}

function setVnToggle(id, on, label) {
  const b = $(id);
  if (!b) return;
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.classList.toggle('is-on', Boolean(on));
  if (label) b.textContent = label;
}

function stopVnSkip() {
  clearInterval(vnPlay.skipTimer);
  vnPlay.skipTimer = null;
  vnPlay.skip = false;
  setVnToggle('btn-vn-skip', false);
}

function setVnSkip(on) {
  if (!on) { stopVnSkip(); scheduleVnAuto(); return; }
  vnPlay.skip = true;
  clearTimeout(vnPlay.autoTimer);
  setVnToggle('btn-vn-skip', true);
  clearInterval(vnPlay.skipTimer);
  vnPlay.skipTimer = setInterval(() => {
    const last = twState.idx >= twState.beats.length - 1;
    const typing = twState.shown < (twState.beats[twState.idx] || '').length;
    if (vnHasChoices() || (last && !typing)) { stopVnSkip(); scheduleVnAuto(); return; }
    advanceVnDialogue();
  }, 180);
}

function setVnAuto(on) {
  vnPlay.auto = Boolean(on);
  setVnToggle('btn-vn-auto', vnPlay.auto);
  if (vnPlay.auto && vnPlay.skip) stopVnSkip();
  scheduleVnAuto();
}

function cycleVnSpeed() {
  vnPlay.speedIdx = (vnPlay.speedIdx + 1) % VN_SPEEDS.length;
  try { localStorage.setItem(VN_SPEED_KEY, String(vnPlay.speedIdx)); } catch { /* ignore */ }
  syncVnSpeedLabel();
}

function syncVnSpeedLabel() {
  const [ms, name] = VN_SPEEDS[vnPlay.speedIdx];
  setVnToggle('btn-vn-speed', false, `语速 ${ms}ms (${name})`);
}

function flashVnVeil(overrideKind = '') {
  const kind = (overrideKind && hasTransition(overrideKind)) ? overrideKind : readVnTransition();
  const ms = transitionSpecs[kind]?.durationMs ?? 300;
  const veil = $('vn-transition-veil');
  const bg = $('orange-bg');
  if (veil) veil.setAttribute('data-transition', kind);
  if (bg) bg.setAttribute('data-transition', kind);
  clearTimeout(vnPlay.veilT);
  if (kind === 'cut' || ms <= 0) {
    if (veil) veil.classList.remove('is-active');
    if (bg) bg.classList.remove('is-sliding');
    return;
  }
  if (kind === 'slide' && bg) {
    bg.classList.remove('is-sliding');
    void bg.offsetWidth;
    bg.classList.add('is-sliding');
    vnPlay.veilT = setTimeout(() => bg.classList.remove('is-sliding'), ms);
    return;
  }
  if (!veil) return;
  veil.classList.add('is-active');
  vnPlay.veilT = setTimeout(() => veil.classList.remove('is-active'), ms);
}

function startBeatTypewriter() {
  clearInterval(twState.timer);
  const box = $('orange-text');
  const curBeat = twState.beats[twState.idx] || '';
  if (!box) return;
  twState.shown = 0;
  box.textContent = '';
  box.scrollTop = 0;
  const stepMs = VN_SPEEDS[vnPlay.speedIdx][0];
  if (curBeat && (stepMs === 0 || vnPlay.skip)) {
    twState.shown = curBeat.length;
    box.textContent = curBeat;
    twState.timer = null;
    updateBeatPager();
    return;
  }
  updateBeatPager();
  if (!curBeat) return;
  twState.timer = setInterval(() => {
    twState.shown = Math.min(curBeat.length, twState.shown + 1);
    box.textContent = curBeat.slice(0, twState.shown);
    if (twState.shown >= curBeat.length) {
      clearInterval(twState.timer);
      twState.timer = null;
      updateBeatPager();
    }
  }, stepMs);
}

function setVnDialogue(rawText, forceRestart = false) {
  const key = String(rawText ?? '');
  if (!forceRestart && key === twState.fullKey && twState.beats.length > 0) return;
  twState.fullKey = key;
  twState.beats = splitVnBeats(key);
  twState.idx = 0;
  startBeatTypewriter();
}

function advanceVnDialogue() {
  const box = $('orange-text');
  const curBeat = twState.beats[twState.idx] || '';
  if (!box || !curBeat) return;
  if (twState.shown < curBeat.length) {
    clearInterval(twState.timer);
    twState.timer = null;
    twState.shown = curBeat.length;
    box.textContent = curBeat;
    updateBeatPager();
    return;
  }
  if (twState.idx < twState.beats.length - 1) {
    twState.idx += 1;
    startBeatTypewriter();
  }
}

function renderLiveOrangeStage(payload, mediaOnly = false) {
  if (!$('live-orange-stage')) return;
  const vis = payload?.visuals || {};
  const live = payload?.liveUi || {};
  const st = payload?.state || {};
  const hist = Array.isArray(st.history) ? st.history : [];
  const lastNarr = [...hist].reverse().find((h) => h.role === 'narrator');
  const turn = payload?.turn || lastNarr;
  const effMode = payload?.mode || lastNarr?.mode || null;
  if (vis.backdrop && $('orange-bg')) $('orange-bg').src = vis.backdrop;
  $('live-orange-stage').dataset.music = vis.music?.url || '';
  window.dispatchEvent(new Event('p1:stage-audio'));
  if (vis.portrait && $('orange-portrait')) {
    const face = $('orange-portrait');
    face.src = vis.portrait;
    face.style.scale = String(vis.framing?.zoom || 1);
    face.style.translate = `${vis.framing?.x || 0}% ${vis.framing?.y || 0}%`;
  }
  const exprEl = $('orange-portrait-expr');
  if (exprEl) {
    if (vis.portraitExpr) { exprEl.src = vis.portraitExpr; exprEl.hidden = false; }
    else { exprEl.hidden = true; }
  }
  const outfitEl = $('orange-portrait-outfit');
  if (outfitEl) {
    if (vis.portraitOutfit) { outfitEl.src = vis.portraitOutfit; outfitEl.hidden = false; }
    else { outfitEl.hidden = true; }
  }
  if (vis.playerAvatar && $('orange-player')) $('orange-player').src = vis.playerAvatar;
  if (vis.portraitSlot) { state.lastPortraitSlot = vis.portraitSlot; currentPortraitSlot = vis.portraitSlot; }
  if (vis.backdropSlot) currentBgSlot = vis.backdropSlot;
  const faceFrame = $('rm-face-frame');
  if (faceFrame) {
    faceFrame.classList.remove('mood-happy', 'mood-tense', 'mood-think');
    const m = String(vis.portraitMood || live.mood || '');
    if (/轻快|高兴|愉悦|温暖|信任|happy/i.test(m)) faceFrame.classList.add('mood-happy');
    else if (/警惕|紧张|冷|怒|压|戒|tense|angry/i.test(m)) faceFrame.classList.add('mood-tense');
    else if (/思|疑|审|克制|think/i.test(m)) faceFrame.classList.add('mood-think');
  }
  if (vis.backdrop && $('stage-bg')) $('stage-bg').src = vis.backdrop;
  if (vis.portrait && $('rival-portrait')) $('rival-portrait').src = vis.portrait;
  if (vis.playerAvatar && $('player-avatar')) $('player-avatar').src = vis.playerAvatar;
  if (mediaOnly) return;
  const locMap = Object.fromEntries((payload?.locations || []).map((l) => [l.id, l.name]));
  const locName = locMap[st.scene] || st.scene || '风花广场';
  if (st.scene) {
    if (vnPlay.lastScene !== null && vnPlay.lastScene !== st.scene) flashVnVeil();
    vnPlay.lastScene = st.scene;
  }
  if ($('orange-speaker')) {
    $('orange-speaker').textContent = `${turn?.speaker || live.companion || st.companion || '温迪'} · ${locName}`;
  }
  const evMap = $('vn-event-map');
  if (evMap && Array.isArray(payload?.locations) && payload.locations.length > 0) {
    evMap.replaceChildren();
    payload.locations.slice(0, 6).forEach((loc, idx) => {
      const icon = ['◆', '◇', '✦', '❖', '◈', '●'][idx % 6];
      const here = loc.id === st.scene;
      const b = el('button', `${icon} ${loc.name}`, {
        type: 'button',
        class: here ? 'vn-map-tile is-here' : 'vn-map-tile',
        title: here ? '当前所在地点' : `前往「${loc.name}」触发事件`,
      });
      onClick(b, () => {
        if (!here) sendRpTurn(`前往${loc.name}`, {});
      });
      evMap.appendChild(b);
    });
  }
  const sceneBar = $('vn-scene-narration');
  if (sceneBar) {
    const slotZh = st.slot === 'night' ? '夜晚' : (st.slot === 'morning' ? '清晨' : (st.slot === 'noon' ? '正午' : '黄昏'));
    const curLocObj = (payload?.locations || []).find((l) => l.id === st.scene);
    const vibe = curLocObj?.desc || curLocObj?.atmosphere || '';
    const changeBg = document.createElement('button');
    changeBg.type = 'button';
    changeBg.id = 'stage-change-bg';
    changeBg.className = 'ss-btn';
    changeBg.textContent = '换背景';
    changeBg.addEventListener('click', () => {
      if (document.getElementById('life-media')) {
        window.dispatchEvent(new CustomEvent('p1:media', { detail: { slot: currentBgSlot, label: `${locName} · 背景` } }));
      } else $('btn-quick-bg')?.click();
    });
    const topics=el('button','聊聊近况',{type:'button',id:'stage-topics',class:'ss-btn'});
    topics.onclick=async()=>{
      topics.disabled=true;
      try{
        const data=await req('/api/rp/state',{cache:'no-store',headers:stageHeaders()});
        if(!topics.isConnected || data.projectId!==stageProject || data.state.turn!==st.turn || data.state.companion!==st.companion){
          return vnToast('舞台进度已改变，请刷新。');
        }
        if(!data.topics?.length)return vnToast('目前没有可主动聊起的判断，仍可以自由交谈。');
        const box=document.createElement('dialog');box.id='stage-topic-list';
        box.style.cssText='max-width:min(430px,90vw);border-radius:12px;padding:18px';
        box.append(el('strong',`${st.companion} · 想聊哪件事？`));
        for(const t of data.topics){
          const b=el('button',t.label,{type:'button',class:'ss-btn'});
          b.style.cssText='display:block;white-space:normal;margin:8px 0;overflow-wrap:anywhere';
          b.onclick=()=>{box.close();sendRpTurn('聊聊近况',{topicId:t.id});};box.append(b);
        }
        const cancel=el('button','先不聊',{type:'button'});cancel.onclick=()=>box.close();box.append(cancel);
        box.onclose=()=>box.remove();document.body.append(box);box.showModal();
      }catch{vnToast('无法核对当前话题。');}finally{topics.disabled=false;}
    };
    sceneBar.replaceChildren(changeBg,topics, ` 场景 · ${locName}（${slotZh}）— ${vibe || live.companion || st.companion || ''}`);
  }
  if ($('vn-player-name')) {
    $('vn-player-name').textContent = `${st.playerName || '旅者'} · 你的行动`;
  }
  const modeLbl = effMode === 'llm_live' ? 'LLM 实时生成'
    : (effMode === 'preset_opening' ? '序幕已就位' : (effMode === 'offline_fallback' ? '离线规则引擎' : '待启动'));
  if ($('orange-mode-badge')) {
    $('orange-mode-badge').textContent = st.phaseLabel ? `${st.phaseLabel} · ${modeLbl}` : modeLbl;
  }
  const isDsmp = st.preset === 'dsmp_s2' || payload?.preset === 'dsmp_s2';
  if ($('btn-preset-wind')) $('btn-preset-wind').setAttribute('aria-pressed', isDsmp ? 'false' : 'true');
  if ($('btn-preset-dsmp')) $('btn-preset-dsmp').setAttribute('aria-pressed', isDsmp ? 'true' : 'false');
  const brand = document.querySelector('.brand-mark');
  if (brand) brand.textContent = isDsmp ? 'DSMP · 第二季' : '风花之刻';
  if ($('orange-text')) {
    $('orange-text').dataset.statement=st.history?.at(-1)?.statementId || '';
    const nextTxt = turn ? (turn.narration || turn.content || '') : '';
    const presetChanged = twState.lastPreset && twState.lastPreset !== (st.preset || payload?.preset || 'windblume');
    twState.lastPreset = st.preset || payload?.preset || 'windblume';
    if (nextTxt) {
      setVnDialogue(nextTxt, presetChanged);
    } else if (presetChanged) {
      setVnDialogue(
        isDsmp
          ? '北境雪屋炉火轻响，Technoblade 披着沾雪的红斗篷坐在桌前。点击下方选项或输入自由行动开始。'
          : '风花节广场暮色渐落，温迪拨响琴弦朝你招手。点击下方选项或输入自由行动开始。',
        true,
      );
    }
  }
  const inp = $('orange-input');
  if (inp) {
    inp.placeholder = isDsmp
      ? '输入自由行动（Enter 发送 · 1/2/3 选分支，如：去辛迪加议事厅找 Ranboo）'
      : '输入自由行动（Enter 发送 · 1/2/3 选分支，如：去花语花店找芙萝拉）';
  }
  const chBox = $('orange-choices');
  if (chBox) {
    chBox.replaceChildren();
    const mkChoiceBtn = (label, idx, onAct) => {
      const b = el('button', null, { type: 'button' });
      b.appendChild(el('span', String(idx + 1), { class: 'vn-choice-key', 'aria-hidden': 'true' }));
      b.appendChild(el('span', label));
      onClick(b, onAct);
      return b;
    };
    if (turn && Array.isArray(turn.choices) && turn.choices.length > 0) {
      turn.choices.forEach((ch, idx) => {
        chBox.appendChild(mkChoiceBtn(ch.label, idx, () => sendRpTurn(ch.action || ch.label, ch.delta || {})));
      });
    } else {
      const defaults = isDsmp
        ? [
          { label: '接过热茶询问密信来历', action: '接过热茶询问密信来历' },
          { label: '起身望向北境雪岭动静', action: '起身望向北境雪岭动静' },
          { label: '去叫 Philza 来一起商议', action: '去叫 Philza 来一起商议' },
        ]
        : [
          { label: '走近风花广场喷泉听温迪弹琴', action: '走近风花广场喷泉听温迪弹琴' },
          { label: '去天使的馈赠找迪卢克打听传闻', action: '前往天使的馈赠酒馆找迪卢克听传闻' },
          { label: '去花语花店帮芙萝拉送花', action: '前往花语花店找芙萝拉' },
        ];
      defaults.forEach((ch, idx) => {
        chBox.appendChild(mkChoiceBtn(ch.label, idx, () => sendRpTurn(ch.action, {})));
      });
    }
  }
  const nest = $('orange-nested-ui');
  if (nest && Array.isArray(live.widgets)) {
    nest.replaceChildren();
    // Keep the main RPG window ultra-clean: render up to 3 compact HUD widgets (bars + state pills).
    live.widgets.slice(0, 3).forEach((w) => {
      const box = el('div', null, { class: `ui-widget tone-${w.tone || 'gold'}` });
      if (w.type === 'stat_bar') {
        const lbl = el('div', `${w.label}：${w.value}/${w.max}`, { style: 'display:flex;justify-content:space-between' });
        const track = el('div', null, { class: 'ui-bar-track' });
        const fill = el('div', null, {
          class: `ui-bar-fill tone-${w.tone || 'gold'}`,
          style: `width:${Math.max(0, Math.min(100, Number(w.value) || 0))}%`,
        });
        track.appendChild(fill);
        box.append(lbl, track);
      } else if (w.type === 'badge' || w.type === 'choice_chips') {
        if (w.label) box.appendChild(el('strong', w.label, { style: 'color:#d4b272;display:block;margin-bottom:3px' }));
        const row = el('div', null, { class: 'rm-chips' });
        (w.items || []).forEach((it) => row.appendChild(el('span', it, { class: 'rm-chip on' })));
        box.appendChild(row);
      } else if (w.type === 'alert' || w.type === 'card') {
        if (w.title) box.appendChild(el('strong', w.title, { style: 'color:#f0cf6e;display:block;margin-bottom:2px' }));
        if (w.body) box.appendChild(el('div', w.body, { style: 'white-space:pre-wrap;color:#d6deeb' }));
      }
      nest.appendChild(box);
    });
  }
}
function initWorldSimPlus() {
  if (!$('world-sim-plus-panel')) return;
  let activeFocusId = null;
  const kindLbl = { institution: '制度', actor: '人物', event: '事件' };
  const kindColor = { institution: '#d4b272', actor: '#57c5b6', event: '#e87a7a' };
  const renderSim = (payload) => {
    const sim = payload?.sim;
    const view = payload?.focusView;
    if (!sim) return;
    if (view?.focus?.id) activeFocusId = view.focus.id;
    if ($('sim-tick-bar')) {
      $('sim-tick-bar').textContent = `第 ${sim.tick} 拍 · 共 ${sim.nodes.length} 个可动点 / ${sim.edges.length} 条因果边 · 算力耗费 0 token`;
    }
    const grid = $('sim-nodes-grid');
    if (grid) {
      grid.replaceChildren();
      sim.nodes.forEach((n) => {
        const isSel = n.id === activeFocusId;
        const b = el('button', `[${kindLbl[n.kind] || n.kind}] ${n.label} (${n.pressure})`, {
          type: 'button',
          style: `border:1px solid ${kindColor[n.kind] || '#4a5568'};background:${isSel ? '#1d2d3d' : '#101620'};color:#f4f5f7;padding:5px 9px;border-radius:6px;cursor:pointer;font-size:0.8rem`,
        });
        onClick(b, () => {
          activeFocusId = n.id;
          req(`/api/sim/state?focusId=${encodeURIComponent(n.id)}`, { cache: 'no-store' }).then(renderSim).catch(() => {});
        });
        grid.appendChild(b);
      });
    }
    const card = $('sim-focus-card');
    if (card && view?.focus) {
      const f = view.focus;
      const inTxt = view.incoming.map((e) => `${e.fromLabel}[${e.kind}:${e.weight}]`).join('；') || '无';
      const outTxt = view.outgoing.map((e) => `${e.toLabel}[${e.kind}:${e.weight}]`).join('；') || '无';
      const normTxt = (f.deontic || []).length ? `规范约束：${f.deontic.join(' / ')}` : '';
      const optsTxt = (view.strategicOptions || []).map((o) => `• ${o.label}（${o.effect}）`).join('\n');
      card.replaceChildren(
        el('strong', `焦点视角：[${kindLbl[f.kind] || f.kind}] ${f.label} · 压力 ${f.pressure}/100`, { style: `color:${kindColor[f.kind] || '#f0cf6e'};display:block;margin-bottom:4px` }),
        el('div', `态势：${view.stance}（威胁=${view.threatScore} / 支撑=${view.supportScore} / 杠杆=${f.leverage}）`),
        el('div', f.summary, { style: 'color:#b9c6d8;margin:4px 0' }),
        ...(normTxt ? [el('div', normTxt, { style: 'color:#f0cf6e;font-size:0.82rem' })] : []),
        el('div', `上游来力 → ${inTxt}`, { style: 'font-size:0.8rem;margin-top:4px' }),
        el('div', `下游波及 ← ${outTxt}`, { style: 'font-size:0.8rem' }),
        el('pre', `博弈可动项：\n${optsTxt}`, { style: 'margin:6px 0 0;font-size:0.78rem;white-space:pre-wrap;color:#9cc2ff' }),
      );
    }
    if ($('sim-log-out')) {
      $('sim-log-out').textContent = (sim.log || []).slice(-8).map((r) => `[拍${r.tick}] ${r.text}`).join('\n');
    }
  };
  req('/api/sim/state', { cache: 'no-store' }).then((r) => { if (r?.ok) renderSim(r); }).catch(() => {});
  if ($('btn-sim-inject')) {
    onClick($('btn-sim-inject'), async () => {
      const text = ($('sim-inject-input')?.value || '').trim();
      if (!text) return;
      const r = await post('/api/sim/inject', { text });
      if (r?.ok) {
        renderSim(r);
        if ($('sim-inject-input')) $('sim-inject-input').value = '';
        if ($('sim-narrate-out')) $('sim-narrate-out').textContent = `已解析注入：${r.patch?.explain || '完成'}`;
      }
    });
  }
  if ($('btn-sim-step1')) onClick($('btn-sim-step1'), () => post('/api/sim/step', { ticks: 1, focusId: activeFocusId }).then(renderSim));
  if ($('btn-sim-step5')) onClick($('btn-sim-step5'), () => post('/api/sim/step', { ticks: 5, focusId: activeFocusId }).then(renderSim));
  if ($('btn-sim-reset')) onClick($('btn-sim-reset'), () => post('/api/sim/reset', {}).then(renderSim));
  if ($('btn-sim-narrate')) {
    onClick($('btn-sim-narrate'), async () => {
      const key = ($('rp-llm-key')?.value || '').trim();
      const llmBaseUrl = ($('rp-llm-url')?.value || '').trim() || `${window.location.protocol}//${window.location.hostname}:18911`;
      const model = ($('rp-llm-model')?.value || '').trim();
      const hdrs = { 'Content-Type': 'application/json' };
      if (key) hdrs.Authorization = `Bearer ${key}`;
      const res = await fetch('/api/sim/narrate', {
        method: 'POST', headers: hdrs,
        body: JSON.stringify({ nodeId: activeFocusId, llmBaseUrl: key ? llmBaseUrl : '', model }),
      });
      const r = await res.json();
      if ($('sim-narrate-out') && r?.ok) {
        $('sim-narrate-out').textContent = `[${r.mode === 'llm_live' ? 'LLM 实时渲染' : '零算力摘要'} · 约 ${r.promptTokensEst} tok]\n${r.narrative}`;
      }
    });
  }
}
function initFontScale() {
  const apply = (px) => {
    const clean = Math.max(13, Math.min(22, Number(px) || 16));
    document.documentElement.style.setProperty('--ui-scale', `${clean}px`);
    try { localStorage.setItem('p1_ui_scale', String(clean)); } catch { /* ignore */ }
  };
  let saved = 16;
  try { saved = Number(localStorage.getItem('p1_ui_scale')) || 16; } catch { /* ignore */ }
  apply(saved);
  if ($('btn-p1-font-sm')) onClick($('btn-p1-font-sm'), () => apply(14));
  if ($('btn-p1-font-md')) onClick($('btn-p1-font-md'), () => apply(16));
  if ($('btn-p1-font-lg')) onClick($('btn-p1-font-lg'), () => apply(20));
}
function renderRpState(payload) {
  if (payload?.activeId) { stageProject = payload.activeId; stageEpoch = payload.epoch; }
  if (payload?.projectId && stageProject && payload.projectId !== stageProject) return;
  stageProject ??= payload?.projectId;
  if (payload?.epoch) stageEpoch = payload.epoch;
  renderLiveOrangeStage(payload);
  const audience = $('rp-lore-audience');
  if (audience) {
    const previous = audience.value;
    audience.replaceChildren(new Option('公开背景', 'public'), new Option('仅作者', 'author'));
    for (const [id, npc] of Object.entries(payload?.state?.relationships || {})) {
      audience.add(new Option(`仅${npc.name}知情`, `actor:${id}`));
    }
    audience.value = [...audience.options].some(o => o.value === previous) ? previous : 'author';
  }
  window.dispatchEvent(new CustomEvent('p1:studio-changed'));
  const st = payload?.state || {};
  const hist = Array.isArray(st.history) ? st.history : [];
  const lastNarr = [...hist].reverse().find((h) => h.role === 'narrator');
  const turn = payload?.turn || lastNarr;
  const effMode = payload?.mode || lastNarr?.mode || null;
  const vars = st.variables || {};
  const locMap = Object.fromEntries((payload?.locations || []).map((l) => [l.id, l.name]));
  const locName = locMap[st.scene] || st.scene || '风花广场';
  const modeLbl = effMode === 'llm_live' ? 'LLM 实时开放世界' : (effMode === 'offline_fallback' ? '离线规则引擎(未配Key)' : '待启动');
  const errNote = payload?.llmError ? ` · 回退:${payload.llmError}` : '';
  if ($('rp-vars-bar')) {
    $('rp-vars-bar').textContent = `第 ${st.turn ?? 0} 回合 · ${locName} · ${st.slot || 'dusk'} · 同行 ${st.companion || '温迪'} · 信任 ${vars.trust ?? 50} · 张力 ${vars.tension ?? 20} · ${modeLbl}${errNote}`;
  }
  if ($('rp-inv-box')) {
    const deltas = Array.isArray(payload?.inventoryDelta) ? payload.inventoryDelta : (lastNarr?.inventoryDelta || []);
    const deltaTxt = deltas.length > 0
      ? `（变动：${deltas.map((d) => `${d.op === 'add' ? '+' : '-'}${d.item}`).join('，')}）` : '';
    $('rp-inv-box').textContent = `背包：${(st.inventory || []).join('、') || '空'}${deltaTxt}`;
  }
  if ($('rp-quest-box')) {
    const qs = (st.quests || []).map((q) => `${q.status === 'done' ? '✓' : '○'}${q.title}`).join('；') || '无';
    $('rp-quest-box').textContent = `任务：${qs}`;
  }
  if ($('rp-rel-box')) {
    const rels = Object.values(st.relationships || {}).map((r) => `${r.name}:${r.trust}`).join(' · ') || '—';
    $('rp-rel-box').textContent = `关系网：${rels}`;
  }
  if ($('rp-mem-bar')) {
    const mems = (st.memories || []).slice(-4).join(' ｜ ') || '暂无记忆';
    const proms = (st.promises || []).join('；') || '无';
    const loreCnt = (st.lorebook || []).length;
    $('rp-mem-bar').textContent = `记忆：${mems} ｜ 承诺：${proms} ｜ 世界书：${loreCnt} 条`;
  }
  const logBox = $('rp-log');
  if (logBox && hist.length > 0) {
    logBox.replaceChildren();
    hist.slice(-10).forEach((entry) => {
      const p = el('p', null, { style: 'margin:0 0 6px;white-space:pre-wrap' });
      const who = entry.role === 'player' ? '【你】' : `【${entry.speaker || st.companion || '叙述者'}】`;
      const tag = el('strong', who, { style: entry.role === 'player' ? 'color:#57c5b6' : 'color:#f0cf6e' });
      p.appendChild(tag);
      p.appendChild(document.createTextNode(entry.content || ''));
      logBox.appendChild(p);
    });
    logBox.scrollTop = logBox.scrollHeight;
  }
  const chBox = $('rp-choices');
  if (turn) {
    if ($('rp-speaker')) $('rp-speaker').textContent = `${turn.speaker || st.companion || '叙述者'} · ${locName}`;
    if ($('rp-narration') && (!logBox || hist.length === 0)) $('rp-narration').textContent = turn.narration || turn.content || '';
    if (chBox) {
      chBox.replaceChildren();
      (turn.choices || []).forEach((ch) => {
        const b = el('button', ch.label, { type: 'button' });
        onClick(b, () => sendRpTurn(ch.action || ch.label, ch.delta || {}));
        chBox.appendChild(b);
      });
    }
  }
}
function isRpOffline() {
  try { return localStorage.getItem('p1_rp_offline_v1') === '1'; } catch { return false; }
}
function syncOfflineBtn() {
  const b = $('btn-vn-offline');
  if (!b) return;
  const on = isRpOffline();
  b.textContent = on ? '本地秒回:开' : 'AI实时';
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.style.background = on ? 'var(--gold)' : '';
  b.style.color = on ? 'var(--bg-void)' : '';
  b.style.borderColor = on ? 'var(--gold)' : '';
}
function initOfflineToggle() {
  const b = $('btn-vn-offline');
  if (!b) return;
  onClick(b, () => {
    try { localStorage.setItem('p1_rp_offline_v1', isRpOffline() ? '0' : '1'); } catch { /* ignore */ }
    syncOfflineBtn();
  });
  syncOfflineBtn();
}
const receiptKey = 'p1.pending-turn.v1';
function readPending() {
  try {
    const saved=JSON.parse(sessionStorage.getItem(receiptKey));
    if (saved && [saved.projectId,saved.epoch,saved.commandId].every(v=>typeof v==='string' && /^[\w-]{1,96}$/.test(v))) return saved;
  } catch {}
}
function clearPending(commandId) {
  try { if (readPending()?.commandId===commandId) sessionStorage.removeItem(receiptKey); } catch {}
}
async function restoreStage() {
  const saved=readPending();
  const headers=saved ? {'X-P1-Project':saved.projectId,'X-P1-Epoch':saved.epoch,'X-P1-Receipt':saved.commandId} : {};
  const view=await req('/api/rp/state',{cache:'no-store',headers});
  renderRpState(view);
  if (!saved || view.projectId!==saved.projectId || stageProject!==saved.projectId) return;
  if (saved.epoch!==view.epoch) return clearPending(saved.commandId);
  if (view.previousReceipt?.commandId===saved.commandId) {
    clearPending(saved.commandId);
    vnToast(`已确认上次行动 · 第 ${view.previousReceipt.turn} 回合`);
  } else vnToast('暂未查到上次行动的回执，请核对进度后再操作。');
}
async function sendRpTurn(action = '', delta = {}) {
  const btn = $('btn-rp-send');
  const vnBtn = $('btn-orange-send');
  if (btn) btn.disabled = true;
  if (vnBtn) { vnBtn.disabled = true; vnBtn.textContent = '推演中…'; }
  if ($('orange-mode-badge')) $('orange-mode-badge').textContent = '推演中…';
  if ($('orange-text') && action) $('orange-text').textContent = `你：「${action}」\n\n正在实时推演回应…`;
  const llmBaseUrl = ($('rp-llm-url')?.value || '').trim() || `${window.location.protocol}//${window.location.hostname}:18911`;
  const model = ($('rp-llm-model')?.value || '').trim();
  const key = ($('rp-llm-key')?.value || '').trim();
  try {
    const hdrs = { 'Content-Type': 'application/json', ...stageHeaders() };
    if (key) hdrs.Authorization = `Bearer ${key}`;
    const input = {action, delta, llmBaseUrl:key ? llmBaseUrl : '', model, storyStyle:window.p1StoryStyle?.() || 'auto',
      offline:delta?.offline !== undefined ? !!delta.offline : isRpOffline(), epoch:stageEpoch};
    const signature = JSON.stringify([stageProject,input]);
    if (pendingTurn?.signature !== signature) pendingTurn = {signature,commandId:crypto.randomUUID()};
    const attempt = pendingTurn;
    if (stageProject && stageEpoch) {
      try { sessionStorage.setItem(receiptKey,JSON.stringify({projectId:stageProject,epoch:stageEpoch,commandId:attempt.commandId})); } catch {}
    }
    const res = await fetch('/api/rp/turn', {
      method:'POST', headers:hdrs, body:JSON.stringify({...input,commandId:attempt.commandId}),
    });
    const r = await res.json();
    if (r.code === 'STALE_PROJECT') throw new Error(staleStageMessage);
    if (r.code === 'STALE_RUN') throw new Error('进度已变，请先核对当前存档。');
    if (r.code === 'STALE_TOPIC') throw new Error('话题已变化，请重新打开近况。');
    if (!res.ok || !r.ok) throw new Error(r.code || `HTTP ${res.status}`);
    const view = r.replayed ? await req('/api/rp/state',{cache:'no-store'}) : r;
    if (view.projectId && view.projectId !== stageProject) throw new Error('原工程已提交，请切回查看。');
    renderRpState(view);
    clearPending(attempt.commandId);
    if (pendingTurn === attempt) pendingTurn = null;
    if (r.storyPlan) window.dispatchEvent(new CustomEvent('p1:story-plan',{detail:r.storyPlan}));
    if ($('rp-free-input')?.value.trim() === action) $('rp-free-input').value = '';
    if (btn) btn.textContent = '发送自由行动';
    return true;
  } catch (e) {
    if ($('rp-lore-status')) $('rp-lore-status').textContent = `推进失败：${e.message || e}`;
    if ($('orange-text')) $('orange-text').textContent = `推进失败：${e.message || e}`;
  } finally {
    if (btn) btn.disabled = false;
    if (vnBtn) { vnBtn.disabled = false; vnBtn.textContent = '发送 / 继续'; }
  }
}
function initRpMainline() {
  if (!$('rp-mainline-panel')) return;
  let branchRefresh = 0;
  const mediaBus = window.BroadcastChannel && new BroadcastChannel('p1-art-v1');
  let mediaRefresh = 0;
  async function refreshArt() {
    const ticket = ++mediaRefresh, branch = branchRefresh;
    try {
      const r = await req('/api/rp/state', {cache:'no-store'});
      if (stageProject && r.projectId !== stageProject) return;
      if (ticket === mediaRefresh && branch === branchRefresh && r.ok) renderLiveOrangeStage(r,true);
    } catch { vnToast('素材同步失败，当前画面已保留'); }
  }
  if (mediaBus) mediaBus.onmessage = refreshArt;
  window.addEventListener('p1:media-updated', () => { mediaBus?.postMessage({refresh:true}); refreshArt(); });
  window.addEventListener('p1:branch-restored', async () => {
    const seq = ++branchRefresh;
    try {
      const r = await req('/api/rp/state', { cache: 'no-store' });
      if (seq === branchRefresh && r?.ok) renderRpState(r);
    } catch (e) { vnToast(`分支画面同步失败：${e.message}`); }
  });
  restoreStage().catch(()=>vnToast('读取舞台失败，请刷新核对进度。'));
  if ($('btn-preset-wind')) {
    onClick($('btn-preset-wind'), () => post('/api/rp/preset', { preset: 'windblume' }).then((r) => {
      renderRpState(r);
      if ($('orange-text')) $('orange-text').textContent = '已切换到《风花之刻》主线。点击下方选项或自由输入开演！';
    }));
  }
  if ($('btn-preset-dsmp')) {
    onClick($('btn-preset-dsmp'), () => post('/api/rp/preset', { preset: 'dsmp_s2' }).then((r) => {
      renderRpState(r);
    }));
  }
  initRpgQualityOfLife();
  initOfflineToggle();
  initProjectHub();
  initWindowSkinAndDrag();
  initVisualDatabase();
  document.querySelectorAll('[data-rp-act]').forEach((b) => {
    onClick(b, () => sendRpTurn(b.dataset.rpAct || '', {}));
  });
  if ($('btn-rp-send')) {
    onClick($('btn-rp-send'), () => sendRpTurn(($('rp-free-input')?.value || '').trim(), {}));
  }
  if ($('btn-orange-send')) {
    onClick($('btn-orange-send'), () => {
      const txt = ($('orange-input')?.value || '').trim();
      sendRpTurn(txt, {}).then(ok => { if (ok && $('orange-input')?.value.trim() === txt) $('orange-input').value = ''; });
    });
  }
  if ($('orange-input')) {
    $('orange-input').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        const txt = ($('orange-input')?.value || '').trim();
        sendRpTurn(txt, {}).then(ok => { if (ok && $('orange-input')?.value.trim() === txt) $('orange-input').value = ''; });
      }
    });
  }
  if ($('btn-orange-loc-next')) {
    const locSeq = [
      '前往花语花店找芙萝拉',
      '前往天使的馈赠酒馆找迪卢克听传闻',
      '前往西风大教堂台阶找琴',
      '前往果酒湖栈桥看灯火倒影',
      '前往风花广场看看喷泉和人群',
    ];
    let locIdx = 0;
    onClick($('btn-orange-loc-next'), () => {
      const act = locSeq[locIdx % locSeq.length];
      locIdx += 1;
      sendRpTurn(act, {});
    });
  }
  if ($('rp-free-input')) {
    $('rp-free-input').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        sendRpTurn(($('rp-free-input')?.value || '').trim(), {});
      }
    });
  }
  if ($('btn-rp-lore-add')) {
    onClick($('btn-rp-lore-add'), async () => {
      const keys = ($('rp-lore-keys')?.value || '').trim();
      const content = ($('rp-lore-text')?.value || '').trim();
      try {
        const [visibility, actorId] = ($('rp-lore-audience')?.value || 'author').split(':');
        const origin = $('rp-lore-origin').value;
        const source = $('rp-lore-source').value.trim();
        if (origin === 'canon' && !source) throw new Error('请填写原作出处或章节');
        const factId = $('rp-lore-fact').value.trim();
        const r = await post('/api/rp/lore', { keys, content, visibility, actorId, origin, source, factId });
        $('rp-lore-fact').value = '';
        $('rp-lore-source').value = '';
        $('rp-lore-origin').value = 'background';
        renderRpState(r);
        if ($('rp-lore-keys')) $('rp-lore-keys').value = '';
        if ($('rp-lore-text')) $('rp-lore-text').value = '';
        $('rp-lore-feedback').textContent = `已写入 ${r.entry.id}（${r.entry.keys.join('、')}）`;
      } catch (e) {
        $('rp-lore-feedback').textContent = `添加失败：${e.message || e}`;
      }
    });
  }
  if ($('btn-rp-reset')) {
    onClick($('btn-rp-reset'), async () => {
      const r = await post('/api/rp/reset', {});
      renderRpState(r);
      if ($('rp-log')) $('rp-log').replaceChildren(el('p', '主线存档已重置。点击「开启 / 发送自由行动」或直接输入任何行动开玩！', { id: 'rp-narration', style: 'margin:0' }));
      if ($('rp-choices')) $('rp-choices').replaceChildren();
    });
  }
}
const STORY_DECK = [
  {
    title: '风花夜 · 抉择卡 1/3（双线撕裂）',
    desc: '广场花灯将熄，温迪递来一张未署名的诗签；同时花店老板挥手叫住你帮忙送最后一束风之花。',
    choices: [
      { label: '接下诗签追问署名', cost: '代价：花店迟到', echo: '伏笔已埋：诗签背面写着你上个黄昏曾答应却忘了的旧约（信任分支开启）。', next: 1 },
      { label: '先送风之花守住街坊承诺', cost: '代价：错过吟游诗人暗号', echo: '回响：街角传闻热度 +1，花店老板悄悄多塞了一枝罕见的风车菊。', next: 1 },
      { label: '委托安柏代送，自己两边照应', cost: '代价：亲历感下降', echo: '支线分叉：触发“第三方见证”隐线，关系稳步但需偿还人情。', next: 2 },
    ],
  },
  {
    title: '风花夜 · 抉择卡 2/3（回归者视角）',
    desc: '你突然想起：如果这一夜重来，谁的沉默才是真正的关键？',
    choices: [
      { label: '当众点破未兑现的旧约', cost: '代价：气氛陡然紧绷', echo: '冲突爆发（突破口）：隐藏好感与真话同时浮出水面。', next: 2 },
      { label: '不动声色先收起证据', cost: '代价：短期被误解', echo: '长线收益：解锁“静观其变”暗线结局前置条件。', next: 2 },
    ],
  },
  {
    title: '风花夜 · 抉择卡 3/3（收束与余韵）',
    desc: '风停了一瞬，这一夜的每一张翻页卡都在星图上刻下了新的引力线。',
    choices: [
      { label: '回到第 1 张换一条线试看', cost: '回溯重演', echo: '已切回起点，尝试不同代价组合看多分支结局。', next: 0 },
    ],
  },
];
function initStoryDeck() {
  const box = $('deck-card-box');
  if (!box) return;
  let idx = 0;
  let showAll = false;
  const render = () => {
    const tEl = $('deck-title');
    const dEl = $('deck-desc');
    const cEl = $('deck-choices');
    const eEl = $('deck-echo');
    if (!tEl || !dEl || !cEl || !eEl) return;
    cEl.replaceChildren();
    if (!showAll) {
      const card = STORY_DECK[idx];
      tEl.textContent = card.title;
      dEl.textContent = card.desc;
      card.choices.forEach((ch) => {
        const b = el('button', `${ch.label}（${ch.cost}）`, { type: 'button' });
        onClick(b, () => {
          eEl.textContent = ch.echo;
          idx = ch.next;
          render();
        });
        cEl.appendChild(b);
      });
    } else {
      tEl.textContent = '全部因果分支总览（韩漫/网文多线展开）';
      dEl.textContent = '共 3 幕 · 6 种选择路径 · 每条线均有显式代价与伏笔回收：';
      STORY_DECK.forEach((card) => {
        const sec = el('div', null, { style: 'width:100%;padding:6px 0;border-top:1px solid #2b3446' });
        sec.appendChild(el('strong', card.title, { style: 'color:#f0cf6e;display:block' }));
        card.choices.forEach((ch) => {
          sec.appendChild(el('div', `• ${ch.label} [${ch.cost}] → ${ch.echo}`, { style: 'font-size:13px;margin:2px 0' }));
        });
        cEl.appendChild(sec);
      });
    }
  };
  const bDeck = $('btn-mode-deck');
  const bBranch = $('btn-mode-branch');
  if (bDeck) onClick(bDeck, () => {
    showAll = false;
    bDeck.setAttribute('aria-pressed', 'true');
    if (bBranch) bBranch.setAttribute('aria-pressed', 'false');
    render();
  });
  if (bBranch) onClick(bBranch, () => {
    showAll = true;
    bBranch.setAttribute('aria-pressed', 'true');
    if (bDeck) bDeck.setAttribute('aria-pressed', 'false');
    render();
  });
  render();
}
function vnToast(msg) {
  const elT = $('vn-toast');
  if (!elT) return;
  elT.textContent = msg;
  clearTimeout(vnToast._t);
  vnToast._t = setTimeout(() => { elT.textContent = ''; }, 3000);
}
function fmtSavedAtLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function openSaveSlotsOverlay() {
  let overlay = $('vn-saves-overlay');
  if (!overlay) {
    overlay = el('div', null, { id: 'vn-saves-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '存档 / 读档' });
    overlay.hidden = true;
    overlay.setAttribute('style', 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(4,6,10,0.72);backdrop-filter:blur(3px);');
    const panel = el('div', null, { id: 'vn-saves-panel', style: 'box-sizing:border-box;width:min(860px,94vw);max-height:calc(100vh - 16px);overflow:auto;padding:10px 14px;border-radius:12px;border:1px solid rgba(217,184,114,0.45);background:linear-gradient(180deg,rgba(18,24,36,0.98),rgba(10,14,22,0.98));color:#e8ecf4;box-shadow:0 18px 48px rgba(0,0,0,0.6);font-family:inherit;' });
    const head = el('div', null, { style: 'display:flex;align-items:center;justify-content:space-between;gap:0.6rem;margin-bottom:6px;' });
    head.appendChild(el('strong', '存档 / 读档', { style: 'font-size:0.98rem;line-height:1.25;color:#f3d892;letter-spacing:0.04em;' }));
    const closeBtn = el('button', '关闭', { type: 'button', id: 'vn-saves-close', style: 'padding:0.16rem 0.66rem;border-radius:999px;cursor:pointer;border:1px solid rgba(217,184,114,0.5);background:rgba(217,184,114,0.12);color:#f3d892;font-size:0.76rem;' });
    onClick(closeBtn, () => { overlay.hidden = true; });
    head.appendChild(closeBtn);
    panel.appendChild(head);
    panel.appendChild(el('div', null, { id: 'vn-saves-grid', style: 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;' }));
    overlay.appendChild(panel);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) overlay.hidden = true; });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !overlay.hidden) overlay.hidden = true; });
    document.body.appendChild(overlay);
  }
  overlay.hidden = false;
  const grid = $('vn-saves-grid');
  const renderSlots = (slots) => {
    if (!grid) return;
    grid.replaceChildren();
    const bySlot = new Map((slots || []).map((s) => [Number(s.slot), s]));
    for (let i = 0; i <= 3; i++) {
      const meta = bySlot.get(i) || { slot: i, isAuto: i === 0, empty: true };
      const isAuto = i === 0 || meta.isAuto;
      const card = el('div', null, {
        'data-slot': i,
        style: 'display:flex;flex-direction:column;gap:0.18rem;padding:8px 10px;border-radius:10px;border:1px solid rgba(217,184,114,0.3);background:rgba(255,255,255,0.035);min-width:0;',
      });
      const top = el('div', null, { style: 'display:flex;align-items:center;justify-content:space-between;gap:0.5rem;' });
      top.appendChild(el('strong', `槽位 ${i}${isAuto ? ' · 自动存档' : ' · 手动存档'}`, { style: 'font-size:0.84rem;line-height:1.25;color:#f3d892;' }));
      if (meta.empty) {
        top.appendChild(el('span', '空槽位', { style: 'padding:0.04rem 0.5rem;border-radius:999px;font-size:0.68rem;border:1px solid rgba(152,162,179,0.5);color:#98a2b3;background:rgba(152,162,179,0.12);' }));
      }
      card.appendChild(top);
      if (meta.empty) {
        card.appendChild(el('div', '暂无存档数据', { style: 'font-size:0.74rem;color:#98a2b3;' }));
      } else {
        const addRow = (label, value, clamp2) => {
          const row = el('div', null, { style: 'font-size:0.74rem;line-height:1.32;color:#d7dde8;display:flex;gap:0.35rem;min-width:0;' });
          row.appendChild(el('span', label, { style: 'color:#98a2b3;flex:none;' }));
          const valStyle = clamp2
            ? 'min-width:0;flex:1 1 auto;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-overflow:ellipsis;overflow-wrap:anywhere;'
            : 'min-width:0;overflow-wrap:anywhere;';
          row.appendChild(el('span', value || '—', { style: valStyle }));
          card.appendChild(row);
        };
        addRow('地点', meta.scene);
        addRow('回合', `第 ${Number(meta.savedTurn) || 0} 回合`);
        addRow('时段', meta.slotTime);
        addRow('摘要', meta.summary, true);
        addRow('保存时间', fmtSavedAtLocal(meta.savedAt));
      }
      const actions = el('div', null, { style: 'display:flex;gap:0.4rem;margin-top:0.1rem;flex-wrap:wrap;' });
      if (!isAuto) {
        const saveBtn = el('button', meta.empty ? '保存' : '覆盖', { type: 'button', 'data-save-slot': i, style: 'padding:0.18rem 0.66rem;border-radius:8px;cursor:pointer;border:1px solid rgba(217,184,114,0.55);background:rgba(217,184,114,0.14);color:#f3d892;font-size:0.74rem;' });
        onClick(saveBtn, () => post('/api/rp/save-slot', { slot: i }).then((r) => {
          vnToast(`已存至槽位 ${i}（第 ${r.savedTurn} 回合）`);
          return req('/api/rp/slots', { cache: 'no-store' }).then((s) => renderSlots(s?.slots || []));
        }).catch(() => vnToast(`槽位 ${i} 保存失败`)));
        actions.appendChild(saveBtn);
      }
      const loadBtn = el('button', '读取', { type: 'button', 'data-load-slot': i, style: `padding:0.18rem 0.66rem;border-radius:8px;font-size:0.74rem;border:1px solid rgba(125,200,255,0.5);background:rgba(125,200,255,0.12);color:#bfe3ff;${meta.empty ? 'opacity:0.4;cursor:not-allowed;' : 'cursor:pointer;'}` });
      if (meta.empty) loadBtn.disabled = true;
      onClick(loadBtn, () => {
        if (meta.empty) return;
        post('/api/rp/load-slot', { slot: i }).then((r) => {
          renderRpState(r);
          overlay.hidden = true;
          vnToast(isAuto ? '已读取自动存档' : `已读取槽位 ${i}`);
        }).catch(() => vnToast(isAuto ? '自动存档为空' : `槽位 ${i} 为空`));
      });
      actions.appendChild(loadBtn);
      card.appendChild(actions);
      grid.appendChild(card);
    }
  };
  if (grid) grid.replaceChildren(el('div', '读取存档槽位中…', { style: 'font-size:0.82rem;color:#98a2b3;grid-column:1/-1;' }));
  req('/api/rp/slots', { cache: 'no-store' }).then((r) => renderSlots(r?.slots || [])).catch(() => {
    if (grid) grid.replaceChildren(el('div', '读取存档槽位失败', { style: 'font-size:0.82rem;color:#f0a35e;grid-column:1/-1;' }));
  });
}
function initRpgQualityOfLife() {
  const logDrawer = $('log-drawer');
  const openLog = () => {
    if (!logDrawer) return;
    logDrawer.hidden = false;
    req('/api/rp/state', { cache: 'no-store' }).then((r) => {
      const box = $('vn-backlog-body');
      if (!box) return;
      const hist = r?.state?.history || [];
      if (!hist.length) { box.textContent = '暂无历史对话记录'; return; }
      box.replaceChildren(...hist.map((h) => {
        const cls = h.role === 'player' ? 'vn-backlog-row is-player' : 'vn-backlog-row';
        const who = h.role === 'player' ? '你' : (h.speaker || '叙述者');
        return el('div', `${who}：${h.content || ''}`, { class: cls });
      }));
      box.scrollTop = box.scrollHeight;
    }).catch(() => {});
  };
  if ($('btn-vn-log')) onClick($('btn-vn-log'), openLog);
  if ($('orange-text')) onClick($('orange-text'), advanceVnDialogue);
  if ($('btn-vn-next-beat')) onClick($('btn-vn-next-beat'), advanceVnDialogue);
  if ($('orange-text')) {
    $('orange-text').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); advanceVnDialogue(); }
    });
  }
  // VN controls: speed / auto / skip / help toggles.
  syncVnSpeedLabel();
  if ($('btn-vn-speed')) onClick($('btn-vn-speed'), cycleVnSpeed);
  if ($('btn-vn-auto')) onClick($('btn-vn-auto'), () => setVnAuto(!vnPlay.auto));
  if ($('btn-vn-skip')) onClick($('btn-vn-skip'), () => setVnSkip(!vnPlay.skip));
  const shortcutCard = $('vn-shortcuts');
  const toggleShortcuts = (force) => {
    if (!shortcutCard) return;
    shortcutCard.hidden = typeof force === 'boolean' ? !force : !shortcutCard.hidden;
  };
  if ($('btn-vn-help')) onClick($('btn-vn-help'), () => toggleShortcuts());
  if ($('btn-close-shortcuts')) onClick($('btn-close-shortcuts'), () => toggleShortcuts(false));
  // Wheel-up on the dialogue box (when already at the top of the text) opens the backlog.
  const wheelTargets = [$('orange-text'), $('vn-msg-window')].filter(Boolean);
  for (const node of wheelTargets) {
    node.addEventListener('wheel', (ev) => {
      if (ev.deltaY < -20 && node.scrollTop <= 0) { ev.preventDefault(); openLog(); }
    }, { passive: false });
  }
  // Global VN keys: A auto, ? help, F8 gear/variable debug HUD, hold Ctrl = fast-forward while held.
  document.addEventListener('keydown', (ev) => {
    const tag = String(ev.target?.tagName || '').toLowerCase();
    const inField = tag === 'input' || tag === 'textarea' || tag === 'select' || ev.target?.isContentEditable;
    if (ev.key === 'F8') { ev.preventDefault(); $('gear-mini-hud')?.click(); return; }
    if (inField || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === '?') { ev.preventDefault(); toggleShortcuts(); }
    else if (ev.key.toLowerCase() === 'a') { ev.preventDefault(); setVnAuto(!vnPlay.auto); }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Control' && !vnPlay.skip && !ev.repeat) { vnPlay.ctrlHold = true; setVnSkip(true); }
  });
  document.addEventListener('keyup', (ev) => {
    if (ev.key === 'Control' && vnPlay.ctrlHold) { vnPlay.ctrlHold = false; setVnSkip(false); }
  });
  if ($('btn-close-log')) onClick($('btn-close-log'), () => { if (logDrawer) logDrawer.hidden = true; });
  if ($('btn-vn-undo')) {
    onClick($('btn-vn-undo'), () => post('/api/rp/undo', {}).then((r) => {
      renderRpState(r);
      vnToast('已撤回上一回合');
    }).catch((e) => vnToast(e.message || '无可撤回')));
  }
  if ($('btn-vn-save')) {
    onClick($('btn-vn-save'), () => post('/api/rp/save-slot', { slot: 1 }).then((r) => {
      vnToast(`已存至槽位 1（第 ${r.savedTurn} 回合）`);
    }).catch(() => vnToast('存档失败')));
  }
  if ($('btn-vn-load')) {
    onClick($('btn-vn-load'), () => post('/api/rp/load-slot', { slot: 1 }).then((r) => {
      renderRpState(r);
      vnToast('已读取槽位 1');
    }).catch(() => vnToast('槽位 1 为空')));
  }
  // Keyboard shortcuts: 1/2/3 pick visible choice buttons when not typing in an input/textarea
  document.addEventListener('keydown', (ev) => {
    const tag = String(ev.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (ev.key === '1' || ev.key === '2' || ev.key === '3') {
      const btns = document.querySelectorAll('#orange-choices button');
      const target = btns[Number(ev.key) - 1];
      if (target) { ev.preventDefault(); target.click(); }
    }
  });
}
function initProjectHub() {
  const drawer = $('project-hub-drawer');
  const statusEl = $('proj-status');
  const renderList = (projects = [], activeId = '') => {
    const row = $('proj-list-row');
    if (!row) return;
    row.replaceChildren();
    if (!projects.length) {
      row.appendChild(el('span', '暂无自定义工程，可在下方一键新建或粘贴 JSON 导入。', { style: 'font-size:0.82rem;color:#98a2b3' }));
      return;
    }
    projects.forEach((p) => {
      const label = `${p.id === activeId ? '● ' : ''}${p.name}（${p.companion}）`;
      const b = el('button', label, { type: 'button' });
      onClick(b, () => post('/api/projects/switch', { id: p.id }).then((r) => {
        renderRpState(r);
        renderList(r.projects, r.activeId);
        if (statusEl) statusEl.textContent = `已切换到工程：${p.name}`;
      }));
      row.appendChild(b);
    });
  };
  const refresh = () => req('/api/projects', { cache: 'no-store' }).then((r) => {
    if (r?.ok) renderList(r.projects, r.activeId);
  }).catch(() => {});
  if ($('btn-open-projects')) {
    onClick($('btn-open-projects'), () => {
      if (!drawer) return;
      drawer.hidden = !drawer.hidden;
      if (!drawer.hidden) refresh();
    });
  }
  if ($('btn-close-projects')) onClick($('btn-close-projects'), () => { if (drawer) drawer.hidden = true; });
  if ($('btn-proj-create')) {
    onClick($('btn-proj-create'), () => {
      const name = ($('proj-name')?.value || '').trim();
      const companion = ($('proj-companion')?.value || '').trim() || '新角色';
      const openingText = ($('proj-opening')?.value || '').trim();
      if (!name) { if (statusEl) statusEl.textContent = '请先填新游戏标题'; return; }
      post('/api/projects/import', { name, companion, openingText }).then((r) => {
        renderRpState(r);
        renderList(r.projects, r.activeId);
        if (statusEl) statusEl.textContent = `已创建并进入新游戏：${name}`;
        if (drawer) drawer.hidden = true;
        vnToast(`已进入新游戏：${name}`);
      }).catch((e) => { if (statusEl) statusEl.textContent = `创建失败：${e.message || e}`; });
    });
  }
  if ($('btn-proj-export')) {
    onClick($('btn-proj-export'), () => req('/api/projects/export', { cache: 'no-store' }).then((r) => {
      if ($('proj-opening')) $('proj-opening').value = JSON.stringify(r, null, 2);
      if (statusEl) statusEl.textContent = '已导出当前工程 JSON 到上方文本框，可直接复制备份。';
    }).catch(() => { if (statusEl) statusEl.textContent = '导出失败'; }));
  }
  if ($('btn-proj-import-json')) {
    onClick($('btn-proj-import-json'), () => {
      const raw = ($('proj-opening')?.value || '').trim();
      if (!raw) { if (statusEl) statusEl.textContent = '请先在文本框粘贴 p1.game_project.v1 JSON'; return; }
      let parsed;
      try { parsed = JSON.parse(raw); } catch { if (statusEl) statusEl.textContent = 'JSON 格式不正确'; return; }
      const proj = parsed?.project || parsed;
      const name = ($('proj-name')?.value || '').trim() || proj?.name || '导入新游戏';
      post('/api/projects/import', { ...proj, name }).then((r) => {
        renderRpState(r);
        renderList(r.projects, r.activeId);
        if (statusEl) statusEl.textContent = `已导入并进入：${name}`;
        if (drawer) drawer.hidden = true;
        vnToast(`已导入工程：${name}`);
      }).catch((e) => { if (statusEl) statusEl.textContent = `导入失败：${e.message || e}`; });
    });
  }
}
const SKIN_LIST = ['gilded', 'parchment', 'jade', 'obsidian'];
const SKIN_NAME = { gilded: '鎏金星夜', parchment: '羊皮古卷', jade: '松霜青玉', obsidian: '暗夜毛玻璃' };
function applyWindowSkin(skinId = 'gilded', persist = true) {
  const clean = SKIN_LIST.includes(skinId) ? skinId : 'gilded';
  const wrap = $('live-orange-stage');
  if (wrap) {
    SKIN_LIST.forEach((s) => wrap.classList.remove(`skin-${s}`));
    wrap.classList.add(`skin-${clean}`);
  }
  if ($('rm-skin-select')) $('rm-skin-select').value = clean;
  if (persist) {
    try { localStorage.setItem('p1_rm_skin', clean); } catch { /* ignore */ }
    post('/api/database/save', { section: 'skin', skin: clean }).catch(() => {});
  }
  vnToast(`窗口皮肤：${SKIN_NAME[clean]}`);
}
function resetWindowPositions() {
  document.querySelectorAll('.rm-draggable').forEach((node) => {
    node.style.transform = '';
    const key = node.dataset.dragKey;
    if (key) { try { localStorage.removeItem(`p1_winpos_${key}`); } catch { /* ignore */ } }
  });
  vnToast('已复位全部窗口位置');
}
function initWindowSkinAndDrag() {
  let savedSkin = 'gilded';
  try { savedSkin = localStorage.getItem('p1_rm_skin') || 'gilded'; } catch { /* ignore */ }
  applyWindowSkin(savedSkin, false);
  // Drag support for NameBox/Message window & HUD status window (persisted per key, double-click resets)
  document.querySelectorAll('.rm-draggable').forEach((win) => {
    const key = win.dataset.dragKey;
    if (!key) return;
    let pos = { x: 0, y: 0 };
    try {
      const parsed = JSON.parse(localStorage.getItem(`p1_winpos_${key}`) || 'null');
      if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) pos = parsed;
    } catch { /* ignore */ }
    if (pos.x || pos.y) win.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    const handle = document.querySelector(`[data-drag-handle="${key}"]`) || win;
    let drag = null;
    handle.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button, input, textarea, select')) return;
      if (ev.button !== 0) return;
      drag = { sx: ev.clientX, sy: ev.clientY, ox: pos.x, oy: pos.y };
      handle.setPointerCapture?.(ev.pointerId);
    });
    handle.addEventListener('pointermove', (ev) => {
      if (!drag) return;
      const nx = Math.max(-280, Math.min(280, Math.round(drag.ox + ev.clientX - drag.sx)));
      const ny = Math.max(-240, Math.min(180, Math.round(drag.oy + ev.clientY - drag.sy)));
      pos = { x: nx, y: ny };
      win.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      try { localStorage.setItem(`p1_winpos_${key}`, JSON.stringify(pos)); } catch { /* ignore */ }
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('dblclick', () => {
      pos = { x: 0, y: 0 };
      win.style.transform = '';
      try { localStorage.removeItem(`p1_winpos_${key}`); } catch { /* ignore */ }
      vnToast('已复位该窗口');
    });
  });
  // Corner fixed icon dock bindings (66RPG / MOG quick icons)
  const dockMap = [
    ['dock-log', () => $('btn-vn-log')?.click()],
    ['dock-undo', () => $('btn-vn-undo')?.click()],
    ['dock-save', () => openSaveSlotsOverlay()],
    ['dock-load', () => openSaveSlotsOverlay()],
    ['dock-proj', () => $('btn-open-projects')?.click()],
    ['dock-skin', () => {
      const cur = $('rm-skin-select')?.value || 'gilded';
      const next = SKIN_LIST[(SKIN_LIST.indexOf(cur) + 1) % SKIN_LIST.length];
      applyWindowSkin(next, true);
    }],
  ];
  dockMap.forEach(([id, fn]) => { if ($(id)) onClick($(id), fn); });
  if ($('rm-skin-select')) $('rm-skin-select').addEventListener('change', (ev) => applyWindowSkin(ev.target.value, true));
  if ($('btn-reset-winpos')) onClick($('btn-reset-winpos'), resetWindowPositions);
  // Global shortcuts: Ctrl+S save, Ctrl+L load, Ctrl+Z undo (outside text fields), L backlog
  document.addEventListener('keydown', (ev) => {
    const tag = String(ev.target?.tagName || '').toLowerCase();
    const inField = tag === 'input' || tag === 'textarea' || tag === 'select';
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); $('btn-vn-save')?.click(); }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'l') { ev.preventDefault(); $('btn-vn-load')?.click(); }
    if ((ev.ctrlKey || ev.metaKey) && !inField && ev.key.toLowerCase() === 'z') { ev.preventDefault(); $('btn-vn-undo')?.click(); }
    if (!inField && !ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === 'l') { ev.preventDefault(); $('btn-vn-log')?.click(); }
  });
}
async function syncTransitionSlotSelect() {
  try {
    const snap = await req('/api/studio/state', { cache: 'no-store' });
    const slot = (snap?.pluginSlotsMeta || []).find((s) => s.slot === 'transition_slot');
    const specs = {};
    for (const c of slot?.contributions || []) {
      specs[c.id] = { mode: c.schema?.mode || c.id, durationMs: Number(c.schema?.durationMs ?? 0), label: c.label };
    }
    if (!Object.keys(specs).length) return;
    transitionSpecs = specs;
    const sel = $('vn-transition-select');
    if (!sel) return;
    sel.replaceChildren();
    for (const [id, spec] of Object.entries(specs)) sel.appendChild(el('option', spec.label || id, { value: id }));
    sel.value = readVnTransition();
  } catch { /* snapshot unavailable: keep static HTML options, CSS fallback timing */ }
}

function initVisualDatabase() {
  syncTransitionSlotSelect();
  const overlay = $('rm-db-drawer');
  if (!overlay) return;
  let db = null;
  let activeTab = 'actors';
  let selIdx = 0;
  const setStatus = (m) => { if ($('rm-db-status')) $('rm-db-status').textContent = m; };
  const makeField = (label, value, onChange, type = 'text') => {
    const wrap = el('label', null, { class: 'rm-db-field' });
    wrap.appendChild(el('span', label, { style: 'color:#d9b872;font-size:0.78rem' }));
    const ctrl = type === 'textarea'
      ? el('textarea', value ?? '', { rows: '3' })
      : (type === 'checkbox'
        ? el('input', null, { type: 'checkbox' })
        : el('input', null, { type, value: String(value ?? '') }));
    if (type === 'checkbox') ctrl.checked = Boolean(value);
    ctrl.addEventListener(type === 'checkbox' ? 'change' : 'input', () => {
      onChange(type === 'checkbox' ? ctrl.checked : (type === 'number' ? Number(ctrl.value) : ctrl.value));
    });
    wrap.appendChild(ctrl);
    return wrap;
  };
  const renderForm = () => {
    const form = $('rm-db-form');
    if (!form || !db) return;
    const list = db[activeTab] || [];
    const item = list[selIdx];
    if (!item) { form.textContent = '当前分类为空，点左侧「＋ 新增」添加条目。'; return; }
    const fields = [];
    if (activeTab === 'actors') {
      fields.push(
        makeField('角色 ID（英文/数字）', item.id, (v) => { item.id = v; }),
        makeField('角色姓名', item.name, (v) => { item.name = v; renderList(); }),
        makeField('定位 / 身份', item.role, (v) => { item.role = v; }),
        makeField('信任度 (0-100)', item.trust, (v) => { item.trust = v; }, 'number'),
        makeField('当前心绪', item.mood, (v) => { item.mood = v; }),
      );
    } else if (activeTab === 'maps') {
      fields.push(
        makeField('地点 ID', item.id, (v) => { item.id = v; }),
        makeField('地点名称', item.name, (v) => { item.name = v; renderList(); }),
        makeField('场景氛围描述', item.desc, (v) => { item.desc = v; }, 'textarea'),
      );
    } else if (activeTab === 'items') {
      fields.push(makeField('物品名称', item.name, (v) => { item.name = v; renderList(); }));
    } else if (activeTab === 'switches') {
      fields.push(
        makeField('开关键名', item.key, (v) => { item.key = v; renderList(); }),
        makeField('开关状态（勾选 = ON）', item.value, (v) => { item.value = v; renderList(); }, 'checkbox'),
      );
    } else if (activeTab === 'variables') {
      fields.push(
        makeField('变量键名', item.key, (v) => { item.key = v; renderList(); }),
        makeField('数值', item.value, (v) => { item.value = v; renderList(); }, 'number'),
      );
    } else if (activeTab === 'lorebook') {
      fields.push(
        makeField('触发词（逗号分隔）', Array.isArray(item.keys) ? item.keys.join(',') : item.keys, (v) => { item.keys = v; }),
        makeField('设定内容（命中即注入 LLM）', item.content, (v) => { item.content = v; renderList(); }, 'textarea'),
      );
    }
    form.replaceChildren(...fields);
  };
  const renderList = () => {
    const box = $('rm-db-list');
    if (!box || !db) return;
    const list = db[activeTab] || [];
    box.replaceChildren(...list.map((it, idx) => {
      const label = activeTab === 'actors' ? `${it.name} (${it.trust})`
        : (activeTab === 'switches' ? `${it.key}: ${it.value ? 'ON' : 'OFF'}`
          : (activeTab === 'variables' ? `${it.key} = ${it.value}`
            : (activeTab === 'lorebook' ? `${(Array.isArray(it.keys) ? it.keys[0] : it.keys) || it.id}` : (it.name || it.id))));
      const b = el('button', `${String(idx + 1).padStart(2, '0')}  ${label}`, {
        type: 'button', class: 'rm-db-item', 'aria-selected': idx === selIdx ? 'true' : 'false',
      });
      onClick(b, () => { selIdx = idx; renderList(); renderForm(); });
      return b;
    }));
  };
  const loadDb = () => req('/api/database', { cache: 'no-store' }).then((r) => {
    if (!r?.ok) return;
    db = r.database;
    if (db.skin) applyWindowSkin(db.skin, false);
    renderList();
    renderForm();
    setStatus('已加载当前工程数据库');
  }).catch(() => setStatus('加载数据库失败'));
  const openDb = () => {
    overlay.hidden = false;
    loadDb();
    if (state.lastPortraitSlot && $('rm-asset-slot')) {
      $('rm-asset-slot').value = state.lastPortraitSlot;
    }
  };
  const closeDb = () => { overlay.hidden = true; };
  ['btn-open-db', 'btn-vn-db', 'dock-db', 'rm-face-frame'].forEach((id) => {
    if ($(id)) onClick($(id), openDb);
  });
  if ($('sg-mini-hud') && $('sg-popover')) {
    onClick($('sg-mini-hud'), async () => {
      const pop = $('sg-popover');
      if (!pop.hidden && pop.dataset.mode === 'sg') { pop.hidden = true; return; }
      pop.hidden = false;
      pop.dataset.mode = 'sg';
      pop.textContent = '读取 Story Grid 状态中…';
      try {
        const r = await req('/api/story-process/state', { cache: 'no-store' });
        const sg = r?.storyProcess?.storyGrid || {};
        const fs = sg.foolscap || {};
        pop.textContent = `价值反转：${sg.valueAxis?.start || '—'} → ${sg.valueAxis?.end || '—'} ｜ 激励：${fs.incitingIncident || '—'} ｜ 危机：${fs.crisis || '—'} ｜ 高潮：${fs.climax || '—'}`;
      } catch {
        pop.textContent = '暂时无法读取 Story Grid 状态。';
      }
    });
  }
  if ($('gear-mini-hud') && $('sg-popover')) {
    const renderGearPopover = async (pop) => {
      pop.replaceChildren(el('div', '读取齿轮流向与 RPG Maker 状态中…'));
      let gearText = '暂时无法读取齿轮流向。';
      try {
        const r = await req('/api/gear/flow', { cache: 'no-store' });
        const pg = r?.activePage;
        const steps = (r?.lastTrace?.steps || []).map((s) => s.gear).join(' → ') || '尚未运行回合';
        const swOn = Object.keys(r?.switches || {}).filter((k) => r.switches[k] === true).join('、') || '无';
        const selfOn = Object.keys(r?.selfSwitches || {}).filter((k) => r.selfSwitches[k] === true).join('、') || '无';
        const v = r?.variables || {};
        gearText = `当前事件页：${pg ? `${pg.label} (${pg.trigger})` : '无'} ｜ 齿轮链：${steps} ｜ 变量：turn=${v.turn ?? 0} trust=${v.trust ?? 0} tension=${v.tension ?? 0} world_turns=${v.world_turns ?? 0} ｜ 开关：${swOn} ｜ 独立开关：${selfOn}`;
      } catch { /* keep fallback text */ }
      let snap = null;
      try { snap = await req('/api/studio/state', { cache: 'no-store' }); } catch { snap = null; }
      const frag = document.createDocumentFragment();
      frag.appendChild(el('div', gearText, { style: 'margin-bottom:0.4rem;' }));
      let rpSt = null;
      try { rpSt = await req('/api/rp/state', { cache: 'no-store' }); } catch { rpSt = null; }
      const liveVars = rpSt?.state?.variables;
      if (liveVars) {
        const varBox = el('div', null, { style: 'display:flex;flex-wrap:wrap;gap:0.34rem;margin-bottom:0.42rem;align-items:center;' });
        varBox.appendChild(el('span', '可调变量：', { style: 'font-size:0.74rem;color:#98a2b3;' }));
        const keys = ['trust', 'tension', ...Object.keys(liveVars).filter((k) => k !== 'trust' && k !== 'tension')];
        const btnStyle = 'padding:0 0.4rem;border-radius:6px;font-size:0.72rem;cursor:pointer;border:1px solid rgba(152,162,179,0.5);'
          + 'background:rgba(152,162,179,0.1);color:#b8c4d8;';
        for (const k of keys) {
          let cur = Number(liveVars[k]);
          if (k === 'trust') {
            const rs = rpSt?.state;
            const rel = Object.values(rs?.relationships || {}).find((n) => n?.name === rs?.companion);
            const rt = Number(rel?.trust);
            if (rel && rel.trust !== null && rel.trust !== undefined && Number.isFinite(rt)) cur = rt;
          }
          if (!Number.isFinite(cur)) continue;
          const grp = el('span', null, { 'data-gear-var': k, style: 'display:inline-flex;align-items:center;gap:0.15rem;' });
          const adj = (delta) => {
            post('/api/rp/set-var', { key: k, delta })
              .then(async () => {
                const fresh = await req('/api/rp/state', { cache: 'no-store' });
                if (fresh?.ok) renderRpState(fresh);
                await renderGearPopover(pop);
              })
              .catch(() => vnToast('调整变量失败'));
          };
          const minus = el('button', '-5', { type: 'button', 'data-var-delta': '-5', style: btnStyle });
          const plus = el('button', '+5', { type: 'button', 'data-var-delta': '5', style: btnStyle });
          onClick(minus, () => adj(-5));
          onClick(plus, () => adj(5));
          grp.append(el('span', k, { style: 'font-size:0.72rem;color:#98a2b3;' }), minus,
            el('b', String(cur), { style: 'font-size:0.74rem;color:#f3d892;min-width:1.4rem;text-align:center;' }), plus);
          varBox.appendChild(grp);
        }
        frag.appendChild(varBox);
      }
      if (snap) {
        const lintCount = snap.lint?.issues?.length || 0;
        const traceArr = Array.isArray(snap.lastVmTrace) ? snap.lastVmTrace : [];
        const traceText = traceArr.length
          ? traceArr.slice(-3).map((t) => plain(t)).filter(Boolean).join(' · ').slice(0, 180)
          : '尚未运行';
        const traceRow = el('div', null, { style: 'display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.35rem;font-size:0.74rem;' });
        traceRow.appendChild(el('span', `VM Trace：${traceText}`, { style: 'color:#b8c4d8;' }));
        traceRow.appendChild(el('span', lintCount > 0 ? `⚠ 规则警告 ${lintCount}` : '规则检查 0 警告', {
          style: `padding:0.02rem 0.42rem;border-radius:999px;${lintCount > 0 ? 'color:#ffd27a;border:1px solid rgba(240,163,94,0.65);background:rgba(240,163,94,0.16);' : 'color:#98a2b3;border:1px solid rgba(152,162,179,0.4);'}`,
        }));
        frag.appendChild(traceRow);
        const swBox = el('div', null, { style: 'display:flex;flex-wrap:wrap;gap:0.32rem;margin-bottom:0.42rem;align-items:center;' });
        swBox.appendChild(el('span', '全局开关：', { style: 'font-size:0.74rem;color:#98a2b3;' }));
        const entries = Object.entries(snap.switches || {});
        if (!entries.length) swBox.appendChild(el('span', '无', { style: 'font-size:0.74rem;color:#98a2b3;' }));
        for (const [key, cur] of entries) {
          const on = cur === true;
          const pill = el('button', `${key}: ${on ? 'ON' : 'OFF'}`, {
            type: 'button', 'data-gear-switch': key, 'aria-pressed': on ? 'true' : 'false',
            style: `padding:0.08rem 0.52rem;border-radius:999px;font-size:0.72rem;cursor:pointer;border:1px solid ${on ? 'rgba(126,217,160,0.65)' : 'rgba(152,162,179,0.5)'};background:${on ? 'rgba(126,217,160,0.18)' : 'rgba(152,162,179,0.1)'};color:${on ? '#a9efc4' : '#b8c4d8'};`,
          });
          onClick(pill, () => {
            post('/api/studio/action', { op: 'toggle_switch', scope: 'global', key, value: !on })
              .then(() => renderGearPopover(pop))
              .catch(() => vnToast('切换开关失败'));
          });
          swBox.appendChild(pill);
        }
        frag.appendChild(swBox);
        const rulesBtn = el('button', '打开规矩调试台', {
          type: 'button', id: 'gear-open-rules',
          style: 'padding:0.18rem 0.66rem;border-radius:8px;font-size:0.74rem;cursor:pointer;border:1px solid rgba(217,184,114,0.5);background:rgba(217,184,114,0.12);color:#f3d892;',
        });
        onClick(rulesBtn, () => {
          pop.hidden = true;
          document.querySelector('[data-ss-cat="rules"]')?.click();
        });
        frag.appendChild(rulesBtn);
      } else {
        frag.appendChild(el('div', '暂时无法读取工作室状态。', { style: 'font-size:0.74rem;color:#f0a35e;' }));
      }
      pop.replaceChildren(frag);
    };
    onClick($('gear-mini-hud'), async () => {
      const pop = $('sg-popover');
      if (!pop.hidden && pop.dataset.mode === 'gear') { pop.hidden = true; return; }
      pop.hidden = false;
      pop.dataset.mode = 'gear';
      await renderGearPopover(pop);
    });
  }
  if ($('btn-close-db')) onClick($('btn-close-db'), closeDb);
  overlay.querySelectorAll('[data-db-tab]').forEach((btn) => {
    onClick(btn, () => {
      activeTab = btn.dataset.dbTab || 'actors';
      selIdx = 0;
      overlay.querySelectorAll('[data-db-tab]').forEach((b) => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
      renderList();
      renderForm();
    });
  });
  if ($('btn-db-add')) {
    onClick($('btn-db-add'), () => {
      if (!db) return;
      const list = db[activeTab] || [];
      const blank = activeTab === 'actors' ? { id: `npc_${list.length + 1}`, name: '新角色', role: '旅人', trust: 50, mood: '平静' }
        : (activeTab === 'maps' ? { id: `map_${list.length + 1}`, name: '新地点', desc: '' }
          : (activeTab === 'items' ? { id: `item_${list.length + 1}`, name: '新物品' }
            : (activeTab === 'switches' ? { key: `sw_${list.length + 1}`, value: false }
              : (activeTab === 'variables' ? { key: `var_${list.length + 1}`, value: 0 }
                : { id: `lore_${list.length + 1}`, keys: ['新词'], content: '补充设定' }))));
      list.push(blank);
      db[activeTab] = list;
      selIdx = list.length - 1;
      renderList();
      renderForm();
    });
  }
  if ($('btn-db-del')) {
    onClick($('btn-db-del'), () => {
      if (!db || !(db[activeTab] || []).length) return;
      db[activeTab].splice(selIdx, 1);
      selIdx = Math.max(0, selIdx - 1);
      renderList();
      renderForm();
    });
  }
  if ($('btn-db-save')) {
    onClick($('btn-db-save'), () => {
      if (!db) return;
      post('/api/database/save', { section: activeTab, items: db[activeTab] || [] }).then((r) => {
        db = r.database;
        renderRpState(r);
        renderList();
        renderForm();
        setStatus(`已保存「${activeTab}」并实时同步主窗口`);
        vnToast('数据库已更新');
      }).catch((e) => setStatus(`保存失败：${e.message || e}`));
    });
  }
  const assetStatus = (m) => { if ($('rm-asset-status')) $('rm-asset-status').textContent = m; };
  const resolveUploadSlot = () => {
    const base = $('rm-asset-slot')?.value || currentPortraitSlot || 'portrait';
    const layer = $('rm-asset-layer')?.value || '';
    if (layer && base.startsWith('actor_')) return `${base}${layer}`;
    return base;
  };
  if ($('btn-rm-asset-upload')) {
    onClick($('btn-rm-asset-upload'), () => {
      const slot = resolveUploadSlot();
      const file = $('rm-asset-file')?.files?.[0];
      if (!file) { assetStatus('请先选择一张本地 PNG / JPG / WebP / GIF 图片'); return; }
      const reader = new FileReader();
      reader.onload = () => {
        const raw = String(reader.result || '');
        const b64 = raw.includes(',') ? raw.split(',')[1] : '';
        if (!b64) { assetStatus('图片编码读取失败'); return; }
        post('/api/assets/upload', { slot, filename: file.name, mime: file.type || 'image/png', dataBase64: b64 })
          .then((r) => {
            assetStatus(`已替换槽位 ${slot} → ${r.url}`);
            return req('/api/rp/state', { cache: 'no-store' });
          })
          .then((st) => { if (st?.ok) renderRpState(st); vnToast('立绘/背景已更新'); })
          .catch((e) => assetStatus(`上传失败：${e.message || e}`));
      };
      reader.readAsDataURL(file);
    });
  }
  let pendingQuickSlot = 'scene_windblume_plaza';
  const transSelect = $('vn-transition-select');
  if (transSelect) {
    transSelect.addEventListener('change', () => {
      const next = hasTransition(transSelect.value) ? transSelect.value : 'fade';
      try { localStorage.setItem(VN_TRANSITION_KEY, next); } catch { /* ignore */ }
      flashVnVeil(next);
      vnToast(`转场已切换：${transSelect.options[transSelect.selectedIndex]?.text || next}`);
    });
  }
  const quickInput = $('quick-asset-input');
  if (quickInput) {
    const pick = (slot) => { pendingQuickSlot = slot; quickInput.click(); };
    if ($('btn-quick-bg')) onClick($('btn-quick-bg'), () => pick(currentBgSlot || 'bg'));
    if ($('btn-quick-portrait')) onClick($('btn-quick-portrait'), () => pick(currentPortraitSlot || 'portrait'));
    quickInput.addEventListener('change', () => {
      const file = quickInput.files?.[0];
      const slot = pendingQuickSlot;
      quickInput.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const raw = String(reader.result || '');
        const b64 = raw.includes(',') ? raw.split(',')[1] : '';
        if (!b64) { vnToast('图片编码读取失败'); return; }
        post('/api/assets/upload', { slot, filename: file.name, mime: file.type || 'image/png', dataBase64: b64 })
          .then(() => req('/api/rp/state', { cache: 'no-store' }))
          .then((st) => {
            if (st?.ok) renderRpState(st);
            const isBg = slot === 'bg' || slot.startsWith('scene_');
            vnToast(isBg ? `场景背景已更新 (${slot})` : `立绘已更新 (${slot})`);
          })
          .catch((e) => vnToast(`上传失败：${e.message || e}`));
      };
      reader.readAsDataURL(file);
    });
  }
  if ($('btn-rm-asset-clear')) {
    onClick($('btn-rm-asset-clear'), () => {
      const slot = resolveUploadSlot();
      post('/api/assets/clear', { slot })
        .then(() => {
          assetStatus(`已恢复槽位 ${slot} 为内置离线 SVG`);
          return req('/api/rp/state', { cache: 'no-store' });
        })
        .then((st) => { if (st?.ok) renderRpState(st); vnToast('已恢复默认 SVG'); })
        .catch((e) => assetStatus(`恢复失败：${e.message || e}`));
    });
  }
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'F9') { ev.preventDefault(); overlay.hidden ? openDb() : closeDb(); }
    if (ev.key === 'Escape' && !overlay.hidden) { ev.preventDefault(); closeDb(); }
  });
  initStudioWorkbench({ overlay, setTab: (tabId) => {
    activeTab = tabId;
    selIdx = 0;
    overlay.querySelectorAll('[data-db-tab]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.dbTab === tabId ? 'true' : 'false'));
    overlay.hidden = false;
    loadDb();
  } });
}

function initStudioWorkbench({ setTab } = {}) {
  const shell = $('rm-studio-shell');
  if (!shell) return;
  const setText = (id, text) => { if ($(id)) $(id).textContent = String(text ?? ''); };
  const refreshInspector = async () => {
    try {
      const [gear, sp] = await Promise.all([
        req('/api/gear/flow', { cache: 'no-store' }),
        req('/api/story-process/state', { cache: 'no-store' }),
      ]);
      const pg = gear?.activePage;
      const v = gear?.variables || {};
      const swOn = Object.keys(gear?.switches || {}).filter((k) => gear.switches[k] === true);
      const selfOn = Object.keys(gear?.selfSwitches || {}).filter((k) => gear.selfSwitches[k] === true);
      const steps = (gear?.lastTrace?.steps || []).map((s) => s.gear);
      setText('studio-active-page', pg ? `${pg.label} [${pg.trigger}] (P=${pg.priority})` : '无命中事件页');
      setText('studio-vars', `变量: turn=${v.turn ?? 0} · trust=${v.trust ?? 0} · tension=${v.tension ?? 0} · world=${v.world_turns ?? 0}`);
      setText('studio-switches', `开关: ${swOn.length ? swOn.join(', ') : '无'}`);
      setText('studio-self-switches', `独立开关: ${selfOn.length ? selfOn.join(', ') : '无'}`);
      setText('studio-gear-chain', steps.length ? steps.join(' → ') : '尚未运行回合（发送一句行动即驱动全部 7 引擎）');
      const listEl = $('studio-page-list');
      if (listEl) {
        listEl.replaceChildren(...(gear?.pages || []).map((p) => {
          const row = el('div', `P${p.priority} · ${p.label} (${p.trigger})`, {
            class: `rm-page-row${pg && pg.id === p.id ? ' is-hit' : ''}`,
          });
          return row;
        }));
      }
      const spObj = sp?.storyProcess || {};
      const modeLbl = spObj.structureMode === 'kishotenketsu' ? '起承转合' : '冲突升级';
      const sgOk = sp?.audit?.storyGridOk ? '五诫✓' : '五诫缺';
      setText('studio-story-meta', `预设=${spObj.preset || 'windblume'} · ${modeLbl} · ${sgOk} · 伏笔${sp?.audit?.openGunCount ?? 0}`);
      setText('studio-sb-scene', `场景: ${gear?.sceneId || '—'}`);
      setText('studio-sb-page', `事件页: ${pg ? pg.label : '—'}`);
      setText('studio-sb-gears', `齿轮: ${steps.length || 7} 引擎`);
      setText('studio-sb-mode', `模式: ${modeLbl} / ${spObj.syuzhetMode || '—'}`);
    } catch {
      setText('studio-active-page', '读取齿轮流失败');
    }
  };
  document.querySelectorAll('[data-studio-go]').forEach((btn) => {
    onClick(btn, () => {
      const target = String(btn.dataset.studioGo || '');
      if (target.startsWith('db:') && typeof setTab === 'function') setTab(target.slice(3));
    });
  });
  document.querySelectorAll('[data-studio-view]').forEach((btn) => {
    onClick(btn, () => {
      const view = String(btn.dataset.studioView || 'orange');
      const tab = document.querySelector(`[data-p1-view="${view}"]`);
      if (tab) tab.click();
      document.querySelectorAll('[data-studio-view]').forEach((b) => b.classList.toggle('is-active', b === btn));
    });
  });
  if ($('studio-btn-proj')) onClick($('studio-btn-proj'), () => $('btn-open-projects')?.click());
  if ($('studio-btn-refresh')) onClick($('studio-btn-refresh'), refreshInspector);
  if ($('btn-orange-send')) onClick($('btn-orange-send'), () => setTimeout(refreshInspector, 1200));
  if ($('btn-preset-wind')) onClick($('btn-preset-wind'), () => setTimeout(refreshInspector, 600));
  if ($('btn-preset-dsmp')) onClick($('btn-preset-dsmp'), () => setTimeout(refreshInspector, 600));
  refreshInspector();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
