// scripts/p1-r14-phase4-visualization.mjs
// Automated verification for R14 Phase 4:
// 1) /story-map renders all 6 story-grammar factor nodes and opens inspector with real data.
// 2) xstate Mode state machine panel renders and reflects current state + reachable transitions.
// 3) /world and /story-map strip legacy 3-column shell and isolate DOM strictly.
// 4) Key foreground/background contrast ratios are measured and asserted >= 4.5:1.
// 5) Mobile 390x844 has zero horizontal overflow.

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const PW_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const EXPECTED_KINDS = ['structure', 'role', 'event', 'conflict', 'motif', 'arc'];
const EXPECTED_AXES = ['shot_order', 'world_causality', 'character_knowledge', 'audience_view'];

const WORLD_FORBIDDEN_SELECTORS = [
  '#ss-left',
  '#ss-right',
  '#ss-timeline',
  '#ss-split-left',
  '#ss-split-right',
  '#ss-split-tl',
  '#rm-left-dock',
  '#rm-right-inspector',
  '#story-process-panel',
  '#smv-factors-panel',
  '#smv-mode-machine-panel',
  '#smv-four-axis-panel',
  '#qr-blind-review-panel',
  '#constellation-section',
  '#governor-hud',
];

const STORY_MAP_FORBIDDEN_SELECTORS = [
  '#ss-left',
  '#ss-right',
  '#ss-timeline',
  '#ss-split-left',
  '#ss-split-right',
  '#ss-split-tl',
  '#rm-left-dock',
  '#rm-right-inspector',
  '#world-sim-plus-panel',
  '#rp-mainline-panel',
  '#oc-lab-root',
  '#festival-stage',
  '#governor-hud',
];

