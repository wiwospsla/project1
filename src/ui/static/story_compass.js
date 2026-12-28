(() => {
  'use strict';
  if (window.p1StoryStyle) return;
  const names = { auto: '自动', subtle: '含蓄动作', direct: '直接对话', echo: '旧细节回响' };
  const styles = Object.keys(names);
  const el = (tag, text = '', cls = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const button = (label, action) => {
    const node = el('button', label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };
  let once = 'auto';
  let plan = {};
  let state = null;
  let busy = false;
  let refreshPending = false;
  let branch = 0;
  window.p1StoryStyle = () => once;

  const root = el('details');
  root.id = 'story-compass';
  const summary = el('summary', '叙事偏好');
  const badge = el('span');
  summary.append(badge);
  const body = el('div', '', 'sc-body');
  const scene = el('strong');
  const reason = el('div', '', 'sc-note');
  const choices = el('div', '', 'sc-choices');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', '下一回合风格');
  const buttons = styles.map(id => {
    const btn = button(names[id], () => { once = id; renderPlan(); });
    btn.dataset.style = id;
    choices.append(btn);
    return btn;
  });
  function renderPlan() {
    const selected = plan.selected?.id ?? plan.selected;
    const used = styles.includes(selected) ? ` · ${names[selected]}` : '';
    const phase = {refusal:'尊重拒绝',hidden:'保留秘密',consequence:'面对后果',forgery:'核对署名',realName:'实名担责',
      daily:'生活片段',promise:'回应约定',dialogue:'对话',open:'自由发展'};
    scene.textContent = `本场定位 · ${phase[plan.phase] || '等待剧情推进'}${used}`;
    reason.textContent = plan.reason || '';
    badge.textContent = `下回合 · ${names[once]}`;
    const options = Array.isArray(plan.choices) ? plan.choices : [];
    for (const btn of buttons) {
      const id = btn.dataset.style;
      const option = options.find(item => item?.id === id);
      btn.setAttribute('aria-pressed', String(once === id));
      btn.textContent = option?.label || names[id];
      if (option?.reason) btn.append(el('small', option.reason));
    }
  }

  const settings = el('div', '', 'sc-settings');
  const memory = el('label');
  const toggle = el('input');
  toggle.type = 'checkbox';
  toggle.addEventListener('change', () => sync({ op: 'toggle', enabled: toggle.checked }));
  memory.append(toggle, '记住我在本剧本的选择');
  const preference = el('label', '常用风格');
  const select = el('select');
  for (const id of styles) {
    const option = el('option', names[id]);
    option.value = id;
    select.append(option);
  }
  select.addEventListener('change', () => sync({ op: 'prefer', style: select.value }));
  preference.append(select);
  const evidence = el('details');
  const counts = el('div', '', 'sc-note');
  const history = el('ul');
  const undo = button('撤销最近一次', () => sync({ op: 'undo' }));
  const clear = button('清空记录', () => {
    if (clear.dataset.confirm) sync({ op: 'clear' });
    else {
      clear.dataset.confirm = 'yes';
      clear.textContent = '确认清空记录';
    }
  });
  function cancelClear() {
    delete clear.dataset.confirm;
    clear.textContent = '清空记录';
  }
  clear.addEventListener('blur', cancelClear);
  evidence.addEventListener('toggle', cancelClear);
  evidence.append(el('summary', '查看偏好证据'), counts, history, undo, clear);
  settings.append(memory, preference, evidence);
  const status = el('div', '', 'sc-note');
  status.setAttribute('role', 'status');
  const retry = button('重新读取', () => sync());
  settings.hidden = retry.hidden = true;
  body.append(scene, reason, el('div', '只选下一回合 · 成功后恢复自动', 'sc-note'), choices, settings, status, retry);
  root.append(summary, body);
  renderPlan();

  function renderSettings() {
    settings.hidden = !state;
    if (!state) return;
    toggle.checked = state.enabled;
    select.value = state.preferred;
    preference.hidden = !state.enabled;
    counts.textContent = styles.slice(1).map(id => `${names[id]} ${state.counts[id] || 0} 次`).join(' · ');
    history.replaceChildren(...state.history.map(entry => el('li', `第 ${entry.turn} 回合 · ${names[entry.style] || entry.style}`)));
    if (!state.history.length) history.append(el('li', '还没有选择记录'));
    toggle.disabled = select.disabled = busy;
    undo.disabled = busy || !state.history.length;
    clear.disabled = busy || (!state.history.length && !styles.some(id => state.counts[id] > 0));
    cancelClear();
  }

  async function sync(change) {
    if (busy) {
      if (!change) refreshPending = true;
      return;
    }
    const currentBranch = branch;
    busy = true;
    retry.hidden = true;
    status.textContent = change ? '正在保存…' : '正在读取偏好…';
    renderSettings();
    try {
      const response = await fetch('/api/story/style', change ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...change, scope: state.scope, expectedRev: state.rev }),
      } : { cache: 'no-store' });
      if (response.status === 409) throw new Error('conflict');
      const data = await response.json();
      if (!response.ok || !data?.ok || data.rev == null || !data.counts || !Array.isArray(data.history)) throw new Error();
      if (branch !== currentBranch) return;
      state = data;
      status.textContent = change ? '已保存' : '';
    } catch (error) {
      state = null;
      status.textContent = error.message === 'conflict' ? '偏好已更新，请重新读取后再操作。' : '暂时无法同步偏好，仍可选择下一回合。';
      retry.hidden = false;
    } finally {
      busy = false;
      renderSettings();
      if (refreshPending && root.open) sync();
      refreshPending = false;
    }
  }
  root.addEventListener('toggle', () => {
    cancelClear();
    if (root.open) sync();
  });
  function onTurn(event) {
    if (event.detail?.ok === false) return;
    if (event.type === 'p1:story-plan') plan = event.detail || {};
    once = 'auto';
    renderPlan();
    if (root.open) sync();
  }
  window.addEventListener('p1:story-plan', onTurn);
  window.addEventListener('p1:turn-success', onTurn);
  window.addEventListener('p1:branch-restored', () => {
    branch++;
    plan = {};
    state = null;
    renderSettings();
    onTurn({});
  });

  function mount() {
    const home = document.getElementById('rp-llm-model')?.closest('details');
    if (!home) return;
    // Studio moves only the lore editor to the stage drawer and restores it on exit.
    function place() {
      const lore = document.getElementById('rp-lore-editor')?.closest('[data-play-sec="lore"]');
      const anchor = lore || home;
      if (anchor.previousElementSibling !== root) anchor.before(root);
    }
    place();
    new MutationObserver(place).observe(home, { childList: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
