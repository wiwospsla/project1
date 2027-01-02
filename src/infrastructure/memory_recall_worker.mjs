// Worker thread entry for off-main-thread memory recall indexing and scoring.
// Builds and caches MiniSearch lexical + Orama vector indexes inside the worker (bounded LRU),
// optionally invoking the worker-backed local ONNX embedder within a shared deadline.
// Keeps all heavy index building and scoring off the main Node.js event loop.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parentPort } from 'node:worker_threads';
import { isShardHeader, joinShards, shardKeyFor } from '../core/kv_shard.mjs';
import { canViewEntry, lifeWorld, mergeTimelineEntries } from '../core/life.mjs';
import { createMemoryIndex, queryMemoryIndex } from '../core/memory_index.mjs';
import { createRpWorldState } from '../core/rp_engine.mjs';
import { createEmptyStudioState } from '../core/unified_studio_store.mjs';
import {
  embedWithProvider,
  embedWithProviderAsync,
  resolveModelProviders,
} from '../core/model_providers.mjs';
import {
  createLocalEmbedder,
  isLocalEmbedderAvailable,
  resetLocalEmbedderCache,
} from './local_embedder_node.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const MINISEARCH_VENDOR_PATH = resolve(MODULE_DIR, '../ui/static/vendor/minisearch/minisearch.min.js');
const DEFAULT_INDEX_CACHE_LIMIT = 8;
const DEFAULT_DB_SNAPSHOT_CACHE_LIMIT = 2;
export const DEFAULT_MEMORY_RECALL_MAX_ENTRIES = 6000;
const MAX_ALLOWED_RECALL_ENTRIES = 50000;
const MAX_EMBED_CANDIDATES_CAP = 28;

function resolveMaxEntries(raw) {
  const candidate = raw !== undefined ? raw : process.env.P1_MEMORY_RECALL_MAX_ENTRIES;
  const n = Number(candidate);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_MEMORY_RECALL_MAX_ENTRIES;
  return Math.min(n, MAX_ALLOWED_RECALL_ENTRIES);
}

function resolveMaxEmbedCandidates(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return MAX_EMBED_CANDIDATES_CAP;
  return Math.min(n, MAX_EMBED_CANDIDATES_CAP);
}

function truncateRecentEntries(entries, maxEntries) {
  const list = Array.isArray(entries) ? entries : [];
  const totalAvailable = list.length;
  if (totalAvailable <= maxEntries) {
    return {
      entries: list,
      indexedEntries: totalAvailable,
      totalEntries: totalAvailable,
      truncated: false,
    };
  }
  const sliced = list.slice(totalAvailable - maxEntries);
  return {
    entries: sliced,
    indexedEntries: sliced.length,
    totalEntries: totalAvailable,
    truncated: true,
  };
}

let cachedMiniSearchCtor = null;
let cachedEmbedder = null;
let cachedEmbedderKey = '';

// Bounded LRU caches (key -> index / db snapshot).
const lexicalIndexCache = new Map();
const vectorIndexCache = new Map();
const dbSnapshotCache = new Map();
const cacheStats = {
  lexicalBuilds: 0,
  lexicalHits: 0,
  vectorBuilds: 0,
  vectorHits: 0,
  evictions: 0,
  dbLoads: 0,
  dbSnapshotHits: 0,
};

function makeError(code, message) {
  return {
    code: String(code || 'MEMORY_RECALL_ERROR'),
    message: String(message || code || 'memory_recall_error'),
  };
}

function readKvRowRaw(selectKv, key) {
  const row = selectKv.get(key);
  return row && typeof row.value === 'string' ? row.value : null;
}

