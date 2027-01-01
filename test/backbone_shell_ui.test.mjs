import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const shellJs = readFileSync(new URL('../src/ui/static/studio_shell.js', import.meta.url), 'utf8');
const shellCss = readFileSync(new URL('../src/ui/static/studio_shell.css', import.meta.url), 'utf8');

test('studio_shell integrates shared backbone bar, null studioRev guard, and mobile More menu', () => {
  // Real API integration (no fake buttons)
  assert.match(shellJs, /fetch\(['"]\/api\/backbone\/status['"]/);
  assert.match(shellJs, /fetch\(['"]\/api\/backbone\/provider['"]/);
  assert.match(shellJs, /id:\s*['"]ss-backbone-bar['"]/);
  assert.match(shellJs, /confirmed:\s*true/);
  assert.match(shellJs, /observer:\s*['"]author['"]/);

  // Explicit null guard wrapping st.snap.studioRev read inside store.subscribe
  assert.match(
    shellJs,
    new RegExp(
      'if\\s*\\(st\\.snap\\s*&&\\s*st\\.snap\\.studioRev\\s*!=\\s*null\\)'
      + '\\s*\\{\\s*app\\.dataset\\.studioRev\\s*=\\s*String\\(st\\.snap\\.studioRev\\);',
    ),
  );
  assert.match(shellJs, /if\s*\(st\.snap\)\s*comp\.setStudio\(st\.snap\)/);

  // Mobile accessible disclosure menu keeps F9 Database & undo/redo reachable
  assert.match(shellJs, /id:\s*['"]ss-top-more-btn['"]/);
  assert.match(shellJs, /id:\s*['"]ss-top-more-menu['"]/);
  assert.match(shellJs, /'aria-controls':\s*'ss-top-more-menu'/);
  assert.match(shellJs, /moreMenu\.append\(bUndo,\s*bRedo,\s*bDisp,\s*bDb\)/);
  assert.match(shellCss, /\.ss-top-more-menu/);
  assert.match(shellCss, /\.ss-backbone-bar/);
});

test('backbone status + disable/mismatch + explicit author recover lifecycle on tempDB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-bb-ui-test-'));
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath: join(dir, 'test.sqlite'), safeMode: true });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;

    // 1. Initial GET returns 12 modules with honest strict contract levels
    const st0 = await (await fetch(`${base}/api/backbone/status`)).json();
    assert.equal(st0.ok, true);
    assert.equal(st0.modules.length, 12);
    assert.equal(st0.summary.active, 12);
    assert.equal(st0.summary.fullContract, 2);
    assert.equal(st0.summary.domainPlanContract, 5);
    assert.equal(st0.summary.partialContract, 4);
    assert.equal(st0.summary.readonlyContract, 1);

    // 2. Unauthorized mutation blocked (403)
    const unauth = await fetch(`${base}/api/backbone/provider`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moduleId: 'asset', op: 'disable' }),
    });
    assert.equal(unauth.status, 403);

    // 3. Disable asset and version-mismatch production
    const dis = await fetch(`${base}/api/backbone/provider`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moduleId: 'asset',
        op: 'disable',
        authorization: { observer: 'author', scope: 'backbone_provider', confirmed: true },
      }),
    });
    assert.equal(dis.status, 200);
    const mis = await fetch(`${base}/api/backbone/provider`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        moduleId: 'production',
        op: 'replace',
        providerId: 'alt.production.v2',
        version: '2.0.0',
        label: '测试不兼容制作器',
        authorization: { observer: 'author', scope: 'backbone_provider', confirmed: true },
      }),
    });
    assert.equal(mis.status, 200);

    const st1 = await (await fetch(`${base}/api/backbone/status`)).json();
    assert.equal(st1.summary.disabled, 1);
    assert.equal(st1.summary.versionMismatch, 1);
    assert.equal(st1.summary.active, 10);

    // 4. Explicit recover restores both to active
    for (const moduleId of ['asset', 'production']) {
      const rec = await fetch(`${base}/api/backbone/provider`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          moduleId,
          op: 'recover',
          authorization: { observer: 'author', scope: 'backbone_provider', confirmed: true },
        }),
      });
      assert.equal(rec.status, 200);
    }

    const st2 = await (await fetch(`${base}/api/backbone/status`)).json();
    assert.equal(st2.summary.active, 12);
    assert.equal(st2.summary.disabled, 0);
    assert.equal(st2.summary.versionMismatch, 0);
  } finally {
    await srv.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
