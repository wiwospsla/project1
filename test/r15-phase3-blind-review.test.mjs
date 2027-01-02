// test/r15-phase3-blind-review.test.mjs
// R15 Phase 3 verification: blind pair redaction, reproducible Bradley-Terry ranking,
// permanent negative-result retention across restart, structural immutability,
// and anti-fake-integration checks for all four vendored libraries.
// Line width <= 140; relative or node: imports only.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as qbr from '../src/core/quality_blind_review.mjs';
import {
  QUALITY_REVIEW_KV_KEY,
  BLIND_FORBIDDEN_FIELDS,
  createEmptyQualityReviewStore,
  readQualityReviewStore,
  collectBlindCandidates,
  createBlindPair,
  sanitizeBlindPairResponse,
  revealPairToken,
  appendVerdict,
  computeBradleyTerryRanking,
  listNegativeResults,
  getReviewHistory,
} from '../src/core/quality_blind_review.mjs';
import { handleQualityReviewRoute } from '../src/ui/routes/quality_review_routes.mjs';
import {
  updateRatings as btUpdateRatings,
  winProbability as btWinProbability,
} from '../src/core/vendor/decentralized-bradley-terry-rating/dist/index.js';
import Elo from '../src/core/vendor/arpad/index.cjs';
import glicko2Pkg from '../src/core/vendor/glicko2/glicko2.cjs';
import ss from '../src/core/vendor/simple-statistics/dist/simple-statistics.cjs';

const Glicko2 = glicko2Pkg.Glicko2 || glicko2Pkg;

function createMockKv() {
  const map = new Map();
  return {
    getKv: (key, fallback = null) => (map.has(key) ? structuredClone(map.get(key)) : fallback),
    setKv: (key, val) => { map.set(key, structuredClone(val)); },
    dump: () => structuredClone(Object.fromEntries(map.entries())),
    reloadFrom: (snapshot) => {
      const next = new Map();
      for (const [k, v] of Object.entries(snapshot)) next.set(k, structuredClone(v));
      return {
        getKv: (key, fallback = null) => (next.has(key) ? structuredClone(next.get(key)) : fallback),
        setKv: (key, val) => { next.set(key, structuredClone(val)); },
      };
    },
  };
}

function collectAllKeysAndStrings(value, keys = new Set(), strings = []) {
  if (typeof value === 'string') {
    strings.push(value);
    return { keys, strings };
  }
  if (!value || typeof value !== 'object') return { keys, strings };
  if (Array.isArray(value)) {
    for (const item of value) collectAllKeysAndStrings(item, keys, strings);
    return { keys, strings };
  }
  for (const [k, v] of Object.entries(value)) {
    keys.add(k);
    collectAllKeysAndStrings(v, keys, strings);
  }
  return { keys, strings };
}

function sampleCandidates() {
  return [
    {
      candidateId: 'work_alpha_901',
      workId: 'work_alpha_901',
      authorId: 'author_secret_alice',
      authorName: 'AliceWriter',
      style: 'subtle',
      text: '晨光穿过广场石阶，author_secret_alice 留下的一句风声在廊柱间回响。',
    },
    {
      candidateId: 'work_beta_902',
      workId: 'work_beta_902',
      authorId: 'author_secret_bob',
      authorName: 'BobWriter',
      style: 'direct',
      text: '酒馆大门推开，风雪扑面而来，桌上的旧信封仍未拆封。',
    },
    {
      candidateId: 'work_gamma_903',
      workId: 'work_gamma_903',
      authorId: 'author_secret_carol',
      authorName: 'CarolWriter',
      style: 'echo',
      text: '钟楼指针停在旧刻痕上，石墙缝隙里传来低沉的回声。',
    },
  ];
}

