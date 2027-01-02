import { canViewEntry, mergeTimelineEntries } from './life.mjs';
import { EMBED_DIM, embedText } from './vector_embed.mjs';
import * as defaultOrama from './vendor/orama/index.js';

export const RRF_K = 60;
const VECTOR_SIMILARITY_FLOOR = 0.2;
const VECTOR_SEARCH_CAP = 50;

const DEFAULT_FIELDS = ['text', 'kind', 'sceneName', 'branch', 'witness', 'tagsText'];
const DEFAULT_BOOST = Object.freeze({
  text: 2,
  tagsText: 1.5,
  sceneName: 1.2,
  kind: 0.8,
  branch: 0.6,
  witness: 0.6,
});
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const MAX_LIMIT = 500;

function normalizeLimit(raw, fallback = 50) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : fallback;
}

function normalizeOffset(rawOffset, rawPage, limit) {
  const offset = Number(rawOffset);
  if (Number.isSafeInteger(offset) && offset >= 0) return offset;
  const page = Number(rawPage);
  if (Number.isSafeInteger(page) && page > 0) return (page - 1) * limit;
  return 0;
}

function entryKey(entry, idx) {
  return String(entry?.id || `mem_${entry?.lifeTick ?? entry?.tick ?? 0}_${idx}`);
}

function entryToDoc(entry, idx) {
  const tags = Array.isArray(entry?.tags) ? entry.tags : [];
  return {
    id: entryKey(entry, idx),
    text: String(entry?.text || ''),
    kind: String(entry?.kind || ''),
    sceneName: String(entry?.sceneName || ''),
    branch: String(entry?.branch || ''),
    witness: String(entry?.witness || ''),
    tagsText: tags.join(' '),
  };
}

function docHaystack(doc) {
  return `${doc.text} ${doc.kind} ${doc.sceneName} ${doc.branch} ${doc.witness} ${doc.tagsText}`.toLowerCase();
}

export function tokenizeMemoryText(rawText) {
  const input = String(rawText || '').trim().toLowerCase();
  if (!input) return [];
  const out = [];
  const seen = new Set();
  const add = (tok) => {
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    out.push(tok);
  };
  const matches = input.match(TOKEN_RE) || [];
  for (const part of matches) {
    add(part);
    if (!CJK_RE.test(part)) continue;
    let run = '';
    for (const ch of part) {
      if (CJK_RE.test(ch)) {
        run += ch;
      } else if (run) {
        addCjkNgrams(run, add);
        run = '';
      }
    }
    if (run) addCjkNgrams(run, add);
  }
  return out;
}

function addCjkNgrams(run, add) {
  add(run);
  if (run.length === 1) {
    add(run);
    return;
  }
  for (let i = 0; i < run.length; i += 1) {
    if (i + 2 <= run.length) add(run.slice(i, i + 2));
  }
}

function toEntries(actorOrEntries, preset) {
  if (Array.isArray(actorOrEntries)) return actorOrEntries;
  return mergeTimelineEntries(actorOrEntries || {}, preset);
}

function buildFallbackScores(docs, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return new Map();
  const tokens = tokenizeMemoryText(q);
  const termDf = new Map();
  const docTokens = new Map();

  for (const doc of docs) {
    const hay = docHaystack(doc);
    const toks = new Set(tokenizeMemoryText(hay));
    docTokens.set(doc.id, { hay, toks });
    for (const t of tokens) {
      if (hay.includes(t) || toks.has(t)) {
        termDf.set(t, (termDf.get(t) || 0) + 1);
      }
    }
  }

  const totalDocs = Math.max(1, docs.length);
  const scores = new Map();
  for (const doc of docs) {
    const { hay, toks } = docTokens.get(doc.id);
    const hasPhrase = hay.includes(q);
    let score = hasPhrase ? 10 : 0;
    const textLower = doc.text.toLowerCase();
    if (textLower.includes(q)) score += 6;
    for (const t of tokens) {
      const df = termDf.get(t) || 0;
      if (!df) continue;
      const inToks = toks.has(t);
      const inHay = inToks || hay.includes(t);
      if (!inHay) continue;
      const idf = Math.log(1 + (totalDocs + 1) / (df + 0.5));
      const fieldBoost = textLower.includes(t) ? 1.5 : 1;
      score += idf * fieldBoost;
    }
    if (score > 0) scores.set(doc.id, score);
  }
  return scores;
}

