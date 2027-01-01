// Native ESM zero-dependency front door for one-sentence orchestration.
// One container (#intent-front-door), data-intent-state in idle|planned|applied|undone|error.
// Line length <= 140 cols.

export const INTENT_CONTAINER_ID = 'intent-front-door';
export const INTENT_STYLE_ID = 'p1-intent-front-door-style';
export const INTENT_STATES = Object.freeze(['idle', 'planned', 'applied', 'undone', 'error']);
const STATE_SET = new Set(INTENT_STATES);

export const INTENT_FRONT_DOOR_CSS = [
  '#intent-front-door {',
  '  background: var(--p1-color-surface, #1d222a);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '  border-radius: 10px;',
  '  padding: 12px;',
  '  margin: 12px 0;',
  '  box-sizing: border-box;',
  "  font: 13px/1.5 system-ui, 'Microsoft YaHei', sans-serif;",
  '}',
  '#intent-front-door .ifd-head {',
  '  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;',
  '  margin: 0 0 8px; font-weight: 600;',
  '  color: var(--p1-color-ink, #e8edf2);',
  '}',
  '#intent-front-door .ifd-row {',
  '  display: flex; gap: 8px; flex-wrap: wrap; align-items: center;',
  '  margin: 0 0 8px;',
  '}',
  '#intent-front-door .ifd-input {',
  '  flex: 1 1 240px; min-width: 180px; padding: 6px 10px; border-radius: 6px;',
  '  background: var(--p1-color-bg, #14171c);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '}',
  '#intent-front-door .ifd-btn {',
  '  padding: 6px 12px; border-radius: 6px; cursor: pointer;',
  '  background: var(--p1-color-surface-raised, #262d38);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '}',
  '#intent-front-door .ifd-btn--primary {',
  '  background: var(--p1-color-accent, #3b6ea5);',
  '  color: var(--p1-color-on-accent, #ffffff);',
  '  border-color: var(--p1-color-accent, #3b6ea5);',
  '}',
  '#intent-front-door .ifd-btn[disabled],',
  '#intent-front-door .ifd-btn--primary[disabled] {',
  '  background: var(--p1-color-surface-raised, #262d38);',
  '  color: var(--p1-color-ink-muted, #a9b4c0);',
  '  border-color: var(--p1-color-border, #343d4b);',
  '  cursor: not-allowed;',
  '}',
  '#intent-front-door .ifd-out {',
  '  padding: 8px 10px; border-radius: 8px;',
  '  background: var(--p1-color-bg, #14171c);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '  white-space: pre-wrap; overflow-wrap: anywhere;',
  '}',
  '#intent-front-door .ifd-meta {',
  '  color: var(--p1-color-ink-muted, #9aa5b4); font-size: 12px;',
  '}',
  '#intent-front-door[data-intent-state="error"] .ifd-out {',
  '  border-color: var(--p1-color-danger, #d96b6b);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '}',
  '#intent-front-door .ifd-steps {',
  '  margin: 6px 0 0; padding-left: 18px;',
  '  color: var(--p1-color-ink, #e8edf2);',
  '}',
].join('\n');

const STEP_LABELS = Object.freeze({
  coordinates: '坐标归档 (coordinates)',
  modes: '模式组合 (modes)',
  puppet: '木偶绑定 (puppet)',
});

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function setAttr(el, name, val) {
  if (!el) return;
  const str = String(val);
  if (typeof el.setAttribute === 'function') {
    el.setAttribute(name, str);
    return;
  }
  if (el.attributes && typeof el.attributes === 'object') {
    try {
      el.attributes[name] = str;
    } catch {
      // Ignore read-only attributes map.
    }
  }
}

export function ensureIntentStyles(doc = typeof document !== 'undefined' ? document : undefined) {
  if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') return false;
  if (doc.getElementById(INTENT_STYLE_ID)) return false;
  const mount = doc.head || doc.documentElement;
  if (!mount || (typeof mount.append !== 'function' && typeof mount.appendChild !== 'function')) return false;
  const style = doc.createElement('style');
  style.id = INTENT_STYLE_ID;
  style.textContent = INTENT_FRONT_DOOR_CSS;
  if (typeof mount.append === 'function') mount.append(style);
  else mount.appendChild(style);
  return true;
}

