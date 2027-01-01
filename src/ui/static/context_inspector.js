// Single unified in-place context inspector component (native ESM, zero framework).
// One container id (#ctx-inspector), one renderer, four entry sources via [data-inspector-entry].
// Line length <= 140 cols.

export const INSPECTOR_CONTAINER_ID = 'ctx-inspector';
export const INSPECTOR_STYLE_ID = 'p1-ctx-inspector-style';
export const INSPECTOR_SOURCES = Object.freeze(['starmap', 'subject', 'asset', 'track']);
const SOURCE_SET = new Set(INSPECTOR_SOURCES);
const INTERACTIVE_CONTROL_SELECTOR = 'button, input, select, textarea, option, label, a, summary, details';

export const INSPECTOR_CSS = [
  '#ctx-inspector {',
  '  background: var(--p1-color-surface, #1d222a);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '  border-radius: 10px;',
  '  padding: 12px;',
  '  margin: 12px 0;',
  '  box-sizing: border-box;',
  "  font: 13px/1.5 system-ui, 'Microsoft YaHei', sans-serif;",
  '}',
  '#ctx-inspector[hidden] { display: none; }',
  '#ctx-inspector .ctx-inspector-head {',
  '  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;',
  '  margin: 0 0 10px; padding: 8px 10px;',
  '  background: var(--p1-color-surface-raised, #262d38);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '  border-radius: 8px;',
  '}',
  '#ctx-inspector .ctx-inspector-head h3 {',
  '  margin: 0; font-size: 14px; color: var(--p1-color-ink, #e8edf2);',
  '}',
  '#ctx-inspector .ctx-inspector-head span {',
  '  font-size: 12px; color: var(--p1-color-ink-muted, #9aa5b4);',
  '}',
  '#ctx-inspector .ctx-inspector-head button {',
  '  margin-left: auto; padding: 4px 10px; border-radius: 6px; cursor: pointer;',
  '  background: var(--p1-color-bg, #14171c);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '}',
  '#ctx-inspector .ctx-inspector-body {',
  '  display: flex; flex-direction: column; gap: 8px;',
  '  color: var(--p1-color-ink, #e8edf2);',
  '}',
  '#ctx-inspector .ctx-inspector-body section {',
  '  padding: 8px 10px; border-radius: 8px;',
  '  background: var(--p1-color-bg, #14171c);',
  '  color: var(--p1-color-ink, #e8edf2);',
  '  border: 1px solid var(--p1-color-border, #343d4b);',
  '}',
  '#ctx-inspector .ctx-inspector-body h4 {',
  '  margin: 0 0 6px; font-size: 12px; font-weight: 600;',
  '  color: var(--p1-color-accent, #6c9bd2);',
  '}',
  '#ctx-inspector .ctx-inspector-body ul {',
  '  margin: 0; padding-left: 18px; color: var(--p1-color-ink, #e8edf2);',
  '}',
  '#ctx-inspector .ctx-inspector-body li {',
  '  color: var(--p1-color-ink, #e8edf2); line-height: 1.5; overflow-wrap: anywhere;',
  '}',
  '#ctx-inspector .ctx-inspector-empty,',
  '#ctx-inspector .ctx-inspector-sec-empty,',
  '#ctx-inspector[data-empty="1"] {',
  '  color: var(--p1-color-ink-muted, #9aa5b4);',
  '  background: var(--p1-color-surface, #1d222a);',
  '}',
].join('\n');

export function ensureInspectorStyles(doc = typeof document !== 'undefined' ? document : undefined) {
  if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') return false;
  if (doc.getElementById(INSPECTOR_STYLE_ID)) return false;
  const mount = doc.head || doc.documentElement;
  if (!mount || (typeof mount.append !== 'function' && typeof mount.appendChild !== 'function')) return false;
  const style = doc.createElement('style');
  style.id = INSPECTOR_STYLE_ID;
  style.textContent = INSPECTOR_CSS;
  if (typeof mount.append === 'function') mount.append(style);
  else mount.appendChild(style);
  return true;
}

const state = {
  open: false,
  source: '',
  selectedSubject: null,
  playhead: null,
  focus: null,
  returnTo: null,
  lastPayload: null,
  error: null,
};

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isSafeLocalPath(v) {
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') && !/[\r\n]/.test(v);
}

