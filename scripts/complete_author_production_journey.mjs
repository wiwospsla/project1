import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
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
const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = 'D:/project1_rp';
const KEY_FILES = [
  'scripts/complete_author_production_journey.mjs',
  'src/ui/static/director.js',
  'src/ui/static/director.html',
  'src/ui/static/director.css',
  'src/ui/mondstadt_rpg_server.mjs',
];

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(absPath) {
  try {
    return sha256Buffer(readFileSync(absPath));
  } catch (err) {
    return `ERROR:${err?.message || String(err)}`;
  }
}

function collectSourceFingerprint() {
  let gitHead = '';
  let gitStatusDirtyCount = 0;
  let gitStatusShortSha256 = '';
  let gitError = null;
  try {
    gitHead = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const statusText = execFileSync('git', ['-C', repoRoot, 'status', '--short'], { encoding: 'utf8' });
    const lines = statusText.split(/\r?\n/).filter(Boolean);
    gitStatusDirtyCount = lines.length;
    gitStatusShortSha256 = sha256Buffer(Buffer.from(statusText, 'utf8'));
  } catch (err) {
    gitError = err?.message || String(err);
  }
  const files = {};
  for (const rel of KEY_FILES) {
    files[rel] = sha256File(join(repoRoot, rel));
  }
  return {
    repo: repoRoot,
    gitHead,
    gitStatusDirtyCount,
    gitStatusShortSha256,
    ...(gitError ? { gitError } : {}),
    files,
  };
}

function collectArtifacts(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return [];
  const entries = readdirSync(targetDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name !== 'manifest.json')
    .sort((a, b) => a.name.localeCompare(b.name));
  return entries.map((d) => {
    const abs = join(targetDir, d.name);
    const st = statSync(abs);
    return {
      filename: d.name,
      bytes: st.size,
      sha256: sha256File(abs),
      lastWriteUtc: st.mtime.toISOString(),
    };
  });
}

