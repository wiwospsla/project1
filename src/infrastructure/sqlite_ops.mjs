// src/infrastructure/sqlite_ops.mjs - SQLite checkpoint, backup, verify and restore. Node built-ins only.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE']);
const BACKUP_RE = /^p1_.*\.sqlite$/;
let seq = 0;

function sha256File(path) {
  return crypto.createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readSidecar(path) {
  const side = `${path}.sha256`;
  if (!existsSync(side)) return null;
  const m = readFileSync(side, 'utf8').trim().match(/^([0-9a-f]{64})/i);
  return m ? m[1].toLowerCase() : '';
}

function errText(error) {
  return String(error?.message ?? error);
}

export function checkpointSqlite(db, mode = 'TRUNCATE') {
  const m = String(mode).toUpperCase();
  if (!MODES.has(m)) return { ok: false, busy: 0, log: 0, checkpointed: 0, error: 'INVALID_MODE' };
  try {
    const row = db.prepare(`PRAGMA wal_checkpoint(${m})`).get() ?? {};
    const busy = Number(row.busy ?? 0);
    const log = Number(row.log ?? 0);
    const checkpointed = Number(row.checkpointed ?? 0);
    return { ok: busy === 0, busy, log, checkpointed, error: busy ? 'BUSY' : null };
  } catch (error) {
    return { ok: false, busy: 0, log: 0, checkpointed: 0, error: errText(error) };
  }
}

function walSize(dbPath) {
  if (!dbPath || dbPath === ':memory:') return 0;
  try {
    return statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

export function maybeAutoCheckpoint(db, dbPath, { thresholdBytes = 1024 * 1024, mode = 'TRUNCATE' } = {}) {
  const walBytesBefore = walSize(dbPath);
  if (walBytesBefore < thresholdBytes || walBytesBefore === 0) {
    return { ok: true, ran: false, walBytesBefore, walBytesAfter: walBytesBefore, checkpoint: null };
  }
  const checkpoint = checkpointSqlite(db, mode);
  return { ok: checkpoint.ok, ran: true, walBytesBefore, walBytesAfter: walSize(dbPath), checkpoint };
}

function removeIfExists(path) {
  try {
    unlinkSync(path);
  } catch {
    // Missing or locked file: nothing more to do.
  }
}

export function listSqliteBackups(backupDir) {
  if (!existsSync(backupDir)) return [];
  const out = [];
  for (const name of readdirSync(backupDir)) {
    if (!BACKUP_RE.test(name)) continue;
    const path = join(backupDir, name);
    try {
      const st = statSync(path);
      out.push({ name, path, sizeBytes: st.size, mtimeMs: st.mtimeMs, sha256: readSidecar(path) });
    } catch {
      // File vanished between readdir and stat.
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
}

export function backupSqlite(db, backupDir, { label = 'manual', maxBackups = 10 } = {}) {
  try {
    mkdirSync(backupDir, { recursive: true });
    const checkpoint = checkpointSqlite(db);
    const safeLabel = String(label).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'manual';
    const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '_').replace('Z', '');
    seq += 1;
    const backupPath = resolve(backupDir, `p1_${safeLabel}_${stamp}_${String(seq).padStart(3, '0')}.sqlite`);
    const tmpPath = `${backupPath}.tmp`;
    removeIfExists(tmpPath);
    let method = 'vacuum_into';
    try {
      db.prepare('VACUUM INTO ?').run(tmpPath);
    } catch (vacuumError) {
      removeIfExists(tmpPath);
      if (!checkpoint.ok) return { ok: false, error: `BACKUP_FAILED: ${errText(vacuumError)}` };
      const file = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main')?.file;
      if (!file || !existsSync(file)) return { ok: false, error: `BACKUP_FAILED: ${errText(vacuumError)}` };
      copyFileSync(file, tmpPath);
      method = 'copy';
    }
    renameSync(tmpPath, backupPath);
    const sha256 = sha256File(backupPath);
    writeFileSync(`${backupPath}.sha256`, `${sha256}  ${basename(backupPath)}\n`);
    const sizeBytes = statSync(backupPath).size;
    const pruned = [];
    const keep = Math.max(1, Number(maxBackups) || 10);
    for (const old of listSqliteBackups(backupDir).slice(keep)) {
      removeIfExists(old.path);
      removeIfExists(`${old.path}.sha256`);
      pruned.push(old.name);
    }
    return { ok: true, backupPath, sizeBytes, sha256, pruned, method };
  } catch (error) {
    return { ok: false, error: `BACKUP_FAILED: ${errText(error)}` };
  }
}

export function verifySqliteBackup(backupPath) {
  const result = { ok: false, integrity: null, hashMatch: null, tableCount: 0, error: null };
  if (!existsSync(backupPath)) return { ...result, error: 'BACKUP_NOT_FOUND' };
  const expected = readSidecar(backupPath);
  if (expected !== null) result.hashMatch = expected !== '' && expected === sha256File(backupPath);
  let conn;
  try {
    conn = new DatabaseSync(backupPath, { readOnly: true });
    const rows = conn.prepare('PRAGMA integrity_check').all();
    result.integrity = rows.map((r) => Object.values(r)[0]).join('; ');
    result.tableCount = Number(
      conn.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get().n,
    );
  } catch (error) {
    result.integrity = null;
    result.error = errText(error);
  } finally {
    try {
      conn?.close();
    } catch {
      // Ignore close failure on unreadable file.
    }
  }
  if (!result.error && result.hashMatch === false) result.error = 'HASH_MISMATCH';
  if (!result.error && result.integrity !== 'ok') result.error = 'INTEGRITY_FAILED';
  result.ok = !result.error;
  return result;
}

export function restoreSqliteBackup(backupPath, targetDbPath) {
  const verify = verifySqliteBackup(backupPath);
  if (!verify.ok) return { ok: false, error: `BACKUP_INVALID: ${verify.error}`, verify };
  try {
    mkdirSync(dirname(targetDbPath), { recursive: true });
    let safetyCopy = null;
    if (existsSync(targetDbPath)) {
      try {
        const conn = new DatabaseSync(targetDbPath);
        checkpointSqlite(conn);
        conn.close();
      } catch {
        // Target may be unreadable; the raw copy below still preserves it.
      }
      safetyCopy = `${targetDbPath}.pre-restore-${Date.now()}-${++seq}.bak`;
      copyFileSync(targetDbPath, safetyCopy);
    }
    const tmpPath = `${targetDbPath}.restore-${process.pid}.tmp`;
    copyFileSync(backupPath, tmpPath);
    renameSync(tmpPath, targetDbPath);
    removeIfExists(`${targetDbPath}-wal`);
    removeIfExists(`${targetDbPath}-shm`);
    return { ok: true, targetDbPath, safetyCopy, verify };
  } catch (error) {
    return { ok: false, error: `RESTORE_FAILED: ${errText(error)}`, verify };
  }
}