function resolveOramaApi(options) {
  if (options.orama === false || options.Orama === false || options.disableVector === true) {
    return null;
  }
  const candidate = options.Orama || options.orama || defaultOrama;
  if (!candidate || typeof candidate.create !== 'function') return null;
  if (typeof candidate.insertMultiple !== 'function' && typeof candidate.insert !== 'function') {
    return null;
  }
  if (typeof candidate.searchVector !== 'function') return null;
  return candidate;
}

function describeVectorError(err) {
  if (!err) return 'vector_error';
  const code = typeof err.code === 'string' && err.code ? err.code : '';
  const msg = String(err.message || err || 'vector_error').slice(0, 160);
  return code ? `${code}: ${msg}` : msg;
}

function buildVectorIndex(docs, oramaApi, embedFn, dim) {
  if (!oramaApi || !docs.length) return { vectorIndex: null, vectorError: null };
  try {
    const db = oramaApi.create({
      schema: {
        id: 'string',
        vec: `vector[${dim}]`,
      },
    });
    if (!db || typeof db.then === 'function') return { vectorIndex: null, vectorError: null };
    const vecDocs = [];
    for (let i = 0; i < docs.length; i += 1) {
      const doc = docs[i];
      let vec;
      try {
        vec = embedFn(docHaystack(doc));
      } catch (err) {
        return { vectorIndex: null, vectorError: describeVectorError(err) };
      }
      if (vec && typeof vec.then === 'function') {
        vec.catch(() => {});
        return { vectorIndex: null, vectorError: 'async_embed_in_sync_index' };
      }
      vecDocs.push({ id: doc.id, vec });
    }
    if (typeof oramaApi.insertMultiple === 'function') {
      const res = oramaApi.insertMultiple(db, vecDocs);
      if (res && typeof res.then === 'function') {
        res.catch(() => {});
        return { vectorIndex: null, vectorError: null };
      }
    } else {
      for (const vd of vecDocs) {
        const res = oramaApi.insert(db, vd);
        if (res && typeof res.then === 'function') {
          res.catch(() => {});
          return { vectorIndex: null, vectorError: null };
        }
      }
    }
    return { vectorIndex: { db, api: oramaApi, embed: embedFn, dim }, vectorError: null };
  } catch (err) {
    return { vectorIndex: null, vectorError: describeVectorError(err) };
  }
}

export function createMemoryIndex(actorOrEntries, options = {}) {
  let entries = [];
  try {
    entries = toEntries(actorOrEntries, options.preset);
  } catch {
    entries = [];
  }
  const MiniSearchCtor = typeof options.MiniSearch === 'function' ? options.MiniSearch : null;
  const rows = [];
  const docs = [];
  const byId = new Map();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || !entry.text) continue;
    const doc = entryToDoc(entry, i);
    const row = { entry, doc, order: i };
    rows.push(row);
    docs.push(doc);
    byId.set(doc.id, row);
  }

  let mini = null;
  let engine = 'fallback';
  if (MiniSearchCtor) {
    try {
      mini = new MiniSearchCtor({
        idField: 'id',
        fields: DEFAULT_FIELDS,
        storeFields: ['id'],
        tokenize: tokenizeMemoryText,
        processTerm: (term) => String(term || '').toLowerCase() || null,
        searchOptions: {
          boost: DEFAULT_BOOST,
          prefix: true,
          fuzzy: 0.2,
          combineWith: 'OR',
        },
      });
      if (docs.length) mini.addAll(docs);
      engine = 'minisearch';
    } catch {
      mini = null;
      engine = 'fallback';
    }
  }

  const embedFn = typeof options.embed === 'function' ? options.embed : embedText;
  const embedDim = Number.isSafeInteger(options.embedDim) && options.embedDim > 0
    ? options.embedDim
    : EMBED_DIM;
  let vectorIndex = null;
  let vectorError = null;
  try {
    const oramaApi = resolveOramaApi(options);
    const built = buildVectorIndex(docs, oramaApi, embedFn, embedDim);
    vectorIndex = built.vectorIndex;
    vectorError = built.vectorError;
  } catch (err) {
    vectorIndex = null;
    vectorError = describeVectorError(err);
  }
  const vectorSimilarity = typeof options.vectorSimilarity === 'number' && Number.isFinite(options.vectorSimilarity)
    ? options.vectorSimilarity
    : VECTOR_SIMILARITY_FLOOR;
  const rrfK = Number.isFinite(options.rrfK) && options.rrfK > 0 ? options.rrfK : RRF_K;
  const embedProvider = options.embedProvider && typeof options.embedProvider === 'object'
    ? {
      id: String(options.embedProvider.id || ''),
      version: String(options.embedProvider.version || ''),
      degraded: Boolean(options.embedProvider.degraded || vectorError),
      ...(options.embedProvider.reason
        ? { reason: String(options.embedProvider.reason) }
        : (vectorError ? { reason: vectorError } : {})),
    }
    : null;

  return {
    engine,
    size: rows.length,
    rows,
    docs,
    byId,
    mini,
    vectorIndex,
    vectorEngine: vectorIndex ? 'orama' : null,
    vectorError,
    vectorSimilarity,
    rrfK,
    ...(embedProvider ? { embedProvider } : {}),
  };
}