test('blind pair recursively excludes author/work/candidate identifiers and maps only server-side', () => {
  const candidates = sampleCandidates();
  const created = createBlindPair({ candidates, storeRaw: createEmptyQualityReviewStore(), seed: 'seed-blind-1', pairIndex: 0 });
  assert.equal(created.ok, true);
  const publicView = sanitizeBlindPairResponse(created.pair);
  const { keys, strings } = collectAllKeysAndStrings(publicView);

  for (const forbiddenKey of BLIND_FORBIDDEN_FIELDS) {
    assert.equal(keys.has(forbiddenKey), false, `forbidden key leaked: ${forbiddenKey}`);
  }
  const secretValues = [
    'work_alpha_901', 'work_beta_902', 'work_gamma_903',
    'author_secret_alice', 'author_secret_bob', 'author_secret_carol',
    'AliceWriter', 'BobWriter', 'CarolWriter',
  ];
  const joined = strings.join('\n');
  for (const secret of secretValues) {
    assert.equal(joined.includes(secret), false, `secret value leaked in blind response: ${secret}`);
  }
  assert.equal(publicView.cards.length, 2);
  assert.match(publicView.cards[0].blindToken, /^btk_A_/);
  assert.match(publicView.cards[1].blindToken, /^btk_B_/);

  const mappedA = revealPairToken(created.store, publicView.pairId, publicView.cards[0].blindToken);
  const mappedB = revealPairToken(created.store, publicView.pairId, publicView.cards[1].blindToken);
  assert.ok(mappedA && mappedB && mappedA !== mappedB);
  assert.ok(candidates.some((c) => c.candidateId === mappedA));
  assert.ok(candidates.some((c) => c.candidateId === mappedB));
});

test('Bradley-Terry ranking is deterministic/reproducible and changes when outcomes change', () => {
  const verdictsA = [
    { reviewId: 'r1', seq: 1, winnerId: 'cand_a', loserId: 'cand_b', draw: false },
    { reviewId: 'r2', seq: 2, winnerId: 'cand_a', loserId: 'cand_c', draw: false },
    { reviewId: 'r3', seq: 3, winnerId: 'cand_b', loserId: 'cand_c', draw: false },
    { reviewId: 'r4', seq: 4, winnerId: 'cand_a', loserId: 'cand_b', draw: false },
  ];
  const run1 = computeBradleyTerryRanking(verdictsA, { seed: 'repro-seed-42' });
  const run2 = computeBradleyTerryRanking(verdictsA, { seed: 'repro-seed-42' });
  assert.deepEqual(run1, run2);
  assert.equal(run1.ranking[0].candidateId, 'cand_a');
  assert.equal(run1.ranking[2].candidateId, 'cand_c');
  assert.equal(run1.engine.bradleyTerry, 'decentralized-bradley-terry-rating@1.0.2');
  assert.equal(run1.engine.elo, 'arpad@2.0.0');
  assert.equal(run1.engine.glicko2, 'glicko2@1.2.4');
  assert.equal(run1.engine.statistics, 'simple-statistics@8.0.1');

  const verdictsFlipped = [
    { reviewId: 'r1', seq: 1, winnerId: 'cand_c', loserId: 'cand_a', draw: false },
    { reviewId: 'r2', seq: 2, winnerId: 'cand_c', loserId: 'cand_b', draw: false },
    { reviewId: 'r3', seq: 3, winnerId: 'cand_b', loserId: 'cand_a', draw: false },
    { reviewId: 'r4', seq: 4, winnerId: 'cand_c', loserId: 'cand_a', draw: false },
  ];
  const runFlipped = computeBradleyTerryRanking(verdictsFlipped, { seed: 'repro-seed-42' });
  assert.notEqual(runFlipped.ranking[0].candidateId, run1.ranking[0].candidateId);
  assert.equal(runFlipped.ranking[0].candidateId, 'cand_c');
  assert.notEqual(runFlipped.ranking[0].score, run1.ranking[0].score);
});

