import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { checkpointSqlite, backupSqlite, listSqliteBackups } from '../../infrastructure/sqlite_ops.mjs';
import {
  FULL_BACKUP_LIMITS,
  FULL_BACKUP_PORTABLE_SCHEMA,
  PRIVACY_NOTICE,
  PUBLIC_EXPORT_SCHEMA,
  findSecretKeysInObject,
  validateManifestStructure,
  validatePortableEnvelope,
} from '../../core/full_backup.mjs';
import {
  PACK_EXT,
  PACK_KIND_PRIVATE_FULL,
  PACK_KIND_PUBLIC_WORK,
  PACK_MIME,
  migratePackManifest,
  packExtForKind,
  packToZip,
  packTypeForKind,
  unpackZip,
  validatePackKind,
} from '../../core/backup_pack.mjs';
import { applyPackImport, planPackImport } from '../../core/pack_import.mjs';
import { applyBigRowRewriteToDb, planBigRowRewrite, readRowValue } from '../../core/kv_compact.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';
import { markRequestActivity } from '../../infrastructure/memory_store_sqlite.mjs';

const MAX_PORTABLE_UPLOAD_BYTES = 34 * 1024 * 1024;
const DEFAULT_PACK_IMPORTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../artifacts/pack-imports');
const DEFAULT_KV_COMPACT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../artifacts');
const FFLATE_VENDOR_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../static/vendor/fflate/fflate.min.js');

function isAllowedIsolatedDbPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: false, code: 'INVALID_TARGET_PATH' };
  if (rawPath.includes('\0') || !isAbsolute(rawPath)) return { ok: false, code: 'INVALID_TARGET_PATH' };
  const normalized = resolve(rawPath);
  const lower = normalized.toLowerCase();
  if (!lower.endsWith('.sqlite') && !lower.endsWith('.db')) {
    return { ok: false, code: 'INVALID_TARGET_PATH' };
  }
  const allowedRoots = [
    resolve(tmpdir()),
    DEFAULT_KV_COMPACT_ROOT,
  ].map((p) => p.toLowerCase().replace(/[\\/]+$/, '') + (process.platform === 'win32' ? '\\' : '/'));
  const isUnderAllowed = allowedRoots.some((prefix) => lower.startsWith(prefix));
  if (!isUnderAllowed) return { ok: false, code: 'TARGET_PATH_FORBIDDEN' };
  return { ok: true, dbPath: normalized };
}
let cachedFflate = null;

function loadFflate() {
  if (cachedFflate) return cachedFflate;
  const code = readFileSync(FFLATE_VENDOR_PATH, 'utf8');
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint16Array,
    Int32Array,
    Date,
    Math,
    Array,
    Object,
    Error,
    String,
    Number,
    ArrayBuffer,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'fflate.min.js', timeout: 5000 });
  if (mod.exports && typeof mod.exports.zipSync === 'function' && typeof mod.exports.unzipSync === 'function') {
    cachedFflate = mod.exports;
    return cachedFflate;
  }
  throw new Error('FFLATE_LOAD_FAILED');
}

