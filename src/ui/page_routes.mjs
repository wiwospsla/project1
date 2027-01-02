// Route handler for the 8 dedicated page routes, dynamic /oc/:id, and legacy alias redirects.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LEGACY_ROUTE_ALIASES, PAGE_SCOPES, serializePageScope } from './page_scope.mjs';

const WORKBENCH_INJECT =
  '<link rel="stylesheet" href="./subject_panel.css">'
  + '<script type="module" src="./subject_panel.js"></script>'
  + '<link rel="stylesheet" href="./story_compass.css">'
  + '<script type="module" src="./story_compass.js"></script>'
  + '<link rel="stylesheet" href="./art_assist.css">'
  + '<script type="module" src="./art_assist.js"></script>'
  + '<link rel="stylesheet" href="./production_assistant.css">'
  + '<script type="module" src="./production_assistant.js"></script>'
  + '<link rel="stylesheet" href="./oc_gallery.css">'
  + '<link rel="stylesheet" href="./style_pack_panel.css">'
  + '<script type="module" src="./oc_gallery.js"></script>';

const OC_ID_PREFIX = '/oc/';
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isSafeLocalRedirect(value) {
  return typeof value === 'string'
    && value.startsWith('/')
    && !value.startsWith('//')
    && !value.startsWith('/\\')
    && !/[\r\n]/.test(value);
}

export function decodeOcRouteId(rawSegment) {
  if (typeof rawSegment !== 'string' || !rawSegment) return null;
  if (rawSegment.includes('/') || rawSegment.includes('\\')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (!decoded || decoded === '.' || decoded === '..') return null;
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  if (!SAFE_ID_RE.test(decoded)) return null;
  return decoded;
}

export function renderWorkbenchHtml(staticDir, filename, scope = null) {
  const filePath = resolve(staticDir, filename);
  let html = readFileSync(filePath, 'utf8').replace('<!-- P1_SUBJECT_PANEL -->', WORKBENCH_INJECT);
  if (scope) {
    const scopeTag = `<script>window.__P1_PAGE_SCOPE__=${serializePageScope(scope)};</script>`;
    const safeTitle = String(scope.title || '').replace(/[<>&]/g, '');
    if (safeTitle) html = html.replace(/<title>[^<]*<\/title>/, `<title>${safeTitle}</title>`);
    html = html.replace('</head>', `${scopeTag}\n</head>`);
  }
  return html;
}

function sendHtml(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(body);
  return true;
}

function sendRedirect(response, location) {
  response.writeHead(302, { Location: location });
  response.end();
  return true;
}

function sendBadRequest(response, code) {
  response.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ ok: false, code }));
  return true;
}

export function handlePageRoute({ method, pathname, rawPath, searchParams, response, staticDir }) {
  if (method !== 'GET') return false;

  if (LEGACY_ROUTE_ALIASES.has(pathname)) {
    const target = LEGACY_ROUTE_ALIASES.get(pathname);
    const next = new URLSearchParams(searchParams);
    const rawReturnTo = next.get('returnTo') || '';
    if (rawReturnTo && !isSafeLocalRedirect(rawReturnTo)) next.delete('returnTo');
    const qs = next.toString();
    return sendRedirect(response, qs ? `${target}?${qs}` : target);
  }

  const rawCheck = typeof rawPath === 'string' ? rawPath : pathname;
  if (rawCheck.startsWith(OC_ID_PREFIX)) {
    const rawSeg = rawCheck.slice(OC_ID_PREFIX.length);
    if (!rawSeg || rawSeg.includes('/') || rawSeg.includes('\\')) {
      return sendBadRequest(response, 'INVALID_OC_ID');
    }
    const ocId = decodeOcRouteId(rawSeg);
    if (!ocId) return sendBadRequest(response, 'INVALID_OC_ID');
    const scope = { ...PAGE_SCOPES['/oc/:id'], ocId };
    const html = readFileSync(resolve(staticDir, scope.shellFile), 'utf8')
      .replace('</head>', `<script>window.__P1_PAGE_SCOPE__=${serializePageScope(scope)};</script>\n</head>`);
    return sendHtml(response, 200, html);
  }

  const scope = Object.hasOwn(PAGE_SCOPES, pathname) ? PAGE_SCOPES[pathname] : null;
  if (!scope) return false;

  if (scope.mode === 'workbench_scope') {
    const html = renderWorkbenchHtml(staticDir, 'mondstadt_rpg.html', scope);
    return sendHtml(response, 200, html);
  }

  if (scope.mode === 'shell' && scope.shellFile) {
    const html = readFileSync(resolve(staticDir, scope.shellFile), 'utf8');
    return sendHtml(response, 200, html);
  }

  return false;
}
