// scripts/module_07_activity_journey.mjs
// Real Edge browser journey (desktop 1280x900 + mobile 390x844) for Module 07.
// Covers: clockmaker/ferry scenario, actor-specific eligibility differences, isolated preview no-write,
// confirm commit once, suspend/resume, negative control (untrusted/revoked), author spec editor, zero console errors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
const utcCompact = runStamp.replace(/[-]/g, '').replace(/\d{3}Z$/, 'Z');
const shotDir = process.env.P1_SHOT_DIR || join(process.cwd(), 'data', 'foreman', `p1-m07-author-editor-r17-${utcCompact}`);
const manifestEntries = [];
const sourceFingerprint = (() => {
  const hash = createHash('sha256');
  for (const rel of [
    'src/core/activity_engine.mjs',
    'src/core/gamelet_engine.mjs',
    'src/core/unified_studio_store.mjs',
    'src/ui/routes/studio_routes.mjs',
    'src/ui/static/studio_shell.js',
  ]) {
    const abs = join(process.cwd(), rel);
    if (existsSync(abs)) {
      hash.update(rel);
      hash.update(readFileSync(abs));
    }
  }
  return hash.digest('hex').slice(0, 16);
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function capture(send, name, meta = {}) {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  const res = await send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(res.data, 'base64');
  const filePath = join(shotDir, name);
  writeFileSync(filePath, buf);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  manifestEntries.push({
    file: name,
    bytes: buf.length,
    sha256,
    url: meta.url || '',
    viewport: meta.viewport || '',
    sourceFingerprint,
    capturedAt: new Date().toISOString(),
  });
  writeFileSync(join(shotDir, 'manifest.json'), JSON.stringify({
    runStamp,
    sourceFingerprint,
    shotDir,
    entries: manifestEntries,
  }, null, 2));
}

async function seedWorld(base) {
  const post = async (body) => {
    const r = await fetch(`${base}/api/studio/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    assert.equal(r.status, 200, `seed ${body.op} failed: ${JSON.stringify(d)}`);
    return d;
  };
  await post({ op: 'create_scene', id: 'sc_ferry_pier', name: '北岸渡口钟坊', visibility: 'public' });
  await post({ op: 'create_actor', id: 'act_horologist', name: '钟匠阿林', archetype: '修表匠', sceneId: 'sc_ferry_pier' });
  await post({ op: 'create_actor', id: 'act_ferryman', name: '渡工老周', archetype: '摆渡人', sceneId: 'sc_ferry_pier' });
  await post({ op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'craft', label: '技艺', value: 65, min: 0, max: 100 });
  await post({ op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'parts', label: '备件', value: 3, min: 0, max: 100 });
  await post({ op: 'add_custom_axis', scope: 'actor', actorId: 'act_horologist', key: 'funds', label: '筹码', value: 20, min: 0, max: 100 });
  await post({ op: 'add_custom_axis', scope: 'actor', actorId: 'act_ferryman', key: 'craft', label: '技艺', value: 12, min: 0, max: 100 });
  await post({ op: 'add_custom_axis', scope: 'actor', actorId: 'act_ferryman', key: 'parts', label: '备件', value: 4, min: 0, max: 100 });
  await post({ op: 'activity_set_permission', actorId: 'act_horologist', action: 'operate_repair', status: 'permit' });
  await post({ op: 'activity_set_permission', actorId: 'act_horologist', action: 'negotiate_charter', status: 'permit' });
  await post({ op: 'activity_set_consent', actorId: 'act_horologist', action: 'negotiate_charter', status: 'granted' });
  await post({ op: 'select_focus', actorId: 'act_horologist', sceneId: 'sc_ferry_pier' });
  // Disable optional gamelet provider to prove standalone activity workbench still works in UI.
  await post({ op: 'plugin_toggle', pluginId: 'core_nonbinary_gamelets', enabled: false });
}

async function runViewport(label, width, height) {
  const dir = mkdtempSync(join(tmpdir(), `p1-m07-ui-${label}-`));
  const profile = mkdtempSync(join(tmpdir(), `p1-m07-edge-${label}-`));
  const srv = createMondstadtRpgServer({
    configPath: join(dir, 'config', 'app_config.json'),
    dataPath: join(dir, 'data', 'user_data.json'),
    dbPath: join(dir, 'data', 'rp_store.sqlite'),
    assetsDir: join(dir, 'assets'),
    lifeTestInterval: 0,
  });
  let proc = null;
  let ws = null;
  try {
    const { port } = await srv.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    await seedWorld(base);

    const dbgPort = await freePort();
    proc = spawn(edge, [
      '--headless=new',
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ], { stdio: 'ignore' });

    const target = await findPage(dbgPort, proc);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await waitSocket(ws);
    let id = 0;
    const pending = new Map();
    const consoleErrors = [];
    const waitLoad = new Set();
    let lastLoadAt = 0;
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) cb.reject(new Error(msg.error.message || 'CDP error'));
          else cb.resolve(msg.result);
          return;
        }
        if (msg.method === 'Page.loadEventFired') {
          lastLoadAt = Date.now();
          for (const resolve of waitLoad) resolve(lastLoadAt);
          waitLoad.clear();
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          consoleErrors.push(msg.params?.exceptionDetails?.text || 'exception');
        }
      } catch { /* ignore */ }
    });
    const send = (method, params = {}, timeout = 15000) => sendCdp(ws, pending, ++id, method, params, timeout);
    const navigateAndWait = async (url, timeoutMs = 45000) => {
      const start = Date.now();
      let done;
      const loaded = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waitLoad.delete(done);
          reject(new Error(`timeout waiting for Page.loadEventFired (${url})`));
        }, timeoutMs);
        done = (ts) => { clearTimeout(timer); resolve(ts); };
        waitLoad.add(done);
      });
      await send('Page.navigate', { url });
      await loaded;
      return Date.now() - start;
    };
    const evalJs = async (expression, timeout = 15000) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'JS eval error');
      return r.result?.value;
    };
    const waitFor = async (expr, timeoutMs = 15000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const ok = await evalJs(`Boolean(${expr})`);
        if (ok) return true;
        await sleep(120);
      }
      throw new Error(`timeout waiting for ${expr}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    const navMs = await navigateAndWait(`${base}/?studioCat=gamelet`);
    const readyT0 = Date.now();
    try {
      await waitFor('Boolean(document.getElementById("ss-act-list"))', 15000);
    } catch (e) {
      const diag = await evalJs('({url: location.href, readyState: document.readyState, hasWb: !!document.getElementById("ss-activity-workbench"), bodyLen: document.body?.innerText?.length, errs: window.__m07Errs || []})');
      console.error(`DIAG ${label}:`, diag, 'navMs:', navMs, 'consoleErrors:', consoleErrors);
      throw e;
    }
    const readyMs = Date.now() - readyT0;

    // Wait for actor selector to show clockmaker and repair card to be available.
    await waitFor('document.querySelector(\'[data-activity-id="act_coop_repair"]\')');

    // Verify explicit discovery state is ready and no permanent loading placeholder remains.
    const initialDiscState = await evalJs('document.getElementById("ss-activity-workbench")?.getAttribute("data-discovery-state")');
    assert.equal(initialDiscState, 'ready', `${label}: expected ready discovery state after load`);
    assert.equal(await evalJs('Boolean(document.getElementById("ss-act-loading"))'), false, `${label}: loading notice must clear when ready`);

    // Assert degraded optional gamelet provider banner is honestly displayed.
    const hasDegrade = await evalJs('Boolean(document.querySelector(\'[data-activity-id="act_formal_negotiation"] [data-degraded="true"]\'))');
    assert.equal(hasDegrade, true, `${label}: expected degraded notice when gamelets plugin disabled`);

    // Controlled failure on /api/studio/action activity_discover followed by Retry recovery:
    // verify stale cards clear, plain-language error + Retry button appear, no permanent loading text,
    // and clicking Retry re-requests current actor/scene discovery and restores active activities.
    await evalJs(`(() => {
      const origFetch = window.fetch.bind(window);
      let failOnce = true;
      window.__m07DiscoverLog = [];
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (url.includes('/api/studio/action') && init?.body) {
          let parsed = null;
          try { parsed = JSON.parse(init.body); } catch {}
          if (parsed?.op === 'activity_discover') {
            window.__m07DiscoverLog.push({ actorId: parsed.actorId, sceneId: parsed.sceneId, failed: failOnce });
            if (failOnce) {
              failOnce = false;
              return new Response(JSON.stringify({ ok: false, code: 'DISCOVER_TEMP_FAIL' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              });
            }
          }
        }
        return origFetch(input, init);
      };
      window.__m07RestoreFetch = () => { window.fetch = origFetch; };
      document.getElementById('ss-act-refresh').click();
    })()`);
    await waitFor('document.getElementById("ss-act-discovery-error") && document.getElementById("ss-act-retry")');
    const errState = await evalJs(`({
      state: document.getElementById("ss-activity-workbench")?.getAttribute("data-discovery-state"),
      errText: document.getElementById("ss-act-discovery-error-text")?.textContent || "",
      hasLoading: Boolean(document.getElementById("ss-act-loading")),
      hasStaleList: Boolean(document.getElementById("ss-act-list")),
      logLen: window.__m07DiscoverLog.length,
    })`);
    assert.equal(errState.state, 'error', `${label}: discovery state must be error on failure`);
    assert.equal(errState.hasLoading, false, `${label}: permanent loading indicator must not remain on error`);
    assert.equal(errState.hasStaleList, false, `${label}: stale activity list must not remain on error`);
    assert.ok(errState.errText.length >= 6 && !/DISCOVER_TEMP_FAIL|503/.test(errState.errText),
      `${label}: expected plain-language error text, got: ${errState.errText}`);
    await evalJs('document.getElementById("ss-act-retry").click()');
    await waitFor('document.getElementById("ss-act-list") && !document.getElementById("ss-act-discovery-error")');
    const recovered = await evalJs(`(() => {
      const log = window.__m07DiscoverLog.slice();
      window.__m07RestoreFetch?.();
      return {
        state: document.getElementById("ss-activity-workbench")?.getAttribute("data-discovery-state"),
        hasLoading: Boolean(document.getElementById("ss-act-loading")),
        repairStatus: document.querySelector('[data-activity-id="act_coop_repair"]')?.dataset.activityStatus || "",
        log,
      };
    })()`);
    assert.equal(recovered.state, 'ready', `${label}: expected ready state after retry`);
    assert.equal(recovered.hasLoading, false, `${label}: loading indicator must not remain after retry`);
    assert.equal(recovered.repairStatus, 'available', `${label}: active repair card must restore after retry`);
    assert.equal(recovered.log.length, 2, `${label}: expected 1 failed discover + 1 retry discover`);
    assert.equal(recovered.log[0].failed, true);
    assert.equal(recovered.log[1].failed, false);
    assert.equal(recovered.log[1].actorId, 'act_horologist');
    assert.equal(recovered.log[1].sceneId, 'sc_ferry_pier');

    // Controlled stale-response guard: switch actor while an earlier discovery request is delayed,
    // verify the late response for the old actor never overwrites the current actor's activity list.
    await evalJs(`(() => {
      const origFetch = window.fetch.bind(window);
      let releaseOld = null;
      window.__m07OldStarted = false;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (url.includes('/api/studio/action') && init?.body) {
          let parsed = null;
          try { parsed = JSON.parse(init.body); } catch {}
          if (parsed?.op === 'activity_discover' && parsed.actorId === 'act_horologist' && !window.__m07OldStarted) {
            window.__m07OldStarted = true;
            const resp = await origFetch(input, init);
            await new Promise((resolve) => { releaseOld = resolve; });
            return resp;
          }
        }
        return origFetch(input, init);
      };
      window.__m07ReleaseOld = () => releaseOld?.();
      window.__m07RestoreFetch2 = () => { window.fetch = origFetch; };
      document.getElementById('ss-act-refresh').click();
    })()`);
    await waitFor('window.__m07OldStarted === true');
    await evalJs(`(() => {
      const s = document.getElementById('ss-act-actor');
      s.value = 'act_ferryman'; s.dispatchEvent(new Event('change'));
    })()`);
    await waitFor('document.querySelector(\'[data-activity-id="act_coop_repair"]\')?.dataset.activityStatus === "missing"');
    await evalJs('window.__m07ReleaseOld()');
    await sleep(250);
    const afterStale = await evalJs(`(() => {
      window.__m07RestoreFetch2?.();
      return {
        actorVal: document.getElementById('ss-act-actor')?.value || '',
        repairStatus: document.querySelector('[data-activity-id="act_coop_repair"]')?.dataset.activityStatus || '',
      };
    })()`);
    assert.equal(afterStale.actorVal, 'act_ferryman', `${label}: actor must stay ferryman`);
    assert.equal(afterStale.repairStatus, 'missing', `${label}: stale horologist response must not overwrite ferryman view`);

    // Assert horologist sees repair available, then switch to ferryman -> missing craft skill.
    await evalJs(`(() => {
      const s = document.getElementById('ss-act-actor');
      s.value = 'act_horologist'; s.dispatchEvent(new Event('change'));
      const sc = document.getElementById('ss-act-scene');
      sc.value = 'sc_ferry_pier'; sc.dispatchEvent(new Event('change'));
    })()`);
    const pageUrl = `${base}/?studioCat=gamelet`;
    const vp = `${width}x${height}`;
    await waitFor('document.querySelector(\'[data-activity-id="act_coop_repair"]\')?.dataset.activityStatus === "available"');
    await capture(send, `m07-${label}-horologist.png`, { url: pageUrl, viewport: vp });

    // Preview an action -> verify read-only preview card renders and studioRev did NOT bump.
    const revBefore = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    await evalJs('document.querySelector(\'[data-act-preview="act_coop_repair:execute_repair"]\').click()');
    await waitFor('document.getElementById("ss-act-preview-card")');
    const revAfterPreview = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.equal(revAfterPreview, revBefore, `${label}: preview must not write`);
    await capture(send, `m07-${label}-preview.png`, { url: pageUrl, viewport: vp });

    // Confirm commit once -> studioRev increments by 1 and story input appears.
    await evalJs('document.getElementById("ss-act-confirm-commit").click()');
    await waitFor('document.getElementById("ss-act-story-inputs")');
    const revAfterCommit = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.equal(revAfterCommit, revBefore + 1, `${label}: confirm commit must write once`);

    // Connected post-commit flow: tick world (calls tickSceneBackground) & verify finite trace freshness and stocks.
    const postTick = await evalJs(`fetch("/api/studio/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "tick_world", ticks: 2 })
    }).then(r => r.json())`);
    assert.ok(postTick && Number.isFinite(postTick.tick), `${label}: tick_world must succeed after activity commit`);
    const badFresh = (postTick.scenes || []).flatMap((sc) => sc.traces || []).find((tr) => !Number.isFinite(tr.freshness));
    assert.equal(badFresh, undefined, `${label}: scene trace freshness must stay finite after tick_world`);

    // Connected RP steering / trigger check: actor interaction via solo_interact must succeed without crash.
    const postInteract = await evalJs(`fetch("/api/studio/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op: "solo_interact", actorId: "act_horologist", sceneId: "sc_ferry_pier", interactionId: "tend_quiet", note: "回想刚才协作修缮" })
    }).then(r => r.json())`);
    assert.equal(Boolean(postInteract && Number.isFinite(postInteract.studioRev)), true, `${label}: solo_interact must succeed after activity commit`);
    const horoAfter = (postInteract.actors || []).find((a) => a.id === 'act_horologist');
    assert.equal(Number.isFinite(horoAfter?.stocks?.alertness?.value), true, `${label}: actor alertness must remain finite`);

    // Sync browser store after direct API calls (avoid stale expectedRev in UI) and test suspend/resume/decline via DOM.
    const reloadMs = await navigateAndWait(`${base}/?studioCat=gamelet`);
    await waitFor('document.getElementById("ss-act-list")', 15000);
    await waitFor('document.querySelector(\'[data-act-start="act_survey_site"]\')?.disabled === false');
    await evalJs('document.querySelector(\'[data-act-start="act_survey_site"]\').click()');
    await waitFor('document.querySelector(\'[data-act-suspend]\') || document.getElementById("ss-act-error")');
    const startErr = await evalJs('document.getElementById("ss-act-error")?.textContent || ""');
    assert.equal(startErr, '', `${label}: activity_start failed in UI: ${startErr}`);
    await waitFor('document.querySelector(\'[data-act-suspend]\')');
    const instId = await evalJs('document.querySelector(\'[data-act-instance]\').dataset.actInstance');
    await evalJs('document.querySelector(\'[data-act-suspend]\').click()');
    await waitFor(`document.querySelector('[data-act-resume="${instId}"]')`);
    await evalJs(`document.querySelector('[data-act-resume="${instId}"]').click()`);
    await waitFor(`document.querySelector('[data-act-suspend="${instId}"]')`);
    await evalJs(`document.querySelector('[data-act-decline="${instId}"]').click()`);
    await waitFor(`!document.querySelector('[data-act-instance="${instId}"]')`);

    // Switch to ferryman -> same scene/history, repair MUST be missing (no cross-actor skill borrow).
    await evalJs(`(() => {
      const s = document.getElementById('ss-act-actor');
      s.value = 'act_ferryman'; s.dispatchEvent(new Event('change'));
    })()`);
    await waitFor('document.querySelector(\'[data-activity-id="act_coop_repair"]\')?.dataset.activityStatus === "missing"');
    const negControlText = await evalJs('document.querySelector(\'[data-activity-id="act_coop_repair"]\').innerText');
    assert.match(negControlText, /不合并他人技艺|未满足条件/, `${label}: negative control explanation missing`);
    await capture(send, `m07-${label}-ferryman-blocked.png`, { url: pageUrl, viewport: vp });

    // Author JSON spec editor real DOM coverage (declarative JSON only, zero code/eval).
    await evalJs(`(() => {
      const a = document.getElementById('ss-act-actor');
      a.value = 'act_horologist'; a.dispatchEvent(new Event('change'));
      const sc = document.getElementById('ss-act-scene');
      sc.value = 'sc_ferry_pier'; sc.dispatchEvent(new Event('change'));
      const obs = document.getElementById('ss-act-observer');
      obs.value = 'author'; obs.dispatchEvent(new Event('change'));
    })()`);
    await waitFor('document.getElementById("ss-act-json-editor") && document.getElementById("ss-act-save-spec")');

    // Open the author editor <details> and save a small valid unique declarative spec.
    const uniqueSpecId = `act_r17_author_${label}_${Date.now()}`;
    const uniqueSpecTitle = `R17作者校验活动-${label}`;
    const uniqueActionId = 'log_r17_note';
    const validSpec = {
      schema: 'p1.activity_spec.v1',
      id: uniqueSpecId,
      version: 1,
      kind: 'exploration',
      title: uniqueSpecTitle,
      summary: '纯声明式 JSON 作者编辑器验证活动（无代码执行）。',
      resolution: { providerId: 'local.manual', fallbackProviderId: 'local.manual' },
      conditions: [{ id: 'c_loc', type: 'location', label: '身处目标地点', publicReason: '需身处所选地点' }],
      actions: [{
        id: uniqueActionId,
        label: '登记校验线索',
        effects: [{ target: 'actor_stock', key: 'fatigue', delta: 2, label: '疲劳 +2' }],
        outcomeText: '登记了一条 R17 声明式校验线索。',
        visibility: 'public',
      }],
    };
    const revBeforeSpecSave = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    await evalJs(`(() => {
      const ed = document.querySelector('details.ss-act-editor');
      if (ed) ed.open = true;
      ed?.scrollIntoView({ block: 'center' });
      const ta = document.getElementById('ss-act-json-editor');
      ta.value = ${JSON.stringify(JSON.stringify(validSpec, null, 2))};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('ss-act-save-spec').click();
    })()`);
    await waitFor(`document.getElementById("ss-act-status")?.textContent?.includes(${JSON.stringify(uniqueSpecTitle)}) && Boolean(document.querySelector('[data-activity-id="${uniqueSpecId}"]'))`);
    const specSavedState = await evalJs(`(() => {
      const card = document.querySelector('[data-activity-id="${uniqueSpecId}"]');
      card?.scrollIntoView({ block: 'center' });
      return {
        statusText: document.getElementById("ss-act-status")?.textContent || "",
        cardPresent: Boolean(card),
        cardStatus: card?.dataset.activityStatus || "",
        cardText: card?.innerText || "",
      };
    })()`);
    assert.equal(specSavedState.cardPresent, true, `${label}: saved declarative spec must appear in activity list`);
    assert.equal(specSavedState.cardStatus, 'available', `${label}: saved declarative spec must be discoverable as available`);
    assert.ok(specSavedState.statusText.includes(uniqueSpecTitle), `${label}: status notice must confirm saved spec`);
    await capture(send, `m07-${label}-author-saved.png`, { url: pageUrl, viewport: vp });

    // Discover & preview the newly saved declarative spec; verify preview renders and does NOT write.
    const revBeforeSpecPreview = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.ok(revBeforeSpecPreview > revBeforeSpecSave, `${label}: saving valid spec must persist via studioRev bump`);
    await evalJs(`document.querySelector('[data-act-preview="${uniqueSpecId}:${uniqueActionId}"]').click()`);
    await waitFor('document.getElementById("ss-act-preview-card")');
    const previewCardText = await evalJs('document.getElementById("ss-act-preview-card")?.innerText || ""');
    assert.ok(previewCardText.includes(uniqueSpecTitle), `${label}: preview card must reference saved spec`);
    const revAfterSpecPreview = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.equal(revAfterSpecPreview, revBeforeSpecPreview, `${label}: previewing saved spec must not write`);
    await evalJs('document.getElementById("ss-act-cancel-preview")?.click()');

    // Submit invalid JSON in author editor -> visible parse error while saved state remains stable.
    await evalJs(`(() => {
      const ed = document.querySelector('details.ss-act-editor');
      if (ed) ed.open = true;
      const ta = document.getElementById('ss-act-json-editor');
      ta.value = '{ invalid json :::';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('ss-act-save-spec').click();
    })()`);
    await waitFor('document.querySelector("details.ss-act-editor .ss-act-notice.err")');
    const invalidJsonState = await evalJs(`(() => {
      const ed = document.querySelector("details.ss-act-editor");
      ed?.scrollIntoView({ block: 'center' });
      return {
        errText: ed?.querySelector(".ss-act-notice.err")?.textContent || "",
        editorOpen: Boolean(ed?.open),
        cardStillPresent: Boolean(document.querySelector('[data-activity-id="${uniqueSpecId}"]')),
        cardStillAvailable: document.querySelector('[data-activity-id="${uniqueSpecId}"]')?.dataset.activityStatus === "available",
        taValue: document.getElementById('ss-act-json-editor')?.value || "",
      };
    })()`);
    assert.match(invalidJsonState.errText, /JSON 解析失败/, `${label}: invalid JSON must show visible parse error`);
    assert.equal(invalidJsonState.editorOpen, true, `${label}: editor must remain open after JSON parse error`);
    assert.equal(invalidJsonState.cardStillPresent, true, `${label}: existing saved spec card must remain after parse error`);
    assert.equal(invalidJsonState.cardStillAvailable, true, `${label}: existing saved spec status must remain stable after parse error`);
    assert.equal(invalidJsonState.taValue, '{ invalid json :::', `${label}: invalid draft text must remain visible for correction`);
    const revAfterInvalidJson = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.equal(revAfterInvalidJson, revBeforeSpecPreview, `${label}: invalid JSON must not mutate studioRev`);
    await capture(send, `m07-${label}-author-invalid-json.png`, { url: pageUrl, viewport: vp });

    // Negative control (no-eval): declarative spec with forbidden eval key must be rejected by the real backend
    // without mutating state, closing the editor, falsely marking saved, or creating a card.
    const forbiddenId = `${uniqueSpecId}_eval`;
    const forbiddenTitle = `R17禁止字段-${label}`;
    const forbiddenSpec = { ...validSpec, id: forbiddenId, title: forbiddenTitle, eval: 'alert(1)' };
    await evalJs(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__m07ForbiddenResp = null;
      window.fetch = async (input, init) => {
        const resp = await origFetch(input, init);
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (url.includes('/api/studio/action') && init?.body) {
          try {
            const req = JSON.parse(init.body);
            if (req?.op === 'activity_upsert_spec' && req?.spec?.id === ${JSON.stringify(forbiddenId)}) {
              const data = await resp.clone().json().catch(() => null);
              window.__m07ForbiddenResp = { status: resp.status, body: data };
            }
          } catch {}
        }
        return resp;
      };
      window.__m07RestoreFetch3 = () => { window.fetch = origFetch; };
      const ed = document.querySelector('details.ss-act-editor');
      if (ed) ed.open = true;
      const ta = document.getElementById('ss-act-json-editor');
      ta.value = ${JSON.stringify(JSON.stringify(forbiddenSpec, null, 2))};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('ss-act-save-spec').click();
    })()`);
    await waitFor('Boolean(window.__m07ForbiddenResp)');
    await waitFor('Boolean(document.querySelector("details.ss-act-editor .ss-act-notice.err"))');
    const forbiddenState = await evalJs(`(() => {
      const resp = window.__m07ForbiddenResp;
      window.__m07RestoreFetch3?.();
      const ed = document.querySelector("details.ss-act-editor");
      ed?.scrollIntoView({ block: 'center' });
      return {
        resp,
        editorOpen: Boolean(ed?.open),
        editorErrText: ed?.querySelector(".ss-act-notice.err")?.textContent || "",
        statusText: document.getElementById("ss-act-status")?.textContent || "",
        forbiddenCardPresent: Boolean(document.querySelector('[data-activity-id="${forbiddenId}"]')),
        validCardStillPresent: Boolean(document.querySelector('[data-activity-id="${uniqueSpecId}"]')),
      };
    })()`);
    assert.equal(forbiddenState.resp?.status, 400, `${label}: forbidden eval spec must be rejected with HTTP 400`);
    assert.equal(forbiddenState.resp?.body?.code, 'FORBIDDEN_SPEC_KEY', `${label}: forbidden eval spec must return FORBIDDEN_SPEC_KEY`);
    assert.equal(forbiddenState.editorOpen, true, `${label}: editor must remain open after FORBIDDEN_SPEC_KEY rejection`);
    assert.match(forbiddenState.editorErrText, /保存失败/, `${label}: editor must display visible save failure error`);
    assert.equal(forbiddenState.statusText.includes(forbiddenTitle), false, `${label}: status must not falsely claim forbidden spec saved`);
    assert.equal(forbiddenState.statusText.includes('已保存活动定义'), false, `${label}: status must clear previous saved message on failure`);
    assert.equal(forbiddenState.forbiddenCardPresent, false, `${label}: spec with eval key must never appear in list`);
    assert.equal(forbiddenState.validCardStillPresent, true, `${label}: valid saved spec must remain after rejected eval spec`);
    const revAfterForbidden = await evalJs('fetch("/api/studio/state").then(r=>r.json()).then(d=>d.studioRev)');
    assert.equal(revAfterForbidden, revBeforeSpecPreview, `${label}: rejected eval spec must not mutate studioRev`);
    await capture(send, `m07-${label}-author-forbidden-key.png`, { url: pageUrl, viewport: vp });

    // Mobile overflow guard check.
    const overflow = await evalJs('document.documentElement.scrollWidth - window.innerWidth');
    assert.ok(overflow <= 2, `${label}: horizontal overflow detected (${overflow}px)`);

    // Check zero runtime JS exceptions.
    assert.equal(consoleErrors.length, 0, `${label}: console errors: ${consoleErrors.join('; ')}`);
    console.log(`M07_JOURNEY_OK ${label} navMs:${navMs} readyMs:${readyMs} reloadMs:${reloadMs} rev:${revBefore}->${revAfterCommit} spec:${uniqueSpecId} overflow:${overflow}`);
  } finally {
    try { ws?.close(); } catch {}
    try { proc?.kill(); } catch {}
    await sleep(300);
    try { await srv.stop(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

await runViewport('desktop', 1280, 900);
await runViewport('mobile390', 390, 844);
