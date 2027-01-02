// src/core/quality_blind_review.mjs
// R15 Phase 3: Quality blind review (pairwise blind evaluation, deterministic Bradley-Terry ranking,
// Elo + Glicko-2 cross-checks, simple-statistics confidence intervals, append-only negative-result retention).
// Reuses author_preference.mjs helpers and story_process.mjs public projection.
// Zero delete/remove APIs. Max 140 cols; relative or node: imports only.

import {
  INITIAL_RATING as BT_INITIAL_RATING,
  DEFAULT_LEARNING_RATE as BT_DEFAULT_LR,
  updateRatings as btUpdateRatings,
  winProbability as btWinProbability,
} from './vendor/decentralized-bradley-terry-rating/dist/index.js';
import Elo from './vendor/arpad/index.cjs';
import glicko2Pkg from './vendor/glicko2/glicko2.cjs';
import ss from './vendor/simple-statistics/dist/simple-statistics.cjs';
import { sha256Hex, canonicalJson } from './author_preference.mjs';
import { projectStoryForObserver, createStoryProcessState } from './story_process.mjs';

const Glicko2 = glicko2Pkg.Glicko2 || glicko2Pkg;

export const QUALITY_REVIEW_KV_KEY = 'quality_blind_review_v1';
export const QUALITY_REVIEW_SCHEMA = 'p1.quality_blind_review.v1';
export const DEFAULT_BT_SEED = 'r15-phase3-bt-v1';
export const DEFAULT_BT_EPOCHS = 24;
export const DEFAULT_BT_LEARNING_RATE = BT_DEFAULT_LR;
export const DEFAULT_NEGATIVE_LOSS_THRESHOLD = 2;
export const DEFAULT_NEGATIVE_WINRATE_THRESHOLD = 0.4;

export const BLIND_FORBIDDEN_FIELDS = Object.freeze([
  'author', 'authorId', 'authorName', 'creator', 'creatorId',
  'actorId', 'actorName', 'owner', 'ownerId', 'workId',
  'candidateId', 'sourceId', 'userId', 'raterId', 'sealedMapping',
  'style', 'originWorkId', 'preset', 'companion', 'knowers',
]);

function safeText(value, max = 320) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function deterministicHashInt(seedText) {
  const hex = sha256Hex(String(seedText || DEFAULT_BT_SEED));
  return parseInt(hex.slice(0, 8), 16) >>> 0;
}

function makeBlindToken(pairId, slotLabel, candidateId, seed) {
  const digest = sha256Hex({ pairId, slotLabel, candidateId, seed }).slice(0, 12);
  return `btk_${slotLabel}_${digest}`;
}

export function createEmptyQualityReviewStore() {
  return {
    schema: QUALITY_REVIEW_SCHEMA,
    rev: 0,
    pairs: [],
    sealedMaps: {},
    verdicts: [],
    receipts: {},
    negativeRetentionPolicy: 'append_only_never_delete',
  };
}

export function ensureQualityReviewStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyQualityReviewStore();
  }
  const pairs = Array.isArray(raw.pairs) ? raw.pairs.map((p) => ({ ...p })) : [];
  const sealedMaps = raw.sealedMaps && typeof raw.sealedMaps === 'object' && !Array.isArray(raw.sealedMaps)
    ? structuredClone(raw.sealedMaps)
    : {};
  const verdicts = Array.isArray(raw.verdicts) ? raw.verdicts.map((v) => ({ ...v })) : [];
  const receipts = raw.receipts && typeof raw.receipts === 'object' && !Array.isArray(raw.receipts)
    ? structuredClone(raw.receipts)
    : {};
  return {
    schema: QUALITY_REVIEW_SCHEMA,
    rev: Number.isSafeInteger(Number(raw.rev)) ? Number(raw.rev) : 0,
    pairs,
    sealedMaps,
    verdicts,
    receipts,
    negativeRetentionPolicy: 'append_only_never_delete',
  };
}

export function readQualityReviewStore(getKv) {
  if (typeof getKv !== 'function') return createEmptyQualityReviewStore();
  return ensureQualityReviewStore(getKv(QUALITY_REVIEW_KV_KEY, null));
}

