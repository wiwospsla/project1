// Client-side design token injector for P1 StylePacks (browser native ESM, zero deps).
// Fetches /api/style/tokens?format=css and injects/replaces <style id="p1-style-tokens">.
// Line length <= 140 cols.

export const STYLE_TOKENS_STYLE_ID = 'p1-style-tokens';

function removeStyleNode(node) {
  if (!node) return false;
  if (typeof node.remove === 'function') {
    node.remove();
    return true;
  }
  if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
    node.parentNode.removeChild(node);
    return true;
  }
  return false;
}

function isSafeCssBlock(cssText) {
  if (typeof cssText !== 'string') return false;
  const trimmed = cssText.trim();
  if (!trimmed) return false;
  if (!trimmed.includes('{') || !trimmed.includes('}')) return false;
  if (/<\/?style\b/i.test(trimmed)) return false;
  return true;
}

export function applyStyleTokensCss(cssText, opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const id = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : STYLE_TOKENS_STYLE_ID;
  if (!doc || typeof doc.getElementById !== 'function') {
    return { ok: false, applied: false, removed: false, id, reason: 'NO_DOCUMENT' };
  }
  const existing = doc.getElementById(id);
  if (!isSafeCssBlock(cssText)) {
    const removed = removeStyleNode(existing);
    return { ok: false, applied: false, removed, id, reason: 'EMPTY_OR_INVALID_CSS' };
  }
  const text = cssText.trim();
  if (existing) {
    existing.textContent = text;
    return { ok: true, applied: true, replaced: true, id };
  }
  if (typeof doc.createElement !== 'function') {
    return { ok: false, applied: false, removed: false, id, reason: 'CREATE_ELEMENT_UNAVAILABLE' };
  }
  const style = doc.createElement('style');
  style.id = id;
  if (typeof style.setAttribute === 'function') {
    style.setAttribute('data-p1-style-tokens', '1');
  }
  style.textContent = text;
  const mount = doc.head || doc.documentElement;
  if (!mount || typeof mount.append !== 'function') {
    if (mount && typeof mount.appendChild === 'function') {
      mount.appendChild(style);
      return { ok: true, applied: true, replaced: false, id };
    }
    return { ok: false, applied: false, removed: false, id, reason: 'HEAD_UNAVAILABLE' };
  }
  mount.append(style);
  return { ok: true, applied: true, replaced: false, id };
}

function buildTokensUrl(opts = {}) {
  const params = new URLSearchParams();
  params.set('format', 'css');
  let search = '';
  if (typeof location !== 'undefined' && typeof location.search === 'string') {
    search = location.search;
  }
  const pageParams = search ? new URLSearchParams(search) : null;
  const projectId = typeof opts.projectId === 'string' && opts.projectId.trim()
    ? opts.projectId.trim()
    : (pageParams?.get('projectId')?.trim() || '');
  const scopeId = typeof opts.scopeId === 'string' && opts.scopeId.trim()
    ? opts.scopeId.trim()
    : (pageParams?.get('scopeId')?.trim() || '');
  const scope = typeof opts.scope === 'string' && opts.scope.trim()
    ? opts.scope.trim()
    : (pageParams?.get('scope')?.trim() || '');
  if (projectId) params.set('projectId', projectId);
  if (scopeId) params.set('scopeId', scopeId);
  else if (scope) params.set('scope', scope);
  return `/api/style/tokens?${params.toString()}`;
}

export async function refreshStyleTokens(opts = {}) {
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) {
    return { ok: false, code: 'FETCH_UNAVAILABLE' };
  }
  const url = buildTokensUrl(opts);
  let res;
  try {
    res = await fetchFn(url);
  } catch {
    return { ok: false, code: 'NETWORK_ERROR' };
  }
  if (!res || !res.ok) {
    const status = res && typeof res.status === 'number' ? res.status : 0;
    return { ok: false, code: `HTTP_${status}` };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, code: 'INVALID_JSON' };
  }
  if (!data || data.ok === false || typeof data.css !== 'string') {
    return { ok: false, code: data?.code || 'INVALID_PAYLOAD' };
  }
  const applied = applyStyleTokensCss(data.css, { doc: opts.doc, id: opts.id });
  if (!applied.ok) {
    return { ok: false, code: applied.reason || 'APPLY_FAILED' };
  }
  return {
    ok: true,
    source: data.source || '',
    hash: data.hash || '',
    storageKey: data.storageKey || '',
    id: applied.id,
  };
}

let autoRefreshInFlight = null;
let autoRefreshApplied = false;
let domConfirmBound = false;
let loadConfirmBound = false;

function hasStyleTokensNode(doc = typeof document !== 'undefined' ? document : null, id = STYLE_TOKENS_STYLE_ID) {
  return Boolean(doc && typeof doc.getElementById === 'function' && doc.getElementById(id));
}

function triggerAutoRefresh(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const id = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : STYLE_TOKENS_STYLE_ID;
  if (!doc || !fetchFn) return false;
  if (autoRefreshApplied && hasStyleTokensNode(doc, id)) return false;
  if (autoRefreshInFlight) return false;
  autoRefreshInFlight = refreshStyleTokens(opts)
    .then((res) => {
      if (res && res.ok) autoRefreshApplied = true;
      return res;
    })
    .catch(() => ({ ok: false, code: 'AUTO_REFRESH_ERROR' }))
    .finally(() => {
      autoRefreshInFlight = null;
    });
  return true;
}

function bindAutoRefreshRetries(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const win = opts.win || (typeof window !== 'undefined' ? window : null);
  const id = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : STYLE_TOKENS_STYLE_ID;
  if (!doc) return;
  if (!domConfirmBound && typeof doc.addEventListener === 'function' && doc.readyState === 'loading') {
    domConfirmBound = true;
    doc.addEventListener('DOMContentLoaded', () => {
      try {
        if (!hasStyleTokensNode(doc, id)) triggerAutoRefresh(opts);
      } catch {
        // Keep existing styles and avoid throwing during DOMContentLoaded retry.
      }
    }, { once: true });
  }
  if (!loadConfirmBound && win && typeof win.addEventListener === 'function' && doc.readyState !== 'complete') {
    loadConfirmBound = true;
    win.addEventListener('load', () => {
      try {
        if (!hasStyleTokensNode(doc, id)) triggerAutoRefresh(opts);
      } catch {
        // Keep existing styles and avoid throwing during window load retry.
      }
    }, { once: true });
  }
}

export function autoRefreshStyleTokens(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const fetchFn = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doc || !fetchFn) return false;
  let started = false;
  try {
    started = triggerAutoRefresh(opts);
  } catch {
    started = false;
  }
  bindAutoRefreshRetries(opts);
  return started;
}

autoRefreshStyleTokens();
