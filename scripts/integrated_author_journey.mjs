import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const shotDir = process.env.P1_SHOT_DIR || '';
const deliberateFail = process.env.P1_JOURNEY_EXPECT_FAIL === '1';

if (!edge) {
  console.log('SKIP INTEGRATED_AUTHOR_JOURNEY: msedge.exe not found');
  process.exitCode = 0;
} else {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`cleanup timeout: ${label}`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const freePort = () => new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });

  async function capture(send, name) {
    if (!shotDir) return;
    mkdirSync(shotDir, { recursive: true });
    const res = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(shotDir, name), Buffer.from(res.data, 'base64'));
  }

  async function runViewport(label, width, height) {
    const dir = mkdtempSync(join(tmpdir(), `p1-int-${label}-`));
    const profile = mkdtempSync(join(tmpdir(), `p1-int-edge-${label}-`));
    const srv = createMondstadtRpgServer({
      configPath: join(dir, 'app_config.json'),
      dataPath: join(dir, 'user_data.json'),
      dbPath: join(dir, 'test.sqlite'),
      assetsDir: join(dir, 'assets'),
    });
    let proc = null;
    let ws = null;
    const pending = new Map();
    let seq = 0;
    let caughtError = null;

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
      const waitFor = async (expr, lbl, ms = 20000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await ev(`Boolean(${expr})`).catch(() => false)) return;
          await sleep(150);
        }
        throw new Error(`timeout (${label}): ${lbl}`);
      };
      const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) { e.scrollIntoView({ block: 'center', inline: 'center' }); e.click(); return true; } return false; })()`);
      const assertHitTestClear = async (sel, contextLabel) => {
        const res = await ev(`(() => {
          const e = document.querySelector(${JSON.stringify(sel)});
          if (!e) return { exists: false };
          e.scrollIntoView({ block: 'center', inline: 'center' });
          const rect = e.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return { exists: true, visible: false, rect: { w: rect.width, h: rect.height } };
          const x = Math.max(0, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
          const y = Math.max(0, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
          const hit = document.elementFromPoint(x, y);
          const blockedByDrawer = Boolean(hit && (hit.closest('#ss-left, #ss-right, #ss-timeline, .ss-drawer-backdrop')));
          const insideTarget = hit === e || e.contains(hit) || Boolean(hit && hit.closest && hit.closest('label')?.contains(e));
          return {
            exists: true,
            visible: true,
            insideTarget,
            blockedByDrawer,
            hitTag: hit?.tagName || '',
            hitId: hit?.id || '',
            hitClass: hit?.className || '',
          };
        })()`);
        assert.equal(res.exists, true, `${label} ${contextLabel}: element must exist (${sel})`);
        assert.equal(res.visible, true, `${label} ${contextLabel}: element must be visible (${sel})`);
        assert.equal(res.blockedByDrawer, false, `${label} ${contextLabel}: ${sel} is blocked by drawer (${res.hitTag}#${res.hitId})`);
        assert.equal(res.insideTarget, true, `${label} ${contextLabel}: ${sel} hit-test missed (hit ${res.hitTag}#${res.hitId} .${res.hitClass})`);
      };
      const setInputValue = async (sel, value, eventName = 'input') => {
        const ok = await ev(`(() => {
          const e = document.querySelector(${JSON.stringify(sel)});
          if (!e) return false;
          e.scrollIntoView({ block: 'center', inline: 'center' });
          e.focus();
          e.value = ${JSON.stringify(String(value))};
          e.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
          return e.value === ${JSON.stringify(String(value))};
        })()`);
        assert.equal(ok, true, `${label}: failed to set ${sel}`);
      };
      const selectOption = async (sel, value) => {
        const res = await ev(`(() => {
          const e = document.querySelector(${JSON.stringify(sel)});
          if (!e) return { ok: false, reason: 'missing' };
          if (e.tagName !== 'SELECT') return { ok: false, reason: 'not-select:' + e.tagName };
          e.scrollIntoView({ block: 'center', inline: 'center' });
          e.focus();
          const hasOpt = [...e.options].some((o) => o.value === ${JSON.stringify(String(value))});
          if (!hasOpt) return { ok: false, reason: 'option-missing:' + [...e.options].map((o) => o.value).join(',') };
          e.value = ${JSON.stringify(String(value))};
          e.dispatchEvent(new Event('change', { bubbles: true }));
          const opt = e.selectedOptions?.[0];
          return { ok: e.value === ${JSON.stringify(String(value))}, label: opt?.textContent || '' };
        })()`);
        assert.equal(res.ok, true, `${label}: failed to select ${value} on ${sel} (${res.reason || 'mismatch'})`);
        return res.label;
      };
      const scrollToCenter = async (sel) => {
        await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.scrollIntoView({ block: 'start', inline: 'nearest' }); })()`);
        await sleep(150);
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
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 430 });

      // A. Standalone OC Gallery: verify warm CSS, narrow shelf search not clipped, scale fixture (>600), and real DOM memory/task actions
      await send('Page.navigate', { url: `${base}/oc-gallery` });
      await waitFor(`document.querySelector('#oc-gallery .oc-card') || document.querySelector('#oc-search')`, 'oc gallery loaded');
      const cssCheck = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--p1-paper').trim()`);
      assert.equal(cssCheck, '#faf7ef', `${label}: shared warm CSS --p1-paper loaded on /oc-gallery`);

      if (deliberateFail && label === 'desktop') {
        assert.fail('DELIBERATE_FAILURE_CHECK: journey exit code must be non-zero on failure');
      }

      // Check narrow shelf search input is not clipped or squashed
      const searchGeom = await ev(`(() => {
        const inp = document.querySelector('#oc-search');
        const aside = document.querySelector('#oc-gallery aside');
        if (!inp || !aside) return { ok: false };
        const ir = inp.getBoundingClientRect();
        const ar = aside.getBoundingClientRect();
        return { ok: true, w: Math.round(ir.width), h: Math.round(ir.height), asideW: Math.round(ar.width), rightClip: ir.right > ar.right + 2 };
      })()`);
      assert.equal(searchGeom.ok, true, `${label}: #oc-search must exist`);
      assert.ok(searchGeom.w >= 140, `${label}: #oc-search width must not be clipped (got ${searchGeom.w}px of aside ${searchGeom.asideW}px)`);
      assert.equal(searchGeom.rightClip, false, `${label}: #oc-search must not clip past aside right edge`);

      // Scale fixture ONLY: seed an independent OC + 605 records in isolated temp DB to validate >600 persistence & search speed (not counted as UI creation acceptance)
      const g0 = await (await fetch(`${base}/api/gallery`)).json();
      const created = await (await fetch(`${base}/api/gallery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'create', name: '林澄', role: '档案画师', preset: g0.preset, projectId: g0.projectId }),
      })).json();
      assert.equal(created.ok, true);
      const actorId = created.createdId;
      const r1 = await fetch(`${base}/api/life`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'recordMemory', actorId, text: '最早记忆：第1条水彩草图', branch: 'solo_branch', witness: 'self' }),
      });
      assert.equal(r1.status, 200);
      const { DatabaseSync } = await import('node:sqlite');
      const tmpDb = new DatabaseSync(join(dir, 'test.sqlite'));
      const row = tmpDb.prepare('SELECT value FROM rp_kv WHERE key = ?').get('unified_studio_state');
      const stObj = JSON.parse(row.value);
      const tl = stObj.actors[actorId].life.timeline;
      for (let i = 2; i <= 604; i++) {
        tl.push({
          id: `bulk_${i}`,
          tick: i,
          lifeTick: i,
          worldTick: 0,
          text: `记录_${i}`,
          kind: 'memory',
          branch: 'solo_branch',
          witness: 'self',
          visibility: 'public',
        });
      }
      tmpDb.prepare('UPDATE rp_kv SET value = ? WHERE key = ?').run(JSON.stringify(stObj), 'unified_studio_state');
      tmpDb.close();
      const rLast = await fetch(`${base}/api/life`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'recordMemory', actorId, text: '最新记忆：第605条装订完成', branch: 'solo_branch', witness: 'self' }),
      });
      assert.equal(rLast.status, 200);

      // Navigate to standalone OC gallery & perform REAL DOM task create + toggle
      await send('Page.navigate', { url: `${base}/oc-gallery?actorId=${encodeURIComponent(actorId)}` });
      await waitFor(`document.querySelector('#oc-task-title')`, 'oc task input visible');
      const taskTitle = `DOM实测任务_${label}`;
      await setInputValue('#oc-task-title', taskTitle, 'input');
      await setInputValue('#oc-task-slot', 'morning', 'change');
      await setInputValue('#oc-task-action', 'work', 'change');
      assert.ok(await click('#oc-task-add'), 'click save task button in DOM');
      await waitFor(`document.querySelector('#oc-task-list')?.textContent.includes(${JSON.stringify(taskTitle)})`, 'new task persisted in DOM');
      // Toggle newly created task done via DOM click
      const toggled = await ev(`(() => {
        const items = [...document.querySelectorAll('#oc-task-list .oc-task-item')];
        const target = items.find((n) => n.textContent.includes(${JSON.stringify(taskTitle)}));
        const btn = target?.querySelector('.oc-task-complete-btn');
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      assert.equal(toggled, true, `${label}: toggle task done button clicked in DOM`);
      await waitFor(`[...document.querySelectorAll('#oc-task-history .oc-task-item')].some((n) => n.textContent.includes(${JSON.stringify(taskTitle)}))`, 'task moved to history after completion in DOM');
      await capture(send, `integrated-${label}-1-oc-gallery-today.png`);

      // Switch to Journal tab & perform REAL DOM memory add + search earliest seeded fixture record
      await click('[data-oc-tab="journal"]');
      await waitFor(`document.querySelector('#oc-mem-input') && document.querySelector('#oc-tl-search')`, 'oc journal controls visible');
      const domMemText = `DOM手记记忆_${label}_真实提交`;
      await setInputValue('#oc-mem-input', domMemText, 'input');
      assert.ok(await click('#oc-mem-add'), 'click add memory button in DOM');
      await waitFor(`document.querySelector('#oc-tl-list')?.textContent.includes(${JSON.stringify(domMemText)})`, 'DOM-added memory visible in timeline');
      await setInputValue('#oc-tl-search', '第1条水彩草图', 'input');
      await waitFor(`document.querySelector('#oc-tl-list')?.textContent.includes('第1条水彩草图')`, 'earliest scale-fixture memory searchable in DOM');
      // Verify OC timeline metadata is human-readable and collapsed tech details work
      const ocTlCheck = await ev(`(() => {
        const entry = document.querySelector('#oc-tl-list .oc-tl-entry');
        const det = entry?.querySelector('details.oc-tech-details');
        const meta = entry?.querySelector('.oc-tl-meta')?.textContent || '';
        const overflow = document.documentElement.scrollWidth <= window.innerWidth + 2;
        return {
          hasEntry: Boolean(entry),
          hasCollapsedTech: Boolean(det && !det.open),
          hasWitnessZh: meta.includes('见证：本人'),
          overflow,
        };
      })()`);
      assert.equal(ocTlCheck.hasEntry, true, `${label}: OC timeline entry must render`);
      assert.equal(ocTlCheck.hasCollapsedTech, true, `${label}: OC timeline tech IDs must be collapsed in <details>`);
      assert.equal(ocTlCheck.hasWitnessZh, true, `${label}: OC timeline witness label should be understandable Chinese`);
      assert.equal(ocTlCheck.overflow, true, `${label}: OC gallery journal must not overflow horizontally`);
      await capture(send, `integrated-${label}-1b-oc-gallery-journal.png`);

      const lifeFull = await (await fetch(`${base}/api/life?actorId=${encodeURIComponent(actorId)}&q=${encodeURIComponent(domMemText)}`)).json();
      assert.equal(lifeFull.timelineResults.length, 1, `${label}: DOM-added memory persisted in backend`);
      const lifeActor = (lifeFull.actors || []).find((a) => a.id === actorId);
      assert.ok(lifeActor && lifeActor.timelineTotal >= 606, `${label}: >600 scale fixture + DOM memory preserved (got ${lifeActor?.timelineTotal})`);

      // B. Navigate to Studio -> inspect world & person (01-02); verify mobile drawers stay closed by default and don't obstruct center
      await send('Page.navigate', { url: `${base}/?studioCat=actors` });
      await waitFor(`document.querySelector('#ss-app[data-studio-rev] .ss-tree-item') || document.querySelector('#ss-app[data-studio-rev]')`, 'studio shell ready', 30000);
      await ev(`(() => { const b = document.querySelector('#btn-enter-director'); if (b && getComputedStyle(b).display !== 'none') b.click(); })()`);
      await sleep(200);
      const studioPaper = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--p1-paper').trim()`);
      assert.equal(studioPaper, '#faf7ef', `${label}: shared warm CSS --p1-paper loaded on /`);

      if (width <= 430) {
        // Verify drawers are hidden by default on 390px and can open/close via toggle + Escape with focus return
        const defaultClosed = await ev(`({
          leftHidden: getComputedStyle(document.querySelector('#ss-left')).display === 'none',
          rightHidden: getComputedStyle(document.querySelector('#ss-right')).display === 'none',
          tlHidden: getComputedStyle(document.querySelector('#ss-timeline')).display === 'none',
        })`);
        assert.deepEqual(defaultClosed, { leftHidden: true, rightHidden: true, tlHidden: true }, 'mobile: left/right/timeline must be closed by default');

        // Open left drawer via toggle, navigate to story_process, verify drawer auto-closes
        assert.ok(await click('#ss-tog-left'), 'mobile: open left drawer');
        await waitFor(`document.querySelector('#ss-app').classList.contains('ss-mobile-left-open')`, 'mobile left drawer opened');
        await capture(send, `integrated-${label}-2a-drawer-open.png`);
        assert.ok(await click('[data-ss-cat="actors"]'), 'mobile: click actors inside left drawer');
        await waitFor(`!document.querySelector('#ss-app').classList.contains('ss-mobile-left-open')`, 'mobile left drawer auto-closed on nav');

        // Verify Escape closes drawer and returns focus to toggle button
        assert.ok(await click('#ss-tog-right'), 'mobile: open right drawer');
        await waitFor(`document.querySelector('#ss-app').classList.contains('ss-mobile-right-open')`, 'mobile right drawer opened');
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
        await waitFor(`!document.querySelector('#ss-app').classList.contains('ss-mobile-right-open')`, 'mobile right drawer closed on Escape');
        // Verify central action not blocked by any drawer
        await assertHitTestClear(`[data-life-actor="${actorId}"]`, 'actors card');
        assert.ok(await click(`[data-life-actor="${actorId}"]`), 'mobile: select created actor');
        await waitFor(`document.querySelector('#ss-inspector-open-wp')`, 'mobile: inspector 01-02 entry ready');
        assert.ok(await click('#ss-inspector-open-wp'), 'mobile: enter 01-02 workbench');
        await waitFor(`document.querySelector('#ss-wp-workbench #ss-wp-world-facts')`, 'mobile: world facts resolved');
        // Close right drawer if actor click opened it
        await ev(`(() => { const cls = document.querySelector('#ss-right .ss-drawer-close'); if (cls && getComputedStyle(document.querySelector('#ss-right')).display !== 'none') cls.click(); })()`);
        await assertHitTestClear('#ss-wp-world-preview', '01-02 world preview button');
        await capture(send, `integrated-${label}-2-world-person.png`);
      } else {
        await click('[data-ss-cat="actors"]');
        await waitFor(`document.querySelector('[data-life-actor="${actorId}"]')`, 'created OC card visible in actors view', 20000);
        await click(`[data-life-actor="${actorId}"]`);
        await waitFor(`document.querySelector('#ss-inspector-open-wp')`, 'inspector 01-02 button visible');
        await click('#ss-inspector-open-wp');
        await waitFor(`document.querySelector('#ss-wp-workbench #ss-wp-world-facts')`, 'world facts resolved');
        await assertHitTestClear('#ss-wp-world-preview', '01-02 world preview button');
        await capture(send, `integrated-${label}-2-world-person.png`);
      }

      // Verify canonical provider state across routes
      const wpProv = await (await fetch(`${base}/api/world-model/provider`)).json();
      const ocProv = await (await fetch(`${base}/api/oc-sim/provider`)).json();
      const stProv = await (await fetch(`${base}/api/story-process/provider`)).json();
      assert.equal(wpProv.provider?.enabled, true, `${label}: world provider canonical enabled`);
      assert.equal(ocProv.provider?.enabled, true, `${label}: personality provider canonical enabled`);
      assert.equal(stProv.provider?.enabled, true, `${label}: story provider canonical enabled`);

      // C. Story SVG workbench: open via drawer on mobile or left tree on desktop, hit-test central controls, edit fact + edit causal link -> preview (no write) -> confirm
      if (width <= 430) {
        assert.ok(await click('#ss-tog-left'), 'mobile: open left drawer for story_process');
        await waitFor(`document.querySelector('#ss-app').classList.contains('ss-mobile-left-open')`, 'mobile left drawer opened for story');
        assert.ok(await click('[data-ss-cat="story_process"]'), 'mobile: navigate to story_process');
        await waitFor(`!document.querySelector('#ss-app').classList.contains('ss-mobile-left-open')`, 'mobile left drawer closed after story nav');
      } else {
        await click('[data-ss-cat="story_process"]');
      }
      await waitFor(`document.querySelector('#ss-st-workbench #ss-st-svg [data-graph-node-id]')`, 'story SVG nodes rendered');
      await assertHitTestClear('#ss-st-fact-preview', 'story fact preview button');
      await assertHitTestClear('#ss-st-link-preview', 'story link preview button');
      await assertHitTestClear('#ss-st-export-director', 'story export director button');

      // Check SVG graph node selection & draft preservation
      const firstNodeId = await ev(`document.querySelector('#ss-st-svg [data-graph-node-id]')?.getAttribute('data-graph-node-id')`);
      assert.ok(firstNodeId, `${label}: at least one SVG graph node exists`);
      const revBefore = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      const newFactId = `f_int_${label}`;
      await setInputValue('#ss-st-fact-id', newFactId, 'input');
      await setInputValue('#ss-st-fact-text', `联合旅程事实：${label} 视口实测`, 'input');
      await assertHitTestClear('#ss-st-fact-preview', 'story fact preview button before click');
      assert.ok(await click('#ss-st-fact-preview'), 'click story fact preview');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'story plan preview rendered');
      const revPreview = (await (await fetch(`${base}/api/story-process/provider`)).json()).storyRev;
      assert.equal(revPreview, revBefore, `${label}: preview must not write`);
      await assertHitTestClear('#ss-st-apply', 'story apply button');
      assert.ok(await click('#ss-st-apply'), 'click story apply');
      await waitFor(
        `document.querySelector('#ss-st-receipt') && document.querySelector('#ss-st-svg [data-graph-node-id="${newFactId}"]')`,
        'receipt and new SVG node rendered together',
      );

      // Add a causal link from the first node to the new node via content-labelled selects & verify graph correspondence
      const fromLabel = await selectOption('#ss-st-link-from', firstNodeId);
      const toLabel = await selectOption('#ss-st-link-to', newFactId);
      assert.ok(fromLabel.includes('拍'), `${label}: start select label should be human-readable (${fromLabel})`);
      assert.ok(toLabel.includes(`${label} 视口实测`) || toLabel.includes('联合旅程事实'), `${label}: end select label should include fact content (${toLabel})`);
      const kindLabel = await selectOption('#ss-st-link-kind', 'causes');
      assert.equal(kindLabel, '导致', `${label}: relation select must display Chinese name '导致'`);
      await setInputValue('#ss-st-link-note', `${label}因果实测`, 'input');
      assert.ok(await click('#ss-st-link-preview'), 'preview causal link');
      await waitFor(`document.querySelector('#ss-st-plan')`, 'causal link plan preview rendered');
      const planText = await ev(`document.querySelector('#ss-st-plan')?.textContent || ''`);
      assert.ok(planText.includes('导致') && !planText.includes('plan '), `${label}: preview must use Chinese relation label without raw plan id in headline (${planText})`);
      assert.ok(await click('#ss-st-apply'), 'apply causal link');
      await waitFor(
        `document.querySelector('#ss-st-links-box')?.textContent.includes(${JSON.stringify(`${label}因果实测`)})`,
        'new causal link persisted in DOM story graph',
      );
      const receiptMeta = await ev(`({
        title: document.querySelector('#ss-st-receipt-title')?.textContent || '',
        summary: document.querySelector('#ss-st-receipt-summary')?.textContent || '',
        detailsOpen: Boolean(document.querySelector('#ss-st-receipt details')?.open),
        detailsText: document.querySelector('#ss-st-receipt details')?.textContent || '',
      })`);
      assert.equal(receiptMeta.title, '已保存', `${label}: receipt title must be concise Chinese`);
      assert.ok(receiptMeta.summary.includes('导致') && !receiptMeta.summary.includes('st_'), `${label}: receipt main summary must hide long commandId (${receiptMeta.summary})`);
      assert.equal(receiptMeta.detailsOpen, false, `${label}: technical receipt details must be collapsed by default`);
      assert.ok(receiptMeta.detailsText.includes('st_'), `${label}: technical details must retain commandId for on-demand inspection`);

      // Click the newly created SVG edge & node to verify graph <-> form correspondence on both desktop & 390px
      const edgeCheck = await ev(`(() => {
        const edge = [...document.querySelectorAll('#ss-st-svg [data-graph-edge-id]')].find((g) => (g.getAttribute('aria-label') || '').includes('导致'));
        if (!edge) return { ok: false, reason: 'no-edge' };
        const labelText = edge.querySelector('.ss-st-edge-label')?.textContent || '';
        edge.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return { ok: true, id: edge.getAttribute('data-graph-edge-id'), labelText };
      })()`);
      assert.equal(edgeCheck.ok, true, `${label}: Chinese-labelled SVG edge exists`);
      assert.equal(edgeCheck.labelText, '导致', `${label}: SVG edge pill must render Chinese label`);
      await waitFor(`document.querySelector('#ss-st-selected-link-bar')?.textContent.includes('导致')`, 'selected link bar synced with clicked SVG edge');
      await ev(`document.querySelector('#ss-st-svg [data-graph-node-id="${newFactId}"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
      await waitFor(`document.querySelector('#ss-st-selected-node-bar')?.textContent.includes(${JSON.stringify(`${label} 视口实测`)}) || document.querySelector('#ss-st-selected-node-bar')?.textContent.includes('联合旅程事实')`, 'selected node bar synced with clicked SVG node');
      // Exercise quick-assign from selected node
      assert.ok(await click('#ss-st-use-as-to'), `${label}: use selected node as link end`);
      await waitFor(`document.querySelector('#ss-st-link-to')?.value === ${JSON.stringify(newFactId)}`, 'link end select synced via selected-node button');
      // Capture separate GRAPH screenshot and FORM/RECEIPT screenshot
      await scrollToCenter('#ss-st-graph-card');
      await capture(send, `integrated-${label}-3a-story-graph.png`);
      await scrollToCenter('#ss-st-link-editor');
      await capture(send, `integrated-${label}-3b-story-form-receipt.png`);
      // Also capture world hash badge state inside director header (collapsed by default)
      const hashCollapsed = await ev(`(() => {
        const d = document.querySelector('#director-tech-details');
        return d ? { exists: true, open: d.open } : { exists: false };
      })()`);
      assert.equal(hashCollapsed.exists, true, `${label}: #director-tech-details must exist`);
      assert.equal(hashCollapsed.open, false, `${label}: world hash details must be collapsed by default`);

      // D. Export to editable director work & open
      await assertHitTestClear('#ss-st-export-director', 'export director button');
      assert.ok(await click('#ss-st-export-director'), 'click export director');
      await waitFor(`document.querySelector('#ss-st-open-director-work')`, 'director work export link visible');
      const workHref = await ev(`document.querySelector('#ss-st-open-director-work').getAttribute('href')`);
      await send('Page.navigate', { url: `${base}${workHref}` });
      await waitFor(`document.querySelector('#source-banner') && !document.querySelector('#source-banner').hidden`, 'director provenance banner visible');
      const dirPaper = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--p1-paper').trim()`);
      assert.equal(dirPaper, '#faf7ef', `${label}: shared warm CSS --p1-paper loaded on /director`);
      const ro = await ev(`document.querySelector('#text').readOnly`);
      assert.equal(ro, false, `${label}: exported director work remains editable`);
      await capture(send, `integrated-${label}-4-director.png`);

      // E. Return to story workbench via URL & verify persisted SVG node and clean mobile horizontal bounds (hero must auto-dismiss without fake DOM hiding)
      await send('Page.navigate', { url: `${base}/?studioCat=story_process` });
      await waitFor(`document.querySelector('#ss-st-svg [data-graph-node-id="${newFactId}"]')`, 'returned to story workbench with persisted SVG node');
      await waitFor(`document.querySelector('#ss-st-fact-preview')`, 'returned story fact preview button present');
      await assertHitTestClear('#ss-st-fact-preview', 'returned story fact preview button');

      if (width <= 430) {
        const overflow = await ev(`document.documentElement.scrollWidth > window.innerWidth + 2`);
        assert.equal(overflow, false, `${label}: story_process must not overflow horizontally on 390px`);
      }

      console.log(`INTEGRATED_JOURNEY_${label.toUpperCase()} OK`, JSON.stringify({
        actorId,
        timelineTotal: lifeActor.timelineTotal,
        newFactId,
        workHref,
      }));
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
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    }

    if (caughtError) throw caughtError;
  }

  (async () => {
    await runViewport('desktop', 1280, 900);
    await runViewport('mobile', 390, 844);
  })().catch((err) => {
    console.error('INTEGRATED_AUTHOR_JOURNEY FAILED:', err);
    process.exitCode = 1;
  });
}
