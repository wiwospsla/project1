import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PAGE_SCOPES, WORKSPACE_ROUTES, LEGACY_ROUTE_ALIASES, getPageScope } from '../src/ui/page_scope.mjs';
import { decodeOcRouteId, handlePageRoute, isSafeLocalRedirect, renderWorkbenchHtml } from '../src/ui/page_routes.mjs';
import { STATIC_ASSETS } from '../src/ui/static_whitelist.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const STATIC = resolve(ROOT, 'src/ui/static');

const NEW_EIGHT = ['/world', '/story-map', '/life', '/assets', '/style', '/assistant', '/publish', '/oc/:id'];
const ALL_TWELVE = [
  '/', '/oc-gallery', '/world', '/story-map', '/director', '/director/puppet',
  '/life', '/assets', '/style', '/assistant', '/publish', '/oc/:id',
];

function createMockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    ended: false,
    writeHead(status, headers = {}) {
      this.status = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body = String(chunk);
      this.ended = true;
    },
  };
}

function invoke(method, urlStr) {
  const parsed = new URL(urlStr, 'http://127.0.0.1');
  const rawPath = urlStr.split(/[?#]/, 1)[0];
  const response = createMockRes();
  const handled = handlePageRoute({
    method,
    pathname: parsed.pathname,
    rawPath,
    searchParams: parsed.searchParams,
    response,
    staticDir: STATIC,
  });
  return { handled, response };
}

test('PAGE_SCOPES defines all 8 new routes with frozen metadata', () => {
  assert.equal(Object.isFrozen(PAGE_SCOPES), true);
  assert.deepEqual(Object.keys(PAGE_SCOPES), NEW_EIGHT);
  assert.deepEqual(WORKSPACE_ROUTES, ALL_TWELVE);
  const expectedLegacy = {
    '/world': '/?studioCat=world_sim',
    '/story-map': '/?studioCat=story_process',
    '/life': '/?studioCat=actors',
    '/assets': '/?studioCat=assets_audit',
    '/style': '/?studioCat=style',
    '/assistant': '/?studioCat=assets_audit',
    '/publish': '/?studioCat=assets_audit',
    '/oc/:id': '/oc-gallery',
  };
  for (const route of NEW_EIGHT) {
    const scope = getPageScope(route);
    assert.ok(scope, `missing scope for ${route}`);
    assert.equal(Object.isFrozen(scope), true);
    assert.ok(scope.cat && scope.title && scope.legacyQuery);
    assert.equal(scope.legacyQuery, expectedLegacy[route], `unexpected legacyQuery for ${route}`);
    assert.ok(scope.nextHref && scope.nextLabel);
  }
  assert.equal(getPageScope('/unknown'), null);
});

test('STATIC_ASSETS exposes dedicated page routes and shell assets', () => {
  for (const key of ['/world', '/story-map', '/life', '/assets', '/style', '/assistant', '/publish']) {
    assert.equal(STATIC_ASSETS.has(key), true, `missing STATIC_ASSETS key ${key}`);
  }
  assert.equal(STATIC_ASSETS.has('/pages_shell.css'), true);
  assert.equal(STATIC_ASSETS.has('/pages_shell.js'), true);
});

test('type isolation: /style, /oc-gallery, /director, /life, /assets, /assistant', () => {
  const styleHtml = readFileSync(resolve(STATIC, 'style_page.html'), 'utf8');
  assert.equal(styleHtml.includes('tl-lanes'), false);
  assert.equal(styleHtml.includes('rpgplus-panel'), false);
  assert.equal(styleHtml.includes('ctx-inspector'), true);

  const ocHtml = readFileSync(resolve(STATIC, 'oc_gallery.html'), 'utf8');
  assert.equal(ocHtml.includes('story-process-panel'), false);
  assert.equal(ocHtml.includes('constellation-section'), false);

  const directorHtml = readFileSync(resolve(STATIC, 'director.html'), 'utf8');
  assert.equal(directorHtml.includes('puppet-stage'), false);

  const puppetHtml = readFileSync(resolve(STATIC, 'puppet.html'), 'utf8');
  assert.equal(puppetHtml.includes('id="puppet-stage"'), true);

  for (const file of ['life_page.html', 'assets_page.html', 'style_page.html', 'assistant_page.html']) {
    const html = readFileSync(resolve(STATIC, file), 'utf8');
    assert.equal(html.includes('id="ctx-inspector"'), true, `${file} missing #ctx-inspector`);
    assert.equal(html.includes('style_tokens_client.js'), true, `${file} missing style_tokens_client.js`);
    assert.equal(html.includes('rpgplus-panel'), false, `${file} leaked rpgplus-panel`);
    assert.equal(html.includes('tl-lanes'), false, `${file} leaked tl-lanes`);
    assert.equal(html.includes('story-process-panel'), false, `${file} leaked story-process-panel`);
  }
});

test('empty states in all new HTML shells expose at least one clickable next step', () => {
  for (const file of ['life_page.html', 'assets_page.html', 'style_page.html', 'assistant_page.html']) {
    const html = readFileSync(resolve(STATIC, file), 'utf8');
    assert.match(html, /class="p1-page-empty"[\s\S]*<(a|button)\b/, `${file} empty state lacks action`);
  }
});

test('pages_shell.css consumes dark DTCG tokens and avoids hardcoded light surfaces', () => {
  const css = readFileSync(resolve(STATIC, 'pages_shell.css'), 'utf8');
  assert.match(css, /color-scheme:\s*dark/);
  assert.match(css, /var\(--p1-color-bg/);
  assert.match(css, /var\(--p1-color-surface/);
  assert.match(css, /var\(--p1-color-ink/);
  assert.equal(/#f{3,6}|#fff8|#faf|#eee|#e5e|#d9d/i.test(css), false);
});

test('dynamic /oc/:id route decodes valid ids and rejects traversal or invalid ids', () => {
  assert.equal(decodeOcRouteId('venti_01'), 'venti_01');
  assert.equal(decodeOcRouteId('awei%3A01'), 'awei:01');
  assert.equal(decodeOcRouteId('..'), null);
  assert.equal(decodeOcRouteId('%2e%2e'), null);
  assert.equal(decodeOcRouteId('a%2Fb'), null);
  assert.equal(decodeOcRouteId('bad%ZZ'), null);
  assert.equal(decodeOcRouteId('a/b'), null);

  const ok = invoke('GET', '/oc/venti_01');
  assert.equal(ok.handled, true);
  assert.equal(ok.response.status, 200);
  assert.match(ok.response.body, /window\.__P1_PAGE_SCOPE__/);
  assert.match(ok.response.body, /"ocId":"venti_01"/);

  for (const bad of ['/oc/', '/oc/%2e%2e', '/oc/a%2Fb', '/oc/bad%ZZ', '/oc/a/b']) {
    const res = invoke('GET', bad);
    assert.equal(res.handled, true, `${bad} should be handled`);
    assert.equal(res.response.status, 400, `${bad} should return 400`);
  }
});

test('legacy route aliases redirect safely to /story-map and drop unsafe returnTo', () => {
  for (const alias of LEGACY_ROUTE_ALIASES.keys()) {
    const res = invoke('GET', `${alias}?returnTo=${encodeURIComponent('//evil.example/x')}&foo=1`);
    assert.equal(res.handled, true);
    assert.equal(res.response.status, 302);
    assert.equal(res.response.headers.Location, '/story-map?foo=1');
  }
  assert.equal(isSafeLocalRedirect('/world?foo=1'), true);
  assert.equal(isSafeLocalRedirect('//evil.example'), false);
  assert.equal(isSafeLocalRedirect('/\\evil'), false);
  assert.equal(isSafeLocalRedirect('/a\r\nb'), false);
});

test('workbench-scoped routes inject window.__P1_PAGE_SCOPE__ and preserve legacy queries', () => {
  for (const route of ['/world', '/story-map', '/publish']) {
    const res = invoke('GET', route);
    assert.equal(res.handled, true);
    assert.equal(res.response.status, 200);
    assert.match(res.response.body, /window\.__P1_PAGE_SCOPE__/);
    assert.match(res.response.body, new RegExp(`"route":"${route}"`));
  }
  const plain = renderWorkbenchHtml(STATIC, 'mondstadt_rpg.html', null);
  assert.equal(plain.includes('window.__P1_PAGE_SCOPE__'), false);

  for (const legacy of ['/?studioCat=world_sim', '/?studioCat=play', '/?studioCat=assets_audit']) {
    const res = invoke('GET', legacy);
    assert.equal(res.handled, false, `${legacy} stays on workbench handler`);
  }
});

test('start_here.html links to the 12 routes and retains legacy query entrypoint', () => {
  const html = readFileSync(resolve(STATIC, 'start_here.html'), 'utf8');
  for (const href of [
    '/', '/oc-gallery', '/world', '/story-map', '/director', '/director/puppet',
    '/life', '/assets', '/style', '/assistant', '/publish',
  ]) {
    assert.equal(html.includes(`href="${href}"`), true, `start_here.html missing link ${href}`);
  }
  assert.equal(html.includes('href="/?studioCat=play"'), true);
  const js = readFileSync(resolve(STATIC, 'start_here.js'), 'utf8');
  assert.equal(js.includes("'/oc/' + encodeURIComponent(id)"), true);
});

test('all changed/new files respect 140-column line limit', () => {
  const files = [
    'src/ui/page_scope.mjs',
    'src/ui/page_routes.mjs',
    'src/ui/static_whitelist.mjs',
    'src/ui/static/pages_shell.css',
    'src/ui/static/pages_shell.js',
    'src/ui/static/life_page.html',
    'src/ui/static/assets_page.html',
    'src/ui/static/style_page.html',
    'src/ui/static/assistant_page.html',
    'src/ui/static/start_here.html',
    'test/r11_page_routes.test.mjs',
    'test/p1-connected-journey.test.mjs',
    'test/p1-film-publishable.test.mjs',
  ];
  for (const rel of files) {
    const lines = readFileSync(resolve(ROOT, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      assert.ok(lines[i].length <= 140, `${rel}:${i + 1} exceeds 140 cols (${lines[i].length})`);
    }
  }
});

test('pages_shell.js uses existing /api/assets/audit endpoint instead of /api/assets', () => {
  const shellJs = readFileSync(resolve(STATIC, 'pages_shell.js'), 'utf8');
  assert.equal(shellJs.includes("'/api/assets'"), false, 'pages_shell.js must not call nonexistent /api/assets');
  assert.equal(shellJs.includes('"/api/assets"'), false, 'pages_shell.js must not call nonexistent /api/assets');
  assert.equal(shellJs.includes("'/api/assets/audit'"), true, 'pages_shell.js must call /api/assets/audit');
});

test('oc_gallery.js imports INSPECTOR_CONTAINER_ID and mounts shared #ctx-inspector', () => {
  const ocJs = readFileSync(resolve(STATIC, 'oc_gallery.js'), 'utf8');
  assert.match(ocJs, /import\s+\{[\s\S]*INSPECTOR_CONTAINER_ID[\s\S]*\}\s+from\s+['"]\.\/context_inspector\.js['"]/);
  assert.equal(ocJs.includes('ensureInspectorStyles'), true);
  assert.equal(ocJs.includes('wireInspectorEntries'), true);
  assert.match(ocJs, /getElementById\(\s*INSPECTOR_CONTAINER_ID\s*\)/);
  assert.match(ocJs, /\.id\s*=\s*INSPECTOR_CONTAINER_ID\b/);
});