export function generateCommandId(now = Date.now(), rand = Math.random()) {
  const ts = Math.floor(Number.isFinite(now) ? now : 0).toString(36);
  const r = Math.floor((Number.isFinite(rand) ? Math.abs(rand) : 0) * 1679616).toString(36).padStart(4, '0');
  return `ui_${ts}_${r}`;
}

function formatIntentLine(intent) {
  if (!isPlain(intent)) return '主体：—｜用途：—｜时间：—｜动作：—';
  const subj = intent.subjectId || '未指定';
  const usage = intent.usage || '默认';
  const slot = intent.slot || '默认';
  const action = intent.action || 'compose';
  return `主体：${subj}｜用途：${usage}｜时间：${slot}｜动作：${action}`;
}

function summarizeStep(step, idx) {
  if (!isPlain(step)) return `步骤 ${idx + 1}：${String(step ?? '')}`;
  const key = String(step.step || step.id || `step_${idx + 1}`);
  const label = STEP_LABELS[key] || key;
  const status = step.ok === false ? '失败' : (step.replayed ? '复用' : (step.committed ? '已落盘' : '待执行'));
  const planId = step.planId ? ` · plan=${step.planId}` : '';
  const cmdId = step.commandId ? ` · cmd=${step.commandId}` : '';
  return `${label}：${status}${planId}${cmdId}`;
}

export function buildErrorMessage(payload, status = 0) {
  const code = isPlain(payload) ? String(payload.code || '') : '';
  if (isPlain(payload) && (payload.needsClarify === true || code === 'NEEDS_CLARIFY')) {
    const cands = Array.isArray(payload.candidates) && payload.candidates.length > 0
      ? `（候选：${payload.candidates.map((c) => c?.name || c?.id || '').filter(Boolean).join(' / ')}）`
      : '';
    return `指令不够明确，请补充具体主体后再试${cands}。`;
  }
  if (code === 'INVALID_TEXT') return '请输入一句有效指令后再预演。';
  if (code === 'NO_SUBJECTS') return '还没有可用主体，请先在人物/场景面板创建主体。';
  if (code === 'NO_ASSETS') return '还没有可用素材，请先上传图片。';
  if (code === 'SUBJECTS_FETCH_FAILED') return '无法读取主体列表，请检查服务是否在线，输入内容已保留。';
  if (code === 'ASSETS_FETCH_FAILED') return '无法读取素材列表，请检查服务是否在线，输入内容已保留。';
  if (code === 'INVALID_PIPELINE_INPUT') return '请求参数无效 (400)：缺少可用主体或素材，请先上传图片。';
  if (code === 'COMMAND_CONFLICT' || status === 409) return '发生命令冲突 (409)，请重新预演后再执行。';
  if (code === 'MODE_CYCLE_DETECTED') return '模式组合存在循环引用 (409)，请调整后再试。';
  if (code === 'RUN_NOT_FOUND') return '未找到可撤销的执行记录，可能已被撤销。';
  if (code === 'NETWORK_ERROR') return '网络请求失败，请检查服务是否在线，输入内容已保留。';
  if (code === 'INVALID_JSON') return '服务端返回了无法解析的数据，输入内容已保留。';
  if (status === 400) return `请求参数无效 (400)${code ? `：${code}` : ''}，请调整后重试。`;
  if (status >= 500) return `服务端异常 (${status})，请稍后重试。`;
  return `操作未完成${code ? `：${code}` : (status ? ` (HTTP ${status})` : '')}，输入内容已保留。`;
}

function normalizeState(raw) {
  return STATE_SET.has(raw) ? raw : 'idle';
}

