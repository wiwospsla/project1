// scripts/p1-r15-phase3-blind-review.mjs
// Real-browser hard assertions for R15 Phase 3 blind quality review panel.
// Modes:
//   --mode all    (default) Run assertions (1) DOM anonymity, (2) ranking reproducibility, (4) input-change sensitivity.
//   --mode seed   Write several verdicts (including negative flag) to live --port and print JSON snapshot.
//   --mode verify Read-only check against live --port (negative results retained after restart, ranking matches seed).
// Usage: node scripts/p1-r15-phase3-blind-review.mjs [--port <PORT>] [--mode all|seed|verify] [--snapshot <FILE>]

import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const require = createRequire(import.meta.url);
const PW_PATH = 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_PATH = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const FORBIDDEN_TEXT_TERMS = [
  'authorId',
  'authorName',
  'workId',
  'gemini',
  'helium',
  'claude',
  'gpt',
  'opus',
  'deepseek',
];

const FORBIDDEN_ATTR_PREFIXES = [
  'data-candidate',
  'data-actor',
  'data-author',
  'data-work',
  'data-owner',
  'data-creator',
  'data-model',
];

function parseArg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function deepEqualJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function resolveTargetUrl(mode) {
  const portArg = parseArg('--port', '');
  const urlArg = parseArg('--url', '');
  if (urlArg) return { baseUrl: urlArg.replace(/\/$/, ''), server: null };
  if (portArg) return { baseUrl: `http://127.0.0.1:${portArg}`, server: null };
  if (mode === 'seed' || mode === 'verify') {
    throw new Error(`--mode ${mode} requires --port <PORT> or --url <URL>`);
  }
  const { createMondstadtRpgServer } = await import('../src/ui/mondstadt_rpg_server.mjs');
  const dir = mkdtempSync(resolve(tmpdir(), 'p1-r15-p3-br-'));
  const server = createMondstadtRpgServer({
    dataDir: dir,
    dbPath: join(dir, 'test.sqlite'),
    safeMode: true,
  });
  const { port } = await server.start(0);
  server.__cleanupDir = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

async function checkDomAnonymity(page, realIds = []) {
  return page.evaluate(({ forbiddenTerms, forbiddenAttrPrefixes, extraIds }) => {
    const panel = document.getElementById('qr-blind-review-panel');
    if (!panel) return { ok: false, reason: 'missing #qr-blind-review-panel' };
    const text = panel.innerText || '';
    const html = panel.outerHTML || '';
    const lowerText = text.toLowerCase();
    const lowerHtml = html.toLowerCase();

    const hits = [];
    for (const term of forbiddenTerms) {
      const lt = term.toLowerCase();
      if (lowerText.includes(lt) || lowerHtml.includes(lt)) hits.push(`term:${term}`);
    }
    for (const id of extraIds) {
      if (!id || id.length < 3) continue;
      if (text.includes(id) || html.includes(id)) hits.push(`realId:${id}`);
    }

    const badAttrs = [];
    const allEls = [panel, ...panel.querySelectorAll('*')];
    for (const el of allEls) {
      for (const attr of Array.from(el.attributes || [])) {
        const name = attr.name.toLowerCase();
        if (forbiddenAttrPrefixes.some((p) => name.startsWith(p))) {
          badAttrs.push(`${el.tagName.toLowerCase()}[${attr.name}]`);
        }
      }
    }

    const cards = Array.from(panel.querySelectorAll('#qr-pair-grid .qr-card'));
    const tokens = cards.map((c) => c.getAttribute('data-blind-token') || '');
    const tokensOk = tokens.length === 2 && tokens.every((t) => /^btk_[AB]_[0-9a-f]{12}$/.test(t));

    return {
      ok: hits.length === 0 && badAttrs.length === 0 && tokensOk,
      hits,
      badAttrs,
      tokens,
      tokensOk,
      deleteBtnCount: panel.querySelectorAll('button').length
        ? Array.from(panel.querySelectorAll('button')).filter((b) => /删除|delete|remove/i.test(b.textContent || '')).length
        : 0,
    };
  }, {
    forbiddenTerms: FORBIDDEN_TEXT_TERMS,
    forbiddenAttrPrefixes: FORBIDDEN_ATTR_PREFIXES,
    extraIds: realIds,
  });
}

async function fetchJson(baseUrl, path, init) {
  const res = await fetch(`${baseUrl}${path}`, init);
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

async function runSeed(baseUrl, snapshotPath) {
  const pair0 = await fetchJson(baseUrl, '/api/quality/blind-pair?pairIndex=0');
  if (!pair0.ok || !pair0.data?.ok || !Array.isArray(pair0.data.cards) || pair0.data.cards.length < 2) {
    throw new Error(`seed blind-pair failed: ${JSON.stringify(pair0)}`);
  }
  const [cardA, cardB] = pair0.data.cards;
  const stamp = Date.now();
  const submitted = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await fetchJson(baseUrl, '/api/quality/verdict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairId: pair0.data.pairId,
        winnerToken: cardA.blindToken,
        loserToken: cardB.blindToken,
        negative: true,
        commandId: `seed_${stamp}_${i}`,
      }),
    });
    if (!r.ok || !r.data?.ok) throw new Error(`seed verdict #${i} failed: ${JSON.stringify(r)}`);
    submitted.push(r.data.verdict?.reviewId || '');
  }
  const rank = await fetchJson(baseUrl, '/api/quality/ranking');
  const neg = await fetchJson(baseUrl, '/api/quality/negative');
  const snapshot = {
    mode: 'seed',
    at: new Date().toISOString(),
    pairId: pair0.data.pairId,
    submittedReviewIds: submitted,
    ranking: rank.data?.ranking || [],
    negativeVerdictCount: neg.data?.negativeVerdictCount || 0,
    underperformingCount: (neg.data?.underperformingCandidates || []).length,
  };
  if (snapshotPath) writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2), 'utf8');
  console.log(JSON.stringify(snapshot, null, 2));
  console.log(`[PASS] seed wrote ${submitted.length} negative verdicts, negativeVerdictCount=${snapshot.negativeVerdictCount}`);
  return snapshot;
}

