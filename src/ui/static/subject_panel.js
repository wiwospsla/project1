// 预览只改变面板内的选择。素材保存是唯一的写入路径。
(() => {
  const kinds = { actor: '人物', scene: '场景', event: '事件' };
  const times = { default: '默认', morning: '早晨', afternoon: '午后', dusk: '黄昏', night: '夜晚' };
  const el = (tag, cls = '', text = '') => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  };
  function button(label, action, fn) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.action = action;
    b.addEventListener('click', fn);
    return b;
  }
  const emit = (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail }));
  const same = (a, b) => a && b && a.kind === b.kind && a.id === b.id;
  const key = ({ kind, id }) => ({ kind, id });
  const name = s => s.name || s.id;
  const slotLabel = slot => times[slot] || slot;

  function start() {
    if (document.getElementById('subject-panel')) return;
    const dialog = el('dialog');
    dialog.id = 'subject-panel';
    dialog.setAttribute('aria-labelledby', 'subject-title');
    dialog.setAttribute('data-inspector-entry', '1');
    dialog.setAttribute('data-source', 'subject');
    const activeSubjectId = typeof window.p1ActiveSubjectId === 'function' ? window.p1ActiveSubjectId() : '';
    dialog.setAttribute('data-subject-id', activeSubjectId ? String(activeSubjectId) : '');
    const head = el('div', 'sp-head');
    const title = el('h2', '', '主体浏览');
    title.id = 'subject-title';
    const live = el('div', 'sp-live');
    const back = button('← 返回', 'back', goBack);
    const reload = button('重新加载', 'reload', () => load(selection || requested));
    const close = button('关闭', 'close', dismiss);
    head.append(title, live, back, reload, close);
    const status = el('div', 'sp-status');
    status.setAttribute('role', 'status');
    const layout = el('div', 'sp-layout');
    const side = el('div', 'sp-side');
    const search = el('input');
    search.type = 'search';
    search.id = 'subject-search';
    search.placeholder = '搜索名称、编号或简介';
    search.setAttribute('aria-label', '搜索主体');
    const filters = el('div', 'sp-filters');
    const list = el('nav', 'sp-list');
    list.setAttribute('aria-label', '主体列表');
    const body = el('div', 'sp-body');
    body.id = 'subject-detail';
    side.append(search, filters, list);
    layout.append(side, body);
    dialog.append(head, status, layout);
    document.body.append(dialog);

    let data, selection, requested, draft, saving = false, conflict = false, generation = 0;
    let filter = 'all';
    const history = [];
    const find = ref => data?.subjects.find(s => same(s, ref) || (ref?.kind === 'scene' && s.kind === 'scene' && s.cardId === ref.id));
    const active = s => (s.kind === 'actor' && data.current.actorId === s.id) ||
      (s.kind === 'scene' && data.current.scene === s.id);
    function notice(text = '', error = false) {
      status.textContent = text;
      status.classList.toggle('sp-error', error);
    }
    function resetMedia() {
      for (const audio of body.querySelectorAll('audio')) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    }
    const drafts = new Map();
    const address = () => JSON.stringify(selection);
    let suspended = false;
    function discard(all = false) {
      resetMedia();
      for (const [id, item] of drafts) {
        if (!all && id !== address()) continue;
        if (item.url) URL.revokeObjectURL(item.url);
        drafts.delete(id);
      }
      draft = null;
    }
    const canLeave = () => !saving && (!drafts.size || confirm(`有 ${drafts.size} 处素材还未保存，放弃修改并离开？`));
    function dismiss() {
      if (!canLeave()) return false;
      generation++;
      suspended = false;
      discard(true);
      body.replaceChildren();
      dialog.close();
      return true;
    }
    function goBack() {
      if (history.length) navigate(history.at(-1), true);
      else dismiss();
    }
    dialog.addEventListener('cancel', e => { e.preventDefault(); goBack(); });
    for (const type of ['keydown', 'keyup']) {
      dialog.addEventListener(type, e => e.stopPropagation());
      // 重绘移除焦点控件时，键盘事件可能暂时发往 body。
      window.addEventListener(type, e => {
        if (dialog.open && !e.composedPath().includes(dialog)) e.stopPropagation();
      }, true);
    }
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) goBack();
    });
    // close 事件异步派发。挂起仅退出顶层，不释放草稿和 DOM。
    dialog.addEventListener('close', () => { if (!dialog.open && !suspended) { generation++; discard(true); } });
    dialog.suspendSubject = () => {
      if (!dialog.open || saving || !selection) return null;
      const focus = document.activeElement;
      for (const audio of body.querySelectorAll('audio')) audio.pause();
      suspended = true;
      dialog.close();
      return stage => {
        if (!suspended) return true;
        if (stage) return dismiss();
        suspended = false;
        dialog.showModal();
        focus?.focus({ preventScroll: true });
        return true;
      };
    };
    function jump(type, detail) {
      if (dismiss()) emit(type, detail);
    }
    function position(s, slot) {
      // 主体接口按时段寻址，人物立绘的实际存储键由服务端解析。
      if (s.kind === 'actor') return { ...key(s), slot: 'default' };
      const variants = s.variants || [];
      const desired = slot || (active(s) && data.current.slot) || 'default';
      return { ...key(s), slot: variants.find(v => v.slot === desired)?.slot || variants[0]?.slot || 'default' };
    }
    function navigate(ref, returning = false) {
      const target = find(ref);
      if (!target) return;
      const next = position(target, ref.slot);
      if (!returning && same(selection, next) && next.slot === selection.slot) return;
      if (saving) return;
      if (returning) {
        history.pop();
        filter = ref.filter;
        search.value = ref.query;
      } else {
        history.push({ ...selection, filter, query: search.value, top: body.scrollTop,
          y: list.scrollTop, x: list.scrollLeft, layoutY: layout.scrollTop,
          expanded: [...body.querySelectorAll('details')].map(item => item.open) });
        if (filter !== 'all' && filter !== next.kind) filter = next.kind;
        if (!matches(target)) search.value = '';
      }
      selection = next;
      draft = drafts.get(address());
      if (!conflict) notice(draft ? '素材尚未保存，请确认预览。' : drafts.size ? `其他预览有 ${drafts.size} 处未保存素材` : '');
      render();
      layout.scrollTop = returning ? ref.layoutY : 0;
      if (returning) {
        body.querySelectorAll('details').forEach((item, i) => { item.open = ref.expanded[i]; });
        body.scrollTop = ref.top;
        list.scrollTo(ref.x, ref.y);
      }
    }
    function matches(s) {
      return (filter === 'all' || filter === s.kind) &&
        [s.id, s.name, s.summary].join(' ').toLowerCase().includes(search.value.trim().toLowerCase());
    }
    function renderList() {
      filters.replaceChildren();
      for (const [kind, label] of Object.entries({ all: '全部', ...kinds })) {
        const b = button(label, 'filter', () => { filter = kind; renderList(); });
        b.dataset.kind = kind;
        b.setAttribute('aria-pressed', String(kind === filter));
        filters.append(b);
      }
      list.replaceChildren();
      for (const s of data.subjects.filter(matches)) {
        const b = button('', 'select', () => navigate(key(s)));
        Object.assign(b.dataset, key(s));
        b.append(el('small', '', kinds[s.kind]), el('span', '', name(s)));
        if (active(s)) b.append(el('small', 'sp-effective', '生效中'));
        if (same(s, selection)) b.setAttribute('aria-current', 'true');
        list.append(b);
      }
      if (!list.childElementCount) list.append(el('p', '', '未找到匹配的主体'));
    }
    search.addEventListener('input', () => { if (data) renderList(); });

    // URL 相同的回退素材也计入使用位置，方便定位受影响的时段。
    function usages(url, channel) {
      const hits = (data.uses?.[url] || []).filter(item => item.channel === channel);
      const box = el('details', 'sp-usages');
      box.append(el('summary', '', `使用位置 · ${hits.length} 处`));
      const links = el('div', 'sp-row');
      for (const hit of hits) {
        const label = name(find(hit)) + (hit.kind === 'scene' ? ' · ' + slotLabel(hit.slot) : ' · 立绘');
        const b = button(label, 'usage', () => navigate(hit));
        Object.assign(b.dataset, hit);
        b.disabled = same(hit, selection) && hit.slot === selection.slot;
        links.append(b);
      }
      box.append(links);
      return box;
    }
    function stage(channel, file) {
      if (saving || conflict || file === undefined) return;
      if (file && !file.type.startsWith(channel === 'image' ? 'image/' : 'audio/')) {
        notice(channel === 'image' ? '请选择图片文件。' : '请选择本地音频文件。', true);
        return;
      }
      if (draft && !confirm('替换这次未保存的素材预览？')) return;
      discard();
      draft = { channel, file, url: file ? URL.createObjectURL(file) : '' };
      drafts.set(address(), draft);
      notice(file ? '本地预览中，保存后才会上传。' : '准备清除当前设置，确认后将按可用来源回退。');
      renderDetail();
    }
    function mediaCard(channel, url, source) {
      const image = channel === 'image';
      const label = image ? (selection.kind === 'actor' ? '人物立绘' : '场景图') : '背景音乐';
      const pending = draft?.channel === channel;
      const preview = pending ? draft.url : url;
      const card = el('section', 'sp-card');
      card.dataset.channel = channel;
      const top = el('div', 'sp-row');
      top.append(el('h4', '', label), el('small', '', pending ? draft.file?.name || '待清除' : source || (url ? '已设置' : '未设置')));
      const drop = el('div', 'sp-drop');
      drop.dataset.drop = channel;
      if (preview) {
        const media = el(image ? 'img' : 'audio');
        if (image) media.alt = `${name(find(selection))} · ${label}`;
        else {
          media.controls = true;
          media.preload = 'none';
          media.controlsList?.add('nodownload');
          media.setAttribute('aria-label', '试听背景音乐');
        }
        media.addEventListener('error', () => {
          if (media.isConnected && media.hasAttribute('src')) media.replaceWith(el('span', '', '无法预览，请检查文件格式或地址'));
        });
        media.src = preview;
        drop.append(media);
      } else drop.append(el('span', '', pending ? '保存后移除此设置' : `暂无${label}`));
      const actions = el('div', 'sp-row');
      const input = el('input');
      input.type = 'file';
      input.id = `subject-${channel}-file`;
      input.accept = image ? 'image/*' : 'audio/*';
      input.hidden = true;
      input.addEventListener('change', () => { stage(channel, input.files[0]); input.value = ''; });
      const choose = button(image ? '选择图片' : '选择音频', 'choose', () => input.click());
      choose.disabled = conflict;
      actions.append(input, choose);
      if (pending) {
        const save = button(draft.file ? '保存' : '确认清除', 'save', saveMedia);
        save.disabled = conflict;
        actions.append(save, button('取消', 'cancel', () => { discard(); if (!conflict) notice(); renderDetail(); }));
      } else if (url && !['继承默认','原有素材'].includes(source)) {
        const clear = button('清除', 'clear', () => stage(channel, null));
        clear.disabled = conflict;
        actions.append(clear);
      }
      card.addEventListener('dragover', e => { e.preventDefault(); card.classList.add('sp-drag'); });
      card.addEventListener('dragleave', e => { if (!card.contains(e.relatedTarget)) card.classList.remove('sp-drag'); });
      card.addEventListener('drop', e => {
        e.preventDefault();
        card.classList.remove('sp-drag');
        stage(channel, e.dataTransfer.files[0]);
      });
      card.append(top, drop, actions, el('small', '', image ? '可拖入图片预览' : '可拖入自有音频试听'));
      if (url && !pending) card.append(usages(url, channel));
      if (image && !pending && window.p1ArtAssist) {
        const target = address();
        card.append(window.p1ArtAssist({...selection,label:name(find(selection)),onAccept:file=>{
          if (!card.isConnected || target !== address()) throw Error('目标已变化，未写入');
          stage('image',file);
        }}));
      }
      return card;
    }
    function renderDetail() {
      resetMedia();
      body.replaceChildren();
      const s = find(selection);
      if (!s) { body.append(el('p', '', '暂无可浏览的主体')); return; }
      Object.assign(body.dataset, selection);
      const intro = el('div', 'sp-row');
      intro.append(el('span', 'sp-tag', `当前选择 · ${kinds[s.kind]}`), el('h3', '', name(s)));
      if (active(s)) intro.append(el('span', 'sp-effective', '当前生效'));
      body.append(intro);
      if (s.summary) body.append(el('p', 'sp-summary', s.summary));
      const actions = el('div', 'sp-row');
      if (s.kind === 'actor') {
        actions.append(button('人物互动 ↗', 'life', () => emit('p1:life-open', { actorId: s.id })));
        if (document.getElementById('oc-gallery')) actions.append(button('OC 馆 ↗', 'oc', () => {
          const gallery = document.getElementById('oc-gallery');
          if (!gallery) return;
          const resume = dialog.suspendSubject();
          if (!resume) return;
          const restore = () => {
            gallery.removeEventListener('close', restore);
            if (!resume(gallery.returnValue === 'stage')) resume(false);
          };
          gallery.returnValue = '';
          gallery.addEventListener('close', restore);
          emit('p1:oc-open', { actorId: s.id });
          if (!gallery.open) restore();
        }));
      }
      for (const tool of s.tools || []) {
        const b = button(`${s.needsCard ? '建卡并打开' : ''}${tool.label} ↗`, 'tool', async () => {
          if (saving || !canLeave()) return;
          if (s.needsCard) {
            saving = layout.inert = head.inert = true;
            try {
              data = await request({ ...key(s), materialize:true, expectedRev:data.studioRev });
              discard();
            } catch (err) { notice(err.message, true); return; }
            finally { saving = layout.inert = head.inert = false; }
          }
          jump('p1:studio-jump', { cat:tool.cat, kind:s.kind, id:s.cardId || s.id });
        });
        b.dataset.cat = tool.cat;
        actions.append(b);
      }
      if (actions.childElementCount) body.append(actions);
      if (s.kind === 'scene') {
        const slots = el('div', 'sp-row sp-slots');
        slots.append(el('strong', '', '时段预览'));
        for (const variant of s.variants || []) {
          const current = active(s) && variant.slot === data.current.slot;
          const b = button(slotLabel(variant.slot) + (current ? ' · 生效中' : ''), 'slot', () => navigate({ ...key(s), slot: variant.slot }));
          b.dataset.slot = variant.slot;
          b.setAttribute('aria-pressed', String(variant.slot === selection.slot));
          slots.append(b);
        }
        body.append(slots, el('small', '', '切换预览不会改变世界时间。默认素材可供其他时段回退使用。'));
        const v = s.variants?.find(item => item.slot === selection.slot);
        if (v) {
          const grid = el('div', 'sp-media');
          grid.append(mediaCard('image', v.image, v.imageFrom), mediaCard('music', v.music, v.musicFrom));
          body.append(grid);
        }
        if (data.policies) body.append(policyEditor(s));
        if (s.cardId && data.sharedResources) body.append(resourceEditor(s));
        if (s.cardId && data.sceneSignals) body.append(signalEditor(s));
      } else if (s.kind === 'actor') body.append(mediaCard('image', s.portrait, s.portraitFrom));
      if (s.links?.length) {
        const links = el('div', 'sp-row');
        for (const link of s.links) {
          const b = button(`${kinds[link.kind]} · ${link.label || link.id} →`, 'link', () => navigate(key(link)));
          Object.assign(b.dataset, key(link));
          b.disabled = !find(link);
          links.append(b);
        }
        body.append(el('h4', '', '关联主体'), links);
      }
      if (s.modes?.length) {
        body.append(el('h4', '', '玩法可用性'));
        for (const mode of s.modes) {
          const line = el('div', 'sp-mode');
          line.append(el('strong', '', mode.label), el('span', mode.available ? 'sp-effective' : 'sp-missing',
            mode.detail || (mode.available ? '可用' : mode.missing?.length ? `缺少 ${mode.missing.join('、')}` : '暂不可用')));
          body.append(line);
        }
      }
    }
    function signalEditor(s) {
      const box=el('details','sp-usages sp-signals');
      box.append(el('summary','','跨地点预警'),el('p','','以全局生活推进计时。到达时通知当地在场人物，局部推进不会加速送达。'));
      const peers=data.subjects.filter(p=>p.kind==='scene' && p.cardId && p.cardId!==s.cardId);
      const destination=el('select');destination.setAttribute('aria-label','预警目的地');
      for(const p of peers)destination.add(new Option(p.name,p.cardId));
      for(const m of data.sceneSignals.filter(m=>m.from===s.cardId)){
        box.append(el('p','sp-pending',`发往${peers.find(p=>p.cardId===m.to)?.name || '待恢复地点'} · 还需 ${m.remaining} 刻`));
      }
      for(const m of data.signalHistory.filter(m=>m.to===s.cardId).slice(-4)){
        box.append(el('p','',`生活第 ${m.lifeReceived??m.received} 步收到来自${m.source}的预警`));
      }
      const delay=el('input');delay.type='number';delay.min='1';delay.max='30';delay.value='2';delay.setAttribute('aria-label','送达所需刻数');
      if(peers.length)box.append(destination,el('small','','送达所需刻数（1–30）'),delay,button('发出预警','send-warning',async()=>{
        if(saving || draft)return notice('请先保存或取消素材修改。',true);
        if(!delay.value || !delay.reportValidity())return;
        saving=head.inert=layout.inert=true;
        try{
          data=await request({...selection,expectedRev:data.studioRev,preset:data.preset,projectId:data.projectId,
            sendWarning:{to:destination.value,delay:Number(delay.value)}});
          renderDetail();body.querySelector('.sp-signals').open=true;emit('p1:studio-changed');
          notice('预警已发出。');
        }catch(e){notice(e.message,true);}
        finally{saving=head.inert=layout.inert=false;}
      }));
      else box.append(el('p','','请先创建另一张地点卡。'));
      return box;
    }
    function resourceEditor(s) {
      const box=el('details','sp-usages sp-resource');
      box.append(el('summary','','共用资源与时间'),el('p','','关联后，两个地点需要同步推进。库存和物品归属保持原样。'));
      const peers=data.subjects.filter(p=>p.kind==='scene' && p.cardId && s.cardId!==p.cardId);
      const select=el('select'); select.setAttribute('aria-label','关联地点');
      for(const p of peers)select.add(new Option(p.name,p.cardId));
      const input=el('input');input.maxLength=48;input.placeholder='共用资源名称，例如渡船';input.setAttribute('aria-label','资源名称');
      async function change(peer,label,enabled){
        if(saving || draft)return notice('请先保存或取消素材修改。',true);
        if(!label.trim() || !peer)return notice('请选择另一地点并填写资源名称。',true);
        saving=head.inert=layout.inert=true;
        try{
          data=await request({...selection,expectedRev:data.studioRev,preset:data.preset,projectId:data.projectId,
            resourceLink:{peer,label,enabled}});
          renderDetail();body.querySelector('.sp-resource').open=true;emit('p1:studio-changed');
          notice(enabled?'已关联，两个地点同步推进。':'已解除这项关联。');
        }catch(e){notice(e.message,true);}
        finally{saving=head.inert=layout.inert=false;}
      }
      for(const link of data.sharedResources.filter(l=>l.scenes.includes(s.cardId))){
        const peer=link.scenes.find(id=>id!==s.cardId);
        const item=el('div','sp-row');
        item.append(el('span','',`${link.label} · ${peers.find(p=>p.cardId===peer)?.name || '地点已移除'}`),
          button('解除关联','unlink-resource',()=>change(peer,link.label,false)));
        box.append(item);
      }
      if(peers.length)box.append(select,input,button('关联资源','link-resource',()=>change(select.value,input.value,true)));
      else box.append(el('p','','可先创建另一张地点卡。'));
      return box;
    }
    function policyEditor(s) {
      const box = el('details','sp-usages');
      box.append(el('summary','','当地制度与环境影响'));
      const describe = c => {
        const target = c.target === 'scene' ? s.name : find({kind:'actor',id:c.actorId})?.name || '世界';
        const zh = {alertLevel:'警戒',alertness:'警觉',safety:'安全感',rumor:'传言',surveillance:'巡查',plan:'安排',rationing:'配给',
          rest:'休息',work:'工作',auto:'自主',true:'开',false:'关'};
        const show = v => typeof v==='number' ? +v.toFixed(2) : zh[v] || v;
        return `${target} · ${zh[c.key] || c.key} ${show(c.before)} → ${show(c.after)}`;
      };
      for (const policy of data.policies) {
        const line = el('div','sp-row');
        const output = el('small');
        const on = data.enabledRules.includes(JSON.stringify([data.preset,s.cardId || s.id,policy.id]));
        const change = async preview => {
          if (saving || draft) return notice('请先保存或取消素材修改。',true);
          saving = head.inert = layout.inert = true;
          try {
            const result = await request({...selection,policy:policy.id,enabled:preview || !on,expectedRev:data.studioRev,preview});
            if (preview) output.textContent = result.blocked ? '正在等待玩家决定' : result.changes.map(describe).join('，') || '当前条件下没有变化';
            else {
              data = result;
              renderDetail();
              body.querySelector('.sp-policies').open = true;
              emit('p1:studio-changed');
              notice(on ? '已停用，过去的经历保留' : '已启用，下一次生活推进按实际时段结算');
            }
          } catch (e) { notice(e.message,true); }
          finally { saving = head.inert = layout.inert = false; }
        };
        line.dataset.policy = policy.id;
        line.append(el('strong','',policy.label),button('预览一刻','preview-policy',()=>change(true)),
          button(on?'停用':'启用','toggle-policy',()=>change(false)),output);
        box.append(line);
      }
      box.classList.add('sp-policies');
      for (const c of data.impacts.filter(c=>c.sceneId===(s.cardId || s.id)).slice(-6).reverse()) {
        box.append(el('p','',`第 ${c.tick} 刻 · ${c.label} · ${describe(c)}`));
      }
      return box;
    }
    function render() {
      const current = data.current;
      const label = (kind, id) => find({ kind, id })?.name || id;
      const parts = [label('scene', current.scene), slotLabel(current.slot), label('actor', current.actorId)];
      live.textContent = '当前生效 · ' + parts.filter(Boolean).join(' / ');
      back.disabled = !history.length;
      layout.hidden = false;
      renderList();
      renderDetail();
      body.scrollTop = 0;
      list.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    async function request(payload) {
      const res = await fetch(payload ? '/api/subjects/media' : '/api/subjects', payload ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      } : { cache: 'no-store' });
      if (res.status === 409) throw Object.assign(new Error('创作台已更新，请重新加载后再编辑。'), { conflict: true });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok || !Array.isArray(json.subjects) || !json.current) {
        throw new Error(json?.message || json?.error || `主体请求失败（${res.status}）`);
      }
      return json;
    }
    async function load(ref) {
      if (suspended || document.querySelector('dialog[open]:not(#subject-panel)') || !canLeave()) return;
      const token = ++generation;
      discard(true);
      data = selection = null;
      requested = ref;
      conflict = false;
      filter = 'all';
      search.value = live.textContent = '';
      history.length = 0;
      back.disabled = layout.hidden = true;
      notice('正在加载主体…');
      if (!dialog.open) dialog.showModal();
      try {
        const result = await request();
        if (token !== generation) return;
        data = result;
        const target = find(ref) || find({ kind: 'scene', id: data.current.scene }) || data.subjects.find(active) || data.subjects[0];
        selection = target && position(target, same(target, ref) ? ref.slot : undefined);
        notice(ref?.id && !find(ref) ? '该主体已不存在，已切换到可用主体。' : '');
        render();
      } catch (err) {
        if (token === generation) notice(`${err.message} 请重新加载。`, true);
      }
    }
    function readDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reader.onabort = () => reject(new Error('文件读取失败，请重新选择。'));
        reader.readAsDataURL(file);
      });
    }
    async function saveMedia() {
      if (!draft || conflict || saving) return;
      const { channel, file } = draft;
      const change = { ...selection, channel };
      saving = layout.inert = head.inert = true;
      notice('正在保存素材…');
      try {
        const payload = { ...change, expectedRev: data.studioRev };
        if (file) Object.assign(payload, { dataUrl: await readDataUrl(file), filename: file.name });
        else payload.clear = true;
        data = await request(payload);
        discard();
        notice('素材已保存');
        render();
        emit('p1:media-updated', { ...change, studioRev: data.studioRev });
        emit('p1:studio-changed');
      } catch (err) {
        if (err.conflict) { conflict = true; renderDetail(); }
        notice(err.message, true);
      } finally {
        saving = layout.inert = head.inert = false;
      }
    }
    window.addEventListener('p1:subjects', e => load(e.detail));
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
