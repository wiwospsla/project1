// 同一扇 dialog 供独立页与工作台复用。调用方在事件返回时立即检查 open。
function mountGallery() {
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
  const tabs = { today:'今日人生', relations:'关系', journal:'手记', profile:'原始档案', looks:'外观工作室' };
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
  const layout = el('div', 'oc-layout');
  const shelf = el('aside');
  const page = el('article');
  layout.append(shelf, page);
  root.append(head, status, warning, layout);
  document.body.append(root);

  let state, actor, pending, dirty = false, tab = 'today', target, generation = 0;
  function say(message = '', error = false) {
    status.textContent = message;
    status.classList.toggle('oc-error', error);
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
      button('放弃草稿', 'discard', () => { hide(); forgetProfile(); dirty = false; render(); next(); }));
    layout.inert = head.inert = true;
    warning.hidden = false;
    keep.focus();
  }
  function leave(stage) {
    if (pending?.writing) return say('正在提交，请等待操作结果。');
    pending?.controller.abort();
    pending = null;
    guard(() => {
      ++generation;
      if (standalone) {
        if (!stage && document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) history.back();
        else location.assign('/');
      } else {
        root.close(stage ? 'stage' : '');
        shelf.replaceChildren();
        page.replaceChildren();
        state = actor = null;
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
      throw new Error(res.status === 409 ? '版本已变动，请先复制草稿，再刷新人物。' : data.message || data.code || '读取失败，请刷新重试。');
    }
    return data;
  }
  async function request(payload, life = false) {
    if (pending) return;
    const job = pending = { controller:new AbortController(), writing:!!payload };
    const signal = job.controller.signal;
    const timeout = setTimeout(() => job.controller.abort(), 30000);
    layout.inert = refresh.disabled = true;
    say(payload ? '正在提交…' : '正在翻开画册…');
    let committed = false;
    try {
      if (payload) Object.assign(payload,{projectId:state.projectId,preset:state.preset});
      if (life) {
        await api('/api/life', { ...payload, actorId:actor.id,epoch:state.epoch,expectedRev:state.studioRev }, signal);
        committed = true;
        dirty = false;
        window.dispatchEvent(new Event('p1:studio-changed'));
      } else if (payload) {
        payload.preset = state.preset;
        if (payload.op !== 'create') Object.assign(payload, { actorId:actor.id, expectedRev:actor.rev });
      }
      const data = await api('/api/gallery', life ? null : payload, signal);
      if (job !== pending) return;
      if (payload?.op === 'profile') forgetProfile();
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
      if (job === pending) say(committed ? '互动已提交，画册读取失败。请刷新，勿重复提交。' :
        e.name === 'AbortError' || e instanceof TypeError ? '无法确认结果，请刷新核对。' : e.message, true);
    } finally {
      clearTimeout(timeout);
      if (job === pending) { pending = null; layout.inert = refresh.disabled = false; }
    }
  }
  function portrait(a, look, cls) {
    const frame = el('div', cls);
    const src = look ? look.url : a.portrait;
    frame.append(el('span', '', Array.from(a.name || '未')[0]));
    if (src) {
      const img = el('img');
      img.alt = `${a.name} · ${look?.label || '立绘'}`;
      img.onload = () => { frame.firstChild.hidden = true; };
      img.onerror = () => { img.remove(); frame.firstChild.hidden = false; };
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
      target = id;
      tab = section;
      say();
      render();
    });
  }
  function render(previewId) {
    ++generation;
    shelf.replaceChildren();
    page.replaceChildren();
    page.scrollTop = 0;
    if (!state) return;
    shelf.append(row(el('small', '', `馆藏  /  ${String(state.actors.length).padStart(2, '0')}`),
      button('＋ 新人物', 'new', () => select(target, 'create'))));
    const cards = el('div', 'oc-cards');
    for (const a of state.actors) {
      const card = button('', '', () => select(a.id), 'oc-card');
      card.dataset.ocActor = a.id;
      card.setAttribute('aria-pressed', String(a === actor && tab !== 'create'));
      const title = el('div');
      title.append(el('b', '', a.name), el('small', '', [same(a.id, state.companionId) ? '同行' : '', a.role || a.location].filter(Boolean).join(' · ')));
      card.append(portrait(a, active(a), 'oc-thumb'), title);
      cards.append(card);
    }
    shelf.append(cards);
    if (tab === 'create') {
      const name = el('input');
      name.id = 'oc-name';
      name.maxLength = 64;
      name.oninput = () => { dirty = !!name.value; };
      page.append(heading('新建人物'), field('姓名', name), row(button('创建人物', 'create', () => {
        if (!name.value.trim()) return say('请填写姓名。', true);
        request({ op:'create', name:name.value.trim() });
      }, 'oc-primary'), button('取消', 'cancel', () => select(target))));
      return;
    }
    if (!actor) { page.append(heading(state.actors.length ? '请选择一位人物' : '画册尚空'), hint('点击「＋ 新人物」开始记录。')); return; }
    const title = el('div', 'oc-title');
    title.append(el('small', '', `N° ${String(state.actors.indexOf(actor)+1).padStart(2, '0')}   /   ${[actor.role, actor.location].filter(Boolean).join('  ·  ') || '人物档案'}`), el('h2', '', actor.name));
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
    if (tab === 'looks') return studio(art, content, previewId);
    art.append(portrait(actor, active(actor), 'oc-frame'), hint(active(actor)?.label || '人物立绘'));
    if (tab === 'profile') return profile(content);
    if (actor.archived && tab === 'today') {
      content.append(hint('这个人物留在画册中。进入当前世界后，可以安排生活。'),
        button('进入当前世界', 'join', () => request({op:'join'}),'oc-primary'));
      return;
    }
    if (tab === 'today') return today(content);
    if (tab === 'relations') {
      content.append(heading('人物关系'));
      for (const [id, rel] of Object.entries(actor.relations || {})) {
        const other = state.actors.find(a => same(a.id, id));
        if (!visible(rel) || (!other && id !== 'player')) continue;
        content.append(el('b', '', id === 'player' ? '与你' : other.name), hint(`熟悉 ${score(rel.familiarity)}　·　信任 ${score(rel.trust)}`));
      }
      if (content.childElementCount === 1) content.append(hint('还没有可见的关系记录。'));
      logs(content, '共同经历', actor.memories, 'turn', '回合');
    } else {
      logs(content, '生活手记', actor.lifeLog, 'tick', '刻');
      content.append(heading('人物随笔'), el('p', '', actor.profile?.notes || '可在原始档案中写下随笔。'));
    }
  }
  const score = n => Number.isFinite(n) ? Math.round(n) : '—';
  function logs(box, label, items, key, unit) {
    box.append(heading(label));
    const entries = list(items).filter(l => l.text).reverse();
    if (!entries.length) box.append(hint('这页还没有记录。'));
    for (const l of entries) box.append(el('small', '', `第 ${l[key] ?? '—'} ${unit}`), el('p', 'oc-entry', l.text));
  }
  function paintLive(live,a){
    const clock=state.clock||{},inv=a.invitation;
    const run=body=>guard(()=>request(body,true));
    const bar=row(el('small','',`生活第 ${state.lifeTick} 步 · ${clock.enabled?'实时中':'已暂停'}`),
      button(clock.enabled?'暂停实时':'开启实时相处','clock',()=>run({op:'configure',enabled:!clock.enabled,intervalMs:clock.enabled?clock.intervalMs:10000})),
      button('推进一步','step',()=>run({op:'step'})));
    const status=el('b','oc-live-status',a.activity||'自由活动');
    const bubble=el('p','oc-bubble',a.lifeLog?.at(-1)?.text||a.profile?.bio||'还没有一起度过的时光。');
    const rel=a.relations?.player;
    const stats=el('small','oc-growth',`练习 ${a.practice||0}　熟悉 ${score(rel?.familiarity)}　信任 ${score(rel?.trust)}`);
    live.replaceChildren(bar,hint(state.waiting||'开启后整个世界每 10 秒推进一步，离开人物馆后仍会继续。'),status,bubble,stats);
    if(!inv)return;
    const choice=row();
    const answer=accept=>run({op:'answerInvite',inviteId:inv.id,accept});
    const plan=action=>run({op:'planTogether',inviteId:inv.id,action});
    if(inv.status==='open'){
      status.textContent='邀请你一起';
      bubble.textContent=inv.interactionId==='train_skill'?'刚才那一段，我还想和你再练一次。现在有空吗？':'上回一起坐着很舒服。要不要再陪我一会儿？';
      choice.append(button('好啊','accept',()=>answer(true),'oc-primary'),button('约下次','book',()=>plan('book')),button('先不了','decline',()=>answer(false)));
    }else if(inv.status==='booked'){
      status.textContent=`约好第 ${inv.due} 步 · ${inv.label}`;
      if(state.lifeTick>=inv.due){
        if(a.inviteDelay)choice.append(hint(a.inviteDelay));
        else choice.append(button('一起赴约','attend',()=>plan('attend'),'oc-primary'));
      }
      choice.append(button('改期','postpone',()=>plan('postpone')),button('取消约定','cancel-plan',()=>plan('cancel')));
    }else if(inv.status==='accepted'&&a.lifeLog?.at(-1)?.text.startsWith('接受邀请'))status.textContent='已一起完成';
    live.append(choice);
  }
  let polling=false;
  async function syncLife(){
    if(polling||pending||!root.open||document.hidden||tab!=='today'||!actor||actor.archived||!warning.hidden)return;
    const live=page.querySelector('#oc-live'),previous=state,who=actor.id,gen=generation;
    if(!live)return;
    polling=true;
    try{
      const data=await api('/api/gallery',null,AbortSignal.timeout(5000));
      if(gen!==generation||pending||state!==previous||!live.isConnected||!root.open||!warning.hidden)return;
      if(data.projectId!==state.projectId||data.preset!==state.preset||data.epoch!==state.epoch){
        say('工程或存档已切换。输入仍在，请核对后刷新。',true);return;
      }
      if(data.studioRev===state.studioRev&&data.clock.enabled===state.clock.enabled&&data.clock.intervalMs===state.clock.intervalMs)return;
      const next=list(data.actors).find(a=>a.id===who);
      if(!next||next.archived)return say('人物已离开，请刷新。',true);
      data.actors=list(data.actors);state=data;actor=next;
      paintLive(live,actor);
      for(const meter of page.querySelectorAll('progress[data-metric]')){
        meter.value=actor[meter.dataset.metric]||0;meter.parentNode.lastChild.textContent=String(score(actor[meter.dataset.metric]));
      }
      const detail=page.querySelector('.oc-activity');
      detail.textContent=actor.activity;detail.nextElementSibling.textContent=actor.reason;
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
    note.oninput = () => { dirty = !!note.value; };
    const actions = row();
    for (const [interactionId, text] of Object.entries({ tend_quiet:'安静陪坐', share_gift:'赠送礼物', spar_test:'切磋试探', train_skill:'专项训练' })) {
      const b = button(text, '', () => request({ op:'interact', interactionId, note:note.value.trim() }, true));
      b.dataset.ocInteract = interactionId;
      actions.append(b);
    }
    if (state.personal) actions.prepend(button('问问近况', 'talk', () => request({ op:'talk', note:note.value.trim() }, true)));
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
    box.append(heading('版本历史'), historyList, row(apply, restore), hint('原图受保护。保存只会新增版本，恢复原图会保留全部历史。'), heading('新增外观'), field('选择图片', file), sample, editor);
    preview();
  }
  function open(id) {
    if (root.open) {
      if (state && id != null) select(id);
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    target = id;
    tab = 'today';
    root.returnValue = '';
    root.showModal();
    request();
  }
  window.addEventListener('p1:oc-open', e => open(e.detail?.actorId));
  if (standalone) open(new URLSearchParams(location.search).get('actorId'));
}
if (document.body) mountGallery();
else document.addEventListener('DOMContentLoaded', mountGallery, { once:true });