test('negative results persist across restart and ranking recomputes identically after KV reload', () => {
  const kv = createMockKv();
  const candidates = sampleCandidates();
  let store = createEmptyQualityReviewStore();

  const pairRes = createBlindPair({ candidates, storeRaw: store, seed: 'neg-seed', pairIndex: 0 });
  store = pairRes.store;
  const tokA = pairRes.pair.cards[0].blindToken;
  const tokB = pairRes.pair.cards[1].blindToken;

  const v1 = appendVerdict(store, {
    pairId: pairRes.pair.pairId,
    winnerToken: tokA,
    loserToken: tokB,
    commandId: 'cmd_neg_1',
    negative: true,
    note: '严重跑题与语气断裂',
  }, { now: '2026-01-01T00:00:00.000Z' });
  assert.equal(v1.ok, true);
  store = v1.store;

  const v2 = appendVerdict(store, {
    pairId: pairRes.pair.pairId,
    winnerToken: tokA,
    loserToken: tokB,
    commandId: 'cmd_neg_2',
    negative: true,
    note: '重复出现事实冲突',
  }, { now: '2026-01-01T00:01:00.000Z' });
  assert.equal(v2.ok, true);
  store = v2.store;

  kv.setKv(QUALITY_REVIEW_KV_KEY, store);
  const rankingBefore = computeBradleyTerryRanking(store.verdicts, { seed: 'neg-seed' });

  // Simulate process restart with a fresh KV reader over the persisted snapshot.
  const restarted = kv.reloadFrom(kv.dump());
  const reloadedStore = readQualityReviewStore(restarted.getKv);
  const negReport = listNegativeResults(reloadedStore, { seed: 'neg-seed' });
  const history = getReviewHistory(reloadedStore);
  const rankingAfter = computeBradleyTerryRanking(reloadedStore.verdicts, { seed: 'neg-seed' });

  assert.equal(negReport.negativeVerdictCount, 2);
  assert.equal(negReport.underperformingCandidates.length, 1);
  assert.equal(negReport.underperformingCandidates[0].negativeFlagCount, 2);
  assert.equal(history.totalCount, 2);
  assert.deepEqual(rankingAfter, rankingBefore);
});

