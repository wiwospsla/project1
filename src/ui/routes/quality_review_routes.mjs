// src/ui/routes/quality_review_routes.mjs
// R15 Phase 3: HTTP routes for blind pairwise quality review, Bradley-Terry ranking, and append-only history.
// Uses server ctx.getKv / ctx.setKv with dedicated key quality_blind_review_v1 (outside story stream whitelist).
// Line width <= 140; relative or node: imports only.

import {
  QUALITY_REVIEW_KV_KEY,
  DEFAULT_BT_SEED,
  readQualityReviewStore,
  collectBlindCandidates,
  createBlindPair,
  sanitizeBlindPairResponse,
  appendVerdict,
  computeBradleyTerryRanking,
  getReviewHistory,
  listNegativeResults,
} from '../../core/quality_blind_review.mjs';

function parseSearchParams(request, urlObj) {
  if (urlObj && urlObj.searchParams) return urlObj.searchParams;
  try {
    return new URL(String(request?.url || ''), 'http://127.0.0.1').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

export async function handleQualityReviewRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/quality')) return false;
  const { getKv, setKv, sendJson, readBody, url } = ctx;
  const params = parseSearchParams(request, url);
  const store = readQualityReviewStore(getKv);

  if (method === 'GET' && pathname === '/api/quality/blind-pair') {
    const seed = params.get('seed') || DEFAULT_BT_SEED;
    const rawIdx = params.get('pairIndex');
    const pairIndex = rawIdx !== null && rawIdx !== '' && Number.isFinite(Number(rawIdx))
      ? Math.floor(Number(rawIdx))
      : null;
    const rp = typeof getKv === 'function' ? getKv('rp_mainline_state', null) : null;
    const candidates = collectBlindCandidates({ getKv, rp });
    const created = createBlindPair({ candidates, storeRaw: store, seed, pairIndex });
    if (!created.ok) {
      sendJson(response, 409, { ok: false, code: created.code, count: created.count });
      return true;
    }
    if (!created.reused) {
      setKv(QUALITY_REVIEW_KV_KEY, created.store);
    }
    sendJson(response, 200, {
      ok: true,
      ...sanitizeBlindPairResponse(created.pair),
      reused: created.reused,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/quality/verdict') {
    const body = (await readBody(request, true)) || {};
    const applied = appendVerdict(store, body);
    if (!applied.ok) {
      sendJson(response, applied.status || 400, {
        ok: false,
        code: applied.code,
        ...(applied.commandId ? { commandId: applied.commandId } : {}),
      });
      return true;
    }
    if (!applied.replayed) {
      setKv(QUALITY_REVIEW_KV_KEY, applied.store);
    }
    const ranking = computeBradleyTerryRanking(applied.store.verdicts, {
      seed: body.seed || DEFAULT_BT_SEED,
    });
    sendJson(response, 200, {
      ok: true,
      replayed: applied.replayed,
      verdict: applied.verdict,
      totalVerdicts: applied.store.verdicts.length,
      negativeRetentionPolicy: 'append_only_never_delete',
      ranking: ranking.ranking,
      engine: ranking.engine,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/quality/ranking') {
    const seed = params.get('seed') || DEFAULT_BT_SEED;
    const epochsRaw = params.get('epochs');
    const epochs = epochsRaw && Number.isFinite(Number(epochsRaw)) ? Number(epochsRaw) : undefined;
    const result = computeBradleyTerryRanking(store.verdicts, { seed, epochs });
    sendJson(response, 200, {
      ok: true,
      ...result,
      negativeRetentionPolicy: 'append_only_never_delete',
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/quality/history') {
    const negativeOnly = params.get('negativeOnly') === '1' || params.get('negativeOnly') === 'true';
    const history = getReviewHistory(store, { includeNegativeOnly: negativeOnly });
    sendJson(response, 200, {
      ok: true,
      ...history,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/quality/negative') {
    const seed = params.get('seed') || DEFAULT_BT_SEED;
    const report = listNegativeResults(store, { seed });
    sendJson(response, 200, { ok: true, ...report });
    return true;
  }

  if (method === 'DELETE') {
    sendJson(response, 405, {
      ok: false,
      code: 'NEGATIVE_RESULTS_IMMUTABLE',
      policy: 'append_only_never_delete',
    });
    return true;
  }

  sendJson(response, 404, { ok: false, code: 'NOT_FOUND' });
  return true;
}
