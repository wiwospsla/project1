import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const require = createRequire(import.meta.url);
const PW_CORE_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

function timestampFolder() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeServer(tmpDir) {
  return createMondstadtRpgServer({
    dbPath: path.join(tmpDir, 'invite_journey.sqlite'),
    dataPath: path.join(tmpDir, 'user_data.json'),
    configPath: path.join(tmpDir, 'app_config.json'),
    assetsDir: path.join(tmpDir, 'assets'),
  });
}

async function waitForTransition(page, ms = 260) {
  await page.waitForTimeout(ms);
}

async function measureContrast(page, selector, label) {
  const res = await page.evaluate((sel) => {
    function parseRgb(color) {
      const m = String(color || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    }
    function blend(fg, bg) {
      const a = fg.a + bg.a * (1 - fg.a);
      if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
      return {
        r: Math.round((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a),
        g: Math.round((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a),
        b: Math.round((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a),
        a: 1,
      };
    }
    function effectiveBg(el) {
      let cur = el;
      const layers = [];
      while (cur && cur.nodeType === 1) {
        const bg = parseRgb(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0) layers.push(bg);
        cur = cur.parentElement;
      }
      let out = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) {
        out = blend(layers[i], out);
      }
      return out;
    }
    function relLum({ r, g, b }) {
      const s = [r, g, b].map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    }
    function ratio(c1, c2) {
      const l1 = relLum(c1);
      const l2 = relLum(c2);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
    }

    const el = document.querySelector(sel);
    if (!el) return null;
    const bg = effectiveBg(el);
    const fg = parseRgb(getComputedStyle(el).color);
    const rect = el.getBoundingClientRect();
    return {
      text: el.textContent?.trim().slice(0, 60) || '',
      fg,
      bg,
      rawBg: getComputedStyle(el).backgroundColor,
      rawColor: getComputedStyle(el).color,
      ratio: fg ? ratio(fg, bg) : 0,
      visible: rect.width > 0 && rect.height > 0,
      box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    };
  }, selector);

  assert.ok(res, `Element not found for contrast check: ${label} (${selector})`);
  assert.ok(res.visible, `Element not visible for contrast check: ${label} (${selector})`);
  assert.ok(res.ratio >= 4.5, `Contrast < 4.5:1 for ${label}: got ${res.ratio}:1 (fg=${res.rawColor}, bg=${res.rawBg})`);
  return { label, selector, ...res };
}

async function runContrastSweep(page, prefix) {
  const results = [];
  const cardSel = '.oc-card[aria-pressed="true"]';
  const titleSel = `${cardSel} b`;
  const subSel = `${cardSel} small`;

  // Rest state after selection & CSS transition
  await page.locator(cardSel).scrollIntoViewIfNeeded();
  await waitForTransition(page, 260);
  results.push(await measureContrast(page, titleSel, `${prefix}_card_title_rest`));
  results.push(await measureContrast(page, subSel, `${prefix}_card_subtitle_rest`));

  // Hover state (user-reported pale selected OC card)
  await page.locator(cardSel).hover();
  await waitForTransition(page, 260);
  results.push(await measureContrast(page, titleSel, `${prefix}_card_title_hover`));
  results.push(await measureContrast(page, subSel, `${prefix}_card_subtitle_hover`));

  // Focus-visible state via keyboard focus
  await page.locator(cardSel).focus();
  await waitForTransition(page, 260);
  results.push(await measureContrast(page, titleSel, `${prefix}_card_title_focus`));
  results.push(await measureContrast(page, subSel, `${prefix}_card_subtitle_focus`));

  // Primary action button rest & hover if present
  const primaryLoc = page.locator('#oc-gallery button.oc-primary:enabled').first();
  if (await primaryLoc.count() > 0 && await primaryLoc.isVisible()) {
    const pSel = '#oc-gallery button.oc-primary:enabled';
    results.push(await measureContrast(page, pSel, `${prefix}_primary_rest`));
    await primaryLoc.hover();
    await waitForTransition(page, 260);
    results.push(await measureContrast(page, pSel, `${prefix}_primary_hover`));
  }

  return results;
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-rel-invite-journey-'));
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const outDir = path.join(repoRoot, 'docs', 'review-relationship-invite', timestampFolder());
  fs.mkdirSync(outDir, { recursive: true });

  const server = makeServer(tmpDir);
  const { port } = await server.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  const targetActor = 'venti';
  const url = `${baseUrl}/oc-gallery?actorId=${encodeURIComponent(targetActor)}`;

  const { chromium } = require(PW_CORE_PATH);
  const executablePath = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  assert.ok(executablePath, 'Microsoft Edge executable not found');

  const manifest = {
    acceptance: '8c112e06-7a5a-4463-afc2-2c41e6e98a1d',
    url,
    outDir,
    executedAt: new Date().toISOString(),
    viewports: [],
    steps: [],
    contrastChecks: [],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    sourcesSha256: {},
  };

  for (const rel of [
    'src/ui/static/oc_gallery.css',
    'src/ui/static/subject_panel.css',
    'src/ui/static/oc_gallery.js',
    'src/core/life.mjs',
    'src/core/experience_view.mjs',
    'src/ui/routes/life_routes.mjs',
    'scripts/relationship_invite_journey.mjs',
  ]) {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs)) manifest.sourcesSha256[rel] = sha256File(abs);
  }

  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });

    // --- DESKTOP 1280x900 ---
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await desktopCtx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') manifest.consoleErrors.push(`[desktop] ${m.text()}`); });
    page.on('pageerror', (e) => manifest.pageErrors.push(`[desktop] ${e.message}`));

    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('.oc-card[aria-pressed="true"]', { timeout: 10000 });
    manifest.viewports.push({ name: 'desktop', width: 1280, height: 900, url });

    // 1. Click selected card to ensure post-click + transition + hover contrast
    await page.locator('.oc-card[aria-pressed="true"]').click();
    await waitForTransition(page, 260);
    manifest.contrastChecks.push(...await runContrastSweep(page, 'desktop_initial'));

    const shot1 = path.join(outDir, '01-desktop-selected-hover.png');
    await page.locator('.oc-card[aria-pressed="true"]').hover();
    await waitForTransition(page, 260);
    await page.screenshot({ path: shot1, fullPage: false });
    manifest.screenshots.push({ name: path.basename(shot1), viewport: '1280x900', url: page.url(), step: 'selected-card-hover' });

    // 2. Shared interaction via real UI click -> preview appears
    const trainBtn = page.locator('#oc-gallery button', { hasText: '专项训练' }).first();
    const quietBtn = page.locator('#oc-gallery button', { hasText: '安静陪坐' }).first();
    if (await quietBtn.count() > 0) {
      await quietBtn.click();
      manifest.steps.push('clicked shared interaction: 安静陪坐');
    } else if (await trainBtn.count() > 0) {
      await trainBtn.click();
      manifest.steps.push('clicked shared interaction: 专项训练');
    } else {
      throw new Error('Could not find shared interaction button on OC gallery today tab');
    }
    await waitForTransition(page, 400);
    await page.waitForFunction(() => document.body.innerText.includes('下次世界步：'), { timeout: 10000 });
    manifest.steps.push('verified invitation preview visible');

    const shot2 = path.join(outDir, '02-desktop-after-interaction-preview.png');
    await page.screenshot({ path: shot2, fullPage: false });
    manifest.screenshots.push({ name: path.basename(shot2), viewport: '1280x900', url: page.url(), step: 'shared-interaction-preview' });

    // 3. World step -> open invitation
    await page.locator('#oc-step').click();
    await page.waitForSelector('#oc-book', { timeout: 10000 });
    manifest.steps.push('clicked world step (#oc-step) and saw open invitation (#oc-book)');
    manifest.contrastChecks.push(...await runContrastSweep(page, 'desktop_invite_open'));

    const shot3 = path.join(outDir, '03-desktop-invite-open.png');
    await page.screenshot({ path: shot3, fullPage: false });
    manifest.screenshots.push({ name: path.basename(shot3), viewport: '1280x900', url: page.url(), step: 'invite-open' });

    // 4. Book invitation -> cancel or attend button appears
    await page.locator('#oc-book').click();
    await page.waitForSelector('#oc-cancel-plan', { timeout: 10000 });
    manifest.steps.push('clicked #oc-book -> booked state visible (#oc-cancel-plan)');

    // 5. Cancel invitation -> verify state persists after reload
    await page.locator('#oc-cancel-plan').click();
    await waitForTransition(page, 400);
    manifest.steps.push('clicked #oc-cancel-plan');

    const shot4 = path.join(outDir, '04-desktop-after-cancel.png');
    await page.screenshot({ path: shot4, fullPage: false });
    manifest.screenshots.push({ name: path.basename(shot4), viewport: '1280x900', url: page.url(), step: 'after-cancel' });

    // 6. Reload and confirm no stale open invite returns and selected card stays visible with good contrast
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.oc-card[aria-pressed="true"]', { timeout: 10000 });
    const bookAfterReload = await page.locator('#oc-book').count();
    assert.equal(bookAfterReload, 0, 'Open invitation should not reappear after cancel + reload');
    manifest.steps.push('reloaded page and confirmed cancel persisted');
    manifest.contrastChecks.push(...await runContrastSweep(page, 'desktop_reloaded'));

    await desktopCtx.close();

    // --- MOBILE 390x844 ---
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const mPage = await mobileCtx.newPage();
    mPage.on('console', (m) => { if (m.type() === 'error') manifest.consoleErrors.push(`[mobile] ${m.text()}`); });
    mPage.on('pageerror', (e) => manifest.pageErrors.push(`[mobile] ${e.message}`));

    await mPage.goto(url, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('.oc-card[aria-pressed="true"]', { timeout: 10000 });
    manifest.viewports.push({ name: 'mobile', width: 390, height: 844, url });

    // Tap selected card to test touch/active/focus state
    await mPage.locator('.oc-card[aria-pressed="true"]').tap();
    await waitForTransition(mPage, 260);
    manifest.contrastChecks.push(...await runContrastSweep(mPage, 'mobile_selected'));

    const shot5 = path.join(outDir, '05-mobile-selected-card.png');
    await mPage.screenshot({ path: shot5, fullPage: false });
    manifest.screenshots.push({ name: path.basename(shot5), viewport: '390x844', url: mPage.url(), step: 'mobile-selected-card' });

    await mobileCtx.close();
  } finally {
    if (browser) await browser.close();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(manifest.pageErrors.length, 0, `Page errors detected: ${manifest.pageErrors.join('; ')}`);
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(JSON.stringify({
    ok: true,
    outDir,
    manifestPath,
    steps: manifest.steps,
    contrastCount: manifest.contrastChecks.length,
    minContrast: Math.min(...manifest.contrastChecks.map((c) => c.ratio)),
    screenshots: manifest.screenshots.map((s) => s.name),
    consoleErrors: manifest.consoleErrors.length,
    pageErrors: manifest.pageErrors.length,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
