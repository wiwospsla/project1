// 人物生活面板。只从生活接口读取可见信息，不读取创作台原始人物卡。
function startLifePanel() {
  if (document.getElementById('life-panel')) return;
  function node(tag, cls = '', text = '') {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.textContent = text;
    return el;
  }
  function button(label, click, id) {
    const b = node('button', '', label);
    b.type = 'button';
    if (id) b.id = id;
    b.addEventListener('click', click);
    return b;
  }
  const text = v => typeof v === 'string' ? v.trim() : Number.isFinite(v) ? String(v) : '';
  const visible = v => v && !v.hidden && !v.private && !v.secret && !v.isHidden && v.visible !== false &&
    (!v.visibility || ['public', 'visible', 'known'].includes(v.visibility));
  const list = v => Array.isArray(v) ? v.filter(visible) : [];
  const panel = node('dialog');
  panel.id = 'life-panel';
  panel.setAttribute('aria-labelledby', 'life-title');
  const header = node('header', 'life-row');
  const title = node('h2', '', '人物生活');
  title.id = 'life-title';
  const picker = node('select');
  picker.setAttribute('aria-label', '切换人物');
  let returnSubject, childOpen = false;
  const back = button('← 返回', () => leave(false), 'life-back');
  const close = button('关闭', () => leave(true), 'life-close');
  header.append(title, picker, back, close);
  const body = node('div', 'life-body');
  const clock = node('div', 'life-row life-clock');
  const toggle = node('input');
  toggle.type = 'checkbox';
  toggle.id = 'life-enable';
  const label = node('label');
  label.append(toggle, '自动生活');
  const interval = node('select');
  interval.setAttribute('aria-label', '生活推进间隔');
  for (const s of [10, 30, 60]) interval.add(new Option(`每 ${s} 秒`, String(s * 1000)));
  const tick = node('span');
  const step = button('推进一步', () => request({ op: 'step' }), 'life-step');
  const localStep=button('只推进此地',()=>request({op:'localStep',actorId:actor.id,sceneId:actor.localScene,
    expectedRev:state.studioRev}),'life-local-step');
  localStep.hidden=true;
  const progress=node('small','life-progress');
  clock.append(label, interval, progress,tick, step,localStep);
  const profile = node('section', 'life-profile');
  const columns = node('div', 'life-columns');
  const actions = node('section');
  const journal = node('section');
  let tlQuery = '', tlBranch = '', tlWitness = '', tlPage = 1;
  const TL_PAGE_SIZE = 50;
  const note = node('textarea');
  note.rows = 2;
  note.maxLength = 240;
  note.addEventListener('input',()=>{publish.checked=false;});
  note.setAttribute('aria-label', '互动备注');
  const publish=node('input');publish.type='checkbox';publish.id='life-publish-note';
  const visibility=node('label','life-row life-visibility');
  visibility.append(publish,node('span','','本次共同活动将备注留在现场，其他人物可能看到'));
  note.placeholder='共同活动备注默认只记入手记，也可在这里输入近况问题';
  const plans = node('div', 'life-row');
  const interactions = node('div', 'life-row');
  const planNames = { rest: '休息', train: '训练', work: '工作', observe: '观察', auto: '自主安排' };
  let state, actor, target = {}, timer, version = 0, saving = false;
  for (const [action, name] of Object.entries(planNames)) {
    const b = button(name, () => request({ op: 'plan', actorId: actor.id, action }));
    b.dataset.lifePlan = action;
    plans.append(b);
  }
  for (const [interactionId, name] of Object.entries({ tend_quiet: '安静陪坐', share_gift: '赠送礼物', spar_test: '切磋试探', train_skill: '专项训练' })) {
    const b = button(name, () => {
      const publishNote=publish.checked;
      publish.checked=false;
      return request({op:'interact',actorId:actor.id,interactionId,note:note.value.trim(),publishNote});
    });
    b.dataset.lifeInteract = interactionId;
    interactions.append(b);
  }
  const personal = node('div', 'life-row');
  const talk = button('问问近况', () => request({op:'talk', actorId:actor.id, note:note.value.trim()}), 'life-talk');
  const ask = button('打听当地动静', () => request({op:'request', actorId:actor.id}), 'life-request');
  const cancel = button('取消委托', () => request({op:'cancel',actorId:actor.id}), 'life-cancel');
  personal.append(talk, ask, cancel);
  actions.append(node('h3', '', '生活安排'), plans, node('h3', '', '一起做点什么'), note, personal, visibility, interactions);
  columns.append(actions, journal);
  const status = node('div', 'life-status');
  status.setAttribute('role', 'status');
  const setStatus = (msg = '', kind = '') => {
    status.textContent = msg;
    status.className = `life-status${kind ? ` is-${kind}` : ''}`;
  };
  const stepReason = node('small', 'life-disabled-hint');
  stepReason.id = 'life-step-reason';
  stepReason.hidden = true;
  step.setAttribute('aria-describedby', 'life-step-reason');
  const makeTechDetails = (summaryText, rows = []) => {
    const cleanRows = rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
    if (!cleanRows.length) return null;
    const det = node('details', 'life-tech-details');
    det.append(node('summary', '', summaryText));
    const dl = node('dl', 'life-tech-list');
    for (const [k, v] of cleanRows) {
      const row = node('div', 'life-tech-row');
      row.append(node('dt', '', k), node('dd', '', String(v)));
      dl.append(row);
    }
    det.append(dl);
    return det;
  };
  const todayBox = node('section', 'life-today');
  todayBox.id = 'life-today';
  todayBox.hidden = true;
  const retry = button('重新读取', () => request(), 'life-retry');
  body.append(todayBox, clock, stepReason, status, retry, profile, columns);
  panel.append(header, body);
  document.body.append(panel);

  const media = node('dialog');
  media.id = 'life-media';
  const heading = node('h3');
  const file = node('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp,image/gif';
  const preview = node('img');
  const message = node('p');
  let selection, dataUrl, serial = 0, writing = false;
  const apply = button('保存图片', () => commit(false), 'life-apply');
  const reset = button('恢复默认', () => commit(true), 'life-reset');
  const dismiss = button('取消', () => finishMedia(false), 'life-media-back');
  const exit = button('关闭', () => finishMedia(true), 'life-media-close');
  heading.id = 'life-media-title';
  media.setAttribute('aria-labelledby', heading.id);
  message.setAttribute('role', 'status');
  media.append(heading,file,preview,message,apply,reset,dismiss,exit);
  document.body.append(media);
  function bindDialog(dialog, previous) {
    dialog.addEventListener('cancel', e => { e.preventDefault(); previous(); });
    dialog.addEventListener('click', e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) previous();
    });
    for (const type of ['keydown', 'keyup']) {
      dialog.addEventListener(type, e => e.stopPropagation());
      window.addEventListener(type, e => {
        if (dialog.open && !e.composedPath().includes(dialog)) e.stopPropagation();
      }, true);
    }
  }
  bindDialog(panel, () => leave(false));
  bindDialog(media, () => finishMedia(false));
  function leave(stage) {
    if (saving || (stage && returnSubject && !returnSubject(true))) return false;
    ++version;
    clearTimeout(timer);
    childOpen = false;
    panel.close();
    if (!stage) returnSubject?.(false);
    returnSubject = null;
    return true;
  }
  let resumeMedia;
  function suspendLife() {
    const focus = document.activeElement;
    childOpen = true;
    clearTimeout(timer);
    ++version;
    panel.close();
    return stage => {
      if (stage) return leave(true);
      childOpen = false;
      panel.showModal();
      focus?.focus({preventScroll:true});
      if (state?.enabled) timer = setTimeout(() => request(null, true), Number(interval.value));
      return true;
    };
  }
  const confirmImage = () => !file.files.length || confirm('图片尚未保存，放弃本次换图？');
  function finishMedia(stage, saved = false) {
    if (!saved && (writing || !confirmImage())) return;
    if (stage && resumeMedia && !resumeMedia(true)) return;
    serial++;
    dataUrl = '';
    preview.removeAttribute('src');
    file.value = '';
    media.close();
    if (!stage) resumeMedia?.(false);
    resumeMedia = null;
  }
  file.onclick = e => { if (!confirmImage()) e.preventDefault(); };
  file.onchange = () => {
    dataUrl = '';
    const selected = file.files[0];
    const ticket = ++serial;
    apply.disabled = true;
    if (!selected) return;
    const reader = new FileReader();
    reader.onload = async () => {
      if (ticket !== serial) return;
      preview.src = reader.result;
      try {
        await preview.decode();
        if (ticket !== serial) return;
        dataUrl = reader.result;
        preview.hidden = false;
        apply.disabled = false;
        message.textContent = '仅预览，确认保存后生效';
      } catch { message.textContent = '图片无法读取，请换一张'; }
    };
    reader.readAsDataURL(selected);
  };
  function editImage(info) {
    if (!info?.slot || saving || childOpen || document.querySelector('dialog[open]:not(#life-panel)')) return;
    resumeMedia = panel.open ? suspendLife() : null;
    dismiss.textContent = resumeMedia ? '← 返回' : '取消';
    exit.hidden = !resumeMedia;
    selection = info;
    heading.textContent = info.label;
    apply.disabled = true;
    preview.hidden = !info.src;
    if (info.src) preview.src = info.src;
    message.textContent = '选择图片后可以预览。恢复默认只解除当前图片绑定。';
    media.showModal();
  }
  async function commit(clear) {
    if (writing || (clear ? !confirmImage() : !dataUrl)) return;
    writing = true;
    apply.disabled = file.disabled = reset.disabled = dismiss.disabled = exit.disabled = true;
    try {
      const payload = { slot:selection.slot };
      if (!clear) Object.assign(payload,{dataUrl,filename:file.files[0].name});
      const r = await fetch(`/api/assets/${clear ? 'clear' : 'upload'}`, {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)
      });
      const result = await r.json();
      if (!r.ok || !result.ok) throw new Error(result.code || '保存失败');
      finishMedia(false, true);
      window.dispatchEvent(new Event('p1:media-updated'));
      if (panel.open) request(null, true);
    } catch (e) { message.textContent = `保存失败：${e.message}`; }
    finally { writing = false; file.disabled = reset.disabled = dismiss.disabled = exit.disabled = false; apply.disabled = !dataUrl; }
  }
  window.addEventListener('p1:media', e => editImage(e.detail));

  const notes = new Map();
  const noteKey = id => JSON.stringify([state?.projectId,state?.preset,id]);
  note.addEventListener('input', () => { if (actor) notes.set(noteKey(actor.id), note.value); });
  function openGallery(actorId) {
    const gallery = document.getElementById('oc-gallery');
    if (!gallery || saving) return;
    const resume = suspendLife();
    const restore = () => {
      gallery.removeEventListener('close', restore);
      if (!resume(gallery.returnValue === 'stage')) resume(false);
    };
    gallery.returnValue = '';
    gallery.addEventListener('close', restore);
    window.dispatchEvent(new CustomEvent('p1:oc-open', { detail: { actorId } }));
    if (!gallery.open) restore();
  }
  function render() {
    const people = list(state.actors);
    const id = target.id ?? state.companionId;
    const next = people.find(a => String(a.id) === String(id)) || null;
    const sameActor = next && next.id === actor?.id;
    const expanded = sameActor && journal.querySelector('details')?.open;
    const previousTop = sameActor ? journal.scrollTop : 0;
    if (!sameActor) {
      publish.checked=false;
      note.value = notes.get(noteKey(next?.id)) || '';
      tlQuery = '';
      tlBranch = '';
      tlWitness = '';
      tlPage = 1;
    }
    actor = next;
    if (actor) target = { id: actor.id };
    picker.replaceChildren(...people.map(a => new Option(text(a.name), a.id)));
    picker.selectedIndex = people.indexOf(actor);
    toggle.checked = !!state.enabled;
    interval.value = String([10000, 30000, 60000].includes(state.intervalMs) ? state.intervalMs : 30000);
    progress.textContent=state.lifeTick==null?'':`回合 ${state.turn} · 生活 ${state.lifeTick}`;
    const today = state.today && typeof state.today === 'object' ? state.today : null;
    if (today) {
      const counts = today.counts && typeof today.counts === 'object' ? today.counts : {};
      const slotText = text(today.slotLabel) || text(today.slot) || '当前时段';
      const actorsN = Number.isFinite(counts.actors) ? counts.actors : 0;
      const dueN = Number.isFinite(counts.dueTasks) ? counts.dueTasks : 0;
      const bubblesN = Number.isFinite(counts.bubbles) ? counts.bubbles : 0;
      const summary = node('div', 'life-today-row');
      summary.append(
        node('strong', '', `今日生活 · ${slotText}`),
        node('span', 'life-today-counts', `人物 ${actorsN} · 待办 ${dueN} · 泡事件 ${bubblesN}`),
      );
      todayBox.replaceChildren(summary);
      todayBox.hidden = false;
    } else {
      todayBox.replaceChildren();
      todayBox.hidden = true;
    }
    tick.textContent = `工作台第 ${text(state.tick) || '0'} 刻 · ${state.fault || state.waiting || (state.enabled ? '自动生活中' : '已暂停')}`;
    step.disabled = !!state.waiting;
    if (state.waiting) {
      stepReason.textContent = `暂不可推进：${state.waiting}`;
      stepReason.hidden = false;
    } else {
      stepReason.textContent = '';
      stepReason.hidden = true;
    }
    localStep.hidden=!actor?.localScene;
    if(actor?.localScene){
      localStep.textContent=`只推进${actor.location}一步`;
      localStep.title='此处所有在场人物继续生活，待决对局与世界时钟保持不动。';
    }
    columns.hidden = !actor;
    if (!actor) {
      profile.replaceChildren(node('p', '', people.length ? '未找到该人物，请从上方选择。' : '暂无可查看的人物。'));
      return;
    }
    const a = actor;
    if(a.localScene)tick.textContent+=` · 此人局部推进 ${a.localSteps} 步`;
    personal.hidden = !state.personal;
    ask.hidden = a.location === '尚未入场' || a.request?.status === 'pending';
    const intro = node('div');
    if(a.invitation){
      const inv=a.invitation;
      const due=inv.status==='booked' && state.lifeTick>=inv.due;
      const labels={open:'邀请你一起',declined:'已婉拒',accepted:'已接受',cancelled:'已取消',
        booked:due?(a.inviteDelay||'可以赴约'):inv.rescheduled?'已改期':'已约好'};
      const arrange=action=>request({op:'planTogether',actorId:a.id,inviteId:inv.id,expectedRev:state.studioRev,epoch:state.epoch,action});
      const status=node('span','',labels[inv.status]);status.id='life-invite-status';
      const row=node('div','life-row');
      row.append(status,node('span','',inv.label));
      if(inv.status==='open'){
        const answer=accept=>request({op:'answerInvite',actorId:a.id,inviteId:inv.id,accept,expectedRev:state.studioRev,epoch:state.epoch});
        row.append(button('一起做',()=>answer(true),'life-invite-yes'),button('约好下一步',()=>arrange('book'),'life-book'),
          button('婉拒',()=>answer(false),'life-invite-no'));
      }else if(inv.status==='booked'){
        row.append(node('small','',`生活第 ${inv.due} 步起 · 等你确认`));
        if(due && !a.inviteDelay)row.append(button('确认赴约',()=>arrange('attend'),'life-attend'));
        row.append(button('推迟一步',()=>arrange('postpone'),'life-postpone'),button('取消约定',()=>arrange('cancel'),'life-cancel-plan'));
      }
      intro.append(row);
    }
    if(a.notice){
      const received=a.notice.lifeReceived ?? a.notice.received;
      const current=received===(state.lifeTick ?? state.tick);
      intro.append(node('p','life-notice',current?'收到异地预警':a.notice.responded?'预警已处理':'已收到预警，保留原安排'));
      intro.append(node('small','',`生活第 ${received} 步 · 来自${a.notice.source}`));
    }
    if(a.localReason)intro.append(node('p','life-local-reason',a.localReason));
    cancel.hidden = a.request?.status !== 'pending' || !state.canCancel;
    if (a.request) intro.append(node('p', '', a.request.report || a.request.delay || '正在打听当地动静…'));
    const rel = a.relations?.player;
    if (rel) intro.append(node('p', '', `与你的关系 · 熟悉 ${Math.round(rel.familiarity)}，信任 ${Math.round(rel.trust)}`));
    const meta = [a.id === state.companionId ? '同行' : '', text(a.role), text(a.location)].filter(Boolean);
    intro.append(node('small', '', meta.join('  ·  ')), node('h3', '', text(a.name)),
      node('strong', '', Object.hasOwn(planNames, a.activity) ? planNames[a.activity] : text(a.activity)));
    if (a.training?.planned) {
      const description=node('p','',`训练${a.training.detail}`);
      description.dataset.training='true';
      intro.append(description);
    }
    else if (text(a.reason)) intro.append(node('p', '', text(a.reason)));
    const d=a.decision;
    if(d && (d.duty!=='none'||d.selected==='request'||d.request==='pending')){
      const box=node('div','life-decision');
      const label={request:'委托已兑现',duty:'职责已履行',rest:'体力不足，先休息',plan:'执行个人安排',routine:'按日程行动',alert:'留意周围'};
      const duty={deferred:'职责顺延',withdrawn:'原职责已撤销',review:'职责待核对'};
      box.append(node('small','',`上次生活推进 · 第 ${d.lifeTick} 步 `),node('strong','',label[d.selected]));
      if(d.request==='pending')box.append(node('span','',' · 委托仍待办'));
      if(duty[d.duty])box.append(node('span','',` · ${duty[d.duty]}`));
      intro.append(box);
    }
    if (a.duty || a.dutyPlan || a.dutyResult) {
      const box=node('details','life-duty');
      box.open=!!a.dutyPlan || !!a.dutyResult;
      box.append(node('summary','','巡防职责'),node('span','life-duty-source',(a.duty || a.dutyPlan || a.dutyResult).label));
      const dutyStatus=a.dutyPlan?'巡防已安排':a.dutyResult?.status==='done'?'已完成巡防':a.dutyResult?'巡防已取消':'';
      const issue={unknown:'缺少依据',identity:'身份待核对',ambiguous:'管辖冲突',inactive:'主体暂未生效'}[a.dutyPlan?.review];
      box.append(node('p','life-duty-status',issue?`巡防暂停 · ${issue}，安排已保留`:dutyStatus));
      if(a.dutyPlan) box.append(button('取消巡防',()=>request({op:'cancelDuty',actorId:a.id}),'life-duty-cancel'));
      else if(a.duty) box.append(button('安排巡防',()=>request({op:'scheduleDuty',actorId:a.id,source:a.duty}),'life-duty-plan'));
      intro.append(box);
    }
    const skills = list(a.skills).map(s => text(s.name) || text(s.label) || text(s)).filter(Boolean);
    if (skills.length) intro.append(node('p', '', `技能 · ${skills.join('、')}`));
    if (text(a.practice)) intro.append(node('p', '', `练习 · ${text(a.practice)}`));
    const portrait = a.portrait || (a.id === state.companionId ? document.getElementById('orange-portrait')?.src : '');
    if (portrait) {
      const face = node('img', 'life-face');
      face.src = portrait;
      face.alt = `${a.name}的立绘`;
      intro.prepend(face);
    }
    const art = button('更换立绘', () => {
      if (a.portraitSlot) editImage({ slot:a.portraitSlot, label:`${a.name} · 立绘`, src:portrait });
      else document.getElementById('btn-quick-portrait')?.click();
    }, 'life-portrait');
    if (a.portraitSlot || a.id === state.companionId) intro.append(art);
    if (document.getElementById('oc-gallery')) intro.append(button('OC 馆 ↗', () => openGallery(a.id), 'life-oc'));
    const meters = node('div', 'life-meters');
    for (const [key, name] of [['fatigue', '疲劳'], ['safety', '安全感'], ['arousal', '兴奋度']]) {
      const row = node('label', '', name);
      const bar = node('progress');
      bar.max = 100;
      bar.value = Number(text(a[key])) || 0;
      row.append(bar, Number.isFinite(a[key]) ? a[key].toFixed(1) : '—');
      meters.append(row);
    }
    const bubblesBox = node('section', 'life-bubbles');
    bubblesBox.append(node('strong', 'life-bubbles-title', '泡状事件'));
    const bubbleList = Array.isArray(a.bubbles) ? a.bubbles : [];
    if (!bubbleList.length) {
      bubblesBox.append(node('p', 'life-bubbles-empty', '暂无泡状事件。'));
    } else {
      for (const bubble of bubbleList) {
        if (!bubble || typeof bubble !== 'object') continue;
        const item = node('div', 'life-bubble-item');
        item.setAttribute('data-bubble-kind', text(bubble.kind));
        item.append(node('p', 'life-bubble-text', text(bubble.text) || '…'));
        const actRow = node('div', 'life-row life-bubble-actions');
        const bubbleActs = Array.isArray(bubble.actions) ? bubble.actions : [];
        for (const action of bubbleActs) {
          if (!action || typeof action.op !== 'string' || !action.op) continue;
          if (!action.payload || typeof action.payload !== 'object') continue;
          const btn = button(text(action.label) || action.op, () => request({ ...action.payload, op: action.op }));
          btn.setAttribute('data-bubble-kind', text(bubble.kind));
          btn.setAttribute('data-bubble-op', action.op);
          btn.setAttribute('data-bubble-actor', text(action.payload.actorId ?? a.id));
          actRow.append(btn);
        }
        if (actRow.childNodes.length) item.append(actRow);
        bubblesBox.append(item);
      }
    }
    profile.replaceChildren(intro, meters, bubblesBox);
    const mergeTimeline = (targetActor) => {
      const out = [];
      const seenIds = new Set();
      const seenFp = new Set();
      const add = (e) => {
        if (!e || !text(e.text)) return;
        const idKey = e.id ? `id:${e.id}` : '';
        const fpKey = `fp:${e.lifeTick ?? e.tick ?? 0}|${e.worldTick ?? e.tick ?? 0}|${e.kind || 'life'}|${text(e.text)}`;
        if ((idKey && seenIds.has(idKey)) || seenFp.has(fpKey)) return;
        if (idKey) seenIds.add(idKey);
        seenFp.add(fpKey);
        out.push(e);
      };
      if (Array.isArray(targetActor.timelineArchive)) targetActor.timelineArchive.forEach(add);
      if (Array.isArray(targetActor.timeline)) targetActor.timeline.forEach(add);
      if (Array.isArray(targetActor.lifeLog)) targetActor.lifeLog.forEach(add);
      return out;
    };
    const isPublicEntry = (e) => visible(e);
    const activeEl = document.activeElement;
    const focusedJournalId = activeEl && journal.contains(activeEl) ? activeEl.id : '';
    const focusedSelStart = focusedJournalId && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
    const focusedSelEnd = focusedJournalId && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
    const allLogs = mergeTimeline(a);
    const totalAll = Math.max(allLogs.length, Number.isFinite(a.timelineTotal) ? a.timelineTotal : 0);
    journal.replaceChildren();
    const shared = list(a.memories).filter(m => text(m.text));
    if (shared.length) {
      const history = node('details', 'life-shared');
      history.append(node('summary', '', `共同经历 · 最近 ${shared.length} 次`));
      for (const m of shared.reverse()) history.append(node('p', '', `第 ${m.turn} 回合 · ${m.text}`));
      journal.append(history);
    }
    journal.append(node('h3', '', `生活手记与长期时间线（共 ${totalAll} 条）`));
    const tools = node('div', 'life-row life-tl-tools');
    const searchIn = node('input');
    searchIn.id = 'life-tl-search';
    searchIn.type = 'search';
    searchIn.placeholder = '搜索长期记忆、地点或标签…';
    searchIn.setAttribute('aria-label', '搜索生活时间线');
    searchIn.value = tlQuery;
    const branchSel = node('select');
    branchSel.id = 'life-tl-branch';
    branchSel.setAttribute('aria-label', '按分支筛选');
    branchSel.add(new Option('全部分支', ''));
    const branchOpts = [...new Set([...(a.branches || []), a.branch || state.preset, ...allLogs.map(e => e.branch)].filter(Boolean))];
    for (const br of branchOpts) branchSel.add(new Option(`分支：${br}`, br));
    branchSel.value = tlBranch;
    const witnessSel = node('select');
    witnessSel.id = 'life-tl-witness';
    witnessSel.setAttribute('aria-label', '按见证筛选');
    witnessSel.add(new Option('全部见证', ''));
    const witnessOpts = [...new Set([...(a.witnessScopes || []), 'self', ...allLogs.map(e => e.witness)].filter(Boolean))];
    for (const w of witnessOpts) witnessSel.add(new Option(`见证：${w}`, w));
    witnessSel.value = tlWitness;
    const resetBtn = button('重置', () => {
      tlQuery = ''; tlBranch = ''; tlWitness = ''; tlPage = 1;
      searchIn.value = ''; branchSel.value = ''; witnessSel.value = '';
      paintJournalEntries();
    }, 'life-tl-reset');
    tools.append(searchIn, branchSel, witnessSel, resetBtn);
    const tlSummary = node('small', 'life-tl-summary');
    tlSummary.id = 'life-tl-summary';
    const tlPager = node('div', 'life-row life-tl-pager');
    tlPager.id = 'life-tl-pager';
    const tlList = node('div', 'life-tl-list');
    tlList.id = 'life-tl-list';
    const paintJournalEntries = () => {
      const q = tlQuery.trim().toLowerCase();
      const filtered = allLogs.filter(e => {
        if (tlBranch && (e.branch || a.branch || state.preset) !== tlBranch) return false;
        if (tlWitness && (e.witness || 'self') !== tlWitness) return false;
        if (!q) return true;
        return `${text(e.text)} ${e.kind || ''} ${e.sceneName || ''} ${e.branch || ''} ${e.witness || ''} ${(e.tags || []).join(' ')}`.toLowerCase().includes(q);
      }).slice().reverse();
      const totalPages = Math.max(1, Math.ceil(filtered.length / TL_PAGE_SIZE));
      if (tlPage > totalPages) tlPage = totalPages;
      if (tlPage < 1) tlPage = 1;
      const start = (tlPage - 1) * TL_PAGE_SIZE;
      const pageItems = filtered.slice(start, start + TL_PAGE_SIZE);
      tlSummary.textContent = filtered.length === allLogs.length
        ? `共 ${totalAll} 条记录（第 ${tlPage}/${totalPages} 页，不受 24 条短日志截断限制）`
        : `筛选出 ${filtered.length} / ${totalAll} 条记录（第 ${tlPage}/${totalPages} 页）`;
      tlPager.replaceChildren();
      if (totalPages > 1) {
        const prevBtn = button('上一页', () => { if (tlPage > 1) { tlPage--; paintJournalEntries(); } }, 'life-tl-prev');
        prevBtn.disabled = tlPage <= 1;
        const nextBtn = button('下一页', () => { if (tlPage < totalPages) { tlPage++; paintJournalEntries(); } }, 'life-tl-next');
        nextBtn.disabled = tlPage >= totalPages;
        tlPager.append(prevBtn, node('small', '', `第 ${tlPage} / ${totalPages} 页 · 本页 ${pageItems.length} 条`), nextBtn);
      }
      tlList.replaceChildren();
      if (!pageItems.length) {
        tlList.append(node('p', '', allLogs.length ? '没有匹配的记录。' : '尚无记录，推进一步看看吧。'));
        return;
      }
      for (const log of pageItems) {
        const entry = node('div', 'life-entry');
        if (log.id) entry.dataset.tlId = log.id;
        const metaRow = node('div', 'life-entry-meta');
        metaRow.append(node('span', '', `生活第 ${text(log.lifeTick ?? log.tick) || '0'} 步 · 世界第 ${text(log.worldTick ?? log.tick) || '0'} 拍`));
        if (log.branch || a.branch) metaRow.append(node('span', 'life-badge is-branch', `分支：${log.branch || a.branch}`));
        if (log.witness) metaRow.append(node('span', 'life-badge', `见证：${log.witness === 'self' ? '本人' : log.witness}`));
        if (!isPublicEntry(log)) metaRow.append(node('span', 'life-badge is-private', '仅本人可见'));
        if (log.sceneName) metaRow.append(node('span', '', log.sceneName));
        entry.append(metaRow, node('p', '', log.text));
        const tech = makeTechDetails('技术标识', [
          ['记录 ID', log.id],
          ['类型', log.kind],
          ['分支键', log.branch || a.branch],
          ['来源引用', log.sourceRef],
        ]);
        if (tech) entry.append(tech);
        tlList.append(entry);
      }
    };
    searchIn.addEventListener('input', () => { tlQuery = searchIn.value; tlPage = 1; paintJournalEntries(); });
    branchSel.addEventListener('change', () => { tlBranch = branchSel.value; tlPage = 1; paintJournalEntries(); });
    witnessSel.addEventListener('change', () => { tlWitness = witnessSel.value; tlPage = 1; paintJournalEntries(); });
    paintJournalEntries();
    journal.append(tools, tlSummary, tlPager, tlList);
    if (expanded && journal.querySelector('details')) journal.querySelector('details').open = true;
    if (focusedJournalId) {
      const targetEl = journal.querySelector(`#${focusedJournalId}`);
      if (targetEl) {
        try {
          targetEl.focus({ preventScroll: true });
          if (focusedSelStart !== null && typeof targetEl.setSelectionRange === 'function') {
            targetEl.setSelectionRange(focusedSelStart, focusedSelEnd ?? focusedSelStart);
          }
        } catch { /* ignore */ }
      }
    }
    journal.scrollTop = previousTop;
  }

  function lock(busy) {
    for (const control of panel.querySelectorAll('button, select, input, textarea')) {
      if (control !== close && control !== retry) control.disabled = busy;
    }
  }
  async function request(payload, silent = false) {
    if (saving || !panel.open) return;
    const seq = ++version;
    clearTimeout(timer);
    saving = !!payload;
    if (!silent) {
      retry.hidden = true;
      lock(true);
      setStatus(saving ? '正在保存…' : '正在读取…');
    }
    try {
      if (payload) {
        publish.checked=false;
        Object.assign(payload,{projectId:state.projectId,preset:state.preset});
      }
      const response = await fetch('/api/life', payload ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      } : { cache: 'no-store' });
      const data = await response.json();
      if (seq !== version || !panel.open) return;
      const changed = state && (data.projectId !== state.projectId || data.preset !== state.preset);
      if (['STALE_INVITATION','INVITE_UNAVAILABLE'].includes(data.code)) {
        retry.hidden=false;
        setStatus(data.code==='STALE_INVITATION'?'邀约或进度已更新，请重新读取。':'请等对方恢复体力、回到原地点并结束待决活动后再接受。', 'warn');
        return;
      }
      if (['STALE_LOCAL_STEP','LOCAL_STEP_BLOCKED'].includes(data.code)) {
        retry.hidden=false;
        setStatus('待决范围或地点已改变，本次没有推进。请重新读取。', 'warn');
        return;
      }
      if (data.code === 'STALE_PROJECT' || (silent && response.ok && changed)) {
        retry.hidden = false;
        setStatus('工程已切换，当前输入已保留。切回原工程或重新读取。', 'warn');
        return;
      }
      if (!response.ok || !data.ok || !Array.isArray(data.actors)) throw new Error();
      if (changed) actor = null;
      state = data;
      state.studioRev = Number(response.headers.get('X-P1-Life-Revision') ?? -1);
      state.epoch=response.headers.get('X-P1-Life-Epoch');
      if (['interact', 'talk'].includes(payload?.op)) {
        notes.delete(noteKey(payload.actorId));
        note.value = '';
      }
      render();
      retry.hidden = true;
      setStatus(payload ? '已更新' : '');
    } catch {
      if (seq !== version || !panel.open) return;
      if (state) render();
      retry.hidden = false;
      setStatus(payload ? '未能确认操作结果，请重新读取。' : '暂时无法读取人物生活。', 'err');
    } finally {
      if (payload) saving = false;
      if (seq === version && panel.open) {
        lock(!state);
        step.disabled = !state || !!state.waiting;
        if (!state) {
          stepReason.textContent = '尚未读取到生活状态，请先重新读取。';
          stepReason.hidden = false;
        } else if (state.waiting) {
          stepReason.textContent = `暂不可推进：${state.waiting}`;
          stepReason.hidden = false;
        } else {
          stepReason.textContent = '';
          stepReason.hidden = true;
        }
        if (payload && retry.hidden) window.dispatchEvent(new Event('p1:studio-changed'));
        if (state?.enabled) timer = setTimeout(() => request(null, true), Number(interval.value));
      } else if (payload && panel.open) request();
    }
  }
  function open(targetActor = {}) {
    if (childOpen || saving || document.querySelector('dialog[open]:not(#subject-panel):not(#life-panel)')) return;
    const source = document.querySelector('#subject-panel[open]');
    if (source) {
      returnSubject = source.suspendSubject?.();
      if (!returnSubject) return;
    }
    back.hidden = !returnSubject;
    ++version;
    target = targetActor;
    state = actor = null;
    note.value = '';
    picker.replaceChildren();
    todayBox.replaceChildren();
    todayBox.hidden = true;
    profile.replaceChildren();
    columns.hidden = retry.hidden = true;
    tick.textContent = progress.textContent = '';
    localStep.hidden = true;
    body.scrollTop = 0;
    lock(true);
    if (!panel.open) panel.showModal();
    request();
  }
  let waiting = '';
  async function watchStage() {
    if (document.hidden || !document.querySelector('.play-mode-wide')) return;
    try {
      const response = await fetch('/api/life', { cache: 'no-store' });
      if (!response.ok) return;
      const update = await response.json();
      if (waiting !== update.waiting) {
        waiting = update.waiting;
        window.dispatchEvent(new Event('p1:studio-changed'));
      }
    } catch { /* A disconnected stage retries on its next visible interval. */ }
  }
  setInterval(watchStage, 10000);
  document.addEventListener('visibilitychange', watchStage);
  panel.addEventListener('close', () => { if (!panel.open) clearTimeout(timer); });
  picker.addEventListener('change', () => { target = { id: picker.value }; render(); });
  function configure() {
    request({ op: 'configure', enabled: toggle.checked, intervalMs: Number(interval.value) });
  }
  toggle.addEventListener('change', configure);
  interval.addEventListener('change', configure);
  window.addEventListener('p1:life-open', e => open({ id: e.detail?.actorId }));

  const stage = '#orange-speaker, #rm-face-frame';
  function activate(e) {
    if (!e.target.closest?.(stage)) return;
    if (e.type === 'keydown' && !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // 头像原有点击会打开立绘编辑器。
    open();
  }
  document.addEventListener('click', activate, true);
  document.addEventListener('keydown', activate, true);
  document.addEventListener('dblclick', e => {
    const card = e.target.closest?.('[data-life-actor]');
    if (card) open({ id: card.dataset.lifeActor });
  });
  function attach() {
    for (const el of document.querySelectorAll(stage)) {
      el.title = '查看同行人物生活';
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      el.setAttribute('aria-haspopup', 'dialog');
    }
    for (const head of document.querySelectorAll('#ss-play-drawer-head, .ss-play-drawer-head')) {
      if (head.querySelector('.life-launch')) continue;
      const b = button('人物生活', () => open());
      b.className = 'ss-btn life-launch';
      head.insertBefore(b, head.querySelector(':scope > button'));
    }
    // 角色卡单击会重建列表，因此另设独立入口，避免双击落在不同节点上。
    for (const input of document.querySelectorAll('input[placeholder="新角色名…"]')) {
      const grid = input.closest('.ss-panel-head')?.nextElementSibling;
      for (const name of grid?.querySelectorAll('.ss-card[data-life-actor] .ss-card-head > strong, .ss-card[data-life-actor] > strong') || []) {
        const card = name.closest('.ss-card[data-life-actor]');
        if (!card || card.querySelector('.life-launch')) continue;
        const b = button('生活', e => { e.stopPropagation(); open({ id: card.dataset.lifeActor }); });
        b.className = 'ss-btn life-launch';
        name.after(b);
      }
    }
  }
  attach();
  new MutationObserver(changes => {
    if (changes.some(c => !panel.contains(c.target) && [...c.addedNodes].some(n => n.nodeType === 1))) attach();
  }).observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startLifePanel, { once: true });
else startLifePanel();