function runVectorSearch(index, qRaw, visibleById, options) {
  const vIdx = index?.vectorIndex;
  if (!vIdx || !qRaw) return { ok: false, hits: [], error: index?.vectorError || null };
  try {
    const qVec = vIdx.embed(qRaw.toLowerCase());
    if (qVec && typeof qVec.then === 'function') {
      qVec.catch(() => {});
      return { ok: false, hits: [], error: 'async_embed_in_sync_search' };
    }
    if (!Array.isArray(qVec) || qVec.length !== vIdx.dim) return { ok: false, hits: [], error: null };
    let hasNonZero = false;
    for (let i = 0; i < qVec.length; i += 1) {
      if (qVec[i] !== 0) {
        hasNonZero = true;
        break;
      }
    }
    if (!hasNonZero) return { ok: true, hits: [], error: null };
    const similarity = typeof options.vectorSimilarity === 'number' && Number.isFinite(options.vectorSimilarity)
      ? options.vectorSimilarity
      : (typeof index.vectorSimilarity === 'number' ? index.vectorSimilarity : VECTOR_SIMILARITY_FLOOR);
    const searchLimit = Math.min(Math.max(index.size, 1), VECTOR_SEARCH_CAP);
    const res = vIdx.api.searchVector(vIdx.db, {
      vector: { value: qVec, property: 'vec' },
      similarity,
      limit: searchLimit,
      includeVectors: true,
    });
    if (!res || typeof res.then === 'function' || !Array.isArray(res.hits)) {
      if (res && typeof res.then === 'function') res.catch(() => {});
      return { ok: false, hits: [], error: null };
    }
    const hits = [];
    for (const hit of res.hits) {
      if (!hit || !visibleById.has(hit.id)) continue;
      hits.push({ id: hit.id, score: Number(hit.score) || 0 });
    }
    return { ok: true, hits, error: null };
  } catch (err) {
    return { ok: false, hits: [], error: describeVectorError(err) };
  }
}

