// Pure zero-IO .p1pack import planner and isolated applier.
// Reuses backup_pack.mjs and full_backup.mjs validation exclusively (no second validator).
// Only imports relative modules and node:crypto. Max 140 cols.
import { createHash } from 'node:crypto';
import {
  PACK_KIND_PUBLIC_WORK,
  PUBLIC_PACK_ALLOWED_ROOT_FILES,
  isAllowedPublicPackPath,
  validatePackEntryPath,
  validatePackManifest,
} from './backup_pack.mjs';
import { findSecretKeysInObject } from './full_backup.mjs';

export const PACK_IMPORT_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const PACK_IMPORT_NAMESPACE_PREFIX = 'imports/';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') return textEncoder.encode(value);
  return null;
}

function lookupBytes(bytesByPath, path) {
  if (!bytesByPath) return undefined;
  if (bytesByPath instanceof Map) {
    if (bytesByPath.has(path)) return bytesByPath.get(path);
    if (path.startsWith('entries/') && bytesByPath.has(path.slice('entries/'.length))) {
      return bytesByPath.get(path.slice('entries/'.length));
    }
    return undefined;
  }
  if (typeof bytesByPath === 'object') {
    if (Object.hasOwn(bytesByPath, path)) return bytesByPath[path];
    const rel = path.startsWith('entries/') ? path.slice('entries/'.length) : '';
    if (rel && Object.hasOwn(bytesByPath, rel)) return bytesByPath[rel];
  }
  return undefined;
}

