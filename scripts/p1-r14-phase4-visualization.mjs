// scripts/p1-r14-phase4-visualization.mjs
// Automated verification for R14 Phase 4:
// 1) /story-map renders all 6 story-grammar factor nodes and opens inspector with real data.
// 2) xstate Mode state machine panel renders and reflects current state + reachable transitions.
// 3) /world and /story-map strip legacy 3-column shell and isolate DOM strictly.
// 4) Key foreground/background contrast ratios are measured and asserted >= 4.5:1.
// 5) Mobile 390x844 has zero horizontal overflow.

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const PW_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const EXPECTED_KINDS = ['structure', 'role', 'event', 'conflict', 'motif', 'arc'];

const WORLD_FORBIDDEN_SELECTORS = [
  '#ss-left',
  '#ss-right',
  '#ss-timeline',
  '#ss-split-left',
  '#ss-split-right',
  '#ss-split-tl',
  '#rm-left-dock',
  '#rm-right-inspector',
  '#story-process-panel',
  '#smv-factors-panel',
  '#smv-mode-machine-panel',
  '#constellation-section',
  '#governor-hud',
];

const STORY_MAP_FORBIDDEN_SELECTORS = [
  '#ss-left',
  '#ss-right',
  '#ss-timeline',
  '#ss-split-left',
  '#ss-split-right',
  '#ss-split-tl',
  '#rm-left-dock',
  '#rm-right-inspector',
  '#world-sim-plus-panel',
  '#rp-mainline-panel',
  '#oc-lab-root',
  '#festival-stage',
  '#governor-hud',
];

