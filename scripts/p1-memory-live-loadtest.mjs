// Live concurrent HTTP loadtest for memory recall + /api/health WAL/latency stability.
// Read-only GET requests only; Node built-in fetch only; never starts/stops servers.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isShardHeader, joinShards, shardKeyFor } from '../src/core/kv_shard.mjs';
import { lifeWorld, mergeTimelineEntries } from '../src/core/life.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';

export const DEFAULT_PORT = 53295;
export const DEFAULT_ROUNDS = 3;
export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_DB_PATH = 'D:/DeepSeekHarness/play/f1596479-demo-20261231/data/db.sqlite';
export const WAL_LIMIT_BYTES = 16 * 1024 * 1024;
export const HEALTH_POLL_INTERVAL_MS = 50;
export const HEALTH_TIMEOUT_MS = 2000;
export const HEALTH_MAX_MS = 300;
export const RECALL_P95_MAX_MS = 300;

export const DEFAULT_QUERIES = Object.freeze([
  { q: '风花广场 回忆', expectHits: true },
  { q: '天使的馈赠 休息', expectHits: true },
  { q: '风花节 回忆', expectHits: false },
]);

export function parseArgs(argv) {
  let port = DEFAULT_PORT;
  let rounds = DEFAULT_ROUNDS;
  let concurrency = DEFAULT_CONCURRENCY;
  let host = '127.0.0.1';
  let limit = 10;
  let dbPath = DEFAULT_DB_PATH;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--rounds' && i + 1 < argv.length) {
      rounds = Number(argv[++i]);
    } else if (arg.startsWith('--rounds=')) {
      rounds = Number(arg.slice('--rounds='.length));
    } else if (arg === '--concurrency' && i + 1 < argv.length) {
      concurrency = Number(argv[++i]);
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg === '--host' && i + 1 < argv.length) {
      host = String(argv[++i]);
    } else if (arg.startsWith('--host=')) {
      host = String(arg.slice('--host='.length));
    } else if (arg === '--limit' && i + 1 < argv.length) {
      limit = Number(argv[++i]);
    } else if (arg.startsWith('--limit=')) {
      limit = Number(arg.slice('--limit='.length));
    } else if (arg === '--db' && i + 1 < argv.length) {
      dbPath = String(argv[++i]);
    } else if (arg.startsWith('--db=')) {
      dbPath = String(arg.slice('--db='.length));
    }
  }

  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`Invalid --port: ${port}`);
  }
  if (port >= 53292 && port <= 53294) {
    throw new RangeError(`Refusing forbidden port range 53292-53294: ${port}`);
  }
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    throw new RangeError(`Invalid --rounds: ${rounds}`);
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`Invalid --concurrency: ${concurrency}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError(`Invalid --limit: ${limit}`);
  }
  return { host, port, rounds, concurrency, limit, dbPath };
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function readKvReassembled(db, key) {
  const selectKv = db.prepare('SELECT value FROM rp_kv WHERE key = ?');
  const row = selectKv.get(key);
  if (!row || typeof row.value !== 'string') return null;
  const parsed = JSON.parse(row.value);
  if (!isShardHeader(parsed)) return parsed;
  const chunks = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const part = selectKv.get(shardKeyFor(key, i));
    if (!part || typeof part.value !== 'string') {
      throw new Error(`KV shard missing: ${key}#shard:${i}`);
    }
    chunks.push(part.value);
  }
  const joined = joinShards(parsed, chunks);
  if (!joined.ok) {
    throw new Error(`KV shard corrupt: ${key} (${joined.code})`);
  }
  return JSON.parse(joined.rawJson);
}

function dedupeKeyForEntry(actorId, entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || '').trim();
  if (!text) return null;
  const safeActor = String(actorId || entry.actorId || entry.actor_id || '').trim();
  if (!safeActor) return null;
  const kind = String(entry.kind || 'life').trim();
  const caption = String(entry.caption || entry.title || '').trim();
  const rawId = entry.id ?? entry.entryId ?? entry.entry_id;
  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    const entryId = String(rawId).trim().slice(0, 256);
    return `${safeActor}\0${kind}\0${entryId}`;
  }
  const digest = createHash('sha1')
    .update(`${safeActor}|${kind}|${text}|${caption}`)
    .digest('hex')
    .slice(0, 24);
  return `${safeActor}\0${kind}\0mem_h_${digest}`;
}

