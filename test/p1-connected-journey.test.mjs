import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { makeBoard } from '../src/core/direction.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('GET /story-map serves story_process scope; aliases 302 to /story-map and strip unsafe returnTo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-nav-r48-'));
  const app = createMondstadtRpgServer({
    configPath: join(dir, 'config/app.json'),
    dbPath: join(dir, 'db.sqlite'),
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'data/user.json'),
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  // Dedicated route /story-map serves 200 with story_process scope
  const mapRes = await fetch(`${base}/story-map`, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  assert.equal(mapRes.status, 200);
  const mapHtml = await mapRes.text();
  assert.match(mapHtml, /window\.__P1_PAGE_SCOPE__/);
  assert.match(mapHtml, /"route":"\/story-map"/);
  assert.match(mapHtml, /"cat":"story_process"/);

  // Legacy workbench query entrypoint stays available (200)
  const legacyRes = await fetch(`${base}/?studioCat=story_process`, { signal: AbortSignal.timeout(10000) });
  assert.equal(legacyRes.status, 200);
  const legacyHtml = await legacyRes.text();
  assert.match(legacyHtml, /oc_gallery\.js/);

  // Legacy aliases still 302 to /story-map
  for (const route of ['/story_map', '/story-graph', '/storymap', '/starmap']) {
    const res = await fetch(`${base}${route}`, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 302, route);
    const loc = res.headers.get('location') || '';
    const u = new URL(loc, base);
    assert.equal(u.pathname, '/story-map', route);
  }

  // Safe local returnTo + workId preserved on alias redirect
  const safeRes = await fetch(
    `${base}/story_map?workId=w_demo&returnTo=${encodeURIComponent('/director?workId=w_demo')}`,
    { redirect: 'manual', signal: AbortSignal.timeout(10000) },
  );
  assert.equal(safeRes.status, 302);
  const safeUrl = new URL(safeRes.headers.get('location'), base);
  assert.equal(safeUrl.pathname, '/story-map');
  assert.equal(safeUrl.searchParams.get('workId'), 'w_demo');
  assert.equal(safeUrl.searchParams.get('returnTo'), '/director?workId=w_demo');

  // External / protocol-relative / backslash returnTo rejected (stripped)
  for (const bad of ['https://evil.example/x', '//evil.example/x', '/\\evil.example/x']) {
    const badRes = await fetch(
      `${base}/story_map?workId=w_demo&returnTo=${encodeURIComponent(bad)}`,
      { redirect: 'manual', signal: AbortSignal.timeout(10000) },
    );
    assert.equal(badRes.status, 302);
    const badUrl = new URL(badRes.headers.get('location'), base);
    assert.equal(badUrl.pathname, '/story-map');
    assert.equal(badUrl.searchParams.get('workId'), 'w_demo');
    assert.equal(badUrl.searchParams.get('returnTo'), null, `should strip ${bad}`);
  }
});

test('home entries, zero-shot director story-map, collapsed tech details, VRAM default-off, and gallery grid', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-nav-r48-work-'));
  const app = createMondstadtRpgServer({
    configPath: join(dir, 'config/app.json'),
    dbPath: join(dir, 'db.sqlite'),
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'data/user.json'),
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;

  // Existing work remains untouched when navigating home -> /story-map -> /director
  const before = await (await fetch(`${base}/api/board`, { signal: AbortSignal.timeout(10000) })).json();
  const saved = await (await fetch(`${base}/api/board`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preset: before.preset, board: makeBoard('测试保留镜头。'), text: '测试保留镜头。', expectedRev: before.rev }),
    signal: AbortSignal.timeout(10000),
  })).json();
  assert.equal(saved.ok, true);

  const startHtml = await (await fetch(`${base}/start`, { signal: AbortSignal.timeout(10000) })).text();
  assert.match(startHtml, /待一会儿/);
  assert.match(startHtml, /建个人物/);
  assert.match(startHtml, /做一段戏/);
  assert.match(startHtml, /href="\/story-map"/);
  assert.match(startHtml, /href="\/\?studioCat=play"/);
  assert.match(startHtml, /href="\/oc-gallery"/);
  assert.match(startHtml, /href="\/director"/);

  const after = await (await fetch(`${base}/api/board`, { signal: AbortSignal.timeout(10000) })).json();
  assert.deepEqual(after, saved);

  // Director zero-shot story-map opens empty state with editable /story-map link
  const dirHtml = await (await fetch(`${base}/director`, { signal: AbortSignal.timeout(10000) })).text();
  assert.match(dirHtml, /id="story-graph-link"/);
  assert.match(dirHtml, /href="\/story-map\?returnTo=%2Fdirector"/);
  const dirJs = readFileSync(join(ROOT, 'src/ui/static/director.js'), 'utf8');
  assert.match(dirJs, /当前作品还没有镜头卡，仍可直接打开可编辑故事图/);
  assert.match(dirJs, /isSafeLocalPath/);
  const dirCss = readFileSync(join(ROOT, 'src/ui/static/director.css'), 'utf8');
  assert.match(dirCss, /#slate:empty\{display:none\}/);

  // Studio shell keeps return link to /director when coming from /director via /story-map
  const shellJs = readFileSync(join(ROOT, 'src/ui/static/studio_shell.js'), 'utf8');
  assert.match(shellJs, /id: 'ss-return-director'/);
  assert.match(shellJs, /isSafeLocalRet/);

  // Developer ownership table collapsed by default; VRAM overlay off by default
  const panelsJs = readFileSync(join(ROOT, 'src/ui/static/studio_shell_panels.js'), 'utf8');
  assert.match(panelsJs, /el\('details', \{ class: 'ss-panel ss-details ss-tech-details', id: 'ss-canonical-ownership'/);
  const compJs = readFileSync(join(ROOT, 'src/ui/static/stage_compositor.js'), 'utf8');
  assert.match(compJs, /debugOverlay = false/);
  assert.match(compJs, /if \(debugOverlay\)/);

  // Gallery mobile uses unclipped 2-column responsive grid inside scrollable layout
  const galCss = readFileSync(join(ROOT, 'src/ui/static/oc_gallery.css'), 'utf8');
  assert.match(galCss, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(galCss, /#oc-gallery \.oc-cards \{[^}]*max-height:none; overflow:visible;/);
});
