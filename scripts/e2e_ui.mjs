// Headless Edge UI e2e over raw CDP (zero deps). Temp dirs + ephemeral ports: never touches live data/.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  const need = process.env.P1_E2E_REQUIRE === '1';
  console.log(`${need ? 'FAIL' : 'SKIP'} E2E_UI: msedge.exe not found`);
  process.exit(need ? 1 : 0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
let base = '';
let ws;
let seq = 0;
const pending = new Map();

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json().catch(() => ({}));
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function ev(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}

async function waitFor(expr, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ev(`Boolean(${expr})`).catch(() => false)) return;
    await sleep(150);
  }
  throw new Error(`timeout: ${label}`);
}

const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.click(); return !!e; })()`);
const cardHas = (text) => `document.querySelector('#ss-card-host').innerText.includes(${JSON.stringify(text)})`;
const clickCard = (text) => ev(`(() => {
  const root = document.querySelector('#ss-card-host');
  const b = root && [...root.querySelectorAll('button')].find((n) => n.textContent.includes(${JSON.stringify(text)}));
  if (b) b.click(); return !!b; })()`);

async function openView(view) {
  const ok = await ev(`(() => {
    const e = document.querySelector('[data-ss-cat="' + ${JSON.stringify(view)} + '"]');
    if (e) e.click(); return !!e; })()`);
  if (!ok) throw new Error(`nav item not found: ${view}`);
  await sleep(300);
}

async function dismissSplash() {
  const end = Date.now() + 15000;
  const vis = '(() => { const s = document.querySelector("#hero-splash");' +
    ' return s && !s.hidden && getComputedStyle(s).display !== "none"; })()';
  while (Date.now() < end && await ev(vis)) { await click('#btn-enter-stage'); await sleep(300); }
}

async function queueIntervention(text) {
  const ok = await ev(`(() => {
    const root = document.querySelector('#ss-card-host');
    const inp = root && root.querySelector('input');
    if (!inp) return false;
    inp.value = ${JSON.stringify(text)};
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const b = [...root.querySelectorAll('button')].find((n) => n.textContent.includes('叠加干预'));
    if (b) b.click(); return !!b; })()`);
  if (!ok) throw new Error('wm input/叠加干预 button not found');
  await sleep(200);
}

const VIEWS = {
  async monitor() {
    await openView('monitor');
    await waitFor('document.querySelectorAll(".ss-tree-item").length >= 40', 'ss-tree-item >= 40');
    const host = 'document.querySelector("#ss-card-host")';
    await waitFor(`${host} && /OC 24参数|单写者|归属/.test(${host}.innerText)`, 'monitor card');
    if (await ev('document.documentElement.scrollWidth > window.innerWidth + 1')) throw new Error('overflowX');
  },
  async world_model() {
    await openView('world_model');
    await waitFor('document.querySelector("#ss-card-host input")', 'wm input');
    await queueIntervention('全面禁酒令导致地下黑市抬头');
    await queueIntervention('北境粮车断供危机爆发');
    if (!(await clickCard('预览'))) throw new Error('预览 button not found');
    await sleep(300);
    if (!(await clickCard('存为对照世界线'))) throw new Error('存为对照世界线 button not found');
    await sleep(600);
    for (const t of ['逐条增量', '不发（基线）', '世界模型分支_']) await waitFor(cardHas(t), `wm text: ${t}`);
    const br = await api('GET', '/api/world-model/branches');
    if (!Array.isArray(br.branches) || br.branches.length < 1) throw new Error('no saved branch');
  },
  async rules() {
    await openView('rules');
    await waitFor('document.querySelector("#ss-card-host")', 'card host');
    const d = await ev('(() => { const p = document.getElementById("story-process-panel");' +
      ' return p ? getComputedStyle(p).display : null; })()');
    if (d !== 'none') throw new Error(`#story-process-panel display=${d}`);
    await waitFor(cardHas('规矩体检'), 'rules card 规矩体检');
    if (!(await clickCard('单步调试当前命中'))) throw new Error('单步调试当前命中 button not found');
    await sleep(300);
  },
  async iceberg() {
    const up = await api('POST', '/api/studio/action',
      { op: 'cube_upsert_iceberg', label: '北境粮荒', emergence: 30, ratePerTick: 2 });
    const iceId = Object.keys(up.cube?.icebergNodes ?? {})[0];
    if (!iceId) throw new Error('cube_upsert_iceberg failed: ' + JSON.stringify(up).slice(0, 120));
    await api('POST', '/api/studio/action',
      { op: 'iceberg_record_evidence', id: iceId, source: '粮商账簿', delta: 18, note: '库存见底', tick: 1 });
    await ev('location.reload()'); await sleep(1200);
    await waitFor('document.querySelector("#btn-enter-stage")', 'enter button after reload', 15000);
    await dismissSplash();
    await waitFor('document.querySelector(".ss-tree-item")', 'sidebar tree after reload');
    await openView('iceberg');
    await waitFor(cardHas('因果解释'), 'iceberg 因果解释');
    if (!(await clickCard('因果解释'))) throw new Error('因果解释 button not found');
    await waitFor(cardHas('冒尖征兆'), 'iceberg 冒尖征兆');
    if (await ev(cardHas('还差 0'))) throw new Error('found "还差 0"');
  },
  async assets_audit() {
    await openView('assets_audit');
    await click('#ss-btn-audit'); await sleep(400);
    await waitFor(cardHas('总计'), 'audit 总计');
    await waitFor(cardHas('独立音频多总线混音台'), 'mixer card');
    if (!(await clickCard('测试门声闪避'))) throw new Error('测试门声闪避 button not found');
    await sleep(120);
    if (!(await ev(cardHas('ducking=true')))) throw new Error('ducking=true not found');
  },
  async oc_lab() {
    await openView('oc_lab');
    await waitFor('document.querySelector("#ss-legacy-slot #oc-lab-root")', 'oc-lab in legacy slot');
    const st = await ev('(() => { const r = document.querySelector("#ss-legacy-slot #oc-lab-root");' +
      ' return { hidden: r.hidden, h: r.getBoundingClientRect().height }; })()');
    if (st.hidden !== false) throw new Error(`oc-lab hidden=${st.hidden}`);
    if (!(st.h > 50)) throw new Error(`oc-lab height=${st.h}`);
  },
  async play_1024() {
    await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
    try {
      await sleep(300);
      await click('#btn-enter-stage');
      await waitFor('document.querySelector(".ss-tree-item")', 'studio shell tree');
      const ok = await ev(`(() => { const b = [...document.querySelectorAll('button')]
        .find((n) => n.textContent.trim() === '开演舞台'); if (b) b.click(); return !!b; })()`);
      if (!ok) throw new Error('开演舞台 button not found');
      await waitFor('document.querySelector("#ss-stage-slot #orange-input")', 'stage input in slot');
      await waitFor('document.querySelector("#orange-choices button")', 'stage choice buttons');
      await sleep(500);
      const m = await ev(`(() => { const r = (s) => { const e = document.querySelector(s);
        return e ? e.getBoundingClientRect().bottom : 99999; };
        const app = document.querySelector('#ss-app');
        const wide = !!app && app.classList.contains('play-mode-wide');
        const hit = (e) => { const b = e.getBoundingClientRect();
          if (!(b.width > 0 && b.height > 0)) return { ok: false, why: 'zero-size' };
          const x = b.left + b.width * 0.25; const y = b.top + b.height / 2;
          const top = document.elementFromPoint(x, y);
          const by = top ? (top.id || String(top.className || '') || top.tagName) : null;
          return { ok: !!top && (top === e || e.contains(top)), by, x: Math.round(x), y: Math.round(y),
            id: e.id || (e.textContent || '').trim().slice(0, 20) };
        };
        const targets = [['choicesBtn', document.querySelector('#orange-choices button')],
          ['input', document.querySelector('#orange-input')], ['send', document.querySelector('#btn-orange-send')],
          ['quickBg', document.querySelector('#btn-quick-bg')],
          ['quickPortrait', document.querySelector('#btn-quick-portrait')],
          ['transitionSel', document.querySelector('#vn-transition-select')],
          ['faceFrame', document.querySelector('#rm-face-frame')],
          ['speaker', document.querySelector('#orange-speaker')],
          ['dialogueText', document.querySelector('#orange-text')]];
        const occl = targets.map(([k, e]) => [k, e ? hit(e) : { ok: false, why: 'missing' }])
          .filter(([, v]) => !v.ok);
        const clipped = [];
        document.querySelectorAll('.vn-speaker-row').forEach((row) => { const rr = row.getBoundingClientRect();
          if (!(rr.width > 0 && rr.height > 0)) return;
          row.querySelectorAll('button').forEach((b) => { const br = b.getBoundingClientRect();
            if (br.width > 0 && br.right > rr.right + 2) {
              clipped.push({ id: b.id, right: Math.round(br.right), rowRight: Math.round(rr.right) });
            } }); });
        return { vh: window.innerHeight, choices: r('#orange-choices'), input: r('#orange-input'), wide,
          occl, clipped }; })()`);
      if (!(m.choices <= m.vh && m.input <= m.vh)) throw new Error(`clipped: ${JSON.stringify(m)}`);
      if (m.wide !== true) throw new Error(`#ss-app not play-mode-wide: ${JSON.stringify(m)}`);
      if (m.occl.length) throw new Error(`occluded: ${JSON.stringify(m.occl)}`);
      if (m.clipped.length) throw new Error(`speaker-row clipped: ${JSON.stringify(m.clipped)}`);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
  },
};

