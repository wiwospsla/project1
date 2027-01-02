import { renderStylePackPanel } from './style_pack_panel.js';
import {
  INSPECTOR_CONTAINER_ID,
  ensureInspectorStyles,
  wireInspectorEntries,
} from './context_inspector.js';
// 同一扇 dialog 供独立页与工作台复用。调用方在事件返回时立即检查 open。
function ensureUniqueInspector(doc = document) {
  if (!doc || typeof doc.getElementById !== 'function') return null;
  let node = doc.getElementById(INSPECTOR_CONTAINER_ID);
  if (!node && typeof doc.createElement === 'function') {
    node = doc.createElement('aside');
    node.id = INSPECTOR_CONTAINER_ID;
    node.hidden = true;
    node.setAttribute('aria-label', '统一检视器');
    doc.body?.append(node);
  }
  return node;
}
function mountGallery() {
  try {
    ensureInspectorStyles(document);
    ensureUniqueInspector(document);
  } catch { /* ignore */ }
  wireInspectorEntries(document);
  if (document.getElementById('oc-gallery')) return;
  const standalone = document.body.classList.contains('oc-page');
  const el = (tag, cls = '', text = '') => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  };
  function button(text, id, run, cls = '') {
    const b = el('button', cls, text);
    if (id) b.id = `oc-${id}`;
    b.type = 'button';
    b.onclick = run;
    return b;
  }
  function row(...parts) {
    const n = el('div', 'oc-row');
    n.append(...parts);
    return n;
  }
  function field(text, control) {
    const label = el('label', 'oc-field', text);
    label.append(control);
    return label;
  }
  const heading = text => el('h3', '', text);
  const hint = text => el('p', 'oc-hint', text);
  const visible = v => v && !v.hidden && !v.private && !v.secret && !v.isHidden && v.visible !== false &&
    (!v.visibility || ['public', 'visible', 'known'].includes(v.visibility));
  const list = items => Array.isArray(items) ? items.filter(visible) : [];
  const same = (a, b) => String(a) === String(b);
  const tabs = { today:'今日人生', relations:'关系', journal:'手记', profile:'原始档案', looks:'外观工作室', style:'风格' };
  const categories = { avatar:'头像', daily:'日常', expression:'表情', outfit:'服装', era:'时期' };
  const plans = { auto:'自主安排', rest:'休息', train:'训练', work:'工作', observe:'观察' };
  const root = el('dialog');
  root.id = 'oc-gallery';
  root.setAttribute('aria-label', 'OC 人物馆');
  const head = el('header', 'oc-row');
  const back = button('← 返回', 'back', () => leave(false));
  const close = button('回到舞台', 'close', () => leave(true));
  const refresh = button('刷新', 'refresh', () => guard(() => request()));
  head.append(back, el('strong', '', '人物画册'), el('small', '', 'OC  /  GALLERY'), refresh, close);
  const status = el('div', 'oc-status');
  status.id = 'oc-status';
  status.setAttribute('role', 'status');
  const warning = el('div', 'oc-row oc-warning');
  warning.hidden = true;
  const fallbackBanner = el('div', 'oc-row oc-fallback-banner');
  fallbackBanner.id = 'oc-fallback-banner';
  fallbackBanner.hidden = true;
  const layout = el('div', 'oc-layout');
  const shelf = el('aside');
  const page = el('article');
  layout.append(shelf, page);
  root.append(head, status, warning, fallbackBanner, layout);
  document.body.append(root);

  let state, actor, pending, dirty = false, tab = 'today', target, generation = 0;
  let timelineFullLoaded = false;
  let searchQuery = '', tlQuery = '', tlBranch = '', tlWitness = '', tlPage = 1;
  const INITIAL_TIMELINE_LIMIT = 40;
  const TL_PAGE_SIZE = 50;
  let lastTriggerFocus = null, savedScroll = 0, noteDraftCache = '';
  const VIEW_KEY = 'p1.oc.gallery.view.v1';
  const DRAFT_KEY = id => `p1.oc.note.${state?.preset || 'windblume'}.${id}`;
  function saveViewState() {
    try {
      sessionStorage.setItem(VIEW_KEY, JSON.stringify({
        actorId: target || actor?.id || '',
        tab,
        scrollTop: page.scrollTop || 0,
        searchQuery,
        tlQuery,
        tlBranch,
        tlWitness,
        tlPage,
      }));
    } catch { /* ignore */ }
  }
  function loadViewState() {
    try { return JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null'); } catch { return null; }
  }
  function say(message = '', error = false) {
    status.textContent = message;
    status.classList.toggle('oc-error', Boolean(error));
    status.classList.toggle('oc-ok', Boolean(message && !error && (message.startsWith('已更新') || message.startsWith('已保存'))));
  }
  function makeTechDetails(summaryText, rows = []) {
    const clean = rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
    if (!clean.length) return null;
    const det = el('details', 'oc-tech-details');
    det.append(el('summary', '', summaryText));
    const dl = el('dl', 'oc-tech-list');
    for (const [k, v] of clean) {
      const r = el('div', 'oc-tech-row');
      r.append(el('dt', '', k), el('dd', '', String(v)));
      dl.append(r);
    }
    det.append(dl);
    return det;
  }
  const profileKey = () => JSON.stringify(['p1.profile',state.preset,actor.id]);
  function forgetProfile() {
    if (tab === 'profile' && actor) try { sessionStorage.removeItem(profileKey()); } catch { /* storage disabled */ }
  }
  function guard(next) {
    if (pending || !warning.hidden) return;
    if (!dirty) return next();
    const focus = document.activeElement;
    const hide = () => {
      warning.hidden = true;
      layout.inert = head.inert = false;
      warning.replaceChildren();
    };
    const keep = button('继续编辑', 'keep', () => { hide(); focus?.focus(); });
    warning.replaceChildren('有未保存的内容，放弃这份草稿？', keep,
      button('放弃草稿', 'discard', () => { hide(); forgetProfile(); clearTaskEdit(); dirty = false; render(); next(); }));
    layout.inert = head.inert = true;
    warning.hidden = false;
    keep.focus();
  }
  function leave(stage) {
    if (pending?.writing) return say('正在提交，请等待操作结果。');
    pending?.controller.abort();
    pending = null;
    guard(() => {
      saveViewState();
      ++generation;
      if (standalone) {
        if (!stage && document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) history.back();
        else location.assign('/');
      } else {
        root.close(stage ? 'stage' : '');
        shelf.replaceChildren();
        page.replaceChildren();
        state = actor = null;
        if (lastTriggerFocus?.isConnected) try { lastTriggerFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
        lastTriggerFocus = null;
      }
    });
  }
  root.oncancel = e => {
    e.preventDefault();
    if (!warning.hidden) warning.querySelector('#oc-keep').click();
    else leave(false);
  };
  for (const type of ['keydown', 'keyup']) root.addEventListener(type, e => e.stopPropagation());
  window.addEventListener('beforeunload', e => {
    if (root.open && (dirty || pending?.writing)) { e.preventDefault(); e.returnValue = ''; }
  });
  async function api(path, payload, signal) {
    const res = await fetch(path, { cache:'no-store', signal, ...(payload ? {
      method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(payload)
    } : {}) });
    const data = await res.json();
    if (!res.ok || !data.ok || !Array.isArray(data.actors)) {
      if (data.code === 'STALE_PROJECT') throw new Error('工程已切换，未提交。请切回原工程或刷新人物馆。');
      if (data.code === 'STALE_OC_GRAPH') {
        const err = new Error('人格预览已过期（关联人格图已变化），未提交。已为你刷新最新预演，请核对后再推进。');
        err.code = 'STALE_OC_GRAPH';
        err.status = 409;
        throw err;
      }
      throw new Error(res.status === 409 ? '版本已变动，请先复制草稿，再刷新人物。' : data.message || data.code || '读取失败，请刷新重试。');
    }
    return data;
  }
  const galleryUrl = full => (full ? '/api/gallery' : `/api/gallery?timelineLimit=${INITIAL_TIMELINE_LIMIT}`);
  async function request(payload, life = false, opts = {}) {
    if (pending) return;
    const useFullTimeline = opts.fullTimeline !== undefined ? Boolean(opts.fullTimeline) : timelineFullLoaded;
    const fetchUrl = galleryUrl(useFullTimeline);
    if (!payload && !life && editingTaskId) clearTaskEdit();
    const job = pending = { controller:new AbortController(), writing:!!payload };
    const signal = job.controller.signal;
    const timeout = setTimeout(() => job.controller.abort(), 30000);
    layout.inert = refresh.disabled = true;
    say(payload ? '正在提交…' : '正在翻开画册…');
    let committed = false;
    try {
      if (payload) Object.assign(payload,{projectId:state.projectId,preset:state.preset});
      if (life) {
        const lifeBody = { ...payload, actorId: actor.id, epoch: state.epoch, expectedRev: state.studioRev };
        if (payload?.op === 'soloStep') {
          lifeBody.expectedOcGraphRev = payload.expectedOcGraphRev !== undefined
            ? payload.expectedOcGraphRev
            : (actor?.nextStepPreview ? (actor.nextStepPreview.ocGraphRev ?? null) : null);
        }
        await api('/api/life', lifeBody, signal);
        committed = true;
        if (payload?.op === 'saveTask' && same(payload.taskId, editingTaskId)) clearTaskEdit();
        dirty = false;
        window.dispatchEvent(new Event('p1:studio-changed'));
      } else if (payload) {
        payload.preset = state.preset;
        if (payload.op !== 'create') Object.assign(payload, { actorId:actor.id, expectedRev:actor.rev });
      }
      const data = await api(fetchUrl, life ? null : payload, signal);
      if (job !== pending) return;
      if (payload?.op === 'deleteTask' && same(payload.taskId, editingTaskId)) clearTaskEdit();
      if (payload?.op === 'profile') forgetProfile();
      if (!payload || life) timelineFullLoaded = useFullTimeline;
      state = data;
      state.actors = list(data.actors);
      if (payload?.op === 'create') { target = data.createdId; tab = 'profile'; }
      actor = state.actors.find(a => same(a.id, target ?? state.companionId));
      if (!actor && target == null) actor = state.actors[0];
      target = actor?.id ?? target;
      dirty = false;
      render(payload?.op === 'addLook' ? data.createdId ?? actor?.looks?.at(-1)?.id : undefined);
      say(!payload ? '' : payload.op === 'addLook' ? '已保存新版本，可预览后应用到舞台。' : '已更新');
      if (payload && !life) {
        if (['wear','addLook'].includes(payload.op)) {
          const detail = { actorId:target, lookId:actor?.activeLookId, preset:data.preset };
          window.dispatchEvent(new CustomEvent('p1:media-updated', {detail}));
          if (standalone && window.BroadcastChannel) {
            const channel = new BroadcastChannel('p1-art-v1');
            channel.postMessage(detail);
            channel.close();
          }
        }
        window.dispatchEvent(new Event('p1:studio-changed'));
      }
    } catch (e) {
      if (job === pending) {
        if (life && !committed && (e.code === 'STALE_OC_GRAPH' || e.status === 409)) {
          try {
            const fresh = await api(fetchUrl, null, signal);
            if (job === pending) {
              state = fresh;
              state.actors = list(fresh.actors);
              actor = state.actors.find(a => same(a.id, target ?? state.companionId)) || state.actors[0];
              target = actor?.id ?? target;
              render();
            }
          } catch { /* keep stale message */ }
        }
        say(committed ? '互动已提交，画册读取失败。请刷新，勿重复提交。' :
          e.name === 'AbortError' || e instanceof TypeError ? '无法确认结果，请刷新核对。' : e.message, true);
      }
    } finally {
      clearTimeout(timeout);
      if (job === pending) { pending = null; layout.inert = refresh.disabled = false; }
    }
  }
  const AVATAR_TONES = ['#24554a', '#5a4326', '#334e68', '#5c3c58', '#3c5a3e', '#69402e'];
  const RAW_NAME_FALLBACKS = new Map([
    ['windblume', '风花之刻（待命名角色）'],
    ['未命名角色', '未填写姓名档案'],
    ['unnamed', '未填写姓名档案'],
    ['温', '温迪（简称：温）'],
  ]);
  function displayActorName(a) {
    const raw = String(a?.name ?? '').trim();
    if (!raw) return '未填写姓名档案';
    const mapped = RAW_NAME_FALLBACKS.get(raw.toLowerCase()) || RAW_NAME_FALLBACKS.get(raw);
    return mapped || raw;
  }
  function displayBranchName(branch) {
    const raw = String(branch ?? '').trim();
    if (raw.toLowerCase() === 'windblume') return '风花之刻';
    if (raw.toLowerCase() === 'dsmp_s2') return 'DSMP · 第二季';
    return raw;
  }
  function avatarTone(a) {
    const key = String(a?.id || a?.name || 'oc');
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = ((h * 31) + key.charCodeAt(i)) >>> 0;
    return AVATAR_TONES[h % AVATAR_TONES.length];
  }
  function portrait(a, look, cls) {
    const frame = el('div', cls);
    const src = look ? look.url : a.portrait;
    const isLarge = String(cls || '').includes('oc-frame');
    const nameText = displayActorName(a);
    const initial = Array.from(nameText)[0] || '未';
    const fallback = el('div', 'oc-avatar-fallback');
    fallback.setAttribute('aria-label', `${nameText}（暂无立绘）`);
    fallback.style.setProperty('--oc-avatar-bg', avatarTone(a));
    const glyph = el('span', 'oc-avatar-glyph', initial);
    fallback.append(glyph);
    if (isLarge) {
      const caption = el('span', 'oc-avatar-name', nameText);
      const isUnnamed = !String(a?.name ?? '').trim() || String(a?.name ?? '').trim().toLowerCase() === 'unnamed';
      const meta = [isUnnamed ? '未填写姓名档案 · 可在原始档案修改名字' : '', a.role, a.location].filter(Boolean).join(' · ') || '暂无立绘 · 可在「外观工作室」上传';
      const sub = el('span', 'oc-avatar-meta', meta);
      fallback.append(caption, sub);
    }
    frame.append(fallback);
    if (src) {
      const img = el('img');
      img.alt = `${nameText} · ${look?.label || '立绘'}`;
      img.onload = () => { fallback.hidden = true; frame.classList.add('has-image'); };
      img.onerror = () => { img.remove(); fallback.hidden = false; frame.classList.remove('has-image'); };
      img.src = src;
      if (look) position(img, look);
      frame.append(img);
    }
    return frame;
  }
  function position(img, look) {
    img.style.transform = `translate(${Number(look.x)||0}%, ${Number(look.y)||0}%) scale(${Number(look.zoom)||1})`;
  }
  const active = a => list(a.looks).find(l => same(l.id, a.activeLookId));
  function select(id, section = 'today') {
    guard(() => {
      actor = state.actors.find(a => same(a.id, id));
      clearTaskEdit();
      target = id;
      tab = section;
      savedScroll = 0;
      say();
      saveViewState();
      render();
    });
  }
  function paintFallbackBanner() {
    const prov = state?.providers;
    const worldOff = prov?.world === 'disabled';
    const storyOff = prov?.story === 'disabled';
    if (!worldOff && !storyOff) {
      fallbackBanner.hidden = true;
      fallbackBanner.replaceChildren();
      return;
    }
    const labels = [worldOff ? '世界提供者已停用' : '', storyOff ? '剧情提供者已停用' : ''].filter(Boolean).join(' · ');
    fallbackBanner.hidden = false;
    fallbackBanner.replaceChildren(
      el('span', '', `独立生活模式（${labels}）— 人物画册、日程与长期时间线仍可正常运行。`),
    );
  }
  function render(previewId) {
    ++generation;
    const restoreScroll = savedScroll;
    shelf.replaceChildren();
    page.replaceChildren();
    if (!state) return;
    paintFallbackBanner();
    shelf.append(row(el('small', '', `馆藏  /  ${String(state.actors.length).padStart(2, '0')}`),
      button('＋ 新人物', 'new', () => select(target, 'create'))));
    const search = el('input', 'oc-search');
    search.id = 'oc-search';
    search.type = 'search';
    search.placeholder = '按姓名 / 身份 / 地点查找 OC';
    search.setAttribute('aria-label', '搜索人物');
    search.value = searchQuery;
    const cards = el('div', 'oc-cards');
    const paintShelfCards = () => {
      const q = searchQuery.trim().toLowerCase();
      cards.replaceChildren();
      const matched = state.actors.filter(a => !q || `${a.name} ${a.role || ''} ${a.location || ''} ${a.branch || ''}`.toLowerCase().includes(q));
      for (const a of matched) {
        const card = button('', '', () => select(a.id, tab === 'create' ? 'today' : tab), 'oc-card');
        card.dataset.ocActor = a.id;
        card.setAttribute('aria-pressed', String(a === actor && tab !== 'create'));
        const title = el('div');
        title.append(el('b', '', displayActorName(a)), el('small', '', [same(a.id, state.companionId) ? '同行' : '', a.standalone ? '独立' : '', a.role || a.location].filter(Boolean).join(' · ')));
        card.append(portrait(a, active(a), 'oc-thumb'), title);
        cards.append(card);
      }
      if (!matched.length) cards.append(hint('没有找到匹配的人物。'));
    };
    search.oninput = () => { searchQuery = search.value; saveViewState(); paintShelfCards(); };
    paintShelfCards();
    shelf.append(search, cards);
    if (tab === 'create') {
      const name = el('input');
      name.id = 'oc-name';
      name.maxLength = 64;
      name.placeholder = '例如：阿岚（无需 RPG / 世界即可独立创建）';
      const role = el('input');
      role.id = 'oc-role';
      role.maxLength = 40;
      role.placeholder = '职业或标签（选填）';
      const imgInput = el('input');
      imgInput.id = 'oc-create-file';
      imgInput.type = 'file';
      imgInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
      let createDataUrl = '', createFilename = '';
      const previewWrap = el('div', 'oc-row');
      imgInput.onchange = () => {
        const f = imgInput.files?.[0];
        if (!f) { createDataUrl = ''; createFilename = ''; previewWrap.replaceChildren(); return; }
        const reader = new FileReader();
        reader.onload = () => {
          createDataUrl = String(reader.result || '');
          createFilename = f.name;
          const img = el('img');
          img.src = createDataUrl;
          img.alt = '初始立绘预览';
          img.style.cssText = 'position:static;width:96px;height:120px;object-fit:cover;border-radius:8px;border:1px solid var(--rule)';
          previewWrap.replaceChildren(img, hint(f.name));
        };
        reader.readAsDataURL(f);
      };
      name.oninput = () => { dirty = !!(name.value || role.value || createDataUrl); };
      role.oninput = name.oninput;
      page.append(
        heading('新建独立人物'),
        hint('无需先建立世界或 RPG 剧本，填好名字（可选立绘）即可独立生活与记录时间线。'),
        field('姓名', name),
        field('职业 / 身份标签（选填）', role),
        field('初始立绘图片（选填）', imgInput),
        previewWrap,
        row(button('创建人物', 'create', () => {
          if (!name.value.trim()) return say('请填写姓名。', true);
          const payload = { op:'create', name:name.value.trim(), role:role.value.trim() };
          if (createDataUrl) { payload.dataUrl = createDataUrl; payload.filename = createFilename; }
          request(payload);
        }, 'oc-primary'), button('取消', 'cancel', () => select(target))),
      );
      return;
    }
    if (!actor) { page.append(heading(state.actors.length ? '请选择一位人物' : '画册尚空'), hint('点击「＋ 新人物」开始记录。')); return; }
    const title = el('div', 'oc-title');
    title.append(el('small', '', `N° ${String(state.actors.indexOf(actor)+1).padStart(2, '0')}   /   ${[actor.role, actor.location, actor.branch ? `分支:${displayBranchName(actor.branch)}` : ''].filter(Boolean).join('  ·  ') || '人物档案'}`), el('h2', '', displayActorName(actor)));
    const nav = el('nav', 'oc-row');
    for (const [key, label] of Object.entries(tabs)) {
      const b = button(label, '', () => { if (key !== tab) select(actor.id, key); });
      b.dataset.ocTab = key;
      b.setAttribute('aria-pressed', String(key === tab));
      nav.append(b);
    }
    const body = el('div', 'oc-spread');
    const art = el('div', 'oc-art');
    const content = el('section');
    body.append(art, content);
    page.append(title, nav, body);
    if (tab === 'looks') { studio(art, content, previewId); page.scrollTop = restoreScroll; return; }
    if (tab === 'style') { body.classList.add('spp-full'); mountStyleTab(content); page.scrollTop = restoreScroll; return; }
    art.append(portrait(actor, active(actor), 'oc-frame'), hint(active(actor)?.label || '人物立绘'));
    // Optional cross-module links (shared shell / story / game)
    const links = actor.optionalLinks || {};
    const linkRow = row();
    linkRow.style.justifyContent = 'center';
    linkRow.style.marginTop = '8px';
    const mkLink = (href, text, disabledHint) => {
      if (!href) {
        const span = el('span', 'oc-link-chip is-disabled', `${text}（已停用）`);
        span.title = disabledHint;
        return span;
      }
      const a = el('a', 'oc-link-chip', text);
      a.href = href;
      a.onclick = () => saveViewState();
      return a;
    };
    linkRow.append(
      mkLink(links.stage, '主舞台 / 工作台 ↗', '世界提供者已停用'),
      mkLink(links.story, '剧本分镜台 ↗', '剧情提供者已停用'),
    );
    art.append(linkRow);
    if (tab === 'profile') { profile(content); page.scrollTop = restoreScroll; return; }
    if (actor.archived && tab === 'today') {
      content.append(hint('这个人物留在画册中。进入当前世界后，可以安排生活。'),
        button('进入当前世界', 'join', () => request({op:'join'}),'oc-primary'));
      return;
    }
    if (tab === 'today') { today(content); page.scrollTop = restoreScroll; return; }
    if (tab === 'relations') {
      content.append(heading('人物关系'));
      for (const [id, rel] of Object.entries(actor.relations || {})) {
        const other = state.actors.find(a => same(a.id, id));
        if (!visible(rel) || (!other && id !== 'player')) continue;
        content.append(el('b', '', id === 'player' ? '与你' : other.name), hint(`熟悉 ${score(rel.familiarity)}　·　信任 ${score(rel.trust)}`));
      }
      if (content.childElementCount === 1) content.append(hint('还没有可见的关系记录。'));
      if (state.providers?.story === 'disabled') content.append(hint('剧情提供者已停用，仅显示本地关系记录。'));
      logs(content, '共同经历', actor.memories, 'turn', '回合');
    } else {
      renderTimelinePanel(content, actor);
      content.append(heading('人物随笔'), el('p', '', actor.profile?.notes || '可在原始档案中写下随笔。'));
    }
    page.scrollTop = restoreScroll;
  }
  const score = n => Number.isFinite(n) ? Math.round(n) : '—';
  function logs(box, label, items, key, unit) {
    box.append(heading(label));
    const entries = list(items).filter(l => l.text).reverse();
    if (!entries.length) box.append(hint('这页还没有记录。'));
    for (const l of entries) box.append(el('small', '', `第 ${l[key] ?? '—'} ${unit}`), el('p', 'oc-entry', l.text));
  }
  function mergeClientTimeline(a) {
    const out = [];
    const seenIds = new Set();
    const seenFp = new Set();
    const add = (e) => {
      if (!e || !e.text) return;
      const idKey = e.id ? `id:${e.id}` : '';
      const fpKey = `fp:${e.lifeTick ?? e.tick ?? 0}|${e.worldTick ?? e.tick ?? 0}|${e.kind || 'life'}|${String(e.text).trim()}`;
      if ((idKey && seenIds.has(idKey)) || seenFp.has(fpKey)) return;
      if (idKey) seenIds.add(idKey);
      seenFp.add(fpKey);
      out.push(e);
    };
    if (Array.isArray(a.timelineArchive)) a.timelineArchive.forEach(add);
    if (Array.isArray(a.timeline)) a.timeline.forEach(add);
    if (Array.isArray(a.lifeLog)) a.lifeLog.forEach(add);
    return out;
  }
  function isPublicTimelineEntry(e) {
    if (!e || e.hidden || e.private || e.secret || e.isHidden || e.visible === false) return false;
    return !e.visibility || ['public', 'visible', 'known'].includes(e.visibility);
  }
  function renderTimelinePanel(box, a) {
    const wrap = el('div', 'oc-timeline-box');
    const all = mergeClientTimeline(a);
    const totalAll = Math.max(all.length, Number.isFinite(a.timelineTotal) ? a.timelineTotal : 0);
    wrap.append(heading(`长期记忆时间线（共 ${totalAll} 条）`));
    const tools = el('div', 'oc-tl-tools');
    const search = el('input');
    search.id = 'oc-tl-search';
    search.type = 'search';
    search.placeholder = '搜索事件、地点、标签或分支…';
    search.setAttribute('aria-label', '搜索时间线');
    search.value = tlQuery;
    const branchSel = el('select');
    branchSel.id = 'oc-tl-branch';
    branchSel.setAttribute('aria-label', '按分支筛选');
    branchSel.add(new Option('全部分支', ''));
    const branchOptions = [...new Set([...(a.branches || []), a.branch || state.preset, ...all.map(e => e.branch)].filter(Boolean))];
    for (const br of branchOptions) branchSel.add(new Option(`分支：${br}`, br));
    branchSel.value = tlBranch;
    const witnessSel = el('select');
    witnessSel.id = 'oc-tl-witness';
    witnessSel.setAttribute('aria-label', '按见证范围筛选');
    witnessSel.add(new Option('全部见证', ''));
    const witnessOptions = [...new Set([...(a.witnessScopes || []), 'self', ...all.map(e => e.witness)].filter(Boolean))];
    for (const w of witnessOptions) witnessSel.add(new Option(`见证：${w}`, w));
    witnessSel.value = tlWitness;
    const clearBtn = button('重置', 'tl-clear', () => {
      tlQuery = tlBranch = tlWitness = '';
      tlPage = 1;
      search.value = branchSel.value = witnessSel.value = '';
      saveViewState();
      paintEntries();
    });
    tools.append(search, branchSel, witnessSel, clearBtn);
    const resultsBox = el('div');
    resultsBox.id = 'oc-tl-list';
    const summary = el('p', 'oc-hint');
    summary.id = 'oc-tl-summary';
    const pager = el('div', 'oc-row');
    pager.id = 'oc-tl-pager';
    const truncatedNotice = a.timelineTruncated ? el('div', 'oc-row oc-tl-truncated') : null;
    if (truncatedNotice) {
      truncatedNotice.id = 'oc-tl-truncated';
      const shownCount = Number.isFinite(a.timeline?.length) ? a.timeline.length : INITIAL_TIMELINE_LIMIT;
      const noticeText = `共 ${totalAll} 条，当前显示最近 ${shownCount} 条`;
      truncatedNotice.append(
        el('span', 'oc-hint', noticeText),
        button('加载全部', 'tl-load-all', () => guard(() => request(null, false, { fullTimeline: true }))),
      );
    }
    let recallSeq = 0;
    function renderTimelineResults(pageItems, totalFiltered, totalPages, isAll) {
      summary.textContent = isAll
        ? `共 ${totalAll} 条持久化记录（第 ${tlPage}/${totalPages} 页，每页 ${TL_PAGE_SIZE} 条，不受 24 条短日志截断限制）`
        : `筛选出 ${totalFiltered} / ${totalAll} 条记录（第 ${tlPage}/${totalPages} 页）`;
      resultsBox.replaceChildren();
      pager.replaceChildren();
      if (totalPages > 1) {
        const prevBtn = button('上一页', 'tl-prev', () => { if (tlPage > 1) { tlPage--; saveViewState(); paintEntries(); } });
        prevBtn.disabled = tlPage <= 1;
        const nextBtn = button('下一页', 'tl-next', () => { if (tlPage < totalPages) { tlPage++; saveViewState(); paintEntries(); } });
        nextBtn.disabled = tlPage >= totalPages;
        const info = el('small', '', `第 ${tlPage} / ${totalPages} 页 · 本页 ${pageItems.length} 条`);
        pager.append(prevBtn, info, nextBtn);
      }
      if (!pageItems.length) {
        resultsBox.append(hint('没有匹配的记忆记录。'));
        return;
      }
      for (const e of pageItems) {
        const card = el('div', 'oc-tl-entry');
        card.dataset.tlId = e.id || '';
        const meta = el('div', 'oc-tl-meta');
        meta.append(
          el('span', '', `生活 ${e.lifeTick ?? e.tick ?? 0} 步 / 世界 ${e.worldTick ?? e.tick ?? 0} 拍`),
          el('span', 'oc-badge is-branch', `分支：${e.branch || a.branch || state.preset || 'main'}`),
          el('span', 'oc-badge', `见证：${(e.witness || 'self') === 'self' ? '本人' : e.witness}`),
        );
        if (!isPublicTimelineEntry(e)) meta.append(el('span', 'oc-badge', '仅本人可见'));
        if (e.sceneName) meta.append(el('span', '', e.sceneName));
        card.append(meta, el('p', '', e.text));
        const tech = makeTechDetails('技术标识', [
          ['记录 ID', e.id],
          ['类型', e.kind],
          ['分支键', e.branch || a.branch || state.preset || 'main'],
          ['来源引用', e.sourceRef],
        ]);
        if (tech) card.append(tech);
        resultsBox.append(card);
      }
    }
    function paintLocalEntries() {
      const q = tlQuery.trim().toLowerCase();
      const filtered = all.filter(e => {
        if (!e || !e.text) return false;
        if (tlBranch && (e.branch || a.branch || state.preset) !== tlBranch) return false;
        if (tlWitness && (e.witness || 'self') !== tlWitness) return false;
        if (!q) return true;
        return `${e.text} ${e.kind || ''} ${e.sceneName || ''} ${e.branch || ''} ${e.witness || ''} ${(e.tags || []).join(' ')}`.toLowerCase().includes(q);
      }).slice().reverse();
      const totalPages = Math.max(1, Math.ceil(filtered.length / TL_PAGE_SIZE));
      if (tlPage > totalPages) tlPage = totalPages;
      if (tlPage < 1) tlPage = 1;
      const start = (tlPage - 1) * TL_PAGE_SIZE;
      renderTimelineResults(filtered.slice(start, start + TL_PAGE_SIZE), filtered.length, totalPages, filtered.length === all.length);
    }
    async function paintEntries() {
      const q = tlQuery.trim();
      if (!q && !tlBranch && !tlWitness) return paintLocalEntries();
      const seq = ++recallSeq;
      const params = new URLSearchParams({
        actorId: String(a.id || ''),
        q,
        page: String(tlPage),
        limit: String(TL_PAGE_SIZE),
      });
      if (tlBranch) params.set('branch', tlBranch);
      if (tlWitness) params.set('witness', tlWitness);
      try {
        const res = await fetch(`/api/oc/memory-recall?${params.toString()}`, { cache: 'no-store' });
        if (seq !== recallSeq || !resultsBox.isConnected) return;
        const data = await res.json();
        if (!res.ok || !data.ok || !Array.isArray(data.items)) return paintLocalEntries();
        const totalFiltered = Number.isFinite(data.total) ? data.total : data.items.length;
        const totalPages = Math.max(1, Number.isFinite(data.totalPages) ? data.totalPages : Math.ceil(totalFiltered / TL_PAGE_SIZE));
        if (tlPage > totalPages) tlPage = totalPages;
        if (tlPage < 1) tlPage = 1;
        renderTimelineResults(data.items, totalFiltered, totalPages, false);
      } catch {
        if (seq === recallSeq && resultsBox.isConnected) paintLocalEntries();
      }
    }
    search.oninput = () => { tlQuery = search.value; tlPage = 1; saveViewState(); paintEntries(); };
    branchSel.onchange = () => { tlBranch = branchSel.value; tlPage = 1; saveViewState(); paintEntries(); };
    witnessSel.onchange = () => { tlWitness = witnessSel.value; tlPage = 1; saveViewState(); paintEntries(); };
    paintEntries();
    // Quick manual memory append
    const memInput = el('input');
    memInput.id = 'oc-mem-input';
    memInput.placeholder = '记下一条新记忆或经历（持久化写入时间线）';
    memInput.maxLength = 400;
    const memPrivate = el('input');
    memPrivate.id = 'oc-mem-private';
    memPrivate.type = 'checkbox';
    const memPrivateLabel = el('label', 'oc-row');
    memPrivateLabel.append(memPrivate, el('small', '', '仅见证/私密'));
    const memBtn = button('记入时间线', 'mem-add', () => {
      const text = memInput.value.trim();
      if (!text) return say('请输入记忆内容。', true);
      request({
        op:'recordMemory',
        text,
        branch: tlBranch || a.branch || state.preset,
        witness: tlWitness || a.identityScope?.witness || a.linkedOcId || 'self',
        visibility: memPrivate.checked ? 'private' : 'public',
      }, true);
    });
    const memRow = row(memInput, memPrivateLabel, memBtn);
    memInput.style.flex = '1';
    wrap.append(tools, summary);
    if (truncatedNotice) wrap.append(truncatedNotice);
    wrap.append(memRow, pager, resultsBox);
    box.append(wrap);
  }
  function paintLive(live,a){
    const clock=state.clock||{},inv=a.invitation;
    const run=body=>guard(()=>request(body,true));
    const worldTick = state.worldTick ?? state.tick ?? 0;
    const soloCmdId = () => `solo_${a.id}_${state.studioRev ?? 0}_${(globalThis.crypto?.randomUUID?.() || Math.random().toString(16).slice(2)).slice(0, 12)}`;
    const bar=row(
      el('small','',`生活第 ${state.lifeTick} 步 · 世界第 ${worldTick} 拍 · ${clock.enabled?'实时中':'已暂停'}`),
      button(clock.enabled?'暂停实时':'开启实时相处','clock',()=>run({op:'configure',enabled:!clock.enabled,intervalMs:clock.enabled?clock.intervalMs:10000})),
      button('独立推进+1','solo-step',()=>run({op:'soloStep', commandId: soloCmdId()})),
      button('推进一步','step',()=>run({op:'step'})),
    );
    const bubbleData = a.bubble || { text: a.lifeLog?.at(-1)?.text || a.profile?.bio || '还没有一起度过的时光。' };
    const statusEl=el('b','oc-live-status',a.activity||'自由活动');
    const bubble=el('p','oc-bubble',bubbleData.text);
    const rel=a.relations?.player;
    const stats=el('small','oc-growth',`练习 ${a.practice||0}　熟悉 ${score(rel?.familiarity)}　信任 ${score(rel?.trust)}　时间线 ${a.timelineTotal ?? (a.timeline?.length || a.lifeLog?.length || 0)} 条`);
    const previewBox = el('div', 'oc-next-preview');
    previewBox.id = 'oc-next-step-preview';
    const nextPreview = a.nextStepPreview;
    if (nextPreview && typeof nextPreview === 'object') {
      const slotLabels = { morning:'清晨', afternoon:'午后', dusk:'黄昏', night:'夜晚', any:'随时' };
      const sourceLabels = {
        task: '日程任务',
        plan: '你的安排',
        gamelet: '公开对局',
        personality: '公开人格倾向',
        rest: '体力休整',
        routine: '日常节奏',
      };
      const sourceLabel = sourceLabels[nextPreview.selected] || '日常节奏';
      if (nextPreview.selected === 'gamelet') previewBox.classList.add('is-gamelet');
      else if (nextPreview.selected === 'personality') previewBox.classList.add('is-personality');
      else if (nextPreview.selected === 'rest') previewBox.classList.add('is-rest');
      const nextTick = Number.isFinite(nextPreview.lifeTick) ? nextPreview.lifeTick : ((state?.lifeTick ?? 0) + 1);
      const nextSlotText = slotLabels[nextPreview.currentSlot] || '';
      const headRow = el('div', 'oc-next-preview-head');
      headRow.append(
        el('span', 'oc-next-preview-kicker', `下一步预演（第 ${nextTick} 步${nextSlotText ? ` · ${nextSlotText}` : ''} · 只读）`),
        el('span', `oc-badge oc-next-source is-${nextPreview.selected || 'routine'}`, sourceLabel),
      );
      const actionText = nextPreview.label || nextPreview.job || '';
      const rawActivity = String(nextPreview.activity || '');
      const cleanActivity = actionText && rawActivity.startsWith(`${actionText} · `)
        ? rawActivity.slice(actionText.length + 3)
        : rawActivity;
      const actionLine = el('div', 'oc-next-preview-action', actionText && cleanActivity && actionText !== cleanActivity ? `${actionText} · ${cleanActivity}` : (actionText || cleanActivity));
      const rawReason = String(nextPreview.reason || '');
      const cleanReason = rawReason
        .replace(/ · (?:清晨|午后|黄昏|夜晚)(?=（|$)/g, '')
        .replace(/ · (?:morning|afternoon|dusk|night)\b/g, '')
        .replace(/\b(?:morning|afternoon|dusk|night)\b/g, s => slotLabels[s] || s)
        .trim();
      const reasonLine = el('p', 'oc-next-preview-reason', cleanReason);
      previewBox.append(headRow, actionLine, reasonLine);
      const tech = makeTechDetails('技术标识', [
        ['来源引用', nextPreview.sourceRef],
        ['人格图版本', nextPreview.ocGraphRev],
        ['人格状态', nextPreview.personality?.status],
        ['事件 ID', nextPreview.followup?.eventId],
        ['版本', nextPreview.followup?.version],
        ['场景', nextPreview.followup?.sceneName],
        ['分支', nextPreview.branch],
      ]);
      if (tech) previewBox.append(tech);
    } else {
      previewBox.hidden = true;
    }
    live.replaceChildren(bar,hint(state.waiting||'「独立推进+1」只推进生活步数，不推进世界拍数；也可开启实时相处。'),statusEl,bubble,previewBox,stats);
    const invBox = el('section', 'oc-invite-box');
    invBox.id = 'oc-invite-manager';
    invBox.setAttribute('aria-label', '邀约回应与管理');
    const invHead = el('div', 'oc-invite-head');
    const invStateLabel = !inv
      ? '暂无邀约'
      : inv.status === 'open'
        ? '待回应'
        : inv.status === 'booked'
          ? '已约定'
          : inv.status === 'accepted'
            ? '已接受'
            : inv.status === 'declined'
              ? '已婉拒'
              : '已更新';
    const invBadge = el('span', `oc-badge oc-invite-badge is-${inv?.status || 'none'}`, invStateLabel);
    invBadge.id = 'oc-invite-status';
    invHead.append(el('strong', '', '邀约回应 / 管理'), invBadge);
    invBox.append(invHead);
    if (a.invitationPreview?.reason && a.invitationPreview.disposition !== 'hold_back' && (!inv || !['open', 'booked'].includes(inv.status))) {
      invBox.append(hint(`下次世界步：${a.invitationPreview.reason}`));
    }
    const choice = row();
    choice.classList.add('oc-invite-actions');
    const inviteCmdId = tag => `inv_${a.id}_${tag}_${state.studioRev ?? 0}_${(globalThis.crypto?.randomUUID?.() || Math.random().toString(16).slice(2)).slice(0, 12)}`;
    const answer = accept => run({ op: 'answerInvite', inviteId: inv.id, accept, commandId: inviteCmdId(accept ? 'yes' : 'no') });
    const plan = action => run({ op: 'planTogether', inviteId: inv.id, action, commandId: inviteCmdId(action) });
    if (!inv) {
      invBox.append(hint('当前没有待回应或进行中的邀约。推进世界/生活步数后，若角色满足条件将在此显示。'));
      const disAcc = button('接受邀约', 'accept-disabled', () => {});
      const disDec = button('婉拒', 'decline-disabled', () => {});
      disAcc.disabled = true;
      disDec.disabled = true;
      choice.append(disAcc, disDec);
    } else if (inv.status === 'open') {
      statusEl.textContent = '邀请你一起';
      bubble.textContent = inv.interactionId === 'train_skill' ? '刚才那一段，我还想和你再练一次。现在有空吗？' : '上回一起坐着很舒服。要不要再陪我一会儿？';
      choice.append(button('好啊', 'accept', () => answer(true), 'oc-primary'), button('约下次', 'book', () => plan('book')), button('先不了', 'decline', () => answer(false)));
    } else if (inv.status === 'booked') {
      statusEl.textContent = `约好第 ${inv.due} 步 · ${inv.label}`;
      invBox.append(hint(`已约定于生活第 ${inv.due} 步一起「${inv.label || '同行'}」。`));
      if (state.lifeTick >= inv.due) {
        if (a.inviteDelay) choice.append(hint(a.inviteDelay));
        else choice.append(button('一起赴约', 'attend', () => plan('attend'), 'oc-primary'));
      }
      choice.append(button('改期', 'postpone', () => plan('postpone')), button('取消约定', 'cancel-plan', () => plan('cancel')));
    } else if (inv.status === 'declined') {
      statusEl.textContent = '已婉拒邀请';
      invBox.append(hint('已保留你的婉拒决定，不会自动改回接受；后续可由新的世界事件重新发起。'));
    } else if (inv.status === 'accepted') {
      if (a.lifeLog?.at(-1)?.text.startsWith('接受邀请')) statusEl.textContent = '已一起完成';
      invBox.append(hint('这份邀约已接受并记录在共同经历中。'));
    }
    invBox.append(choice);
    live.append(invBox);
  }
  let editingTaskId = null, taskDraft = null, taskEditDirty = false;
  function hasNoteDraft() {
    const noteEl = page.querySelector('#oc-note');
    return Boolean(noteEl ? noteEl.value : noteDraftCache);
  }
  function isTaskDraftDirty(task, draft) {
    if (!task || !draft) return false;
    return draft.title !== task.title ||
      draft.slot !== (task.slot || 'any') ||
      draft.action !== (task.action || 'work');
  }
  function setTaskEditDirty(flag) {
    taskEditDirty = Boolean(flag);
    dirty = taskEditDirty || hasNoteDraft();
  }
  function clearTaskEdit() {
    editingTaskId = null;
    taskDraft = null;
    if (taskEditDirty) {
      taskEditDirty = false;
      dirty = hasNoteDraft();
    }
  }
  function editTask(id, wrap) {
    if (pending || !warning.hidden) return;
    if (editingTaskId && !same(editingTaskId, id) && taskEditDirty) {
      say('请先保存或取消当前编辑中的任务。', true);
      return;
    }
    const targetTask = actor?.scheduleTasks?.find(x => same(x.id, id));
    if (!targetTask) return;
    editingTaskId = targetTask.id;
    taskDraft = { title: targetTask.title, slot: targetTask.slot || 'any', action: targetTask.action || 'work' };
    setTaskEditDirty(false);
    renderScheduleInto(wrap, actor);
  }
  function leaveTaskEdit(wrap, taskId) {
    clearTaskEdit();
    say();
    renderScheduleInto(wrap, actor);
    const item = [...page.querySelectorAll('.oc-task-item')].find(n => same(n.dataset.taskId, taskId));
    item?.querySelector('.oc-task-edit-btn')?.focus();
  }
  function renderScheduleBox(box, a) {
    const wrap = el('div', 'oc-schedule-box');
    const slotLabels = { morning:'清晨', afternoon:'午后', dusk:'黄昏', night:'夜晚', any:'随时' };
    const statusLabels = {
      due: '到期可执行',
      ready: '待到时段',
      deferred: '已延后',
      completed: '已完成',
      cancelled: '已取消',
    };
    const daySlots = ['morning', 'afternoon', 'dusk', 'night'];
    const curLifeTick = state?.lifeTick ?? 0;
    const currentSlot = a.currentSlot || state?.currentSlot || daySlots[(curLifeTick > 0 ? curLifeTick - 1 : 0) % daySlots.length];
    const nextLifeTick = Number.isFinite(a.nextStepPreview?.lifeTick) ? a.nextStepPreview.lifeTick : curLifeTick + 1;
    const nextSlot = a.nextStepPreview?.currentSlot || daySlots[(nextLifeTick > 0 ? nextLifeTick - 1 : 0) % daySlots.length];
    wrap.append(heading('日程与任务'));
    wrap.append(hint(`当前时段：${slotLabels[currentSlot] || '清晨'}（生活第 ${curLifeTick} 步）· 下一步时段：${slotLabels[nextSlot] || '清晨'}（生活第 ${nextLifeTick} 步）· 只有下一步到期的任务会被「独立推进+1」执行并移入历史。`));
    const planBar = row();
    for (const [k, label] of Object.entries(plans)) {
      const b = button(label, '', () => guard(() => request({ op:'plan', action:k }, true)));
      b.dataset.ocPlan = k;
      b.setAttribute('aria-pressed', String((a.plan || 'auto') === k));
      planBar.append(b);
    }
    wrap.append(planBar);
    const listBox = el('div');
    listBox.id = 'oc-task-list';
    const tasks = Array.isArray(a.scheduleTasks) ? a.scheduleTasks : [];
    const deriveStatus = (t) => {
      if (t.effectiveStatus) return t.effectiveStatus;
      if (t.status === 'completed' || t.done) return 'completed';
      if (t.status === 'cancelled') return 'cancelled';
      if (t.status === 'deferred') {
        if (!Number.isFinite(t.deferredUntilTick) || curLifeTick < t.deferredUntilTick) return 'deferred';
        return 'due';
      }
      return (t.slot === 'any' || t.slot === currentSlot) ? 'due' : 'ready';
    };
    const activeTasks = tasks.filter(t => {
      const st = deriveStatus(t);
      return st !== 'completed' && st !== 'cancelled';
    });
    const historyTasks = tasks.filter(t => {
      const st = deriveStatus(t);
      return st === 'completed' || st === 'cancelled';
    });
    const actionOptions = [['work','工作'],['train','训练'],['observe','观察'],['rest','休息']];
    const taskId = editingTaskId;
    if (taskId) {
      const targetTask = tasks.find(t => same(t.id, taskId));
      if (!targetTask) clearTaskEdit();
      else if (taskDraft) setTaskEditDirty(isTaskDraftDirty(targetTask, taskDraft));
    }
    if (!activeTasks.length) listBox.append(hint(historyTasks.length ? '当前没有进行中的日程任务，已完成或取消的记录保留在下方历史中。' : '还没有自定义日程任务，可以在下面添加。'));
    const buildTaskRow = (t, isHistory) => {
      const eff = deriveStatus(t);
      const item = el('div', `oc-task-item is-${eff}${eff === 'completed' ? ' is-done' : ''}`);
      item.dataset.taskId = t.id;
      item.dataset.taskStatus = eff;
      const isEditing = !isHistory && editingTaskId !== null && same(t.id, editingTaskId);
      if (isEditing) {
        const draft = taskDraft || { title: t.title, slot: t.slot || 'any', action: t.action || 'work' };
        taskDraft = draft;
        const editForm = el('div', 'oc-task-form oc-task-edit-form');
        const editSlot = el('select');
        editSlot.className = 'oc-task-edit-slot';
        editSlot.setAttribute('aria-label', '编辑任务时段');
        for (const [k, label] of Object.entries(slotLabels)) editSlot.add(new Option(label, k));
        editSlot.value = Object.hasOwn(slotLabels, draft.slot) ? draft.slot : 'any';
        const editTitle = el('input');
        editTitle.className = 'oc-task-edit-title';
        editTitle.maxLength = 80;
        editTitle.setAttribute('aria-label', '编辑任务名称');
        editTitle.placeholder = '输入日程任务名称';
        editTitle.value = draft.title;
        const editAct = el('select');
        editAct.className = 'oc-task-edit-action';
        editAct.setAttribute('aria-label', '编辑任务类型');
        for (const [k, label] of actionOptions) editAct.add(new Option(label, k));
        editAct.value = actionOptions.some(([k]) => k === draft.action) ? draft.action : 'work';
        const syncDraft = () => {
          draft.slot = editSlot.value;
          draft.title = editTitle.value;
          draft.action = editAct.value;
          const currentTask = actor?.scheduleTasks?.find(x => same(x.id, t.id)) || t;
          setTaskEditDirty(isTaskDraftDirty(currentTask, draft));
        };
        editSlot.onchange = syncDraft;
        editTitle.oninput = syncDraft;
        editAct.onchange = syncDraft;
        const saveEdit = () => {
          if (pending || !warning.hidden) return;
          const title = editTitle.value.trim();
          if (!title) { say('请填写任务名称。', true); editTitle.focus(); return; }
          const slot = editSlot.value;
          const action = editAct.value;
          const currentTask = actor?.scheduleTasks?.find(x => same(x.id, t.id)) || t;
          const unchanged = title === currentTask.title && slot === (currentTask.slot || 'any') && action === (currentTask.action || 'work');
          if (unchanged) return leaveTaskEdit(wrap, t.id);
          request({ op:'saveTask', taskId:t.id, slot, title, action, ...(currentTask.note ? { note: currentTask.note } : {}) }, true);
        };
        const cancelEdit = () => leaveTaskEdit(wrap, t.id);
        const onKey = e => {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
          else if (e.key === 'Enter' && e.target === editTitle) { e.preventDefault(); e.stopPropagation(); saveEdit(); }
        };
        editSlot.onkeydown = onKey;
        editTitle.onkeydown = onKey;
        editAct.onkeydown = onKey;
        editForm.append(editSlot, editTitle, editAct);
        const editOps = row(
          button('保存', '', saveEdit, 'oc-primary oc-task-save-btn'),
          button('取消', '', cancelEdit, 'oc-task-cancel-btn'),
        );
        editOps.classList.add('oc-task-edit-ops');
        item.classList.add('is-editing');
        item.append(editForm, editOps);
        queueMicrotask(() => { if (editTitle.isConnected) editTitle.focus(); });
        return item;
      }
      const info = el('div');
      const statusText = eff === 'deferred' && Number.isFinite(t.deferredUntilTick)
        ? `${statusLabels[eff]} · 第 ${t.deferredUntilTick} 步`
        : (statusLabels[eff] || eff);
      const titleRow = el('div', 'oc-task-title-row');
      titleRow.append(el('b', '', t.title), el('span', `oc-badge oc-task-status is-${eff}`, statusText));
      const metaParts = [slotLabels[t.slot] || '随时', plans[t.action] || t.action];
      if (t.note) metaParts.push(t.note);
      if (eff === 'completed' && Number.isFinite(t.completedAtTick)) metaParts.push(`完成于第 ${t.completedAtTick} 步`);
      if (eff === 'cancelled' && Number.isFinite(t.cancelledAtTick)) metaParts.push(`取消于第 ${t.cancelledAtTick} 步`);
      info.append(titleRow, el('div', 'oc-task-meta', metaParts.join(' · ')));
      const ops = isHistory
        ? row(
          button('重开', '', () => {
            if (pending || !warning.hidden) return;
            request({ op:'reopenTask', taskId:t.id }, true);
          }, 'oc-task-reopen-btn'),
          button('删除', '', () => {
            if (pending || !warning.hidden) return;
            request({ op:'deleteTask', taskId:t.id }, true);
          }),
        )
        : row(
          button('编辑', '', () => editTask(t.id, wrap), 'oc-task-edit-btn'),
          button('完成', '', () => {
            if (pending || !warning.hidden) return;
            request({ op:'toggleTask', taskId:t.id, done:true }, true);
          }, 'oc-task-complete-btn'),
          eff === 'deferred'
            ? button('重开', '', () => {
              if (pending || !warning.hidden) return;
              request({ op:'reopenTask', taskId:t.id }, true);
            }, 'oc-task-reopen-btn')
            : button('延后', '', () => {
              if (pending || !warning.hidden) return;
              request({ op:'deferTask', taskId:t.id, deferredUntilTick: curLifeTick + 2 }, true);
            }, 'oc-task-defer-btn'),
          button('取消', '', () => {
            if (pending || !warning.hidden) return;
            request({ op:'cancelTask', taskId:t.id }, true);
          }, 'oc-task-cancel-task-btn'),
          button('删除', '', () => {
            if (pending || !warning.hidden) return;
            request({ op:'deleteTask', taskId:t.id }, true);
          }),
        );
      item.append(info, ops);
      return item;
    };
    for (const t of activeTasks) listBox.append(buildTaskRow(t, false));
    const form = el('div', 'oc-task-form');
    const slotSel = el('select');
    slotSel.id = 'oc-task-slot';
    for (const [k, label] of Object.entries(slotLabels)) slotSel.add(new Option(label, k));
    const titleIn = el('input');
    titleIn.id = 'oc-task-title';
    titleIn.maxLength = 80;
    titleIn.placeholder = '输入日程任务，如：整理花店订单';
    const actSel = el('select');
    actSel.id = 'oc-task-action';
    for (const [k, label] of actionOptions) actSel.add(new Option(label, k));
    const addBtn = button('保存任务', 'task-add', () => {
      const title = titleIn.value.trim();
      if (!title) return say('请填写任务名称。', true);
      if (pending || !warning.hidden) return;
      request({ op:'saveTask', slot:slotSel.value, title, action:actSel.value }, true);
    }, 'oc-primary');
    form.append(slotSel, titleIn, actSel);
    wrap.append(listBox, form, row(addBtn));
    if (historyTasks.length) {
      const historyBox = el('div', 'oc-task-history');
      historyBox.id = 'oc-task-history';
      historyBox.append(el('div', 'oc-task-history-title', `历史记录（${historyTasks.length}）`));
      for (const t of historyTasks) historyBox.append(buildTaskRow(t, true));
      wrap.append(historyBox);
    }
    box.append(wrap);
  }
  function renderScheduleInto(oldWrap, a) {
    if (!oldWrap?.isConnected) return;
    const holder = el('div');
    renderScheduleBox(holder, a);
    if (holder.firstChild) oldWrap.replaceWith(holder.firstChild);
  }
  let polling=false;
  function syncScheduleTaskDraft(newActor) {
    if (!editingTaskId || !Array.isArray(newActor?.scheduleTasks)) return;
    if (!newActor.scheduleTasks.some(t => same(t.id, editingTaskId))) clearTaskEdit();
  }
  async function syncLife(){
    if(polling||pending||!root.open||document.hidden||tab!=='today'||!actor||actor.archived||!warning.hidden)return;
    const live=page.querySelector('#oc-live'),previous=state,who=actor.id,gen=generation;
    if(!live)return;
    polling=true;
    try{
      const data = await api(galleryUrl(timelineFullLoaded), null, AbortSignal.timeout(5000));
      if(gen!==generation||pending||state!==previous||!live.isConnected||!root.open||!warning.hidden)return;
      if(data.projectId!==state.projectId||data.preset!==state.preset||data.epoch!==state.epoch){
        say('工程或存档已切换。输入仍在，请核对后刷新。',true);return;
      }
      if(data.studioRev===state.studioRev&&data.clock.enabled===state.clock.enabled&&data.clock.intervalMs===state.clock.intervalMs)return;
      const next=list(data.actors).find(a=>a.id===who);
      if(!next||next.archived)return say('人物已离开，请刷新。',true);
      data.actors=list(data.actors);state=data;actor=next;
      const hadEdit = Boolean(editingTaskId);
      const prevTaskJson = hadEdit ? JSON.stringify(previous.actors.find(a=>a.id===who)?.scheduleTasks?.find(t=>same(t.id,editingTaskId)) || null) : '';
      syncScheduleTaskDraft(actor);
      const nextTaskJson = editingTaskId ? JSON.stringify(actor.scheduleTasks?.find(t=>same(t.id,editingTaskId)) || null) : '';
      if (!editingTaskId) {
        if (hadEdit) say('正在编辑的任务已被移除，已退出编辑。', true);
        renderScheduleInto(page.querySelector('.oc-schedule-box'), actor);
      } else if (prevTaskJson !== nextTaskJson) {
        say('正在编辑的任务已被其他操作更新，请核对后保存或取消。', true);
      }
      paintLive(live,actor);
      for(const meter of page.querySelectorAll('progress[data-metric]')){
        meter.value=actor[meter.dataset.metric]||0;meter.parentNode.lastChild.textContent=String(score(actor[meter.dataset.metric]));
      }
      const detail=page.querySelector('.oc-activity');
      if (detail) {
        detail.textContent=actor.activity;
        if (detail.nextElementSibling) detail.nextElementSibling.textContent=actor.reason;
      }
    }catch{if(root.open&&gen===generation&&!pending)say('同步中断，正在重试。',true);}
    finally{polling=false;}
  }
  setInterval(syncLife,2000);
  document.addEventListener('visibilitychange',syncLife);
  function today(box) {
    const a = actor;
    const live=el('div','oc-live');
    live.id='oc-live';live.setAttribute('aria-live','polite');box.append(live);
    if(a.location==='尚未入场' && state.places?.length){
      const place=el('select');place.id='oc-place';place.setAttribute('aria-label','生活地点');
      for(const s of state.places)place.add(new Option(s.name,s.id));
      box.append(field('选择生活地点',place),button('从这里开始生活','settle',()=>guard(()=>request({op:'place',
        sceneId:place.value,epoch:state.epoch,studioRev:state.studioRev})),'oc-primary'));
    }
    paintLive(live,a);
    renderScheduleBox(box, a);
    box.append(el('h3','oc-activity',Object.hasOwn(plans,a.activity)?plans[a.activity]:a.activity||'今日近况'),
      el('p','',a.reason||a.profile?.bio||'尚未留下近况。'));
    for (const [key, label] of Object.entries({ fatigue:'疲劳', safety:'安全感', arousal:'兴奋度' })) {
      const bar = el('progress');
      bar.dataset.metric=key;
      bar.max = 100;
      bar.value = a[key] || 0;
      bar.setAttribute('aria-label', label);
      box.append(row(label, bar, String(score(a[key]))));
    }
    const skills = list(a.skills).map(s => s.name || s.label || (typeof s === 'string' ? s : '')).filter(Boolean);
    if (skills.length) box.append(hint(`技能 · ${skills.join('、')}`));
    if (a.practice) box.append(hint(a.practice));
    const note = el('textarea');
    note.id = 'oc-note';
    note.maxLength = 240;
    note.placeholder = '想说的话（选填）';
    note.setAttribute('aria-label', '互动备注');
    try { noteDraftCache = sessionStorage.getItem(DRAFT_KEY(a.id)) || ''; } catch { /* ignore */ }
    if (noteDraftCache) { note.value = noteDraftCache; dirty = true; }
    note.oninput = () => {
      noteDraftCache = note.value;
      dirty = !!note.value;
      try {
        if (note.value) sessionStorage.setItem(DRAFT_KEY(a.id), note.value);
        else sessionStorage.removeItem(DRAFT_KEY(a.id));
      } catch { /* ignore */ }
    };
    const actions = row();
    for (const [interactionId, text] of Object.entries({ tend_quiet:'安静陪坐', share_gift:'赠送礼物', spar_test:'切磋试探', train_skill:'专项训练' })) {
      const b = button(text, '', () => {
        try { sessionStorage.removeItem(DRAFT_KEY(a.id)); } catch { /* ignore */ }
        request({ op:'interact', interactionId, note:note.value.trim() }, true);
      });
      b.dataset.ocInteract = interactionId;
      actions.append(b);
    }
    if (state.personal) actions.prepend(button('问问近况', 'talk', () => {
      try { sessionStorage.removeItem(DRAFT_KEY(a.id)); } catch { /* ignore */ }
      request({ op:'talk', note:note.value.trim() }, true);
    }));
    box.append(heading('一起做点什么'), note, actions, button('取消输入', 'cancel', () => guard(() => render())));
    if (state.personal && a.request) box.append(hint(a.request.report || a.request.delay || '正在打听当地动静…'));
    if (state.personal && a.request?.status === 'pending' && state.canCancel) {
      box.append(button('取消委托', 'cancel-request', () => guard(() => request({ op:'cancel' }, true))));
    } else if (state.personal && a.location !== '尚未入场' && a.request?.status !== 'pending') {
      box.append(button('打听当地动静', 'request', () => guard(() => request({ op:'request' }, true))));
    }
  }
  function profile(box) {
    const fields = {};
    let cached;
    try { cached = JSON.parse(sessionStorage.getItem(profileKey())); } catch { /* unavailable */ }
    const stale = cached && cached.rev !== actor.rev;
    const values = () => Object.fromEntries(Object.entries(fields).map(([k,n]) => [k,n.value]));
    const persist = () => {
      dirty = Object.entries(fields).some(([k,n]) => n.value !== (actor.profile?.[k] || ''));
      if (!dirty) return forgetProfile();
      try { sessionStorage.setItem(profileKey(),JSON.stringify({rev:actor.rev,values:values()})); }
      catch { say('浏览器无法保留草稿，请保存或复制内容。',true); }
    };
    if (cached) box.append(hint(stale ? '另一个窗口已更新档案。请对照旧草稿，复制需要的文字后再保存。' : '已恢复本标签页的档案草稿。'));
    for (const [key, text] of Object.entries({ bio:'生平小传', appearance:'外貌特征', voice:'声音与口吻', principles:'行事原则', notes:'人物随笔' })) {
      const input = fields[key] = el('textarea');
      input.name = key;
      input.maxLength = 4000;
      const saved = actor.profile?.[key] || '';
      const local = cached?.values?.[key];
      input.value = !stale && typeof local === 'string' ? local : saved;
      input.oninput = persist;
      box.append(field(text, input));
      if (stale && typeof local === 'string' && local !== saved) {
        const older = el('textarea');
        older.value = local;
        older.readOnly = true;
        older.dataset.previous = key;
        box.append(field(`旧草稿 · ${text}`,older));
      }
    }
    if (cached && !stale) dirty = Object.entries(fields).some(([k,n]) => n.value !== (actor.profile?.[k] || ''));
    box.append(row(button('保存档案', 'save-profile', () => request({ op:'profile', profile:values() }), 'oc-primary'),
      button('取消编辑', 'cancel', () => guard(() => render()))));
  }
  function studio(art, box, previewId) {
    const ticket = generation;
    const versions = list(actor.looks);
    const original = { id:'', label:'原图', url:actor.originalPortrait || (!actor.activeLookId ? actor.portrait : '') };
    let selected = versions.find(l => same(l.id, previewId)) || active(actor) || original;
    let draft, serial = 0;
    const historyList = row();
    const apply = button('应用到舞台', 'wear', () => request({ op:'wear', lookId:selected.id }), 'oc-primary');
    const restore = button('恢复原图', 'restore', () => guard(() => request({ op:'wear', lookId:'' })));
    const studioReason = el('small', 'oc-disabled-hint');
    studioReason.id = 'oc-studio-disabled-reason';
    studioReason.hidden = true;
    apply.setAttribute('aria-describedby', 'oc-studio-disabled-reason');
    restore.setAttribute('aria-describedby', 'oc-studio-disabled-reason');
    const file = el('input');
    file.type = 'file';
    file.id = 'oc-file';
    file.accept = 'image/png,image/jpeg,image/webp,image/gif';
    const label = el('input');
    label.id = 'oc-label';
    label.maxLength = 80;
    const category = el('select');
    category.id = 'oc-category';
    for (const [key, name] of Object.entries(categories)) category.add(new Option(name, key));
    category.value = 'daily';
    const editor = el('div');
    editor.hidden = true;
    editor.append(field('版本名称', label), field('外观类别', category));
    const ranges = {};
    for (const [key, text] of Object.entries({ zoom:'缩放', x:'水平偏移', y:'垂直偏移' })) {
      const input = ranges[key] = el('input');
      const value = el('output');
      Object.assign(input, { id:`oc-${key}`, type:'range', min:key === 'zoom' ? 0.5 : -50, max:key === 'zoom' ? 2 : 50, step:key === 'zoom' ? 0.01 : 1 });
      input.oninput = () => {
        draft[key] = Number(input.value);
        value.textContent = key === 'zoom' ? `${draft[key].toFixed(2)}×` : `${input.value}%`;
        const img = art.querySelector('img');
        if (img) position(img, draft);
      };
      editor.append(field(text, row(input, value)));
    }
    const save = button('保存为新版本', 'save-look', () => {
      if (!draft || !label.value.trim()) return say('请填写版本名称。', true);
      const { dataUrl, filename, x, y, zoom } = draft;
      request({ op:'addLook', dataUrl, filename, x, y, zoom, label:label.value.trim(), category:category.value });
    }, 'oc-primary');
    editor.append(row(save, button('取消预览', 'cancel', () => guard(() => render()))));
    function preview() {
      const look = draft || selected;
      art.replaceChildren(portrait(actor, look, 'oc-frame'), hint(draft ? '本地预览 · 尚未保存' : look.url ? look.label : '原图暂不可预览'));
      apply.disabled = !!draft || !selected.id || same(selected.id, actor.activeLookId);
      restore.disabled = !actor.activeLookId;
      const reasons = [];
      if (draft) reasons.push('请先保存或取消本地预览后再应用到舞台');
      else if (!selected.id) reasons.push('当前选中为原图，可直接点「恢复原图」');
      else if (same(selected.id, actor.activeLookId)) reasons.push('该版本已在舞台中使用');
      if (!actor.activeLookId) reasons.push('当前已显示原图');
      studioReason.textContent = reasons.join(' · ');
      studioReason.hidden = reasons.length === 0;
      for (const b of historyList.children) b.setAttribute('aria-pressed', String(!draft && same(b.dataset.ocLook, selected.id)));
    }
    for (const look of [original, ...versions.slice().reverse()]) {
      const name = [categories[look.category], look.label, same(look.id, actor.activeLookId || '') ? '舞台中' : ''].filter(Boolean).join(' · ');
      const b = button(name, '', () => guard(() => {
        if (ticket !== generation) return render(look.id);
        ++serial;
        selected = look;
        file.value = '';
        preview();
      }));
      b.dataset.ocLook = look.id;
      historyList.append(b);
    }
    file.onclick = e => {
      if (!dirty) return;
      e.preventDefault();
      guard(() => root.querySelector('#oc-file').click());
    };
    file.onchange = () => {
      const picked = file.files[0];
      const seq = ++serial;
      if (!picked) return;
      const current = () => ticket === generation && seq === serial;
      const failed = () => {
        if (!current()) return;
        file.value = '';
        dirty = false;
        preview();
        say('图片无法读取，请换一张 PNG、JPEG、WebP 或 GIF。', true);
      };
      if (!file.accept.split(',').includes(picked.type)) return failed();
      dirty = true;
      apply.disabled = true;
      say('正在读取图片…');
      const reader = new FileReader();
      reader.onerror = failed;
      reader.onload = async () => {
        const image = new Image();
        image.src = reader.result;
        try { await image.decode(); } catch { return failed(); }
        if (!current()) return;
        draft = { url:reader.result, dataUrl:reader.result, filename:picked.name, label:'预览' };
        label.value = picked.name.replace(/\.[^.]+$/, '');
        editor.hidden = false;
        for (const [key,input] of Object.entries(ranges)) { input.value = key === 'zoom' ? 1 : 0; input.oninput(); }
        preview();
        say();
      };
      reader.readAsDataURL(picked);
    };
    if (window.p1ProductionAssistant) {
      const paBtn = button('打开素材库与生产助手', 'pa-open-gallery', () => {
        window.p1ProductionAssistant.open({
          tab: 'library',
          getContext: () => ({
            targetType: 'actor',
            actorId: actor.id,
            actorRev: actor.rev || 0,
            label: actor.name || actor.id,
            field: 'actorId',
          }),
          onAdopted: async () => { if (typeof reload === 'function') await reload(); },
        });
      });
      box.append(paBtn);
    }
    if (window.p1ArtAssist) box.append(window.p1ArtAssist({kind:'actor',id:actor.id,label:actor.name,slot:'外观新版本',onAccept:asset=>{
      if (!file.isConnected || generation!==ticket || dirty) throw Error('请先处理当前草稿并核对人物');
      const transfer=new DataTransfer(); transfer.items.add(asset); file.files=transfer.files; file.onchange();
    }}));
    const sample = button('试用示例 · 修钟师', 'sample', () => guard(async () => {
      try {
        const r = await fetch('/awei.png');
        if (!r.ok) throw Error();
        const blob = await r.blob();
        if (ticket !== generation) return;
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob],'修钟师.png',{type:'image/png'}));
        file.files = transfer.files;
        file.onchange();
      } catch { say('示例图片暂时无法加载',true); }
    }));
    box.append(heading('版本历史'), historyList, row(apply, restore), studioReason, hint('原图受保护。保存只会新增版本，恢复原图会保留全部历史。'), heading('新增外观'), field('选择图片', file), sample, editor);
    preview();
  }
  let stylePreviewState = null;
  function normalizeStyleDraftPacks(draft) {
    if (!Array.isArray(draft?.packs)) return [];
    return draft.packs
      .filter(p => p && typeof p.packId === 'string' && p.packId.trim() !== '')
      .map(p => ({
        packId: p.packId,
        packVersion: p.packVersion || '1.0.0',
        enabled: p.enabled !== false,
        params: p.params && typeof p.params === 'object' ? { ...p.params } : {},
      }));
  }
  function buildStyleScope() {
    const projectId = state?.projectId || 'default';
    const actorId = actor?.id ? String(actor.id) : '';
    return actorId
      ? { scopeType: 'actor', scopeId: `actor:${actorId}`, projectId }
      : { scopeType: 'project', scopeId: `project:${projectId}`, projectId };
  }
  const STYLE_LOAD_TIMEOUT_MS = 8000;
  async function fetchStyleJson(url, payload, options = {}) {
    const res = await fetch(url, {
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
      ...(payload ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      } : {}),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { res, data };
  }
  function paintStyleDiag(container, info) {
    if (!container || !info) return;
    const diag = makeTechDetails('风格编译诊断', [
      ['rev', info.rev != null ? `r${info.rev}` : ''],
      ['selectionHash', info.selectionHash || ''],
      ['compilerRev', info.compilerRev || ''],
      ['effectHash', info.effectHash || ''],
    ]);
    if (diag) container.append(diag);
  }
  function ensureStylePackCss() {
    if (document.querySelector('link[href="/style_pack_panel.css"], link[href="./style_pack_panel.css"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/style_pack_panel.css';
    document.head.append(link);
  }
  async function mountStyleTab(content) {
    ensureStylePackCss();
    const ticket = generation;
    const host = el('div', 'oc-style-host');
    content.append(host);
    const loadingHint = hint('正在加载风格配置…');
    host.append(loadingHint);
    const scope = buildStyleScope();
    const qs = new URLSearchParams({ projectId: scope.projectId, scopeId: scope.scopeId });
    let catalog = [];
    let selection = null;
    let routesReady = false;
    let settled = false;
    let timeoutId = null;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const signalOpt = controller ? { signal: controller.signal } : {};
    const paint = (curCatalog, curSelection, ready, diagInfo = null) => {
      if (ticket !== generation) return;
      loadingHint.remove();
      const eff = diagInfo || stylePreviewState || curSelection?.effect || null;
      const panelApi = renderStylePackPanel(host, {
        catalog: curCatalog,
        selection: curSelection,
        scope,
        capabilities: { routesReady: ready, canPreview: ready, canApply: ready },
        compilerRev: eff?.compilerRev || curSelection?.compilerRev || '',
        effectHash: eff?.effectHash || curSelection?.effectHash || '',
        callbacks: {
          onChange: () => {},
          onPreview: async (draft) => {
            if (!ready || ticket !== generation) return;
            const expectedRev = Number.isInteger(curSelection?.rev) ? curSelection.rev : 0;
            try {
              const { res, data } = await fetchStyleJson('/api/style/plan', {
                projectId: scope.projectId,
                scopeId: scope.scopeId,
                scope,
                packs: normalizeStyleDraftPacks(draft),
                expectedRev,
              });
              if (ticket !== generation) return;
              if (!res.ok || !data?.ok) {
                say(data?.message || data?.code || '风格预览失败。', true);
                return;
              }
              stylePreviewState = {
                rev: data.rev ?? expectedRev,
                selectionHash: data.selectionHash || curSelection?.selectionHash || '',
                compilerRev: data.effect?.compilerRev || data.compilerRev || '',
                effectHash: data.effect?.effectHash || data.effectHash || '',
              };
              say('已完成风格预演（不写回存档）。');
            } catch {
              if (ticket === generation) say('风格预览请求失败，请稍后重试。', true);
            }
          },
          onApply: async (draft, expectedRev) => {
            if (!ready || ticket !== generation) return;
            const packs = normalizeStyleDraftPacks(draft);
            const revNum = Number.isInteger(expectedRev)
              ? expectedRev
              : (Number.isInteger(curSelection?.rev) ? curSelection.rev : 0);
            try {
              const { res, data } = await fetchStyleJson('/api/style/apply', {
                projectId: scope.projectId,
                scopeId: scope.scopeId,
                scope,
                packs,
                expectedRev: revNum,
                authorization: { observer: 'author' },
              });
              if (ticket !== generation) return;
              if (res.status === 409 && data?.code === 'STYLE_REV_CONFLICT') {
                say('版本已变化，请刷新后重试', true);
                try {
                  const freshSel = await fetchStyleJson(`/api/style/selection?${qs.toString()}`);
                  const nextSel = freshSel.res.ok && freshSel.data?.ok
                    ? (freshSel.data.selection || null)
                    : curSelection;
                  const prevRes = await fetchStyleJson('/api/style/plan', {
                    projectId: scope.projectId,
                    scopeId: scope.scopeId,
                    scope,
                    packs,
                    expectedRev: Number.isInteger(nextSel?.rev) ? nextSel.rev : 0,
                  });
                  if (ticket !== generation) return;
                  const nextDiag = prevRes.res.ok && prevRes.data?.ok
                    ? {
                      rev: nextSel?.rev ?? 0,
                      selectionHash: nextSel?.selectionHash || '',
                      compilerRev: prevRes.data.effect?.compilerRev || prevRes.data.compilerRev || '',
                      effectHash: prevRes.data.effect?.effectHash || prevRes.data.effectHash || '',
                    }
                    : null;
                  if (nextDiag) stylePreviewState = nextDiag;
                  paint(curCatalog, nextSel, ready, nextDiag);
                } catch { /* keep conflict message without auto-retrying apply */ }
                return;
              }
              if (!res.ok || !data?.ok) {
                say(data?.message || data?.code || '保存风格失败。', true);
                return;
              }
              const nextSel = data.selection || curSelection;
              const nextDiag = {
                rev: data.rev ?? nextSel?.rev ?? revNum,
                selectionHash: data.selectionHash || nextSel?.selectionHash || '',
                compilerRev: data.effect?.compilerRev || data.compilerRev || '',
                effectHash: data.effect?.effectHash || data.effectHash || '',
              };
              stylePreviewState = nextDiag;
              paint(curCatalog, nextSel, ready, nextDiag);
              say(`已保存风格 r${nextDiag.rev}`);
            } catch {
              if (ticket === generation) say('保存风格失败，请刷新核对。', true);
            }
          },
          onRollback: async (targetRev) => {
            if (!ready || ticket !== generation) return;
            const revNum = Number.isInteger(curSelection?.rev) ? curSelection.rev : 0;
            try {
              const { res, data } = await fetchStyleJson('/api/style/rollback', {
                projectId: scope.projectId,
                scopeId: scope.scopeId,
                scope,
                expectedRev: revNum,
                targetRev,
                authorization: { observer: 'author' },
              });
              if (ticket !== generation) return;
              if (res.status === 409 && data?.code === 'STYLE_REV_CONFLICT') {
                say('版本已变化，请刷新后重试', true);
                try {
                  const freshSel = await fetchStyleJson(`/api/style/selection?${qs.toString()}`);
                  const nextSel = freshSel.res.ok && freshSel.data?.ok
                    ? (freshSel.data.selection || null)
                    : curSelection;
                  const draftPacks = normalizeStyleDraftPacks(panelApi.getDraft());
                  const prevRes = await fetchStyleJson('/api/style/plan', {
                    projectId: scope.projectId,
                    scopeId: scope.scopeId,
                    scope,
                    packs: draftPacks,
                    expectedRev: Number.isInteger(nextSel?.rev) ? nextSel.rev : 0,
                  });
                  if (ticket !== generation) return;
                  const nextDiag = prevRes.res.ok && prevRes.data?.ok
                    ? {
                      rev: nextSel?.rev ?? 0,
                      selectionHash: nextSel?.selectionHash || '',
                      compilerRev: prevRes.data.effect?.compilerRev || prevRes.data.compilerRev || '',
                      effectHash: prevRes.data.effect?.effectHash || prevRes.data.effectHash || '',
                    }
                    : null;
                  if (nextDiag) stylePreviewState = nextDiag;
                  paint(curCatalog, nextSel, ready, nextDiag);
                } catch { /* keep conflict message without auto-retrying rollback */ }
                return;
              }
              if (!res.ok || !data?.ok) {
                say(data?.message || data?.code || '回滚风格失败。', true);
                return;
              }
              const nextSel = data.selection || curSelection;
              const nextDiag = {
                rev: data.rev ?? nextSel?.rev ?? revNum,
                selectionHash: data.selectionHash || nextSel?.selectionHash || '',
                compilerRev: data.effect?.compilerRev || data.compilerRev || '',
                effectHash: data.effect?.effectHash || data.effectHash || '',
              };
              stylePreviewState = nextDiag;
              paint(curCatalog, nextSel, ready, nextDiag);
              say(`已更新风格至 r${nextDiag.rev}`);
            } catch {
              if (ticket === generation) say('回滚风格失败，请刷新核对。', true);
            }
          },
        },
      });
      paintStyleDiag(panelApi?.root, eff);
    };
    const renderDegraded = (message) => {
      if (settled || ticket !== generation) return;
      settled = true;
      if (timeoutId != null) { clearTimeout(timeoutId); timeoutId = null; }
      paint([], null, false, null);
      if (message) say(message, true);
    };
    timeoutId = setTimeout(() => {
      if (controller) controller.abort();
      renderDegraded('风格配置加载超时，已切换为降级视图。请点击刷新重试。');
    }, STYLE_LOAD_TIMEOUT_MS);
    try {
      const [packsResult, selResult] = await Promise.allSettled([
        fetchStyleJson('/api/style/packs', null, signalOpt),
        fetchStyleJson(`/api/style/selection?${qs.toString()}`, null, signalOpt),
      ]);
      if (settled || ticket !== generation) return;
      if (packsResult.status === 'fulfilled') {
        const packsResp = packsResult.value;
        if (packsResp.res.ok && packsResp.data?.ok && Array.isArray(packsResp.data.packs)) {
          catalog = packsResp.data.packs;
          routesReady = true;
        }
      }
      if (routesReady && selResult.status === 'fulfilled') {
        const selResp = selResult.value;
        if (selResp.res.ok && selResp.data?.ok) {
          selection = selResp.data.selection || null;
        }
      }
    } catch {
      catalog = [];
      selection = null;
      routesReady = false;
    } finally {
      if (timeoutId != null) { clearTimeout(timeoutId); timeoutId = null; }
    }
    if (settled || ticket !== generation) return;
    settled = true;
    paint(catalog, selection, routesReady, null);
  }
  function open(id) {
    if (root.open) {
      if (state && id != null) select(id);
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    lastTriggerFocus = document.activeElement;
    const saved = loadViewState();
    target = id ?? saved?.actorId ?? null;
    tab = (id == null && saved?.tab) ? saved.tab : (saved?.actorId === id && saved?.tab ? saved.tab : 'today');
    savedScroll = (saved && (!id || same(saved.actorId, id))) ? (saved.scrollTop || 0) : 0;
    searchQuery = saved?.searchQuery || '';
    tlQuery = saved?.tlQuery || '';
    tlBranch = saved?.tlBranch || '';
    tlWitness = saved?.tlWitness || '';
    tlPage = Number.isSafeInteger(saved?.tlPage) && saved.tlPage > 0 ? saved.tlPage : 1;
    root.returnValue = '';
    root.showModal();
    request();
  }
  function readRouteActorId() {
    const scopeId = window.__P1_PAGE_SCOPE__?.ocId;
    if (typeof scopeId === 'string' && scopeId) return scopeId;
    if (location.pathname.startsWith('/oc/')) {
      const seg = location.pathname.slice(4);
      if (seg && !seg.includes('/')) {
        try { return decodeURIComponent(seg); } catch { return ''; }
      }
    }
    return new URLSearchParams(location.search).get('actorId');
  }
  function renderMissingActorBanner(requestedId) {
    if (!requestedId || !state) return;
    const actors = Array.isArray(state.actors) ? state.actors : [];
    const found = actors.some(a => same(a.id, requestedId));
    if (found) return;
    const box = el('div', 'oc-empty-route');
    box.id = 'oc-missing-banner';
    const msg = el('span', '', `未找到角色档案：${requestedId}`);
    const backLink = el('a', 'oc-btn-link', '返回人物馆');
    backLink.href = '/oc-gallery';
    box.append(msg, backLink);
    warning.replaceChildren(box);
    warning.hidden = false;
  }
  page.addEventListener('scroll', () => { if (root.open) savedScroll = page.scrollTop; }, { passive: true });
  window.addEventListener('p1:oc-open', e => open(e.detail?.actorId));
  if (standalone) {
    const routeActorId = readRouteActorId();
    open(routeActorId || null);
    if (routeActorId) {
      const origRequest = request;
      setTimeout(() => renderMissingActorBanner(routeActorId), 800);
      void origRequest;
    }
  }
}
if (document.body) mountGallery();
else document.addEventListener('DOMContentLoaded', mountGallery, { once:true });