function stableHash(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function isPrivateMarkerPath(path) {
  const lower = String(path || '').toLowerCase();
  if (!lower) return false;
  if (lower.includes('/private/') || lower.startsWith('private/')) return true;
  if (lower.startsWith('entries/db/') || lower.startsWith('db/')) return true;
  const parts = lower.split('/');
  const base = parts[parts.length - 1] || '';
  if (base.includes('secret') || base.includes('private')) return true;
  return false;
}

function parseJsonIfPossible(path, bytes) {
  if (!String(path || '').toLowerCase().endsWith('.json') || !bytes) return null;
  try {
    const text = textDecoder.decode(bytes);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function hasPrivateFlag(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.private === true || obj.isPrivate === true || obj.secret === true) return true;
  if (typeof obj.visibility === 'string' && obj.visibility.toLowerCase() === 'private') return true;
  return false;
}

function findPublicPackPrivateOffenders(entryPaths, bytesByPath, manifestEntries) {
  const offenders = new Set();
  const entryMetaMap = new Map();
  for (const em of manifestEntries || []) {
    if (em && typeof em === 'object' && typeof em.path === 'string') {
      entryMetaMap.set(em.path, em);
    }
  }
  for (const rawPath of entryPaths) {
    const p = String(rawPath || '');
    if (!p) continue;
    const isRootFile = !p.includes('/') && !p.startsWith('entries/');
    if (isRootFile && !PUBLIC_PACK_ALLOWED_ROOT_FILES.includes(p)) {
      offenders.add(p);
      continue;
    }
    if (isPrivateMarkerPath(p)) {
      offenders.add(p);
      continue;
    }
    const checkPath = p.startsWith('entries/') || PUBLIC_PACK_ALLOWED_ROOT_FILES.includes(p)
      ? p
      : `entries/${p}`;
    if (!isAllowedPublicPackPath(checkPath)) {
      offenders.add(p);
      continue;
    }
    const meta = entryMetaMap.get(p) || entryMetaMap.get(checkPath);
    if (meta && hasPrivateFlag(meta)) {
      offenders.add(p);
      continue;
    }
    const rawVal = lookupBytes(bytesByPath, p) ?? lookupBytes(bytesByPath, checkPath);
    const bytes = toBytes(rawVal);
    if (bytes) {
      const parsed = parseJsonIfPossible(p, bytes);
      if (parsed && (hasPrivateFlag(parsed) || findSecretKeysInObject(parsed, p).length > 0)) {
        offenders.add(p);
      }
    }
  }
  return [...offenders].sort();
}

function normalizeStore(store) {
  if (store instanceof Map) {
    return {
      has: (key) => store.has(key),
      get: (key) => store.get(key),
      set: (key, val) => store.set(key, val),
    };
  }
  if (store && typeof store.set === 'function' && typeof store.get === 'function') {
    return {
      has: (key) => (typeof store.has === 'function' ? store.has(key) : store.get(key) !== undefined),
      get: (key) => store.get(key),
      set: (key, val) => store.set(key, val),
    };
  }
  if (store && typeof store.write === 'function') {
    return {
      has: (key) => (typeof store.has === 'function' ? store.has(key) : false),
      get: (key) => (typeof store.read === 'function' ? store.read(key) : undefined),
      set: (key, val) => store.write(key, val),
    };
  }
  return null;
}

function isIsolatedKey(key) {
  return typeof key === 'string' && key.startsWith(PACK_IMPORT_NAMESPACE_PREFIX);
}

/**
 * Plan a .p1pack import without performing any IO or mutating live state.
 * Reuses backup_pack.validatePackManifest and full_backup.findSecretKeysInObject directly.
 */
export function planPackImport({ manifest, entries, bytesByPath, targetKind } = {}) {
  const effectiveEntries = Array.isArray(entries)
    ? entries
    : (Array.isArray(manifest?.entries) ? manifest.entries : []);
  const kind = manifest && typeof manifest === 'object' ? manifest.kind : '';
  const manifestPaths = Array.isArray(manifest?.entries)
    ? manifest.entries.map((e) => (typeof e === 'string' ? e : String(e?.path || ''))).filter(Boolean)
    : [];
  const argPaths = effectiveEntries
    .map((e) => (typeof e === 'string' ? e : String(e?.path || '')))
    .filter(Boolean);
  const allCandidatePaths = [...new Set([...manifestPaths, ...argPaths])];

  // Reject private entries inside public_work packs BEFORE schema/allowlist obscures the reason.
  const isPublic = kind === PACK_KIND_PUBLIC_WORK || targetKind === PACK_KIND_PUBLIC_WORK;
  if (isPublic) {
    const offenders = findPublicPackPrivateOffenders(allCandidatePaths, bytesByPath, manifest?.entries);
    if (offenders.length > 0) {
      return {
        ok: false,
        code: 'PRIVATE_ENTRY_IN_PUBLIC_PACK',
        error: `公开包包含私有或非白名单条目：${offenders.slice(0, 3).join(', ')}`,
        offenders,
      };
    }
  }

  // Primary single validation via backup_pack.validatePackManifest.
  const mCheck = validatePackManifest(manifest, targetKind ? { expectedKind: targetKind } : {});
  if (!mCheck.ok) return mCheck;

  const warnings = [];
  const previewEntries = [];
  const seenPaths = new Set();
  const digestParts = [];
  let totalBytes = 0;
  let checksumOk = true;

  for (let i = 0; i < effectiveEntries.length; i += 1) {
    const item = effectiveEntries[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, code: 'INVALID_ENTRIES', error: `entries[${i}] 不是有效对象。` };
    }
    const rawPath = String(item.path || '');
    const pCheck = validatePackEntryPath(manifest.kind, rawPath);
    if (!pCheck.ok) return pCheck;
    if (seenPaths.has(pCheck.packPath)) {
      return { ok: false, code: 'DUPLICATE_ENTRY', error: `检测到重复条目路径：${pCheck.packPath}` };
    }
    seenPaths.add(pCheck.packPath);

    const rawBytes = lookupBytes(bytesByPath, pCheck.packPath)
      ?? lookupBytes(bytesByPath, pCheck.relPath)
      ?? item.bytes
      ?? item.data;
    const bytes = toBytes(rawBytes);
    const meta = manifest.entries.find((e) => e && e.path === pCheck.packPath) || null;
    if (bytes) {
      const parsed = parseJsonIfPossible(pCheck.relPath, bytes);
      if (parsed) {
        const secretHits = findSecretKeysInObject(parsed, pCheck.relPath);
        if (secretHits.length > 0) {
          return {
            ok: false,
            code: 'SECRET_DETECTED',
            error: `条目检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
            secretHits,
          };
        }
      }
      const actualSha = sha256Hex(bytes);
      const actualBytes = bytes.byteLength;
      if (meta && typeof meta.bytes === 'number' && actualBytes !== meta.bytes) {
        return {
          ok: false,
          code: 'SIZE_MISMATCH',
          error: `条目大小与清单不一致：${pCheck.packPath}`,
        };
      }
      if (meta && typeof meta.sha256 === 'string' && actualSha !== meta.sha256) {
        checksumOk = false;
        return {
          ok: false,
          code: 'HASH_MISMATCH',
          error: `条目 sha256 与清单不一致：${pCheck.packPath}`,
        };
      }
      totalBytes += actualBytes;
      previewEntries.push({ path: pCheck.packPath, bytes: actualBytes, sha256: actualSha });
      digestParts.push([pCheck.packPath, actualBytes, actualSha]);
    } else {
      const fallbackBytes = Number.isFinite(meta?.bytes) ? meta.bytes : (Number(item.bytes) || 0);
      const fallbackSha = typeof meta?.sha256 === 'string' ? meta.sha256 : '';
      checksumOk = false;
      warnings.push(`缺少条目字节数据：${pCheck.packPath}`);
      totalBytes += fallbackBytes;
      previewEntries.push({ path: pCheck.packPath, bytes: fallbackBytes, ...(fallbackSha ? { sha256: fallbackSha } : {}) });
      digestParts.push([pCheck.packPath, fallbackBytes, fallbackSha]);
    }
  }

  previewEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  digestParts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const digest = stableHash({
    kind: manifest.kind,
    sourceSchema: manifest.sourceSchema,
    createdAt: manifest.createdAt,
    entries: digestParts,
  });
  const importId = `imp_${digest.slice(0, 16)}`;
  const planId = `pln_${digest.slice(0, 24)}`;
  const targetNamespace = `${PACK_IMPORT_NAMESPACE_PREFIX}${importId}`;

  const plan = {
    planId,
    importId,
    kind: manifest.kind,
    sourceSchema: manifest.sourceSchema,
    entryCount: previewEntries.length,
    totalBytes,
    targetNamespace,
    preview: {
      entries: previewEntries,
      checksumOk,
      warnings,
    },
  };

  return { ok: true, importId, plan };
}

function receiptKeyFor(importId, commandId) {
  return `${PACK_IMPORT_NAMESPACE_PREFIX}${importId}/.receipts/${commandId}.json`;
}

/**
 * Apply an import plan strictly into the isolated `imports/<importId>/` namespace.
 * Never writes outside `imports/`. Replaying the same commandId returns `replayed: true`.
 */
export function applyPackImport(plan, { bytesByPath, store, manifest } = {}, { commandId } = {}) {
  if (!plan || typeof plan !== 'object' || !plan.importId || !plan.planId) {
    return { ok: false, code: 'INVALID_PLAN', error: '缺少有效的导入计划 plan。' };
  }
  const importId = String(plan.importId);
  const namespace = `${PACK_IMPORT_NAMESPACE_PREFIX}${importId}`;
  if (plan.targetNamespace !== namespace || !isIsolatedKey(`${namespace}/`)) {
    return { ok: false, code: 'INVALID_NAMESPACE', error: '导入目标必须是隔离命名空间 imports/<importId>。' };
  }
  const cmdId = typeof commandId === 'string' ? commandId.trim() : '';
  if (!cmdId || !/^[A-Za-z0-9._:-]{1,96}$/.test(cmdId)) {
    return { ok: false, code: 'INVALID_COMMAND_ID', error: 'commandId 无效。' };
  }
  const adapter = normalizeStore(store);
  if (!adapter) {
    return { ok: false, code: 'INVALID_STORE', error: '缺少有效的隔离存储 store。' };
  }

  const rKey = receiptKeyFor(importId, cmdId);
  if (adapter.has(rKey)) {
    const rawPrior = adapter.get(rKey);
    let prior = null;
    try {
      prior = typeof rawPrior === 'string' ? JSON.parse(rawPrior) : rawPrior;
    } catch {
      prior = null;
    }
    if (prior && prior.planId === plan.planId && prior.commandId === cmdId) {
      return {
        ok: true,
        replayed: true,
        importId,
        written: Array.isArray(prior.written) ? [...prior.written] : [],
        receipt: prior,
      };
    }
    return { ok: false, code: 'COMMAND_CONFLICT', error: 'commandId 已被其他计划使用。' };
  }

  const manifestEntries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const manifestByPath = new Map();
  for (const em of manifestEntries) {
    if (em && typeof em === 'object' && typeof em.path === 'string') {
      manifestByPath.set(em.path, em);
    }
  }

  const previewEntries = Array.isArray(plan.preview?.entries) ? plan.preview.entries : [];
  const staged = [];

  // Re-verify ALL entries (path, isolation, presence, secret scan, sha256) before writing anything.
  for (const meta of previewEntries) {
    const entryPath = String(meta?.path || '');
    if (!entryPath) continue;
    const pCheck = validatePackEntryPath(plan.kind, entryPath);
    if (!pCheck.ok) return pCheck;
    const targetKey = `${namespace}/${pCheck.packPath}`;
    if (!isIsolatedKey(targetKey)) {
      return { ok: false, code: 'NON_ISOLATED_KEY', error: `拒绝写入非隔离键：${targetKey}` };
    }
    const rawBytes = lookupBytes(bytesByPath, pCheck.packPath) ?? lookupBytes(bytesByPath, pCheck.relPath);
    const bytes = toBytes(rawBytes);
    if (!bytes) {
      return { ok: false, code: 'MISSING_ENTRY', error: `缺少待写入条目数据：${pCheck.packPath}` };
    }

    const parsed = parseJsonIfPossible(pCheck.relPath, bytes);
    if (parsed) {
      const secretHits = findSecretKeysInObject(parsed, pCheck.relPath);
      if (secretHits.length > 0) {
        return {
          ok: false,
          code: 'SECRET_DETECTED',
          entry: pCheck.packPath,
          error: `条目检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
          secretHits,
        };
      }
    }

    const actualSha = sha256Hex(bytes);
    const planSha = typeof meta?.sha256 === 'string' && meta.sha256 ? meta.sha256 : '';
    const mEntry = manifestByPath.get(pCheck.packPath) || manifestByPath.get(pCheck.relPath) || null;
    const manifestSha = typeof mEntry?.sha256 === 'string' && mEntry.sha256 ? mEntry.sha256 : '';
    const expectedSha = manifestSha && planSha && manifestSha !== planSha
      ? manifestSha
      : (planSha || manifestSha);
    if (expectedSha) {
      if (planSha && manifestSha && planSha !== manifestSha) {
        return {
          ok: false,
          code: 'HASH_MISMATCH',
          entry: pCheck.packPath,
          expected: planSha,
          actual: manifestSha,
          error: `清单 sha256 与计划不一致：${pCheck.packPath}`,
        };
      }
      if (actualSha !== expectedSha) {
        return {
          ok: false,
          code: 'HASH_MISMATCH',
          entry: pCheck.packPath,
          expected: expectedSha,
          actual: actualSha,
          error: `条目 sha256 与预期不一致：${pCheck.packPath}`,
        };
      }
    }

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    staged.push({ targetKey, copy });
  }

  const written = [];
  for (const item of staged) {
    adapter.set(item.targetKey, item.copy);
    written.push(item.targetKey);
  }

  const receipt = {
    schema: PACK_IMPORT_RECEIPT_SCHEMA,
    action: 'pack_import',
    commandId: cmdId,
    planId: String(plan.planId),
    importId,
    entryCount: Number(plan.entryCount) || written.length,
    totalBytes: Number(plan.totalBytes) || 0,
    isolated: true,
    targetNamespace: namespace,
    written,
  };
  if (!isIsolatedKey(rKey)) {
    return { ok: false, code: 'NON_ISOLATED_KEY', error: `拒绝写入非隔离回执键：${rKey}` };
  }
  adapter.set(rKey, JSON.stringify(receipt));

  return {
    ok: true,
    replayed: false,
    importId,
    written,
    receipt,
  };
}

/**
 * Read back a single imported entry byte-for-byte from the isolated namespace.
 */
export function readImportedEntry(importFiles, importId, entryPath) {
  const rawPath = String(entryPath || '');
  const normalized = rawPath.startsWith('entries/') ? rawPath : `entries/${rawPath}`;
  const key = `${PACK_IMPORT_NAMESPACE_PREFIX}${String(importId)}/${normalized}`;
  const altKey = `${PACK_IMPORT_NAMESPACE_PREFIX}${String(importId)}/${rawPath}`;
  if (importFiles instanceof Map) {
    if (importFiles.has(key)) return importFiles.get(key);
    if (importFiles.has(altKey)) return importFiles.get(altKey);
    return null;
  }
  if (importFiles && typeof importFiles.get === 'function') {
    const v = importFiles.get(key);
    if (v !== undefined) return v;
    const alt = importFiles.get(altKey);
    return alt !== undefined ? alt : null;
  }
  if (importFiles && typeof importFiles === 'object') {
    if (Object.hasOwn(importFiles, key)) return importFiles[key];
    if (Object.hasOwn(importFiles, altKey)) return importFiles[altKey];
  }
  return null;
}