async function readBinaryBody(request, maxBytes = FULL_BACKUP_LIMITS.maxPortableTotalBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      request.resume();
      throw new RangeError('BODY_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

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

function decodeBytesByPath(rawMap) {
  if (!rawMap || typeof rawMap !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v === 'string') {
      out[k] = new Uint8Array(Buffer.from(v, 'base64'));
    } else if (v && typeof v === 'object' && typeof v.dataBase64 === 'string') {
      out[k] = new Uint8Array(Buffer.from(v.dataBase64, 'base64'));
    } else if (v && typeof v === 'object' && typeof v.content === 'string') {
      out[k] = new Uint8Array(Buffer.from(v.content, 'utf8'));
    } else if (Array.isArray(v)) {
      out[k] = new Uint8Array(v);
    }
  }
  return out;
}

function resolvePackImportsRoot(ctx) {
  if (ctx && typeof ctx.packImportsDir === 'string' && ctx.packImportsDir.trim()) {
    return resolve(ctx.packImportsDir.trim());
  }
  if (ctx && typeof ctx.backupDir === 'string' && ctx.backupDir.trim()) {
    return resolve(dirname(ctx.backupDir.trim()), 'pack-imports');
  }
  return DEFAULT_PACK_IMPORTS_DIR;
}

function createFsImportStore(rootDir) {
  const safePath = (key) => {
    if (typeof key !== 'string' || !key.startsWith('imports/')) {
      throw new Error('NON_ISOLATED_KEY');
    }
    const rel = key.slice('imports/'.length);
    const full = resolve(rootDir, rel);
    const rootResolved = resolve(rootDir);
    if (!full.startsWith(`${rootResolved}\\`) && !full.startsWith(`${rootResolved}/`) && full !== rootResolved) {
      throw new Error('PATH_TRAVERSAL');
    }
    return full;
  };
  return {
    has(key) {
      try {
        statSync(safePath(key));
        return true;
      } catch {
        return false;
      }
    },
    get(key) {
      try {
        return readFileSync(safePath(key));
      } catch {
        return undefined;
      }
    },
    set(key, val) {
      const full = safePath(key);
      mkdirSync(dirname(full), { recursive: true });
      const buf = typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val);
      writeFileSync(full, buf);
    },
  };
}

function listImportedFiles(rootDir, importId) {
  const dir = resolve(rootDir, String(importId || ''));
  const files = [];
  const walk = (cur, prefix) => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(cur, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        const st = statSync(full);
        files.push({ path: `imports/${importId}/${rel}`, bytes: st.size });
      }
    }
  };
  walk(dir, '');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