function normalizeCandidateItem(raw, idx) {
  if (!raw || typeof raw !== 'object') return null;
  const candidateId = safeText(raw.candidateId || raw.workId || raw.id || `cand_${idx + 1}`, 96);
  const text = safeText(raw.text || raw.summary || raw.fact || raw.label || '', 600);
  if (!candidateId || !text) return null;
  return {
    candidateId,
    text,
    excerptHash: sha256Hex(text).slice(0, 16),
    charCount: text.length,
    tag: safeText(raw.tag || raw.kind || 'story_scene', 48),
    internalMeta: {
      authorId: safeText(raw.authorId || raw.actorId || raw.ownerId || '', 96),
      workId: safeText(raw.workId || raw.id || '', 96),
      authorName: safeText(raw.authorName || raw.companion || '', 64),
      style: safeText(raw.style || '', 32),
    },
  };
}

export function collectBlindCandidates({ getKv, rp = null, extraCandidates = [] } = {}) {
  const out = [];
  const seen = new Set();
  const push = (item, idx) => {
    const norm = normalizeCandidateItem(item, idx);
    if (!norm || seen.has(norm.candidateId)) return;
    seen.add(norm.candidateId);
    out.push(norm);
  };

  if (Array.isArray(extraCandidates)) {
    extraCandidates.forEach((c, idx) => push(c, idx));
  }

  if (typeof getKv === 'function') {
    const works = getKv('director_work_index', null);
    if (works && typeof works === 'object') {
      Object.values(works).forEach((w, idx) => {
        if (!w || typeof w !== 'object') return;
        const text = safeText(w.text || w.summary || w.title || '', 600);
        if (!text) return;
        push({
          candidateId: w.workId || `work_${idx + 1}`,
          workId: w.workId || '',
          authorId: w.authorId || w.actorId || w.ownerId || '',
          authorName: w.authorName || '',
          text,
          kind: 'director_work',
        }, out.length);
      });
    }

    const pref = getKv('author_preferences_v1', null);
    if (pref && Array.isArray(pref.blindPairs)) {
      for (const pair of pref.blindPairs) {
        if (!pair || !pair.slots) continue;
        for (const side of ['left', 'right']) {
          const slot = pair.slots[side];
          const meta = pair.sealedMapping?.[side];
          if (!slot || !slot.text) continue;
          push({
            candidateId: slot.candidateId || `${pair.pairId}_${side}`,
            workId: pair.workId || '',
            authorId: pair.actorId || '',
            style: meta?.style || '',
            text: slot.text,
            kind: 'style_draft',
          }, out.length);
        }
      }
    }

    const preset = rp?.preset || 'windblume';
    const sp = getKv('story_process_state', null) || createStoryProcessState(preset);
    const pub = projectStoryForObserver(sp, { observer: 'player' });
    const fabula = Array.isArray(pub?.fabula) ? pub.fabula : [];
    fabula.forEach((f, idx) => {
      if (!f || !f.fact) return;
      push({
        candidateId: `fab_${safeText(f.id || idx + 1, 64)}`,
        authorId: safeText(rp?.companion || 'narrator', 64),
        workId: `scene_${safeText(rp?.scene || preset, 64)}`,
        text: f.fact,
        kind: 'story_fact',
      }, out.length);
    });

    if (out.length < 2 && Array.isArray(sp?.fabula)) {
      sp.fabula.forEach((f, idx) => {
        if (!f || !f.fact) return;
        push({
          candidateId: `fab_${safeText(f.id || idx + 1, 64)}`,
          authorId: safeText(rp?.companion || 'narrator', 64),
          workId: `scene_${safeText(rp?.scene || preset, 64)}`,
          text: f.fact,
          kind: 'story_fact',
        }, out.length);
      });
    }
  }

  return out;
}

function scrubPublicCardText(text, internalMeta) {
  let clean = safeText(text, 600);
  const secrets = [
    internalMeta?.authorId,
    internalMeta?.authorName,
    internalMeta?.workId,
  ].filter((s) => typeof s === 'string' && s.length >= 2);
  for (const s of secrets) {
    clean = clean.split(s).join('[redacted]');
  }
  return clean;
}

