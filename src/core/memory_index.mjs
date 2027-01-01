import { canViewEntry, mergeTimelineEntries } from './life.mjs';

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

export function createMemoryIndex(actorOrEntries, options = {}) {
  const entries = toEntries(actorOrEntries, options.preset);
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

  return {
    engine,
    size: rows.length,
    rows,
    docs,
    byId,
    mini,
  };
}

export function queryMemoryIndex(index, options = {}) {
  const viewer = options.viewer ? String(options.viewer) : 'self';
  const branch = options.branch ? String(options.branch) : '';
  const witness = options.witness ? String(options.witness) : '';
  const kind = options.kind ? String(options.kind) : '';
  const qRaw = String(options.query || options.q || '').trim();
  const qLower = qRaw.toLowerCase();
  const limit = normalizeLimit(options.limit, 50);
  const offset = normalizeOffset(options.offset, options.page, limit);

  const visibleRows = index.rows.filter(({ entry }) => {
    if (!canViewEntry(entry, viewer)) return false;
    if (branch && entry.branch !== branch) return false;
    if (witness && entry.witness !== witness) return false;
    if (kind && entry.kind !== kind) return false;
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
      items,
      total,
      offset,
      limit,
      page,
      totalPages,
      hasMore: nextOffset !== null,
      nextOffset,
    };
  }

  const visibleById = new Map(visibleRows.map((row) => [row.doc.id, row]));
  const scoreMap = new Map();

  if (index.mini) {
    const hits = index.mini.search(qRaw, {
      boost: DEFAULT_BOOST,
      prefix: true,
      fuzzy: 0.2,
      combineWith: 'OR',
    });
    for (const hit of hits) {
      if (!visibleById.has(hit.id)) continue;
      const prev = scoreMap.get(hit.id) || 0;
      scoreMap.set(hit.id, Math.max(prev, Number(hit.score) || 0));
    }
  }

  const visibleDocs = visibleRows.map((row) => row.doc);
  const fallbackScores = buildFallbackScores(visibleDocs, qRaw);

  // Guarantee exact substring hits from queryLifeTimeline are always recalled as a subset.
  for (const row of visibleRows) {
    const hay = docHaystack(row.doc);
    const exactHit = hay.includes(qLower);
    const fbScore = fallbackScores.get(row.doc.id) || 0;
    const miniScore = scoreMap.get(row.doc.id);
    if (miniScore !== undefined) {
      if (exactHit) scoreMap.set(row.doc.id, miniScore + fbScore + 5);
    } else if (exactHit || (!index.mini && fbScore > 0)) {
      scoreMap.set(row.doc.id, exactHit ? Math.max(fbScore, 1) : fbScore);
    }
  }

  const ranked = [];
  for (const [id, score] of scoreMap.entries()) {
    const row = visibleById.get(id);
    if (row) ranked.push({ row, score });
  }
  ranked.sort((a, b) => (b.score - a.score) || (b.row.order - a.row.order));

  const total = ranked.length;
  const pageSlice = ranked.slice(offset, offset + limit);
  const items = pageSlice.map(({ row }) => row.entry);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  return {
    engine: index.engine,
    items,
    total,
    offset,
    limit,
    page,
    totalPages,
    hasMore: nextOffset !== null,
    nextOffset,
  };
}

export function recallMemories(actorOrEntries, options = {}) {
  const index = createMemoryIndex(actorOrEntries, options);
  return queryMemoryIndex(index, options);
}
