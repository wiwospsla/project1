// Live concurrent HTTP loadtest for memory recall + /api/health WAL/latency stability.
// Read-only GET requests only; Node built-in fetch only; never starts/stops servers.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const DEFAULT_PORT = 53295;
export const DEFAULT_ROUNDS = 3;
export const DEFAULT_CONCURRENCY = 8;
export const WAL_LIMIT_BYTES = 16 * 1024 * 1024;
export const HEALTH_POLL_INTERVAL_MS = 50;
export const HEALTH_TIMEOUT_MS = 2000;
export const HEALTH_MAX_MS = 500;
export const RECALL_P95_MAX_MS = 500;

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
  return { host, port, rounds, concurrency, limit };
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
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
  let inFlight = new Set();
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

export async function runLoadtest(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? DEFAULT_PORT;
  const rounds = opts.rounds ?? DEFAULT_ROUNDS;
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const limit = opts.limit ?? 10;
  const queries = opts.queries ?? DEFAULT_QUERIES;
  const baseUrl = `http://${host}:${port}`;

  const beforeHealth = await fetchJsonWithTimeout(`${baseUrl}/api/health`, HEALTH_TIMEOUT_MS);
  if (!beforeHealth.ok || !beforeHealth.json) {
    throw new Error(`Initial /api/health failed: status=${beforeHealth.status} error=${beforeHealth.error}`);
  }
  const pidBefore = beforeHealth.json.pid;
  const walBytesBefore = beforeHealth.json.db?.walBytes;

  const poller = startHealthPoller(baseUrl, HEALTH_POLL_INTERVAL_MS, HEALTH_TIMEOUT_MS);
  const roundResults = [];
  const allRecallSamples = [];

  try {
    for (let round = 1; round <= rounds; round += 1) {
      const tasks = [];
      for (let i = 0; i < concurrency; i += 1) {
        const spec = queries[i % queries.length];
        const url = `${baseUrl}/api/oc/memory-recall?q=${encodeURIComponent(spec.q)}&limit=${encodeURIComponent(String(limit))}`;
        tasks.push(
          fetchJsonWithTimeout(url, 10_000).then((r) => {
            const sample = {
              round,
              q: spec.q,
              expectHits: spec.expectHits,
              status: r.status,
              ok: r.ok,
              total: extractTotal(r.json),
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
      name: 'health_max_lt_500ms',
      pass: healthSamples.length > 0 && healthMaxMs < HEALTH_MAX_MS,
      actual: healthMaxMs,
      expected: `< ${HEALTH_MAX_MS}`,
    },
    {
      name: 'recall_p95_overall_lt_500ms',
      pass: allRecallSamples.length > 0 && recallP95Overall < RECALL_P95_MAX_MS,
      actual: recallP95Overall,
      expected: `< ${RECALL_P95_MAX_MS}`,
    },
    {
      name: 'recall_p95_per_round_lt_500ms',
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
  ];

  const pass = assertions.every((a) => a.pass);
  return {
    ok: pass,
    target: baseUrl,
    config: { rounds, concurrency, limit, queries },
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
      byQuery: queryHitSummary,
    },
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
