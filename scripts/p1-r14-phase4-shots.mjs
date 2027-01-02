// scripts/p1-r14-phase4-shots.mjs
// Captures real desktop (1280x900) and mobile (390x844) screenshots of /story-map and /world
// using vendored playwright-core connected to local Microsoft Edge.
// Output directory: D:/DeepSeekHarness/validation-logs/r14-phase4/ (not tracked in git).

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const PW_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DEFAULT_OUT = 'D:/DeepSeekHarness/validation-logs/r14-phase4';

const SIZES = [
  { name: 'desktop', width: 1280, height: 900, isMobile: false, deviceScaleFactor: 1 },
  { name: 'mobile', width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 },
];

const ROUTES = ['/story-map', '/world'];

function parseArg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function resolveTargetUrl() {
  const urlArg = parseArg('--url', '');
  const portArg = parseArg('--port', '');
  if (urlArg) return { baseUrl: urlArg.replace(/\/$/, ''), server: null };
  if (portArg) return { baseUrl: `http://127.0.0.1:${portArg}`, server: null };
  const { createMondstadtRpgServer } = await import('../src/ui/mondstadt_rpg_server.mjs');
  const dir = mkdtempSync(resolve(tmpdir(), 'p1-r14-p4-shots-'));
  const server = createMondstadtRpgServer({
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    safeMode: true,
  });
  const { port } = await server.start(0);
  server.__cleanupDir = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

async function main() {
  const outDir = parseArg('--out', DEFAULT_OUT);
  mkdirSync(outDir, { recursive: true });
  const { chromium } = require(PW_PATH);
  const { baseUrl, server } = await resolveTargetUrl();
  const manifest = [];
  let browser;
  try {
    const launchOpts = { headless: true };
    if (existsSync(EDGE_PATH)) launchOpts.executablePath = EDGE_PATH;
    browser = await chromium.launch(launchOpts);

    for (const route of ROUTES) {
      const slug = route.replace(/^\//, '').replace(/[^a-z0-9_-]/gi, '-') || 'home';
      for (const size of SIZES) {
        const ctx = await browser.newContext({
          viewport: { width: size.width, height: size.height },
          isMobile: size.isMobile,
          deviceScaleFactor: size.deviceScaleFactor,
        });
        const page = await ctx.newPage();
        const url = `${baseUrl}${route}`;
        await page.goto(url, { waitUntil: 'networkidle' });
        if (route === '/story-map') {
          await page.waitForSelector('#smv-factor-grid .smv-factor-node', { timeout: 15000 }).catch(() => {});
        } else {
          await page.waitForSelector('#ss-app.is-stripped-shell', { timeout: 15000 }).catch(() => {});
        }
        await page.waitForTimeout(400);
        const metrics = await page.evaluate(() => ({
          title: document.title,
          innerWidth: window.innerWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          factorNodes: document.querySelectorAll('#smv-factor-grid .smv-factor-node').length,
          fsmNodes: document.querySelectorAll('#smv-fsm-svg .smv-fsm-node').length,
        }));
        const file = join(outDir, `${slug}-${size.name}.png`);
        await page.screenshot({ path: file, fullPage: true });
        manifest.push({ route, url, size: size.name, file, metrics });

        if (route === '/story-map' && metrics.factorNodes > 0) {
          await page.click('#smv-factor-grid .smv-factor-node[data-factor-kind="structure"]');
          await page.waitForSelector('#smv-inspector-close', { timeout: 5000 });
          await page.click('#smv-inspector-close');
          await page.waitForTimeout(200);
          const closedMetrics = await page.evaluate(() => {
            const panel = document.getElementById('smv-factors-panel');
            const selected = document.querySelector('#smv-factor-grid .smv-factor-node.is-selected');
            return {
              inspectorPresent: Boolean(document.getElementById('smv-factor-inspector')),
              panelOpen: panel?.getAttribute('data-inspector-open') || '',
              inspectedKind: panel?.getAttribute('data-inspected-kind') || '',
              inspectedId: panel?.getAttribute('data-inspected-id') || '',
              selectedKind: selected?.getAttribute('data-factor-kind') || '',
              selectedAttr: selected?.getAttribute('data-selected') || '',
            };
          });
          const closedFile = join(outDir, `${slug}-${size.name}-inspector-closed.png`);
          await page.screenshot({ path: closedFile, fullPage: true });
          manifest.push({
            route,
            url,
            size: `${size.name}-inspector-closed`,
            file: closedFile,
            metrics: { ...metrics, ...closedMetrics },
          });

          // R15 Phase 2: 4-axis panel screenshots (desktop captures every axis; mobile captures active axis).
          const hasFourAxis = await page.evaluate(() => Boolean(document.getElementById('smv-four-axis-panel')));
          if (hasFourAxis) {
            const axesToShot = size.name === 'desktop'
              ? ['shot_order', 'world_causality', 'character_knowledge', 'audience_view']
              : ['audience_view'];
            for (const axisId of axesToShot) {
              await page.click(`#smv-axis-tab-${axisId}`);
              await page.waitForSelector(`#smv-axis-json-${axisId}`, { timeout: 10000 }).catch(() => {});
              await page.waitForTimeout(200);
              const axisPanel = await page.$('#smv-four-axis-panel');
              const axisFile = size.name === 'desktop'
                ? join(outDir, `${slug}-${size.name}-four-axis-${axisId}.png`)
                : join(outDir, `${slug}-${size.name}-four-axis.png`);
              if (axisPanel) {
                await axisPanel.scrollIntoViewIfNeeded().catch(() => {});
                await page.waitForTimeout(150);
                await axisPanel.screenshot({ path: axisFile });
              } else {
                await page.screenshot({ path: axisFile, fullPage: true });
              }
              const axisMetrics = await page.evaluate((curAxis) => {
                const p = document.getElementById('smv-four-axis-panel');
                const svg = document.getElementById(`smv-axis-svg-${curAxis}`);
                return {
                  activeAxis: p?.getAttribute('data-active-axis') || '',
                  activeViewer: p?.getAttribute('data-active-viewer') || '',
                  nodeCount: svg ? svg.querySelectorAll('.smv-axis-node').length : 0,
                  overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                };
              }, axisId);
              manifest.push({
                route,
                url,
                size: size.name === 'desktop' ? `${size.name}-four-axis-${axisId}` : `${size.name}-four-axis`,
                file: axisFile,
                metrics: axisMetrics,
              });
            }
          }

          // R15 Phase 3: blind review panel screenshot (desktop 1280x900 & mobile 390x844).
          const qrPanel = await page.$('#qr-blind-review-panel');
          if (qrPanel) {
            await page.waitForSelector('#qr-pair-grid .qr-card', { timeout: 10000 }).catch(() => {});
            await qrPanel.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(200);
            const qrFile = join(outDir, `${slug}-${size.name}-blind-review.png`);
            await qrPanel.screenshot({ path: qrFile });
            const qrMetrics = await page.evaluate(() => ({
              cardCount: document.querySelectorAll('#qr-pair-grid .qr-card').length,
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            }));
            manifest.push({
              route,
              url,
              size: `${size.name}-blind-review`,
              file: qrFile,
              metrics: qrMetrics,
            });
          }
        }
        await ctx.close();
      }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) {
      await server.stop().catch(() => {});
      server.__cleanupDir?.();
    }
  }

  writeFileSync(
    join(outDir, 'manifest.json'),
    JSON.stringify({ baseUrl, at: new Date().toISOString(), shots: manifest }, null, 2),
    'utf8',
  );
  console.log(JSON.stringify({ outDir, count: manifest.length, shots: manifest }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
