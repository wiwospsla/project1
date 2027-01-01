import { checkpointSqlite, backupSqlite, listSqliteBackups } from '../../infrastructure/sqlite_ops.mjs';
import { FULL_BACKUP_LIMITS, PRIVACY_NOTICE } from '../../core/full_backup.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';

const MAX_PORTABLE_UPLOAD_BYTES = 34 * 1024 * 1024;

async function readLargeJson(request, maxBytes = MAX_PORTABLE_UPLOAD_BYTES) {
  let body = '';
  let size = 0;
  request.setEncoding('utf8');
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += Buffer.byteLength(chunk, 'utf8');
    if (size > maxBytes) {
      request.resume();
      throw new RangeError('BODY_TOO_LARGE');
    }
    body += chunk;
  }
  const value = JSON.parse(body || '{}');
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyntaxError('Expected a JSON object');
  }
  return value;
}

function rejectClientPathFields(body) {
  if (!body || typeof body !== 'object') return null;
  const forbidden = ['targetPath', 'targetDir', 'outputDir', 'backupDir', 'recoveryDir', 'dbPath', 'assetsDir', 'path', 'dir', 'dest'];
  for (const k of forbidden) {
    if (Object.hasOwn(body, k) && body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== '') {
      return k;
    }
  }
  return null;
}

function statusForBackupError(code) {
  if (code === 'BACKUP_NOT_FOUND') return 404;
  if (code === 'BACKUP_ALREADY_EXISTS') return 409;
  if (code === 'CONFIRM_REQUIRED') return 400;
  if (code === 'PORTABLE_TOO_LARGE') return 413;
  if (code === 'FULL_BACKUP_FAILED' || code === 'SQLITE_BACKUP_FAILED' || code === 'RESTORE_FAILED') return 500;
  return 400;
}

