const state = {
  viewerId: 'player', opSeq: 1, fest: null, assets: null, textMapping: null, em: null, emFocusId: '',
  dir: null, activeOffer: null, trustBelief: 0.5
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
    const reason = detail?.code ?? detail?.error ?? detail?.message;
    throw new Error(`${path} 失败 (${res.status})${reason == null ? '' : `：${fmt(reason)}`}`);
  }
  const data = res.status === 204 ? {} : await res.json();
  if (data.error) throw new Error(fmt(data.error));
  return data;
}
function post(path, body = {}) {
  return req(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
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
  const [festData, snapData] = await Promise.all([
    req(`/api/festival/state?viewerId=${encodeURIComponent(state.viewerId)}`, { cache: 'no-store' }),
    req('/snapshot', { cache: 'no-store' })
  ]);
  state.fest = festData.festival ?? festData.fest ?? festData;
  state.assets = snapData.assets ?? snapData.snapshot?.assets ?? snapData.snap?.assets ?? {};
  state.textMapping = snapData.textMapping ?? snapData.snapshot?.textMapping ?? snapData.snap?.textMapping ?? {};
  renderAll();
  if ($('emergence-panel')) {
    await loadEmergence().catch(e => { $('em-status').textContent = e.message ?? String(e); });
  }
  if ($('storylet-stag-panel')) {
    await loadDirector().catch(e => { $('dir-offer-out').textContent = e.message ?? String(e); });
  }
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
    if (slot === 'portrait') $('rival-portrait').src = url;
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
function init() {
  if (new URLSearchParams(window.location.search).get('debug') === '1') {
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
  $('viewer-select').addEventListener('change', viewerChange);
  pending = loadAll().catch(report);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