async function runVerify(baseUrl, snapshotPath, logPass, logFail) {
  let prev = null;
  if (snapshotPath && existsSync(snapshotPath)) {
    prev = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  }
  const { chromium } = require(PW_PATH);
  const launchOpts = { headless: true };
  if (existsSync(EDGE_PATH)) launchOpts.executablePath = EDGE_PATH;
  const browser = await chromium.launch(launchOpts);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/story-map`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#qr-blind-review-panel', { timeout: 15000 });
    await page.waitForSelector('#qr-pair-grid .qr-card, #qr-negative-list, #qr-negative-empty', { timeout: 10000 });

    const rankNow = await fetchJson(baseUrl, '/api/quality/ranking');
    const negNow = await fetchJson(baseUrl, '/api/quality/negative');
    const negItemsInDom = await page.locator('#qr-negative-list .qr-neg-item').count();

    if ((negNow.data?.negativeVerdictCount || 0) > 0 && negItemsInDom > 0) {
      logPass(
        'assertion (3) negative results persisted after restart',
        `apiNegativeCount=${negNow.data.negativeVerdictCount}, domNegativeItems=${negItemsInDom}`,
      );
    } else {
      logFail(
        'assertion (3) negative results persisted after restart',
        `apiNegativeCount=${negNow.data?.negativeVerdictCount || 0}, domNegativeItems=${negItemsInDom}`,
      );
    }

    if (prev) {
      const rankMatch = deepEqualJson(prev.ranking, rankNow.data?.ranking || []);
      if (rankMatch) {
        logPass('assertion (3) ranking matches seed snapshot after restart', `rows=${rankNow.data?.ranking?.length || 0}`);
      } else {
        logFail('assertion (3) ranking matches seed snapshot after restart', 'ranking diverged from seed snapshot');
      }
    }

    const anon = await checkDomAnonymity(page, []);
    if (anon.ok && anon.deleteBtnCount === 0) {
      logPass('assertion (1) verify DOM anonymous & zero delete buttons', `tokens=${anon.tokens.join(',')}`);
    } else {
      logFail('assertion (1) verify DOM anonymous & zero delete buttons', JSON.stringify(anon));
    }
    await ctx.close();
  } finally {
    await browser.close().catch(() => {});
  }
}

async function runAll(baseUrl, logPass, logFail) {
  const { chromium } = require(PW_PATH);
  const launchOpts = { headless: true };
  if (existsSync(EDGE_PATH)) launchOpts.executablePath = EDGE_PATH;
  const browser = await chromium.launch(launchOpts);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/story-map`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#qr-blind-review-panel', { timeout: 15000 });
    await page.waitForSelector('#qr-pair-grid .qr-card', { timeout: 15000 });

    // Collect real candidateIds from ranking API only to assert they never leak into DOM.
    const pairApi = await fetchJson(baseUrl, '/api/quality/blind-pair?pairIndex=0');
    const [cardA, cardB] = pairApi.data.cards;
    // Submit initial batch: A beats B 3 times (negative flag on B)
    for (let i = 0; i < 3; i += 1) {
      await fetchJson(baseUrl, '/api/quality/verdict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairId: pairApi.data.pairId,
          winnerToken: cardA.blindToken,
          loserToken: cardB.blindToken,
          negative: true,
          commandId: `all_a_${i}`,
        }),
      });
    }

    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#qr-pair-grid .qr-card', { timeout: 15000 });
    await page.waitForSelector('#qr-ranking-list .qr-rank-row', { timeout: 10000 });

    const r1 = await fetchJson(baseUrl, '/api/quality/ranking');
    const realIds = (r1.data?.ranking || []).map((row) => String(row.candidateId || '')).filter(Boolean);

    // Assertion (1): DOM contains zero author/model/real-id terms, zero reverse-lookup attrs, valid btk_ tokens.
    const anon = await checkDomAnonymity(page, realIds);
    if (anon.ok && anon.deleteBtnCount === 0) {
      logPass(
        'assertion (1) blind review DOM anonymous & non-reversible',
        `tokens=${anon.tokens.join(',')}, realIdsChecked=${realIds.length}, deleteBtns=0`,
      );
    } else {
      logFail('assertion (1) blind review DOM anonymous & non-reversible', JSON.stringify(anon));
    }

    // Assertion (2): Reproducibility (two API calls + two UI recompute clicks produce identical ranking).
    const r2 = await fetchJson(baseUrl, '/api/quality/ranking');
    await page.click('#qr-recompute-btn');
    await page.waitForTimeout(200);
    const uiRank1 = await page.locator('#qr-ranking-list').innerText();
    await page.click('#qr-recompute-btn');
    await page.waitForTimeout(200);
    const uiRank2 = await page.locator('#qr-ranking-list').innerText();
    if (deepEqualJson(r1.data?.ranking, r2.data?.ranking) && uiRank1 === uiRank2) {
      logPass(
        'assertion (2) ranking calculation reproducible',
        `rows=${r1.data?.ranking?.length || 0}, apiEqual=true, uiEqual=true`,
      );
    } else {
      logFail(
        'assertion (2) ranking calculation reproducible',
        `apiEqual=${deepEqualJson(r1.data?.ranking, r2.data?.ranking)}, uiEqual=${uiRank1 === uiRank2}`,
      );
    }

    // Assertion (4): Changing inputs (append opposite verdicts so B beats A repeatedly) changes ranking order.
    const beforeOrder = (r1.data?.ranking || []).map((x) => x.candidateId);
    for (let i = 0; i < 8; i += 1) {
      await fetchJson(baseUrl, '/api/quality/verdict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairId: pairApi.data.pairId,
          winnerToken: cardB.blindToken,
          loserToken: cardA.blindToken,
          negative: false,
          commandId: `all_flip_b_${i}`,
        }),
      });
    }
    const rFlipped = await fetchJson(baseUrl, '/api/quality/ranking');
    const afterOrder = (rFlipped.data?.ranking || []).map((x) => x.candidateId);
    if (!deepEqualJson(beforeOrder, afterOrder)) {
      logPass(
        'assertion (4) changing input verdicts changes ranking order',
        `before=[${beforeOrder.join(',')}] -> after=[${afterOrder.join(',')}]`,
      );
    } else {
      logFail(
        'assertion (4) changing input verdicts changes ranking order',
        `order unchanged: [${beforeOrder.join(',')}]`,
      );
    }

    // Check negative results remain visible after flipping outcomes.
    const negRes = await fetchJson(baseUrl, '/api/quality/negative');
    if ((negRes.data?.negativeVerdictCount || 0) >= 3) {
      logPass(
        'negative verdicts retained after input flip',
        `negativeVerdictCount=${negRes.data.negativeVerdictCount}`,
      );
    } else {
      logFail(
        'negative verdicts retained after input flip',
        `negativeVerdictCount=${negRes.data?.negativeVerdictCount || 0}`,
      );
    }

    await ctx.close();
  } finally {
    await browser.close().catch(() => {});
  }
}

async function main() {
  const mode = parseArg('--mode', 'all');
  const snapshotPath = parseArg('--snapshot', '');
  const { baseUrl, server } = await resolveTargetUrl(mode);
  const failures = [];
  const logPass = (label, detail = '') => console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  const logFail = (label, detail = '') => {
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${label}: ${detail}`);
  };
  try {
    if (mode === 'seed') {
      await runSeed(baseUrl, snapshotPath);
    } else if (mode === 'verify') {
      await runVerify(baseUrl, snapshotPath, logPass, logFail);
    } else if (mode === 'all') {
      await runAll(baseUrl, logPass, logFail);
    } else {
      throw new Error(`Unknown --mode: ${mode}`);
    }
  } finally {
    if (server) {
      await server.stop().catch(() => {});
      server.__cleanupDir?.();
    }
  }
  if (failures.length > 0) {
    console.error(`\nTOTAL FAILURES: ${failures.length}`);
    process.exitCode = 1;
  } else if (mode !== 'seed') {
    console.log('\nALL R15 PHASE 3 BLIND REVIEW CHECKS PASSED');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