// Ops/health routes. ctx: { db, backupDir, fullBackupStore, diag, healthReport, sendJson, readBody }.
// Returns true when the request was handled, false so the caller can continue routing.
export async function handleOpsRoute({ method, pathname, request, response, ctx }) {
  const { db, backupDir, fullBackupStore, diag, healthReport, sendJson, readBody, getKv } = ctx;

  if (method === 'GET' && pathname === '/api/health') {
    sendJson(response, 200, healthReport());
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/checkpoint') {
    const gate = evaluateModuleGate(getKv, 'backup', ['sqlite_checkpoint']);
    if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
    const result = checkpointSqlite(db);
    sendJson(response, result.ok ? 200 : 500, result);
    return true;
  }

  // Legacy SQLite-only backup API (kept fully compatible).
  if (method === 'POST' && pathname === '/api/ops/backup') {
    const gate = evaluateModuleGate(getKv, 'backup', ['sqlite_backup']);
    if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
    const result = backupSqlite(db, backupDir, { label: 'manual' });
    sendJson(response, result.ok ? 200 : 500, result);
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/backups') {
    sendJson(response, 200, { ok: true, backups: listSqliteBackups(backupDir) });
    return true;
  }

  // Module 12: Full local private backup / verify / preview / download / import / isolated restore.
  if (fullBackupStore && pathname.startsWith('/api/ops/full-backup')) {
    if (method === 'GET' && pathname === '/api/ops/full-backups') {
      sendJson(response, 200, {
        ok: true,
        kind: 'private_full_environment',
        privacyNotice: PRIVACY_NOTICE,
        limits: FULL_BACKUP_LIMITS,
        backups: fullBackupStore.listFullBackups(),
        recoveries: fullBackupStore.listRecoveries(),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/ops/full-backup') {
      const gate = evaluateModuleGate(getKv, 'backup', ['full_backup_create']);
      if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
      let body = {};
      try {
        body = readBody ? await readBody(request, true) : {};
      } catch (err) {
        sendJson(response, err instanceof RangeError ? 413 : 400, {
          ok: false,
          code: err instanceof RangeError ? 'BODY_TOO_LARGE' : 'INVALID_JSON',
          error: '请求体无效。',
        });
        return true;
      }
      const badField = rejectClientPathFields(body);
      if (badField) {
        sendJson(response, 400, {
          ok: false,
          code: 'CLIENT_PATH_FORBIDDEN',
          error: `禁止由客户端指定文件系统路径字段：${badField}`,
        });
        return true;
      }
      const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : 'manual';
      const result = fullBackupStore.createFullBackup({ label });
      sendJson(response, result.ok ? 200 : statusForBackupError(result.code), result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/ops/full-backup/verify') {
      let body = {};
      try {
        body = readBody ? await readBody(request, true) : {};
      } catch {
        sendJson(response, 400, { ok: false, code: 'INVALID_JSON', error: '请求体无效。' });
        return true;
      }
      const badField = rejectClientPathFields(body);
      if (badField) {
        sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
        return true;
      }
      const result = fullBackupStore.verifyFullBackup(String(body?.backupId || ''));
      sendJson(response, result.ok ? 200 : statusForBackupError(result.code), result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/ops/full-backup/preview') {
      const params = new URL(request.url, 'http://127.0.0.1').searchParams;
      const backupId = String(params.get('backupId') || '');
      const result = fullBackupStore.previewFullBackup(backupId);
      sendJson(response, result.manifest || result.summary ? 200 : statusForBackupError(result.code), result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/ops/full-backup/download') {
      const params = new URL(request.url, 'http://127.0.0.1').searchParams;
      const backupId = String(params.get('backupId') || '');
      const result = fullBackupStore.exportPortableBackup(backupId);
      if (!result.ok) {
        sendJson(response, statusForBackupError(result.code), result);
        return true;
      }
      const payload = JSON.stringify(result.envelope);
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${result.filename}"`,
        'X-P1-Backup-Kind': 'private_full_portable',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(payload);
      return true;
    }

    if (method === 'POST' && pathname === '/api/ops/full-backup/import') {
      const gate = evaluateModuleGate(getKv, 'backup', ['full_backup_import']);
      if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
      let body;
      try {
        body = await readLargeJson(request);
      } catch (err) {
        sendJson(response, err instanceof RangeError ? 413 : 400, {
          ok: false,
          code: err instanceof RangeError ? 'BODY_TOO_LARGE' : 'INVALID_JSON',
          error: err instanceof RangeError ? '导入文件过大。' : '导入文件不是有效 JSON。',
        });
        return true;
      }
      const badField = rejectClientPathFields(body);
      if (badField) {
        sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
        return true;
      }
      const envelope = body?.bundle && typeof body.bundle === 'object' ? body.bundle : body;
      const result = fullBackupStore.importPortableBackup(envelope, { label: String(body?.label || '') });
      sendJson(response, result.ok ? 200 : statusForBackupError(result.code), result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/ops/full-backup/restore') {
      const gate = evaluateModuleGate(getKv, 'backup', ['full_backup_restore']);
      if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
      let body = {};
      try {
        body = readBody ? await readBody(request, true) : {};
      } catch {
        sendJson(response, 400, { ok: false, code: 'INVALID_JSON', error: '请求体无效。' });
        return true;
      }
      const badField = rejectClientPathFields(body);
      if (badField) {
        sendJson(response, 400, {
          ok: false,
          code: 'CLIENT_PATH_FORBIDDEN',
          error: `恢复目标必须由服务端分配为新隔离目录，禁止指定：${badField}`,
        });
        return true;
      }
      const result = fullBackupStore.restoreToIsolatedCopy(String(body?.backupId || ''), {
        confirm: body?.confirm === true,
        label: String(body?.label || ''),
      });
      sendJson(response, result.ok ? 200 : statusForBackupError(result.code), result);
      return true;
    }
  }

  if (method === 'GET' && pathname === '/api/ops/diagnostics') {
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    const limit = Number(params.get('limit')) || 50;
    const level = params.get('level') || undefined;
    sendJson(response, 200, { ok: true, counts: diag.counts(), entries: diag.list({ limit, level }) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/diagnostics/export') {
    const h = healthReport();
    const bundle = diag.exportBundle({
      meta: {
        version: h.version, nodeVersion: h.nodeVersion, dbIntegrity: h.db.integrity,
        safeMode: h.routes.safeMode, llmConfigured: h.llm.configured,
      },
    });
    const body = JSON.stringify({ ok: true, version: h.version, uptimeSec: h.uptimeSec, ...bundle });
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="p1-diagnostics.json"',
    });
    response.end(body);
    return true;
  }

  return false;
}