test('module exports no delete/remove APIs and duplicate commandId is idempotent', () => {
  const forbiddenExportNames = Object.keys(qbr).filter((name) => /delete|remove|purge|erase|clear/i.test(name));
  assert.deepEqual(forbiddenExportNames, []);

  const candidates = sampleCandidates();
  const pairRes = createBlindPair({ candidates, storeRaw: createEmptyQualityReviewStore(), seed: 'idem-1', pairIndex: 0 });
  const tokA = pairRes.pair.cards[0].blindToken;
  const tokB = pairRes.pair.cards[1].blindToken;

  const first = appendVerdict(pairRes.store, {
    pairId: pairRes.pair.pairId,
    winnerToken: tokA,
    loserToken: tokB,
    commandId: 'idem_cmd_001',
    note: '初次判定',
  });
  assert.equal(first.ok, true);
  assert.equal(first.replayed, false);

  const dup = appendVerdict(first.store, {
    pairId: pairRes.pair.pairId,
    winnerToken: tokA,
    loserToken: tokB,
    commandId: 'idem_cmd_001',
    note: '初次判定',
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.replayed, true);
  assert.equal(dup.store.verdicts.length, 1);

  const conflict = appendVerdict(first.store, {
    pairId: pairRes.pair.pairId,
    winnerToken: tokB,
    loserToken: tokA,
    commandId: 'idem_cmd_001',
    note: '冲突判定',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');
});

test('HTTP routes serve blind pair, accept verdict, reject DELETE, and expose ranking/history', async () => {
  const kv = createMockKv();
  kv.setKv('director_work_index', {
    w1: { workId: 'w1', authorId: 'alice_secret', title: '风花夜曲：第一幕的回响', text: '广场灯光亮起，故事缓缓展开。' },
    w2: { workId: 'w2', authorId: 'bob_secret', title: '酒馆旧信：第二幕的转折', text: '木门轻响，桌上留着一张旧地图。' },
  });

  async function callRoute(method, pathname, body = null, query = '') {
    let status = 0;
    let payload = null;
    const urlObj = new URL(`http://127.0.0.1${pathname}${query}`);
    const handled = await handleQualityReviewRoute({
      method,
      pathname,
      request: { url: urlObj.toString() },
      response: null,
      ctx: {
        getKv: kv.getKv,
        setKv: kv.setKv,
        url: urlObj,
        readBody: async () => body,
        sendJson: (_res, code, data) => { status = code; payload = data; },
      },
    });
    assert.equal(handled, true);
    return { status, payload };
  }

  const pairCall = await callRoute('GET', '/api/quality/blind-pair', null, '?pairIndex=0');
  assert.equal(pairCall.status, 200);
  const rawPairJson = JSON.stringify(pairCall.payload);
  assert.equal(rawPairJson.includes('alice_secret'), false);
  assert.equal(rawPairJson.includes('bob_secret'), false);

  const [cA, cB] = pairCall.payload.cards;
  const verdictCall = await callRoute('POST', '/api/quality/verdict', {
    pairId: pairCall.payload.pairId,
    winnerToken: cA.blindToken,
    loserToken: cB.blindToken,
    commandId: 'http_cmd_1',
    negative: true,
    note: '节奏拖沓',
  });
  assert.equal(verdictCall.status, 200);
  assert.equal(verdictCall.payload.totalVerdicts, 1);

  const rankCall = await callRoute('GET', '/api/quality/ranking');
  assert.equal(rankCall.status, 200);
  assert.equal(rankCall.payload.ranking.length, 2);

  const histCall = await callRoute('GET', '/api/quality/history', null, '?negativeOnly=1');
  assert.equal(histCall.status, 200);
  assert.equal(histCall.payload.returnedCount, 1);

  const delCall = await callRoute('DELETE', '/api/quality/history');
  assert.equal(delCall.status, 405);
  assert.equal(delCall.payload.code, 'NEGATIVE_RESULTS_IMMUTABLE');

  const collected = collectBlindCandidates({ getKv: kv.getKv });
  assert.ok(collected.length >= 2);
});

test('anti-fake-integration checks for all four vendored libraries', () => {
  // 1. decentralized-bradley-terry-rating: changing outcome flips ratings & winProbability
  const btWin = btUpdateRatings(0.5, 0.5, true, { learningRate: 0.3 });
  const btLose = btUpdateRatings(0.5, 0.5, false, { learningRate: 0.3 });
  assert.ok(btWin.ratingA > 0.5 && btWin.ratingB < 0.5);
  assert.ok(btLose.ratingA < 0.5 && btLose.ratingB > 0.5);
  assert.ok(btWinProbability(btWin.ratingA, btWin.ratingB) > 0.5);
  assert.ok(btWinProbability(btLose.ratingA, btLose.ratingB) < 0.5);

  // 2. arpad (Elo): changing outcome flips rating direction
  const elo = new Elo(32);
  const eloWin = elo.newRatingIfWon(1500, 1500);
  const eloLose = elo.newRatingIfLost(1500, 1500);
  assert.equal(eloWin, 1516);
  assert.equal(eloLose, 1484);
  assert.ok(elo.expectedScore(eloWin, eloLose) > 0.5);

  // 3. glicko2: changing match result changes rating, RD, and volatility
  const g1 = new Glicko2({ tau: 0.5, rating: 1500, rd: 200, vol: 0.06 });
  const p1 = g1.makePlayer();
  const p2 = g1.makePlayer();
  g1.updateRatings([[p1, p2, 1]]);
  const g2 = new Glicko2({ tau: 0.5, rating: 1500, rd: 200, vol: 0.06 });
  const q1 = g2.makePlayer();
  const q2 = g2.makePlayer();
  g2.updateRatings([[q1, q2, 0]]);
  assert.ok(p1.getRating() > 1500 && q1.getRating() < 1500);
  assert.ok(p1.getRd() < 200 && p1.getVol() > 0);

  // 4. simple-statistics: changing samples changes mean, median, stdDev, and IQR
  const s1 = [0.2, 0.4, 0.6, 0.8];
  const s2 = [0.1, 0.15, 0.2, 0.95];
  assert.notEqual(ss.mean(s1), ss.mean(s2));
  assert.notEqual(ss.median(s1), ss.median(s2));
  assert.notEqual(ss.sampleStandardDeviation(s1), ss.sampleStandardDeviation(s2));
  assert.notEqual(ss.interquartileRange(s1), ss.interquartileRange(s2));
});
