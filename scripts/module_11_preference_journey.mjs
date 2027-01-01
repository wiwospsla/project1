// scripts/module_11_preference_journey.mjs
// Real Edge CDP browser journey (desktop 1280x900 + mobile 390x844) for Module 11 & T24
// same-public-facts readable draft pair blind review, rating/unblind, safe copy-work adoption,
// revocation, and unique timestamped evidence manifest with source hashes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
assert.ok(edge, 'Microsoft Edge executable not found');

const runUtc = new Date().toISOString();
const stamp = runUtc.replace(/[:.]/g, '-');
const outDir = resolve(process.cwd(), `data/review-m11/run-${stamp}`);
mkdirSync(outDir, { recursive: true });

const SOURCE_FILES = [
  'src/core/author_preference.mjs',
  'src/ui/routes/story_style.mjs',
  'src/ui/routes/board_routes.mjs',
  'src/ui/static/studio_shell.js',
  'src/ui/static/studio_shell.css',
  'scripts/module_11_preference_journey.mjs',
];
const sourceHashes = Object.fromEntries(
  SOURCE_FILES.map((rel) => {
    const abs = resolve(process.cwd(), rel);
    const hash = existsSync(abs)
      ? createHash('sha256').update(readFileSync(abs)).digest('hex')
      : null;
    return [rel, hash];
  }),
);
const sourceFingerprint = createHash('sha256').update(JSON.stringify(sourceHashes)).digest('hex').slice(0, 16);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function capture(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' }, 30000);
  const file = join(outDir, name);
  const buf = Buffer.from(data, 'base64');
  writeFileSync(file, buf);
  return {
    file,
    name,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

async function waitForExpr(evalJs, expr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    const remaining = Math.max(250, deadline - Date.now());
    try {
      const ok = await evalJs(expr, { awaitPromise: false, timeoutMs: Math.min(10000, remaining) });
      if (ok) return true;
      lastErr = null;
    } catch (e) {
      if (String(e?.message || '').startsWith('CDP command timeout: Runtime.evaluate')) {
        lastErr = e;
      } else {
        throw e;
      }
    }
    const waitMs = Math.min(150, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await sleep(waitMs);
  }
  if (lastErr) throw new Error(`Timed out waiting for: ${expr} (last error: ${lastErr.message})`);
  throw new Error(`Timed out waiting for: ${expr}`);
}

const trace = [];
const screenshots = [];
const record = (action, detail = {}) => {
  trace.push({ atUtc: new Date().toISOString(), action, ...detail });
};

const tmpDir = mkdtempSync(join(tmpdir(), 'p1-m11-ui-'));
const srv = createMondstadtRpgServer({
  configPath: join(tmpDir, 'config', 'app_config.json'),
  dataPath: join(tmpDir, 'data', 'user_data.json'),
  dbPath: join(tmpDir, 'p1.sqlite'),
  assetsDir: join(tmpDir, 'assets'),
});
const { port } = await srv.start(0, '127.0.0.1');
const base = `http://127.0.0.1:${port}`;
const url = `${base}/?studioCat=story_process`;
record('server_started', { url, dbMode: 'isolated_temp_sqlite' });

const cdpPort = await freePort();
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
let ws;
const pending = new Map();
let nextId = 1;
try {
  const target = await findPage(cdpPort, proc);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await waitSocket(ws);
  const send = (method, params = {}, timeoutMs = 30000) => sendCdp(ws, pending, nextId++, method, params, timeoutMs);
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const cb = pending.get(msg.id);
        if (msg.error) cb.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else cb.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(txt);
      }
    } catch { /* ignore */ }
  });
  const evalJs = async (expression, opts = {}) => {
    const { awaitPromise = false, timeoutMs = 20000 } = opts;
    const res = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, timeoutMs);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'JS eval error');
    return res.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-app[data-studio-rev] .ss-tree-item"))', 30000);
  await evalJs('(() => { const b = document.querySelector("#btn-enter-director"); if (b && getComputedStyle(b).display !== "none") b.click(); return true; })()');
  await evalJs('(() => { const t = document.querySelector("[data-ss-cat=story_process]"); if (t) t.click(); return !!t; })()');
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-panel") && document.querySelector("#ss-pref-active") && document.querySelector("#ss-pref-nodata"))', 15000);
  record('panel_loaded_desktop_1280x900', { url });

  // T24 Step 1: Generate same-public-facts readable draft pair (blinded)
  const hasStyleDropdowns = await evalJs('Boolean(document.querySelector("#ss-pref-blind-style-a") || document.querySelector("#ss-pref-blind-style-b"))');
  assert.equal(hasStyleDropdowns, false, 'Blind pair UI must NOT render style dropdowns before rating');
  const hudBefore = await evalJs('(() => { const h = document.querySelector("#governor-hud"); if (!h) return { exists: false }; const cs = getComputedStyle(h); const r = h.getBoundingClientRect(); return { exists: true, hidden: h.hidden, display: cs.display, height: r.height, width: r.width }; })()');
  assert.ok(!hudBefore.exists || hudBefore.hidden || hudBefore.display === 'none' || hudBefore.height === 0, `Legacy #governor-hud must stay hidden in studio shell, got ${JSON.stringify(hudBefore)}`);

  await evalJs(`(() => {
    document.querySelector('#ss-pref-blind-action').value = '在风花节石阶前观察来人';
    document.querySelector('#ss-pref-blind-action').dispatchEvent(new Event('input'));
    document.querySelector('#ss-pref-blind-gen').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-blind-grid") && document.querySelector("#ss-pref-blind-left") && document.querySelector("#ss-pref-blind-right"))', 15000);
  const blindMeta = await evalJs(`(() => {
    const box = document.querySelector('#ss-pref-blind-box');
    const tech = document.querySelector('#ss-pref-blind-tech');
    const meta = document.querySelector('#ss-pref-blind-meta')?.textContent || '';
    const left = document.querySelector('#ss-pref-blind-left')?.textContent || '';
    const right = document.querySelector('#ss-pref-blind-right')?.textContent || '';
    const visibleNoDetails = box ? Array.from(box.childNodes).map(n => n.tagName === 'DETAILS' ? '' : (n.textContent || '')).join(' ') : '';
    const techText = tech?.textContent || '';
    return { left, right, meta, visibleNoDetails, techOpen: Boolean(tech?.open), techText };
  })()`);
  assert.ok(blindMeta.left.includes('盲评中·来源已隐藏'), 'Left draft must be blinded before rating');
  assert.ok(blindMeta.right.includes('盲评中·来源已隐藏'), 'Right draft must be blinded before rating');
  assert.ok(blindMeta.meta.includes('盲评进行中'), 'Blind status must be localized to Chinese');
  assert.ok(blindMeta.meta.includes('风花广场'), 'Scene id must be mapped to Chinese scene label');
  assert.equal(blindMeta.techOpen, false, 'Technical details must start collapsed');
  for (const forbidden of ['subtle', 'direct', 'echo', 'windblume_plaza', 'pairId=', 'blind_open', 'rulesRev', 'providerRev', 't24-local-draft-rules-v1', 'offline-deterministic-template-v1', 'pair_']) {
    assert.ok(!blindMeta.visibleNoDetails.includes(forbidden), `Blind default view leaked token: ${forbidden}`);
  }
  assert.ok(!/subtle|direct|echo|t24-local-draft-rules-v1|offline-deterministic-template-v1|pair_/.test(blindMeta.techText), 'Blind collapsed tech details must not leak identity/hashes before rating');
  record('blind_pair_generated', { meta: blindMeta.meta, blindedVerified: true, hasStyleDropdowns, hudHiddenDesktop: true, techCollapsed: true });

  await evalJs('document.querySelector("#ss-pref-blind-box").scrollIntoView({ block: "start" }); true;');
  await sleep(200);
  screenshots.push(await capture(send, 'm11-desktop-1280x900-blind.png'));

  // T24 Step 2: Submit blind rating -> unblind without auto-writing preference
  await evalJs(`(() => {
    document.querySelector('#ss-pref-blind-note').value = 'M11 blind test rating';
    document.querySelector('#ss-pref-blind-note').dispatchEvent(new Event('input'));
    document.querySelector('#ss-pref-blind-rate-left').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-blind-unblinded"))', 15000);
  const afterRate = await evalJs('(() => ({ nodata: Boolean(document.querySelector("#ss-pref-nodata")), unblindedText: document.querySelector("#ss-pref-blind-unblinded")?.textContent || "", leftText: document.querySelector("#ss-pref-blind-left")?.textContent || "", rightText: document.querySelector("#ss-pref-blind-right")?.textContent || "" }))()');
  assert.equal(afterRate.nodata, true, 'Blind rating must NOT automatically activate any preference scope');
  assert.ok(afterRate.leftText.includes('已解盲'), 'Left draft should reveal style after rating');
  assert.ok(afterRate.unblindedText.includes('倾向草稿甲'), 'Unblinded outcome should use Chinese label');
  assert.ok(!afterRate.unblindedText.includes('prefer_left'), 'Unblinded default view must not expose raw prefer_left code');
  assert.ok(!afterRate.unblindedText.includes('winnerSlot='), 'Unblinded default view must not expose raw winnerSlot key');
  record('blind_rating_submitted_and_unblinded', { unblindedText: afterRate.unblindedText, noAutoPreferenceWrite: afterRate.nodata });

  // T24 Step 3: Explicit adoption via safe director work copy (new work UUID, rev 1)
  await evalJs('document.querySelector("#ss-pref-blind-adopt-left").click(); true;');
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-blind-open-adopted"))', 15000);
  const adoptedHref = await evalJs('document.querySelector("#ss-pref-blind-open-adopted")?.getAttribute("href") || ""');
  assert.ok(adoptedHref.includes('/director?workId='), `Expected link to new work copy, got: ${adoptedHref}`);
  record('blind_draft_adopted_as_new_work', { adoptedHref });

  await evalJs('document.querySelector("#ss-pref-blind-box").scrollIntoView({ block: "start" }); true;');
  await sleep(200);
  screenshots.push(await capture(send, 'm11-desktop-1280x900-unblinded-adopted.png'));

  // Step 4: Verify editor selector labels + quality section have no raw codes, then set explicit project preference subtle + compare A vs B
  const editorAndQualityCheck = await evalJs(`(() => {
    const valEl = document.querySelector('#ss-pref-value');
    const panel = document.querySelector('#ss-pref-panel');
    const qualityBox = document.querySelector('#ss-pref-quality-box');
    const isSelect = valEl?.tagName === 'SELECT';
    const selectedText = isSelect ? (valEl.selectedOptions?.[0]?.textContent || '') : (valEl?.value || '');
    const optionTexts = isSelect ? Array.from(valEl.options).map((o) => o.textContent || '') : [];
    const qualityNoDetails = qualityBox ? Array.from(qualityBox.childNodes).map((n) => n.tagName === 'DETAILS' ? '' : (n.textContent || '')).join(' ') : '';
    const panelVisibleNoDetails = panel ? Array.from(panel.querySelectorAll('#ss-pref-editor, #ss-pref-quality-box, #ss-pref-active, #ss-pref-history-box'))
      .map((box) => Array.from(box.childNodes).map((n) => n.tagName === 'DETAILS' ? '' : (n.textContent || '')).join(' ')).join(' ') : '';
    const rawLeaks = ['DANGLING_FORESHADOWS', 'CAUSAL_TIME_REVERSED', 'NO_HIDDEN_FACT_FOR_IRONY', 'OMNISCIENT_RISK', 'STORY_GRID_INCOMPLETE', 'MISSING_MCKEE_GAP', 'subtle', 'direct', 'echo', 'style=']
      .filter((tok) => panelVisibleNoDetails.includes(tok));
    return { isSelect, selectedText, optionTexts, qualityNoDetails, rawLeaks };
  })()`);
  assert.equal(editorAndQualityCheck.isSelect, true, 'Style preference value control must be a labeled selector');
  assert.equal(editorAndQualityCheck.selectedText, '含蓄动作', `Style selector must show Chinese label, got: ${editorAndQualityCheck.selectedText}`);
  assert.deepEqual(editorAndQualityCheck.rawLeaks, [], `Preference/quality visible UI leaked raw tokens: ${editorAndQualityCheck.rawLeaks.join(', ')}`);
  record('editor_and_quality_no_raw_tokens_verified', { selectedText: editorAndQualityCheck.selectedText, optionTexts: editorAndQualityCheck.optionTexts });

  await evalJs(`(() => {
    document.querySelector('#ss-pref-scope-type').value = 'project';
    document.querySelector('#ss-pref-scope-type').dispatchEvent(new Event('change'));
    document.querySelector('#ss-pref-dim').value = 'style';
    document.querySelector('#ss-pref-value').value = 'subtle';
    document.querySelector('#ss-pref-value').dispatchEvent(new Event('change'));
    document.querySelector('#ss-pref-note').value = 'M11 desktop journey: 含蓄动作';
    document.querySelector('#ss-pref-note').dispatchEvent(new Event('input'));
    document.querySelector('#ss-pref-save').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-status")?.textContent?.includes("当前工程"))');
  const afterSaveHistory = await evalJs(`(() => {
    const status = document.querySelector('#ss-pref-status')?.textContent || '';
    const active = document.querySelector('#ss-pref-active')?.textContent || '';
    const hist = document.querySelector('#ss-pref-history-box');
    const histText = hist ? hist.textContent || '' : '';
    const leaks = ['subtle', 'direct', 'echo', 'style=', 'DANGLING_FORESHADOWS', 'CAUSAL_TIME_REVERSED']
      .filter((t) => status.includes(t) || active.includes(t) || histText.includes(t));
    return { status, active, histText, leaks };
  })()`);
  assert.deepEqual(afterSaveHistory.leaks, [], `After-save status/active/history leaked raw tokens: ${afterSaveHistory.leaks.join(', ')}`);
  assert.ok(afterSaveHistory.status.includes('含蓄动作') && afterSaveHistory.active.includes('含蓄动作'), 'Status and active preference must show Chinese style label');
  assert.ok(afterSaveHistory.histText.includes('暂无显式反馈记录') || afterSaveHistory.histText.includes('含蓄动作'), 'History must not leak raw style tokens');
  record('explicit_preference_saved', { scope: 'project', dim: 'style', value: 'subtle', historyLocalized: true });

  // Submit explicit feedback to verify feedback history renders Chinese style label
  await evalJs(`(() => {
    document.querySelector('#ss-pref-feedback-btn').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-history-box")?.textContent?.includes("含蓄动作"))', 10000);
  const afterFeedbackHistory = await evalJs(`(() => {
    const histText = document.querySelector('#ss-pref-history-box')?.textContent || '';
    const leaks = ['subtle', 'direct', 'echo', 'style=', 'DANGLING_FORESHADOWS', 'CAUSAL_TIME_REVERSED']
      .filter((t) => histText.includes(t));
    return { histText, leaks };
  })()`);
  assert.deepEqual(afterFeedbackHistory.leaks, [], `Feedback history leaked raw tokens: ${afterFeedbackHistory.leaks.join(', ')}`);
  assert.ok(afterFeedbackHistory.histText.includes('含蓄动作'), 'Feedback history must show Chinese style label');
  record('explicit_feedback_history_localized', { historyLocalized: true });

  await evalJs(`(() => {
    document.querySelector('#ss-pref-cmp-mode').value = 'override';
    document.querySelector('#ss-pref-cmp-mode').dispatchEvent(new Event('change'));
    document.querySelector('#ss-pref-cmp-style').value = 'direct';
    document.querySelector('#ss-pref-cmp-style').dispatchEvent(new Event('change'));
    document.querySelector('#ss-pref-compare-btn').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-compare-result") && document.querySelector("#ss-pref-compare-hash")?.textContent?.includes("✓ 一致"))');
  const blindArchiveText = await evalJs('document.querySelector("#ss-pref-historical-blind")?.textContent || ""');
  const blindArchiveDetails = await evalJs('document.querySelector("#ss-pref-quality-box")?.textContent || ""');
  assert.ok(!blindArchiveText.includes('docs/review-10258726/blind.json'), `Historical path must be collapsed in details, got: ${blindArchiveText}`);
  assert.ok(blindArchiveDetails.includes('docs/review-10258726/blind.json'), 'Historical archive path should remain available inside collapsed details');
  record('policy_compare_and_historical_archive_checked', { sameFactsHashVerified: true });

  // Deliberate failure mode: simulate 409 conflict & confirm truthful error banner
  await evalJs(`(() => {
    const orig = window.fetch;
    window.__m11OrigFetch = orig;
    window.fetch = (u, opts) => {
      if (String(u).includes('/api/preferences') && opts?.method === 'POST') {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, code: 'STALE_SCOPE_PREFERENCE' }), {
          status: 409, headers: { 'Content-Type': 'application/json' },
        }));
      }
      return orig(u, opts);
    };
    document.querySelector('#ss-pref-save').click();
    return true;
  })()`);
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-error")?.textContent?.includes("版本冲突"))');
  await evalJs('window.fetch = window.__m11OrigFetch; true;');
  record('stale_conflict_409_verified', { code: 'STALE_SCOPE_PREFERENCE' });

  // Mobile 390x844 check
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url });
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-app[data-studio-rev] .ss-tree-item"))', 30000);
  await evalJs('(() => { const b = document.querySelector("#btn-enter-director"); if (b && getComputedStyle(b).display !== "none") b.click(); return true; })()');
  await evalJs('(() => { const t = document.querySelector("[data-ss-cat=story_process]"); if (t) t.click(); return !!t; })()');
  await waitForExpr(evalJs, 'Boolean(document.querySelector("#ss-pref-panel") && document.querySelector("#ss-pref-blind-box"))');
  await evalJs('document.querySelector("#ss-pref-blind-box").scrollIntoView({ block: "start" }); true;');
  await sleep(250);
  const mobileChecks = await evalJs(`(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const h = document.querySelector('#governor-hud');
    const hRect = h ? h.getBoundingClientRect() : null;
    const hStyle = h ? getComputedStyle(h) : null;
    const hudVisible = Boolean(h && !h.hidden && hStyle.display !== 'none' && hRect && hRect.height > 0 && hRect.bottom > 0 && hRect.top < window.innerHeight);
    const box = document.querySelector('#ss-pref-blind-box');
    const boxRect = box ? box.getBoundingClientRect() : null;
    const hasDropdown = Boolean(document.querySelector('#ss-pref-blind-style-a') || document.querySelector('#ss-pref-blind-style-b'));
    const clipCheck = Array.from(document.querySelectorAll('#ss-pref-blind-box .ss-btn, #ss-pref-blind-box .ss-input, #ss-pref-blind-box pre')).every((el) => {
      const r = el.getBoundingClientRect();
      return r.right <= window.innerWidth + 2 && r.left >= -2;
    });
    const visibleNoDetails = box ? Array.from(box.childNodes).map(n => n.tagName === 'DETAILS' ? '' : (n.textContent || '')).join(' ') : '';
    const leaks = ['windblume_plaza', 'pairId=', 'blind_open', 'adopted', 'rated', 'prefer_left', 'prefer_right', 'rulesRev', 'providerRev', 't24-local-draft-rules-v1', 'offline-deterministic-template-v1']
      .filter((t) => visibleNoDetails.includes(t));
    return { overflow, hudVisible, hasDropdown, clipCheck, leaks, boxWidth: boxRect?.width || 0 };
  })()`);
  screenshots.push(await capture(send, 'm11-mobile-390x844.png'));
  assert.equal(mobileChecks.overflow, false, 'Mobile 390x844 should not overflow horizontally');
  assert.equal(mobileChecks.hudVisible, false, 'Mobile 390x844 must not show overlapping #governor-hud');
  assert.equal(mobileChecks.hasDropdown, false, 'Mobile 390x844 must not show blind style dropdowns');
  assert.equal(mobileChecks.clipCheck, true, 'Mobile 390x844 blind controls/text must stay inside viewport width');
  assert.deepEqual(mobileChecks.leaks, [], `Mobile 390x844 leaked technical tokens: ${mobileChecks.leaks.join(', ')}`);
  record('mobile_390x844_verified', mobileChecks);
  const mobileOverflow = mobileChecks.overflow;

  const realErrors = [...consoleErrors, ...pageErrors].filter((e) => !e.includes('409'));
  assert.equal(realErrors.length, 0, `Unexpected runtime errors: ${realErrors.join(' | ')}`);

  const manifest = {
    schema: 'p1.m11_t24_journey_manifest.v1',
    executedAtUtc: runUtc,
    completedAtUtc: new Date().toISOString(),
    url,
    outDir,
    viewports: ['1280x900', '390x844'],
    sourceFingerprint,
    sourceHashes,
    screenshots,
    trace,
    mobileOverflow,
    consoleErrors,
    pageErrors,
    status: 'PASS',
    literaryQualityClaim: false,
    note: 'Deterministic offline same-public-facts draft pair & blind review workflow verified on isolated temp DB; no literary quality improvement claimed.',
  };
  const manifestPath = join(outDir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  console.log('MODULE_11_UI_JOURNEY_PASS', JSON.stringify({ manifestPath, outDir, sourceFingerprint, screenshots: screenshots.map((s) => s.name), mobileOverflow }));
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { proc?.kill(); } catch { /* ignore */ }
  await srv.stop();
  await sleep(200);
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