export function createBlindPair({
  candidates = [],
  storeRaw = null,
  seed = DEFAULT_BT_SEED,
  pairIndex = null,
} = {}) {
  const store = ensureQualityReviewStore(storeRaw);
  const pool = candidates
    .map((c, idx) => normalizeCandidateItem(c, idx))
    .filter(Boolean)
    .sort((a, b) => a.candidateId.localeCompare(b.candidateId));

  if (pool.length < 2) {
    return { ok: false, code: 'INSUFFICIENT_CANDIDATES', count: pool.length };
  }

  const idxBase = Number.isSafeInteger(pairIndex) ? Math.abs(pairIndex) : store.pairs.length;
  const h = deterministicHashInt(`${seed}:pair:${idxBase}:${pool.map((p) => p.candidateId).join('|')}`);
  const firstIdx = h % pool.length;
  const step = 1 + ((h >>> 8) % (pool.length - 1));
  const secondIdx = (firstIdx + step) % pool.length;
  const swap = ((h >>> 16) & 1) === 1;
  const chosenA = swap ? pool[secondIdx] : pool[firstIdx];
  const chosenB = swap ? pool[firstIdx] : pool[secondIdx];

  const pairId = `qpair_${sha256Hex({
    seed,
    idxBase,
    a: chosenA.candidateId,
    b: chosenB.candidateId,
  }).slice(0, 14)}`;

  const tokenA = makeBlindToken(pairId, 'A', chosenA.candidateId, seed);
  const tokenB = makeBlindToken(pairId, 'B', chosenB.candidateId, seed);

  const publicPair = {
    schema: QUALITY_REVIEW_SCHEMA,
    pairId,
    blinded: true,
    orderSeedHash: sha256Hex(`${seed}:${idxBase}`).slice(0, 12),
    cards: [
      {
        blindToken: tokenA,
        slot: 'A',
        text: scrubPublicCardText(chosenA.text, chosenA.internalMeta),
        charCount: chosenA.charCount,
        excerptHash: chosenA.excerptHash,
      },
      {
        blindToken: tokenB,
        slot: 'B',
        text: scrubPublicCardText(chosenB.text, chosenB.internalMeta),
        charCount: chosenB.charCount,
        excerptHash: chosenB.excerptHash,
      },
    ],
    notice: '盲评卡片已隐藏作者、角色、作品与风格标识；仅在服务端保留 token 到候选条目的映射。',
  };

  const sealedMap = {
    pairId,
    swapped: swap,
    tokens: {
      [tokenA]: chosenA.candidateId,
      [tokenB]: chosenB.candidateId,
    },
    candidateIds: [chosenA.candidateId, chosenB.candidateId].sort(),
  };

  const nextStore = ensureQualityReviewStore(store);
  if (!nextStore.sealedMaps[pairId]) {
    nextStore.sealedMaps[pairId] = sealedMap;
    nextStore.pairs.push(publicPair);
    nextStore.rev += 1;
  }

  return {
    ok: true,
    pair: structuredClone(publicPair),
    store: nextStore,
    reused: Boolean(store.sealedMaps[pairId]),
  };
}

export function sanitizeBlindPairResponse(pair) {
  if (!pair || typeof pair !== 'object') return null;
  const cards = Array.isArray(pair.cards)
    ? pair.cards.map((c) => ({
      blindToken: String(c.blindToken || ''),
      slot: String(c.slot || ''),
      text: String(c.text || ''),
      charCount: Number(c.charCount) || 0,
      excerptHash: String(c.excerptHash || ''),
    }))
    : [];
  return {
    schema: QUALITY_REVIEW_SCHEMA,
    pairId: String(pair.pairId || ''),
    blinded: true,
    orderSeedHash: String(pair.orderSeedHash || ''),
    cards,
    notice: String(pair.notice || '盲评卡片已隐藏作者与作品标识。'),
  };
}

export function revealPairToken(storeRaw, pairId, blindToken) {
  const store = ensureQualityReviewStore(storeRaw);
  const sealed = store.sealedMaps[safeText(pairId, 96)];
  if (!sealed || !sealed.tokens) return null;
  return sealed.tokens[safeText(blindToken, 96)] || null;
}