function writeManifest({ startUtc, endUtc, viewports, exitCode, errorMessage }) {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  const runId = basename(shotDir) || `t24-integrated-round7-${startUtc.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  const manifest = {
    schema: 'p1.journey.evidence.v2',
    runId,
    workflowRoute: {
      provider: 'codekey',
      model: 'gemini-helium',
    },
    timestamps: {
      startUtc,
      endUtc,
    },
    script: scriptPath,
    env: {
      P1_SHOT_DIR: shotDir,
      tempDbIsolation: true,
      ephemeralPorts: true,
      deliberateFail,
    },
    viewports,
    actualResult: {
      status: exitCode === 0 ? 'PASS' : 'FAIL',
      exitCode,
      ...(errorMessage ? { errorMessage } : {}),
    },
    sourceFingerprint: collectSourceFingerprint(),
    artifacts: collectArtifacts(shotDir),
  };
  writeFileSync(join(shotDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

// Valid tiny 1x1 teal PNG (silent, no audio/music) for local asset binding & offline HTML embedding.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

if (!edge) {
  console.log('SKIP COMPLETE_AUTHOR_PRODUCTION_JOURNEY: msedge.exe not found');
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
    const dir = mkdtempSync(join(tmpdir(), `p1-cap-${label}-`));
    const profile = mkdtempSync(join(tmpdir(), `p1-cap-edge-${label}-`));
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
    const consoleErrors = [];
    const pageErrors = [];
    const blockedOfflineUrls = [];
    let offlineBlockActive = false;
    const summary = {
      label,
      width,
      height,
      executed: true,
      status: 'FAIL',
      serverPort: null,
      cdpPort: null,
      modalConfirmed: null,
      uiContrast: null,
      countsAndIds: null,
      errorMessage: null,
    };

    try {
      const { port } = await srv.start(0);
      summary.serverPort = port;
      const base = `http://127.0.0.1:${port}`;
      const cdpPort = await freePort();
      summary.cdpPort = cdpPort;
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
      const waitFor = async (expr, lbl, ms = 25000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (await ev(`Boolean(${expr})`).catch(() => false)) return;
          await sleep(150);
        }
        throw new Error(`timeout (${label}): ${lbl}`);
      };
      const click = (sel) => ev(`(() => {
        const e = document.querySelector(${JSON.stringify(sel)});
        if (!e) return false;
        e.scrollIntoView({ block: 'center', inline: 'center' });
        e.click();
        return true;
      })()`);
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
          if (!e || e.tagName !== 'SELECT') return { ok: false, reason: 'missing-or-not-select' };
          e.scrollIntoView({ block: 'center', inline: 'center' });
          const hasOpt = [...e.options].some((o) => o.value === ${JSON.stringify(String(value))});
          if (!hasOpt) return { ok: false, reason: 'option-missing:' + [...e.options].map((o) => o.value).join(',') };
          e.value = ${JSON.stringify(String(value))};
          e.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: e.value === ${JSON.stringify(String(value))}, label: e.selectedOptions?.[0]?.textContent || '' };
        })()`);
        assert.equal(res.ok, true, `${label}: failed to select ${value} on ${sel} (${res.reason || 'mismatch'})`);
        return res.label;
      };
      const setFileInput = async (sel, filePath) => {
        const doc = await send('DOM.getDocument', { depth: -1 });
        const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
        assert.ok(q.nodeId, `${label}: file input not found (${sel})`);
        await send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [filePath] });
      };

      const page = await findPage(cdpPort, proc, 20000);
      ws = new WebSocket(page.webSocketDebuggerUrl);
      await waitSocket(ws, 15000);
      ws.addEventListener('message', (evt) => {
        let msg;
        try { msg = JSON.parse(evt.data); } catch { return; }
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          pageErrors.push(msg.params?.exceptionDetails?.text || 'exception');
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
        } else if (msg.method === 'Fetch.requestPaused' && offlineBlockActive) {
          const reqUrl = msg.params?.request?.url || '';
          if (/^https?:\/\//i.test(reqUrl)) {
            blockedOfflineUrls.push(reqUrl);
            sendCdp(ws, pending, ++seq, 'Fetch.failRequest', {
              requestId: msg.params.requestId,
              errorReason: 'InternetDisconnected',
            }).catch(() => {});
          } else {
            sendCdp(ws, pending, ++seq, 'Fetch.continueRequest', {
              requestId: msg.params.requestId,
            }).catch(() => {});
          }
        }
      });

      await send('Page.enable');
      await send('Runtime.enable');
      await send('DOM.enable');
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 430 });

      // 1. Seed an old work in isolated temp DB to verify old-work isolation.
      const cat0 = await fetch(`${base}/api/works?catalog=1`).then((r) => r.json());
      const projectId = cat0.projectId;
      const preset = cat0.preset;
      const oldWorkRes = await fetch(`${base}/api/works`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: 'copy',
          projectId,
          preset,
          title: `旧作保护基线-${label}`,
          text: '旧作旁白：这段内容不应被后续制作改动。',
          board: {
            style: 'vn',
            shots: [{
              id: 'old-1',
              text: '这段内容不应被后续制作改动。',
              caption: '这段内容不应被后续制作改动。',
              speaker: '旧作旁白',
              actorId: '', sceneId: '', sound: '',
              action: 'speak', expression: 'neutral', environment: '',
              camera: 'portrait', transition: 'fade', duration: 3,
              wait: false, locked: true,
            }],
            resumed: [],
          },
        }),
      }).then((r) => r.json());
      assert.equal(oldWorkRes.ok, true, `${label}: old work seed failed`);
      const oldWorkId = oldWorkRes.workId;
      const oldWorkBefore = await fetch(`${base}/api/works?workId=${encodeURIComponent(oldWorkId)}`).then((r) => r.json());
      assert.equal(oldWorkBefore.ok, true);

      // 2. Bind tiny locally provided PNG image to an existing actor via real /api/subjects/media API (silent, no music).
      const subj0 = await fetch(`${base}/api/subjects`).then((r) => r.json());
      const targetActor = (subj0.subjects || []).find((s) => s.kind === 'actor');
      assert.ok(targetActor, `${label}: at least one actor subject must exist for local image binding`);
      const bindRes = await fetch(`${base}/api/subjects/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'actor',
          id: targetActor.id,
          channel: 'image',
          slot: 'default',
          expectedRev: subj0.studioRev,
          filename: `tiny_test_${label}.png`,
          dataUrl: TINY_PNG_DATA_URL,
        }),
      }).then((r) => r.json());
      assert.equal(bindRes.ok, true, `${label}: binding tiny local PNG via /api/subjects/media failed`);
      const boundActor = (bindRes.subjects || []).find((s) => s.id === targetActor.id && s.kind === 'actor');
      assert.ok(boundActor?.portrait && /^\/assets\/[\w.-]+\.png$/i.test(boundActor.portrait), `${label}: bound portrait URL missing (${boundActor?.portrait})`);

      const parseRgba = (s) => {
        const m = String(s || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/i);
        return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
      };
      const luminance = ({ r, g, b }) => {
        const ch = (v) => {
          const x = v / 255;
          return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const contrastRatio = (fg, bg) => {
        const a = parseRgba(fg), b = parseRgba(bg);
        assert.ok(a && b, `${label}: invalid rgb colors fg=${fg} bg=${bg}`);
        const l1 = luminance(a), l2 = luminance(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      // 2b. Verify empty / no-source-context /director UI state:
      // - #file hidden and not displaying a stark white native file bar
      // - #return-studio absent/hidden when no returnTo query param
      // - #share legitimately disabled with contextual reason label
      // - #fields legitimately disabled with contextual reason label
      // - readable contrast + cursor:not-allowed on disabled controls and no horizontal overflow
      await send('Page.navigate', { url: `${base}/director` });
      await waitFor(`document.querySelector('#status')?.textContent.includes('版本')`, 'empty director ready', 30000);
      const emptyUi = await ev(`(() => {
        const cs = (id) => {
          const el = document.getElementById(id);
          if (!el) return null;
          const st = getComputedStyle(el);
          return {
            hidden: el.hidden,
            disabled: Boolean(el.disabled),
            display: st.display,
            opacity: st.opacity,
            cursor: st.cursor,
            color: st.color,
            bg: st.backgroundColor,
            text: (el.textContent || '').trim(),
            describedBy: el.getAttribute('aria-describedby') || '',
          };
        };
        const fileBtn = document.getElementById('file');
        const fileCs = fileBtn ? getComputedStyle(fileBtn, '::file-selector-button') : null;
        return {
          file: cs('file'),
          fileSelectorBg: fileCs?.backgroundColor || '',
          fileSelectorColor: fileCs?.color || '',
          returnStudio: cs('return-studio'),
          share: cs('share'),
          shareReason: cs('share-reason'),
          save: cs('save'),
          lock: cs('lock'),
          fields: cs('fields'),
          inspectorReason: cs('inspector-reason'),
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.equal(emptyUi.overflow, true, `${label}: empty /director must not overflow (${emptyUi.scrollWidth} > ${emptyUi.innerWidth})`);
      const navNoOverlap = await ev(`(() => {
        const btns = [...document.querySelectorAll('header nav button')].filter((b) => !b.hidden && getComputedStyle(b).display !== 'none');
        for (let i = 0; i < btns.length; i++) {
          const a = btns[i].getBoundingClientRect();
          if (btns[i].scrollWidth > btns[i].clientWidth + 1) return { ok: false, reason: 'clipped:' + btns[i].id };
          for (let j = i + 1; j < btns.length; j++) {
            const b = btns[j].getBoundingClientRect();
            const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (overlapX > 1 && overlapY > 1) return { ok: false, reason: 'overlap:' + btns[i].id + ',' + btns[j].id };
          }
        }
        return { ok: true, count: btns.length };
      })()`);
      assert.equal(navNoOverlap.ok, true, `${label}: header nav buttons must not overlap or clip (${navNoOverlap.reason || ''})`);
      assert.equal(emptyUi.file.hidden, true, `${label}: #file must remain hidden`);
      assert.equal(emptyUi.file.display, 'none', `${label}: hidden #file must compute display:none (not white bar)`);
      assert.equal(emptyUi.returnStudio.hidden, true, `${label}: #return-studio must be hidden without returnTo`);
      assert.equal(emptyUi.returnStudio.display, 'none', `${label}: hidden #return-studio must compute display:none`);
      assert.equal(emptyUi.share.disabled, true, `${label}: #share must stay disabled until shots/clips exist`);
      assert.equal(emptyUi.share.cursor, 'not-allowed', `${label}: disabled #share must use cursor:not-allowed`);
      assert.equal(emptyUi.share.opacity, '1', `${label}: disabled #share must not fade via opacity`);
      assert.equal(emptyUi.shareReason.hidden, false, `${label}: #share-reason must be visible when #share disabled`);
      assert.ok(emptyUi.shareReason.text.includes('镜头卡'), `${label}: #share-reason must explain why disabled (${emptyUi.shareReason.text})`);
      assert.equal(emptyUi.fields.disabled, true, `${label}: #fields must stay disabled with no selected shot`);
      assert.equal(emptyUi.lock.disabled, true, `${label}: #lock must stay disabled with no selected shot`);
      assert.equal(emptyUi.lock.cursor, 'not-allowed', `${label}: disabled #lock must use cursor:not-allowed`);
      assert.equal(emptyUi.inspectorReason.hidden, false, `${label}: #inspector-reason must be visible when no shot selected`);
      assert.ok(emptyUi.inspectorReason.text.includes('镜头'), `${label}: #inspector-reason must explain why disabled (${emptyUi.inspectorReason.text})`);
      assert.equal(emptyUi.save.disabled, false, `${label}: #save must be active on editable empty board`);
      const shareDisabledContrast = contrastRatio(emptyUi.share.color, emptyUi.share.bg);
      const lockDisabledContrast = contrastRatio(emptyUi.lock.color, emptyUi.lock.bg);
      const saveActiveContrast = contrastRatio(emptyUi.save.color, emptyUi.save.bg);
      assert.ok(shareDisabledContrast >= 4.5, `${label}: disabled #share contrast too low (${shareDisabledContrast.toFixed(2)})`);
      assert.ok(lockDisabledContrast >= 4.5, `${label}: disabled #lock contrast too low (${lockDisabledContrast.toFixed(2)})`);
      assert.ok(saveActiveContrast >= 4.5, `${label}: active #save contrast too low (${saveActiveContrast.toFixed(2)})`);
      await capture(send, `cap-${label}-0-director-empty.png`);

      // Check styled native file picker visibility under pine header rules (temporarily unhide, inspect, re-hide).
      const fileStyled = await ev(`(() => {
        const f = document.getElementById('file');
        const wasHidden = f.hidden;
        f.hidden = false;
        const st = getComputedStyle(f);
        const btn = getComputedStyle(f, '::file-selector-button');
        const res = {
          bg: st.backgroundColor,
          color: st.color,
          btnBg: btn.backgroundColor,
          btnColor: btn.color,
          width: f.getBoundingClientRect().width,
        };
        f.hidden = wasHidden;
        return res;
      })()`);
      assert.ok(fileStyled.width > 0 && fileStyled.width <= 270, `${label}: styled #file width unexpected (${fileStyled.width})`);
      const fileTextContrast = contrastRatio(fileStyled.color, fileStyled.bg);
      const fileBtnContrast = contrastRatio(fileStyled.btnColor, fileStyled.btnBg);
      assert.ok(fileTextContrast >= 4.5, `${label}: styled #file text contrast too low (${fileTextContrast.toFixed(2)})`);
      assert.ok(fileBtnContrast >= 4.5, `${label}: styled #file button contrast too low (${fileBtnContrast.toFixed(2)})`);

      // 3. Navigate to real Story UI, create/edit a fact, preview (no write), apply, and export actual story draft.
      await send('Page.navigate', { url: `${base}/?studioCat=story_process` });
      await waitFor(`document.querySelector('#ss-app[data-studio-rev]')`, 'studio shell ready', 30000);
      await ev(`(() => { const b = document.querySelector('#btn-enter-director'); if (b && getComputedStyle(b).display !== 'none') b.click(); })()`);
      await sleep(150);
      if (width <= 430) {
        const needsOpen = await ev(`!document.querySelector('#ss-st-fact-id')`);
        if (needsOpen) {
          assert.ok(await click('#ss-tog-left'), `${label}: open left drawer for story_process`);
          await waitFor(`document.querySelector('#ss-app').classList.contains('ss-mobile-left-open')`, 'left drawer opened');
          assert.ok(await click('[data-ss-cat="story_process"]'), `${label}: click story_process nav`);
        }
      } else {
        const needsNav = await ev(`!document.querySelector('#ss-st-fact-id')`);
        if (needsNav) await click('[data-ss-cat="story_process"]');
      }
      await waitFor(`document.querySelector('#ss-st-workbench #ss-st-svg [data-graph-node-id]') && document.querySelector('#ss-st-fact-id')`, 'story workbench and fact form visible', 25000);

      if (deliberateFail && label === 'desktop') {
        assert.fail('DELIBERATE_FAILURE_CHECK: complete_author_production_journey must exit nonzero');
      }

      const storyProvBefore = await fetch(`${base}/api/story-process/provider`).then((r) => r.json());
      const revBeforeFact = storyProvBefore.storyRev;
      const newFactId = `f_cap_${label}`;
      const newFactText = `完整生产实测事实：${label} 钟声落定`;

      await setInputValue('#ss-st-fact-id', newFactId, 'input');
      await setInputValue('#ss-st-fact-text', newFactText, 'input');
      assert.ok(await click('#ss-st-fact-preview'), `${label}: click story fact preview`);
      await waitFor(`document.querySelector('#ss-st-plan')`, 'story fact plan preview rendered');

      const storyProvPreview = await fetch(`${base}/api/story-process/provider`).then((r) => r.json());
      assert.equal(storyProvPreview.storyRev, revBeforeFact, `${label}: story preview must not write`);

      assert.ok(await click('#ss-st-apply'), `${label}: click story apply`);
      await waitFor(
        `document.querySelector('#ss-st-receipt') && document.querySelector('#ss-st-svg [data-graph-node-id="${newFactId}"]')`,
        'story fact receipt and new SVG node rendered',
      );

      // Snapshot authoritative world & story state right before exporting to director.
      const storyProvBeforeDir = await fetch(`${base}/api/story-process/provider`).then((r) => r.json());
      const worldBeforeDir = await fetch(`${base}/api/studio/state`).then((r) => r.json());
      const worldTickBefore = worldBeforeDir?.state?.tick ?? worldBeforeDir?.tick ?? 0;

      // Export actual story draft to an independent director work via real DOM button.
      assert.ok(await click('#ss-st-export-director'), `${label}: click export director button`);
      await waitFor(`document.querySelector('#ss-st-open-director-work')`, 'exported director work link rendered');
      const workHref = await ev(`document.querySelector('#ss-st-open-director-work').getAttribute('href')`);
      assert.ok(workHref && workHref.includes('workId='), `${label}: exported link must include real workId (${workHref})`);
      const exportedWorkId = new URL(workHref, base).searchParams.get('workId');
      assert.ok(exportedWorkId, `${label}: parsed exported workId missing`);
      await capture(send, `cap-${label}-1-story-exported.png`);

      // 4. Follow the actual workId link into /director.
      await send('Page.navigate', { url: `${base}${workHref}` });
      await waitFor(`document.querySelector('#status')?.textContent.includes('版本 1')`, 'director loaded exported work rev 1');
      await waitFor(`document.querySelector('#source-banner') && !document.querySelector('#source-banner').hidden`, 'provenance banner visible');

      const bannerText = await ev(`document.querySelector('#source-banner')?.textContent || ''`);
      assert.ok(bannerText.includes(String(storyProvBeforeDir.storyRev)), `${label}: provenance banner must contain real storyRev ${storyProvBeforeDir.storyRev} (got: ${bannerText})`);
      const returnHref = await ev(`document.querySelector('#return-studio')?.getAttribute('href') || ''`);
      assert.equal(returnHref, '/?studioCat=story_process', `${label}: return-studio link must point back to story_process`);
      assert.equal(await ev(`document.querySelector('#text').readOnly`), false, `${label}: exported director draft must remain editable`);
      const activeUi = await ev(`(() => {
        const cs = (id) => {
          const el = document.getElementById(id);
          if (!el) return null;
          const st = getComputedStyle(el);
          return {
            hidden: el.hidden,
            disabled: Boolean(el.disabled),
            display: st.display,
            cursor: st.cursor,
            color: st.color,
            bg: st.backgroundColor,
          };
        };
        return {
          returnStudio: cs('return-studio'),
          share: cs('share'),
          shareReason: cs('share-reason'),
          fields: cs('fields'),
          lock: cs('lock'),
          inspectorReason: cs('inspector-reason'),
          overflow: document.documentElement.scrollWidth <= window.innerWidth + 2,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.equal(activeUi.overflow, true, `${label}: active /director with source context must not overflow (${activeUi.scrollWidth} > ${activeUi.innerWidth})`);
      assert.equal(activeUi.returnStudio.hidden, false, `${label}: #return-studio must be visible with returnTo`);
      assert.notEqual(activeUi.returnStudio.display, 'none', `${label}: visible #return-studio must render`);
      assert.equal(activeUi.share.disabled, false, `${label}: #share must enable once shots exist`);
      assert.equal(activeUi.shareReason.hidden, true, `${label}: #share-reason must hide once #share is enabled`);
      assert.equal(activeUi.fields.disabled, false, `${label}: #fields must enable on unlocked shot`);
      assert.equal(activeUi.lock.disabled, false, `${label}: #lock must enable on selected shot`);
      assert.equal(activeUi.inspectorReason.hidden, true, `${label}: #inspector-reason must hide on unlocked selected shot`);
      const returnContrast = contrastRatio(activeUi.returnStudio.color, activeUi.returnStudio.bg);
      assert.ok(returnContrast >= 4.5, `${label}: visible #return-studio contrast too low (${returnContrast.toFixed(2)})`);
      const uiContrast = {
        emptyShareDisabled: +shareDisabledContrast.toFixed(2),
        emptyLockDisabled: +lockDisabledContrast.toFixed(2),
        emptySaveActive: +saveActiveContrast.toFixed(2),
        fileText: +fileTextContrast.toFixed(2),
        fileButton: +fileBtnContrast.toFixed(2),
        activeReturnStudio: +returnContrast.toFixed(2),
        emptyShareColors: { fg: emptyUi.share.color, bg: emptyUi.share.bg, cursor: emptyUi.share.cursor },
        emptyLockColors: { fg: emptyUi.lock.color, bg: emptyUi.lock.bg, cursor: emptyUi.lock.cursor },
        activeReturnColors: { fg: activeUi.returnStudio.color, bg: activeUi.returnStudio.bg },
        fileColors: { fg: fileStyled.color, bg: fileStyled.bg, btnFg: fileStyled.btnColor, btnBg: fileStyled.btnBg },
      };
      summary.uiContrast = uiContrast;
      console.log(`UI_CONTRAST (${label} ${width}x${height})`, JSON.stringify(uiContrast));
      await capture(send, `cap-${label}-1b-director-active-source.png`);

      // 5. Build multitrack timeline, confirm modal dialog, add a portrait clip with our tiny local PNG, edit timing, undo/redo, lock.
      assert.ok(await click('#tl-mode-multi'), `${label}: switch to multitrack mode`);
      await waitFor(`!document.querySelector('#tl-multi-view').hidden`, 'multitrack view visible');
      assert.ok(await click('#tl-build'), `${label}: build multitrack from shots`);

      // Wait for #timeline-cta-dialog modal to open and assert accessible wiring.
      await waitFor(`document.querySelector('#timeline-cta-dialog')?.open === true`, 'timeline-cta-dialog modal opened');
      const modalCheck = await ev(`(() => {
        const dlg = document.querySelector('#timeline-cta-dialog');
        const labelledBy = dlg?.getAttribute('aria-labelledby') || '';
        const heading = labelledBy ? document.getElementById(labelledBy) : null;
        const confirmBtn = document.querySelector('#timeline-cta-confirm');
        const cancelBtn = document.querySelector('#timeline-cta-cancel');
        const rect = dlg?.getBoundingClientRect();
        const st = dlg ? getComputedStyle(dlg) : null;
        return {
          open: Boolean(dlg?.open),
          labelledBy,
          headingExists: Boolean(heading),
          headingText: (heading?.textContent || '').trim(),
          confirmExists: Boolean(confirmBtn),
          confirmDisabled: Boolean(confirmBtn?.disabled),
          cancelExists: Boolean(cancelBtn),
          initialFocusId: document.activeElement?.id || '',
          visible: Boolean(rect && rect.width > 0 && rect.height > 0 && st && st.display !== 'none' && st.visibility !== 'hidden'),
          inViewport: Boolean(rect && rect.left >= -2 && rect.top >= -2 && rect.right <= window.innerWidth + 2 && rect.bottom <= window.innerHeight + 2),
          noHorizontalOverflow: dlg ? dlg.scrollWidth <= dlg.clientWidth + 2 : false,
          bodyText: (document.querySelector('#timeline-cta-dialog-body')?.textContent || '').trim(),
        };
      })()`);
      assert.equal(modalCheck.open, true, `${label}: #timeline-cta-dialog must be open`);
      assert.ok(modalCheck.labelledBy && modalCheck.headingExists, `${label}: #timeline-cta-dialog aria-labelledby must point to an existing heading (${modalCheck.labelledBy})`);
      assert.equal(modalCheck.confirmExists, true, `${label}: #timeline-cta-confirm must exist`);
      assert.equal(modalCheck.confirmDisabled, false, `${label}: #timeline-cta-confirm must be enabled`);
      assert.equal(modalCheck.initialFocusId, 'timeline-cta-cancel', `${label}: initial focus must be on #timeline-cta-cancel (got: ${modalCheck.initialFocusId})`);
      assert.equal(modalCheck.visible, true, `${label}: #timeline-cta-dialog must be visible`);
      assert.equal(modalCheck.inViewport, true, `${label}: #timeline-cta-dialog must fit within viewport`);
      assert.equal(modalCheck.noHorizontalOverflow, true, `${label}: #timeline-cta-dialog must not overflow horizontally`);

      assert.ok(await click('#timeline-cta-confirm'), `${label}: confirm #timeline-cta-confirm`);
      await waitFor(`!document.querySelector('#timeline-cta-dialog')?.open`, 'timeline-cta-dialog modal closed');
      await waitFor(`document.querySelectorAll('.tl-clip').length >= 1`, 'multitrack clips built');
      const baseClipCount = await ev(`document.querySelectorAll('.tl-clip').length`);
      summary.modalConfirmed = {
        dialogId: 'timeline-cta-dialog',
        confirmButtonId: 'timeline-cta-confirm',
        ariaLabelledBy: modalCheck.labelledBy,
        headingText: modalCheck.headingText,
        initialFocusId: modalCheck.initialFocusId,
        visible: modalCheck.visible,
        inViewport: modalCheck.inViewport,
        noHorizontalOverflow: modalCheck.noHorizontalOverflow,
        closedAfterConfirm: true,
        baseClipCount,
      };

      // Add a portrait clip onto trk-actor and bind the tiny local test PNG via real DOM select.
      await selectOption('#tl-add-track', 'trk-actor');
      assert.ok(await click('#tl-add-clip'), `${label}: add portrait clip`);
      await waitFor(`document.querySelectorAll('.tl-clip').length === ${baseClipCount + 1}`, 'portrait clip added');
      const portraitClipId = await ev(`(() => {
        const lane = document.querySelector('[data-track-lane="trk-actor"]');
        return lane?.querySelector('.tl-clip')?.getAttribute('data-clip-id') || '';
      })()`);
      assert.ok(portraitClipId, `${label}: portrait clip id missing`);
      await selectOption('#tl-clip-asset', targetActor.id);

      // Move right, trim right out, undo, redo.
      const startBefore = await ev(`Number(document.querySelector('#tl-clip-start').value)`);
      const durBefore = await ev(`Number(document.querySelector('#tl-clip-duration').value)`);
      assert.ok(await click('#tl-move-right'), `${label}: move portrait clip right`);
      await waitFor(`Number(document.querySelector('#tl-clip-start').value) > ${startBefore}`, 'clip moved right');
      const movedStart = await ev(`Number(document.querySelector('#tl-clip-start').value)`);

      assert.ok(await click('#tl-trim-right-out'), `${label}: trim portrait clip right out`);
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) > ${durBefore}`, 'clip trimmed longer');
      const trimmedDur = await ev(`Number(document.querySelector('#tl-clip-duration').value)`);

      assert.ok(await click('#tl-undo'), `${label}: undo trim`);
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) === ${durBefore}`, 'undo reverted trim');
      assert.ok(await click('#tl-redo'), `${label}: redo trim`);
      await waitFor(`Number(document.querySelector('#tl-clip-duration').value) === ${trimmedDur}`, 'redo reapplied trim');

      // Lock the portrait clip & verify edit controls are disabled.
      assert.ok(await click('#tl-clip-lock'), `${label}: lock portrait clip`);
      await waitFor(`document.querySelector('#tl-move-right').disabled === true`, 'locked clip disables move');
      assert.equal(await ev(`document.querySelector('#tl-trim-right-out').disabled`), true, `${label}: locked clip disables trim`);
      assert.equal(await ev(`document.querySelector('#tl-clip-remove').disabled`), true, `${label}: locked clip disables remove`);

      // Preview seek should never mutate world time.
      await ev(`(() => { const s = document.querySelector('#seek'); s.value = '${(movedStart + 0.5).toFixed(2)}'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(120);
      await capture(send, `cap-${label}-2-director-multitrack.png`);

      // 6. Save & reload to verify persistence of clips, timing, locks, assetRef, and provenance.
      assert.ok(await click('#save'), `${label}: save director work`);
      await waitFor(`document.querySelector('#status')?.textContent.includes('已保存 · 版本 2')`, 'work saved rev 2');
      await send('Page.reload', { ignoreCache: true });
      await waitFor(`document.querySelector('#status')?.textContent.includes('版本 2')`, 'reloaded work rev 2');
      await waitFor(`document.querySelectorAll('.tl-clip').length === ${baseClipCount + 1}`, 'reloaded clip count matches');

      const reloadedBanner = await ev(`document.querySelector('#source-banner')?.textContent || ''`);
      assert.ok(reloadedBanner.includes(String(storyProvBeforeDir.storyRev)), `${label}: provenance lost after reload`);

      // Select the portrait clip again and confirm lock, timing, and bound asset survived reload.
      await click(`[data-clip-id="${portraitClipId}"]`);
      await waitFor(`document.querySelector('#tl-clip-lock')?.textContent.includes('解锁')`, 'reloaded clip stays locked');
      assert.equal(await ev(`Number(document.querySelector('#tl-clip-start').value)`), movedStart, `${label}: start survived reload`);
      assert.equal(await ev(`Number(document.querySelector('#tl-clip-duration').value)`), trimmedDur, `${label}: duration survived reload`);
      assert.equal(await ev(`document.querySelector('#tl-clip-asset').value`), targetActor.id, `${label}: assetRef survived reload`);

      if (width <= 430) {
        const overflow = await ev(`document.documentElement.scrollWidth <= window.innerWidth + 2`);
        assert.equal(overflow, true, `${label}: director must not overflow horizontally on 390px`);
      }

      // 7. Export JSON via real #export button and capture content.
      const exportedJsonText = await ev(`(async () => {
        const origClick = HTMLAnchorElement.prototype.click;
        let href = '';
        HTMLAnchorElement.prototype.click = function () { href = this.href; HTMLAnchorElement.prototype.click = origClick; };
        document.querySelector('#export').click();
        if (!href) throw new Error('export did not trigger download link');
        return await fetch(href).then((r) => r.text());
      })()`);
      const exportedObj = JSON.parse(exportedJsonText);
      const exportedPortrait = exportedObj?.board?.timeline?.clips?.find((c) => c.id === portraitClipId);
      assert.ok(exportedPortrait, `${label}: exported JSON must preserve clip id ${portraitClipId}`);
      assert.equal(exportedPortrait.start, movedStart, `${label}: exported JSON must preserve clip start`);
      assert.equal(exportedPortrait.duration, trimmedDur, `${label}: exported JSON must preserve clip duration`);
      assert.equal(exportedPortrait.locked, true, `${label}: exported JSON must preserve clip lock`);
      assert.equal(exportedPortrait.assetRef, targetActor.id, `${label}: exported JSON must preserve clip assetRef`);

      const validJsonPath = join(dir, `export-${label}.json`);
      const invalidJsonPath = join(dir, `invalid-${label}.json`);
      writeFileSync(validJsonPath, exportedJsonText, 'utf8');
      writeFileSync(invalidJsonPath, JSON.stringify({
        board: { style: 'vn', shots: [{ id: 'x', text: 'bad', duration: 1 }], timeline: { schema: 'bad.schema.v999', tracks: [], clips: [] } },
      }), 'utf8');

      // 8. Invalid JSON import must preserve current draft intact.
      const textBeforeInvalid = await ev(`document.querySelector('#text').value`);
      await setFileInput('#file', invalidJsonPath);
      await waitFor(`document.querySelector('#notice') && !document.querySelector('#notice').hidden`, 'invalid import notice displayed');
      const noticeInvalid = await ev(`document.querySelector('#notice').textContent || ''`);
      assert.ok(noticeInvalid.includes('无法导入'), `${label}: unexpected invalid import notice (${noticeInvalid})`);
      assert.equal(await ev(`document.querySelector('#text').value`), textBeforeInvalid, `${label}: invalid import must preserve text`);
      assert.equal(await ev(`document.querySelectorAll('.tl-clip').length`), baseClipCount + 1, `${label}: invalid import must preserve clip count`);
      assert.equal(await ev(`Number(document.querySelector('#tl-clip-duration').value)`), trimmedDur, `${label}: invalid import must preserve clip timing`);
      assert.equal(await ev(`document.querySelector('#tl-clip-lock').textContent.includes('解锁')`), true, `${label}: invalid import must preserve clip lock`);

      // 9. Valid JSON import restores IDs, timing, locks, and assetRef cleanly.
      await ev(`window.__origConfirmCap = window.confirm; window.confirm = () => true;`);
      try {
        await setFileInput('#file', validJsonPath);
        await sleep(300);
      } finally {
        await ev(`if (window.__origConfirmCap) { window.confirm = window.__origConfirmCap; delete window.__origConfirmCap; }`);
      }
      await waitFor(`document.querySelectorAll('.tl-clip').length === ${baseClipCount + 1}`, 'valid import restored clip count');
      await click(`[data-clip-id="${portraitClipId}"]`);
      assert.equal(await ev(`Number(document.querySelector('#tl-clip-start').value)`), movedStart, `${label}: valid import restored start`);
      assert.equal(await ev(`Number(document.querySelector('#tl-clip-duration').value)`), trimmedDur, `${label}: valid import restored duration`);
      assert.equal(await ev(`document.querySelector('#tl-clip-lock').textContent.includes('解锁')`), true, `${label}: valid import restored lock`);
      assert.equal(await ev(`document.querySelector('#tl-clip-asset').value`), targetActor.id, `${label}: valid import restored assetRef`);

      // 10. Export self-contained HTML via real #share button (silent, no music; tiny local PNG embedded).
      const exportedHtml = await ev(`(async () => {
        const origClick = HTMLAnchorElement.prototype.click;
        const origConfirm = window.confirm;
        let href = '';
        window.confirm = () => true;
        HTMLAnchorElement.prototype.click = function () { href = this.href; HTMLAnchorElement.prototype.click = origClick; };
        try {
          document.querySelector('#share').click();
          const deadline = Date.now() + 10000;
          while (!href && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        } finally {
          window.confirm = origConfirm;
        }
        if (!href) throw new Error('share did not generate offline HTML');
        return await fetch(href).then((r) => r.text());
      })()`);
      assert.ok(exportedHtml.includes('data:image/png;base64,'), `${label}: exported HTML must embed tiny local PNG as data URI`);
      assert.equal(exportedHtml.includes('data:audio/'), false, `${label}: exported HTML must be silent (no embedded audio)`);
      assert.equal(exportedHtml.includes('"shotId"'), false, `${label}: exported HTML must not leak shotId`);
      assert.equal(exportedHtml.includes('"assetRef"'), false, `${label}: exported HTML must not leak assetRef`);
      assert.equal(exportedHtml.includes('storyDraftProvenance'), false, `${label}: exported HTML must not leak storyDraftProvenance`);

      const offlineHtmlPath = join(dir, `offline-release-${label}.html`);
      writeFileSync(offlineHtmlPath, exportedHtml, 'utf8');

      // 11. Open self-contained HTML with network completely disabled (CDP offline + Fetch block for http/https).
      offlineBlockActive = true;
      blockedOfflineUrls.length = 0;
      await send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      await send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
      try {
        await send('Page.navigate', { url: pathToFileURL(offlineHtmlPath).href });
        await waitFor(`document.querySelector('#stage') && document.querySelector('#clock')?.textContent.includes('秒')`, 'offline HTML rendered');
        // Scrub to the middle of the portrait clip so the embedded image is active.
        await ev(`(() => {
          const s = document.querySelector('#seek');
          s.value = '${(movedStart + 0.5).toFixed(2)}';
          s.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(`(() => {
          const img = document.querySelector('#person');
          return img && !img.hidden && img.getAttribute('src')?.startsWith('data:image/png;base64,') && img.complete && img.naturalWidth > 0;
        })()`, 'embedded portrait image rendered offline');
        const offlineClock = await ev(`document.querySelector('#clock')?.textContent || ''`);
        assert.ok(offlineClock.includes((movedStart + 0.5).toFixed(1)), `${label}: offline clock did not advance (${offlineClock})`);
        assert.equal(blockedOfflineUrls.length, 0, `${label}: offline HTML attempted network requests: ${blockedOfflineUrls.join(', ')}`);
        await capture(send, `cap-${label}-3-offline-html.png`);
      } finally {
        offlineBlockActive = false;
        await send('Fetch.disable').catch(() => {});
        await send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        }).catch(() => {});
      }

      // 12. Assert authoritative world & story state unchanged by director edits/preview/save/export.
      const storyProvAfter = await fetch(`${base}/api/story-process/provider`).then((r) => r.json());
      const worldAfter = await fetch(`${base}/api/studio/state`).then((r) => r.json());
      const worldTickAfter = worldAfter?.state?.tick ?? worldAfter?.tick ?? 0;
      assert.equal(worldTickAfter, worldTickBefore, `${label}: director edits/preview must not advance world tick`);
      assert.equal(storyProvAfter.storyRev, storyProvBeforeDir.storyRev, `${label}: director edits/preview must not mutate storyRev`);

      // 13. Assert old work completely unchanged.
      const oldWorkAfter = await fetch(`${base}/api/works?workId=${encodeURIComponent(oldWorkId)}`).then((r) => r.json());
      assert.equal(oldWorkAfter.rev, oldWorkBefore.rev, `${label}: old work rev must be unchanged`);
      assert.equal(oldWorkAfter.title, oldWorkBefore.title, `${label}: old work title must be unchanged`);
      assert.equal(oldWorkAfter.text, oldWorkBefore.text, `${label}: old work text must be unchanged`);
      assert.deepEqual(oldWorkAfter.board, oldWorkBefore.board, `${label}: old work board must be unchanged`);

      // 14. Zero runtime errors (ignore favicon noise if any).
      assert.equal(pageErrors.length, 0, `${label}: pageErrors: ${pageErrors.join('; ')}`);
      const realConsoleErrors = consoleErrors.filter((e) => !/favicon/i.test(e));
      assert.equal(realConsoleErrors.length, 0, `${label}: consoleErrors: ${realConsoleErrors.join('; ')}`);

      const countsAndIds = {
        newFactId,
        storyRev: storyProvAfter.storyRev,
        exportedWorkId,
        oldWorkId,
        portraitClipId,
        boundActorId: targetActor.id,
        worldTick: worldTickAfter,
        baseClipCount,
        totalClipCount: baseClipCount + 1,
        movedStart,
        trimmedDur,
      };
      summary.countsAndIds = countsAndIds;
      summary.status = 'PASS';
      console.log(`PASS COMPLETE_AUTHOR_PRODUCTION_JOURNEY (${label} ${width}x${height})`, JSON.stringify({
        ...countsAndIds,
        modalConfirmed: true,
      }));
    } catch (err) {
      caughtError = err;
      summary.status = 'FAIL';
      summary.errorMessage = err?.message || String(err);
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
        if (!caughtError) {
          caughtError = stopErr;
          summary.status = 'FAIL';
          summary.errorMessage = stopErr?.message || String(stopErr);
        }
      }
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      try { rmSync(profile, { recursive: true, force: true }); } catch {}
    }

    return { summary, error: caughtError };
  }

  (async () => {
    const startUtc = new Date().toISOString();
    const viewports = {};
    let firstError = null;

    const desktopRes = await runViewport('desktop', 1280, 900);
    viewports.desktop = desktopRes.summary;
    if (desktopRes.error) firstError = desktopRes.error;

    if (!deliberateFail && !desktopRes.error) {
      const mobileRes = await runViewport('mobile', 390, 844);
      viewports.mobile = mobileRes.summary;
      if (mobileRes.error && !firstError) firstError = mobileRes.error;
    } else {
      viewports.mobile = {
        label: 'mobile',
        width: 390,
        height: 844,
        executed: false,
        status: 'SKIPPED',
        serverPort: null,
        cdpPort: null,
        modalConfirmed: null,
        uiContrast: null,
        countsAndIds: null,
        errorMessage: deliberateFail ? 'skipped due to P1_JOURNEY_EXPECT_FAIL=1' : 'skipped after desktop failure',
      };
    }

    const endUtc = new Date().toISOString();
    const exitCode = firstError ? 1 : 0;
    writeManifest({
      startUtc,
      endUtc,
      viewports,
      exitCode,
      errorMessage: firstError ? (firstError.message || String(firstError)) : null,
    });

    if (firstError) throw firstError;
  })().catch((err) => {
    console.error('COMPLETE_AUTHOR_PRODUCTION_JOURNEY FAILED:', err);
    process.exitCode = 1;
  });
}