export function measureIndexConsistencySnapshot(dbPath) {
  const resolved = resolve(dbPath);
  if (!existsSync(resolved)) {
    return {
      ok: false,
      dbPath: resolved,
      error: `DB file not found: ${resolved}`,
      tableCount: null,
      authoritativeCount: null,
      diff: null,
      vectorCount: null,
    };
  }
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    db.exec('BEGIN DEFERRED;');
    try {
      const tableCount = Number(
        db.prepare('SELECT count(*) AS n FROM memory_entries_v1').get()?.n,
      ) || 0;
      let vectorCount = 0;
      try {
        vectorCount = Number(
          db.prepare('SELECT count(*) AS n FROM memory_vectors_v1').get()?.n,
        ) || 0;
      } catch {
        vectorCount = 0;
      }
      const rp = readKvReassembled(db, 'rp_mainline_state') || createRpWorldState();
      const preset = rp.preset || 'windblume';
      const st = readKvReassembled(db, 'unified_studio_state') || createEmptyStudioState();
      const ocGraph = readKvReassembled(db, 'oc_mind_graph_state');
      const world = lifeWorld(st, rp);
      const actors = Object.values(world.actors || {}).filter((a) => a && a.id);
      const uniqueKeys = new Set();
      let rawTimelineCount = 0;
      let ocMemoryCount = 0;
      let ocNoteCount = 0;

      for (let i = 0; i < actors.length; i += 1) {
        const card = actors[i];
        const merged = mergeTimelineEntries(card, preset);
        for (let j = 0; j < merged.length; j += 1) {
          const k = dedupeKeyForEntry(card.id, merged[j]);
          if (k) {
            rawTimelineCount += 1;
            uniqueKeys.add(k);
          }
        }
      }

      if (ocGraph && Array.isArray(ocGraph.nodes)) {
        for (let i = 0; i < ocGraph.nodes.length; i += 1) {
          const node = ocGraph.nodes[i];
          if (!node || !node.id) continue;
          const actorId = String(node.linkedActorId || node.actorId || node.id).trim();
          if (!actorId) continue;
          if (Array.isArray(node.memories)) {
            for (let j = 0; j < node.memories.length; j += 1) {
              const m = node.memories[j];
              const entry = typeof m === 'string'
                ? { id: `ocm_${node.id}_${j}`, text: m, kind: 'oc_memory' }
                : { ...m, id: m?.id || `ocm_${node.id}_${j}`, kind: m?.kind || 'oc_memory' };
              const k = dedupeKeyForEntry(actorId, entry);
              if (k) {
                ocMemoryCount += 1;
                uniqueKeys.add(k);
              }
            }
          }
          if (typeof node.note === 'string' && node.note.trim()) {
            const k = dedupeKeyForEntry(actorId, {
              id: `ocn_${node.id}`,
              text: node.note.trim(),
              caption: String(node.label || node.name || ''),
              kind: 'oc_note',
            });
            if (k) {
              ocNoteCount += 1;
              uniqueKeys.add(k);
            }
          }
        }
      }

      db.exec('COMMIT;');
      const authoritativeCount = uniqueKeys.size;
      const diff = tableCount - authoritativeCount;
      return {
        ok: true,
        dbPath: resolved,
        preset,
        actorCount: actors.length,
        rawTimelineCount,
        ocMemoryCount,
        ocNoteCount,
        tableCount,
        authoritativeCount,
        diff,
        vectorCount,
      };
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    db.close();
  }
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = await res.text();
    const clientMs = Math.round((performance.now() - t0) * 100) / 100;
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, clientMs, json, timedOut: false, error: null };
  } catch (err) {
    const clientMs = Math.round((performance.now() - t0) * 100) / 100;
    const timedOut = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      clientMs,
      json: null,
      timedOut,
      error: timedOut ? 'TIMEOUT' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function startHealthPoller(baseUrl, intervalMs = HEALTH_POLL_INTERVAL_MS, timeoutMs = HEALTH_TIMEOUT_MS) {
  const samples = [];
  let stopped = false;
  const inFlight = new Set();
  const tick = () => {
    if (stopped) return;
    const p = fetchJsonWithTimeout(`${baseUrl}/api/health`, timeoutMs).then((r) => {
      samples.push({
        status: r.status,
        clientMs: r.clientMs,
        timedOut: r.timedOut,
        error: r.error,
        walBytes: Number.isFinite(r.json?.db?.walBytes) ? r.json.db.walBytes : null,
        pid: Number.isFinite(r.json?.pid) ? r.json.pid : null,
      });
    }).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      return samples;
    },
  };
}

