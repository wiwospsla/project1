// Background worker_threads runner for read-only SQLite integrity checks.
// Opens the DB read-only inside a worker thread, executes PRAGMA quick_check
// and counts user tables, then posts the result back so the HTTP event loop
// is never blocked by periodic integrity scans.

import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const DEFAULT_BUSY_TIMEOUT_MS = 3000;
const DEFAULT_INTERVAL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15 * 1000;
const WORKER_URL = new URL(import.meta.url);

function intOpt(v, fb) {
  return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fb;
}

export function createIntegrityCheckScheduler({ db, dbPath, options = {} }) {
  const intervalMs = intOpt(options.intervalMs, DEFAULT_INTERVAL_MS);
  const timeoutMs = intOpt(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const runnerFn = typeof options.runnerFn === 'function' ? options.runnerFn : null;
  const setIntervalFn = typeof options.setIntervalFn === 'function' ? options.setIntervalFn : setInterval;
  const clearIntervalFn = typeof options.clearIntervalFn === 'function' ? options.clearIntervalFn : clearInterval;
  let lastIntegrity = 'unknown';
  let lastTables = 0;
  let lastCheckedAt = 0;
  let timer = null;
  let timeoutTimer = null;
  let activeWorker = null;
  let inFlight = false;
  let stopped = false;

  const clearTimer = () => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const applyResult = (res) => {
    if (stopped) return;
    if (res && typeof res.integrity === 'string') lastIntegrity = res.integrity;
    if (res && Number.isFinite(res.tables)) lastTables = Math.trunc(res.tables);
    lastCheckedAt = Date.now();
  };

  const runStartupCheck = () => {
    try {
      const row = db.prepare('PRAGMA quick_check').get();
      lastIntegrity = row ? String(Object.values(row)[0]) : 'unknown';
      lastTables = Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.n ?? 0);
      lastCheckedAt = Date.now();
    } catch (error) {
      lastIntegrity = `error: ${String(error?.message ?? error).slice(0, 120)}`;
      lastCheckedAt = Date.now();
    }
  };

  const refresh = () => {
    if (stopped || inFlight) return;
    if (!runnerFn && dbPath === ':memory:') return;
    inFlight = true;
    const finish = () => { clearTimer(); inFlight = false; };
    if (runnerFn) {
      Promise.resolve().then(() => runnerFn(dbPath)).then(applyResult, (err) => {
        if (!stopped) lastIntegrity = `error: ${String(err?.message ?? err).slice(0, 120)}`;
      }).finally(finish);
      return;
    }
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      const w = activeWorker;
      activeWorker = null;
      if (w) w.terminate().catch(() => {});
      if (res) applyResult(res);
      finish();
    };
    try {
      const worker = new Worker(WORKER_URL, { workerData: { dbPath } });
      activeWorker = worker;
      worker.unref?.();
      worker.once('message', (msg) => done(msg));
      worker.once('error', (err) => done({ integrity: `error: ${String(err?.message ?? err).slice(0, 120)}` }));
      worker.once('exit', () => done(null));
      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => done(null), timeoutMs);
        timeoutTimer?.unref?.();
      }
    } catch (err) {
      done({ integrity: `error: ${String(err?.message ?? err).slice(0, 120)}` });
    }
  };

  const start = () => {
    if (stopped || timer !== null || intervalMs <= 0) return;
    if (!runnerFn && dbPath === ':memory:') return;
    timer = setIntervalFn(refresh, intervalMs);
    timer?.unref?.();
  };

  const stop = () => {
    stopped = true;
    clearTimer();
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (activeWorker) {
      const w = activeWorker;
      activeWorker = null;
      w.terminate().catch(() => {});
    }
    inFlight = false;
  };

  const getCached = () => ({ integrity: lastIntegrity, tables: lastTables, checkedAt: lastCheckedAt });
  const readTables = () => {
    try {
      lastTables = Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.n ?? lastTables);
    } catch {
      // Keep cached table count.
    }
    return lastTables;
  };

  return { runStartupCheck, start, stop, refresh, getCached, readTables };
}

export function runQuickCheckReadOnly(dbPath, opts = {}) {
  const busyTimeoutMs = Number.isFinite(opts.busyTimeoutMs) && opts.busyTimeoutMs >= 0
    ? Math.trunc(opts.busyTimeoutMs)
    : DEFAULT_BUSY_TIMEOUT_MS;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    } catch {
      // Read-only pragma is best effort.
    }
    const row = db.prepare('PRAGMA quick_check').get();
    const integrity = row ? String(Object.values(row)[0]) : 'unknown';
    const tblRow = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get();
    const tables = Number(tblRow?.n ?? 0);
    return { ok: true, integrity, tables };
  } catch (error) {
    return {
      ok: false,
      integrity: `error: ${String(error?.message ?? error).slice(0, 120)}`,
      tables: null,
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function runWorker() {
  const dbPath = String(workerData?.dbPath || '').trim();
  const busyTimeoutMs = workerData?.busyTimeoutMs;
  if (!dbPath || dbPath === ':memory:') {
    parentPort.postMessage({ ok: false, integrity: 'error: invalid_db_path', tables: null });
    return;
  }
  const result = runQuickCheckReadOnly(dbPath, { busyTimeoutMs });
  parentPort.postMessage(result);
}

if (!isMainThread && parentPort) {
  runWorker();
}