const tmp = mkdtempSync(join(tmpdir(), 'p1-e2e-ui-'));
let app; let proc; let passed = 0;
try {
  app = createMondstadtRpgServer({
    port: 0,
    configDir: join(tmp, 'config'),
    configPath: join(tmp, 'config', 'app_config.json'),
    dataPath: join(tmp, 'data', 'user_data.json'),
    dbPath: join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: join(tmp, 'assets'),
  });
  base = `http://127.0.0.1:${(await app.start(0, '127.0.0.1')).port}`;

  const cdp = await freePort();
  proc = spawn(edge, ['--headless=new', `--remote-debugging-port=${cdp}`, `--user-data-dir=${join(tmp, 'profile')}`,
    '--no-first-run', '--disable-gpu', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    target = await fetch(`http://127.0.0.1:${cdp}/json/list`).then((r) => r.json())
      .then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  if (!target) throw new Error('no CDP page target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws connect failed')); });
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id); pending.delete(d.id);
      d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result);
    } else if (d.method === 'Runtime.exceptionThrown') {
      errors.push(`exception: ${d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text}`);
    } else if (d.method === 'Network.loadingFailed' && !d.params.canceled) {
      errors.push(`loadingFailed: ${d.params.errorText}`);
    }
  };
  await send('Runtime.enable'); await send('Network.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `${base}/` });
  await waitFor('document.querySelector("#btn-enter-stage")', 'enter button', 15000);

  await dismissSplash();
  await waitFor('document.querySelector(".ss-tree-item")', 'sidebar tree');

  for (const [name, fn] of Object.entries(VIEWS)) {
    const before = errors.length;
    try {
      await fn();
      const overflow = await ev('document.documentElement.scrollWidth > window.innerWidth + 1');
      if (overflow) throw new Error('overflowX');
      if (errors.length > before) throw new Error(errors.slice(before).join('; '));
      passed++; console.log(`PASS ${name}`);
    } catch (e) { console.log(`FAIL ${name}: ${e.message}`); }
  }
} catch (e) {
  console.log(`FATAL ${e?.stack ?? e}`);
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  try { proc?.kill(); } catch { /* ignore */ }
  try { await app?.stop(); } catch { /* ignore */ }
  await sleep(300);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* profile may be locked */ }
}
console.log(`E2E_UI ${passed}/7 passed`);
process.exit(passed === 7 && errors.length === 0 ? 0 : 1);