function summarizeItem(item) {
  if (!isPlain(item)) return String(item ?? '');
  if (typeof item.label === 'string' && item.value !== undefined) {
    const v = typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
    return `${item.label}: ${v}`;
  }
  if (item.assetId) {
    const slot = item.time?.slot ? ` · ${item.time.slot}` : '';
    return `${item.filename || item.assetId} (${item.usageLabel || item.usage}${slot})`;
  }
  if (item.kind === 'mode_layer') {
    return `${item.modeId ? `${item.modeId} / ` : ''}${item.ref || item.layer}`;
  }
  if (item.kind === 'relation') {
    const v = typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
    return `${item.targetId}: ${v}`;
  }
  if (item.value !== undefined) {
    return typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
  }
  return JSON.stringify(item);
}

export function buildInspectorViewModel(payload) {
  if (!isPlain(payload) || payload.ok === false || payload.open !== true || !payload.subject?.id) {
    const source = isPlain(payload) && SOURCE_SET.has(payload.source) ? payload.source : '';
    const message = payload && payload.ok === false
      ? `检视器不可用：${String(payload.code || payload.reason || 'ERROR')}`
      : '未选择主体，暂不显示任何数据';
    return {
      open: false,
      empty: true,
      source,
      subjectId: '',
      subjectKind: '',
      title: '统一检视器',
      subtitle: '',
      message,
      sections: [],
      missing: [],
      returnTo: isPlain(payload) && typeof payload.returnTo === 'string' ? payload.returnTo : null,
      focus: isPlain(payload) && payload.focus !== undefined ? payload.focus : null,
      playhead: isPlain(payload) && payload.playhead !== undefined ? payload.playhead : null,
    };
  }
  const sections = (Array.isArray(payload.sections) ? payload.sections : []).map((sec) => {
    const items = Array.isArray(sec?.items) ? sec.items : [];
    return {
      id: String(sec?.id || ''),
      label: String(sec?.label || sec?.id || ''),
      empty: items.length === 0,
      count: items.length,
      rows: items.map((it) => summarizeItem(it)),
    };
  });
  return {
    open: true,
    empty: false,
    source: SOURCE_SET.has(payload.source) ? payload.source : '',
    subjectId: String(payload.subject.id),
    subjectKind: String(payload.subject.kind || ''),
    title: String(payload.subject.name || payload.subject.id),
    subtitle: `${payload.subject.kind || 'subject'} · ${payload.subject.id}`,
    message: '',
    sections,
    missing: Array.isArray(payload.missing) ? [...payload.missing] : [],
    returnTo: typeof payload.returnTo === 'string' ? payload.returnTo : null,
    focus: payload.focus === undefined ? null : payload.focus,
    playhead: payload.playhead === undefined ? null : payload.playhead,
  };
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
      // Ignore read-only NamedNodeMap / attributes in real DOM environments.
    }
  }
}

function buildMarkup(vm) {
  if (!vm.open || vm.empty) {
    const msg = escapeHtml(vm.message || '未选择主体，暂不显示任何数据');
    return `<div class="ctx-inspector-empty" data-empty="1"><p>${msg}</p></div>`;
  }
  const secHtml = vm.sections.map((sec) => {
    const body = sec.empty
      ? '<p class="ctx-inspector-sec-empty">暂无数据</p>'
      : `<ul>${sec.rows.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`;
    return `<section data-section="${escapeHtml(sec.id)}"><h4>${escapeHtml(sec.label)} (${sec.count})</h4>${body}</section>`;
  }).join('');
  return [
    '<header class="ctx-inspector-head">',
    `<h3>${escapeHtml(vm.title)}</h3>`,
    `<span>${escapeHtml(vm.subtitle)}</span>`,
    '<button type="button" data-inspector-close="1">关闭</button>',
    '</header>',
    `<div class="ctx-inspector-body">${secHtml}</div>`,
  ].join('');
}

