import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const OUT_DIR = path.join(ROOT, 'docs', 'review-life-followup');
fs.mkdirSync(OUT_DIR, { recursive: true });

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 16);
}

const ts = new Date().toISOString().replace(/[:.]/g, '-');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-followup-ui-'));
const dbPath = path.join(tmpDir, 'test.sqlite');

const srv = createMondstadtRpgServer({
  dbPath,
  dataPath: path.join(tmpDir, 'user_data.json'),
  configPath: path.join(tmpDir, 'app_config.json'),
  assetsDir: path.join(tmpDir, 'assets'),
});

let browser;
try {
  const { port } = await srv.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const reqJson = async (urlPath, method = 'GET', body = null) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  // Seed a fresh actor + public scene via studio API so the gamelet settlement is genuinely public
  const g0 = await reqJson('/api/gallery');
  const s0 = await reqJson('/api/studio/state');
  const epoch = s0.data.epoch || 'initial';

  const sc = await reqJson('/api/studio/action', 'POST', {
    op: 'create_scene', id: 'sc_pub_ui', name: '风起广场', visibility: 'public',
    expectedRev: s0.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset, epoch,
  });
  assert.equal(sc.status, 200);

  const ac = await reqJson('/api/studio/action', 'POST', {
    op: 'create_actor', id: 'oc_followup_ui', name: '安柏', archetype: '侦察骑士', sceneId: 'sc_pub_ui',
    expectedRev: sc.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset, epoch,
  });
  assert.equal(ac.status, 200);
  const actor = { id: 'oc_followup_ui' };

  const launch = await reqJson('/api/studio/action', 'POST', {
    op: 'launch_gamelet', type: 'wits_duel', actorId: actor.id, sceneId: 'sc_pub_ui',
    expectedRev: ac.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset,
    epoch, commandId: 'ui_launch_1',
  });
  assert.equal(launch.status, 200);

  for (let i = 0; i < 12; i++) {
    const cur = await reqJson('/api/studio/state');
    if (!cur.data.activeGamelet || cur.data.activeGamelet.settled) break;
    const step = await reqJson('/api/studio/action', 'POST', {
      op: 'step_gamelet', playerMove: 'feint',
      instanceId: cur.data.activeGamelet.instanceId,
      expectedRev: cur.data.studioRev, projectId: g0.data.projectId, preset: g0.data.preset,
      epoch, commandId: `ui_step_${i}`,
    });
    if (step.status !== 200) break;
  }

  const galleryUrl = `${baseUrl}/oc-gallery?actorId=${encodeURIComponent(actor.id)}`;
  const gCheck = await reqJson('/api/gallery');
  const seededActor = gCheck.data.actors.find((a) => a.id === actor.id);
  const sCheck = await reqJson('/api/studio/state');
  assert.equal(
    seededActor?.nextStepPreview?.selected,
    'gamelet',
    `Expected gamelet preview, got ${JSON.stringify({
      preview: seededActor?.nextStepPreview,
      actorId: actor.id,
      sceneId: seededActor?.sceneId,
      activeGamelet: sCheck.data.activeGamelet,
      gameletEvents: sCheck.data.gameletEvents,
    })}`,
  );

  browser = await chromium.launch({
    headless: true,
    channel: 'msedge',
  });

  // Desktop 1280x800
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const deskPage = await deskCtx.newPage();
  const deskErrors = [];
  deskPage.on('pageerror', (e) => deskErrors.push(e.message));
  await deskPage.goto(galleryUrl, { waitUntil: 'networkidle' });
  await deskPage.waitForSelector('#oc-next-step-preview');

  const previewBefore = await deskPage.textContent('#oc-next-step-preview');
  assert.ok(previewBefore.includes('公开对局'), `Expected gamelet badge in preview, got: ${previewBefore}`);

  const desktopBeforePath = path.join(OUT_DIR, `desktop-preview-${ts}.png`);
  await deskPage.screenshot({ path: desktopBeforePath, fullPage: true });

  // Mobile 390x844 (still before consuming, to capture gamelet preview cleanly)
  const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const mobPage = await mobCtx.newPage();
  const mobErrors = [];
  mobPage.on('pageerror', (e) => mobErrors.push(e.message));
  await mobPage.goto(galleryUrl, { waitUntil: 'networkidle' });
  await mobPage.waitForSelector('#oc-next-step-preview');
  const mobilePreview = await mobPage.textContent('#oc-next-step-preview');
  assert.ok(mobilePreview.includes('公开对局'), `Expected mobile preview to show gamelet, got: ${mobilePreview}`);
  const mobilePath = path.join(OUT_DIR, `mobile-preview-${ts}.png`);
  await mobPage.screenshot({ path: mobilePath, fullPage: true });

  // Confirm explicit soloStep in desktop UI -> consumes once & switches back to routine
  await deskPage.click('#oc-solo-step');
  await deskPage.waitForFunction(() => {
    const el = document.querySelector('#oc-next-step-preview');
    return el && !el.classList.contains('is-gamelet');
  }, { timeout: 10000 });
  const afterConfirmText = await deskPage.textContent('#oc-next-step-preview');
  const statusActivity = await deskPage.textContent('.oc-activity');
  assert.ok(afterConfirmText.includes('日常节奏'), `Expected routine after consuming once, got: ${afterConfirmText}`);

  // Reload and verify it stays routine (no repeated consumption)
  await deskPage.reload({ waitUntil: 'networkidle' });
  await deskPage.waitForSelector('#oc-next-step-preview');
  const afterReloadText = await deskPage.textContent('#oc-next-step-preview');
  assert.ok(afterReloadText.includes('日常节奏'), `Expected routine after reload, got: ${afterReloadText}`);

  const desktopAfterPath = path.join(OUT_DIR, `desktop-after-${ts}.png`);
  await deskPage.screenshot({ path: desktopAfterPath, fullPage: true });

  assert.equal(deskErrors.length, 0, `Desktop page errors: ${deskErrors.join('; ')}`);
  assert.equal(mobErrors.length, 0, `Mobile page errors: ${mobErrors.join('; ')}`);

  const hashes = {
    'src/core/life.mjs': sha256(path.join(ROOT, 'src/core/life.mjs')),
    'src/ui/routes/life_routes.mjs': sha256(path.join(ROOT, 'src/ui/routes/life_routes.mjs')),
    'src/ui/static/oc_gallery.js': sha256(path.join(ROOT, 'src/ui/static/oc_gallery.js')),
    'src/ui/static/oc_gallery.css': sha256(path.join(ROOT, 'src/ui/static/oc_gallery.css')),
  };
  const proof = {
    timestamp: ts,
    url: galleryUrl,
    actorId: actor.id,
    sourceRef: seededActor.nextStepPreview.sourceRef,
    desktopBeforeScreenshot: desktopBeforePath,
    desktopAfterScreenshot: desktopAfterPath,
    mobileScreenshot: mobilePath,
    previewBefore: previewBefore.trim(),
    activityAfterConfirm: statusActivity.trim(),
    previewAfterConfirm: afterConfirmText.trim(),
    previewAfterReload: afterReloadText.trim(),
    sourceHashes: hashes,
  };
  const proofPath = path.join(OUT_DIR, `proof-${ts}.json`);
  fs.writeFileSync(proofPath, JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof, null, 2));
} finally {
  if (browser) await browser.close();
  await srv.stop();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