function parseArg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function parseRgb(input) {
  if (!input) return null;
  const m = String(input).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function srgbToLin(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function relLum(rgb) {
  return 0.2126 * srgbToLin(rgb.r) + 0.7152 * srgbToLin(rgb.g) + 0.0722 * srgbToLin(rgb.b);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blendOver(fg, bg) {
  const a = fg.a ?? 1;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

async function resolveTargetUrl() {
  const port = parseArg('--port', '');
  const baseUrlArg = parseArg('--url', '');
  if (baseUrlArg) return { baseUrl: baseUrlArg.replace(/\/$/, ''), server: null };
  if (port) return { baseUrl: `http://127.0.0.1:${port}`, server: null };
  const { createMondstadtRpgServer } = await import('../src/ui/mondstadt_rpg_server.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(resolve(tmpdir(), 'p1-r14-p4-viz-'));
  const server = createMondstadtRpgServer({
    dataDir: dir,
    dbPath: resolve(dir, 'test.sqlite'),
    safeMode: true,
  });
  const { port: bound } = await server.start(0);
  server.__cleanupDir = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { baseUrl: `http://127.0.0.1:${bound}`, server };
}

async function measureContrastPairs(page, selectors) {
  return page.evaluate((sels) => {
    const resolveBg = (el) => {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        const bg = cs.backgroundColor;
        if (bg && bg !== 'transparent' && !/^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/i.test(bg)) {
          return bg;
        }
        cur = cur.parentElement;
      }
      return getComputedStyle(document.body).backgroundColor || 'rgb(20, 23, 28)';
    };
    const out = [];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      out.push({
        selector: sel,
        fg: cs.color,
        bg: resolveBg(el),
      });
    }
    return out;
  }, selectors);
}

function attachRuntimeMonitors(page, label, buckets) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      buckets.consoleErrors.push(`[${label}] ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    buckets.pageErrors.push(`[${label}] ${err?.message || String(err)}`);
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status >= 400) {
      buckets.httpErrors.push(`[${label}] ${status} ${res.url()}`);
    }
  });
}

async function run() {
  const { chromium } = require(PW_PATH);
  const { baseUrl, server } = await resolveTargetUrl();
  const failures = [];
  const runtimeErrors = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };
  const logPass = (label, detail = '') => console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  const logFail = (label, detail = '') => {
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${label}: ${detail}`);
  };

  let browser;
  try {
    const launchOpts = { headless: true };
    if (existsSync(EDGE_PATH)) launchOpts.executablePath = EDGE_PATH;
    browser = await chromium.launch(launchOpts);

    // 1. /story-map desktop 1280x900
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    attachRuntimeMonitors(page, '/story-map', runtimeErrors);
    await page.goto(`${baseUrl}/story-map`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#smv-factor-grid .smv-factor-node', { timeout: 15000 });
    await page.waitForSelector('#smv-mode-machine-panel', { timeout: 10000 });

    const factorKinds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#smv-factor-grid .smv-factor-node'))
        .map((n) => n.getAttribute('data-factor-kind') || ''),
    );
    const missingKinds = EXPECTED_KINDS.filter((k) => !factorKinds.includes(k));
    if (missingKinds.length === 0) {
      logPass('story-map 6 factor nodes rendered', factorKinds.join(', '));
    } else {
      logFail('story-map 6 factor nodes rendered', `missing: ${missingKinds.join(', ')}`);
    }

    // Full interactive lifecycle for each of the 6 factor nodes:
    // click node -> inspector open & data-inspected-id non-empty -> click close ->
    // inspector closed & node still selected & retained data-inspected-id unchanged ->
    // click same node again -> inspector reopens with same id.
    let inspectorOk = true;
    const roundtripDetails = [];
    for (const kind of EXPECTED_KINDS) {
      const nodeSel = `#smv-factor-grid .smv-factor-node[data-factor-kind="${kind}"]`;
      await page.click(nodeSel);
      const opened = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const params = document.getElementById('smv-factor-params');
        const closeBtn = document.getElementById('smv-inspector-close');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          closePresent: Boolean(closeBtn),
          kind: insp?.getAttribute('data-inspected-kind') || '',
          id: insp?.getAttribute('data-inspected-id') || '',
          panelKind: panel?.getAttribute('data-inspected-kind') || '',
          panelId: panel?.getAttribute('data-inspected-id') || '',
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          nodeSelected: node?.getAttribute('data-selected') === 'true' && node?.classList.contains('is-selected'),
          paramsLen: (params?.textContent || '').trim().length,
        };
      }, kind);
      if (
        !opened.inspPresent || !opened.closePresent || opened.kind !== kind ||
        !opened.id || opened.panelKind !== kind || opened.panelId !== opened.id ||
        opened.panelOpen !== 'true' || !opened.nodeSelected || opened.paramsLen < 5
      ) {
        inspectorOk = false;
        logFail(`factor inspector open [${kind}]`, JSON.stringify(opened));
        continue;
      }

      await page.click('#smv-inspector-close');
      const closed = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          panelKind: panel?.getAttribute('data-inspected-kind') || '',
          panelId: panel?.getAttribute('data-inspected-id') || '',
          nodeSelectedAttr: node?.getAttribute('data-selected') || '',
          nodeSelectedCls: Boolean(node?.classList.contains('is-selected')),
          ariaPressed: node?.getAttribute('aria-pressed') || '',
        };
      }, kind);
      if (
        closed.inspPresent || closed.panelOpen !== 'false' ||
        closed.panelKind !== kind || closed.panelId !== opened.id ||
        closed.nodeSelectedAttr !== 'true' || !closed.nodeSelectedCls ||
        closed.ariaPressed !== 'true'
      ) {
        inspectorOk = false;
        logFail(`factor inspector close preserves selection [${kind}]`, JSON.stringify({ opened, closed }));
        continue;
      }

      await page.click(nodeSel);
      const reopened = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          kind: insp?.getAttribute('data-inspected-kind') || '',
          id: insp?.getAttribute('data-inspected-id') || '',
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          nodeSelected: node?.getAttribute('data-selected') === 'true' && node?.classList.contains('is-selected'),
        };
      }, kind);
      if (
        !reopened.inspPresent || reopened.kind !== kind ||
        reopened.id !== opened.id || reopened.panelOpen !== 'true' ||
        !reopened.nodeSelected
      ) {
        inspectorOk = false;
        logFail(`factor inspector reopen [${kind}]`, JSON.stringify({ opened, reopened }));
        continue;
      }
      roundtripDetails.push(`${kind}:${opened.id}`);
    }
    if (inspectorOk) {
      logPass('story-map factor inspector clickable for all 6 kinds');
      logPass(
        'story-map factor inspector open/close-keep-selection/reopen verified for all 6 kinds',
        roundtripDetails.join(', '),
      );
    }

    // Check xstate Mode state machine panel
    const fsm = await page.evaluate(() => ({
      engine: document.getElementById('smv-fsm-engine')?.textContent?.trim() || '',
      current: document.getElementById('smv-fsm-current')?.textContent?.trim() || '',
      activeNodes: document.querySelectorAll('#smv-fsm-svg .smv-fsm-node.is-active').length,
      totalNodes: document.querySelectorAll('#smv-fsm-svg .smv-fsm-node').length,
      transBtns: document.querySelectorAll('#smv-fsm-transitions .smv-fsm-btn').length,
    }));
    if (fsm.activeNodes === 1 && fsm.totalNodes >= 2 && fsm.transBtns >= 1) {
      logPass('xstate Mode state machine rendered', JSON.stringify(fsm));
    } else {
      logFail('xstate Mode state machine rendered', JSON.stringify(fsm));
    }

    // Click a transition button and verify current state updates
    const beforeState = await page.textContent('#smv-fsm-current');
    await page.click('#smv-fsm-transitions .smv-fsm-btn');
    const afterState = await page.textContent('#smv-fsm-current');
    if (beforeState !== afterState) {
      logPass('xstate Mode transition interactive', `${beforeState} -> ${afterState}`);
    } else {
      logFail('xstate Mode transition interactive', `unchanged: ${beforeState}`);
    }

    // DOM isolation on /story-map
    const smForbidden = await page.evaluate((sels) =>
      sels.filter((sel) => document.querySelector(sel) !== null),
    STORY_MAP_FORBIDDEN_SELECTORS);
    if (smForbidden.length === 0) {
      logPass('story-map DOM stripped & isolated', `${STORY_MAP_FORBIDDEN_SELECTORS.length} forbidden selectors absent`);
    } else {
      logFail('story-map DOM stripped & isolated', `present: ${smForbidden.join(', ')}`);
    }

    // Contrast table on /story-map
    const smPairs = await measureContrastPairs(page, [
      '.smv-title',
      '.smv-sub',
      '.smv-factor-kind',
      '.smv-factor-weight',
      '.smv-factor-summary',
      '.smv-inspector-title',
      '.smv-inspector-pre',
      '.smv-fsm-btn',
      '.smv-standalone-link',
      '.smv-standalone-link.is-current',
    ]);
    console.log('\n--- Contrast Table (/story-map) ---');
    console.log('selector | fg | bg | ratio');
    for (const p of smPairs) {
      const fg = parseRgb(p.fg);
      const bg = parseRgb(p.bg);
      if (!fg || !bg) continue;
      const ratio = contrastRatio(blendOver(fg, bg), bg);
      console.log(`${p.selector} | ${p.fg} | ${p.bg} | ${ratio.toFixed(2)}:1`);
      if (ratio < 4.5) {
        logFail(`contrast ${p.selector}`, `${ratio.toFixed(2)}:1 < 4.5:1`);
      }
    }

    // Mobile 390x844 overflow check on /story-map
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    const smMobile = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (smMobile.scrollWidth <= smMobile.clientWidth + 1) {
      logPass('story-map 390x844 zero horizontal overflow', JSON.stringify(smMobile));
    } else {
      logFail('story-map 390x844 zero horizontal overflow', JSON.stringify(smMobile));
    }
    await ctx.close();

    // 2. /world desktop + mobile
    const wCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const wPage = await wCtx.newPage();
    attachRuntimeMonitors(wPage, '/world', runtimeErrors);
    await wPage.goto(`${baseUrl}/world`, { waitUntil: 'networkidle' });
    await wPage.waitForSelector('#ss-app.is-stripped-shell', { timeout: 15000 });
    const wForbidden = await wPage.evaluate((sels) =>
      sels.filter((sel) => document.querySelector(sel) !== null),
    WORLD_FORBIDDEN_SELECTORS);
    if (wForbidden.length === 0) {
      logPass('world DOM stripped & isolated', `${WORLD_FORBIDDEN_SELECTORS.length} forbidden selectors absent`);
    } else {
      logFail('world DOM stripped & isolated', `present: ${wForbidden.join(', ')}`);
    }

    const wPairs = await measureContrastPairs(wPage, [
      '.ss-brand',
      '.smv-standalone-link',
      '.smv-standalone-link.is-current',
    ]);
    console.log('\n--- Contrast Table (/world) ---');
    for (const p of wPairs) {
      const fg = parseRgb(p.fg);
      const bg = parseRgb(p.bg);
      if (!fg || !bg) continue;
      const ratio = contrastRatio(blendOver(fg, bg), bg);
      console.log(`${p.selector} | ${p.fg} | ${p.bg} | ${ratio.toFixed(2)}:1`);
      if (ratio < 4.5) {
        logFail(`world contrast ${p.selector}`, `${ratio.toFixed(2)}:1 < 4.5:1`);
      }
    }

    await wPage.setViewportSize({ width: 390, height: 844 });
    await wPage.waitForTimeout(250);
    const wMobile = await wPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (wMobile.scrollWidth <= wMobile.clientWidth + 1) {
      logPass('world 390x844 zero horizontal overflow', JSON.stringify(wMobile));
    } else {
      logFail('world 390x844 zero horizontal overflow', JSON.stringify(wMobile));
    }
    await wCtx.close();

    // 3. Legacy ?studioCat=深链 check
    const lCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const lPage = await lCtx.newPage();
    attachRuntimeMonitors(lPage, '/?studioCat=story_process', runtimeErrors);
    await lPage.goto(`${baseUrl}/?studioCat=story_process`, { waitUntil: 'networkidle' });
    const legacyOk = await lPage.evaluate(() => Boolean(document.getElementById('ss-st-workbench')));
    if (legacyOk) {
      logPass('legacy ?studioCat=story_process deep link intact');
    } else {
      logFail('legacy ?studioCat=story_process deep link intact', '#ss-st-workbench missing');
    }
    await lCtx.close();

    // 4. Hard assertions for zero console errors, page errors, and HTTP >= 400 responses
    const consoleCount = runtimeErrors.consoleErrors.length;
    const pageErrorCount = runtimeErrors.pageErrors.length;
    const httpErrorCount = runtimeErrors.httpErrors.length;
    if (consoleCount === 0) {
      logPass('zero console errors across all routes', `consoleErrors=${consoleCount}`);
    } else {
      logFail(
        'zero console errors across all routes',
        `consoleErrors=${consoleCount}, first=${runtimeErrors.consoleErrors[0]}`,
      );
    }
    if (pageErrorCount === 0) {
      logPass('zero page errors across all routes', `pageErrors=${pageErrorCount}`);
    } else {
      logFail(
        'zero page errors across all routes',
        `pageErrors=${pageErrorCount}, first=${runtimeErrors.pageErrors[0]}`,
      );
    }
    if (httpErrorCount === 0) {
      logPass('zero HTTP >= 400 responses across all routes', `httpErrors=${httpErrorCount}`);
    } else {
      logFail(
        'zero HTTP >= 400 responses across all routes',
        `httpErrors=${httpErrorCount}, first=${runtimeErrors.httpErrors[0]}`,
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) {
      await server.stop().catch(() => {});
      server.__cleanupDir?.();
    }
  }

  if (failures.length > 0) {
    console.error(`\nTOTAL FAILURES: ${failures.length}`);
    process.exitCode = 1;
  } else {
    console.log('\nALL R14 PHASE 4 VISUALIZATION CHECKS PASSED');
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
