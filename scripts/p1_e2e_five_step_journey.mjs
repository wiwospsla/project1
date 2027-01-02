import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const require = createRequire(import.meta.url);
const PW_CORE_PATH = process.env.P1_PW_CORE_PATH
  || 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const STEPS = ['home', 'create-oc', 'story-map', 'director', 'publish'];
const VIEWPORT = { width: 1280, height: 800 };
const EXPECT_FAIL = process.env.P1_JOURNEY_EXPECT_FAIL === '1';

function timestampTag() {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`
    + `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

function resolveShotDir() {
  if (process.env.P1_SHOT_DIR && process.env.P1_SHOT_DIR.trim()) {
    return resolve(process.env.P1_SHOT_DIR.trim());
  }
  const repoRoot = resolve(import.meta.dirname, '..');
  return join(repoRoot, 'artifacts', `e2e-five-step-${timestampTag()}`);
}

function loadPlaywright() {
  if (!existsSync(PW_CORE_PATH)) {
    return {
      ok: false,
      reason: `playwright-core not found at ${PW_CORE_PATH}`,
    };
  }
  try {
    const pw = require(PW_CORE_PATH);
    if (!pw?.chromium?.launch) {
      return {
        ok: false,
        reason: `playwright-core at ${PW_CORE_PATH} missing chromium.launch`,
      };
    }
    return { ok: true, chromium: pw.chromium };
  } catch (err) {
    return {
      ok: false,
      reason: `failed to load playwright-core: ${err?.message || String(err)}`,
    };
  }
}

async function launchEdge(chromium) {
  const executablePath = EDGE_CANDIDATES.find((p) => existsSync(p));
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch (primaryErr) {
    if (!executablePath) throw primaryErr;
    return await chromium.launch({ executablePath, headless: true });
  }
}

async function readStudioRev(base) {
  const res = await fetch(`${base}/api/studio/state`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`studioRev unavailable: /api/studio/state HTTP ${res.status}`);
  }
  const data = await res.json();
  if (
    data == null
    || data.studioRev === null
    || data.studioRev === undefined
    || typeof data.studioRev === 'boolean'
    || (typeof data.studioRev === 'string' && !data.studioRev.trim())
  ) {
    throw new Error('studioRev unavailable');
  }
  const rev = Number(data.studioRev);
  if (!Number.isFinite(rev)) {
    throw new Error(`studioRev unavailable: non-numeric value ${JSON.stringify(data.studioRev)}`);
  }
  return rev;
}

async function emitFailure({ page, shotDir, step, reason }) {
  const failShot = join(shotDir, `fail-${step}.png`);
  let url = '';
  let title = '';
  if (page) {
    try { url = page.url() || ''; } catch { /* ignore */ }
    try { title = await page.title(); } catch { /* ignore */ }
    try {
      await page.screenshot({ path: failShot, fullPage: false });
    } catch { /* ignore screenshot error during teardown */ }
  }
  const payload = {
    ok: false,
    step,
    url,
    title,
    reason: String(reason || 'unknown error'),
    screenshot: existsSync(failShot) ? failShot : '',
  };
  console.log(JSON.stringify(payload));
}