function extractTotal(json) {
  if (!json || typeof json !== 'object') return null;
  if (Number.isFinite(json.total)) return json.total;
  if (Number.isFinite(json.data?.total)) return json.data.total;
  if (Array.isArray(json.items)) return json.items.length;
  if (Array.isArray(json.results)) return json.results.length;
  return null;
}

function extractQueryMs(json) {
  if (!json || typeof json !== 'object') return null;
  if (Number.isFinite(json.queryMs)) return json.queryMs;
  if (Number.isFinite(json.meta?.queryMs)) return json.meta.queryMs;
  if (Number.isFinite(json.elapsedMs)) return json.elapsedMs;
  return null;
}

function extractIndexedTotal(json) {
  if (!json || typeof json !== 'object') return null;
  if (Number.isFinite(json.indexedTotal)) return json.indexedTotal;
  if (Number.isFinite(json.meta?.indexedTotal)) return json.meta.indexedTotal;
  return null;
}

export async function runLoadtest(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? DEFAULT_PORT;
  const rounds = opts.rounds ?? DEFAULT_ROUNDS;
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const limit = opts.limit ?? 10;
  const dbPath = opts.dbPath ?? DEFAULT_DB_PATH;
  const queries = opts.queries ?? DEFAULT_QUERIES;
  const baseUrl = `http://${host}:${port}`;

  const beforeHealth = await fetchJsonWithTimeout(`${baseUrl}/api/health`, HEALTH_TIMEOUT_MS);
  if (!beforeHealth.ok || !beforeHealth.json) {
    throw new Error(`Initial /api/health failed: status=${beforeHealth.status} error=${beforeHealth.error}`);
  }
  const pidBefore = beforeHealth.json.pid;
  const walBytesBefore = beforeHealth.json.db?.walBytes;

  // Unmeasured steady-state warmup: same shape as a measurement round (plus health probes)
  // so JIT compilation, HTTP keep-alive pool, and SQLite prepared statements are warm before
  // formal measured rounds begin. Does not alter any threshold, round count, or assertion.
  const warmupTasks = [];
  for (let i = 0; i < concurrency; i += 1) {
    const spec = queries[i % queries.length];
    const qEnc = encodeURIComponent(spec.q);
    const url = `${baseUrl}/api/oc/memory-recall?q=${qEnc}&limit=${encodeURIComponent(String(limit))}`;
    warmupTasks.push(fetchJsonWithTimeout(url, 10_000));
  }
  const warmupHealthTasks = [
    fetchJsonWithTimeout(`${baseUrl}/api/health`, HEALTH_TIMEOUT_MS),
    fetchJsonWithTimeout(`${baseUrl}/api/health`, HEALTH_TIMEOUT_MS),
  ];
  const [warmupRecallResults, warmupHealthResults] = await Promise.all([
    Promise.all(warmupTasks),
    Promise.all(warmupHealthTasks),
  ]);
  const warmupRecallMs = warmupRecallResults.map((r) => r.clientMs);
  const warmupHealthMs = warmupHealthResults.map((r) => r.clientMs);
  const warmup = {
    recallCount: warmupRecallResults.length,
    recallErrors: warmupRecallResults.filter((r) => !r.ok || r.timedOut).length,
    recallP95ClientMs: percentile(warmupRecallMs, 95),
    recallMaxClientMs: warmupRecallMs.length > 0 ? Math.max(...warmupRecallMs) : 0,
    healthCount: warmupHealthResults.length,
    healthErrors: warmupHealthResults.filter((r) => !r.ok || r.timedOut).length,
    healthMaxClientMs: warmupHealthMs.length > 0 ? Math.max(...warmupHealthMs) : 0,
  };

  const poller = startHealthPoller(baseUrl, HEALTH_POLL_INTERVAL_MS, HEALTH_TIMEOUT_MS);
  const roundResults = [];
  const allRecallSamples = [];

  try {
    for (let round = 1; round <= rounds; round += 1) {
      const tasks = [];
      for (let i = 0; i < concurrency; i += 1) {
        const spec = queries[i % queries.length];
        const qEnc = encodeURIComponent(spec.q);
        const url = `${baseUrl}/api/oc/memory-recall?q=${qEnc}&limit=${encodeURIComponent(String(limit))}`;
        tasks.push(
          fetchJsonWithTimeout(url, 10_000).then((r) => {
            const sample = {
              round,
              q: spec.q,
              expectHits: spec.expectHits,
              status: r.status,
              ok: r.ok,
              total: extractTotal(r.json),
              indexedTotal: extractIndexedTotal(r.json),
              queryMs: extractQueryMs(r.json),
              clientMs: r.clientMs,
              degraded: Boolean(r.json?.degraded),
              reason: r.json?.reason ?? null,
              timedOut: r.timedOut,
              error: r.error,
            };
            allRecallSamples.push(sample);
            return sample;
          }),
        );
      }
      const samples = await Promise.all(tasks);
      const clientMsList = samples.map((s) => s.clientMs);
      roundResults.push({
        round,
        count: samples.length,
        p50ClientMs: percentile(clientMsList, 50),
        p95ClientMs: percentile(clientMsList, 95),
        maxClientMs: Math.max(...clientMsList, 0),
        errors: samples.filter((s) => !s.ok || s.timedOut).length,
        samples,
      });
    }
  } finally {
    // Poller is stopped below and awaited once so all in-flight samples settle.
  }

  const healthSamples = await poller.stop();
  const afterHealth = await fetchJsonWithTimeout(`${baseUrl}/api/health`, HEALTH_TIMEOUT_MS);
  const pidAfter = afterHealth.json?.pid ?? null;
  const walBytesAfter = afterHealth.json?.db?.walBytes ?? null;

  const healthTimeouts = healthSamples.filter((s) => s.timedOut).length;
  const healthErrors = healthSamples.filter((s) => s.status !== 200).length;
  const healthMaxMs = healthSamples.length > 0 ? Math.max(...healthSamples.map((s) => s.clientMs)) : 0;
  const healthP95Ms = percentile(healthSamples.map((s) => s.clientMs), 95);

  const allRecallClientMs = allRecallSamples.map((s) => s.clientMs);
  const recallP95Overall = percentile(allRecallClientMs, 95);
  const recallP50Overall = percentile(allRecallClientMs, 50);
  const recallMaxOverall = allRecallClientMs.length > 0 ? Math.max(...allRecallClientMs) : 0;
  const apiIndexedTotals = allRecallSamples
    .map((s) => s.indexedTotal)
    .filter((n) => Number.isFinite(n));
  const apiIndexedTotalLast = apiIndexedTotals.length > 0
    ? apiIndexedTotals[apiIndexedTotals.length - 1]
    : null;

  const consistency = measureIndexConsistencySnapshot(dbPath);

  const queryHitSummary = queries.map((spec) => {
    const matched = allRecallSamples.filter((s) => s.q === spec.q);
    const totals = matched.map((s) => s.total).filter((n) => Number.isFinite(n));
    const minTotal = totals.length > 0 ? Math.min(...totals) : null;
    const maxTotal = totals.length > 0 ? Math.max(...totals) : null;
    const ok = spec.expectHits
      ? matched.length > 0 && matched.every((s) => s.ok && Number.isFinite(s.total) && s.total > 0)
      : matched.length > 0 && matched.every((s) => s.ok && Number.isFinite(s.total) && s.total >= 0);
    return { q: spec.q, expectHits: spec.expectHits, count: matched.length, minTotal, maxTotal, ok };
  });

  const assertions = [
    {
      name: 'health_zero_timeouts',
      pass: healthTimeouts === 0 && healthErrors === 0,
      actual: { timeouts: healthTimeouts, errors: healthErrors, samples: healthSamples.length },
      expected: 'timeouts === 0 && errors === 0',
    },
    {
      name: 'health_max_lt_300ms',
      pass: healthSamples.length > 0 && healthMaxMs < HEALTH_MAX_MS,
      actual: healthMaxMs,
      expected: `< ${HEALTH_MAX_MS}`,
    },
    {
      name: 'recall_p95_overall_lt_300ms',
      pass: allRecallSamples.length > 0 && recallP95Overall < RECALL_P95_MAX_MS,
      actual: recallP95Overall,
      expected: `< ${RECALL_P95_MAX_MS}`,
    },
    {
      name: 'recall_p95_per_round_lt_300ms',
      pass: roundResults.every((r) => r.p95ClientMs < RECALL_P95_MAX_MS && r.errors === 0),
      actual: roundResults.map((r) => ({ round: r.round, p95ClientMs: r.p95ClientMs, errors: r.errors })),
      expected: `every round p95ClientMs < ${RECALL_P95_MAX_MS} && errors === 0`,
    },
    {
      name: 'recall_query_hits',
      pass: queryHitSummary.every((q) => q.ok),
      actual: queryHitSummary,
      expected: 'expectHits queries have total > 0; non-hit query allows total === 0',
    },
    {
      name: 'pid_unchanged',
      pass: Number.isFinite(pidBefore) && pidBefore === pidAfter,
      actual: { pidBefore, pidAfter },
      expected: 'pidBefore === pidAfter',
    },
    {
      name: 'wal_bytes_below_limit',
      pass: Number.isFinite(walBytesAfter) && walBytesAfter < WAL_LIMIT_BYTES,
      actual: { walBytesBefore, walBytesAfter },
      expected: `< ${WAL_LIMIT_BYTES}`,
    },
    {
      name: 'index_equals_authoritative_zero_tolerance',
      pass: Boolean(
        consistency.ok
        && Number.isFinite(consistency.tableCount)
        && Number.isFinite(consistency.authoritativeCount)
        && consistency.tableCount === consistency.authoritativeCount,
      ),
      actual: {
        ok: consistency.ok,
        tableCount: consistency.tableCount,
        authoritativeCount: consistency.authoritativeCount,
        diff: consistency.diff,
        apiIndexedTotalLast,
        error: consistency.error ?? null,
      },
      expected: 'memory_entries_v1 count === authoritative deduplicated count (diff === 0)',
    },
  ];

  const pass = assertions.every((a) => a.pass);
  return {
    ok: pass,
    target: baseUrl,
    config: { rounds, concurrency, limit, dbPath, queries },
    warmup,
    before: { pid: pidBefore, walBytes: walBytesBefore },
    after: { pid: pidAfter, walBytes: walBytesAfter },
    health: {
      samples: healthSamples.length,
      timeouts: healthTimeouts,
      errors: healthErrors,
      p95ClientMs: healthP95Ms,
      maxClientMs: healthMaxMs,
    },
    recall: {
      totalRequests: allRecallSamples.length,
      p50ClientMs: recallP50Overall,
      p95ClientMs: recallP95Overall,
      maxClientMs: recallMaxOverall,
      apiIndexedTotalLast,
      byQuery: queryHitSummary,
    },
    consistency,
    rounds: roundResults.map((r) => ({
      round: r.round,
      count: r.count,
      p50ClientMs: r.p50ClientMs,
      p95ClientMs: r.p95ClientMs,
      maxClientMs: r.maxClientMs,
      errors: r.errors,
    })),
    assertions,
    samples: allRecallSamples,
  };
}

