import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createDefaultOcGraph } from '../src/core/oc_mind_engine.mjs';

const require = createRequire(import.meta.url);
const PW_CORE_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

async function reqJson(baseUrl, urlPath, method = 'GET', body = undefined) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, data: await res.json() };
}

function makeServer(tmpDir) {
  return createMondstadtRpgServer({
    dbPath: path.join(tmpDir, 'journey.sqlite'),
    dataPath: path.join(tmpDir, 'user_data.json'),
    configPath: path.join(tmpDir, 'app_config.json'),
    assetsDir: path.join(tmpDir, 'assets'),
  });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readOcGraphKv(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT value FROM rp_kv WHERE key = 'oc_mind_graph_state'").get();
  } finally {
    db.close();
  }
}

function timestampFolder() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

async function runUiJourney(baseUrl, actorId, outDir) {
  const { chromium } = require(PW_CORE_PATH);
  const executablePath = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  assert.ok(executablePath, 'Microsoft Edge executable not found');

  const url = `${baseUrl}/oc-gallery?actorId=${encodeURIComponent(actorId)}`;
  const viewports = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ];
  const screenshots = [];
  const consoleErrors = [];
  const pageErrors = [];
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    // 1. Desktop: verify personality preview, raw English slot absence, stale 409 UI refresh, click solo-step, reload
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await desktopCtx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('#oc-next-step-preview:not([hidden])', { timeout: 10000 });

    const previewBefore = await page.locator('#oc-next-step-preview').innerText();
    assert.ok(previewBefore.includes('公开人格倾向'), `Expected personality badge in preview, got: ${previewBefore}`);
    assert.ok(previewBefore.includes('下一步预演'), `Expected next-step kicker in preview, got: ${previewBefore}`);
    assert.ok(!/\b(morning|afternoon|dusk|night)\b/.test(previewBefore), `Raw English slot leaked in preview: ${previewBefore}`);
    assert.ok(!previewBefore.includes('JOURNEY_SECRET_'), 'Secret token leaked into preview UI');

    const scheduleHintBefore = await page.locator('.oc-schedule-box .oc-hint').first().innerText();
    assert.ok(scheduleHintBefore.includes('当前时段：') && scheduleHintBefore.includes('下一步时段：'),
      `Expected distinct current/next slot labels, got: ${scheduleHintBefore}`);

    const desktopBeforePath = path.join(outDir, 'jean_personality_before_desktop_1280x900.png');
    await page.screenshot({ path: desktopBeforePath, fullPage: false });
    screenshots.push({ name: 'desktop_before', path: desktopBeforePath, width: 1280, height: 900, url });

    // Record soloStep POST bodies
    const soloReqBodies = [];
    page.on('request', (req) => {
      if (req.url().endsWith('/api/life') && req.method() === 'POST') {
        try {
          const parsed = JSON.parse(req.postData() || '{}');
          if (parsed.op === 'soloStep') soloReqBodies.push(parsed);
        } catch { /* ignore */ }
      }
    });

    await page.locator('#oc-solo-step').click();
    await page.waitForFunction(() => {
      const txt = document.querySelector('#oc-live')?.textContent || '';
      return txt.includes('生活第 1 步');
    }, null, { timeout: 10000 });

    const soloReqBody = soloReqBodies[0];
    assert.ok(soloReqBody, 'Expected UI solo-step click to POST /api/life');
    assert.ok('expectedOcGraphRev' in soloReqBody && typeof soloReqBody.expectedOcGraphRev === 'string',
      `Expected UI soloStep request to pass expectedOcGraphRev, got: ${JSON.stringify(soloReqBody)}`);

    const bubbleAfterStep = await page.locator('.oc-bubble').innerText();
    assert.ok(!bubbleAfterStep.includes('下一步时段'), `Committed bubble must not say 下一步时段: ${bubbleAfterStep}`);
    assert.ok(!/\b(morning|afternoon|dusk|night)\b/.test(bubbleAfterStep), `Raw English slot leaked in bubble: ${bubbleAfterStep}`);

    const desktopAfterPath = path.join(outDir, 'jean_personality_after_step_desktop_1280x900.png');
    await page.screenshot({ path: desktopAfterPath, fullPage: false });
    screenshots.push({ name: 'desktop_after_step', path: desktopAfterPath, width: 1280, height: 900, url });

    // Reload and confirm persisted state survives
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#oc-live', { timeout: 10000 });
    const liveAfterReload = await page.locator('#oc-live').innerText();
    assert.ok(liveAfterReload.includes('生活第 1 步'), `Expected persisted lifeTick=1 after reload, got: ${liveAfterReload}`);
    const desktopReloadPath = path.join(outDir, 'jean_personality_reloaded_desktop_1280x900.png');
    await page.screenshot({ path: desktopReloadPath, fullPage: false });
    screenshots.push({ name: 'desktop_reloaded', path: desktopReloadPath, width: 1280, height: 900, url });
    await desktopCtx.close();

    // 2. Mobile (390x844): verify clean layout and personality preview visible
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mPage = await mobileCtx.newPage();
    mPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    mPage.on('pageerror', (e) => pageErrors.push(e.message));
    await mPage.goto(url, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('#oc-next-step-preview:not([hidden])', { timeout: 10000 });
    const mobilePreview = await mPage.locator('#oc-next-step-preview').innerText();
    assert.ok(!/\b(morning|afternoon|dusk|night)\b/.test(mobilePreview), `Raw English slot leaked on mobile: ${mobilePreview}`);
    await mPage.locator('#oc-next-step-preview').scrollIntoViewIfNeeded();
    const mobilePath = path.join(outDir, 'jean_personality_mobile_390x844.png');
    await mPage.screenshot({ path: mobilePath, fullPage: false });
    screenshots.push({ name: 'mobile_reloaded', path: mobilePath, width: 390, height: 844, url });
    await mobileCtx.close();

    return {
      url,
      viewports,
      screenshots,
      soloReqBody,
      previewBefore,
      bubbleAfterStep,
      scheduleHintBefore,
      consoleErrors,
      pageErrors,
    };
  } finally {
    await browser.close();
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-oc-journey-'));
  const dbPath = path.join(dir, 'journey.sqlite');
  let srv = makeServer(dir);
  const stamp = timestampFolder();
  const outDir = path.resolve('data/review', `life-oc-personality-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const { port } = await srv.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;

    // Verify GET /api/life and GET /api/gallery stay read-only when oc_mind_graph_state is missing
    assert.equal(readOcGraphKv(dbPath), undefined, 'Expected empty oc_mind_graph_state before edits');
    const g0 = await reqJson(baseUrl, '/api/gallery');
    const l0 = await reqJson(baseUrl, '/api/life');
    assert.equal(readOcGraphKv(dbPath), undefined, 'GET /api/gallery and /api/life must NOT persist default oc_mind_graph_state');
    assert.equal(g0.data.providers.oc, l0.data.providers.oc);

    const p0 = await reqJson(baseUrl, '/api/oc-sim/provider');
    const defaultGraph = createDefaultOcGraph(g0.data.preset || 'windblume');
    const firstOc = defaultGraph.nodes.find((n) => n.kind === 'oc' && n.id === 'jean') || defaultGraph.nodes.find((n) => n.kind === 'oc');
    assert.ok(firstOc);
    const rev0 = p0.data.ocGraphRev;
    const s0 = await reqJson(baseUrl, '/api/studio/state');
    let actor = g0.data.actors.find((a) => a.linkedOcId === firstOc.id || a.id === firstOc.id) || g0.data.actors[0];
    if (actor.linkedOcId !== firstOc.id) {
      const link = await reqJson(baseUrl, '/api/studio/action', 'POST', {
        op: 'link_actor_oc',
        actorId: actor.id,
        ocId: firstOc.id,
        expectedRev: s0.data.studioRev,
        projectId: g0.data.projectId,
        preset: g0.data.preset,
        epoch: s0.data.epoch || 'initial',
      });
      assert.equal(link.status, 200);
    }

    // Edit Jean's OC graph so preview selects personality/observe
    const plan = await reqJson(baseUrl, '/api/oc-sim/plan', 'POST', {
      expectedOcGraphRev: rev0,
      patch: {
        op: 'update_node',
        nodeId: firstOc.id,
        values: { truthSeek: 95, order: 20, pact: 20, selfProtect: 20, autonomy: 20 },
        traits: { openness: 95, conscientious: 20 },
        beliefs: { blindSpot: 'JOURNEY_SECRET_BLINDSPOT', suspects: ['JOURNEY_SECRET_SUSPECT'] },
        propagate: false,
      },
    });
    assert.equal(plan.status, 200);
    const apply = await reqJson(baseUrl, '/api/oc-sim/apply', 'POST', {
      plan: plan.data.plan,
      commandId: 'journey_oc_edit_1',
      expectedOcGraphRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(apply.status, 200);
    const rev1 = apply.data.ocGraphRev;

    // Gallery vs Life preview agreement
    const lifePreview = await reqJson(baseUrl, '/api/life');
    const galleryPreview = await reqJson(baseUrl, '/api/gallery');
    const aView = lifePreview.data.actors.find((a) => a.id === actor.id);
    const gView = galleryPreview.data.actors.find((a) => a.id === actor.id);
    assert.equal(aView.nextStepPreview.selected, 'personality');
    assert.equal(aView.nextStepPreview.job, 'observe');
    assert.equal(aView.nextStepPreview.ocGraphRev, rev1);
    assert.deepEqual(gView.nextStepPreview, aView.nextStepPreview);
    assert.ok(!JSON.stringify(lifePreview.data).includes('JOURNEY_SECRET_'));
    assert.ok(!JSON.stringify(galleryPreview.data).includes('JOURNEY_SECRET_'));

    // Unbound actor with graph present can advance using expectedOcGraphRev: null
    const unboundCreate = await reqJson(baseUrl, '/api/gallery', 'POST', {
      op: 'create',
      name: '无绑定访客',
      role: '旅人',
      preset: g0.data.preset,
      projectId: g0.data.projectId,
    });
    assert.equal(unboundCreate.status, 200);
    const unboundId = unboundCreate.data.createdId;
    const unboundLifeRes = await reqJson(baseUrl, '/api/life');
    const unboundActor = unboundLifeRes.data.actors.find((a) => a.id === unboundId);
    assert.equal(unboundActor.nextStepPreview.ocGraphRev, null);

    // Stale expectedOcGraphRev on bound actor rejects 409 without advancing
    const revBefore = Number(unboundLifeRes.headers.get('x-p1-life-revision') || 0);
    const epoch = unboundLifeRes.headers.get('x-p1-life-epoch') || 'initial';
    const stale = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: actor.id,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revBefore,
      expectedOcGraphRev: rev0,
      commandId: 'journey_stale_1',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'STALE_OC_GRAPH');

    // Run real Edge UI journey on Jean (before solo-step -> click solo-step -> reload -> mobile 390)
    const uiResult = await runUiJourney(baseUrl, actor.id, outDir);
    assert.equal(uiResult.consoleErrors.length, 0, `Console errors: ${uiResult.consoleErrors.join('; ')}`);
    assert.equal(uiResult.pageErrors.length, 0, `Page errors: ${uiResult.pageErrors.join('; ')}`);
    assert.equal(uiResult.soloReqBody.expectedOcGraphRev, rev1);

    // Now test unbound actor advance with expectedOcGraphRev: null on the live temp server
    const afterUiLife = await reqJson(baseUrl, '/api/life');
    const revAfterUi = Number(afterUiLife.headers.get('x-p1-life-revision') || 0);
    const unboundStep = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: unboundId,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revAfterUi,
      expectedOcGraphRev: null,
      commandId: 'journey_unbound_commit_1',
    });
    assert.equal(unboundStep.status, 200);
    assert.equal(unboundStep.data.replayed, false);
    const unboundReplay = await reqJson(baseUrl, '/api/life', 'POST', {
      op: 'soloStep',
      actorId: unboundId,
      projectId: g0.data.projectId,
      preset: g0.data.preset,
      epoch,
      expectedRev: revAfterUi,
      expectedOcGraphRev: null,
      commandId: 'journey_unbound_commit_1',
    });
    assert.equal(unboundReplay.status, 200);
    assert.equal(unboundReplay.data.replayed, true);

    // Restart and confirm persisted state
    await srv.stop();
    srv = makeServer(dir);
    const reopened = await srv.start(0);
    const check = await reqJson(`http://127.0.0.1:${reopened.port}`, '/api/life');
    const cActor = check.data.actors.find((a) => a.id === actor.id);
    assert.equal(cActor.decision.selected, 'personality');
    assert.equal(cActor.decision.ocGraphRev, rev1);
    assert.equal(check.data.lifeTick, lifePreview.data.lifeTick + 2);
    assert.equal(check.data.worldTick, lifePreview.data.worldTick);

    const trackedFiles = [
      'src/core/life.mjs',
      'src/ui/routes/life_routes.mjs',
      'src/ui/routes/gallery_routes.mjs',
      'src/ui/static/oc_gallery.js',
      'src/ui/static/oc_gallery.css',
      'test/p1-life-oc-personality.test.mjs',
      'scripts/life_oc_personality_journey.mjs',
    ];
    const sourceHashes = Object.fromEntries(trackedFiles.map((f) => [f, sha256File(path.resolve(f))]));
    const manifest = {
      ok: true,
      timestamp: new Date().toISOString(),
      outDir,
      url: uiResult.url,
      viewports: uiResult.viewports,
      actorId: actor.id,
      ocId: firstOc.id,
      unboundId,
      rev0,
      rev1,
      previewSelected: aView.nextStepPreview.selected,
      previewJob: aView.nextStepPreview.job,
      staleStatus: stale.status,
      lifeTickAfter: check.data.lifeTick,
      worldTickAfter: check.data.worldTick,
      unboundReplayed: unboundReplay.data.replayed,
      soloReqExpectedOcGraphRev: uiResult.soloReqBody.expectedOcGraphRev,
      screenshots: uiResult.screenshots.map((s) => ({ ...s, sha256: sha256File(s.path) })),
      sourceHashes,
    };
    const manifestPath = path.join(outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    console.log(JSON.stringify({ ...manifest, manifestPath }));
  } finally {
    await srv?.stop?.().catch(() => {});
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