async function main() {
  const shotDir = resolveShotDir();
  mkdirSync(shotDir, { recursive: true });

  const pw = loadPlaywright();
  if (!pw.ok) {
    console.log(JSON.stringify({
      ok: false,
      step: 'setup',
      url: '',
      title: '',
      reason: pw.reason,
      screenshot: '',
    }));
    process.exitCode = 1;
    return;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-e2e-five-step-'));
  const server = createMondstadtRpgServer({
    configPath: join(tmpDir, 'app_config.json'),
    dataPath: join(tmpDir, 'user_data.json'),
    dbPath: join(tmpDir, 'e2e_five_step.sqlite'),
    assetsDir: join(tmpDir, 'assets'),
  });

  let browser = null;
  let context = null;
  let page = null;
  let activeStep = 'setup';
  const shots = [];
  const consoleErrors = [];
  const pageErrors = [];
  const stepRevs = {};
  let revBefore = null;
  let revAfterCreate = null;
  let revEnd = null;
  let failed = false;

  const runStep = async (step, fn) => {
    activeStep = step;
    try {
      await fn();
    } catch (err) {
      failed = true;
      await emitFailure({
        page,
        shotDir,
        step,
        reason: err?.message || String(err),
      });
      throw err;
    }
  };

  try {
    const started = await server.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${started.port}`;
    await runStep('setup', async () => {
      revBefore = await readStudioRev(base);
    });

    browser = await launchEdge(pw.chromium);
    context = await browser.newContext({ viewport: VIEWPORT });
    page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!/favicon/i.test(text)) consoleErrors.push(text);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });

    // Step 1: Home page (/)
    await runStep('home', async () => {
      await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
      const galleryLink = page.locator('a[href="/oc-gallery"]').first();
      await galleryLink.waitFor({ state: 'visible' });
      const titleText = await page.title();
      if (!titleText || !titleText.trim()) {
        throw new Error('Home page title is empty');
      }
      const heroOrShell = page.locator('#title, #ss-app, main').first();
      await heroOrShell.waitFor({ state: 'visible' });
      const shotPath = join(shotDir, '01-home.png');
      await page.screenshot({ path: shotPath, fullPage: false });
      shots.push(shotPath);
      const rev = await readStudioRev(base);
      stepRevs.home = rev;
      if (rev !== revBefore) {
        throw new Error(`studioRev mutated before create-oc: ${revBefore} -> ${rev}`);
      }
    });

    // Step 2: Create OC via /oc-gallery form
    const newOcName = '五步回归测试角色';
    await runStep('create-oc', async () => {
      const galleryLink = page.locator('a[href="/oc-gallery"]').first();
      await galleryLink.click();
      await page.waitForURL('**/oc-gallery**');
      await page.locator('#oc-new').waitFor({ state: 'visible' });

      if (EXPECT_FAIL) {
        throw new Error('DELIBERATE_EXPECT_FAIL_STEP_2: P1_JOURNEY_EXPECT_FAIL=1 triggered');
      }

      await page.locator('#oc-new').click();
      await page.locator('#oc-name').waitFor({ state: 'visible' });
      await page.locator('#oc-name').fill(newOcName);
      await page.locator('#oc-role').fill('自动化回归测试员');
      await page.locator('#oc-create').click();

      await page.locator('.oc-card', { hasText: newOcName }).first().waitFor({ state: 'visible' });
      const galleryCheck = await page.evaluate(async (name) => {
        const res = await fetch('/api/gallery?timelineLimit=1', { cache: 'no-store' });
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        const data = await res.json();
        const found = Array.isArray(data?.actors) && data.actors.some((a) => a?.name === name);
        return {
          ok: found,
          count: Array.isArray(data?.actors) ? data.actors.length : 0,
          studioRev: data?.studioRev,
        };
      }, newOcName);
      if (!galleryCheck.ok) {
        throw new Error(`Created OC "${newOcName}" missing in /api/gallery (${galleryCheck.reason || 'not found'})`);
      }

      const shotPath = join(shotDir, '02-create-oc.png');
      await page.screenshot({ path: shotPath, fullPage: false });
      shots.push(shotPath);
      const rev = await readStudioRev(base);
      stepRevs['create-oc'] = rev;
      revAfterCreate = rev;
      if (revAfterCreate !== revBefore + 1) {
        throw new Error(
          `studioRev must increment by exactly +1 on create-oc: expected ${revBefore + 1}, got ${revAfterCreate} (before=${revBefore})`,
        );
      }
    });

    // Step 3: Story Map (/story-map)
    await runStep('story-map', async () => {
      await page.goto(`${base}/story-map`, { waitUntil: 'domcontentloaded' });
      await page.locator('#ss-app[data-studio-rev]').waitFor({ state: 'attached' });
      const workbench = page.locator('#ss-st-workbench');
      const navStory = page.locator('[data-ss-cat="story_process"]').first();
      if (!(await workbench.isVisible().catch(() => false)) && await navStory.isVisible().catch(() => false)) {
        await navStory.click();
      }
      await workbench.waitFor({ state: 'visible' });
      const graphWrap = page.locator('#ss-st-cy, #ss-st-svg').first();
      await graphWrap.waitFor({ state: 'visible' });
      await graphWrap.scrollIntoViewIfNeeded();

      const mapNodes = page.locator('#ss-st-svg [data-graph-node-id]');
      const svgNodeCount = await mapNodes.count();
      if (svgNodeCount > 0) {
        await mapNodes.first().click();
      } else {
        const focusBtn = page.locator('#ss-st-graph-focus, #ss-st-graph-zoom-in, #ss-st-graph-fit').first();
        if (await focusBtn.isVisible().catch(() => false)) {
          await focusBtn.click();
        } else {
          const box = await graphWrap.boundingBox();
          if (!box || box.width <= 0 || box.height <= 0) {
            throw new Error('Story map graph container has zero bounding box');
          }
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        }
      }
      const shotPath = join(shotDir, '03-story-map.png');
      await page.screenshot({ path: shotPath, fullPage: false });
      shots.push(shotPath);
      const rev = await readStudioRev(base);
      stepRevs['story-map'] = rev;
      if (rev !== revAfterCreate) {
        throw new Error(`studioRev mutated after create-oc: ${revAfterCreate} -> ${rev}`);
      }
    });

    // Step 4: Director (/director)
    await runStep('director', async () => {
      await page.goto(`${base}/director`, { waitUntil: 'domcontentloaded' });
      await page.locator('#status').waitFor({ state: 'visible' });
      await page.waitForFunction(
        () => (document.querySelector('#status')?.textContent || '').includes('版本'),
      );
      await page.locator('#example').click();
      await page.locator('#generate').click();
      await page.waitForFunction(() => document.querySelectorAll('#cards > *').length > 0);
      await page.locator('#tl-mode-multi').click();
      await page.locator('#tl-multi-view').waitFor({ state: 'visible' });
      const shotPath = join(shotDir, '04-director.png');
      await page.screenshot({ path: shotPath, fullPage: false });
      shots.push(shotPath);
      const rev = await readStudioRev(base);
      stepRevs.director = rev;
      if (rev !== revAfterCreate) {
        throw new Error(`studioRev mutated after create-oc: ${revAfterCreate} -> ${rev}`);
      }
    });

    // Step 5: Publish via /director publish dialog (#share)
    await runStep('publish', async () => {
      const shareBtn = page.locator('#share');
      await shareBtn.waitFor({ state: 'visible' });
      const shareDisabled = await shareBtn.isDisabled();
      if (shareDisabled) {
        throw new Error('#share button is disabled on /director after generating shots');
      }
      await shareBtn.click();
      const dlg = page.locator('#publish-dialog');
      await dlg.waitFor({ state: 'visible' });
      const confirmBox = page.locator('#publish-confirm-rights');
      await confirmBox.check();
      const submitBtn = page.locator('#publish-submit');
      await page.waitForFunction(() => {
        const el = document.querySelector('#publish-submit');
        return Boolean(el && !el.disabled);
      });
      await submitBtn.click();
      const resBox = page.locator('#publish-result');
      await resBox.waitFor({ state: 'visible', timeout: 20000 });
      const resText = (await page.locator('#publish-result-text').textContent() || '').trim();
      if (!resText) {
        throw new Error('#publish-result-text is empty after export');
      }
      const shotPath = join(shotDir, '05-publish.png');
      await page.screenshot({ path: shotPath, fullPage: false });
      shots.push(shotPath);
      const rev = await readStudioRev(base);
      stepRevs.publish = rev;
      if (rev !== revAfterCreate) {
        throw new Error(`studioRev mutated after create-oc: ${revAfterCreate} -> ${rev}`);
      }
    });

    // Check final studioRev transition invariants
    await runStep('studioRev', async () => {
      revEnd = await readStudioRev(base);
      if (revAfterCreate !== revBefore + 1) {
        throw new Error(
          `studioRev must increment by exactly +1 on create-oc: expected ${revBefore + 1}, got ${revAfterCreate} (before=${revBefore})`,
        );
      }
      if (revEnd !== revAfterCreate) {
        throw new Error(`studioRev mutated after create-oc: ${revAfterCreate} -> ${revEnd}`);
      }
    });

    console.log(JSON.stringify({
      ok: true,
      steps: STEPS,
      revBefore,
      revAfterCreate,
      revEnd,
      stepRevs,
      shots,
      consoleErrors,
      pageErrors,
    }));
  } catch {
    if (!failed) {
      await emitFailure({
        page,
        shotDir,
        step: activeStep,
        reason: 'Unexpected failure outside runStep',
      });
    }
    process.exitCode = 1;
  } finally {
    try { await context?.close(); } catch { /* ignore */ }
    try { await browser?.close(); } catch { /* ignore */ }
    try { await server.stop(); } catch { /* ignore */ }
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main();
