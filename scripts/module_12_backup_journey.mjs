// scripts/module_12_backup_journey.mjs - Real Edge UI journey for Module 12 backup/verify/preview/restore.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
const shotDir = process.env.P1_SHOT_DIR || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const dir = mkdtempSync(join(tmpdir(), `p1-m12-ui-${label}-`));
  const profile = mkdtempSync(join(tmpdir(), `p1-m12-edge-${label}-`));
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
    // Seed one local tiny PNG asset
    const up = await fetch(`${base}/api/assets/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slot: 'bg',
        filename: 'ui_backup.png',
        dataUrl: `data:image/png;base64,${TINY_PNG_B64}`,
      }),
    });
    assert.equal(up.status, 200);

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
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const cb = pending.get(msg.id);
          if (msg.error) cb.reject(new Error(msg.error.message || 'CDP error'));
          else cb.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          consoleErrors.push(msg.params?.exceptionDetails?.text || 'exception');
        }
      } catch { /* ignore */ }
    });
    const send = (method, params = {}) => sendCdp(ws, pending, ++id, method, params);
    const evalJs = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result?.value;
    };
    const waitFor = async (expr, timeoutMs = 15000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const ok = await evalJs(expr);
        if (ok) return ok;
        await sleep(150);
      }
      throw new Error(`Timed out waiting for: ${expr}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width <= 420,
    });

    // 1. Check /start page shows the backup strip linking into assets_audit
    await send('Page.navigate', { url: `${base}/start` });
    await waitFor('document.getElementById("backup-status")?.textContent?.includes("私有全量备份")');
    const linkHref = await evalJs('document.querySelector(".backup-link")?.getAttribute("href")');
    assert.equal(linkHref, '/?studioCat=assets_audit');
    await capture(send, `m12_${label}_01_start.png`);

    // 2. Navigate directly into workbench backup & recovery panel
    await send('Page.navigate', { url: `${base}/?studioCat=assets_audit` });
    await waitFor('Boolean(document.getElementById("ss-full-backup-panel"))');

    // Assert label association & visible/enabled controls before clicking
    const controlCheck = await evalJs(`(() => {
      const lbl = document.querySelector('label[for="ss-fbk-label"]');
      const input = document.getElementById('ss-fbk-label');
      const createBtn = document.getElementById('ss-fbk-create');
      const refreshBtn = document.getElementById('ss-fbk-refresh');
      const importBtn = document.getElementById('ss-fbk-import-btn');
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      return {
        hasLabelFor: Boolean(lbl && lbl.textContent.trim().length > 0),
        inputVisible: visible(input),
        createVisible: visible(createBtn) && !createBtn.disabled,
        refreshVisible: visible(refreshBtn) && !refreshBtn.disabled,
        importVisible: visible(importBtn) && !importBtn.disabled,
      };
    })()`);
    assert.equal(controlCheck.hasLabelFor, true, 'backup label input missing associated <label for="ss-fbk-label">');
    assert.equal(controlCheck.inputVisible, true, 'backup label input not visible');
    assert.equal(controlCheck.createVisible, true, 'create backup button not visible/enabled');
    assert.equal(controlCheck.refreshVisible, true, 'refresh button not visible/enabled');
    assert.equal(controlCheck.importVisible, true, 'import button not visible/enabled');

    // Track real /api/ops/full-backup POST response via Network domain? No: inspect DOM status data-backup-id + matched card
    await evalJs(`(() => {
      const input = document.getElementById('ss-fbk-label');
      input.focus();
      input.value = 'ui_${label}';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.getElementById('ss-fbk-create');
      if (btn.disabled) throw new Error('create button disabled');
      btn.click();
      return true;
    })()`);

    // Wait for status text AND matched DOM card rendered for the exact returned backupId
    const backupId = await waitFor(`(() => {
      const st = document.getElementById('ss-fbk-status');
      if (!st || !st.textContent || !st.textContent.includes('已创建私有全量备份')) return false;
      const m = st.textContent.match(/(fbk_[a-zA-Z0-9_-]{6,80})/);
      const id = st.getAttribute('data-backup-id') || (m && m[1]) || '';
      if (!id) return false;
      const card = document.querySelector('#ss-fbk-list .ss-fbk-card[data-backup-id="' + id + '"]');
      return card ? id : false;
    })()`);
    assert.ok(backupId && backupId.startsWith('fbk_'), `unexpected backupId: ${backupId}`);
    const statusBackupId = await evalJs('document.getElementById("ss-fbk-status")?.getAttribute("data-backup-id")');
    assert.equal(statusBackupId, backupId, 'status data-backup-id must match rendered card backupId');

    // Verify card controls are visible & enabled, then click Verify
    await evalJs(`(() => {
      const card = document.querySelector('#ss-fbk-list .ss-fbk-card[data-backup-id="${backupId}"]');
      if (!card) throw new Error('backup card missing for ${backupId}');
      const btn = card.querySelector('[data-fbk-action="verify"]');
      if (!btn || btn.disabled) throw new Error('verify button missing or disabled');
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) throw new Error('verify button not visible');
      btn.click();
      return true;
    })()`);
    await waitFor(`document.getElementById("ss-fbk-status")?.textContent?.includes("校验通过") && document.getElementById("ss-fbk-status")?.getAttribute("data-backup-id") === "${backupId}"`);

    // Preview through UI
    await evalJs(`(() => {
      const btn = document.querySelector('#ss-fbk-list .ss-fbk-card[data-backup-id="${backupId}"] [data-fbk-action="preview"]');
      if (!btn || btn.disabled) throw new Error('preview button missing or disabled');
      btn.click();
      return true;
    })()`);
    await waitFor('document.getElementById("ss-fbk-preview")?.hidden === false');
    await evalJs('document.getElementById("ss-full-backup-panel").scrollIntoView({block:"start"}); true;');
    await capture(send, `m12_${label}_02_panel_preview.png`);

    // Open restore confirm dialog and verify confirm button is DISABLED until checkbox ticked
    await evalJs(`(() => {
      const btn = document.querySelector('#ss-fbk-list .ss-fbk-card[data-backup-id="${backupId}"] [data-fbk-action="restore"]');
      if (!btn || btn.disabled) throw new Error('restore button missing or disabled');
      btn.click();
      return true;
    })()`);
    await waitFor('Boolean(document.getElementById("ss-fbk-restore-dialog")?.open)');
    const disabledBefore = await evalJs('document.getElementById("ss-fbk-confirm-restore").disabled');
    assert.equal(disabledBefore, true);
    await capture(send, `m12_${label}_03_confirm_dialog.png`);

    // Tick confirm checkbox and wait until button is genuinely enabled (no .click bypass of disabled)
    await evalJs(`(() => {
      const chk = document.getElementById('ss-fbk-confirm-check');
      chk.click();
      chk.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor('document.getElementById("ss-fbk-confirm-restore")?.disabled === false');
    await evalJs(`(() => {
      const btn = document.getElementById('ss-fbk-confirm-restore');
      if (btn.disabled) throw new Error('confirm restore button still disabled');
      btn.click();
      return true;
    })()`);
    await waitFor(`document.getElementById("ss-fbk-status")?.textContent?.includes("已恢复为新隔离副本") && document.querySelector('#ss-fbk-recoveries .ss-fbk-card[data-backup-id="${backupId}"]')`);
    await evalJs('document.getElementById("ss-fbk-status").scrollIntoView({block:"center"}); true;');
    await capture(send, `m12_${label}_04_restored.png`);

    // Negative control: tamper the backup's SQLite file on disk, click Verify in UI, expect truthful red error
    const tamperedSq = join(dir, 'data', 'backups', 'full', backupId, 'db', 'rp_store.sqlite');
    unlinkSync(tamperedSq);
    await evalJs(`(() => {
      const btn = document.querySelector('#ss-fbk-list .ss-fbk-card[data-backup-id="${backupId}"] [data-fbk-action="verify"]');
      if (!btn || btn.disabled) throw new Error('verify button missing or disabled for negative test');
      btn.click();
      return true;
    })()`);
    await waitFor(`document.getElementById("ss-fbk-status")?.textContent?.includes("校验失败") && document.getElementById("ss-fbk-status")?.textContent?.includes("MISSING_SQLITE")`);
    const negCheck = await evalJs(`(() => {
      const st = document.getElementById('ss-fbk-status');
      const cs = getComputedStyle(st);
      return {
        cls: st.className,
        text: st.textContent,
        bg: cs.backgroundColor,
        color: cs.color,
      };
    })()`);
    assert.ok(negCheck.cls.includes('is-err'), `expected error styling, got: ${negCheck.cls}`);
    assert.ok(!negCheck.text.includes('校验通过'), `must not claim pass on missing SQLite: ${negCheck.text}`);
    await capture(send, `m12_${label}_05_negative_verify_fail.png`);

    // Mobile horizontal overflow check
    if (width <= 420) {
      const overflow = await evalJs('document.documentElement.scrollWidth - window.innerWidth');
      assert.ok(overflow <= 8, `mobile horizontal overflow too large: ${overflow}px`);
    }

    assert.equal(consoleErrors.length, 0, `unexpected runtime errors: ${consoleErrors.join('; ')}`);
    console.log(`PASS MODULE_12_JOURNEY [${label}] backupId=${backupId}`);
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    await srv.stop();
    await sleep(150);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

if (!edge) {
  console.log('SKIP MODULE_12_JOURNEY: msedge.exe not found');
  process.exitCode = 0;
} else {
  await runViewport('desktop', 1280, 900);
  await runViewport('mobile390', 390, 844);
}