export function queryMemoryIndex(index, options = {}) {
  const viewer = options.viewer ? String(options.viewer) : 'self';
  const branch = options.branch ? String(options.branch) : '';
  const witness = options.witness ? String(options.witness) : '';
  const kind = options.kind ? String(options.kind) : '';
  const excludeKinds = Array.isArray(options.excludeKinds)
    ? new Set(options.excludeKinds.map((k) => String(k || '')).filter(Boolean))
    : null;
  const qRaw = String(options.query || options.q || '').trim();
  const qLower = qRaw.toLowerCase();
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset, options.page, limit);

  const visibleRows = index.rows.filter(({ entry }) => {
    if (!canViewEntry(entry, viewer)) return false;
    if (branch && entry.branch !== branch) return false;
    if (witness && entry.witness !== witness) return false;
    if (kind && entry.kind !== kind) return false;
    if (excludeKinds && excludeKinds.has(String(entry?.kind || ''))) return false;
    return true;
  });

  if (!qRaw) {
    const ordered = options.order === 'asc' ? visibleRows.slice() : visibleRows.slice().reverse();
    const total = ordered.length;
    const items = ordered.slice(offset, offset + limit).map(({ entry }) => entry);
    const page = Math.floor(offset / limit) + 1;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const nextOffset = offset + items.length < total ? offset + items.length : null;
    return {
      engine: index.engine,
      hybrid: false,
      routes: {
        lexical: { engine: index.engine, hits: 0 },
        vector: { engine: index.vectorEngine || null, hits: 0 },
      },
      items,
      total,
      offset,
      limit,
      page,
      totalPages,
      hasMore: nextOffset !== null,
      nextOffset,
      ...(index.embedProvider ? { embedProvider: { ...index.embedProvider } } : {}),
    };
  }

  const visibleById = new Map(visibleRows.map((row) => [row.doc.id, row]));
  const scoreMap = new Map();
  const lexicalRanked = [];

  if (index.mini) {
    const hits = index.mini.search(qRaw, {
      boost: DEFAULT_BOOST,
      prefix: true,
      fuzzy: 0.2,
      combineWith: 'OR',
    });
    for (const hit of hits) {
      if (!visibleById.has(hit.id)) continue;
      const sc = Number(hit.score) || 0;
      const prev = scoreMap.get(hit.id) || 0;
      scoreMap.set(hit.id, Math.max(prev, sc));
    }
    for (const [id, score] of scoreMap.entries()) {
      lexicalRanked.push({ id, score });
    }
    lexicalRanked.sort((a, b) => b.score - a.score);
  }

  const visibleDocs = visibleRows.map((row) => row.doc);
  const fallbackScores = buildFallbackScores(visibleDocs, qRaw);

  // Guarantee exact substring hits from queryLifeTimeline are always recalled as a subset.
  const exactIds = new Set();
  for (const row of visibleRows) {
    const hay = docHaystack(row.doc);
    const exactHit = hay.includes(qLower);
    const fbScore = fallbackScores.get(row.doc.id) || 0;
    const miniScore = scoreMap.get(row.doc.id);
    if (exactHit) exactIds.add(row.doc.id);
    if (miniScore !== undefined) {
      if (exactHit) scoreMap.set(row.doc.id, miniScore + fbScore + 5);
    } else if (exactHit || (!index.mini && fbScore > 0)) {
      scoreMap.set(row.doc.id, exactHit ? Math.max(fbScore, 1) : fbScore);
    }
  }

  const vectorRes = runVectorSearch(index, qRaw, visibleById, options);
  const vectorHits = vectorRes.ok ? vectorRes.hits : [];
  const vectorError = vectorRes.error || index?.vectorError || null;
  const lexicalEngine = index.mini ? 'minisearch' : 'fallback';
  const useHybrid = Boolean(index.mini && vectorRes.ok && options.hybrid !== false);

  const ranked = [];
  if (useHybrid) {
    const k = Number.isFinite(options.rrfK) && options.rrfK > 0
      ? options.rrfK
      : (Number.isFinite(index.rrfK) && index.rrfK > 0 ? index.rrfK : RRF_K);
    const fused = new Map();
    const lexList = [];
    for (const [id, score] of scoreMap.entries()) {
      lexList.push({ id, score, order: visibleById.get(id)?.order ?? 0 });
    }
    lexList.sort((a, b) => (b.score - a.score) || (b.order - a.order));
    for (let i = 0; i < lexList.length; i += 1) {
      const id = lexList[i].id;
      const bonus = exactIds.has(id) ? 1 / (k + 1) : 0;
      fused.set(id, (fused.get(id) || 0) + 1 / (k + i + 1) + bonus);
    }
    for (let i = 0; i < vectorHits.length; i += 1) {
      const id = vectorHits[i].id;
      fused.set(id, (fused.get(id) || 0) + 1 / (k + i + 1));
    }
    for (const [id, score] of fused.entries()) {
      const row = visibleById.get(id);
      if (row) ranked.push({ row, score });
    }
    ranked.sort((a, b) => (b.score - a.score) || (b.row.order - a.row.order));
  } else {
    for (const [id, score] of scoreMap.entries()) {
      const row = visibleById.get(id);
      if (row) ranked.push({ row, score });
    }
    ranked.sort((a, b) => (b.score - a.score) || (b.row.order - a.row.order));
  }

  const total = ranked.length;
  const pageSlice = ranked.slice(offset, offset + limit);
  const items = pageSlice.map(({ row }) => row.entry);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  return {
    engine: index.engine,
    hybrid: useHybrid,
    routes: {
      lexical: { engine: lexicalEngine, hits: index.mini ? lexicalRanked.length : scoreMap.size },
      vector: { engine: vectorRes.ok ? 'orama' : null, hits: vectorHits.length },
    },
    ...(vectorError ? { vectorError, degraded: true, reason: vectorError } : {}),
    items,
    total,
    offset,
    limit,
    page,
    totalPages,
    hasMore: nextOffset !== null,
    nextOffset,
    ...(index.embedProvider ? { embedProvider: { ...index.embedProvider } } : {}),
  };
}