function renderOutputHtml(payload) {
  const state = normalizeState(payload?.state);
  const message = escapeHtml(payload?.message || '输入一句话后点击「预演」，不会修改存档。');
  const intent = isPlain(payload?.intent) ? payload.intent : null;
  const steps = Array.isArray(payload?.steps) ? payload.steps : [];
  const parts = [`<div class="ifd-msg">${message}</div>`];
  if (intent) {
    parts.push(`<div class="ifd-meta">${escapeHtml(formatIntentLine(intent))}</div>`);
  }
  if (steps.length > 0) {
    const items = steps.map((s, i) => `<li>${escapeHtml(summarizeStep(s, i))}</li>`).join('');
    parts.push(`<ul class="ifd-steps">${items}</ul>`);
  }
  if (state === 'undone' && payload?.commandId) {
    parts.push(`<div class="ifd-meta">已撤销命令：${escapeHtml(payload.commandId)}</div>`);
  }
  return parts.join('');
}

function buildContainerMarkup(payload) {
  const state = normalizeState(payload?.state);
  const text = escapeHtml(payload?.text || '');
  const canApply = Boolean(payload?.plan) && state !== 'error';
  const canUndo = Boolean(payload?.lastCommandId) && state === 'applied';
  return [
    '<div class="ifd-head">',
    '<span>一句话编排</span>',
    `<span class="ifd-meta" data-ifd-state-label="1">${escapeHtml(state)}</span>`,
    '</div>',
    '<div class="ifd-row">',
    `<input class="ifd-input" type="text" data-ifd-input="1" value="${text}" `,
    'placeholder="例如：把温迪黄昏的立绘组合成木偶">',
    '<button type="button" class="ifd-btn" data-ifd-action="plan">预演</button>',
    `<button type="button" class="ifd-btn ifd-btn--primary" data-ifd-action="apply"${canApply ? '' : ' disabled'}>`,
    '确认执行</button>',
    `<button type="button" class="ifd-btn" data-ifd-action="undo"${canUndo ? '' : ' disabled'}>撤销</button>`,
    '</div>',
    `<div class="ifd-out" data-ifd-out="1">${renderOutputHtml(payload)}</div>`,
  ].join('');
}

export function renderInto(root, payload = {}) {
  if (!root) return null;
  ensureIntentStyles();
  const state = normalizeState(payload?.state);
  setAttr(root, 'data-intent-state', state);
  const outEl = typeof root.querySelector === 'function' ? root.querySelector('[data-ifd-out="1"]') : null;
  const labelEl = typeof root.querySelector === 'function' ? root.querySelector('[data-ifd-state-label="1"]') : null;
  const applyBtn = typeof root.querySelector === 'function' ? root.querySelector('[data-ifd-action="apply"]') : null;
  const undoBtn = typeof root.querySelector === 'function' ? root.querySelector('[data-ifd-action="undo"]') : null;
  if (outEl) {
    outEl.innerHTML = renderOutputHtml(payload);
    if (labelEl) labelEl.textContent = state;
    if (applyBtn) applyBtn.disabled = !(Boolean(payload?.plan) && state !== 'error');
    if (undoBtn) undoBtn.disabled = !(Boolean(payload?.lastCommandId) && state === 'applied');
    return { state, message: String(payload?.message || '') };
  }
  root.innerHTML = buildContainerMarkup(payload);
  return { state, message: String(payload?.message || '') };
}

async function getJson(fetchFn, url) {
  if (!fetchFn) return { ok: false, status: 0, payload: { ok: false, code: 'FETCH_UNAVAILABLE' } };
  let res;
  try {
    res = await fetchFn(url, { method: 'GET', cache: 'no-store' });
  } catch {
    return { ok: false, status: 0, payload: { ok: false, code: 'NETWORK_ERROR' } };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    return { ok: false, status: res?.status || 0, payload: { ok: false, code: 'INVALID_JSON' } };
  }
  return { ok: Boolean(res?.ok && data?.ok !== false), status: res?.status || 0, payload: data };
}

function normalizeSubjects(payload) {
  const out = [];
  const seen = new Set();
  const pushItem = (raw, fallbackKind = 'actor', fallbackId = '') => {
    if (!isPlain(raw)) return;
    const id = String(raw.id || fallbackId || '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      kind: String(raw.kind || fallbackKind || 'actor'),
      id,
      name: String(raw.name || id).trim(),
    });
  };
  if (Array.isArray(payload?.subjects)) {
    for (const s of payload.subjects) pushItem(s);
    return out;
  }
  if (isPlain(payload?.actors)) {
    for (const [id, actor] of Object.entries(payload.actors)) pushItem(actor, 'actor', id);
  }
  if (isPlain(payload?.scenes)) {
    for (const [id, scene] of Object.entries(payload.scenes)) pushItem(scene, 'scene', id);
  }
  return out;
}