function parseKvFromStmt(selectKv, key, fallback) {
  const raw = readKvRowRaw(selectKv, key);
  if (raw === null) return fallback;
  const parsed = JSON.parse(raw);
  if (!isShardHeader(parsed)) return parsed;
  const chunks = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const partRaw = readKvRowRaw(selectKv, shardKeyFor(key, i));
    if (partRaw === null) {
      throw Object.assign(new Error(`KV shard missing: ${key}#shard:${i}`), { code: 'KV_SHARD_CORRUPT' });
    }
    chunks.push(partRaw);
  }
  const joined = joinShards(parsed, chunks);
  if (!joined.ok) {
    throw Object.assign(new Error(`KV shard corrupt: ${key} (${joined.code})`), { code: joined.code || 'KV_SHARD_CORRUPT' });
  }
  return JSON.parse(joined.rawJson);
}

function readKvHeaderFingerprint(selectKv, key) {
  const raw = readKvRowRaw(selectKv, key);
  if (raw === null) return '<null>';
  try {
    const parsed = JSON.parse(raw);
    if (isShardHeader(parsed)) return `shard:${parsed.count}:${parsed.bytes}:${parsed.hash}`;
  } catch {
    // fall through to raw hash
  }
  return `raw:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
}

function computeRawKvFingerprint(selectKv, keys) {
  const parts = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    parts.push(`${key}=${readKvHeaderFingerprint(selectKv, key)}`);
  }
  return parts.join('\n');
}

function loadEntriesFromDb(dbPath, { actorId = '', viewer = 'self', presetOverride = '' }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
    const fingerprint = computeRawKvFingerprint(selectKv, ['rp_mainline_state', 'unified_studio_state']);
    const snapshotKey = `${dbPath}|${fingerprint}`;
    let snapshot = lruGet(dbSnapshotCache, snapshotKey);
    if (snapshot) {
      cacheStats.dbSnapshotHits += 1;
    } else {
      const rp = parseKvFromStmt(selectKv, 'rp_mainline_state', null) || createRpWorldState();
      const preset = presetOverride || rp.preset || 'windblume';
      const st = parseKvFromStmt(selectKv, 'unified_studio_state', null) || createEmptyStudioState();
      const world = lifeWorld(st, rp);
      const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
      const byActorId = new Map();
      const byLinkedOcId = new Map();
      const allEntries = [];
      for (let i = 0; i < actors.length; i += 1) {
        const card = actors[i];
        const merged = mergeTimelineEntries(card, preset).map((e) => ({ ...e, actorId: card.id }));
        byActorId.set(card.id, merged);
        if (card.linkedOcId) byLinkedOcId.set(card.linkedOcId, card.id);
        for (let j = 0; j < merged.length; j += 1) allEntries.push(merged[j]);
      }
      snapshot = {
        preset,
        fingerprint,
        allEntries,
        byActorId,
        byLinkedOcId,
        allHash: computeEntriesHash(allEntries, preset),
        actorHashes: new Map(),
      };
      lruSet(dbSnapshotCache, snapshotKey, snapshot, DEFAULT_DB_SNAPSHOT_CACHE_LIMIT);
      cacheStats.dbLoads += 1;
    }

    let resolvedActorKey = '__all__';
    let entries = snapshot.allEntries;
    let contentHash = snapshot.allHash;
    if (actorId) {
      const targetId = snapshot.byActorId.has(actorId)
        ? actorId
        : (snapshot.byLinkedOcId.get(actorId) || '');
      if (!targetId) {
        throw Object.assign(new Error('找不到该角色'), { code: 'MEMORY_RECALL_ACTOR_NOT_FOUND' });
      }
      resolvedActorKey = targetId;
      entries = snapshot.byActorId.get(targetId) || [];
      if (!snapshot.actorHashes.has(targetId)) {
        snapshot.actorHashes.set(targetId, computeEntriesHash(entries, snapshot.preset));
      }
      contentHash = snapshot.actorHashes.get(targetId);
    }

    const visibleEntries = entries.filter((e) => e && e.text && canViewEntry(e, viewer));
    return {
      actorKey: resolvedActorKey,
      allActorIds: [...snapshot.byActorId.keys()],
      preset: snapshot.preset,
      visibleEntries,
      contentHash,
    };
  } finally {
    db.close();
  }
}

function normalizeCacheLimit(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_INDEX_CACHE_LIMIT;
  return Math.min(n, 64);
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, limit) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
    cacheStats.evictions += 1;
  }
}

function loadMiniSearchCtor() {
  if (cachedMiniSearchCtor) return cachedMiniSearchCtor;
  try {
    const code = readFileSync(MINISEARCH_VENDOR_PATH, 'utf8');
    const sandbox = { module: { exports: {} }, exports: {} };
    vm.runInNewContext(code, sandbox, { filename: 'minisearch.min.js', timeout: 2000 });
    if (typeof sandbox.module.exports === 'function') {
      cachedMiniSearchCtor = sandbox.module.exports;
    } else if (typeof sandbox.MiniSearch === 'function') {
      cachedMiniSearchCtor = sandbox.MiniSearch;
    }
  } catch {
    cachedMiniSearchCtor = null;
  }
  return cachedMiniSearchCtor;
}

function buildEntryHaystack(e) {
  const tags = Array.isArray(e?.tags) ? e.tags.join(' ') : '';
  return `${e?.text || ''} ${e?.kind || ''} ${e?.sceneName || ''} ${e?.branch || ''} ${e?.witness || ''} ${tags}`
    .toLowerCase();
}

function computeEntriesHash(entries, preset) {
  const h = createHash('sha256');
  h.update(String(preset || ''));
  h.update('\n');
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!e) continue;
    h.update(String(e.id || ''));
    h.update('|');
    h.update(String(e.text || ''));
    h.update('|');
    h.update(String(e.kind || ''));
    h.update('|');
    h.update(String(e.sceneName || ''));
    h.update('|');
    h.update(String(e.branch || ''));
    h.update('|');
    h.update(String(e.witness || ''));
    h.update('|');
    h.update(String(e.visibility || ''));
    h.update('|');
    h.update(e.private ? '1' : '0');
    h.update('|');
    h.update(Array.isArray(e.tags) ? e.tags.join(',') : '');
    h.update('\n');
  }
  return h.digest('hex');
}

function getOrBuildLexicalIndex(cacheKey, entries, MiniSearchCtor, preset, cacheLimit) {
  const hit = lruGet(lexicalIndexCache, cacheKey);
  if (hit) {
    cacheStats.lexicalHits += 1;
    return { index: hit, cacheHit: true };
  }
  const index = createMemoryIndex(entries, {
    MiniSearch: MiniSearchCtor,
    preset,
    disableVector: true,
  });
  lruSet(lexicalIndexCache, cacheKey, index, cacheLimit);
  cacheStats.lexicalBuilds += 1;
  return { index, cacheHit: false };
}

function selectEmbedCandidatesFromIndex(lexIndex, entries, query, maxCandidates) {
  if (!entries.length) return [];
  const cap = Math.min(Math.max(1, maxCandidates), entries.length);
  if (!query) return entries.slice(0, cap);
  const lexRes = queryMemoryIndex(lexIndex, {
    query,
    viewer: 'self',
    limit: cap,
    hybrid: false,
  });
  const picked = [];
  const seen = new Set();
  for (const item of lexRes.items || []) {
    if (seen.has(item)) continue;
    seen.add(item);
    picked.push(item);
    if (picked.length >= cap) return picked;
  }
  for (let i = entries.length - 1; i >= 0 && picked.length < cap; i -= 1) {
    const item = entries[i];
    if (seen.has(item)) continue;
    seen.add(item);
    picked.push(item);
  }
  return picked;
}

function makeFallbackEmbedProvider(modelRegistry) {
  return {
    id: 'local_hash',
    version: modelRegistry?.providers?.local_hash?.version || '1.0.0',
    degraded: true,
    reason: 'embed_timeout',
  };
}

function snapshotCacheStats(cacheHit, cacheKey) {
  return {
    cacheHit,
    cacheKey,
    lexicalBuilds: cacheStats.lexicalBuilds,
    lexicalHits: cacheStats.lexicalHits,
    vectorBuilds: cacheStats.vectorBuilds,
    vectorHits: cacheStats.vectorHits,
    evictions: cacheStats.evictions,
    dbLoads: cacheStats.dbLoads,
    dbSnapshotHits: cacheStats.dbSnapshotHits,
    lexicalCacheSize: lexicalIndexCache.size,
    vectorCacheSize: vectorIndexCache.size,
    dbSnapshotCacheSize: dbSnapshotCache.size,
  };
}

async function handleRecallMessage(msg) {
  const {
    dbPath = '',
    actorId = '',
    actorKey = '__all__',
    entries: rawEntries = [],
    entriesHash: incomingHash = '',
    preset: incomingPreset = 'windblume',
    viewer = 'self',
    q = '',
    branch = '',
    witness = '',
    kind = '',
    excludeKinds = undefined,
    order = 'desc',
    limit = 50,
    offset = undefined,
    page = 1,
    maxEntries: rawMaxEntries = undefined,
    maxEmbedCandidates: rawMaxEmbedCandidates = MAX_EMBED_CANDIDATES_CAP,
    embedBudgetMs = 6000,
    deadlineMs = undefined,
    cacheLimit: rawCacheLimit = DEFAULT_INDEX_CACHE_LIMIT,
    localEmbedderDir = '',
    localModelDir = '',
    localEmbedCacheDir = undefined,
    disableLocalEmbed = false,
  } = msg || {};

  const cacheLimit = normalizeCacheLimit(rawCacheLimit);
  const maxEntries = resolveMaxEntries(rawMaxEntries);
  const maxEmbedCandidates = resolveMaxEmbedCandidates(rawMaxEmbedCandidates);
  const effectiveEmbedBudget = Math.max(1, Math.floor(Number(embedBudgetMs) || 6000));

  let visibleEntries;
  let contentHash;
  let actorScope;
  let preset = incomingPreset || 'windblume';

  if (dbPath) {
    const loaded = loadEntriesFromDb(dbPath, {
      actorId,
      viewer,
      presetOverride: '',
    });
    visibleEntries = loaded.visibleEntries;
    contentHash = loaded.contentHash;
    actorScope = loaded.actorKey;
    preset = loaded.preset;
  } else {
    const allEntries = Array.isArray(rawEntries) ? rawEntries : [];
    visibleEntries = allEntries.filter((e) => e && e.text && canViewEntry(e, viewer));
    contentHash = incomingHash || computeEntriesHash(allEntries, preset);
    actorScope = String(actorKey || '__all__');
  }
  // Compute lexical index first (uses LRU cache when unchanged).
  const sliced = truncateRecentEntries(visibleEntries, maxEntries);
  const recallEntries = sliced.entries;
  visibleEntries = recallEntries;
  const truncMeta = {
    indexedEntries: sliced.indexedEntries,
    ...(sliced.truncated ? { truncated: true, totalEntries: sliced.totalEntries } : {}),
  };
  const lexCacheKey = `${actorScope}|${viewer}|${preset}|${maxEntries}|${contentHash}`;
  const MiniSearchCtor = loadMiniSearchCtor();

  // Always reuse cached lexical index when actor + viewer + maxEntries + content hash match.
  const lexEntry = getOrBuildLexicalIndex(lexCacheKey, visibleEntries, MiniSearchCtor, preset, cacheLimit);
  let indexCacheHit = lexEntry.cacheHit;

  // Start the embed deadline after DB load + lexical index prep so cold index build
  // does not starve the local ONNX embedding step.
  const embedStartMs = Date.now();
  const embedDeadlineMs = Number.isFinite(deadlineMs)
    ? Math.min(deadlineMs, embedStartMs + effectiveEmbedBudget)
    : embedStartMs + effectiveEmbedBudget;
  const remainingMs = () => Math.max(0, Math.floor(embedDeadlineMs - Date.now()));

  // Lexical route runs first so even if embedding/vector completely fails or times out,
  // we always have a ready lexical result to fall back to.
  const runLexicalFallback = () => queryMemoryIndex(lexEntry.index, {
    query: q,
    branch,
    witness,
    kind,
    excludeKinds,
    viewer,
    order,
    limit,
    offset,
    page,
    hybrid: false,
  });

  // Resolve embedding provider inside the worker (nested local_embedder worker allowed with deadline).
  const modelRegistry = resolveModelProviders(process.env, {
    probeTransformers: () => {
      if (disableLocalEmbed) return { available: false, reason: 'local_embed_disabled' };
      return isLocalEmbedderAvailable(localEmbedderDir || undefined, localModelDir || undefined);
    },
  });

  // Note: warmup warms __all__ and single-actor keys so actorId recalls hit cache immediately.

  let localEmbedder = null;
  let localEmbedErr = '';
  if (!disableLocalEmbed && modelRegistry.providers?.local_transformers?.available) {
    try {
      const embedderOpts = {};
      if (localEmbedderDir) embedderOpts.vendorDir = localEmbedderDir;
      if (localModelDir) embedderOpts.modelDir = localModelDir;
      if (localEmbedCacheDir !== undefined) embedderOpts.cacheDir = localEmbedCacheDir;
      const embKey = `${embedderOpts.vendorDir || ''}|${embedderOpts.modelDir || ''}|${String(embedderOpts.cacheDir ?? '')}`;
      if (cachedEmbedder && cachedEmbedderKey === embKey) {
        localEmbedder = cachedEmbedder;
      } else {
        localEmbedder = await createLocalEmbedder(embedderOpts);
        if (cachedEmbedder && cachedEmbedder !== localEmbedder) {
          try { cachedEmbedder.dispose?.(); } catch { /* ignore */ }
        }
        cachedEmbedder = localEmbedder;
        cachedEmbedderKey = embKey;
      }
    } catch (err) {
      localEmbedErr = String(err?.message || 'local_embedder_init_failed');
    }
  }

  const embedOpts = localEmbedder
    ? {
      localEmbedder,
      transformersEmbed: (val) => localEmbedder.embed(val, {
        deadlineMs: embedDeadlineMs,
        timeoutMs: effectiveEmbedBudget,
      }),
    }
    : (localEmbedErr ? { localEmbedder: { embed() { throw new Error(localEmbedErr); } } } : {});

  let embedProbe;
  if (localEmbedder && q && remainingMs() > 0) {
    embedProbe = await embedWithProviderAsync(modelRegistry, q, embedOpts);
  } else if (localEmbedder && !q) {
    embedProbe = {
      providerId: 'local_transformers',
      providerVersion: modelRegistry?.providers?.local_transformers?.version || '1.0.0',
      degraded: false,
      vector: [],
    };
  } else if (localEmbedder && remainingMs() <= 0) {
    embedProbe = {
      providerId: 'local_hash',
      providerVersion: modelRegistry?.providers?.local_hash?.version || '1.0.0',
      degraded: true,
      reason: 'embed_timeout',
      vector: embedWithProvider(modelRegistry, q || 'recall', {}).vector,
    };
  } else {
    embedProbe = embedWithProvider(modelRegistry, q || 'recall', embedOpts);
  }

  let embedProvider = {
    id: embedProbe.providerId,
    version: embedProbe.providerVersion,
    degraded: Boolean(embedProbe.degraded),
    ...(embedProbe.reason ? { reason: embedProbe.reason } : {}),
  };

  let finalUseRealEmbed = embedProbe.providerId === 'local_transformers' && Boolean(localEmbedder) && Boolean(q);
  const docVectors = new Map();
  let queryVec = null;
  let candidateCount = 0;

  if (finalUseRealEmbed && q) {
    queryVec = embedProbe.vector;
    const candidates = selectEmbedCandidatesFromIndex(lexEntry.index, visibleEntries, q, maxEmbedCandidates);
    candidateCount = candidates.length;
    const haystacks = [...new Set(candidates.map(buildEntryHaystack))];
    if (haystacks.length > 0) {
      if (remainingMs() <= 0) {
        finalUseRealEmbed = false;
        embedProvider = makeFallbackEmbedProvider(modelRegistry);
      } else {
        try {
          const vectors = await localEmbedder.embedMany(haystacks, {
            deadlineMs: embedDeadlineMs,
            timeoutMs: effectiveEmbedBudget,
          });
          for (let i = 0; i < haystacks.length; i += 1) {
            if (Array.isArray(vectors[i]) && vectors[i].length > 0) {
              docVectors.set(haystacks[i], vectors[i]);
            }
          }
        } catch (err) {
          finalUseRealEmbed = false;
          docVectors.clear();
          const isTimeout = err?.code === 'LOCAL_EMBED_TIMEOUT' || /timeout|budget/i.test(String(err?.message || ''));
          embedProvider = {
            id: 'local_hash',
            version: modelRegistry?.providers?.local_hash?.version || '1.0.0',
            degraded: true,
            reason: isTimeout ? 'embed_timeout' : String(err?.message || 'embed_failed').slice(0, 120),
          };
        }
      }
    }
  }

  // Empty query needs no vector index at all: query the cached lexical index directly.
  if (!q) {
    const lexOnly = runLexicalFallback();
    return {
      ...lexOnly,
      ...truncMeta,
      embedProvider,
      embedCandidates: 0,
      embedBudgetMs: effectiveEmbedBudget,
      degraded: Boolean(embedProvider.degraded),
      reason: embedProvider.reason || '',
      hybrid: false,
      routes: lexOnly.routes || {
        lexical: { engine: lexOnly.engine, hits: 0 },
        vector: { engine: null, hits: 0 },
      },
      cache: snapshotCacheStats(indexCacheHit, lexCacheKey),
    };
  }

  // If real embedding degraded/timed out (not simply unavailable/local_hash baseline),
  // return lexical-first result directly without risking a costly full-corpus Orama rebuild.
  const isEmbedRuntimeFailure = !finalUseRealEmbed && embedProvider.degraded
    && /timeout|budget|init_failed|embed_failed|error/i.test(String(embedProvider.reason || ''));
  if (isEmbedRuntimeFailure) {
    const lexOnly = runLexicalFallback();
    return {
      ...lexOnly,
      ...truncMeta,
      embedProvider,
      embedCandidates: candidateCount,
      embedBudgetMs: effectiveEmbedBudget,
      degraded: true,
      reason: embedProvider.reason || 'embed_timeout',
      hybrid: false,
      routes: lexOnly.routes || {
        lexical: { engine: lexOnly.engine, hits: 0 },
        vector: { engine: null, hits: 0 },
      },
      cache: snapshotCacheStats(indexCacheHit, lexCacheKey),
    };
  }

  let vecIndex = null;
  let vecBuildFailedReason = '';
  try {
    if (finalUseRealEmbed) {
      const indexEntries = visibleEntries.filter((e) => docVectors.has(buildEntryHaystack(e)));
      vecIndex = createMemoryIndex(indexEntries, {
        MiniSearch: MiniSearchCtor,
        preset,
        disableVector: false,
        embed: (value) => docVectors.get(value) || (value === q.toLowerCase() ? (queryVec || []) : []),
        embedDim: localEmbedder.dim,
        embedProvider,
      });
      cacheStats.vectorBuilds += 1;
    } else {
      const vecCacheKey = `${lexCacheKey}|${embedProvider.id}|${embedProvider.version}|${embedProvider.degraded ? 1 : 0}`;
      const cachedVec = lruGet(vectorIndexCache, vecCacheKey);
      if (cachedVec) {
        vecIndex = cachedVec;
        cacheStats.vectorHits += 1;
        indexCacheHit = indexCacheHit && true;
      } else {
        vecIndex = createMemoryIndex(visibleEntries, {
          MiniSearch: MiniSearchCtor,
          preset,
          disableVector: false,
          embed: (value) => embedWithProvider(modelRegistry, value, {}).vector,
          embedProvider,
        });
        lruSet(vectorIndexCache, vecCacheKey, vecIndex, cacheLimit);
        cacheStats.vectorBuilds += 1;
        indexCacheHit = false;
      }
    }
  } catch (err) {
    vecIndex = null;
    vecBuildFailedReason = String(err?.message || 'vector_index_failed').slice(0, 120);
  }

  if (!vecIndex) {
    const lexOnly = runLexicalFallback();
    return {
      ...lexOnly,
      ...truncMeta,
      embedProvider: {
        ...embedProvider,
        degraded: true,
        reason: vecBuildFailedReason || embedProvider.reason || 'vector_index_failed',
      },
      embedCandidates: candidateCount,
      embedBudgetMs: effectiveEmbedBudget,
      degraded: true,
      reason: vecBuildFailedReason || embedProvider.reason || 'vector_index_failed',
      hybrid: false,
      routes: lexOnly.routes || {
        lexical: { engine: lexOnly.engine, hits: 0 },
        vector: { engine: null, hits: 0 },
      },
      cache: snapshotCacheStats(indexCacheHit, lexCacheKey),
    };
  }

  const result = queryMemoryIndex(vecIndex, {
    query: q,
    branch,
    witness,
    kind,
    excludeKinds,
    viewer,
    order,
    limit,
    offset,
    page,
  });

  if (finalUseRealEmbed && !result.total) {
    const lexOnly = runLexicalFallback();
    if (lexOnly.total > 0) {
      return {
        ...lexOnly,
        ...truncMeta,
        embedProvider,
        embedCandidates: candidateCount,
        embedBudgetMs: effectiveEmbedBudget,
        degraded: Boolean(embedProvider.degraded),
        reason: embedProvider.reason || '',
        hybrid: false,
        routes: lexOnly.routes || {
          lexical: { engine: lexOnly.engine, hits: 0 },
          vector: { engine: null, hits: 0 },
        },
        cache: snapshotCacheStats(indexCacheHit, lexCacheKey),
      };
    }
  }

  return {
    ...result,
    ...truncMeta,
    embedProvider,
    embedCandidates: candidateCount,
    embedBudgetMs: effectiveEmbedBudget,
    degraded: Boolean(embedProvider.degraded || result.degraded || result.vectorError),
    reason: embedProvider.reason || result.reason || result.vectorError || '',
    hybrid: Boolean(result.hybrid),
    routes: result.routes || {
      lexical: { engine: result.engine, hits: 0 },
      vector: { engine: null, hits: 0 },
    },
    cache: snapshotCacheStats(indexCacheHit, lexCacheKey),
  };
}

async function handleWarmupMessage(msg) {
  const {
    dbPath = '',
    actorId = '',
    viewer = 'self',
    maxEntries: rawMaxEntries = undefined,
    cacheLimit: rawCacheLimit = DEFAULT_INDEX_CACHE_LIMIT,
    localEmbedderDir = '',
    localModelDir = '',
    localEmbedCacheDir = undefined,
    disableLocalEmbed = false,
  } = msg || {};

  const cacheLimit = normalizeCacheLimit(rawCacheLimit);
  const maxEntries = resolveMaxEntries(rawMaxEntries);
  const start = Date.now();
  let indexedEntries = 0;
  let truncated = false;

  // 1) Preload MiniSearch vendor script.
  const MiniSearchCtor = loadMiniSearchCtor();

  // 2) If dbPath is provided, preload snapshot + lexical index into LRU cache.
  //    Also warm a single-actor index when there is exactly one actor so actorId recalls hit immediately.
  if (dbPath) {
    try {
      const loaded = loadEntriesFromDb(dbPath, { actorId, viewer, presetOverride: '' });
      const sliced = truncateRecentEntries(loaded.visibleEntries, maxEntries);
      indexedEntries = sliced.indexedEntries;
      truncated = sliced.truncated;
      const lexCacheKey = `${loaded.actorKey}|${viewer}|${loaded.preset}|${maxEntries}|${loaded.contentHash}`;
      getOrBuildLexicalIndex(lexCacheKey, sliced.entries, MiniSearchCtor, loaded.preset, cacheLimit);
      if (!actorId && loaded.allActorIds && loaded.allActorIds.length === 1) {
        const onlyActorId = loaded.allActorIds[0];
        const actorLoaded = loadEntriesFromDb(dbPath, { actorId: onlyActorId, viewer, presetOverride: '' });
        const actorSliced = truncateRecentEntries(actorLoaded.visibleEntries, maxEntries);
        const actorKey = `${actorLoaded.actorKey}|${viewer}|${actorLoaded.preset}|${maxEntries}|${actorLoaded.contentHash}`;
        if (actorSliced.entries.length === sliced.entries.length && actorLoaded.contentHash === loaded.contentHash) {
          lruSet(lexicalIndexCache, actorKey, lruGet(lexicalIndexCache, lexCacheKey), cacheLimit);
        } else {
          getOrBuildLexicalIndex(actorKey, actorSliced.entries, MiniSearchCtor, actorLoaded.preset, cacheLimit);
        }
      }
      // Also alias single-actor key to __all__ when their entry sets match (no extra build).
    } catch {
      // Warmup is best-effort; ignore missing tables/actors/files.
    }
  }

  // 3) Preload local ONNX embedder worker + model weights if available.
  let embedWarmed = false;
  if (!disableLocalEmbed) {
    try {
      const avail = isLocalEmbedderAvailable(localEmbedderDir || undefined, localModelDir || undefined);
      if (avail.available) {
        const embedderOpts = {};
        if (localEmbedderDir) embedderOpts.vendorDir = localEmbedderDir;
        if (localModelDir) embedderOpts.modelDir = localModelDir;
        if (localEmbedCacheDir !== undefined) embedderOpts.cacheDir = localEmbedCacheDir;
        const embKey = `${embedderOpts.vendorDir || ''}|${embedderOpts.modelDir || ''}|${String(embedderOpts.cacheDir ?? '')}`;
        let localEmbedder = cachedEmbedder && cachedEmbedderKey === embKey ? cachedEmbedder : null;
        if (!localEmbedder) {
          localEmbedder = await createLocalEmbedder(embedderOpts);
          if (cachedEmbedder && cachedEmbedder !== localEmbedder) {
            try { cachedEmbedder.dispose?.(); } catch { /* ignore */ }
          }
          cachedEmbedder = localEmbedder;
          cachedEmbedderKey = embKey;
        }
        await localEmbedder.embed('预热', { timeoutMs: 12000 });
        embedWarmed = true;
      }
    } catch {
      // Warmup must never throw or fail startup.
    }
  }

  return {
    ok: true,
    warmed: true,
    indexedEntries,
    truncated,
    embedWarmed,
    elapsedMs: Date.now() - start,
    cache: snapshotCacheStats(false, ''),
  };
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    const id = msg?.id;
    try {
      if (msg?.op === 'reset_cache') {
        lexicalIndexCache.clear();
        vectorIndexCache.clear();
        dbSnapshotCache.clear();
        cacheStats.lexicalBuilds = 0;
        cacheStats.lexicalHits = 0;
        cacheStats.vectorBuilds = 0;
        cacheStats.vectorHits = 0;
        cacheStats.evictions = 0;
        cacheStats.dbLoads = 0;
        cacheStats.dbSnapshotHits = 0;
        if (cachedEmbedder) {
          try { cachedEmbedder.dispose?.(); } catch { /* ignore */ }
        }
        cachedEmbedder = null;
        cachedEmbedderKey = '';
        resetLocalEmbedderCache();
        parentPort.postMessage({ id, result: { ok: true } });
        return;
      }
      if (msg?.op === 'get_stats') {
        parentPort.postMessage({ id, result: snapshotCacheStats(false, '') });
        return;
      }
      if (msg?.op === 'warmup') {
        const result = await handleWarmupMessage(msg);
        parentPort.postMessage({ id, result });
        return;
      }
      const result = await handleRecallMessage(msg);
      parentPort.postMessage({ id, result });
    } catch (err) {
      const code = err?.code || 'MEMORY_RECALL_ERROR';
      const message = err?.message || String(err || 'memory_recall_error');
      parentPort.postMessage({ id, error: makeError(code, message) });
    }
  });
}