export function recallMemories(actorOrEntries, options = {}) {
  const index = createMemoryIndex(actorOrEntries, options);
  return queryMemoryIndex(index, options);
}

const MAX_RECALL_BLOCK_LIMIT = 8;
const DEFAULT_RECALL_BLOCK_LIMIT = 5;
const DEFAULT_RECALL_MAX_CHARS = 600;

function normalizeBlockLimit(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_RECALL_BLOCK_LIMIT;
  return Math.min(n, MAX_RECALL_BLOCK_LIMIT);
}

function normalizeMaxChars(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_RECALL_MAX_CHARS;
  return n;
}

export function buildMemoryRecallBlock(actorOrEntries, options = {}) {
  const query = String(options.query || options.q || '').trim();
  const limit = normalizeBlockLimit(options.limit);
  const maxChars = normalizeMaxChars(options.maxChars);
  if (!query) {
    return {
      ok: true,
      engine: 'fallback',
      query: '',
      total: 0,
      matched: 0,
      usedIds: [],
      block: '',
      truncated: false,
    };
  }
  const recallOpts = {
    query,
    limit,
    viewer: options.viewer ? String(options.viewer) : 'self',
    branch: options.branch ? String(options.branch) : '',
    witness: options.witness ? String(options.witness) : '',
    kind: options.kind ? String(options.kind) : '',
    excludeKinds: Array.isArray(options.excludeKinds) ? options.excludeKinds : undefined,
    preset: options.preset,
    MiniSearch: options.MiniSearch,
  };
  const res = recallMemories(actorOrEntries, recallOpts);
  if (!res.items.length) {
    return {
      ok: true,
      engine: res.engine,
      query,
      total: 0,
      matched: 0,
      usedIds: [],
      block: '',
      truncated: false,
    };
  }
  const header = '【相关记忆】';
  const usedIds = [];
  const lines = [header];
  let len = header.length;
  let truncated = res.total > res.items.length;

  for (let i = 0; i < res.items.length; i += 1) {
    const entry = res.items[i];
    const rawText = String(entry?.text || '').replace(/\s+/g, ' ').trim();
    if (!rawText) continue;
    const id = entryKey(entry, i);
    const line = `- ${rawText}`;
    const nextLen = len + 1 + line.length;
    if (nextLen <= maxChars) {
      lines.push(line);
      usedIds.push(id);
      len = nextLen;
      continue;
    }
    truncated = true;
    if (usedIds.length === 0) {
      const budget = maxChars - header.length - 3;
      if (budget > 1) {
        const clipped = budget > 2 ? `${rawText.slice(0, budget - 1)}…` : rawText.slice(0, budget);
        lines.push(`- ${clipped}`);
        usedIds.push(id);
      }
    }
    break;
  }

  if (!usedIds.length) {
    return {
      ok: true,
      engine: res.engine,
      query,
      total: res.total,
      matched: 0,
      usedIds: [],
      block: '',
      truncated: true,
    };
  }

  return {
    ok: true,
    engine: res.engine,
    query,
    total: res.total,
    matched: res.total,
    usedIds,
    block: lines.join('\n'),
    truncated,
  };
}