function normalizeAssets(payload) {
  const list = Array.isArray(payload?.index) && payload.index.length > 0
    ? payload.index
    : (Array.isArray(payload?.referenced) && payload.referenced.length > 0
      ? payload.referenced
      : (Array.isArray(payload?.assets) ? payload.assets : []));
  const out = [];
  for (const a of list) {
    if (!isPlain(a)) continue;
    const assetId = String(a.assetId || a.id || '').trim();
    const url = String(a.url || '').trim();
    if (!assetId && !url) continue;
    out.push({
      assetId: assetId || url,
      url,
      filename: String(a.filename || url || assetId),
      mime: String(a.mime || ''),
    });
  }
  return out;
}

async function loadIntentContext(fetchFn, opts = {}) {
  const subjectsUrl = typeof opts.subjectsUrl === 'string' && opts.subjectsUrl ? opts.subjectsUrl : '/api/subjects';
  const assetsUrl = typeof opts.assetsUrl === 'string' && opts.assetsUrl ? opts.assetsUrl : '/api/assets/audit';
  const [subjRes, assetRes] = await Promise.all([
    getJson(fetchFn, subjectsUrl),
    getJson(fetchFn, assetsUrl),
  ]);
  if (!subjRes.ok) return { ok: false, code: 'SUBJECTS_FETCH_FAILED', status: subjRes.status };
  if (!assetRes.ok) return { ok: false, code: 'ASSETS_FETCH_FAILED', status: assetRes.status };
  const subjects = normalizeSubjects(subjRes.payload);
  if (subjects.length === 0) return { ok: false, code: 'NO_SUBJECTS', status: 0 };
  const assets = normalizeAssets(assetRes.payload);
  if (assets.length === 0) return { ok: false, code: 'NO_ASSETS', status: 0 };
  return { ok: true, subjects, assets };
}

async function postJson(fetchFn, url, body) {
  if (!fetchFn) return { ok: false, status: 0, payload: { ok: false, code: 'FETCH_UNAVAILABLE' } };
  let res;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, payload: { ok: false, code: 'NETWORK_ERROR' } };
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    return { ok: false, status: res?.status || 0, payload: { ok: false, code: 'INVALID_JSON' } };
  }
  return { ok: Boolean(res?.ok && data?.ok !== false), status: res?.status || 0, payload: data };
}

