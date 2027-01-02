// Headless Edge CDP journey for R12 Phase 1 independent page routes (zero deps).
// Uses temp dirs + ephemeral ports; never touches live data/ or ports 53292-53295.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import { findPage, waitSocket, sendCdp } from './browser_deadlines.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const edge = EDGES.find((p) => existsSync(p));
if (!edge) {
  console.log('FAIL msedge.exe not found');
  process.exit(1);
}

const ROUTES = ['/world', '/story-map', '/life', '/assets', '/style', '/assistant', '/publish'];
const ACTION_ROUTES = [...ROUTES, '/oc-gallery', '/oc/venti_01'];
const CONTRAST_ROUTES = [...ACTION_ROUTES, '/director'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer().once('error', rej).listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

// In-page audit for visible clickable actions and WCAG relative luminance contrast.
const PAGE_AUDIT_EXPR = `(() => {
  const parseRgba = (raw) => {
    if (!raw || raw === 'transparent') return [0, 0, 0, 0];
    const m = raw.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\/\\s]+([\\d.]+))?\\s*\\)/i);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const blend = (fg, bg) => {
    const a = fg[3] + bg[3] * (1 - fg[3]);
    if (a <= 0) return [255, 255, 255, 1];
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ];
  };
  const resolveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const rgba = parseRgba(getComputedStyle(cur).backgroundColor);
      if (rgba && rgba[3] > 0) {
        layers.push(rgba);
        if (rgba[3] >= 0.999) break;
      }
      cur = cur.parentElement;
    }
    let out = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) out = blend(layers[i], out);
    return out;
  };
  const relLum = (rgb) => {
    const lin = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  };
  const ratioOf = (c1, c2) => {
    const l1 = relLum(c1);
    const l2 = relLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const isVisibleEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    return tag + id + cls;
  };

  const clickableNodes = Array.from(document.querySelectorAll('a[href], button'));
  const clickable = clickableNodes.find((el) => {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (getComputedStyle(el).pointerEvents === 'none') return false;
    return isVisibleEl(el);
  });

  const lowContrast = [];
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue || '').trim();
    if (!text) continue;
    const el = node.parentElement;
    if (!el || !isVisibleEl(el)) continue;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) continue;
    const st = getComputedStyle(el);
    const fgRaw = parseRgba(st.color);
    if (!fgRaw || fgRaw[3] <= 0) continue;
    const bg = resolveBg(el);
    const fg = fgRaw[3] < 0.999 ? blend(fgRaw, bg) : fgRaw;
    const ratio = ratioOf(fg, bg);
    const fontSize = parseFloat(st.fontSize) || 16;
    const fontWeight = parseInt(st.fontWeight, 10) || 400;
    const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    const minRatio = isLarge ? 3.0 : 4.5;
    if (ratio < minRatio) {
      lowContrast.push({
        el: describe(el),
        text: text.slice(0, 40),
        color: st.color,
        bg: 'rgb(' + Math.round(bg[0]) + ', ' + Math.round(bg[1]) + ', ' + Math.round(bg[2]) + ')',
        fontSize: Math.round(fontSize * 100) / 100,
        fontWeight,
        minRatio,
        ratio: Math.round(ratio * 100) / 100,
      });
    }
  }

  return {
    title: document.title,
    hasInspector: Boolean(document.getElementById('ctx-inspector')),
    hasVisibleAction: Boolean(clickable),
    actionCount: clickableNodes.filter((el) => !el.disabled && isVisibleEl(el)).length,
    hasTlLanes: Boolean(document.getElementById('tl-lanes')),
    hasRpgPlus: Boolean(document.getElementById('rpgplus-panel')),
    hasStoryProcess: Boolean(document.getElementById('story-process-panel')),
    hasConstellation: Boolean(document.getElementById('constellation-section')),
    hasPuppetStage: Boolean(document.getElementById('puppet-stage')),
    lowContrast,
  };
})()`;

async function waitPageReady(ev, send, url) {
  await send('Page.navigate', { url });
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const ready = await ev('document.readyState === "complete"').catch(() => false);
    if (ready) break;
    await sleep(100);
  }
  await sleep(400);
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'p1-pages-journey-'));
  const consoleErrors = [];
  const contrastFailures = [];
  let app = null;
  let proc = null;
  let ws = null;
  let seq = 0;
  const pending = new Map();
  let exitCode = 1;

  const send = (method, params = {}, timeout = 30000) =>
    sendCdp(ws, pending, ++seq, method, params, timeout);
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate error');
    return r.result?.value;
  };

  try {
    app = createMondstadtRpgServer({
      configPath: join(tmp, 'config', 'app_config.json'),
      dataPath: join(tmp, 'data', 'user_data.json'),
      dbPath: join(tmp, 'data', 'rp_store.sqlite'),
      assetsDir: join(tmp, 'assets'),
    });
    const started = await app.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${started.port}`;

    const debugPort = await freePort();
    proc = spawn(edge, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${join(tmp, 'edge')}`,
      '--no-first-run',
      '--disable-gpu',
      '--window-size=1280,900',
      'about:blank',
    ], { stdio: 'ignore' });

    const page = await findPage(debugPort, proc);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await waitSocket(ws);
    ws.onclose = () => {
      for (const cb of pending.values()) cb.reject(new Error('CDP connection closed'));
    };
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const detail = msg.params.args?.map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleErrors.push(detail || 'console.error');
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const ex = msg.params.exceptionDetails;
        consoleErrors.push(`exception: ${ex.exception?.description || ex.text}`);
      }
    });
    await send('Runtime.enable');
    await send('Page.enable');

    for (const route of CONTRAST_ROUTES) {
      await waitPageReady(ev, send, base + route);
      const check = await ev(PAGE_AUDIT_EXPR);
      if (ROUTES.includes(route) && !check.hasInspector) {
        throw new Error(`${route} missing #ctx-inspector`);
      }
      if (ACTION_ROUTES.includes(route) && !check.hasVisibleAction) {
        throw new Error(`${route} missing visible clickable action`);
      }
      if (route === '/style' && (check.hasTlLanes || check.hasRpgPlus)) {
        throw new Error('/style leaked editor DOM (tl-lanes / rpgplus-panel)');
      }
      if (route === '/oc-gallery' && (check.hasStoryProcess || check.hasConstellation)) {
        throw new Error('/oc-gallery leaked story DOM (story-process-panel / constellation-section)');
      }
      if (route === '/director' && check.hasPuppetStage) {
        throw new Error('/director leaked #puppet-stage');
      }
      if (check.lowContrast.length) {
        for (const item of check.lowContrast) {
          contrastFailures.push({ route, ...item });
          console.log(
            `LOW_CONTRAST route=${route} el=${item.el} text=${JSON.stringify(item.text)} ` +
              `color=${item.color} bg=${item.bg} ratio=${item.ratio} min=${item.minRatio}`,
          );
        }
      }
    }

    const legacy = await fetch(`${base}/story_map`, { redirect: 'manual' });
    if (legacy.status !== 302) throw new Error(`/story_map expected 302, got ${legacy.status}`);

    const ocOk = await fetch(`${base}/oc/venti_01`);
    if (ocOk.status !== 200) throw new Error(`/oc/venti_01 expected 200, got ${ocOk.status}`);

    const ocBad = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: started.port,
        path: '/oc/%2e%2e',
        method: 'GET',
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end();
    });
    if (ocBad.status !== 400) throw new Error(`/oc/%2e%2e expected 400, got ${ocBad.status}`);
    let ocBadJson = null;
    try { ocBadJson = JSON.parse(ocBad.body); } catch { /* handled below */ }
    if (ocBadJson?.code !== 'INVALID_OC_ID') {
      throw new Error(`/oc/%2e%2e expected code INVALID_OC_ID, got ${ocBad.body}`);
    }

    const legacyCat = await fetch(`${base}/?studioCat=world_sim`);
    if (legacyCat.status !== 200) {
      throw new Error(`/?studioCat=world_sim expected 200, got ${legacyCat.status}`);
    }

    if (consoleErrors.length) throw new Error(`console errors: ${consoleErrors.join('; ')}`);
    if (contrastFailures.length) {
      throw new Error(`contrast failures: ${contrastFailures.length} text node(s) below WCAG threshold`);
    }
    console.log('PASS p1_pages_journey');
    exitCode = 0;
  } catch (err) {
    console.log(`FAIL ${err?.message || err}`);
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { proc?.kill(); } catch { /* ignore */ }
    try { await app?.stop(); } catch { /* ignore */ }
    await sleep(300);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(exitCode);
  }
}

main();