function printReport(report) {
  console.log(JSON.stringify(report, null, 2));
  console.log('---');
  if (report.warmup) {
    console.log(
      `[INFO] warmup (unmeasured): recallCount=${report.warmup.recallCount} `
      + `recallErrors=${report.warmup.recallErrors} `
      + `recallP95=${report.warmup.recallP95ClientMs}ms `
      + `recallMax=${report.warmup.recallMaxClientMs}ms `
      + `healthCount=${report.warmup.healthCount} `
      + `healthErrors=${report.warmup.healthErrors} `
      + `healthMax=${report.warmup.healthMaxClientMs}ms`,
    );
  }
  console.log(
    `[INFO] snapshot_vs_api: tableCount=${report.consistency.tableCount} `
    + `authoritativeCount=${report.consistency.authoritativeCount} `
    + `apiIndexedTotalLast=${report.recall.apiIndexedTotalLast}`,
  );
  for (const a of report.assertions) {
    const tag = a.pass ? 'PASS' : 'FAIL';
    console.log(`[${tag}] ${a.name}: actual=${JSON.stringify(a.actual)} expected=${a.expected}`);
  }
  console.log(report.ok ? 'OVERALL: PASS' : 'OVERALL: FAIL');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runLoadtest(opts);
    printReport(report);
    if (!report.ok) process.exitCode = 1;
  } catch (err) {
    console.error(`[FAIL] loadtest_error: ${String(err?.message || err)}`);
    process.exitCode = 1;
  }
}
