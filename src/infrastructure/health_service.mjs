// Pure health-report service separating hot heartbeat reads from deep SQLite checks.
//
// Hot path (`getHotHealth`):
// - Zero SQLite statements (never calls db.prepare or db.exec).
// - Reads process liveness, cached integrity check snapshot (`integrity`, `tables`),
//   cached WAL byte size (refreshed periodically in the background via statSync or
//   on-demand deep check), cached backup count, and in-memory `kvOversizedMap`.
//
// Deep path (`runDeepHealth`):
// - Refreshes WAL bytes, runs optional fallback checkpoint when over limit and outside
//   cooldown, refreshes backup directory count, triggers background integrity check
//   when requested, and updates the cached snapshot read by `getHotHealth`.

import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { listSqliteBackups } from './sqlite_ops.mjs';

const DEFAULT_WAL_REFRESH_INTERVAL_MS = 10 * 1000;

export function createHealthService({
  dbPath,
  backupDir,
  walLimitBytes,
  walHealthCooldownMs,
  appVersion,
  startedAt = Date.now(),
  integrityQc,
  kvOversizedMap,
  getAutoCheckpointRan = () => false,
  getWalStopped = () => false,
  getLastWalSuccessAt = () => 0,
  runAutoCheckpoint = () => null,
  onWarn = () => {},
  statSyncFn = statSync,
  listBackupsFn = listSqliteBackups,
  nowFn = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  walRefreshIntervalMs = DEFAULT_WAL_REFRESH_INTERVAL_MS,
} = {}) {
  let cachedWalBytes = 0;
  let cachedBackupsCount = 0;
  let cachedWalOverLimit = false;
  let lastWalWarnedOverLimit = false;
  let lastWalHealthAttemptAt = 0;
  let deepTimer = null;
  let stopped = false;

  const isMemoryDb = () => dbPath === ':memory:';

  function readWalBytesDirect() {
    if (isMemoryDb()) return 0;
    try {
      return Number(statSyncFn(`${dbPath}-wal`).size) || 0;
    } catch {
      return 0;
    }
  }

  function refreshBackupsCount() {
    try {
      cachedBackupsCount = listBackupsFn(backupDir).length;
    } catch {
      // Keep previous backup count on transient FS errors.
    }
    return cachedBackupsCount;
  }

  function checkWalAlert(bytes, source = 'deep_health') {
    const overLimit = bytes > walLimitBytes;
    if (overLimit && !lastWalWarnedOverLimit) {
      onWarn(`[WAL_ALERT] source=${source} walBytes=${bytes} limitBytes=${walLimitBytes} db=${basename(String(dbPath))}`);
    }
    lastWalWarnedOverLimit = overLimit;
    return overLimit;
  }

  function refreshSnapshot({ allowCheckpoint = true, source = 'deep_health' } = {}) {
    let walBytes = readWalBytesDirect();
    if (allowCheckpoint && walBytes > walLimitBytes && !getWalStopped() && !isMemoryDb()) {
      const now = nowFn();
      if (now - getLastWalSuccessAt() >= walHealthCooldownMs && now - lastWalHealthAttemptAt >= walHealthCooldownMs) {
        lastWalHealthAttemptAt = now;
        runAutoCheckpoint('health_fallback');
        walBytes = readWalBytesDirect();
      }
    }
    cachedWalBytes = walBytes;
    cachedWalOverLimit = checkWalAlert(walBytes, source);
    refreshBackupsCount();
    return {
      walBytes: cachedWalBytes,
      walOverLimit: cachedWalOverLimit,
      backupsCount: cachedBackupsCount,
    };
  }

  function buildPayload({ walBytes, walOverLimit, backupsCount }) {
    const cachedQc = integrityQc.getCached();
    const integrity = cachedQc.integrity;
    const tables = cachedQc.tables;
    const key = String(process.env.P1_LLM_API_KEY || '').trim();
    const base = String(process.env.P1_LLM_BASE_URL || '').trim();
    return {
      ok: integrity === 'ok',
      version: appVersion,
      uptimeSec: Math.round((nowFn() - startedAt) / 1000),
      nodeVersion: process.version,
      pid: process.pid,
      db: {
        path: dbPath,
        integrity,
        walBytes,
        walOverLimit,
        tables,
        walAutocheckpoint: 200,
        autoCheckpointRan: Boolean(getAutoCheckpointRan()),
        kvOversized: [...kvOversizedMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([k, bytes]) => ({ key: k, bytes })),
        checkedAt: cachedQc.checkedAt || 0,
      },
      llm: {
        configured: Boolean(key && base),
        baseUrlPresent: Boolean(base),
        model: process.env.P1_LLM_MODEL || '',
      },
      routes: { safeMode: process.env.P1_SAFE_MODE === '1' },
      backupsCount,
    };
  }

  // Hot health: zero SQLite statements (never calls db.prepare or db.exec).
  // Reads process liveness + cached deep integrity snapshot, plus cheap statSync
  // for WAL bytes and directory listing for backup count. When WAL is over limit,
  // invokes the existing cooldown-gated checkpoint fallback (no-op unless over limit).
  function getHotHealth() {
    let walBytes = readWalBytesDirect();
    if (walBytes > walLimitBytes && !getWalStopped() && !isMemoryDb()) {
      const now = nowFn();
      if (now - getLastWalSuccessAt() >= walHealthCooldownMs && now - lastWalHealthAttemptAt >= walHealthCooldownMs) {
        lastWalHealthAttemptAt = now;
        runAutoCheckpoint('health_fallback');
        walBytes = readWalBytesDirect();
      }
    }
    cachedWalBytes = walBytes;
    cachedWalOverLimit = checkWalAlert(walBytes, 'health');
    refreshBackupsCount();
    return buildPayload({
      walBytes: cachedWalBytes,
      walOverLimit: cachedWalOverLimit,
      backupsCount: cachedBackupsCount,
    });
  }

  // Deep health: refreshes WAL stats, backup count, optional checkpoint fallback,
  // and optionally kicks the background worker integrity check.
  function runDeepHealth({ triggerIntegrity = false } = {}) {
    const snap = refreshSnapshot({ allowCheckpoint: true, source: 'deep_health' });
    if (triggerIntegrity) integrityQc.refresh?.();
    return buildPayload(snap);
  }

  function start() {
    if (stopped || deepTimer !== null) return;
    refreshSnapshot({ allowCheckpoint: false, source: 'startup' });
    if (walRefreshIntervalMs > 0) {
      deepTimer = setIntervalFn(() => {
        if (!stopped) refreshSnapshot({ allowCheckpoint: true, source: 'interval' });
      }, walRefreshIntervalMs);
      deepTimer?.unref?.();
    }
  }

  function stop() {
    stopped = true;
    if (deepTimer !== null) {
      clearIntervalFn(deepTimer);
      deepTimer = null;
    }
  }

  // Populate initial cache immediately so the very first /api/health has valid values.
  refreshSnapshot({ allowCheckpoint: false, source: 'startup' });

  return {
    getHotHealth,
    runDeepHealth,
    refreshSnapshot,
    checkWalAlert,
    start,
    stop,
  };
}