export function renderInspectorInto(root, payload) {
  if (!root) return null;
  ensureInspectorStyles();
  const vm = buildInspectorViewModel(payload);
  setAttr(root, 'data-source', vm.source || '');
  setAttr(root, 'data-subject-id', vm.open ? vm.subjectId : '');
  setAttr(root, 'data-empty', vm.empty ? '1' : '0');
  if ('hidden' in root) root.hidden = false;
  const html = buildMarkup(vm);
  if (typeof root.replaceChildren === 'function' && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    root.replaceChildren();
    const wrap = document.createElement('div');
    wrap.innerHTML = html;
    root.append(wrap);
  } else {
    root.innerHTML = html;
  }
  if (!vm.open || vm.empty) {
    root.textContent = vm.message || '未选择主体，暂不显示任何数据';
  }
  return vm;
}

function getContainer() {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null;
  return document.getElementById(INSPECTOR_CONTAINER_ID);
}

function buildQuery(context = {}) {
  const params = new URLSearchParams();
  if (context.subjectId) params.set('subjectId', String(context.subjectId));
  if (context.subjectKind) params.set('subjectKind', String(context.subjectKind));
  if (context.source) params.set('source', String(context.source));
  if (context.returnTo) params.set('returnTo', String(context.returnTo));
  if (context.focus !== undefined && context.focus !== null) params.set('focus', String(context.focus));
  if (context.playhead !== undefined && context.playhead !== null) params.set('playhead', String(context.playhead));
  return params.toString();
}

export function getInspectorState() {
  return {
    open: state.open,
    source: state.source,
    selectedSubject: state.selectedSubject ? { ...state.selectedSubject } : null,
    playhead: state.playhead,
    focus: state.focus,
    returnTo: state.returnTo,
    error: state.error,
  };
}

export function closeInspector(opts = {}) {
  const ret = opts.returnTo !== undefined ? opts.returnTo : state.returnTo;
  const focus = opts.focus !== undefined ? opts.focus : state.focus;
  const playhead = opts.playhead !== undefined ? opts.playhead : state.playhead;
  state.open = false;
  state.returnTo = ret ?? null;
  state.focus = focus ?? null;
  state.playhead = playhead ?? null;
  const root = opts.root || getContainer();
  if (root) {
    setAttr(root, 'data-empty', '1');
    if ('hidden' in root) root.hidden = true;
  }
  const hist = opts.history || (typeof history !== 'undefined' ? history : null);
  if (hist && typeof hist.replaceState === 'function' && isSafeLocalPath(ret)) {
    try {
      hist.replaceState({ inspectorClosed: true, focus: state.focus, playhead: state.playhead }, '', ret);
    } catch {
      // Ignore history errors in restricted frames.
    }
  }
  return getInspectorState();
}

export async function openInspector(context = {}, opts = {}) {
  const ctx = isPlain(context) ? context : {};
  const source = typeof ctx.source === 'string' ? ctx.source.trim() : '';
  const root = opts.root || getContainer();
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const currentUrl = typeof location !== 'undefined' ? `${location.pathname || '/'}${location.search || ''}` : null;
  const returnTo = ctx.returnTo !== undefined ? ctx.returnTo : (state.returnTo || currentUrl);
  state.source = SOURCE_SET.has(source) ? source : '';
  state.returnTo = returnTo ?? null;
  if (ctx.focus !== undefined) state.focus = ctx.focus;
  if (ctx.playhead !== undefined) state.playhead = ctx.playhead;
  state.error = null;
  if (!fetchFn) {
    state.open = false;
    state.selectedSubject = null;
    state.error = 'FETCH_UNAVAILABLE';
    const fail = { ok: false, code: 'FETCH_UNAVAILABLE', source, returnTo: state.returnTo, focus: state.focus, playhead: state.playhead };
    state.lastPayload = fail;
    renderInspectorInto(root, fail);
    return fail;
  }
  let res;
  try {
    res = await fetchFn(`/api/subject/inspector?${buildQuery({ ...ctx, returnTo: state.returnTo })}`);
  } catch {
    state.open = false;
    state.selectedSubject = null;
    state.error = 'NETWORK_ERROR';
    const fail = { ok: false, code: 'NETWORK_ERROR', source, returnTo: state.returnTo, focus: state.focus, playhead: state.playhead };
    state.lastPayload = fail;
    renderInspectorInto(root, fail);
    return fail;
  }
  if (!res || !res.ok) {
    const status = res ? res.status : 0;
    state.open = false;
    state.selectedSubject = null;
    state.error = `HTTP_${status}`;
    const fail = { ok: false, code: `HTTP_${status}`, source, returnTo: state.returnTo, focus: state.focus, playhead: state.playhead };
    state.lastPayload = fail;
    renderInspectorInto(root, fail);
    return fail;
  }
  let payload;
  try {
    payload = await res.json();
  } catch {
    state.open = false;
    state.selectedSubject = null;
    state.error = 'INVALID_JSON';
    const fail = { ok: false, code: 'INVALID_JSON', source, returnTo: state.returnTo, focus: state.focus, playhead: state.playhead };
    state.lastPayload = fail;
    renderInspectorInto(root, fail);
    return fail;
  }
  state.lastPayload = payload;
  if (payload?.open && payload?.subject?.id) {
    state.open = true;
    state.selectedSubject = { kind: payload.subject.kind, id: payload.subject.id };
  } else {
    state.open = false;
    state.selectedSubject = null;
  }
  if (payload?.returnTo !== undefined) state.returnTo = payload.returnTo;
  if (payload?.focus !== undefined) state.focus = payload.focus;
  if (payload?.playhead !== undefined) state.playhead = payload.playhead;
  renderInspectorInto(root, payload);
  return payload;
}

