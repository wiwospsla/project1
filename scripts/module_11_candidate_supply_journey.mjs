// scripts/module_11_candidate_supply_journey.mjs
// Real Edge CDP browser evidence script for T24 candidate supply truth (negative result).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const REPO_ROOT = 'D:\\project1_rp';
const ACCEPTANCE = '8c112e06-7a5a-4463-afc2-2c41e6e98a1d';
const FORBIDDEN_PORTS = new Set([53292, 53293, 53294, 53295]);
const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
assert.ok(edge, 'Microsoft Edge executable not found');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function utcStamp() {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function allocateFreePortOnce() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function freeGuardedPort(label = 'tcp') {
  const maxAttempts = 12;
  let lastPort = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const port = await allocateFreePortOnce();
    lastPort = port;
    if (!FORBIDDEN_PORTS.has(port)) {
      assert.ok(!FORBIDDEN_PORTS.has(port), `${label} allocated forbidden port ${port}`);
      return port;
    }
  }
  throw new Error(`Failed to allocate ${label} port outside 53292..53295 (last port: ${lastPort})`);
}

async function startGuardedServer(dir) {
  const maxAttempts = 12;
  let lastPort = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const srv = createMondstadtRpgServer({
      configPath: join(dir, 'config', 'app_config.json'),
      dataPath: join(dir, 'data', 'user_data.json'),
      dbPath: join(dir, 'p1.sqlite'),
      assetsDir: join(dir, 'assets'),
    });
    const { port } = await srv.start(0, '127.0.0.1');
    lastPort = port;
    if (!FORBIDDEN_PORTS.has(port)) {
      assert.ok(!FORBIDDEN_PORTS.has(port), `HTTP server allocated forbidden port ${port}`);
      return { srv, port };
    }
    await srv.stop();
  }
  throw new Error(`Failed to allocate HTTP server port outside 53292..53295 (last port: ${lastPort})`);
}

