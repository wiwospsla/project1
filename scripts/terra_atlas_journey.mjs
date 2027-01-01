import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
const shotDir = process.env.P1_SHOT_DIR || '';
const deliberateFail = process.env.P1_JOURNEY_EXPECT_FAIL === '1';

if (!edge) {
  console.log('SKIP TERRA_ATLAS_JOURNEY: msedge.exe not found');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function capture(send, name) {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  const res = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shotDir, name), Buffer.from(res.data, 'base64'));
}

async function run() {
  const dir = mkdtempSync(join(tmpdir(), 'p1-atlas-e2e-'));
  const profile = mkdtempSync(join(tmpdir(), 'p1-atlas-edge-'));
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'app_config.json'),
    dataPath: join(dir, 'user_data.json'),
    dbPath: join(dir, 'test.sqlite'),
    assetsDir: join(dir, 'assets'),
  });
  let proc = null;
  let ws = null;
  let seq = 0;
  let caughtError = null;
  const pending = new Map();
  const pageErrors = [];
  const consoleErrors = [];

  try {
    const { port } = await srv.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
    const cdpPort = await freePort();
    proc = spawn(edge, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });

    const page = await findPage(cdpPort, proc);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) {
        const cb = pending.get(d.id);
        pending.delete(d.id);
        d.error ? cb.reject(new Error(d.error.message)) : cb.resolve(d.result);
        return;
      }
      if (d.method === 'Runtime.exceptionThrown') {
        pageErrors.push(d.params?.exceptionDetails?.text || 'exception');
      }
      if (d.method === 'Runtime.consoleAPICalled' && d.params?.type === 'error') {
        const text = (d.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!text.includes('favicon')) consoleErrors.push(text);
      }
    };
    await waitSocket(ws, 15000);
    const send = (method, params = {}) => sendCdp(ws, pending, ++seq, method, params, 30000);
    const evalJs = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'JS eval error');
      return r.result?.value;
    };
    const waitFor = async (expr, timeoutMs = 15000, label = expr) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evalJs(`Boolean(${expr})`).catch(() => false)) return;
        await sleep(150);
      }
      throw new Error(`waitFor timeout: ${label}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 820, deviceScaleFactor: 1, mobile: false,
    });

    const beforeState = await fetch(`${baseUrl}/api/studio/state`).then((r) => r.json());
    await send('Page.navigate', { url: `${baseUrl}/?studioCat=terra_atlas` });
    await sleep(800);
    const earlyCheck = await evalJs(`(() => ({
      url: location.href,
      heroHidden: document.getElementById('hero-splash')?.hidden,
      hasPanel: Boolean(document.getElementById('ss-terra-atlas-panel')),
      cardHostErr: document.querySelector('#theater .ss-card')?.textContent?.slice(0, 200) || '',
      pageErrors: ${JSON.stringify(pageErrors)},
    }))()`);
    if (!earlyCheck.hasPanel) {
      console.log(
        'EARLY_DEBUG:', JSON.stringify(earlyCheck),
        'CONSOLE:', JSON.stringify(consoleErrors),
        'PAGE:', JSON.stringify(pageErrors),
      );
    }
    await waitFor("document.getElementById('ss-terra-atlas-panel')", 15000, 'atlas panel');
    await waitFor("document.querySelector('[data-atlas-scope]')", 15000, 'atlas data loaded');

    if (deliberateFail) {
      assert.equal(await evalJs("document.getElementById('ta-nonexistent-assert') !== null"), true,
        'DELIBERATE_NEGATIVE_CHECK_FAILED');
    }

    const deskCheck = await evalJs(`(() => {
      const panel = document.getElementById('ss-terra-atlas-panel');
      const rect = panel.getBoundingClientRect();
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const mapSvg = panel.querySelector('.ta-map-svg');
      const text = panel.textContent || '';
      return {
        hasMap: !!mapSvg,
        hasDisclosure: text.includes('无真实地理坐标') || text.includes('不包含真实地理坐标'),
        overflow,
        width: rect.width,
        eventCards: panel.querySelectorAll('[data-atlas-event-card]').length,
        sceneCards: panel.querySelectorAll('[data-atlas-scene-card]').length,
      };
    })()`);
    assert.equal(deskCheck.hasMap, true, 'abstract map SVG should render');
    assert.equal(deskCheck.hasDisclosure, true, 'no-coordinates disclosure must be visible');
    assert.ok(deskCheck.overflow <= 1, `desktop overflow ${deskCheck.overflow}`);
    assert.ok(deskCheck.sceneCards > 0, 'scene cards should render');
    await capture(send, 'terra_atlas_desktop.png');

    // Deep-context event detail drawer journey while unfiltered events are visible.
    const firstEventDetailBtn = await evalJs(
      "document.querySelector('[data-atlas-open-detail^=\"event:\"]')?.getAttribute('data-atlas-open-detail') || ''",
    );
    assert.ok(firstEventDetailBtn, 'at least one event detail button must exist in unfiltered atlas');
    await evalJs(`(() => {
      const btn = document.querySelector('[data-atlas-open-detail="${firstEventDetailBtn}"]');
      btn.focus();
      btn.click();
    })()`);
    await waitFor("document.getElementById('ta-detail-drawer') && document.querySelector('[data-detail-causal]')",
      10000, 'event detail drawer loaded');
    const evDrawerCheck = await evalJs(`(() => ({
      hasTime: !!document.querySelector('[data-detail-time]')?.textContent?.trim(),
      hasKnowers: !!document.querySelector('[data-detail-knowers]')?.textContent?.trim(),
      hasProvenance: !!document.querySelector('[data-detail-provenance]')?.textContent?.trim(),
      storyHref: document.getElementById('ta-detail-open-story')?.getAttribute('href') || '',
      selectedInUrl: location.search.includes('selectedKind=event'),
    }))()`);
    assert.equal(evDrawerCheck.hasTime, true, 'event detail should show occurrence tick or explicit unknown');
    assert.equal(evDrawerCheck.hasKnowers, true, 'event detail should show knowers or explicit unrecorded');
    assert.equal(evDrawerCheck.hasProvenance, true, 'event detail should show provenance');
    assert.equal(evDrawerCheck.selectedInUrl, true, 'selectedKind=event should be synced to URL');
    assert.ok(evDrawerCheck.storyHref.includes('studioCat=story_process') && evDrawerCheck.storyHref.includes('returnTo='),
      `event detail story link should preserve returnTo: ${evDrawerCheck.storyHref}`);
    await capture(send, 'terra_atlas_detail_desktop.png');

    // Keyboard Escape closes drawer and restores focus to trigger button.
    await evalJs(`(() => {
      const drawer = document.getElementById('ta-detail-drawer');
      drawer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    })()`);
    await waitFor("!document.getElementById('ta-detail-drawer')", 5000, 'event detail drawer closed by Escape');
    const evFocusRestored = await evalJs(
      `document.activeElement?.getAttribute('data-atlas-open-detail') === ${JSON.stringify(firstEventDetailBtn)}`,
    );
    assert.equal(evFocusRestored, true, 'Escape should restore focus to the event detail trigger button');

    // Re-open event detail -> navigate to story workbench -> returnTo reopens detail drawer.
    await evalJs(`document.querySelector('[data-atlas-open-detail="${firstEventDetailBtn}"]').click()`);
    await waitFor("document.getElementById('ta-detail-open-story')", 10000, 'event story link visible');
    await evalJs("document.getElementById('ta-detail-open-story').click()");
    await waitFor("document.getElementById('ss-return-terra-atlas')", 10000, 'return-to-atlas button on story view');
    await evalJs("document.getElementById('ss-return-terra-atlas').click()");
    await waitFor("document.getElementById('ss-terra-atlas-panel') && document.getElementById('ta-detail-drawer')",
      10000, 'returned to atlas with event detail drawer reopened');
    await waitFor("document.querySelector('[data-detail-provenance]')", 10000, 'returned event detail reloaded');
    await evalJs("document.getElementById('ta-detail-close')?.click()");
    await waitFor("!document.getElementById('ta-detail-drawer')", 5000, 'event drawer closed via close button');

    await evalJs(`(() => {
      const sel = document.getElementById('ta-observer');
      sel.value = 'player';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor("document.querySelector('[data-atlas-observer-badge]')?.textContent?.includes('player')",
      10000, 'observer updated to player');

    const firstSceneId = await evalJs(`(() => {
      const sel = document.getElementById('ta-scene');
      const opt = [...sel.options].find(o => o.value);
      if (!opt) return '';
      sel.value = opt.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return opt.value;
    })()`);
    if (firstSceneId) {
      await waitFor(`location.search.includes('atlasScene=' + encodeURIComponent(${JSON.stringify(firstSceneId)}))`,
        8000, 'scene filter in URL');
    }

    await evalJs(`(() => {
      const sel = document.getElementById('ta-observer');
      sel.value = 'author';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor("document.querySelector('[data-atlas-observer-badge]')?.textContent?.includes('author')",
      10000, 'observer restored to author');

    // Deep-context actor timeline drawer journey (if an actor is in the filtered scene, else clear scene filter first).
    let firstActorDetailBtn = await evalJs(
      "document.querySelector('[data-atlas-open-detail^=\"actor:\"]')?.getAttribute('data-atlas-open-detail') || ''",
    );
    if (!firstActorDetailBtn && firstSceneId) {
      await evalJs(`(() => {
        const sel = document.getElementById('ta-scene');
        sel.value = '';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(
        "document.querySelector('[data-atlas-open-detail^=\"actor:\"]')",
        10000,
        'actor detail button after clearing scene filter',
      );
      firstActorDetailBtn = await evalJs(
        "document.querySelector('[data-atlas-open-detail^=\"actor:\"]')?.getAttribute('data-atlas-open-detail') || ''",
      );
    }
    assert.ok(firstActorDetailBtn, 'at least one actor detail button must exist');
    await evalJs(`(() => {
      const btn = document.querySelector('[data-atlas-open-detail="${firstActorDetailBtn}"]');
      btn.focus();
      btn.click();
    })()`);
    await waitFor("document.getElementById('ta-detail-drawer') && document.querySelector('[data-detail-provenance]')",
      10000, 'actor detail drawer loaded');
    const actorDrawerCheck = await evalJs(`(() => ({
      hasTitle: !!document.getElementById('ta-detail-title')?.textContent?.trim(),
      hasTimelines: !!document.querySelector('[data-detail-timelines]'),
      actorHref: document.getElementById('ta-detail-open-actor')?.getAttribute('href') || '',
      selectedInUrl: location.search.includes('selectedKind=actor'),
    }))()`);
    assert.equal(actorDrawerCheck.hasTitle, true, 'actor detail drawer should show title');
    assert.equal(actorDrawerCheck.hasTimelines, true, 'actor detail drawer should show timeline section');
    assert.ok(actorDrawerCheck.actorHref.includes('studioCat=actors') && actorDrawerCheck.actorHref.includes('returnTo='),
      `actor drawer link should preserve returnTo: ${actorDrawerCheck.actorHref}`);
    assert.equal(actorDrawerCheck.selectedInUrl, true, 'selectedKind=actor should be synced to URL');
    await evalJs("document.getElementById('ta-detail-open-actor').click()");
    await waitFor("document.getElementById('ss-return-terra-atlas')", 10000, 'return-to-atlas button on actors view');
    await evalJs("document.getElementById('ss-return-terra-atlas').click()");
    await waitFor("document.getElementById('ss-terra-atlas-panel') && document.getElementById('ta-detail-drawer')",
      10000, 'returned to atlas with actor detail drawer reopened');
    await waitFor("document.querySelector('[data-detail-provenance]')", 10000, 'returned actor detail reloaded');
    await evalJs("document.getElementById('ta-detail-close')?.click()");
    await waitFor("!document.getElementById('ta-detail-drawer')", 5000, 'actor drawer closed via close button');

    // Re-apply scene filter so directorHref returnTo test still checks preserved scene context.
    if (firstSceneId) {
      await evalJs(`(() => {
        const sel = document.getElementById('ta-scene');
        sel.value = ${JSON.stringify(firstSceneId)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`location.search.includes('atlasScene=' + encodeURIComponent(${JSON.stringify(firstSceneId)}))`,
        8000, 'scene filter reapplied in URL');
    }

    const hasEventBtn = await evalJs("!!document.querySelector('[data-atlas-open-story]')");
    if (hasEventBtn) {
      await evalJs("document.querySelector('[data-atlas-open-story]').click()");
      await waitFor("document.getElementById('ss-return-terra-atlas')", 10000, 'return-to-atlas button');
      await evalJs("document.getElementById('ss-return-terra-atlas').click()");
      await waitFor("document.getElementById('ss-terra-atlas-panel')", 10000, 'returned to atlas');
      await waitFor("document.querySelector('[data-atlas-scope]')", 10000, 'atlas reloaded after return');
      if (firstSceneId) {
        const preservedScene = await evalJs("document.getElementById('ta-scene')?.value || ''");
        assert.equal(preservedScene, firstSceneId, 'scene filter preserved across story returnTo');
      }
    }

    const dirHref = await evalJs("document.getElementById('ta-open-director')?.getAttribute('href') || ''");
    assert.ok(dirHref.startsWith('/director?') && dirHref.includes('returnTo='),
      `director link should preserve returnTo: ${dirHref}`);

    await send('Page.navigate', { url: `${baseUrl}${dirHref}` });
    await waitFor("document.getElementById('return-studio') && !document.getElementById('return-studio').hidden",
      15000, 'director return button');
    const dirReturnHref = await evalJs("document.getElementById('return-studio')?.getAttribute('href') || ''");
    assert.ok(dirReturnHref.includes('studioCat=terra_atlas'), `director return link: ${dirReturnHref}`);

    await send('Page.navigate', { url: `${baseUrl}${dirReturnHref}` });
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await waitFor("document.getElementById('ss-terra-atlas-panel')", 15000, 'atlas mobile panel');
    await waitFor("document.querySelector('[data-atlas-scope]')", 15000, 'atlas mobile loaded');
    await sleep(250);
    const hasMobDetailBtn = await evalJs(
      "!!document.querySelector('[data-atlas-open-detail^=\"actor:\"], [data-atlas-open-detail^=\"scene:\"]')",
    );
    if (hasMobDetailBtn) {
      await evalJs("document.querySelector('[data-atlas-open-detail^=\"actor:\"], [data-atlas-open-detail^=\"scene:\"]').click()");
      await waitFor("document.getElementById('ta-detail-drawer') && document.querySelector('[data-detail-provenance]')",
        10000, 'mobile detail drawer loaded');
      await sleep(150);
    }
    const mobCheck = await evalJs(`(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const panel = document.getElementById('ss-terra-atlas-panel');
      const panelOverflow = panel ? panel.scrollWidth - panel.clientWidth : 0;
      const drawer = document.getElementById('ta-detail-drawer');
      const drawerOverflow = drawer ? drawer.scrollWidth - drawer.clientWidth : 0;
      return { overflow, panelOverflow, drawerOverflow, drawerVisible: !!drawer };
    })()`);
    assert.ok(mobCheck.overflow <= 1, `mobile 390 doc overflow ${mobCheck.overflow}`);
    assert.ok(mobCheck.panelOverflow <= 1, `mobile 390 panel overflow ${mobCheck.panelOverflow}`);
    assert.ok(mobCheck.drawerOverflow <= 1, `mobile 390 drawer overflow ${mobCheck.drawerOverflow}`);
    await capture(send, 'terra_atlas_mobile390.png');

    const afterState = await fetch(`${baseUrl}/api/studio/state`).then((r) => r.json());
    assert.equal(afterState.studioRev, beforeState.studioRev, 'atlas journey must not write studio state');
    assert.equal(pageErrors.length, 0, `page errors: ${pageErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join(' | ')}`);
    console.log('TERRA_ATLAS_JOURNEY PASS', JSON.stringify({ deskCheck, mobCheck, firstSceneId, dirHref }));
  } catch (err) {
    caughtError = err;
    console.error('TERRA_ATLAS_JOURNEY FAIL:', err?.message || err);
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    try { await srv.stop(); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  if (caughtError) process.exit(1);
}

run();