export function wireInspectorEntries(root, opts = {}) {
  const target = root || (typeof document !== 'undefined' ? document : null);
  if (!target || typeof target.addEventListener !== 'function') return () => {};
  const openFn = opts.openImpl || openInspector;
  const closeFn = opts.closeImpl || closeInspector;
  const handler = (ev) => {
    const closeBtn = ev?.target?.closest?.('[data-inspector-close]');
    if (closeBtn) {
      closeFn();
      return;
    }
    if (ev?.target?.closest?.(INTERACTIVE_CONTROL_SELECTOR)) return;
    const entry = ev?.target?.closest?.('[data-inspector-entry]');
    if (!entry) return;
    const ds = entry.dataset || {};
    const source = ds.source || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-source') : '') || '';
    if (!SOURCE_SET.has(source)) return;
    let subjectId = ds.subjectId || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-subject-id') : '') || '';
    if (!subjectId && typeof window !== 'undefined' && typeof window.p1ActiveSubjectId === 'function') {
      const fallback = window.p1ActiveSubjectId();
      subjectId = fallback ? String(fallback) : '';
      if (subjectId) setAttr(entry, 'data-subject-id', subjectId);
    }
    const subjectKind = ds.subjectKind || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-subject-kind') : '') || '';
    const focus = ds.focus || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-focus') : '') || null;
    const playhead = ds.playhead || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-playhead') : '') || null;
    const returnTo = ds.returnTo || (typeof entry.getAttribute === 'function' ? entry.getAttribute('data-return-to') : '') || undefined;
    openFn({ source, subjectId, subjectKind, focus, playhead, returnTo });
  };
  target.addEventListener('click', handler);
  return () => {
    if (typeof target.removeEventListener === 'function') target.removeEventListener('click', handler);
  };
}

export function createContextInspector(opts = {}) {
  return {
    containerId: INSPECTOR_CONTAINER_ID,
    open: (ctx) => openInspector(ctx, opts),
    close: (closeOpts) => closeInspector({ ...opts, ...closeOpts }),
    getState: getInspectorState,
    renderInto: renderInspectorInto,
    wireEntries: (root) => wireInspectorEntries(root, opts),
  };
}

let autoWired = false;
let domReadyBound = false;

function attachAutoWire(doc) {
  if (autoWired || !doc || typeof doc.addEventListener !== 'function') return false;
  autoWired = true;
  ensureInspectorStyles(doc);
  wireInspectorEntries(doc);
  return true;
}

export function autoWireInspector(doc = typeof document !== 'undefined' ? document : undefined) {
  if (!doc || typeof doc.addEventListener !== 'function') return false;
  if (autoWired) return false;
  if (doc.readyState === 'loading') {
    if (!domReadyBound) {
      domReadyBound = true;
      doc.addEventListener('DOMContentLoaded', () => {
        attachAutoWire(doc);
      }, { once: true });
    }
    return false;
  }
  return attachAutoWire(doc);
}

autoWireInspector();