export function createIntentFrontDoor(root, opts = {}) {
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const makeCmdId = typeof opts.makeCommandId === 'function' ? opts.makeCommandId : () => generateCommandId();
  const state = {
    phase: 'idle',
    text: typeof opts.initialText === 'string' ? opts.initialText : '',
    plan: null,
    intent: null,
    steps: [],
    lastCommandId: '',
    message: '输入一句话后点击「预演」，不会修改存档。',
  };
  let lastContext = null;

  function readInputText() {
    if (root && typeof root.querySelector === 'function') {
      const input = root.querySelector('[data-ifd-input="1"]');
      if (input && typeof input.value === 'string') {
        state.text = input.value;
      }
    }
    return state.text;
  }

  function paint() {
    return renderInto(root, {
      state: state.phase,
      text: state.text,
      plan: state.plan,
      intent: state.intent,
      steps: state.steps,
      lastCommandId: state.lastCommandId,
      commandId: state.lastCommandId,
      message: state.message,
    });
  }

  function failWith(payload, status) {
    state.phase = 'error';
    state.message = buildErrorMessage(payload, status);
    paint();
    return { ok: false, state: state.phase, message: state.message, payload };
  }

  async function plan(overrideText) {
    const text = typeof overrideText === 'string' ? overrideText : readInputText();
    state.text = text;
    if (!text || !text.trim()) {
      return failWith({ ok: false, code: 'INVALID_TEXT' }, 400);
    }
    const ctx = await loadIntentContext(fetchFn, opts);
    if (!ctx.ok) {
      return failWith({ ok: false, code: ctx.code }, ctx.status);
    }
    lastContext = { subjects: ctx.subjects, assets: ctx.assets };
    const res = await postJson(fetchFn, '/api/subject/intent/plan', {
      text: text.trim(),
      subjects: ctx.subjects,
      assets: ctx.assets,
    });
    if (!res.ok) return failWith(res.payload, res.status);
    state.phase = 'planned';
    state.plan = res.payload?.plan || null;
    state.intent = res.payload?.intent || state.plan?.intent || null;
    state.steps = Array.isArray(res.payload?.steps) ? res.payload.steps : [];
    state.message = `预演完成（plan=${res.payload?.planId || state.plan?.planId || '—'}），尚未写入存档。`;
    paint();
    return { ok: true, state: state.phase, intent: state.intent, steps: state.steps, plan: state.plan };
  }

  async function apply() {
    if (!state.plan) {
      return failWith({ ok: false, code: 'INVALID_PLAN' }, 400);
    }
    readInputText();
    let ctx = lastContext;
    if (!ctx) {
      const loaded = await loadIntentContext(fetchFn, opts);
      if (!loaded.ok) return failWith({ ok: false, code: loaded.code }, loaded.status);
      ctx = { subjects: loaded.subjects, assets: loaded.assets };
      lastContext = ctx;
    }
    const commandId = makeCmdId();
    const res = await postJson(fetchFn, '/api/subject/intent/apply', {
      commandId,
      plan: state.plan,
      subjects: ctx.subjects,
      assets: ctx.assets,
    });
    if (!res.ok) return failWith(res.payload, res.status);
    state.phase = 'applied';
    state.lastCommandId = res.payload?.receipt?.commandId || commandId;
    state.intent = res.payload?.receipt?.intent || state.intent;
    state.steps = Array.isArray(res.payload?.receipt?.steps) ? res.payload.receipt.steps : state.steps;
    state.message = res.payload?.replayed
      ? `命令已幂等复用（${state.lastCommandId}）。`
      : `已执行落盘（${state.lastCommandId}），三步回执如下。`;
    paint();
    return { ok: true, state: state.phase, commandId: state.lastCommandId, receipt: res.payload?.receipt || null };
  }

  async function undo() {
    const commandId = state.lastCommandId;
    if (!commandId) {
      return failWith({ ok: false, code: 'RUN_NOT_FOUND' }, 400);
    }
    readInputText();
    const res = await postJson(fetchFn, '/api/subject/intent/undo', { commandId });
    if (!res.ok) return failWith(res.payload, res.status);
    state.phase = 'undone';
    state.steps = [];
    state.message = `已撤销本次执行（${commandId}）。`;
    paint();
    return { ok: true, state: state.phase, commandId, receipt: res.payload?.receipt || null };
  }

  if (root) {
    paint();
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('click', (ev) => {
        const btn = ev?.target?.closest?.('[data-ifd-action]');
        if (!btn) return;
        const action = typeof btn.getAttribute === 'function' ? btn.getAttribute('data-ifd-action') : '';
        if (action === 'plan') void plan();
        else if (action === 'apply') void apply();
        else if (action === 'undo') void undo();
      });
    }
  }

  return {
    containerId: INTENT_CONTAINER_ID,
    plan,
    apply,
    undo,
    renderInto,
    getState: () => ({ ...state, steps: [...state.steps] }),
  };
}

let autoMounted = false;

export function mountIntentFrontDoor(doc = typeof document !== 'undefined' ? document : undefined, opts = {}) {
  if (!doc || typeof doc.getElementById !== 'function') return null;
  const root = doc.getElementById(INTENT_CONTAINER_ID);
  if (!root) return null;
  if (autoMounted && opts.force !== true) return null;
  autoMounted = true;
  ensureIntentStyles(doc);
  return createIntentFrontDoor(root, opts);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => mountIntentFrontDoor(document), { once: true });
  } else {
    mountIntentFrontDoor(document);
  }
}