export function appendVerdict(storeRaw, payload = {}, { now = null } = {}) {
  const store = ensureQualityReviewStore(storeRaw);
  const pairId = safeText(payload.pairId, 96);
  const winnerToken = safeText(payload.winnerToken, 96);
  const loserToken = safeText(payload.loserToken, 96);
  const commandId = safeText(payload.commandId, 96);
  const raterId = safeText(payload.raterId || 'anonymous', 64) || 'anonymous';
  const note = safeText(payload.note || '', 240);
  const severity = safeText(payload.severity || (payload.negative === true ? 'negative' : 'normal'), 32) || 'normal';
  const isNegativeFlag = payload.negative === true || severity === 'negative' || severity === 'rejected';
  const draw = payload.draw === true;

  if (!pairId || !winnerToken || !loserToken || winnerToken === loserToken) {
    return { ok: false, status: 400, code: 'INVALID_VERDICT_PAIR' };
  }
  if (commandId && !/^[a-zA-Z0-9_.:-]{1,96}$/.test(commandId)) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND_ID' };
  }

  const fingerprint = sha256Hex(canonicalJson({
    pairId,
    winnerToken,
    loserToken,
    draw,
    negative: isNegativeFlag,
    severity,
    note,
  }));

  if (commandId && store.receipts[commandId]) {
    const existing = store.receipts[commandId];
    if (existing.fingerprint !== fingerprint) {
      return { ok: false, status: 409, code: 'COMMAND_CONFLICT', commandId };
    }
    const found = store.verdicts.find((v) => v.reviewId === existing.reviewId) || null;
    return { ok: true, replayed: true, verdict: found, store };
  }

  const sealed = store.sealedMaps[pairId];
  if (!sealed || !sealed.tokens) {
    return { ok: false, status: 404, code: 'PAIR_NOT_FOUND' };
  }
  const winnerId = sealed.tokens[winnerToken];
  const loserId = sealed.tokens[loserToken];
  if (!winnerId || !loserId || winnerId === loserId) {
    return { ok: false, status: 400, code: 'INVALID_BLIND_TOKEN' };
  }

  const seq = store.verdicts.length + 1;
  const reviewId = `qrev_${String(seq).padStart(5, '0')}_${sha256Hex({
    seq,
    pairId,
    winnerId,
    loserId,
    commandId,
  }).slice(0, 10)}`;
  const at = typeof now === 'string' && now.trim()
    ? now.trim()
    : (typeof payload.at === 'string' && payload.at.trim() ? payload.at.trim() : new Date().toISOString());

  const verdict = {
    reviewId,
    seq,
    pairId,
    winnerToken,
    loserToken,
    winnerId,
    loserId,
    draw,
    negative: isNegativeFlag,
    severity: isNegativeFlag ? 'negative' : severity,
    raterId,
    note,
    commandId: commandId || null,
    at,
    immutable: true,
  };

  const nextStore = ensureQualityReviewStore(store);
  nextStore.verdicts.push(verdict);
  if (commandId) {
    nextStore.receipts[commandId] = { reviewId, fingerprint, seq };
  }
  nextStore.rev += 1;
  return { ok: true, replayed: false, verdict, store: nextStore };
}

function deterministicOrderVerdicts(verdicts, seed) {
  return verdicts
    .filter((v) => v && v.winnerId && v.loserId && v.winnerId !== v.loserId)
    .slice()
    .sort((a, b) => {
      const ka = `${a.seq || 0}:${a.reviewId || ''}:${a.winnerId}:${a.loserId}`;
      const kb = `${b.seq || 0}:${b.reviewId || ''}:${b.winnerId}:${b.loserId}`;
      const ha = deterministicHashInt(`${seed}:${ka}`);
      const hb = deterministicHashInt(`${seed}:${kb}`);
      return (ha - hb) || ka.localeCompare(kb);
    });
}