function parseArg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function parseRgb(input) {
  if (!input) return null;
  const m = String(input).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function srgbToLin(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function relLum(rgb) {
  return 0.2126 * srgbToLin(rgb.r) + 0.7152 * srgbToLin(rgb.g) + 0.0722 * srgbToLin(rgb.b);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blendOver(fg, bg) {
  const a = fg.a ?? 1;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

async function resolveTargetUrl() {
  const port = parseArg('--port', '');
  const baseUrlArg = parseArg('--url', '');
  if (baseUrlArg) return { baseUrl: baseUrlArg.replace(/\/$/, ''), server: null };
  if (port) return { baseUrl: `http://127.0.0.1:${port}`, server: null };
  const { createMondstadtRpgServer } = await import('../src/ui/mondstadt_rpg_server.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(resolve(tmpdir(), 'p1-r14-p4-viz-'));
  const server = createMondstadtRpgServer({
    dataDir: dir,
    dbPath: resolve(dir, 'test.sqlite'),
    safeMode: true,
  });
  const { port: bound } = await server.start(0);
  server.__cleanupDir = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { baseUrl: `http://127.0.0.1:${bound}`, server };
}

async function measureContrastPairs(page, selectors) {
  return page.evaluate((sels) => {
    const resolveBg = (el) => {
      let cur = el;
      while (cur && cur !== document.documentElement) {
        const cs = getComputedStyle(cur);
        const bg = cs.backgroundColor;
        if (bg && bg !== 'transparent' && !/^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/i.test(bg)) {
          return bg;
        }
        cur = cur.parentElement;
      }
      return getComputedStyle(document.body).backgroundColor || 'rgb(20, 23, 28)';
    };
    const out = [];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      out.push({
        selector: sel,
        fg: cs.color,
        bg: resolveBg(el),
      });
    }
    return out;
  }, selectors);
}

function attachRuntimeMonitors(page, label, buckets) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      buckets.consoleErrors.push(`[${label}] ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    buckets.pageErrors.push(`[${label}] ${err?.message || String(err)}`);
  });
  page.on('response', (res) => {
    const status = res.status();
    if (status >= 400) {
      buckets.httpErrors.push(`[${label}] ${status} ${res.url()}`);
    }
  });
}

async function run() {
  const { chromium } = require(PW_PATH);
  const { baseUrl, server } = await resolveTargetUrl();
  const failures = [];
  const runtimeErrors = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };
  const logPass = (label, detail = '') => console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  const logFail = (label, detail = '') => {
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${label}: ${detail}`);
  };

  let browser;
  try {
    const launchOpts = { headless: true };
    if (existsSync(EDGE_PATH)) launchOpts.executablePath = EDGE_PATH;
    browser = await chromium.launch(launchOpts);

    // 1. /story-map desktop 1280x900
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    attachRuntimeMonitors(page, '/story-map', runtimeErrors);
    await page.goto(`${baseUrl}/story-map`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#smv-factor-grid .smv-factor-node', { timeout: 15000 });
    await page.waitForSelector('#smv-mode-machine-panel', { timeout: 10000 });

    const factorKinds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#smv-factor-grid .smv-factor-node'))
        .map((n) => n.getAttribute('data-factor-kind') || ''),
    );
    const missingKinds = EXPECTED_KINDS.filter((k) => !factorKinds.includes(k));
    if (missingKinds.length === 0) {
      logPass('story-map 6 factor nodes rendered', factorKinds.join(', '));
    } else {
      logFail('story-map 6 factor nodes rendered', `missing: ${missingKinds.join(', ')}`);
    }

    // Full interactive lifecycle for each of the 6 factor nodes:
    // click node -> inspector open & data-inspected-id non-empty -> click close ->
    // inspector closed & node still selected & retained data-inspected-id unchanged ->
    // click same node again -> inspector reopens with same id.
    let inspectorOk = true;
    const roundtripDetails = [];
    for (const kind of EXPECTED_KINDS) {
      const nodeSel = `#smv-factor-grid .smv-factor-node[data-factor-kind="${kind}"]`;
      await page.click(nodeSel);
      const opened = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const params = document.getElementById('smv-factor-params');
        const closeBtn = document.getElementById('smv-inspector-close');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          closePresent: Boolean(closeBtn),
          kind: insp?.getAttribute('data-inspected-kind') || '',
          id: insp?.getAttribute('data-inspected-id') || '',
          panelKind: panel?.getAttribute('data-inspected-kind') || '',
          panelId: panel?.getAttribute('data-inspected-id') || '',
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          nodeSelected: node?.getAttribute('data-selected') === 'true' && node?.classList.contains('is-selected'),
          paramsLen: (params?.textContent || '').trim().length,
        };
      }, kind);
      if (
        !opened.inspPresent || !opened.closePresent || opened.kind !== kind ||
        !opened.id || opened.panelKind !== kind || opened.panelId !== opened.id ||
        opened.panelOpen !== 'true' || !opened.nodeSelected || opened.paramsLen < 5
      ) {
        inspectorOk = false;
        logFail(`factor inspector open [${kind}]`, JSON.stringify(opened));
        continue;
      }

      await page.click('#smv-inspector-close');
      const closed = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          panelKind: panel?.getAttribute('data-inspected-kind') || '',
          panelId: panel?.getAttribute('data-inspected-id') || '',
          nodeSelectedAttr: node?.getAttribute('data-selected') || '',
          nodeSelectedCls: Boolean(node?.classList.contains('is-selected')),
          ariaPressed: node?.getAttribute('aria-pressed') || '',
        };
      }, kind);
      if (
        closed.inspPresent || closed.panelOpen !== 'false' ||
        closed.panelKind !== kind || closed.panelId !== opened.id ||
        closed.nodeSelectedAttr !== 'true' || !closed.nodeSelectedCls ||
        closed.ariaPressed !== 'true'
      ) {
        inspectorOk = false;
        logFail(`factor inspector close preserves selection [${kind}]`, JSON.stringify({ opened, closed }));
        continue;
      }

      await page.click(nodeSel);
      const reopened = await page.evaluate((targetKind) => {
        const panel = document.getElementById('smv-factors-panel');
        const insp = document.getElementById('smv-factor-inspector');
        const node = document.querySelector(`#smv-factor-grid .smv-factor-node[data-factor-kind="${targetKind}"]`);
        return {
          inspPresent: Boolean(insp),
          kind: insp?.getAttribute('data-inspected-kind') || '',
          id: insp?.getAttribute('data-inspected-id') || '',
          panelOpen: panel?.getAttribute('data-inspector-open') || '',
          nodeSelected: node?.getAttribute('data-selected') === 'true' && node?.classList.contains('is-selected'),
        };
      }, kind);
      if (
        !reopened.inspPresent || reopened.kind !== kind ||
        reopened.id !== opened.id || reopened.panelOpen !== 'true' ||
        !reopened.nodeSelected
      ) {
        inspectorOk = false;
        logFail(`factor inspector reopen [${kind}]`, JSON.stringify({ opened, reopened }));
        continue;
      }
      roundtripDetails.push(`${kind}:${opened.id}`);
    }
    if (inspectorOk) {
      logPass('story-map factor inspector clickable for all 6 kinds');
      logPass(
        'story-map factor inspector open/close-keep-selection/reopen verified for all 6 kinds',
        roundtripDetails.join(', '),
      );
    }

    // Check xstate Mode state machine panel
    const fsm = await page.evaluate(() => ({
      engine: document.getElementById('smv-fsm-engine')?.textContent?.trim() || '',
      current: document.getElementById('smv-fsm-current')?.textContent?.trim() || '',
      activeNodes: document.querySelectorAll('#smv-fsm-svg .smv-fsm-node.is-active').length,
      totalNodes: document.querySelectorAll('#smv-fsm-svg .smv-fsm-node').length,
      transBtns: document.querySelectorAll('#smv-fsm-transitions .smv-fsm-btn').length,
    }));
    if (fsm.activeNodes === 1 && fsm.totalNodes >= 2 && fsm.transBtns >= 1) {
      logPass('xstate Mode state machine rendered', JSON.stringify(fsm));
    } else {
      logFail('xstate Mode state machine rendered', JSON.stringify(fsm));
    }

    // Click a transition button and verify current state updates
    const beforeState = await page.textContent('#smv-fsm-current');
    await page.click('#smv-fsm-transitions .smv-fsm-btn');
    const afterState = await page.textContent('#smv-fsm-current');
    if (beforeState !== afterState) {
      logPass('xstate Mode transition interactive', `${beforeState} -> ${afterState}`);
    } else {
      logFail('xstate Mode transition interactive', `unchanged: ${beforeState}`);
    }

    // ---------- R15 Phase 2: 4-axis independent tab views, Dagre coords, ABAC viewer filter ----------
    await page.waitForSelector('#smv-four-axis-panel', { timeout: 10000 });
    await page.waitForSelector('#smv-axis-json-shot_order', { timeout: 10000 });

    // Switch to author for cross-axis graph layout comparison so ABAC-protected character_knowledge
    // exposes its full actor/knowledge graph (under player, private ActorKnowledge is intentionally hidden).
    await page.selectOption('#smv-axis-viewer-select', 'author');
    await page.waitForFunction(
      () => document.getElementById('smv-four-axis-panel')?.getAttribute('data-active-viewer') === 'author',
      null,
      { timeout: 10000 },
    );
    await page.waitForFunction(
      () => {
        const el = document.getElementById('smv-axis-json-shot_order');
        return Boolean(el && el.textContent.trim().length > 10);
      },
      null,
      { timeout: 10000 },
    );

    const axisGraphSignatures = {};
    let axisTabIsolationOk = true;
    let axisLabelFitOk = true;
    const axisLabelDetails = [];
    const axisTabDetails = [];
    const axisSourceTruthOk = [];
    const LINE_START_FORBIDDEN = [
      '。', '，', '、', '；', '：', '？', '！', '）', '》', '」', '』', '】', '”', '’', '〕', '〉', '〗', '〙', '〛', '…',
      '.', ',', ';', ':', '?', '!', ')', ']', '}', '—', '–',
    ];
    for (const axisId of EXPECTED_AXES) {
      await page.click(`#smv-axis-tab-${axisId}`);
      await page.waitForSelector(`#smv-axis-json-${axisId}`, { timeout: 10000 });
      await page.waitForFunction(
        (curAxis) => {
          const svg = document.getElementById(`smv-axis-svg-${curAxis}`);
          return Boolean(svg && svg.querySelectorAll('.smv-axis-node').length > 0);
        },
        axisId,
        { timeout: 10000 },
      );
      // Fetch authoritative source payload directly from /api/story/axis/<axis>?viewer=author
      // to verify rendered SVG node text equals full source fact/shot text (never self-comparing label).
      const sourceTextMap = await page.evaluate(async (curAxis) => {
        const r = await fetch(`/api/story/axis/${curAxis}?viewer=author`, { cache: 'no-store' });
        const d = await r.json();
        const map = {};
        if (curAxis === 'shot_order') {
          for (const s of d?.shot_order?.shots || []) {
            map[String(s.id)] = String(s.label || s.id);
          }
        } else if (curAxis === 'world_causality') {
          for (const f of d?.world_causality?.facts || []) {
            map[String(f.id)] = String(f.text || f.id);
          }
        } else if (curAxis === 'character_knowledge') {
          const actors = d?.character_knowledge?.actors || {};
          for (const [aid, info] of Object.entries(actors)) {
            map[`actor_${aid}`] = String(info?.name || aid);
            for (const fid of info?.knownFactIds || []) {
              map[`fact_${fid}`] = String(fid);
            }
          }
        } else if (curAxis === 'audience_view') {
          for (const f of d?.audience_view?.visibleFacts || []) {
            map[String(f.id)] = String(f.text || f.id);
          }
          for (const disc of d?.audience_view?.visibleDisclosures || []) {
            if (!(String(disc.from) in map)) map[String(disc.from)] = String(disc.from);
            if (!(String(disc.to) in map)) map[String(disc.to)] = String(disc.to);
          }
        }
        return map;
      }, axisId);
      const snap = await page.evaluate(({ allAxes, current }) => {
        const panel = document.getElementById('smv-four-axis-panel');
        const vis = allAxes.map((a) => {
          const el = document.getElementById(`smv-axis-view-${a}`);
          const tab = document.getElementById(`smv-axis-tab-${a}`);
          const cs = el ? getComputedStyle(el) : null;
          return {
            axis: a,
            exists: Boolean(el),
            hidden: Boolean(el?.hidden),
            display: cs?.display || '',
            ariaSelected: tab?.getAttribute('aria-selected') || '',
          };
        });
        const svg = document.getElementById(`smv-axis-svg-${current}`);
        const vbRaw = (svg?.getAttribute('viewBox') || '').trim().split(/\s+/).map(Number);
        const viewBox = vbRaw.length === 4 ? { x: vbRaw[0], y: vbRaw[1], w: vbRaw[2], h: vbRaw[3] } : null;
        const nodes = svg
          ? Array.from(svg.querySelectorAll('.smv-axis-node')).map((g) => {
            const rectEl = g.querySelector('.smv-axis-node-rect');
            const textEl = g.querySelector('.smv-axis-node-label');
            const titleEl = g.querySelector('title');
            const tspans = textEl ? Array.from(textEl.querySelectorAll('tspan')) : [];
            const lines = tspans.length > 0
              ? tspans.map((t) => t.textContent || '')
              : [textEl?.textContent || ''];
            const joinedLabel = lines.join('');
            const rawText = textEl?.textContent || '';
            const fullTitle = titleEl?.textContent || '';
            const rectW = Number(rectEl?.getAttribute('width')) || 0;
            const rectX = Number(rectEl?.getAttribute('x')) || 0;
            const rectY = Number(rectEl?.getAttribute('y')) || 0;
            const rectH = Number(rectEl?.getAttribute('height')) || 0;
            const padX = Number(g.getAttribute('data-pad-x')) || 12;
            const truncated = g.getAttribute('data-truncated') === 'true';
            let textBBox = null;
            try {
              if (textEl && typeof textEl.getBBox === 'function') {
                const bb = textEl.getBBox();
                textBBox = { x: bb.x, y: bb.y, width: bb.width, height: bb.height };
              }
            } catch {}
            return {
              id: g.getAttribute('data-axis-node') || '',
              x: Number(g.getAttribute('data-x')),
              y: Number(g.getAttribute('data-y')),
              rectX,
              rectY,
              rectW,
              rectH,
              padX,
              lines,
              label: joinedLabel,
              rawText,
              fullTitle,
              lineCount: lines.length,
              truncated,
              textBBox,
            };
          })
          : [];
        return {
          activeAttr: panel?.getAttribute('data-active-axis') || '',
          vis,
          viewBox,
          nodeCount: nodes.length,
          nodes,
          jsonLen: (document.getElementById(`smv-axis-json-${current}`)?.textContent || '').trim().length,
        };
      }, { allAxes: EXPECTED_AXES, current: axisId });

      const visiblePanels = snap.vis.filter((v) => v.exists && !v.hidden && v.display !== 'none');
      const hiddenOthers = snap.vis.filter((v) => v.axis !== axisId && v.hidden && v.display === 'none');
      const coordsValid = snap.nodeCount > 0 && snap.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y));
      if (
        snap.activeAttr !== axisId ||
        visiblePanels.length !== 1 ||
        visiblePanels[0].axis !== axisId ||
        hiddenOthers.length !== EXPECTED_AXES.length - 1 ||
        !coordsValid ||
        snap.jsonLen < 10
      ) {
        axisTabIsolationOk = false;
        logFail(`four-axis tab isolation [${axisId}]`, JSON.stringify(snap));
      } else {
        const sig = snap.nodes.map((n) => `${n.id}@${n.x},${n.y}`).join(';');
        axisGraphSignatures[axisId] = { count: snap.nodeCount, sig };
        axisTabDetails.push(`${axisId}(n=${snap.nodeCount},first=${snap.nodes[0].x},${snap.nodes[0].y})`);
      }

      for (const n of snap.nodes) {
        const expectedSourceText = sourceTextMap[n.id];
        const hasSourceEntry = typeof expectedSourceText === 'string' && expectedSourceText.length > 0;
        const sourceExactMatch = hasSourceEntry && n.label === expectedSourceText && n.rawText === expectedSourceText;
        const titleOk = n.fullTitle === expectedSourceText;
        const noEllipsis = !n.rawText.includes('…') && !n.label.includes('…');
        const noLeadingForbidden = n.lines.slice(1).every((line) => {
          const first = Array.from(line)[0] || '';
          return !LINE_START_FORBIDDEN.includes(first);
        });
        const inViewBox = !snap.viewBox || (
          n.rectX >= snap.viewBox.x - 1
          && n.rectX + n.rectW <= snap.viewBox.x + snap.viewBox.w + 1
          && n.rectY >= snap.viewBox.y - 1
          && n.rectY + n.rectH <= snap.viewBox.y + snap.viewBox.h + 1
        );
        const bboxOk = !n.textBBox || (
          n.textBBox.x >= n.rectX - 1
          && n.textBBox.x + n.textBBox.width <= n.rectX + n.rectW + 1
          && n.textBBox.y >= n.rectY - 1
          && n.textBBox.y + n.textBBox.height <= n.rectY + n.rectH + 1
        );
        const failed = (
          n.truncated || !hasSourceEntry || !sourceExactMatch || !titleOk
          || !noEllipsis || !noLeadingForbidden || !inViewBox || !bboxOk
        );
        if (failed) {
          axisLabelFitOk = false;
          logFail(
            `four-axis SVG full-text fit [${axisId}:${n.id}]`,
            JSON.stringify({
              rect: { x: n.rectX, y: n.rectY, w: n.rectW, h: n.rectH },
              viewBox: snap.viewBox,
              textBBox: n.textBBox,
              truncated: n.truncated,
              hasSourceEntry,
              sourceExactMatch,
              titleOk,
              noEllipsis,
              noLeadingForbidden,
              inViewBox,
              bboxOk,
              lineCount: n.lineCount,
              lines: n.lines,
              label: n.label,
              expectedSourceText,
            }),
          );
        }
      }
      if ((axisId === 'world_causality' || axisId === 'audience_view') && sourceTextMap.f2) {
        const f2Node = snap.nodes.find((n) => n.id === 'f2');
        if (!f2Node || f2Node.label !== sourceTextMap.f2 || !f2Node.label.endsWith(sourceTextMap.f2.slice(-3))) {
          axisLabelFitOk = false;
          logFail(
            `four-axis SVG f2 matches source full text [${axisId}]`,
            JSON.stringify({ actual: f2Node?.label || null, expected: sourceTextMap.f2 }),
          );
        } else {
          axisSourceTruthOk.push(`${axisId}:f2(${f2Node.label.length}c)`);
        }
      }
      if (snap.nodes.length > 0) {
        const maxLines = Math.max(...snap.nodes.map((n) => n.lineCount));
        axisLabelDetails.push(`${axisId}:n=${snap.nodes.length},maxLines=${maxLines}`);
      }
      // Check pairwise rect overlap on the same axis SVG
      for (let i = 0; i < snap.nodes.length; i += 1) {
        for (let j = i + 1; j < snap.nodes.length; j += 1) {
          const a = snap.nodes[i];
          const b = snap.nodes[j];
          const overlapX = a.rectX < b.rectX + b.rectW && a.rectX + a.rectW > b.rectX;
          const overlapY = a.rectY < b.rectY + b.rectH && a.rectY + a.rectH > b.rectY;
          if (overlapX && overlapY) {
            axisLabelFitOk = false;
            logFail(`four-axis SVG node overlap [${axisId}]`, `${a.id} overlaps ${b.id}`);
          }
        }
      }
    }
    const pageHasEllipsis = await page.evaluate(() => {
      const panel = document.getElementById('smv-four-axis-panel');
      return Boolean(panel && panel.innerText.includes('…'));
    });
    if (pageHasEllipsis) {
      axisLabelFitOk = false;
      logFail('four-axis panel zero ellipsis', 'found "…" inside #smv-four-axis-panel');
    }
    if (axisLabelFitOk) {
      logPass(
        'four-axis Dagre SVG source-text exact match, zero truncation, zero ellipsis, zero orphan punctuation & zero overlap (零截断)',
        `${axisLabelDetails.join(' | ')} | sourceTruth=${axisSourceTruthOk.join(',')}`,
      );
    }
    if (axisTabIsolationOk) {
      logPass('four-axis 4 independent tabs/panels mutually exclusive', axisTabDetails.join(' | '));
      const uniqueSigs = new Set(Object.values(axisGraphSignatures).map((x) => x.sig));
      const uniqueCounts = new Set(Object.values(axisGraphSignatures).map((x) => x.count));
      if (uniqueSigs.size >= 3 && uniqueCounts.size >= 2) {
        logPass(
          'four-axis Dagre SVG real coordinates vary across axes',
          `uniqueLayouts=${uniqueSigs.size}/${EXPECTED_AXES.length}, uniqueCounts=${[...uniqueCounts].join(',')}`,
        );
      } else {
        logFail('four-axis Dagre SVG real coordinates vary across axes', JSON.stringify(axisGraphSignatures));
      }
    }

    // Fetch real private fact ids dynamically from world_causality as author (no hardcoded ids).
    const privateFactIds = await page.evaluate(async () => {
      const r = await fetch('/api/story/axis/world_causality?viewer=author', { cache: 'no-store' });
      const d = await r.json();
      const facts = Array.isArray(d?.world_causality?.facts) ? d.world_causality.facts : [];
      return facts.filter((f) => f.visibility === 'private').map((f) => String(f.id));
    });
    if (privateFactIds.length === 0) {
      logFail('four-axis ABAC source private facts discovered', 'no private facts in author world_causality');
    } else {
      await page.click('#smv-axis-tab-audience_view');
      await page.waitForSelector('#smv-axis-json-audience_view', { timeout: 10000 });

      // Ensure player viewer first
      await page.selectOption('#smv-axis-viewer-select', 'player');
      await page.waitForFunction(
        () => {
          const el = document.getElementById('smv-axis-json-audience_view');
          const p = document.getElementById('smv-four-axis-panel');
          return Boolean(el && p?.getAttribute('data-active-viewer') === 'player' && el.textContent.includes('"viewer": "player"'));
        },
        null,
        { timeout: 10000 },
      );
      const playerAudience = await page.evaluate(() => JSON.parse(document.getElementById('smv-axis-json-audience_view').textContent));
      const leakedToPlayer = privateFactIds.filter((id) => (playerAudience.visibleFactIds || []).includes(id));

      // Switch to author viewer -> private facts must appear
      await page.selectOption('#smv-axis-viewer-select', 'author');
      await page.waitForFunction(
        () => {
          const el = document.getElementById('smv-axis-json-audience_view');
          const p = document.getElementById('smv-four-axis-panel');
          return Boolean(el && p?.getAttribute('data-active-viewer') === 'author' && el.textContent.includes('"viewer": "author"'));
        },
        null,
        { timeout: 10000 },
      );
      const authorAudience = await page.evaluate(() => JSON.parse(document.getElementById('smv-axis-json-audience_view').textContent));
      const visibleToAuthor = privateFactIds.filter((id) => (authorAudience.visibleFactIds || []).includes(id));

      // Switch to gm viewer -> private facts must also appear
      await page.selectOption('#smv-axis-viewer-select', 'gm');
      await page.waitForFunction(
        () => {
          const el = document.getElementById('smv-axis-json-audience_view');
          const p = document.getElementById('smv-four-axis-panel');
          return Boolean(el && p?.getAttribute('data-active-viewer') === 'gm' && el.textContent.includes('"viewer": "gm"'));
        },
        null,
        { timeout: 10000 },
      );
      const gmAudience = await page.evaluate(() => JSON.parse(document.getElementById('smv-axis-json-audience_view').textContent));
      const visibleToGm = privateFactIds.filter((id) => (gmAudience.visibleFactIds || []).includes(id));

      // Restore player viewer -> private facts hidden again
      await page.selectOption('#smv-axis-viewer-select', 'player');
      await page.waitForFunction(
        () => {
          const el = document.getElementById('smv-axis-json-audience_view');
          return Boolean(el && el.textContent.includes('"viewer": "player"'));
        },
        null,
        { timeout: 10000 },
      );
      const playerAgain = await page.evaluate(() => JSON.parse(document.getElementById('smv-axis-json-audience_view').textContent));
      const leakedAgain = privateFactIds.filter((id) => (playerAgain.visibleFactIds || []).includes(id));

      if (
        leakedToPlayer.length === 0 &&
        leakedAgain.length === 0 &&
        visibleToAuthor.length === privateFactIds.length &&
        visibleToGm.length === privateFactIds.length &&
        JSON.stringify(playerAudience.visibleFactIds) !== JSON.stringify(authorAudience.visibleFactIds)
      ) {
        const detail = [
          `private=${privateFactIds.join(',')}`,
          `player=[${playerAudience.visibleFactIds.join(',')}]`,
          `author=[${authorAudience.visibleFactIds.join(',')}]`,
          `gm=[${gmAudience.visibleFactIds.join(',')}]`,
        ].join(' | ');
        logPass(
          'four-axis ABAC viewer switch hides private facts from player and shows to author/gm',
          detail,
        );
      } else {
        logFail(
          'four-axis ABAC viewer switch hides private facts from player and shows to author/gm',
          JSON.stringify({ privateFactIds, leakedToPlayer, leakedAgain, visibleToAuthor, visibleToGm }),
        );
      }
    }

    // DOM isolation on /story-map
    const smForbidden = await page.evaluate((sels) =>
      sels.filter((sel) => document.querySelector(sel) !== null),
    STORY_MAP_FORBIDDEN_SELECTORS);
    if (smForbidden.length === 0) {
      logPass('story-map DOM stripped & isolated', `${STORY_MAP_FORBIDDEN_SELECTORS.length} forbidden selectors absent`);
    } else {
      logFail('story-map DOM stripped & isolated', `present: ${smForbidden.join(', ')}`);
    }

    // Contrast table on /story-map
    const smPairs = await measureContrastPairs(page, [
      '.smv-title',
      '.smv-sub',
      '.smv-factor-kind',
      '.smv-factor-weight',
      '.smv-factor-summary',
      '.smv-inspector-title',
      '.smv-inspector-pre',
      '.smv-fsm-btn',
      '.smv-standalone-link',
      '.smv-standalone-link.is-current',
      '#smv-four-axis-panel .smv-title',
      '#smv-four-axis-panel .smv-sub',
      '.smv-axis-tab',
      '.smv-axis-tab.is-active',
      '#smv-axis-viewer-select',
      '#smv-axis-json-audience_view',
    ]);
    console.log('\n--- Contrast Table (/story-map) ---');
    console.log('selector | fg | bg | ratio');
    for (const p of smPairs) {
      const fg = parseRgb(p.fg);
      const bg = parseRgb(p.bg);
      if (!fg || !bg) continue;
      const ratio = contrastRatio(blendOver(fg, bg), bg);
      console.log(`${p.selector} | ${p.fg} | ${p.bg} | ${ratio.toFixed(2)}:1`);
      if (ratio < 4.5) {
        logFail(`contrast ${p.selector}`, `${ratio.toFixed(2)}:1 < 4.5:1`);
      }
    }

    // Mobile 390x844 overflow check on /story-map
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    // Fetch authoritative source text for the currently active axis (audience_view, player) for mobile verification.
    const mobileSourceMap = await page.evaluate(async () => {
      const r = await fetch('/api/story/axis/audience_view?viewer=player', { cache: 'no-store' });
      const d = await r.json();
      const map = {};
      for (const f of d?.audience_view?.visibleFacts || []) {
        map[String(f.id)] = String(f.text || f.id);
      }
      for (const disc of d?.audience_view?.visibleDisclosures || []) {
        if (!(String(disc.from) in map)) map[String(disc.from)] = String(disc.from);
        if (!(String(disc.to) in map)) map[String(disc.to)] = String(disc.to);
      }
      return map;
    });
    const smMobile = await page.evaluate(() => {
      const bodyEllipsis = Boolean(document.body && document.body.innerText.includes('…'));
      const axisPanel = document.getElementById('smv-four-axis-panel');
      const axisEllipsis = Boolean(axisPanel && axisPanel.innerText.includes('…'));
      const svg = document.getElementById('smv-axis-svg-audience_view');
      const vbRaw = (svg?.getAttribute('viewBox') || '').trim().split(/\s+/).map(Number);
      const viewBox = vbRaw.length === 4 ? { x: vbRaw[0], y: vbRaw[1], w: vbRaw[2], h: vbRaw[3] } : null;
      const svgBoxes = svg
        ? Array.from(svg.querySelectorAll('.smv-axis-node')).map((g) => {
          const rectEl = g.querySelector('.smv-axis-node-rect');
          const textEl = g.querySelector('.smv-axis-node-label');
          const titleEl = g.querySelector('title');
          const tspans = textEl ? Array.from(textEl.querySelectorAll('tspan')) : [];
          const lines = tspans.length > 0
            ? tspans.map((t) => t.textContent || '')
            : [textEl?.textContent || ''];
          const rx = Number(rectEl?.getAttribute('x')) || 0;
          const ry = Number(rectEl?.getAttribute('y')) || 0;
          const rw = Number(rectEl?.getAttribute('width')) || 0;
          const rh = Number(rectEl?.getAttribute('height')) || 0;
          const txt = lines.join('');
          const rawTxt = textEl?.textContent || '';
          const ttl = titleEl?.textContent || '';
          let outOfBox = false;
          try {
            if (textEl && typeof textEl.getBBox === 'function') {
              const bb = textEl.getBBox();
              outOfBox = bb.x < rx - 1 || bb.x + bb.width > rx + rw + 1 || bb.y < ry - 1 || bb.y + bb.height > ry + rh + 1;
            }
          } catch {}
          const outOfViewBox = Boolean(viewBox && (
            rx < viewBox.x - 1
            || rx + rw > viewBox.x + viewBox.w + 1
            || ry < viewBox.y - 1
            || ry + rh > viewBox.y + viewBox.h + 1
          ));
          return {
            id: g.getAttribute('data-axis-node') || '',
            rx, ry, rw, rh,
            lines,
            txt,
            rawTxt,
            ttl,
            hasEllipsis: rawTxt.includes('…') || txt.includes('…'),
            outOfBox,
            outOfViewBox,
          };
        })
        : [];
      return {
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        bodyEllipsis,
        axisEllipsis,
        svgBoxes,
      };
    });
    if (smMobile.scrollWidth <= smMobile.clientWidth + 1) {
      logPass('story-map 390x844 zero horizontal overflow', JSON.stringify({
        innerWidth: smMobile.innerWidth,
        scrollWidth: smMobile.scrollWidth,
        clientWidth: smMobile.clientWidth,
      }));
    } else {
      logFail('story-map 390x844 zero horizontal overflow', JSON.stringify({
        innerWidth: smMobile.innerWidth,
        scrollWidth: smMobile.scrollWidth,
        clientWidth: smMobile.clientWidth,
      }));
    }
    const mobileBad = smMobile.svgBoxes.filter((b) => {
      const expected = mobileSourceMap[b.id];
      const matchesSource = typeof expected === 'string' && expected.length > 0 && b.txt === expected && b.rawTxt === expected;
      const noLeadingForbidden = b.lines.slice(1).every((line) => !LINE_START_FORBIDDEN.includes(Array.from(line)[0] || ''));
      return !matchesSource || b.ttl !== expected || b.hasEllipsis || b.outOfBox || b.outOfViewBox || !noLeadingForbidden;
    });
    let mobileOverlap = false;
    for (let i = 0; i < smMobile.svgBoxes.length; i += 1) {
      for (let j = i + 1; j < smMobile.svgBoxes.length; j += 1) {
        const a = smMobile.svgBoxes[i];
        const b = smMobile.svgBoxes[j];
        if (a.rx < b.rx + b.rw && a.rx + a.rw > b.rx && a.ry < b.ry + b.rh && a.ry + a.rh > b.ry) {
          mobileOverlap = true;
        }
      }
    }
    if (!smMobile.axisEllipsis && mobileBad.length === 0 && !mobileOverlap && smMobile.svgBoxes.length > 0) {
      logPass(
        'story-map 390x844 four-axis SVG source-text exact match, zero truncation, zero ellipsis & zero overlap (零截断)',
        `checked=${smMobile.svgBoxes.length},bodyEllipsis=${smMobile.bodyEllipsis}`,
      );
    } else {
      logFail('story-map 390x844 four-axis SVG zero truncation & zero ellipsis', JSON.stringify({
        axisEllipsis: smMobile.axisEllipsis,
        bodyEllipsis: smMobile.bodyEllipsis,
        mobileOverlap,
        mobileBad,
      }));
    }
    await ctx.close();

    // 2. /world desktop + mobile
    const wCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const wPage = await wCtx.newPage();
    attachRuntimeMonitors(wPage, '/world', runtimeErrors);
    await wPage.goto(`${baseUrl}/world`, { waitUntil: 'networkidle' });
    await wPage.waitForSelector('#ss-app.is-stripped-shell', { timeout: 15000 });
    const wForbidden = await wPage.evaluate((sels) =>
      sels.filter((sel) => document.querySelector(sel) !== null),
    WORLD_FORBIDDEN_SELECTORS);
    if (wForbidden.length === 0) {
      logPass('world DOM stripped & isolated', `${WORLD_FORBIDDEN_SELECTORS.length} forbidden selectors absent`);
    } else {
      logFail('world DOM stripped & isolated', `present: ${wForbidden.join(', ')}`);
    }

    const wPairs = await measureContrastPairs(wPage, [
      '.ss-brand',
      '.smv-standalone-link',
      '.smv-standalone-link.is-current',
    ]);
    console.log('\n--- Contrast Table (/world) ---');
    for (const p of wPairs) {
      const fg = parseRgb(p.fg);
      const bg = parseRgb(p.bg);
      if (!fg || !bg) continue;
      const ratio = contrastRatio(blendOver(fg, bg), bg);
      console.log(`${p.selector} | ${p.fg} | ${p.bg} | ${ratio.toFixed(2)}:1`);
      if (ratio < 4.5) {
        logFail(`world contrast ${p.selector}`, `${ratio.toFixed(2)}:1 < 4.5:1`);
      }
    }

    await wPage.setViewportSize({ width: 390, height: 844 });
    await wPage.waitForTimeout(250);
    const wMobile = await wPage.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (wMobile.scrollWidth <= wMobile.clientWidth + 1) {
      logPass('world 390x844 zero horizontal overflow', JSON.stringify(wMobile));
    } else {
      logFail('world 390x844 zero horizontal overflow', JSON.stringify(wMobile));
    }
    await wCtx.close();

    // 3. Legacy ?studioCat=深链 check
    const lCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const lPage = await lCtx.newPage();
    attachRuntimeMonitors(lPage, '/?studioCat=story_process', runtimeErrors);
    await lPage.goto(`${baseUrl}/?studioCat=story_process`, { waitUntil: 'networkidle' });
    const legacyOk = await lPage.evaluate(() => Boolean(document.getElementById('ss-st-workbench')));
    if (legacyOk) {
      logPass('legacy ?studioCat=story_process deep link intact');
    } else {
      logFail('legacy ?studioCat=story_process deep link intact', '#ss-st-workbench missing');
    }
    await lCtx.close();

    // 4. Hard assertions for zero console errors, page errors, and HTTP >= 400 responses
    const consoleCount = runtimeErrors.consoleErrors.length;
    const pageErrorCount = runtimeErrors.pageErrors.length;
    const httpErrorCount = runtimeErrors.httpErrors.length;
    if (consoleCount === 0) {
      logPass('zero console errors across all routes', `consoleErrors=${consoleCount}`);
    } else {
      logFail(
        'zero console errors across all routes',
        `consoleErrors=${consoleCount}, first=${runtimeErrors.consoleErrors[0]}`,
      );
    }
    if (pageErrorCount === 0) {
      logPass('zero page errors across all routes', `pageErrors=${pageErrorCount}`);
    } else {
      logFail(
        'zero page errors across all routes',
        `pageErrors=${pageErrorCount}, first=${runtimeErrors.pageErrors[0]}`,
      );
    }
    if (httpErrorCount === 0) {
      logPass('zero HTTP >= 400 responses across all routes', `httpErrors=${httpErrorCount}`);
    } else {
      logFail(
        'zero HTTP >= 400 responses across all routes',
        `httpErrors=${httpErrorCount}, first=${runtimeErrors.httpErrors[0]}`,
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) {
      await server.stop().catch(() => {});
      server.__cleanupDir?.();
    }
  }

  if (failures.length > 0) {
    console.error(`\nTOTAL FAILURES: ${failures.length}`);
    process.exitCode = 1;
  } else {
    console.log('\nALL R14 PHASE 4 VISUALIZATION CHECKS PASSED');
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
