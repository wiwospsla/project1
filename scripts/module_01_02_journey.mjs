import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
const shotBaseDir = process.env.P1_SHOT_DIR || '';
const deliberateFail = process.env.P1_JOURNEY_EXPECT_FAIL === '1';
const bindingOnly = process.env.P1_BINDING_ONLY === '1';
const providerLifecycleOnly = process.env.P1_PROVIDER_LIFECYCLE_ONLY === '1';
const viewportFilter = (process.env.P1_VIEWPORTS || '').split(',').map((s) => s.trim()).filter(Boolean);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(SCRIPT_PATH, '..', '..');

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900, mobile: false },
  { name: 'mobile', width: 390, height: 844, mobile: true },
];

if (!edge) {
  console.log('SKIP MODULE_01_02_JOURNEY: msedge.exe not found');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Buffer = (buf) => createHash('sha256').update(buf).digest('hex');
const sha256File = (p) => sha256Buffer(readFileSync(p));
const makeRunStamp = () => new Date().toISOString().replace(/[:.]/g, '-');

const freePort = () => new Promise((res, rej) => {
  const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

const withTimeout = (promise, ms, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`cleanup timeout: ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

function computeSourceFingerprint() {
  const tracked = [
    SCRIPT_PATH,
    join(PROJECT_ROOT, 'src', 'ui', 'static', 'studio_shell.js'),
    join(PROJECT_ROOT, 'src', 'ui', 'static', 'studio_shell_panels.js'),
    join(PROJECT_ROOT, 'src', 'ui', 'routes', 'oc_story_routes.mjs'),
  ];
  const files = {};
  const combo = createHash('sha256');
  for (const fp of tracked) {
    if (existsSync(fp)) {
      const h = sha256File(fp);
      files[fp] = h;
      combo.update(`${fp}:${h}\n`);
    }
  }
  return { fingerprint: combo.digest('hex'), files };
}

function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function createShotRecorder(rootDir) {
  const shots = [];
  if (rootDir) mkdirSync(rootDir, { recursive: true });
  return {
    rootDir,
    shots,
    async capture(send, name, meta = {}) {
      if (!rootDir) return null;
      const res = await send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(res.data, 'base64');
      const filePath = join(rootDir, name);
      writeFileSync(filePath, buf);
      const dims = readPngDimensions(buf);
      const entry = {
        file: name,
        path: filePath,
        bytes: buf.length,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        sha256: sha256Buffer(buf),
        capturedAt: new Date().toISOString(),
        ...meta,
      };
      shots.push(entry);
      return entry;
    },
    writeManifest(extra = {}) {
      if (!rootDir) return null;
      const manifestPath = join(rootDir, 'manifest.json');
      const payload = {
        generatedAt: new Date().toISOString(),
        shotDir: rootDir,
        ...extra,
        shots,
      };
      writeFileSync(manifestPath, JSON.stringify(payload, null, 2), 'utf8');
      return manifestPath;
    },
  };
}

async function runViewport(vp, recorder) {
  const dir = mkdtempSync(join(tmpdir(), `p1-m0102-${vp.name}-e2e-`));
  const profile = mkdtempSync(join(tmpdir(), `p1-m0102-${vp.name}-edge-`));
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
  const shotPrefix = `${vp.name}-`;

  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const cdpPort = await freePort();
    proc = spawn(edge, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    const send = (m, p = {}) => sendCdp(ws, pending, ++seq, m, p);
    const ev = async (expression) => {
      const r = await sendCdp(ws, pending, ++seq, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 30000);
      if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    };
    const waitFor = async (expr, label, ms = 15000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await ev(`Boolean(${expr})`).catch(() => false)) return;
        await sleep(150);
      }
      throw new Error(`[${vp.name}] timeout: ${label}`);
    };
    const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) { e.scrollIntoView({ block: 'center', inline: 'center' }); e.click(); return true; } return false; })()`);
    const ensureRightInspectorVisible = async () => {
      if (!vp.mobile) return;
      // On mobile, selecting an actor auto-opens #ss-right; wait briefly before toggling so we don't toggle it closed.
      await sleep(250);
      const isOpen = await ev(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-right-open')`);
      if (!isOpen) {
        assert.ok(await click('#ss-tog-right'), `[${vp.name}] open mobile right inspector drawer`);
        await waitFor(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-right-open')`, 'mobile right drawer open');
        await sleep(200);
      }
    };
    const closeMobileRightIfOpen = async () => {
      if (!vp.mobile) return;
      const isOpen = await ev(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-right-open')`);
      if (isOpen) {
        await click('#ss-drawer-backdrop');
        await waitFor(`!document.querySelector('#ss-app')?.classList.contains('ss-mobile-right-open')`, 'mobile right drawer closed');
        await sleep(200);
      }
    };
    const assertAccessibleControl = async (sel, expectedLabelSubstr, { allowAriaLabel = false } = {}) => {
      const info = await ev(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return { exists: false };
        e.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = e.getBoundingClientRect();
        const style = getComputedStyle(e);
        const visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        e.focus();
        const focused = document.activeElement === e;
        const hitEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        const hitOk = hitEl === e || e.contains(hitEl) || Boolean(hitEl?.closest && hitEl.closest('label')?.contains(e));
        const labelEl = e.closest('label') || (e.id ? document.querySelector('label[for="' + e.id + '"]') : null);
        const labelText = (labelEl?.textContent || '').trim();
        const ariaLabel = (e.getAttribute('aria-label') || '').trim();
        const text = (e.textContent || '').trim();
        return { exists: true, visible, focused, hitOk, hitTag: hitEl?.tagName, hitId: hitEl?.id, hasLabel: Boolean(labelEl), labelText, ariaLabel, text };
      })()`);
      assert.equal(info.exists, true, `[${vp.name}] control must exist: ${sel}`);
      assert.equal(info.visible, true, `[${vp.name}] control must be visible: ${sel}`);
      assert.equal(info.focused, true, `[${vp.name}] control must be focusable: ${sel}`);
      assert.equal(info.hitOk, true, `[${vp.name}] control must not be obscured: ${sel} (hit ${info.hitTag}#${info.hitId})`);
      if (allowAriaLabel) {
        assert.ok(info.hasLabel || info.ariaLabel || info.text, `[${vp.name}] control must have label, aria-label, or visible text: ${sel}`);
        if (expectedLabelSubstr) {
          const combined = `${info.labelText} ${info.ariaLabel} ${info.text}`;
          assert.ok(combined.includes(expectedLabelSubstr), `[${vp.name}] label/text for ${sel} should include "${expectedLabelSubstr}", got "${combined.trim()}"`);
        }
      } else {
        assert.equal(info.hasLabel, true, `[${vp.name}] control must have associated label: ${sel}`);
        if (expectedLabelSubstr) {
          assert.ok(info.labelText.includes(expectedLabelSubstr), `[${vp.name}] label for ${sel} should include "${expectedLabelSubstr}", got "${info.labelText}"`);
        }
      }
      return info;
    };
    const setValue = async (sel, value, eventName = 'input', opts = {}) => {
      await assertAccessibleControl(sel, undefined, opts);
      const ok = await ev(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return false;
        e.value = ${JSON.stringify(String(value))};
        e.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
        return e.value === ${JSON.stringify(String(value))};
      })()`);
      assert.equal(ok, true, `[${vp.name}] failed setting ${sel} = ${value}`);
    };
    const getStudioCanonicalActor = async (actorId) => {
      const state = await (await fetch(`${base}/api/studio/state`)).json();
      return (state.canonical?.actors || []).find((a) => a.actorId === actorId) || null;
    };
    const selectActorCard = async (actorId) => {
      await closeMobileRightIfOpen();
      const clicked = await ev(`(() => {
        const el = document.querySelector('[data-life-actor=${JSON.stringify(actorId)}]') || document.querySelector('[data-life-actor]');
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return el.dataset.lifeActor;
      })()`);
      assert.ok(clicked, `[${vp.name}] select actor card ${actorId}`);
      await waitFor(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor === ${JSON.stringify(clicked)}`, `selected actor ${clicked}`);
      await ensureRightInspectorVisible();
      await waitFor(`document.querySelector('#ss-inspector-open-wp')`, 'inspector 01-02 entry visible');
      return clicked;
    };
    const openActorsView = async () => {
      await closeMobileRightIfOpen();
      if (vp.mobile) {
        const leftOpen = await ev(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-left-open')`);
        if (!leftOpen) {
          assert.ok(await click('#ss-tog-left'), `[${vp.name}] open mobile left drawer`);
          await waitFor(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-left-open')`, 'mobile left drawer open');
          await sleep(150);
        }
      }
      assert.ok(await click('[data-ss-cat="actors"]'), `[${vp.name}] open actors view`);
      await waitFor(`document.querySelector('[data-life-actor]')`, 'actor cards rendered');
      if (vp.mobile) {
        const leftOpen = await ev(`document.querySelector('#ss-app')?.classList.contains('ss-mobile-left-open')`);
        if (leftOpen) {
          await click('#ss-drawer-backdrop');
          await sleep(150);
        }
      }
    };

    const page = await findPage(cdpPort, proc);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      const cb = pending.get(d.id);
      if (cb) { pending.delete(d.id); d.error ? cb.reject(new Error(d.error.message)) : cb.resolve(d.result); }
    };
    await waitSocket(ws);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await send('Page.navigate', { url: `${base}/` });
    await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item')`, 'studio shell ready', 30000);

    // Dismiss hero splash if present
    await ev(`(() => { const b = document.querySelector('#btn-enter-director'); if (b && getComputedStyle(b).display !== 'none') b.click(); })()`);
    await sleep(300);

    if (deliberateFail) {
      await assertAccessibleControl('#ss-deliberate-missing-control', '不存在');
    }

    let selectedActorId = 'oc_1';
    let revBefore = null;
    let revAfterRuleApply = null;
    let ocBefore = null;
    let ocAfterApply = null;
    let providerLifecycle = null;

    const runWorldProviderReplaceRecoverJourney = async () => {
      await openActorsView();
      selectedActorId = await selectActorCard('oc_1');
      assert.ok(await click('#ss-inspector-open-wp'), `[${vp.name}] enter 01-02 workbench for provider lifecycle`);
      await closeMobileRightIfOpen();
      await waitFor(`document.querySelector('#ss-wp-workbench #ss-wp-world-facts')`, 'world facts resolved before provider replace');
      await waitFor(`document.querySelector('#ss-wp-world-replace') && document.querySelector('#ss-wp-world-recover')`, 'provider replace/recover buttons visible');

      const wbHeaderBefore = await ev(`document.querySelector('#ss-wp-workbench .ss-wp-title small')?.textContent || ''`);
      assert.ok(wbHeaderBefore.includes(selectedActorId), `[${vp.name}] workbench header should show selected actor ${selectedActorId}, got: ${wbHeaderBefore}`);

      // Baseline world state & edit/preview/apply a world rule so saved rule data exists before replacement
      const baseProv = await (await fetch(`${base}/api/world-model/provider`)).json();
      revBefore = baseProv;
      const baseWorldState = await (await fetch(`${base}/api/world-model/state`)).json();
      const targetNodeId = await ev(`document.querySelector('#ss-wp-world-node-id')?.value || 'inst_knights'`);

      await setValue('#ss-wp-world-op', 'update_node_rule', 'change');
      await waitFor(`document.querySelector('#ss-wp-rule-deontic')`, 'world rule controls visible');
      const ruleDeontic = 'forbid:夜闹\npermit:风花集市';
      const ruleSummary = 'provider-replace-基线规则';
      const rulePressure = '62';
      await setValue('#ss-wp-rule-deontic', ruleDeontic, 'input');
      await setValue('#ss-wp-rule-summary', ruleSummary, 'input');
      await setValue('#ss-wp-rule-pressure', rulePressure, 'input');

      assert.ok(await click('#ss-wp-world-preview'), `[${vp.name}] preview baseline world rule`);
      await waitFor(`document.querySelector('#ss-wp-world-plan')`, 'baseline world rule plan rendered');
      const provAfterBasePreview = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provAfterBasePreview.simRev, baseProv.simRev, `[${vp.name}] baseline preview must not mutate world state`);

      assert.ok(await click('#ss-wp-world-apply'), `[${vp.name}] apply baseline world rule`);
      await waitFor(`document.querySelector('#ss-wp-world-receipt')`, 'baseline world rule receipt rendered');
      const provSaved = await (await fetch(`${base}/api/world-model/provider`)).json();
      revAfterRuleApply = provSaved;
      assert.notEqual(provSaved.simRev, baseProv.simRev, `[${vp.name}] baseline rule apply must commit simRev`);
      assert.equal(provSaved.receiptCount, baseProv.receiptCount + 1, `[${vp.name}] baseline rule apply must add exactly one receipt`);

      const savedWorldRes = await (await fetch(`${base}/api/world-model/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: targetNodeId, observer: 'author', purpose: 'inspect' }),
      })).json();
      assert.equal(savedWorldRes.ok, true, `[${vp.name}] baseline resolve must succeed`);
      assert.equal(savedWorldRes.node?.summary, ruleSummary, `[${vp.name}] saved rule summary must be persisted before replace`);

      // Stage a stale plan right BEFORE incompatible replacement to verify it cannot be silently applied
      await setValue('#ss-wp-rule-summary', 'provider-replace-待定草稿', 'input');
      await setValue('#ss-wp-rule-pressure', '71', 'input');
      assert.ok(await click('#ss-wp-world-preview'), `[${vp.name}] stage pre-replace plan`);
      await waitFor(`document.querySelector('#ss-wp-world-plan')`, 'pre-replace plan rendered');
      const provPreReplace = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provPreReplace.simRev, provSaved.simRev, `[${vp.name}] pre-replace preview must not mutate world state`);
      assert.equal(provPreReplace.receiptCount, provSaved.receiptCount, `[${vp.name}] pre-replace preview must not add receipts`);
      await recorder.capture(send, `${shotPrefix}prov-01-before-replace.png`, { viewport: vp.name, step: 'provider-before-replace' });

      // Click replace (v2 incompatible)
      assert.ok(await click('#ss-wp-world-replace'), `[${vp.name}] click #ss-wp-world-replace`);
      await waitFor(`document.querySelector('#ss-wp-world-error')?.textContent.includes('版本不兼容')`, 'version mismatch error shown after replace');

      const provReplaced = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provReplaced.status, 'version_mismatch', `[${vp.name}] provider status must be version_mismatch`);
      assert.equal(provReplaced.compatible, false, `[${vp.name}] provider compatible must be false`);
      assert.equal(provReplaced.provider?.providerId, 'studio.world.alt', `[${vp.name}] providerId must switch to studio.world.alt`);
      assert.equal(provReplaced.provider?.version, '2.0.0', `[${vp.name}] provider version must be 2.0.0`);
      assert.equal(provReplaced.simRev, provSaved.simRev, `[${vp.name}] replace must not mutate saved simRev`);
      assert.equal(provReplaced.receiptCount, provSaved.receiptCount, `[${vp.name}] replace must not add or duplicate receipts`);

      // Check UI state under incompatible provider
      const errText = await ev(`document.querySelector('#ss-wp-world-error')?.textContent || ''`);
      assert.ok(errText.includes('版本不兼容') && errText.includes('2.0.0'), `[${vp.name}] mismatch error should mention version incompatibility and 2.0.0, got: ${errText}`);
      assert.ok(errText.includes('暂停预演和提交') && errText.includes('草稿保留，恢复后请重新预演'), `[${vp.name}] mismatch error must clearly state degraded contract & draft preservation, got: ${errText}`);
      const provBarText = await ev(`document.querySelector('#ss-wp-world-provider')?.textContent || ''`);
      assert.ok(provBarText.includes('studio.world.alt') && provBarText.includes('2.0.0'), `[${vp.name}] provider bar should show studio.world.alt 2.0.0, got: ${provBarText}`);
      assert.ok(provBarText.includes('版本不兼容'), `[${vp.name}] provider bar status must show 版本不兼容, got: ${provBarText}`);
      const provBannerText = await ev(`document.querySelector('#ss-wp-world-incompatible-note')?.textContent || ''`);
      assert.ok(provBannerText.includes('版本不兼容') && provBannerText.includes('暂停预演和提交') && provBannerText.includes('草稿保留，恢复后请重新预演'), `[${vp.name}] explicit Chinese incompatible banner missing, got: ${provBannerText}`);
      const factsWhileIncompatible = await ev(`Boolean(document.querySelector('#ss-wp-world-facts'))`);
      assert.equal(factsWhileIncompatible, false, `[${vp.name}] world facts must be hidden/unavailable under incompatible provider`);
      const wbHeaderReplaced = await ev(`document.querySelector('#ss-wp-workbench .ss-wp-title small')?.textContent || ''`);
      assert.ok(wbHeaderReplaced.includes(selectedActorId), `[${vp.name}] actor context must be retained after replace, got: ${wbHeaderReplaced}`);
      const draftSummaryWhileReplaced = await ev(`document.querySelector('#ss-wp-rule-summary')?.value || ''`);
      assert.equal(draftSummaryWhileReplaced, 'provider-replace-待定草稿', `[${vp.name}] user draft summary must remain preserved while incompatible`);
      const draftPressureWhileReplaced = await ev(`document.querySelector('#ss-wp-rule-pressure')?.value || ''`);
      assert.equal(draftPressureWhileReplaced, '71', `[${vp.name}] user draft pressure must remain preserved while incompatible`);

      // Verify resolve endpoint returns 409 PROVIDER_VERSION_MISMATCH
      const blockedResolveHttp = await fetch(`${base}/api/world-model/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: targetNodeId, observer: 'author', purpose: 'inspect' }),
      });
      const blockedResolveBody = await blockedResolveHttp.json();
      assert.equal(blockedResolveHttp.status, 409, `[${vp.name}] resolve must return 409 when provider version incompatible`);
      assert.equal(blockedResolveBody.code, 'PROVIDER_VERSION_MISMATCH', `[${vp.name}] resolve code must be PROVIDER_VERSION_MISMATCH`);

      // Assert UI strictly disables preview/apply AND clears/hides stale plan under incompatible provider
      const uiApplyDisabledWhileReplaced = await ev(`Boolean(document.querySelector('#ss-wp-world-apply')?.disabled)`);
      const uiPreviewDisabledWhileReplaced = await ev(`Boolean(document.querySelector('#ss-wp-world-preview')?.disabled)`);
      const stalePlanVisibleWhileReplaced = await ev(`Boolean(document.querySelector('#ss-wp-world-plan'))`);
      assert.equal(uiApplyDisabledWhileReplaced, true, `[${vp.name}] #ss-wp-world-apply MUST be disabled while provider is incompatible`);
      assert.equal(uiPreviewDisabledWhileReplaced, true, `[${vp.name}] #ss-wp-world-preview MUST be disabled while provider is incompatible`);
      assert.equal(stalePlanVisibleWhileReplaced, false, `[${vp.name}] stale plan must be cleared/hidden while provider is incompatible`);

      // Also verify backend still returns 409 PROVIDER_VERSION_MISMATCH on direct plan call
      const directBlockedPlanHttp = await fetch(`${base}/api/world-model/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ edit: { op: 'update_node_rule', nodeId: targetNodeId, deontic: [], summary: 'blocked-direct', pressure: 50 }, expectedSimRev: provSaved.simRev, previewTicks: 2, observer: 'author' }),
      });
      const directBlockedPlanBody = await directBlockedPlanHttp.json();
      assert.equal(directBlockedPlanHttp.status, 409, `[${vp.name}] direct plan must return 409 while incompatible`);
      assert.equal(directBlockedPlanBody.code, 'PROVIDER_VERSION_MISMATCH', `[${vp.name}] direct plan code must be PROVIDER_VERSION_MISMATCH`);
      const staleApplyAttempted = false;
      const staleApplyBlockedError = '';
      const previewBlockedError = '';

      // Confirm world state and receipt count remain untouched after incompatible state + blocked direct call
      const provAfterBlocked = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provAfterBlocked.simRev, provSaved.simRev, `[${vp.name}] incompatible provider must never silently mutate simRev`);
      assert.equal(provAfterBlocked.receiptCount, provSaved.receiptCount, `[${vp.name}] incompatible provider must never add receipts`);
      await recorder.capture(send, `${shotPrefix}prov-02-replaced-incompatible.png`, { viewport: vp.name, step: 'provider-replaced-incompatible' });

      // Recover built-in provider
      assert.ok(await click('#ss-wp-world-recover'), `[${vp.name}] click #ss-wp-world-recover`);
      await waitFor(`document.querySelector('#ss-wp-world-facts')`, 'world facts restored after recover');

      const provRecovered = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provRecovered.status, 'active', `[${vp.name}] provider status must return to active after recover`);
      assert.equal(provRecovered.compatible, true, `[${vp.name}] provider compatible must return to true after recover`);
      assert.equal(provRecovered.provider?.providerId, 'studio.world', `[${vp.name}] providerId must return to studio.world`);
      assert.equal(provRecovered.simRev, provSaved.simRev, `[${vp.name}] recover must preserve saved simRev without mutating`);
      assert.equal(provRecovered.receiptCount, provSaved.receiptCount, `[${vp.name}] recover must not duplicate or create receipts`);

      const errAfterRecover = await ev(`document.querySelector('#ss-wp-world-error')?.textContent || ''`);
      assert.equal(errAfterRecover, '', `[${vp.name}] error banner must clear after recover, got: ${errAfterRecover}`);
      const wbHeaderRecovered = await ev(`document.querySelector('#ss-wp-workbench .ss-wp-title small')?.textContent || ''`);
      assert.ok(wbHeaderRecovered.includes(selectedActorId), `[${vp.name}] actor context must be retained after recover, got: ${wbHeaderRecovered}`);
      const restoredNodeId = await ev(`document.querySelector('#ss-wp-world-node-id')?.value || ''`);
      assert.equal(restoredNodeId, targetNodeId, `[${vp.name}] world node id must be preserved after recover`);

      // On recovery: draft MUST be preserved, stale plan MUST remain cleared, preview MUST be enabled, and apply MUST stay disabled until a fresh preview runs
      const draftSummaryAfterRecover = await ev(`document.querySelector('#ss-wp-rule-summary')?.value || ''`);
      const draftPressureAfterRecover = await ev(`document.querySelector('#ss-wp-rule-pressure')?.value || ''`);
      assert.equal(draftSummaryAfterRecover, 'provider-replace-待定草稿', `[${vp.name}] user draft summary must persist across recover`);
      assert.equal(draftPressureAfterRecover, '71', `[${vp.name}] user draft pressure must persist across recover`);
      const previewDisabledAfterRecover = await ev(`Boolean(document.querySelector('#ss-wp-world-preview')?.disabled)`);
      const applyDisabledAfterRecoverBeforePreview = await ev(`Boolean(document.querySelector('#ss-wp-world-apply')?.disabled)`);
      const stalePlanAfterRecover = await ev(`Boolean(document.querySelector('#ss-wp-world-plan'))`);
      assert.equal(previewDisabledAfterRecover, false, `[${vp.name}] #ss-wp-world-preview must be re-enabled after recover`);
      assert.equal(applyDisabledAfterRecoverBeforePreview, true, `[${vp.name}] #ss-wp-world-apply must stay disabled after recover until a fresh preview runs`);
      assert.equal(stalePlanAfterRecover, false, `[${vp.name}] stale plan must NOT resurrect after recover`);

      // Verify saved world rule data persisted intact across replace & recover
      const recoveredWorldRes = await (await fetch(`${base}/api/world-model/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeId: targetNodeId, observer: 'author', purpose: 'inspect' }),
      })).json();
      assert.equal(recoveredWorldRes.ok, true, `[${vp.name}] resolve must succeed after recover`);
      assert.equal(recoveredWorldRes.node?.summary, ruleSummary, `[${vp.name}] saved rule summary must persist after replace/recover`);
      assert.equal(String(recoveredWorldRes.node?.pressure), rulePressure, `[${vp.name}] saved rule pressure must persist after replace/recover`);
      assert.equal(recoveredWorldRes.simRev, provSaved.simRev, `[${vp.name}] resolved simRev must match pre-replace saved simRev`);

      // Re-run fresh preview before apply after recover -> only then should apply become enabled
      await setValue('#ss-wp-rule-summary', 'provider-recover-新预演规则', 'input');
      assert.ok(await click('#ss-wp-world-preview'), `[${vp.name}] run fresh preview after recover`);
      await waitFor(`document.querySelector('#ss-wp-world-plan')`, 'fresh plan preview rendered after recover');
      const applyDisabledAfterFreshPreview = await ev(`Boolean(document.querySelector('#ss-wp-world-apply')?.disabled)`);
      assert.equal(applyDisabledAfterFreshPreview, false, `[${vp.name}] #ss-wp-world-apply must enable only after fresh preview succeeds`);
      const provAfterFreshPreview = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(provAfterFreshPreview.simRev, provSaved.simRev, `[${vp.name}] fresh preview after recover must be read-only`);
      assert.equal(provAfterFreshPreview.receiptCount, provSaved.receiptCount, `[${vp.name}] fresh preview after recover must not add receipts`);
      await recorder.capture(send, `${shotPrefix}prov-03-recovered-fresh-preview.png`, { viewport: vp.name, step: 'provider-recovered-fresh-preview' });

      // Apply the fresh plan explicitly and verify exactly one receipt added
      assert.ok(await click('#ss-wp-world-apply'), `[${vp.name}] apply fresh plan after recover`);
      await waitFor(`document.querySelector('#ss-wp-world-receipt')?.textContent.includes(${JSON.stringify(provSaved.simRev)})`, 'fresh receipt rendered after recover apply');
      const provAfterRecoverApply = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.notEqual(provAfterRecoverApply.simRev, provSaved.simRev, `[${vp.name}] explicit apply after recover must commit new simRev`);
      assert.equal(provAfterRecoverApply.receiptCount, provSaved.receiptCount + 1, `[${vp.name}] explicit apply after recover must add exactly one receipt`);

      // Also verify OC personality tab enforces the exact same incompatible-provider contract
      assert.ok(await click('#ss-wp-tab-personality'), `[${vp.name}] switch to personality tab for incompatible provider check`);
      await waitFor(`document.querySelector('#ss-wp-oc-workbench') || document.querySelector('#ss-wp-oc-provider')`, 'personality provider panel visible');
      const hasStandaloneBtn = await ev(`Boolean(document.querySelector('#ss-wp-oc-open-standalone'))`);
      if (hasStandaloneBtn) {
        assert.ok(await click('#ss-wp-oc-open-standalone'), `[${vp.name}] open standalone personality editor`);
        await waitFor(`document.querySelector('#ss-wp-oc-facts')`, 'standalone personality facts loaded');
      } else {
        await waitFor(`document.querySelector('#ss-wp-oc-facts')`, 'personality facts loaded');
      }
      await setValue('#ss-wp-oc-channel', 'oc-replace-保留草稿渠道', 'input');
      assert.ok(await click('#ss-wp-oc-preview'), `[${vp.name}] stage pre-replace OC plan`);
      await waitFor(`document.querySelector('#ss-wp-oc-plan')`, 'pre-replace OC plan rendered');
      const ocProvBeforeReplace = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      assert.ok(await click('#ss-wp-oc-replace'), `[${vp.name}] click #ss-wp-oc-replace`);
      await waitFor(`document.querySelector('#ss-wp-oc-error')?.textContent.includes('版本不兼容')`, 'OC version mismatch error shown');
      const ocErrText = await ev(`document.querySelector('#ss-wp-oc-error')?.textContent || ''`);
      assert.ok(ocErrText.includes('暂停预演和提交') && ocErrText.includes('草稿保留，恢复后请重新预演'), `[${vp.name}] OC mismatch error missing degraded guidance, got: ${ocErrText}`);
      const ocProvBarText = await ev(`document.querySelector('#ss-wp-oc-provider')?.textContent || ''`);
      assert.ok(ocProvBarText.includes('studio.personality.alt') && ocProvBarText.includes('版本不兼容'), `[${vp.name}] OC provider bar must show incompatible status, got: ${ocProvBarText}`);
      const ocApplyDisabledWhileReplaced = await ev(`Boolean(document.querySelector('#ss-wp-oc-apply')?.disabled)`);
      const ocPreviewDisabledWhileReplaced = await ev(`Boolean(document.querySelector('#ss-wp-oc-preview')?.disabled)`);
      const ocStalePlanVisible = await ev(`Boolean(document.querySelector('#ss-wp-oc-plan'))`);
      assert.equal(ocApplyDisabledWhileReplaced, true, `[${vp.name}] #ss-wp-oc-apply MUST be disabled while OC provider is incompatible`);
      assert.equal(ocPreviewDisabledWhileReplaced, true, `[${vp.name}] #ss-wp-oc-preview MUST be disabled while OC provider is incompatible`);
      assert.equal(ocStalePlanVisible, false, `[${vp.name}] stale OC plan must be cleared/hidden while incompatible`);
      const ocChannelWhileReplaced = await ev(`document.querySelector('#ss-wp-oc-channel')?.value || ''`);
      assert.equal(ocChannelWhileReplaced, 'oc-replace-保留草稿渠道', `[${vp.name}] OC draft must remain preserved while incompatible`);
      assert.ok(await click('#ss-wp-oc-recover'), `[${vp.name}] recover OC provider`);
      await waitFor(`document.querySelector('#ss-wp-oc-facts')`, 'OC facts restored after recover');
      const ocChannelAfterRecover = await ev(`document.querySelector('#ss-wp-oc-channel')?.value || ''`);
      assert.equal(ocChannelAfterRecover, 'oc-replace-保留草稿渠道', `[${vp.name}] OC draft must persist after recover`);
      const ocApplyDisabledAfterRecover = await ev(`Boolean(document.querySelector('#ss-wp-oc-apply')?.disabled)`);
      const ocPreviewDisabledAfterRecover = await ev(`Boolean(document.querySelector('#ss-wp-oc-preview')?.disabled)`);
      assert.equal(ocPreviewDisabledAfterRecover, false, `[${vp.name}] #ss-wp-oc-preview must re-enable after recover`);
      assert.equal(ocApplyDisabledAfterRecover, true, `[${vp.name}] #ss-wp-oc-apply must stay disabled after recover until fresh preview`);
      assert.ok(await click('#ss-wp-oc-preview'), `[${vp.name}] fresh OC preview after recover`);
      await waitFor(`document.querySelector('#ss-wp-oc-plan')`, 'fresh OC plan rendered after recover');
      const ocApplyDisabledAfterFreshPreview = await ev(`Boolean(document.querySelector('#ss-wp-oc-apply')?.disabled)`);
      assert.equal(ocApplyDisabledAfterFreshPreview, false, `[${vp.name}] #ss-wp-oc-apply must enable only after fresh preview`);
      const ocProvAfterRecover = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      assert.equal(ocProvAfterRecover.ocGraphRev, ocProvBeforeReplace.ocGraphRev, `[${vp.name}] OC replace/recover/preview must not mutate ocGraphRev`);
      assert.equal(ocProvAfterRecover.receiptCount, ocProvBeforeReplace.receiptCount, `[${vp.name}] OC replace/recover/preview must not add receipts`);

      // Return to actors view and confirm actor selection persists
      assert.ok(await click('#ss-wp-return-story'), `[${vp.name}] return to actors after provider lifecycle`);
      await waitFor(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor === ${JSON.stringify(selectedActorId)}`, 'selected actor preserved on return from provider lifecycle');
      await recorder.capture(send, `${shotPrefix}prov-04-recovered-return.png`, { viewport: vp.name, step: 'provider-recovered-return' });

      providerLifecycle = {
        nodeId: targetNodeId,
        simRevBase: baseProv.simRev,
        simRevSavedBeforeReplace: provSaved.simRev,
        simRevAfterReplace: provReplaced.simRev,
        simRevAfterBlocked: provAfterBlocked.simRev,
        simRevAfterRecover: provRecovered.simRev,
        simRevAfterFreshPreview: provAfterFreshPreview.simRev,
        simRevAfterRecoverApply: provAfterRecoverApply.simRev,
        receiptCounts: {
          base: baseProv.receiptCount,
          savedBeforeReplace: provSaved.receiptCount,
          afterReplace: provReplaced.receiptCount,
          afterBlocked: provAfterBlocked.receiptCount,
          afterRecover: provRecovered.receiptCount,
          afterFreshPreview: provAfterFreshPreview.receiptCount,
          afterRecoverApply: provAfterRecoverApply.receiptCount,
        },
        uiBehaviorWhileIncompatible: {
          factsHidden: !factsWhileIncompatible,
          applyButtonDisabled: uiApplyDisabledWhileReplaced,
          previewButtonDisabled: uiPreviewDisabledWhileReplaced,
          stalePlanRemainedVisible: stalePlanVisibleWhileReplaced,
          applyDisabledAfterRecoverBeforePreview,
          applyDisabledAfterFreshPreview,
          staleApplyAttempted,
          staleApplyBlockedError,
          previewBlockedError,
          draftSummaryPreservedOnRecover: draftSummaryAfterRecover,
          draftPressurePreservedOnRecover: draftPressureAfterRecover,
          oc: {
            applyButtonDisabled: ocApplyDisabledWhileReplaced,
            previewButtonDisabled: ocPreviewDisabledWhileReplaced,
            stalePlanRemainedVisible: ocStalePlanVisible,
            draftChannelPreservedOnRecover: ocChannelAfterRecover,
            applyDisabledAfterRecoverBeforePreview: ocApplyDisabledAfterRecover,
            applyDisabledAfterFreshPreview: ocApplyDisabledAfterFreshPreview,
            ocGraphRevUnchanged: ocProvAfterRecover.ocGraphRev === ocProvBeforeReplace.ocGraphRev,
            receiptCountUnchanged: ocProvAfterRecover.receiptCount === ocProvBeforeReplace.receiptCount,
          },
        },
        initialWorldStateExists: Boolean(baseWorldState?.ok),
      };
    };

    if (providerLifecycleOnly) {
      await runWorldProviderReplaceRecoverJourney();
      return {
        viewport: vp.name,
        url: `${base}/`,
        size: `${vp.width}x${vp.height}`,
        mobile: vp.mobile,
        mode: 'provider-lifecycle-only',
        selectedActorId,
        providerLifecycle,
      };
    }

    if (!bindingOnly && !vp.mobile) {
      // 1. Navigate to Actors, select an actor, open 01-02 workbench from inspector button
      await openActorsView();
      selectedActorId = await selectActorCard('oc_1');
      assert.ok(await click('#ss-inspector-open-wp'), 'enter 01-02 workbench');
      await waitFor(`document.querySelector('#ss-wp-workbench #ss-wp-world-facts')`, 'world facts resolved in UI');

      // Verify all world edge controls exist, are visible, focusable, labeled, and not swallowed
      await assertAccessibleControl('#ss-wp-world-op', '编辑操作');
      await assertAccessibleControl('#ss-wp-edge-from', '源节点');
      await assertAccessibleControl('#ss-wp-edge-to', '目标节点');
      await assertAccessibleControl('#ss-wp-edge-kind', '关系类型');
      await assertAccessibleControl('#ss-wp-edge-weight', '权重');
      await assertAccessibleControl('#ss-wp-edge-label', '说明');

      // 2. Capture world revision before preview
      revBefore = await (await fetch(`${base}/api/world-model/provider`)).json();

      // 3. Edit a world relationship via visible focusable DOM controls & preview without write
      await setValue('#ss-wp-edge-to', 'act_diluc', 'input');
      await setValue('#ss-wp-edge-weight', '18', 'input');
      await setValue('#ss-wp-edge-label', 'UI实测关系张力', 'input');
      assert.ok(await click('#ss-wp-world-preview'), 'click preview without write');
      await waitFor(`document.querySelector('#ss-wp-world-plan')`, 'plan preview rendered');
      const revAfterPreview = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(revAfterPreview.simRev, revBefore.simRev, 'preview must not mutate world state');

      // 4. Switch to world rule edit mode, verify controls are accessible, edit/preview/apply a world rule
      await setValue('#ss-wp-world-op', 'update_node_rule', 'change');
      await waitFor(`document.querySelector('#ss-wp-rule-deontic')`, 'world rule textarea rendered');
      await assertAccessibleControl('#ss-wp-rule-deontic', '规范条款');
      await assertAccessibleControl('#ss-wp-rule-summary', '摘要说明');
      await assertAccessibleControl('#ss-wp-rule-pressure', '压力值');
      await setValue('#ss-wp-rule-deontic', 'forbid:夜闹\npermit:风花集市', 'input');
      await setValue('#ss-wp-rule-summary', '风花节宵禁与集市通行规则', 'input');
      await setValue('#ss-wp-rule-pressure', '55', 'input');
      assert.ok(await click('#ss-wp-world-preview'), 'preview world rule without write');
      await waitFor(`document.querySelector('#ss-wp-world-plan')`, 'world rule plan preview rendered');
      const revAfterRulePreview = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.equal(revAfterRulePreview.simRev, revBefore.simRev, 'world rule preview must not mutate world state');
      assert.ok(await click('#ss-wp-world-apply'), 'confirm commit world rule');
      await waitFor(`document.querySelector('#ss-wp-world-receipt')`, 'world rule receipt rendered');
      revAfterRuleApply = await (await fetch(`${base}/api/world-model/provider`)).json();
      assert.notEqual(revAfterRuleApply.simRev, revBefore.simRev, 'world rule apply must commit change');
      assert.equal(revAfterRuleApply.receiptCount, revBefore.receiptCount + 1, 'exactly one world receipt added');
      await recorder.capture(send, `${shotPrefix}m0102-world-rule-applied.png`, { viewport: vp.name, step: 'world-rule-applied' });

      // 5. Disable world provider -> verify error shown, bound unlinked actor stays guarded, and standalone personality entry works
      assert.ok(await click('#ss-wp-world-disable'), 'disable world provider');
      await waitFor(`document.querySelector('#ss-wp-world-error')`, 'world disabled error shown');
      assert.ok(await click('#ss-wp-tab-personality'), 'switch to personality tab');
      await waitFor(`document.querySelector('#ss-wp-oc-unlinked') && document.querySelector('#ss-wp-oc-open-standalone')`, 'unlinked guard and standalone entry visible while world disabled');
      assert.ok(await click('#ss-wp-oc-open-standalone'), 'switch to standalone personality editor while world disabled');
      await waitFor(`document.querySelector('#ss-wp-oc-facts')`, 'standalone personality tab works while world disabled');

      // 6. Edit, preview (no write), and apply a personality relation using accessible DOM controls
      await assertAccessibleControl('#ss-wp-oc-op', '编辑操作');
      await assertAccessibleControl('#ss-wp-oc-from', '发起者');
      await assertAccessibleControl('#ss-wp-oc-to', '对象');
      await assertAccessibleControl('#ss-wp-oc-kind', '关系类型');
      await assertAccessibleControl('#ss-wp-oc-weight', '权重');
      await assertAccessibleControl('#ss-wp-oc-channel', '传导渠道');
      ocBefore = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      await setValue('#ss-wp-oc-to', 'philza', 'input');
      await setValue('#ss-wp-oc-kind', 'suspicion', 'change');
      await setValue('#ss-wp-oc-weight', '0.9', 'input');
      await setValue('#ss-wp-oc-channel', '酒馆耳语', 'input');
      assert.ok(await click('#ss-wp-oc-preview'), 'preview personality relation without write');
      await waitFor(`document.querySelector('#ss-wp-oc-plan')`, 'personality plan rendered');
      const ocAfterPreview = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      assert.equal(ocAfterPreview.ocGraphRev, ocBefore.ocGraphRev, 'personality preview must not mutate state');
      assert.ok(await click('#ss-wp-oc-apply'), 'apply personality relation');
      await waitFor(`document.querySelector('#ss-wp-oc-receipt') || document.querySelector('#ss-wp-oc-error')`, 'personality apply outcome rendered');
      const ocErr = await ev(`document.querySelector('#ss-wp-oc-error')?.textContent || ''`);
      assert.equal(ocErr, '', `personality apply must succeed, got error: ${ocErr}`);
      await waitFor(`document.querySelector('#ss-wp-oc-receipt')`, 'personality receipt rendered');
      ocAfterApply = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      assert.notEqual(ocAfterApply.ocGraphRev, ocBefore.ocGraphRev, 'personality apply must commit change');
      assert.equal(ocAfterApply.receiptCount, ocBefore.receiptCount + 1, 'exactly one personality receipt added');
      await recorder.capture(send, `${shotPrefix}m0102-personality-applied.png`, { viewport: vp.name, step: 'personality-applied' });

      // Also verify update_node controls on personality tab are accessible
      await setValue('#ss-wp-oc-op', 'update_node', 'change');
      await waitFor(`document.querySelector('#ss-wp-oc-blindspot')`, 'personality blindspot input rendered');
      await assertAccessibleControl('#ss-wp-oc-blindspot', '认知盲区');
      await assertAccessibleControl('#ss-wp-oc-autonomy', '自主价值观');

      // 7. Recover world provider
      assert.ok(await click('#ss-wp-tab-world'), 'back to world tab');
      await waitFor(`document.querySelector('#ss-wp-world-recover')`, 'recover button visible');
      assert.ok(await click('#ss-wp-world-recover'), 'recover world provider');
      await waitFor(`document.querySelector('#ss-wp-world-facts')`, 'world facts restored');

      // 8. Return to story/game with same selected actor
      assert.ok(await click('#ss-wp-return-story'), 'return to story/actors');
      await waitFor(`document.querySelector('[data-life-actor].is-selected')`, 'selected actor preserved on return');
      const afterActorId = await ev(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor`);
      assert.equal(afterActorId, selectedActorId, 'same selected actor retained');

      // 8b. Also run world provider incompatible replacement & recovery journey in full desktop flow
      await runWorldProviderReplaceRecoverJourney();
    } else {
      await openActorsView();
      selectedActorId = await selectActorCard('oc_1');
    }

    // 9. Round 20 Real UI Binding Identity Journey: oc_1 -> diluc (non-default) -> unlink -> jean (different target)
    // Never manually fill #ss-wp-oc-node-id to mask inspector entry bugs!
    const bindActorId = 'oc_1';
    const targetOcId = 'diluc';
    const secondTargetOcId = 'jean';
    await openActorsView();
    await selectActorCard(bindActorId);
    await waitFor(`document.querySelector('#ss-oc-link') && document.querySelector('#ss-oc-bind')`, 'binding controls visible in inspector');
    await assertAccessibleControl('#ss-oc-link', '关联人物编号', { allowAriaLabel: true });
    await assertAccessibleControl('#ss-oc-bind', '保存关联', { allowAriaLabel: true });

    // Confirm initial state is NOT auto-bound (explicit binding by design)
    const initialCanon = await getStudioCanonicalActor(bindActorId);
    assert.ok(initialCanon, `[${vp.name}] canonical entry for ${bindActorId} must exist`);
    assert.equal(initialCanon.linkedOcId || null, null, `[${vp.name}] default placeholder actor ${bindActorId} must start unlinked (no auto-bind)`);
    const initialUiVal = await ev(`document.querySelector('#ss-oc-link').value`);
    assert.equal(initialUiVal, '', `[${vp.name}] #ss-oc-link must start empty for ${bindActorId}`);
    await recorder.capture(send, `${shotPrefix}bind-01-unlinked-initial.png`, { viewport: vp.name, step: 'unlinked-initial' });

    // 9a. Explicitly link oc_1 -> diluc (non-default) via visible UI controls
    await setValue('#ss-oc-link', targetOcId, 'change', { allowAriaLabel: true });
    assert.ok(await click('#ss-oc-bind'), `[${vp.name}] click #ss-oc-bind to link ${bindActorId} -> ${targetOcId}`);
    await waitFor(`document.querySelector('#ss-right')?.innerText.includes('OC 权威源：') && document.querySelector('#ss-right')?.innerText.includes('（${targetOcId}）')`, 'inspector shows canonical OC authority after link');
    const linkedCanon = await getStudioCanonicalActor(bindActorId);
    assert.equal(linkedCanon.linkedOcId, targetOcId, `[${vp.name}] canonical linkedOcId must be ${targetOcId} after UI bind`);
    assert.notEqual(linkedCanon.exactOcMatch, false, `[${vp.name}] exactOcMatch must not be false after explicit bind`);
    await recorder.capture(send, `${shotPrefix}bind-02-linked-inspector.png`, { viewport: vp.name, step: 'linked-inspector' });

    // 9b. Open 01-02 workbench from inspector and assert REAL resolved ref matches diluc WITHOUT manual node fill
    assert.ok(await click('#ss-inspector-open-wp'), `[${vp.name}] open workbench from bound actor inspector`);
    await closeMobileRightIfOpen();
    await waitFor(`document.querySelector('#ss-wp-workbench')`, 'workbench opened');
    const wbActorHeader = await ev(`document.querySelector('#ss-wp-workbench .ss-wp-title small')?.textContent || ''`);
    assert.ok(wbActorHeader.includes(bindActorId), `[${vp.name}] workbench header should keep selected actor ${bindActorId}, got: ${wbActorHeader}`);

    assert.ok(await click('#ss-wp-tab-personality'), `[${vp.name}] open personality tab in workbench`);
    await waitFor(`document.querySelector('#ss-wp-oc-node-id') && document.querySelector('#ss-wp-oc-load')`, 'personality loader visible');
    const wbOcIdBeforeLoad = await ev(`document.querySelector('#ss-wp-oc-node-id').value`);
    assert.equal(wbOcIdBeforeLoad, targetOcId, `[${vp.name}] workbench #ss-wp-oc-node-id must auto-resolve to bound ${targetOcId}, got "${wbOcIdBeforeLoad}"`);
    await waitFor(`document.querySelector('#ss-wp-oc-facts')?.textContent.includes(${JSON.stringify(linkedCanon.linkedOcLabel || '迪卢克')})`, `workbench displays canonical OC facts for ${targetOcId}`);
    const wbFactsText = await ev(`document.querySelector('#ss-wp-oc-facts')?.textContent || ''`);
    assert.ok(wbFactsText.includes(linkedCanon.linkedOcLabel || '迪卢克'), `[${vp.name}] workbench facts must belong to ${targetOcId}`);

    // Preview read-only then apply edit ONLY to diluc
    const ocGraphBeforeDiluc = await (await fetch(`${base}/api/oc-sim/state`)).json();
    const dilucBefore = (ocGraphBeforeDiluc.graph?.nodes || []).find((n) => n.id === targetOcId);
    const otherBefore = (ocGraphBeforeDiluc.graph?.nodes || []).find((n) => n.id === secondTargetOcId);
    await setValue('#ss-wp-oc-op', 'update_node', 'change');
    await waitFor(`document.querySelector('#ss-wp-oc-autonomy')`, 'personality autonomy input visible');
    const targetAutonomy = String(((Number(dilucBefore?.values?.autonomy) || 50) + 7) % 90 + 10);
    await setValue('#ss-wp-oc-autonomy', targetAutonomy, 'input');
    assert.ok(await click('#ss-wp-oc-preview'), `[${vp.name}] preview diluc edit`);
    await waitFor(`document.querySelector('#ss-wp-oc-plan')`, 'diluc plan preview rendered');
    const ocGraphAfterPreview = await (await fetch(`${base}/api/oc-sim/state`)).json();
    assert.equal(ocGraphAfterPreview.ocRev, ocGraphBeforeDiluc.ocRev, `[${vp.name}] preview must be read-only`);
    assert.ok(await click('#ss-wp-oc-apply'), `[${vp.name}] apply diluc edit`);
    await waitFor(`document.querySelector('#ss-wp-oc-receipt')`, 'diluc receipt rendered');
    const ocGraphAfterDiluc = await (await fetch(`${base}/api/oc-sim/state`)).json();
    const dilucAfter = (ocGraphAfterDiluc.graph?.nodes || []).find((n) => n.id === targetOcId);
    const otherAfter = (ocGraphAfterDiluc.graph?.nodes || []).find((n) => n.id === secondTargetOcId);
    assert.equal(String(dilucAfter?.values?.autonomy), targetAutonomy, `[${vp.name}] apply must update selected target ${targetOcId}`);
    assert.equal(otherAfter?.values?.autonomy, otherBefore?.values?.autonomy, `[${vp.name}] apply must not mutate unrelated ${secondTargetOcId}`);
    await recorder.capture(send, `${shotPrefix}bind-03-workbench-linked.png`, { viewport: vp.name, step: 'workbench-linked-diluc' });

    // Return to actors view and confirm binding + selection persist
    assert.ok(await click('#ss-wp-return-story'), `[${vp.name}] return from workbench after link`);
    await waitFor(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor === ${JSON.stringify(bindActorId)}`, 'selected actor preserved on return');
    await ensureRightInspectorVisible();
    await waitFor(`document.querySelector('#ss-oc-link')?.value === ${JSON.stringify(targetOcId)} && document.querySelector('#ss-right')?.innerText.includes('OC 权威源：')`, 'binding persists on return');

    // 9c. Unlink via UI and verify stale binding is removed everywhere AND workbench shows empty/unlinked state
    await setValue('#ss-oc-link', '', 'change', { allowAriaLabel: true });
    assert.ok(await click('#ss-oc-bind'), `[${vp.name}] click #ss-oc-bind to unlink ${bindActorId}`);
    await waitFor(`document.querySelector('#ss-right')?.innerText.includes('当前角色没有明确关联') && document.querySelector('#ss-oc-link')?.value === ''`, 'inspector shows unlinked state');
    const unlinkedCanon = await getStudioCanonicalActor(bindActorId);
    assert.equal(unlinkedCanon.linkedOcId || null, null, `[${vp.name}] stale linkedOcId must be removed after unlink`);
    assert.equal(unlinkedCanon.ocParams || null, null, `[${vp.name}] stale ocParams projection must be removed after unlink`);
    await recorder.capture(send, `${shotPrefix}bind-04-unlinked-after.png`, { viewport: vp.name, step: 'unlinked-after' });

    // Enter workbench after unlink: must NOT show diluc or any fallback OC, must block submit and guide linking
    assert.ok(await click('#ss-inspector-open-wp'), `[${vp.name}] open workbench after unlink`);
    await closeMobileRightIfOpen();
    await waitFor(`document.querySelector('#ss-wp-workbench')`, 'workbench opened after unlink');
    assert.ok(await click('#ss-wp-tab-personality'), `[${vp.name}] open personality tab after unlink`);
    await waitFor(`document.querySelector('#ss-wp-oc-unlinked')`, 'unlinked guidance visible in workbench');
    const unlinkedOcNodeVal = await ev(`document.querySelector('#ss-wp-oc-node-id')?.value || ''`);
    assert.equal(unlinkedOcNodeVal, '', `[${vp.name}] #ss-wp-oc-node-id must be empty when unlinked, got "${unlinkedOcNodeVal}"`);
    const unlinkedFactsExists = await ev(`Boolean(document.querySelector('#ss-wp-oc-facts'))`);
    assert.equal(unlinkedFactsExists, false, `[${vp.name}] unlinked workbench must not display another person's facts`);
    const unlinkedReceiptExists = await ev(`Boolean(document.querySelector('#ss-wp-oc-receipt'))`);
    assert.equal(unlinkedReceiptExists, false, `[${vp.name}] unlinked workbench must clear stale receipt`);
    const unlinkedApplyDisabled = await ev(`Boolean(document.querySelector('#ss-wp-oc-apply')?.disabled)`);
    assert.equal(unlinkedApplyDisabled, true, `[${vp.name}] unlinked workbench must disable apply button`);
    assert.ok(await click('#ss-wp-return-story'), `[${vp.name}] return from workbench after unlink`);
    await waitFor(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor === ${JSON.stringify(bindActorId)}`, 'selected actor preserved after unlink return');
    await ensureRightInspectorVisible();
    await waitFor(`document.querySelector('#ss-oc-link')?.value === '' && document.querySelector('#ss-right')?.innerText.includes('当前角色没有明确关联')`, 'unlinked state persists after return');

    // 9d. Re-link to a DIFFERENT target (jean) via UI, enter workbench, verify real resolved ref is jean (no stale diluc!)
    await setValue('#ss-oc-link', secondTargetOcId, 'change', { allowAriaLabel: true });
    assert.ok(await click('#ss-oc-bind'), `[${vp.name}] click #ss-oc-bind to re-link ${bindActorId} -> ${secondTargetOcId}`);
    await waitFor(`document.querySelector('#ss-right')?.innerText.includes('OC 权威源：') && document.querySelector('#ss-right')?.innerText.includes('（${secondTargetOcId}）')`, 'inspector shows canonical OC authority after re-link to jean');
    const relinkedCanon = await getStudioCanonicalActor(bindActorId);
    assert.equal(relinkedCanon.linkedOcId, secondTargetOcId, `[${vp.name}] canonical linkedOcId must be ${secondTargetOcId} after re-link`);
    assert.ok(await click('#ss-inspector-open-wp'), `[${vp.name}] open workbench after re-link to jean`);
    await closeMobileRightIfOpen();
    await waitFor(`document.querySelector('#ss-wp-workbench')`, 'workbench opened after re-link to jean');
    assert.ok(await click('#ss-wp-tab-personality'), `[${vp.name}] open personality tab after re-link to jean`);
    await waitFor(`document.querySelector('#ss-wp-oc-node-id')?.value === ${JSON.stringify(secondTargetOcId)}`, 'workbench auto-resolves to new target jean');
    await waitFor(`document.querySelector('#ss-wp-oc-facts')?.textContent.includes(${JSON.stringify(relinkedCanon.linkedOcLabel || '琴')})`, 'workbench displays jean facts after re-link');
    assert.ok(await click('#ss-wp-return-story'), `[${vp.name}] return from workbench after re-link`);
    await waitFor(`document.querySelector('[data-life-actor].is-selected')?.dataset.lifeActor === ${JSON.stringify(bindActorId)}`, 'selected actor preserved after re-link return');
    await ensureRightInspectorVisible();
    await waitFor(`document.querySelector('#ss-oc-link')?.value === ${JSON.stringify(secondTargetOcId)} && document.querySelector('#ss-right')?.innerText.includes('OC 权威源：')`, 're-linked state persists after return');
    await recorder.capture(send, `${shotPrefix}bind-05-relinked-return.png`, { viewport: vp.name, step: 'relinked-return-jean' });

    return {
      viewport: vp.name,
      url: `${base}/`,
      size: `${vp.width}x${vp.height}`,
      mobile: vp.mobile,
      selectedActorId,
      bindingActorId: bindActorId,
      boundOcId: targetOcId,
      relinkedOcId: secondTargetOcId,
      wbOcIdAutoPopulated: wbOcIdBeforeLoad,
      simRevBefore: revBefore?.simRev ?? null,
      simRevAfter: revAfterRuleApply?.simRev ?? null,
      ocRevBefore: ocBefore?.ocGraphRev ?? null,
      ocRevAfter: ocAfterApply?.ocGraphRev ?? null,
      providerLifecycle,
      bindingStates: {
        initial: initialCanon.linkedOcId || null,
        linked: linkedCanon.linkedOcId || null,
        unlinked: unlinkedCanon.linkedOcId || null,
        relinked: relinkedCanon.linkedOcId || null,
      },
    };
  } catch (err) {
    caughtError = err;
  } finally {
    try { ws?.close(); } catch {}
    try {
      if (proc && proc.exitCode === null) {
        proc.kill();
        await withTimeout(new Promise((res) => proc.once('exit', res)), 3000, 'edge exit').catch(() => {
          try { proc.kill('SIGKILL'); } catch {}
        });
      }
    } catch {}
    try {
      await withTimeout(Promise.resolve(srv.stop()), 4000, 'server.stop');
    } catch (stopErr) {
      if (!caughtError) caughtError = stopErr;
    }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }

  if (caughtError) {
    throw caughtError;
  }
}

async function run() {
  const stamp = makeRunStamp();
  const shotDir = shotBaseDir
    ? (process.env.P1_SHOT_EXACT === '1' ? shotBaseDir : join(shotBaseDir, `m0102-binding-${stamp}`))
    : join(tmpdir(), `p1-m0102-binding-shots-${stamp}`);
  const recorder = createShotRecorder(shotDir);
  const selectedViewports = viewportFilter.length
    ? VIEWPORTS.filter((v) => viewportFilter.includes(v.name))
    : VIEWPORTS;
  assert.ok(selectedViewports.length > 0, `no matching viewports for P1_VIEWPORTS=${process.env.P1_VIEWPORTS}`);

  const results = [];
  for (const vp of selectedViewports) {
    const res = await runViewport(vp, recorder);
    results.push(res);
  }
  const sourceFingerprint = computeSourceFingerprint();
  const manifestPath = recorder.writeManifest({
    bindingOnly,
    providerLifecycleOnly,
    sourceFingerprint,
    results,
  });

  console.log('MODULE_01_02_JOURNEY PASS', JSON.stringify({
    shotDir,
    manifestPath,
    sourceFingerprint: sourceFingerprint.fingerprint,
    results,
  }));
}

run().catch((err) => { console.error('MODULE_01_02_JOURNEY FAIL', err); process.exitCode = 1; });