async function waitForExpr(evalJs, expr, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evalJs(expr);
    if (ok) return true;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for: ${expr}`);
}

function assertNotExists(filePath) {
  assert.equal(existsSync(filePath), false, `Refusing to overwrite existing evidence file: ${filePath}`);
}

const outDir = resolve(REPO_ROOT, 'docs/review-t24-candidate-supply', utcStamp());
mkdirSync(outDir, { recursive: true });
const desktopShotPath = join(outDir, '01-desktop-compare.png');
const mobileShotPath = join(outDir, '02-mobile-compare.png');
const manifestPath = join(outDir, 'manifest.json');
assertNotExists(desktopShotPath);
assertNotExists(mobileShotPath);
assertNotExists(manifestPath);

async function capture(send, filePath) {
  assertNotExists(filePath);
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(filePath, Buffer.from(data, 'base64'));
  return filePath;
}

function extractLabel(text) {
  const start = text.indexOf('] ');
  if (start === -1) return null;
  const after = text.slice(start + 2);
  const end = after.indexOf(' · ');
  if (end === -1) return null;
  return after.slice(0, end).trim();
}

const tmpDir = mkdtempSync(join(tmpdir(), 'p1-t24-ui-'));
const { srv, port } = await startGuardedServer(tmpDir);
const base = `http://127.0.0.1:${port}`;
const journeyUrl = `${base}/?studioCat=story_process`;
const cdpPort = await freeGuardedPort('edge-cdp');
const userData = join(tmpDir, 'edge-profile');

const proc = spawn(edge, [
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${userData}`,
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

const consoleErrors = [];
const pageErrors = [];
const assertions = [];
const steps = [];
let ws;
const pending = new Map();
let nextId = 1;

try {
  const target = await findPage(cdpPort, proc);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await waitSocket(ws);
  const send = (method, params = {}) => sendCdp(ws, pending, nextId++, method, params);
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const cb = pending.get(msg.id);
        if (msg.error) cb.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else cb.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(txt);
      }
    } catch { /* ignore malformed event */ }
  });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'JS eval error');
    return res.result?.value;
  };

  const openStoryProcess = async (requireNoData) => {
    await send('Page.navigate', { url: journeyUrl });
    await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-app[data-studio-rev] .ss-tree-item"))', 30000);
    await evalJs(`(() => {
      const b = document.querySelector('#btn-enter-director');
      if (b && getComputedStyle(b).display !== 'none') b.click();
      return true;
    })()`);
    await evalJs(`(() => {
      const t = document.querySelector('[data-ss-cat=story_process]');
      if (t) t.click();
      return Boolean(t);
    })()`);
    const cond = requireNoData
      ? 'Boolean(document.querySelector("#ss-pref-panel") && document.querySelector("#ss-pref-active") && document.querySelector("#ss-pref-nodata"))'
      : 'Boolean(document.querySelector("#ss-pref-panel") && document.querySelector("#ss-pref-active"))';
    await waitForExpr(evalJs, cond, 15000);
  };

  const saveSubtlePreference = async (noteText) => {
    await evalJs(`(() => {
      const scope = document.querySelector('#ss-pref-scope-type');
      scope.value = 'project';
      scope.dispatchEvent(new Event('change'));
      document.querySelector('#ss-pref-dim').value = 'style';
      const val = document.querySelector('#ss-pref-value');
      val.value = 'subtle';
      val.dispatchEvent(new Event('input'));
      const note = document.querySelector('#ss-pref-note');
      note.value = ${JSON.stringify(noteText)};
      note.dispatchEvent(new Event('input'));
      document.querySelector('#ss-pref-save').click();
      return true;
    })()`);
    await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-status")?.textContent?.includes("project"))');
  };

  const runSameFactCompare = async () => {
    await evalJs(`(() => {
      const mode = document.querySelector('#ss-pref-cmp-mode');
      mode.value = 'override';
      mode.dispatchEvent(new Event('change'));
      const style = document.querySelector('#ss-pref-cmp-style');
      style.value = 'direct';
      style.dispatchEvent(new Event('change'));
      document.querySelector('#ss-pref-compare-btn').click();
      return true;
    })()`);
    await waitForExpr(
      evalJs,
      'Boolean(document.querySelector("#ss-pref-compare-result") && document.querySelector("#ss-pref-compare-hash")?.textContent?.includes("✓ 一致"))',
    );
  };

  await send('Page.enable');
  await send('Runtime.enable');

  // Step 1: desktop 1280x900
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await openStoryProcess(true);
  steps.push('Desktop 1280x900: navigated to story_process and waited for #ss-pref-panel, #ss-pref-active, #ss-pref-nodata');

  // Step 2: set explicit project preference subtle
  await saveSubtlePreference('T24 candidate supply truth: subtle project preference');
  steps.push('Desktop: set project preference style=subtle via real controls and confirmed #ss-pref-status includes project');

  // Step 3: run same-fact comparison against override style=direct
  await runSameFactCompare();
  steps.push('Desktop: ran same-fact comparison (override style=direct) and confirmed #ss-pref-compare-hash includes ✓ 一致');

  // Step 4: collect DOM facts & assert 4a-4f
  const domFacts = await evalJs(`(() => {
    const cmpBox = document.querySelector('#ss-pref-compare-result');
    const cmpContainer = cmpBox ? cmpBox.parentElement : null;
    const cols = cmpBox ? Array.from(cmpBox.querySelectorAll('.ss-pref-compare-col')) : [];
    const colItems = cols.map((col) => Array.from(col.querySelectorAll('li')).map((li) => (li.textContent || '').trim()));
    const metas = cmpContainer ? Array.from(cmpContainer.querySelectorAll('.ss-wp-meta')).map((el) => (el.textContent || '').trim()) : [];
    const panel = document.querySelector('#ss-pref-panel');
    const controlEls = panel ? Array.from(panel.querySelectorAll('button, select, input, label, [id*="pref"]')) : [];
    const panelControlTexts = controlEls.map((el) => {
      const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      const val = el.tagName === 'INPUT' ? (el.placeholder || el.value || '') : '';
      const id = el.id || '';
      return [el.tagName.toLowerCase(), id ? '#' + id : '', txt || val].filter(Boolean).join(' ');
    });
    const blindEl = document.querySelector('#ss-pref-historical-blind');
    return {
      colCount: cols.length,
      colItems,
      metas,
      panelControlTexts,
      blindText: blindEl ? (blindEl.textContent || '').trim() : null,
    };
  })()`);

  // 4a. exactly 2 compare columns
  const ok4a = domFacts.colCount === 2;
  assertions.push({
    name: '4a_two_compare_columns',
    ok: ok4a,
    detail: `colCount=${domFacts.colCount}`,
  });
  assert.equal(domFacts.colCount, 2, `Expected 2 .ss-pref-compare-col elements, got ${domFacts.colCount}`);

  // 4b. every li <= 90 chars and no prose paragraph
  const allLiTexts = domFacts.colItems.flat();
  const proseRe = /[。！？].{12,}/;
  const badLi = allLiTexts.filter((t) => t.length > 90 || proseRe.test(t));
  const ok4b = allLiTexts.length > 0 && badLi.length === 0;
  assertions.push({
    name: '4b_compare_items_short_no_prose',
    ok: ok4b,
    detail: `totalItems=${allLiTexts.length}, maxLen=${Math.max(0, ...allLiTexts.map((t) => t.length))}, violations=${badLi.length}`,
  });
  assert.ok(ok4b, `Expected short non-prose compare items, violations: ${JSON.stringify(badLi)}`);

  // 4c. both columns list the SAME set of candidate labels
  const labelsColA = domFacts.colItems[0].map(extractLabel);
  const labelsColB = domFacts.colItems[1].map(extractLabel);
  const sortedA = [...labelsColA].sort();
  const sortedB = [...labelsColB].sort();
  const ok4c = sortedA.every((l) => Boolean(l))
    && sortedB.every((l) => Boolean(l))
    && JSON.stringify(sortedA) === JSON.stringify(sortedB);
  assertions.push({
    name: '4c_same_candidate_label_set',
    ok: ok4c,
    detail: `colA=${JSON.stringify(labelsColA)} colB=${JSON.stringify(labelsColB)}`,
  });
  assert.deepEqual(sortedA, sortedB, `Expected identical candidate label sets: A=${JSON.stringify(labelsColA)} B=${JSON.stringify(labelsColB)}`);
  assert.ok(sortedA.every((l) => Boolean(l)), `Failed to parse labels from compare items: ${JSON.stringify(domFacts.colItems)}`);

  // 4d. .ss-wp-meta disclaimer present
  const qualityMeta = domFacts.metas.find((m) => m.includes('不代表叙事文学质量已提升')) || '';
  const ok4d = Boolean(qualityMeta);
  assertions.push({
    name: '4d_quality_claim_disclaimer',
    ok: ok4d,
    detail: qualityMeta || `missing in metas=${JSON.stringify(domFacts.metas)}`,
  });
  assert.ok(ok4d, `Expected quality disclaimer in .ss-wp-meta, got: ${JSON.stringify(domFacts.metas)}`);

  // 4e. no fake blind review control inside #ss-pref-panel
  const fakeBlindRe = /盲评|盲读|双稿|采纳草稿|采用草稿|盲选|解盲/;
  const fakeMatches = domFacts.panelControlTexts.filter((t) => fakeBlindRe.test(t));
  const ok4e = fakeMatches.length === 0;
  assertions.push({
    name: '4e_no_fake_blind_review_control',
    ok: ok4e,
    detail: `scannedControls=${domFacts.panelControlTexts.length}, matches=${JSON.stringify(fakeMatches)}`,
  });
  assert.equal(fakeMatches.length, 0, `Unexpected blind-review-like control(s): ${JSON.stringify(fakeMatches)}`);

  // 4f. read-only historical blind archive reference present
  const ok4f = typeof domFacts.blindText === 'string' && domFacts.blindText.includes('docs/review-10258726/blind.json');
  assertions.push({
    name: '4f_historical_blind_reference',
    ok: ok4f,
    detail: domFacts.blindText || 'missing #ss-pref-historical-blind',
  });
  assert.ok(ok4f, `Expected #ss-pref-historical-blind to mention docs/review-10258726/blind.json, got: ${domFacts.blindText}`);

  // Step 5: desktop screenshot
  await evalJs('document.querySelector("#ss-pref-panel").scrollIntoView({ block: "start" }); true;');
  await sleep(200);
  await capture(send, desktopShotPath);
  steps.push('Desktop: scrolled #ss-pref-panel into view and captured 01-desktop-compare.png');

  // Step 6: mobile 390x844
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await openStoryProcess(false);
  await saveSubtlePreference('T24 candidate supply truth: mobile check');
  await runSameFactCompare();
  await evalJs('document.querySelector("#ss-pref-panel").scrollIntoView({ block: "start" }); true;');
  await sleep(200);
  const mobileMetrics = await evalJs('({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })');
  const mobileOverflow = mobileMetrics.scrollWidth > mobileMetrics.innerWidth + 1;
  await capture(send, mobileShotPath);
  steps.push('Mobile 390x844: re-navigated, re-ran steps 2-3, scrolled panel into view, checked overflow, captured 02-mobile-compare.png');
  assertions.push({
    name: 'mobile_no_horizontal_overflow',
    ok: !mobileOverflow,
    detail: `scrollWidth=${mobileMetrics.scrollWidth}, innerWidth=${mobileMetrics.innerWidth}`,
  });
  assert.equal(mobileOverflow, false, `Mobile 390 overflowed horizontally: ${JSON.stringify(mobileMetrics)}`);

  // Step 7: runtime errors check
  const noErrors = consoleErrors.length === 0 && pageErrors.length === 0;
  assertions.push({
    name: 'no_runtime_console_or_page_errors',
    ok: noErrors,
    detail: `consoleErrors=${consoleErrors.length}, pageErrors=${pageErrors.length}`,
  });
  assert.equal(noErrors, true, `Unexpected errors: console=${JSON.stringify(consoleErrors)} page=${JSON.stringify(pageErrors)}`);

  const repoHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  const sourceFiles = [
    'src/core/author_preference.mjs',
    'src/ui/routes/story_style.mjs',
    'src/ui/static/studio_shell.js',
    'src/core/story_compass.mjs',
    'scripts/module_11_candidate_supply_journey.mjs',
  ];
  const sourcesSha256 = {};
  for (const rel of sourceFiles) {
    sourcesSha256[rel] = sha256File(resolve(REPO_ROOT, rel));
  }

  const allAssertionsOk = assertions.every((a) => a.ok);
  const manifest = {
    acceptance: ACCEPTANCE,
    task: 'T24 candidate supply truth / negative result',
    conclusion: 'negative',
    conclusionDetail: 'The deterministic candidate supply contains no readable draft, so no real dual-draft blind review exists and no blind-review control was added.',
    repoHead,
    url: journeyUrl,
    outDir,
    executedAt: new Date().toISOString(),
    viewports: [
      { name: 'desktop', width: 1280, height: 900, url: journeyUrl },
      { name: 'mobile', width: 390, height: 844, url: journeyUrl },
    ],
    steps,
    assertions,
    compareColumnItems: domFacts.colItems,
    panelControlTexts: domFacts.panelControlTexts,
    consoleErrors,
    pageErrors,
    screenshots: [
      { name: '01-desktop-compare.png', viewport: '1280x900', url: journeyUrl, step: 'Desktop comparison result after setting project style=subtle and override style=direct' },
      { name: '02-mobile-compare.png', viewport: '390x844', url: journeyUrl, step: 'Mobile comparison result in matching state' },
    ],
    sourcesSha256,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log('MODULE_11_CANDIDATE_SUPPLY_JOURNEY_PASS', JSON.stringify({
    outDir,
    manifestPath,
    screenshots: [desktopShotPath, mobileShotPath],
    allAssertionsOk,
  }));
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { proc?.kill(); } catch { /* ignore */ }
  await srv.stop();
  await sleep(200);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