// Ops/health routes. ctx: { db, backupDir, fullBackupStore, diag, healthReport, sendJson, readBody }.
// Returns true when the request was handled, false so the caller can continue routing.
export async function handleOpsRoute({ method, pathname, request, response, ctx }) {
  const { db, backupDir, fullBackupStore, diag, healthReport, deepHealthReport, sendJson, readBody, getKv } = ctx;

  if (method === 'GET' && pathname === '/api/health') {
    markRequestActivity();
    sendJson(response, 200, healthReport());
    return true;
  }

  if (method === 'GET' && pathname === '/api/health/deep') {
    markRequestActivity();
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    const triggerIntegrity = params.get('refresh') === '1' || params.get('trigger') === '1';
    const report = typeof deepHealthReport === 'function'
      ? deepHealthReport({ triggerIntegrity })
      : healthReport();
    sendJson(response, 200, report);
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

    // R6 T3: Private full backup ZIP (.p1pack) export/import (leaves envelope endpoints untouched).
    if (method === 'GET' && pathname === '/api/ops/full-backup/download-zip') {
      const params = new URL(request.url, 'http://127.0.0.1').searchParams;
      const backupId = String(params.get('backupId') || '');
      const result = fullBackupStore.exportPortableBackup(backupId);
      if (!result.ok) {
        sendJson(response, statusForBackupError(result.code), result);
        return true;
      }
      const env = result.envelope;
      const m = env.manifest;
      const entries = [
        { path: m.sqlite.path, bytes: Buffer.from(env.sqliteBase64, 'base64') },
        ...env.assetPayloads.map((a) => ({ path: a.path, bytes: Buffer.from(a.dataBase64, 'base64') })),
        { path: 'backup_manifest.json', bytes: Buffer.from(JSON.stringify(m, null, 2), 'utf8') },
      ];
      const fflate = loadFflate();
      const packed = packToZip(fflate, {
        kind: PACK_KIND_PRIVATE_FULL,
        createdAt: m.createdAtIso || new Date(Number(m.createdAt) || 0).toISOString(),
        generator: `p1 ${String(m.appVersion || '1.0')}`,
        sourceSchema: FULL_BACKUP_PORTABLE_SCHEMA,
      }, entries, { expectedKind: PACK_KIND_PRIVATE_FULL });
      if (!packed.ok) {
        sendJson(response, statusForBackupError(packed.code), packed);
        return true;
      }
      if (packed.manifest?.kind !== PACK_KIND_PRIVATE_FULL) {
        sendJson(response, 500, {
          ok: false,
          code: 'PACK_KIND_MISMATCH',
          error: '导出包 manifest.kind 与私有全量端点不一致。',
        });
        return true;
      }
      const filename = `${backupId}${PACK_EXT}`;
      response.writeHead(200, {
        'Content-Type': PACK_MIME,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-P1-Pack-Kind': PACK_KIND_PRIVATE_FULL,
        'X-P1-Source-Schema': FULL_BACKUP_PORTABLE_SCHEMA,
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(Buffer.from(packed.bytes));
      return true;
    }

    if (method === 'POST' && pathname === '/api/ops/full-backup/import-zip') {
      const gate = evaluateModuleGate(getKv, 'backup', ['full_backup_import_zip']);
      if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
      let rawBytes;
      try {
        rawBytes = await readBinaryBody(request);
      } catch (err) {
        sendJson(response, err instanceof RangeError ? 413 : 400, {
          ok: false,
          code: err instanceof RangeError ? 'BODY_TOO_LARGE' : 'INVALID_ZIP',
          error: err instanceof RangeError ? '导入 ZIP 包过大。' : '导入 ZIP 请求体无效。',
        });
        return true;
      }
      const fflate = loadFflate();
      const unpacked = unpackZip(fflate, rawBytes, { expectedKind: PACK_KIND_PRIVATE_FULL });
      if (!unpacked.ok) {
        sendJson(response, statusForBackupError(unpacked.code), unpacked);
        return true;
      }
      if (unpacked.manifest.kind !== PACK_KIND_PRIVATE_FULL) {
        sendJson(response, 400, {
          ok: false,
          code: 'NOT_A_FULL_BACKUP',
          error: '公开成品包不能作为私有全量备份导入。',
        });
        return true;
      }
      const byRel = new Map(unpacked.entries.map((e) => [e.relPath, e.bytes]));
      const bmBytes = byRel.get('backup_manifest.json');
      if (!bmBytes) {
        sendJson(response, 400, { ok: false, code: 'MISSING_BACKUP_MANIFEST', error: 'ZIP 缺少 backup_manifest.json。' });
        return true;
      }
      let backupManifest;
      try {
        backupManifest = JSON.parse(Buffer.from(bmBytes).toString('utf8'));
      } catch {
        sendJson(response, 400, { ok: false, code: 'INVALID_MANIFEST', error: 'backup_manifest.json 不是有效 JSON。' });
        return true;
      }
      const mCheck = validateManifestStructure(backupManifest);
      if (!mCheck.ok) {
        sendJson(response, 400, { ok: false, code: mCheck.code, error: mCheck.errors[0] || '清单校验失败。', details: mCheck });
        return true;
      }
      const sqBytes = byRel.get(backupManifest.sqlite.path);
      if (!sqBytes) {
        sendJson(response, 400, { ok: false, code: 'MISSING_SQLITE_PAYLOAD', error: 'ZIP 缺少 SQLite 快照条目。' });
        return true;
      }
      const assetPayloads = [];
      for (const a of backupManifest.assets) {
        const ab = byRel.get(a.path);
        if (!ab) {
          sendJson(response, 400, { ok: false, code: 'MISSING_ASSET', error: `ZIP 缺少素材条目：${a.path}` });
          return true;
        }
        assetPayloads.push({
          assetId: a.assetId,
          storedName: a.storedName,
          path: a.path,
          mime: a.mime,
          sha256: a.sha256,
          sizeBytes: ab.byteLength,
          dataBase64: Buffer.from(ab).toString('base64'),
        });
      }
      const envelope = {
        schema: FULL_BACKUP_PORTABLE_SCHEMA,
        schemaVersion: backupManifest.schemaVersion,
        kind: 'private_full_portable',
        visibility: 'private_local_only',
        privacyNotice: PRIVACY_NOTICE,
        manifest: backupManifest,
        sqliteBase64: Buffer.from(sqBytes).toString('base64'),
        assetPayloads,
      };
      const envCheck = validatePortableEnvelope(envelope);
      if (!envCheck.ok) {
        sendJson(response, 400, envCheck);
        return true;
      }
      const params = new URL(request.url, 'http://127.0.0.1').searchParams;
      const result = fullBackupStore.importPortableBackup(envelope, { label: String(params.get('label') || '') });
      sendJson(response, result.ok ? 200 : statusForBackupError(result.code), result);
      return true;
    }
  }

  // R6 T3: Public work ZIP (.p1pack) export/import (strictly forbids db/ entries and secrets).
  if (method === 'POST' && pathname === '/api/ops/public-pack/export-zip') {
    const gate = evaluateModuleGate(getKv, 'backup', ['public_pack_export_zip']);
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
      sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
      return true;
    }
    const secretHits = findSecretKeysInObject(body, 'request');
    if (secretHits.length > 0) {
      sendJson(response, 400, {
        ok: false,
        code: 'SECRET_DETECTED',
        error: `公开包导出检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})，已拒绝导出。`,
        secretHits,
      });
      return true;
    }
    const workObj = body?.work && typeof body.work === 'object' ? body.work : {};
    const workSecretHits = findSecretKeysInObject(workObj, 'work');
    if (workSecretHits.length > 0) {
      sendJson(response, 400, {
        ok: false,
        code: 'SECRET_DETECTED',
        error: `公开作品检测到疑似凭证 (${workSecretHits.map((h) => h.path).slice(0, 3).join(', ')})，已拒绝导出。`,
        secretHits: workSecretHits,
      });
      return true;
    }
    const workPayload = {
      schema: PUBLIC_EXPORT_SCHEMA,
      kind: 'public_share',
      title: String(workObj.title || body?.title || 'untitled'),
      work: workObj,
    };
    const entries = [
      { path: 'work.json', bytes: Buffer.from(JSON.stringify(workPayload, null, 2), 'utf8') },
    ];
    if (Array.isArray(body?.assets)) {
      for (const a of body.assets) {
        if (!a || typeof a !== 'object') continue;
        const assetPath = String(a.path || '');
        const rawBytes = typeof a.dataBase64 === 'string'
          ? Buffer.from(a.dataBase64, 'base64')
          : typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : null;
        if (!rawBytes) continue;
        entries.push({ path: assetPath, bytes: rawBytes });
      }
    }
    const fflate = loadFflate();
    const createdAt = typeof body?.createdAt === 'string' && body.createdAt.trim()
      ? body.createdAt.trim()
      : new Date().toISOString();
    const packed = packToZip(fflate, {
      kind: PACK_KIND_PUBLIC_WORK,
      createdAt,
      generator: `p1 ${String(healthReport?.()?.version || '1.0')}`,
      sourceSchema: PUBLIC_EXPORT_SCHEMA,
    }, entries, { expectedKind: PACK_KIND_PUBLIC_WORK });
    if (!packed.ok) {
      sendJson(response, statusForBackupError(packed.code), packed);
      return true;
    }
    if (packed.manifest?.kind !== PACK_KIND_PUBLIC_WORK) {
      sendJson(response, 500, {
        ok: false,
        code: 'PACK_KIND_MISMATCH',
        error: '导出包 manifest.kind 与公开作品端点不一致。',
      });
      return true;
    }
    const safeName = String(body?.name || workObj.title || 'work')
      .replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'work';
    response.writeHead(200, {
      'Content-Type': PACK_MIME,
      'Content-Disposition': `attachment; filename="${safeName}${PACK_EXT}"`,
      'X-P1-Pack-Kind': PACK_KIND_PUBLIC_WORK,
      'X-P1-Source-Schema': PUBLIC_EXPORT_SCHEMA,
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(Buffer.from(packed.bytes));
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/public-pack/import-zip') {
    const gate = evaluateModuleGate(getKv, 'backup', ['public_pack_import_zip']);
    if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
    let rawBytes;
    try {
      rawBytes = await readBinaryBody(request);
    } catch (err) {
      sendJson(response, err instanceof RangeError ? 413 : 400, {
        ok: false,
        code: err instanceof RangeError ? 'BODY_TOO_LARGE' : 'INVALID_ZIP',
        error: err instanceof RangeError ? '导入 ZIP 包过大。' : '导入 ZIP 请求体无效。',
      });
      return true;
    }
    const fflate = loadFflate();
    const unpacked = unpackZip(fflate, rawBytes, { expectedKind: PACK_KIND_PUBLIC_WORK });
    if (!unpacked.ok) {
      sendJson(response, statusForBackupError(unpacked.code), unpacked);
      return true;
    }
    if (unpacked.manifest.kind !== PACK_KIND_PUBLIC_WORK) {
      sendJson(response, 400, {
        ok: false,
        code: 'NOT_A_PUBLIC_PACK',
        error: '私有全量备份不能作为公开作品包导入。',
      });
      return true;
    }
    sendJson(response, 200, {
      ok: true,
      kind: unpacked.manifest.kind,
      sourceSchema: unpacked.manifest.sourceSchema,
      manifest: unpacked.manifest,
      entryPaths: unpacked.entries.map((e) => e.path),
    });
    return true;
  }

  // R10 Phase 4: Typed project packages (.p1oc/.p1life/.p1style/.p1story/.p1board).
  if (method === 'POST' && pathname === '/api/ops/typed-pack/export-zip') {
    const gate = evaluateModuleGate(getKv, 'backup', ['typed_pack_export_zip']);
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
    const kindCheck = validatePackKind(body?.kind);
    if (!kindCheck.ok) {
      sendJson(response, 400, {
        ok: false,
        code: 'UNKNOWN_PACK_KIND',
        error: `未知的包类型 kind：${String(body?.kind || 'missing')}`,
      });
      return true;
    }
    const badField = rejectClientPathFields(body);
    if (badField) {
      sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
      return true;
    }
    const secretHits = findSecretKeysInObject(body, 'request');
    if (secretHits.length > 0) {
      sendJson(response, 400, {
        ok: false,
        code: 'SECRET_DETECTED',
        error: `类型包导出检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})，已拒绝导出。`,
        secretHits,
      });
      return true;
    }
    const rawEntries = Array.isArray(body?.entries) ? body.entries : null;
    if (!rawEntries) {
      sendJson(response, 400, { ok: false, code: 'INVALID_ENTRIES', error: 'entries 必须是数组。' });
      return true;
    }
    const entries = [];
    for (let i = 0; i < rawEntries.length; i += 1) {
      const item = rawEntries[i];
      if (!item || typeof item !== 'object') {
        sendJson(response, 400, { ok: false, code: 'INVALID_ENTRIES', error: `entries[${i}] 不是有效对象。` });
        return true;
      }
      const rawBytes = typeof item.dataBase64 === 'string'
        ? Buffer.from(item.dataBase64, 'base64')
        : typeof item.content === 'string'
          ? Buffer.from(item.content, 'utf8')
          : item.bytes !== undefined
            ? Buffer.from(item.bytes)
            : item.data !== undefined && typeof item.data === 'object'
              ? Buffer.from(JSON.stringify(item.data), 'utf8')
              : null;
      if (!rawBytes) {
        sendJson(response, 400, { ok: false, code: 'INVALID_ENTRIES', error: `entries[${i}] 缺少有效内容。` });
        return true;
      }
      entries.push({ path: String(item.path || ''), bytes: rawBytes });
    }
    const fflate = loadFflate();
    const mIn = body?.manifest && typeof body.manifest === 'object' ? body.manifest : {};
    const createdAt = typeof (mIn.createdAt || body?.createdAt) === 'string'
      && String(mIn.createdAt || body?.createdAt).trim()
      ? String(mIn.createdAt || body?.createdAt).trim()
      : new Date().toISOString();
    const packed = packToZip(fflate, {
      kind: body.kind,
      createdAt,
      generator: String(mIn.generator || `p1 ${String(healthReport?.()?.version || '1.0')}`),
      sourceSchema: mIn.sourceSchema || undefined,
    }, entries, { expectedKind: body.kind });
    if (!packed.ok) {
      sendJson(response, statusForBackupError(packed.code), packed);
      return true;
    }
    if (packed.manifest?.kind !== body.kind) {
      sendJson(response, 500, {
        ok: false,
        code: 'PACK_KIND_MISMATCH',
        error: '导出包 manifest.kind 与请求类型不一致。',
      });
      return true;
    }
    const ext = packExtForKind(body.kind) || PACK_EXT;
    const typed = packTypeForKind(body.kind);
    const safeName = String(body?.name || mIn.title || mIn.label || body.kind)
      .replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'pack';
    response.writeHead(200, {
      'Content-Type': PACK_MIME,
      'Content-Disposition': `attachment; filename="${safeName}${ext}"`,
      'X-P1-Pack-Kind': body.kind,
      'X-P1-Pack-Ext': ext,
      'X-P1-Source-Schema': packed.manifest.sourceSchema,
      ...(typed ? { 'X-P1-Pack-Version': typed.version } : {}),
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(Buffer.from(packed.bytes));
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/typed-pack/import-zip') {
    const gate = evaluateModuleGate(getKv, 'backup', ['typed_pack_import_zip']);
    if (!gate.ok) { sendJson(response, gate.status, gate); return true; }
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    let expectedKind = params.get('expectedKind') || undefined;
    const contentType = String(request.headers['content-type'] || '').toLowerCase();
    let rawBytes;
    try {
      if (contentType.includes('application/json')) {
        const body = readBody ? await readBody(request, true) : {};
        if (!expectedKind && typeof body?.expectedKind === 'string' && body.expectedKind.trim()) {
          expectedKind = body.expectedKind.trim();
        }
        if (typeof body?.zipBase64 !== 'string' || !body.zipBase64.trim()) {
          sendJson(response, 400, { ok: false, code: 'INVALID_ZIP', error: '缺少 zipBase64。' });
          return true;
        }
        rawBytes = new Uint8Array(Buffer.from(body.zipBase64, 'base64'));
      } else {
        rawBytes = await readBinaryBody(request);
      }
    } catch (err) {
      sendJson(response, err instanceof RangeError ? 413 : 400, {
        ok: false,
        code: err instanceof RangeError ? 'BODY_TOO_LARGE' : 'INVALID_ZIP',
        error: err instanceof RangeError ? '导入 ZIP 包过大。' : '导入 ZIP 请求体无效。',
      });
      return true;
    }
    if (expectedKind) {
      const kindCheck = validatePackKind(expectedKind);
      if (!kindCheck.ok) {
        sendJson(response, 400, {
          ok: false,
          code: 'UNKNOWN_PACK_KIND',
          error: `未知的期望包类型 kind：${expectedKind}`,
        });
        return true;
      }
    }
    const fflate = loadFflate();
    const unpacked = unpackZip(fflate, rawBytes, expectedKind ? { expectedKind } : {});
    if (!unpacked.ok) {
      sendJson(response, statusForBackupError(unpacked.code), unpacked);
      return true;
    }
    const migrated = migratePackManifest(unpacked.manifest);
    if (!migrated.ok) {
      sendJson(response, 400, migrated);
      return true;
    }
    sendJson(response, 200, {
      ok: true,
      kind: migrated.manifest.kind,
      ext: packExtForKind(migrated.manifest.kind) || PACK_EXT,
      sourceSchema: migrated.manifest.sourceSchema,
      manifest: migrated.manifest,
      migration: {
        fromVersion: migrated.fromVersion,
        toVersion: migrated.toVersion,
        migrated: migrated.migrated,
      },
      entryPaths: unpacked.entries.map((e) => e.path),
      entries: unpacked.entries.map((e) => ({
        path: e.path,
        relPath: e.relPath,
        sizeBytes: e.sizeBytes,
        sha256: e.sha256,
        dataBase64: Buffer.from(e.bytes).toString('base64'),
      })),
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/pack-import/preview') {
    let body = {};
    try {
      body = await readLargeJson(request);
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
      sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
      return true;
    }
    let manifest = body?.manifest || null;
    let entries = Array.isArray(body?.entries) ? body.entries : null;
    let bytesByPath = decodeBytesByPath(body?.bytesByPath);
    if (typeof body?.zipBase64 === 'string' && body.zipBase64.trim()) {
      const fflate = loadFflate();
      const rawBytes = new Uint8Array(Buffer.from(body.zipBase64, 'base64'));
      const unpacked = unpackZip(fflate, rawBytes, body?.targetKind ? { expectedKind: body.targetKind } : {});
      if (!unpacked.ok) {
        sendJson(response, statusForBackupError(unpacked.code), unpacked);
        return true;
      }
      manifest = unpacked.manifest;
      entries = unpacked.entries.map((e) => ({ path: e.path, bytes: e.sizeBytes, sha256: e.sha256 }));
      bytesByPath = Object.fromEntries(unpacked.entries.map((e) => [e.path, e.bytes]));
    }
    const planned = planPackImport({
      manifest,
      entries: entries || undefined,
      bytesByPath,
      targetKind: typeof body?.targetKind === 'string' && body.targetKind.trim() ? body.targetKind.trim() : undefined,
    });
    sendJson(response, planned.ok ? 200 : statusForBackupError(planned.code), planned);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/pack-import/apply') {
    let body = {};
    try {
      body = await readLargeJson(request);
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
      sendJson(response, 400, { ok: false, code: 'CLIENT_PATH_FORBIDDEN', error: `禁止传入路径字段：${badField}` });
      return true;
    }
    const rootDir = resolvePackImportsRoot(ctx);
    const store = createFsImportStore(rootDir);
    let bytesByPath = decodeBytesByPath(body?.bytesByPath);
    if (typeof body?.zipBase64 === 'string' && body.zipBase64.trim()) {
      const fflate = loadFflate();
      const rawBytes = new Uint8Array(Buffer.from(body.zipBase64, 'base64'));
      const unpacked = unpackZip(fflate, rawBytes, body?.plan?.kind ? { expectedKind: body.plan.kind } : {});
      if (!unpacked.ok) {
        sendJson(response, statusForBackupError(unpacked.code), unpacked);
        return true;
      }
      bytesByPath = Object.fromEntries(unpacked.entries.map((e) => [e.path, e.bytes]));
    }
    const commandId = typeof body?.commandId === 'string' && body.commandId.trim()
      ? body.commandId.trim()
      : `cmd_${String(body?.plan?.importId || 'import')}`;
    const applied = applyPackImport(body?.plan, { bytesByPath, store }, { commandId });
    if (!applied.ok) {
      sendJson(response, statusForBackupError(applied.code), applied);
      return true;
    }
    const files = listImportedFiles(rootDir, applied.importId);
    sendJson(response, 200, {
      ...applied,
      isolatedDir: `artifacts/pack-imports/${applied.importId}`,
      files,
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/pack-import/list') {
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    const importId = String(params.get('importId') || '').trim();
    if (!/^imp_[a-zA-Z0-9_-]{4,64}$/.test(importId)) {
      sendJson(response, 400, { ok: false, code: 'INVALID_IMPORT_ID', error: 'importId 无效。' });
      return true;
    }
    const rootDir = resolvePackImportsRoot(ctx);
    const files = listImportedFiles(rootDir, importId);
    sendJson(response, 200, { ok: true, importId, files });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/kv-compact/plan') {
    let body = {};
    try {
      body = readBody ? await readBody(request, true) : {};
    } catch {
      body = {};
    }
    let rows = Array.isArray(body?.rows) ? body.rows : [];
    if (!rows.length && db && typeof db.prepare === 'function') {
      try {
        rows = db.prepare('SELECT key, value FROM rp_kv').all();
      } catch {
        rows = [];
      }
    }
    const opts = Number.isFinite(body?.threshold) ? { threshold: Number(body.threshold) } : {};
    const planned = planBigRowRewrite(rows, opts);
    sendJson(response, planned.ok ? 200 : 400, { ...planned, mode: 'plan-only' });
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/kv-compact/apply') {
    let body = {};
    try {
      body = readBody ? await readBody(request, true) : {};
    } catch {
      body = {};
    }
    const rawTarget = typeof body?.targetDbPath === 'string' ? body.targetDbPath.trim() : '';
    if (!rawTarget) {
      sendJson(response, 501, {
        ok: false,
        code: 'PLAN_ONLY',
        mode: 'plan-only',
        error: '在线 rp_kv 自动重写已保持只读禁用；请先使用 /api/ops/kv-compact/plan 预演并由离线维护窗口执行。',
      });
      return true;
    }
    const checked = isAllowedIsolatedDbPath(rawTarget);
    if (!checked.ok) {
      sendJson(response, 403, {
        ok: false,
        code: checked.code,
        error: 'targetDbPath 必须位于临时目录或 artifacts/ 隔离目录内，且为 .sqlite/.db 文件。',
      });
      return true;
    }
    if (!existsSync(checked.dbPath)) {
      sendJson(response, 404, {
        ok: false,
        code: 'TARGET_DB_NOT_FOUND',
        error: '指定的隔离副本数据库不存在。',
      });
      return true;
    }
    let copyDb = null;
    try {
      copyDb = new DatabaseSync(checked.dbPath);
      const beforeRows = copyDb.prepare('SELECT key, value FROM rp_kv').all();
      const opts = Number.isFinite(body?.threshold) ? { threshold: Number(body.threshold) } : {};
      const plan = planBigRowRewrite(beforeRows, opts);
      if (!plan.ok) {
        sendJson(response, 400, plan);
        return true;
      }
      const beforeMap = new Map();
      for (const c of plan.candidates) {
        beforeMap.set(c.key, readRowValue(beforeRows, c.key));
      }
      const applied = applyBigRowRewriteToDb(copyDb, plan, { commandId: body?.commandId });
      if (!applied.ok) {
        sendJson(response, 500, applied);
        return true;
      }
      const afterRows = copyDb.prepare('SELECT key, value FROM rp_kv').all();
      for (const item of applied.rewritten) {
        const expected = beforeMap.get(item.key);
        const actual = readRowValue(afterRows, item.key);
        if (actual !== expected) {
          sendJson(response, 500, {
            ok: false,
            code: 'VERIFY_MISMATCH',
            key: item.key,
            error: `重读校验不一致：${item.key}`,
          });
          return true;
        }
      }
      sendJson(response, 200, {
        ok: true,
        action: 'kv_compact',
        mode: 'isolated-copy',
        dbPath: checked.dbPath,
        verified: true,
        rewritten: applied.rewritten.map(({ key, bytes, chunkCount }) => ({ key, bytes, chunkCount })),
        skippedShardRows: applied.skippedShardRows,
        receipt: applied.receipt,
      });
    } catch (err) {
      sendJson(response, 500, {
        ok: false,
        code: 'COMPACT_FAILED',
        error: `隔离副本压缩失败：${String(err?.message || err)}`,
      });
    } finally {
      if (copyDb) {
        try {
          copyDb.close();
        } catch {
          // Ignore close error.
        }
      }
    }
    return true;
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