function collectParticipants(verdicts) {
  const set = new Set();
  for (const v of verdicts) {
    if (v?.winnerId) set.add(String(v.winnerId));
    if (v?.loserId) set.add(String(v.loserId));
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function computeBradleyTerryRanking(verdictsRaw = [], {
  seed = DEFAULT_BT_SEED,
  epochs = DEFAULT_BT_EPOCHS,
  learningRate = DEFAULT_BT_LEARNING_RATE,
  tolerance = 1e-6,
  eloKFactor = 32,
  eloInitial = 1500,
  glickoSettings = { tau: 0.5, rating: 1500, rd: 200, vol: 0.06 },
} = {}) {
  const verdicts = Array.isArray(verdictsRaw)
    ? verdictsRaw.filter((v) => v && v.winnerId && v.loserId && v.winnerId !== v.loserId)
    : [];
  const participants = collectParticipants(verdicts);
  if (participants.length === 0) {
    return {
      ranking: [],
      iterations: 0,
      converged: true,
      seed,
      engine: {
        bradleyTerry: 'decentralized-bradley-terry-rating@1.0.2',
        elo: 'arpad@2.0.0',
        glicko2: 'glicko2@1.2.4',
        statistics: 'simple-statistics@8.0.1',
      },
      summaryStats: {
        matchCount: 0,
        participantCount: 0,
        meanScore: 0,
        stdDevScore: 0,
        medianScore: 0,
        meanElo: 0,
      },
    };
  }

  const btRatings = new Map();
  const eloRatings = new Map();
  const wins = new Map();
  const losses = new Map();
  const draws = new Map();
  const negativeFlags = new Map();
  const elo = new Elo(eloKFactor);
  const glicko = new Glicko2(glickoSettings);
  const glickoPlayers = new Map();

  for (const id of participants) {
    btRatings.set(id, BT_INITIAL_RATING);
    eloRatings.set(id, eloInitial);
    wins.set(id, 0);
    losses.set(id, 0);
    draws.set(id, 0);
    negativeFlags.set(id, 0);
    glickoPlayers.set(id, glicko.makePlayer());
  }

  const ordered = deterministicOrderVerdicts(verdicts, seed);
  const glickoMatches = [];
  for (const v of ordered) {
    const w = String(v.winnerId);
    const l = String(v.loserId);
    if (v.draw === true) {
      draws.set(w, draws.get(w) + 1);
      draws.set(l, draws.get(l) + 1);
      const rw = eloRatings.get(w);
      const rl = eloRatings.get(l);
      eloRatings.set(w, elo.newRatingIfTied(rw, rl));
      eloRatings.set(l, elo.newRatingIfTied(rl, rw));
      glickoMatches.push([glickoPlayers.get(w), glickoPlayers.get(l), 0.5]);
    } else {
      wins.set(w, wins.get(w) + 1);
      losses.set(l, losses.get(l) + 1);
      if (v.negative === true || v.severity === 'negative' || v.severity === 'rejected') {
        negativeFlags.set(l, negativeFlags.get(l) + 1);
      }
      const rw = eloRatings.get(w);
      const rl = eloRatings.get(l);
      eloRatings.set(w, elo.newRatingIfWon(rw, rl));
      eloRatings.set(l, elo.newRatingIfLost(rl, rw));
      glickoMatches.push([glickoPlayers.get(w), glickoPlayers.get(l), 1]);
    }
  }
  glicko.updateRatings(glickoMatches);

  let iterations = 0;
  let converged = false;
  const maxEpochs = Math.max(1, Math.min(200, Math.floor(Number(epochs) || DEFAULT_BT_EPOCHS)));
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    iterations += 1;
    const stepLr = learningRate / (1 + epoch * 0.12);
    let maxDelta = 0;
    for (const v of ordered) {
      if (v.draw === true) continue;
      const w = String(v.winnerId);
      const l = String(v.loserId);
      const beforeW = btRatings.get(w);
      const beforeL = btRatings.get(l);
      const updated = btUpdateRatings(beforeW, beforeL, true, { learningRate: stepLr });
      btRatings.set(w, updated.ratingA);
      btRatings.set(l, updated.ratingB);
      maxDelta = Math.max(maxDelta, Math.abs(updated.ratingA - beforeW), Math.abs(updated.ratingB - beforeL));
    }
    if (maxDelta < tolerance) {
      converged = true;
      break;
    }
  }

  const btScoreList = participants.map((id) => btRatings.get(id));
  const eloScoreList = participants.map((id) => eloRatings.get(id));
  const meanScore = ss.mean(btScoreList);
  const stdDevScore = btScoreList.length > 1 ? ss.sampleStandardDeviation(btScoreList) : 0;
  const medianScore = ss.median(btScoreList);
  const meanElo = ss.mean(eloScoreList);

  const ranking = participants.map((id) => {
    const score = btRatings.get(id);
    const w = wins.get(id);
    const l = losses.get(id);
    const d = draws.get(id);
    const total = w + l + d;
    const winRate = total > 0 ? (w + d * 0.5) / total : 0.5;
    const strength = score / Math.max(1e-12, 1 - score);
    const gp = glickoPlayers.get(id);
    const glickoRating = gp.getRating();
    const glickoRd = gp.getRd();
    const glickoVol = gp.getVol();
    const ciHalf = total > 0 ? 1.96 * Math.sqrt((winRate * (1 - winRate) + 0.01) / total) : 0.5;
    const expectedVsNeutral = btWinProbability(score, BT_INITIAL_RATING);
    const eloExpectedVsMean = elo.expectedScore(eloRatings.get(id), meanElo);
    return {
      candidateId: id,
      score: Number(score.toFixed(6)),
      btStrength: Number(strength.toFixed(6)),
      expectedVsNeutral: Number(expectedVsNeutral.toFixed(6)),
      eloRating: eloRatings.get(id),
      eloExpectedVsMean: Number(eloExpectedVsMean.toFixed(6)),
      glickoRating: Number(glickoRating.toFixed(4)),
      glickoRd: Number(glickoRd.toFixed(4)),
      glickoVol: Number(glickoVol.toFixed(6)),
      wins: w,
      losses: l,
      draws: d,
      matches: total,
      winRate: Number(winRate.toFixed(6)),
      winRateCi95: [
        Number(Math.max(0, winRate - ciHalf).toFixed(4)),
        Number(Math.min(1, winRate + ciHalf).toFixed(4)),
      ],
      negativeFlagCount: negativeFlags.get(id),
    };
  });

  // Deterministic tie-break: BT score desc, wins desc, losses asc, candidateId asc.
  ranking.sort((a, b) => (
    (b.score - a.score)
    || (b.wins - a.wins)
    || (a.losses - b.losses)
    || a.candidateId.localeCompare(b.candidateId)
  ));
  ranking.forEach((row, idx) => { row.rank = idx + 1; });

  return {
    ranking,
    iterations,
    converged,
    seed,
    verdictCount: ordered.length,
    engine: {
      bradleyTerry: 'decentralized-bradley-terry-rating@1.0.2',
      elo: 'arpad@2.0.0',
      glicko2: 'glicko2@1.2.4',
      statistics: 'simple-statistics@8.0.1',
    },
    summaryStats: {
      matchCount: ordered.length,
      participantCount: participants.length,
      meanScore: Number(meanScore.toFixed(6)),
      stdDevScore: Number(stdDevScore.toFixed(6)),
      medianScore: Number(medianScore.toFixed(6)),
      meanElo: Number(meanElo.toFixed(4)),
      scoreInterquartileRange: Number(ss.interquartileRange(btScoreList).toFixed(6)),
    },
  };
}

export function listNegativeResults(storeRaw, {
  lossThreshold = DEFAULT_NEGATIVE_LOSS_THRESHOLD,
  winRateThreshold = DEFAULT_NEGATIVE_WINRATE_THRESHOLD,
  seed = DEFAULT_BT_SEED,
} = {}) {
  const store = ensureQualityReviewStore(storeRaw);
  const rankRes = computeBradleyTerryRanking(store.verdicts, { seed });
  const negativeVerdicts = store.verdicts.filter((v) => (
    v && (v.negative === true || v.severity === 'negative' || v.severity === 'rejected')
  ));
  const underperformingCandidates = rankRes.ranking.filter((row) => (
    row.negativeFlagCount > 0
    || (row.losses >= lossThreshold && row.winRate <= winRateThreshold)
  ));
  return {
    policy: 'append_only_never_delete',
    totalVerdicts: store.verdicts.length,
    negativeVerdictCount: negativeVerdicts.length,
    negativeVerdicts: negativeVerdicts.map((v) => ({ ...v })),
    underperformingCandidates,
    rankingSummary: rankRes.summaryStats,
  };
}

export function getReviewHistory(storeRaw, { includeNegativeOnly = false } = {}) {
  const store = ensureQualityReviewStore(storeRaw);
  const verdicts = includeNegativeOnly
    ? store.verdicts.filter((v) => v && (v.negative === true || v.severity === 'negative' || v.severity === 'rejected'))
    : store.verdicts;
  return {
    schema: QUALITY_REVIEW_SCHEMA,
    rev: store.rev,
    negativeRetentionPolicy: 'append_only_never_delete',
    totalCount: store.verdicts.length,
    returnedCount: verdicts.length,
    verdicts: verdicts.map((v) => ({ ...v })),
    negativeResults: listNegativeResults(store),
  };
}
