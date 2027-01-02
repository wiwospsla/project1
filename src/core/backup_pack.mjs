// src/core/backup_pack.mjs - Pure ZIP pack builder/validator for .p1pack containers.
// Zero IO, zero wall-clock/randomness defaults, zero global lookup. fflate injected by caller.
import { createHash } from 'node:crypto';
import {
  FULL_BACKUP_LIMITS,
  FULL_BACKUP_PORTABLE_SCHEMA,
  PUBLIC_EXPORT_SCHEMA,
  SHA256_RE,
  isSafeRelativeEntryName,
  validateArchiveRelPath,
  findSecretKeysInObject,
} from './full_backup.mjs';
import { validateWithSchema } from './schema_validate.mjs';

export const PACK_MANIFEST_SCHEMA = 'p1.pack_manifest.v1';
export const PACK_VERSION = 1;
export const PACK_CURRENT_MANIFEST_VERSION = '1.1.0';
export const PACK_KIND_PUBLIC_WORK = 'public_work';
export const PACK_KIND_PRIVATE_FULL = 'private_full';
export const PACK_KIND_OC = 'oc_pack';
export const PACK_KIND_LIFE = 'life_pack';
export const PACK_KIND_STYLE = 'style_pack';
export const PACK_KIND_STORY = 'story_pack';
export const PACK_KIND_BOARD = 'board_pack';
export const PACK_EXT = '.p1pack';
export const PACK_MIME = 'application/zip';
export const PUBLIC_PACK_ALLOWED_ROOT_FILES = Object.freeze(['manifest.json', 'checksums.sha256']);
export const PUBLIC_PACK_ALLOWED_EXACT_ENTRIES = Object.freeze([
  'entries/work.json',
  'entries/subtitles.vtt',
]);
export const PUBLIC_PACK_ALLOWED_PREFIXES = Object.freeze([
  'entries/assets/',
  'entries/audio/',
  'entries/work/',
  'manifest.json',
  'checksums.sha256',
]);

// Typed project packages map to existing contract_registry schemas and domain payload prefixes:
// - oc_pack: p1.oc_core_capsule.v1 (kv:studio_state.oc) + referenced asset blobs
// - life_pack: p1.txt_draft.v1 (kv:txt_drafts, slice_of_life)
// - style_pack: p1.style_pack.v1 (kv:style_packs)
// - story_pack: p1.story_cube.v1 (kv:studio_state.cubes, narrative/beat/sharded story)
// - board_pack: p1.live_stage_ui.v1 (kv:live_stage_ui, director/board stage layout)
export const PACK_TYPES = Object.freeze({
  [PACK_KIND_OC]: Object.freeze({
    kind: PACK_KIND_OC,
    ext: '.p1oc',
    version: '1.0.0',
    label: 'OC 角色包',
    sourceSchema: 'p1.oc_core_capsule.v1',
    allowedPrefixes: Object.freeze(['entries/oc/', 'entries/assets/']),
  }),
  [PACK_KIND_LIFE]: Object.freeze({
    kind: PACK_KIND_LIFE,
    ext: '.p1life',
    version: '1.0.0',
    label: '日常手记包',
    sourceSchema: 'p1.txt_draft.v1',
    allowedPrefixes: Object.freeze(['entries/life/']),
  }),
  [PACK_KIND_STYLE]: Object.freeze({
    kind: PACK_KIND_STYLE,
    ext: '.p1style',
    version: '1.0.0',
    label: '文风包',
    sourceSchema: 'p1.style_pack.v1',
    allowedPrefixes: Object.freeze(['entries/style/']),
  }),
  [PACK_KIND_STORY]: Object.freeze({
    kind: PACK_KIND_STORY,
    ext: '.p1story',
    version: '1.0.0',
    label: '剧情立方包',
    sourceSchema: 'p1.story_cube.v1',
    allowedPrefixes: Object.freeze(['entries/story/']),
  }),
  [PACK_KIND_BOARD]: Object.freeze({
    kind: PACK_KIND_BOARD,
    ext: '.p1board',
    version: '1.0.0',
    label: '演出看板包',
    sourceSchema: 'p1.live_stage_ui.v1',
    allowedPrefixes: Object.freeze(['entries/board/']),
  }),
});

const PACK_EXT_TO_KIND = Object.freeze(
  Object.fromEntries(Object.values(PACK_TYPES).map((t) => [t.ext, t.kind])),
);
const LEGACY_PACK_KINDS = new Set([PACK_KIND_PUBLIC_WORK, PACK_KIND_PRIVATE_FULL]);
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

const DEFAULT_FIXED_MTIME = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toU8(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') return textEncoder.encode(value);
  return null;
}

function assertFflate(fflate, required) {
  if (!fflate || typeof fflate !== 'object') {
    throw new TypeError('INVALID_FFLATE: fflate instance is required');
  }
  for (const name of required) {
    if (typeof fflate[name] !== 'function') {
      throw new TypeError(`INVALID_FFLATE: missing fflate.${name}`);
    }
  }
}

export function packTypeForKind(kind) {
  if (typeof kind !== 'string' || !kind) return null;
  return Object.hasOwn(PACK_TYPES, kind) ? PACK_TYPES[kind] : null;
}

export function packExtForKind(kind) {
  const typed = packTypeForKind(kind);
  if (typed) return typed.ext;
  if (LEGACY_PACK_KINDS.has(kind)) return PACK_EXT;
  return null;
}

export function packKindForExt(ext) {
  if (typeof ext !== 'string' || !ext) return null;
  const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (Object.hasOwn(PACK_EXT_TO_KIND, normalized)) return PACK_EXT_TO_KIND[normalized];
  if (normalized === PACK_EXT) return PACK_KIND_PUBLIC_WORK;
  return null;
}

export function expectedSourceSchemaForKind(kind) {
  if (kind === PACK_KIND_PUBLIC_WORK) return PUBLIC_EXPORT_SCHEMA;
  if (kind === PACK_KIND_PRIVATE_FULL) return FULL_BACKUP_PORTABLE_SCHEMA;
  const typed = packTypeForKind(kind);
  return typed ? typed.sourceSchema : null;
}

export function validatePackKind(kind) {
  if (typeof kind !== 'string' || !kind) {
    return { ok: false, code: 'UNKNOWN_PACK_KIND', ext: null };
  }
  const typed = packTypeForKind(kind);
  if (typed) return { ok: true, code: 'OK', ext: typed.ext };
  if (LEGACY_PACK_KINDS.has(kind)) return { ok: true, code: 'OK', ext: PACK_EXT };
  return { ok: false, code: 'UNKNOWN_PACK_KIND', ext: null };
}

function isKnownPackKind(kind) {
  return LEGACY_PACK_KINDS.has(kind) || packTypeForKind(kind) !== null;
}

function parseManifestVersion(manifest) {
  if (typeof manifest?.version === 'string' && SEMVER_RE.test(manifest.version.trim())) {
    const v = manifest.version.trim();
    const m = SEMVER_RE.exec(v);
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: v };
  }
  if (manifest?.packVersion !== undefined) {
    const pv = Number(manifest.packVersion);
    if (Number.isInteger(pv) && pv >= 1) {
      return { major: pv, minor: 0, patch: 0, raw: `${pv}.0.0` };
    }
  }
  return null;
}

// Non-lossy migration chain: preserves every existing field verbatim and only adds missing defaults.
export function migratePackManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest 必须是对象。' };
  }
  const parsed = parseManifestVersion(manifest);
  if (!parsed) {
    return { ok: false, code: 'UNSUPPORTED_PACK_VERSION', error: '无法识别的 manifest 版本。' };
  }
  if (parsed.major !== 1) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PACK_VERSION',
      error: `不支持的 manifest 主版本：${parsed.raw}`,
    };
  }
  if (parsed.raw === PACK_CURRENT_MANIFEST_VERSION) {
    return {
      ok: true,
      manifest,
      fromVersion: parsed.raw,
      toVersion: PACK_CURRENT_MANIFEST_VERSION,
      migrated: false,
    };
  }
  if (parsed.minor > 1) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PACK_VERSION',
      error: `不支持的 manifest 次版本：${parsed.raw}`,
    };
  }
  const typed = packTypeForKind(manifest.kind);
  const next = structuredClone(manifest);
  next.version = PACK_CURRENT_MANIFEST_VERSION;
  if (!Object.hasOwn(next, 'packVersion')) next.packVersion = PACK_VERSION;
  if (!Object.hasOwn(next, 'schema')) next.schema = PACK_MANIFEST_SCHEMA;
  if (!Object.hasOwn(next, 'formatExt')) next.formatExt = packExtForKind(manifest.kind) || PACK_EXT;
  if (!Object.hasOwn(next, 'migratedFrom')) next.migratedFrom = parsed.raw;
  if (!Object.hasOwn(next, 'label') && typed) next.label = typed.label;
  return {
    ok: true,
    manifest: next,
    fromVersion: parsed.raw,
    toVersion: PACK_CURRENT_MANIFEST_VERSION,
    migrated: true,
  };
}

function normalizeEntryRelPath(rawPath) {
  const s = typeof rawPath === 'string' ? rawPath : '';
  const stripped = s.startsWith('entries/') ? s.slice('entries/'.length) : s;
  const check = validateArchiveRelPath(stripped);
  if (!check.ok) {
    return { ok: false, code: check.code, path: s, error: `条目路径非法 (${check.code})：${s}` };
  }
  if (!isSafeRelativeEntryName(check.basename)) {
    return { ok: false, code: 'INVALID_PATH_CHAR', path: s, error: `条目文件名非法：${check.basename}` };
  }
  return { ok: true, relPath: stripped, packPath: `entries/${stripped}`, parts: check.parts };
}

export function isAllowedPublicPackPath(packPath) {
  if (typeof packPath !== 'string' || !packPath) return false;
  if (PUBLIC_PACK_ALLOWED_ROOT_FILES.includes(packPath)) return true;
  if (PUBLIC_PACK_ALLOWED_EXACT_ENTRIES.includes(packPath)) return true;
  for (const prefix of PUBLIC_PACK_ALLOWED_PREFIXES) {
    if (prefix.endsWith('/') && packPath.startsWith(prefix) && packPath.length > prefix.length) {
      return true;
    }
  }
  return false;
}

export function isAllowedTypedPackPath(typed, packPath) {
  if (typeof packPath !== 'string' || !packPath) return false;
  if (PUBLIC_PACK_ALLOWED_ROOT_FILES.includes(packPath)) return true;
  for (const prefix of typed.allowedPrefixes) {
    if (prefix.endsWith('/') && packPath.startsWith(prefix) && packPath.length > prefix.length) {
      return true;
    }
  }
  return false;
}

export function validatePackEntryPath(kind, rawPath) {
  const pCheck = normalizeEntryRelPath(rawPath);
  if (!pCheck.ok) return pCheck;
  const kCheck = validateKindRule(kind, pCheck.relPath);
  if (!kCheck.ok) return { ...kCheck, path: pCheck.packPath, relPath: pCheck.relPath };
  return pCheck;
}

function validateKindRule(kind, relPath) {
  if (!isKnownPackKind(kind)) {
    return { ok: false, code: 'INVALID_PACK_KIND', error: `不支持的包类型 kind：${String(kind || 'missing')}` };
  }
  if (kind === PACK_KIND_PUBLIC_WORK) {
    const packPath = `entries/${relPath}`;
    if (!isAllowedPublicPackPath(packPath)) {
      const code = relPath.startsWith('db/') ? 'FORBIDDEN_PUBLIC_ENTRY' : 'ENTRY_NOT_IN_PUBLIC_ALLOWLIST';
      return {
        ok: false,
        code,
        error: `公开成品包条目不在允许白名单内：${packPath}`,
      };
    }
    return { ok: true };
  }
  const typed = packTypeForKind(kind);
  if (typed) {
    const packPath = `entries/${relPath}`;
    if (!isAllowedTypedPackPath(typed, packPath)) {
      return {
        ok: false,
        code: 'ENTRY_NOT_IN_ALLOWLIST',
        error: `${typed.label} (${kind}) 条目不在允许白名单内：${packPath}`,
      };
    }
  }
  return { ok: true };
}

function validateManifestEntryAllowlist(kind, entryPath) {
  if (kind === PACK_KIND_PRIVATE_FULL) return { ok: true };
  if (kind === PACK_KIND_PUBLIC_WORK) {
    if (!isAllowedPublicPackPath(entryPath)) {
      const relPath = entryPath.slice('entries/'.length);
      const code = relPath.startsWith('db/') ? 'FORBIDDEN_PUBLIC_ENTRY' : 'ENTRY_NOT_IN_PUBLIC_ALLOWLIST';
      return {
        ok: false,
        code,
        error: `公开成品包清单条目不在允许白名单内：${entryPath}`,
      };
    }
    return { ok: true };
  }
  const typed = packTypeForKind(kind);
  if (typed && !isAllowedTypedPackPath(typed, entryPath)) {
    return {
      ok: false,
      code: 'ENTRY_NOT_IN_ALLOWLIST',
      error: `${typed.label} (${kind}) 清单条目不在允许白名单内：${entryPath}`,
    };
  }
  return { ok: true };
}

function checkExpectedKind(actualKind, expectedKind) {
  if (expectedKind === undefined || expectedKind === null || expectedKind === '') return { ok: true };
  if (!isKnownPackKind(expectedKind)) {
    return { ok: false, code: 'INVALID_PACK_KIND', error: `不支持的期望包类型 kind：${String(expectedKind)}` };
  }
  if (actualKind !== expectedKind) {
    const code = (LEGACY_PACK_KINDS.has(expectedKind) && LEGACY_PACK_KINDS.has(actualKind))
      ? (expectedKind === PACK_KIND_PRIVATE_FULL ? 'NOT_A_FULL_BACKUP' : 'NOT_A_PUBLIC_PACK')
      : 'PACK_KIND_MISMATCH';
    const error = `包类型与期望不一致：期望 ${expectedKind}，实际 ${String(actualKind || 'missing')}。`;
    return { ok: false, code, error };
  }
  return { ok: true };
}

function scanJsonBytesForSecrets(relPath, bytes) {
  if (!relPath.endsWith('.json')) return [];
  let text = '';
  try {
    text = textDecoder.decode(bytes);
  } catch {
    return [];
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  return findSecretKeysInObject(parsed, relPath);
}

function resolveLimitTotalBytes(limits) {
  const val = Number(limits?.maxPortableTotalBytes);
  return Number.isFinite(val) && val > 0 ? val : FULL_BACKUP_LIMITS.maxPortableTotalBytes;
}

export function buildPackEntries(manifestInput, entries, { limits = FULL_BACKUP_LIMITS } = {}) {
  if (!manifestInput || typeof manifestInput !== 'object' || Array.isArray(manifestInput)) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'pack manifest 必须是对象。' };
  }
  const kind = manifestInput.kind;
  const expectedSource = expectedSourceSchemaForKind(kind);
  if (!expectedSource) {
    return {
      ok: false,
      code: 'INVALID_PACK_KIND',
      error: `不支持的包类型 kind：${String(kind || 'missing')}`,
    };
  }
  const sourceSchema = manifestInput.sourceSchema || expectedSource;
  if (sourceSchema !== expectedSource) {
    return {
      ok: false,
      code: 'SCHEMA_KIND_MISMATCH',
      error: `sourceSchema (${String(sourceSchema)}) 与 kind (${kind}) 不匹配，期望 ${expectedSource}。`,
    };
  }
  if (typeof manifestInput.createdAt !== 'string' || !manifestInput.createdAt.trim()) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'pack manifest 缺少 createdAt ISO 字符串。' };
  }
  if (!Array.isArray(entries)) {
    return { ok: false, code: 'INVALID_ENTRIES', error: 'entries 必须是数组。' };
  }

  const maxTotal = resolveLimitTotalBytes(limits);
  const seen = new Set();
  const normalized = [];
  const manifestEntries = [];
  let totalBytes = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, code: 'INVALID_ENTRIES', error: `entries[${i}] 不是有效对象。` };
    }
    const pCheck = normalizeEntryRelPath(item.path);
    if (!pCheck.ok) return pCheck;
    const kCheck = validateKindRule(kind, pCheck.relPath);
    if (!kCheck.ok) return kCheck;
    if (seen.has(pCheck.packPath)) {
      return { ok: false, code: 'DUPLICATE_ENTRY', error: `检测到重复条目路径：${pCheck.packPath}` };
    }
    seen.add(pCheck.packPath);

    const bytes = toU8(item.bytes ?? item.data);
    if (!bytes) {
      return { ok: false, code: 'INVALID_ENTRIES', error: `entries[${i}] 缺少有效字节数据。` };
    }
    const secretHits = scanJsonBytesForSecrets(pCheck.relPath, bytes);
    if (secretHits.length > 0) {
      return {
        ok: false,
        code: 'SECRET_DETECTED',
        error: `条目检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
        secretHits,
      };
    }

    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotal) {
      return {
        ok: false,
        code: 'PORTABLE_TOO_LARGE',
        error: `包总体积超出上限 (${maxTotal}B)。`,
      };
    }

    const sha256 = sha256Hex(bytes);
    normalized.push({
      relPath: pCheck.relPath,
      path: pCheck.packPath,
      bytes,
      sizeBytes: bytes.byteLength,
      sha256,
    });
    manifestEntries.push({
      path: pCheck.packPath,
      bytes: bytes.byteLength,
      sha256,
    });
  }

  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  manifestEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const manifest = {
    schema: PACK_MANIFEST_SCHEMA,
    kind,
    packVersion: PACK_VERSION,
    createdAt: manifestInput.createdAt.trim(),
    generator: String(manifestInput.generator || 'p1 1.0').trim(),
    entryCount: manifestEntries.length,
    entries: manifestEntries,
    sourceSchema,
  };

  const manifestSecretHits = findSecretKeysInObject(manifest, 'manifest.json');
  if (manifestSecretHits.length > 0) {
    return {
      ok: false,
      code: 'SECRET_DETECTED',
      error: `manifest 检测到疑似凭证 (${manifestSecretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
      secretHits: manifestSecretHits,
    };
  }

  return { ok: true, manifest, entries: normalized, totalBytes };
}

export function formatChecksumsSha256(manifestEntries) {
  return `${manifestEntries.map((e) => `${e.sha256}  ${e.path}`).join('\n')}\n`;
}

export function packToZip(fflate, manifestInput, entries, opts = {}) {
  assertFflate(fflate, ['zipSync']);
  const built = buildPackEntries(manifestInput, entries, opts);
  if (!built.ok) return built;
  const ekCheck = checkExpectedKind(built.manifest.kind, opts.expectedKind);
  if (!ekCheck.ok) return ekCheck;

  const files = Object.create(null);
  const manifestBytes = textEncoder.encode(JSON.stringify(built.manifest, null, 2));
  files['manifest.json'] = manifestBytes;
  for (const item of built.entries) {
    files[item.path] = item.bytes;
  }
  const checksumsText = formatChecksumsSha256(built.manifest.entries);
  files['checksums.sha256'] = textEncoder.encode(checksumsText);

  const mtime = opts.mtime instanceof Date ? opts.mtime : DEFAULT_FIXED_MTIME;
  const level = Number.isInteger(opts.level) ? opts.level : 6;
  const zipBytes = fflate.zipSync(files, { level, mtime });

  return {
    ok: true,
    bytes: zipBytes,
    manifest: built.manifest,
    entries: built.entries,
    checksums: checksumsText,
  };
}

export function validatePackManifest(manifest, { expectedKind } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest.json 不是有效 JSON 对象。' };
  }
  if (manifest.schema !== PACK_MANIFEST_SCHEMA) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEMA',
      error: `不支持的 pack manifest schema：${String(manifest.schema || 'missing')}`,
    };
  }
  const pv = Number(manifest.packVersion);
  if (!Number.isInteger(pv) || pv < 1) {
    return { ok: false, code: 'INVALID_SCHEMA_VERSION', error: 'packVersion 无效。' };
  }
  if (pv > PACK_VERSION) {
    return {
      ok: false,
      code: 'FUTURE_SCHEMA',
      error: `packVersion (${pv}) 高于当前支持版本 (${PACK_VERSION})。`,
    };
  }
  const expectedSource = expectedSourceSchemaForKind(manifest.kind);
  if (!expectedSource) {
    return {
      ok: false,
      code: 'INVALID_PACK_KIND',
      error: `不支持的包类型 kind：${String(manifest.kind || 'missing')}`,
    };
  }
  const ekCheck = checkExpectedKind(manifest.kind, expectedKind);
  if (!ekCheck.ok) return ekCheck;
  if (manifest.sourceSchema !== expectedSource) {
    return {
      ok: false,
      code: 'SCHEMA_KIND_MISMATCH',
      error: `sourceSchema (${String(manifest.sourceSchema || 'missing')}) 与 kind (${manifest.kind}) 不匹配。`,
    };
  }
  if (typeof manifest.createdAt !== 'string' || !manifest.createdAt.trim()) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest 缺少 createdAt。' };
  }
  if (typeof manifest.generator !== 'string' || !manifest.generator.trim()) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest 缺少 generator。' };
  }
  if (!Array.isArray(manifest.entries)) {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest.entries 必须是数组。' };
  }
  if (manifest.entryCount !== manifest.entries.length) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      error: `entryCount (${String(manifest.entryCount)}) 与 entries.length (${manifest.entries.length}) 不一致。`,
    };
  }
  const secretHits = findSecretKeysInObject(manifest, 'manifest.json');
  if (secretHits.length > 0) {
    return {
      ok: false,
      code: 'SECRET_DETECTED',
      error: `manifest 检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
      secretHits,
    };
  }
  const schemaRes = validateWithSchema('pack', manifest);
  if (!schemaRes.ok) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      schemaCode: schemaRes.code,
      errors: schemaRes.errors,
      summary: schemaRes.summary,
      error: schemaRes.summary || 'manifest schema 校验失败。',
    };
  }
  return { ok: true };
}

export function unpackZip(fflate, zipBytes, { limits = FULL_BACKUP_LIMITS, expectedKind } = {}) {
  assertFflate(fflate, ['unzipSync']);
  const bytes = toU8(zipBytes);
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, code: 'INVALID_ZIP', error: 'ZIP 数据为空。' };
  }
  const maxTotal = resolveLimitTotalBytes(limits);
  if (bytes.byteLength > maxTotal) {
    return { ok: false, code: 'PORTABLE_TOO_LARGE', error: `ZIP 包体积超过上限 (${maxTotal}B)。` };
  }

  let archive;
  try {
    archive = fflate.unzipSync(bytes);
  } catch (err) {
    return { ok: false, code: 'INVALID_ZIP', error: `ZIP 解压失败：${String(err?.message || err)}` };
  }

  const rawNames = Object.keys(archive);
  if (!Object.hasOwn(archive, 'manifest.json')) {
    return { ok: false, code: 'MISSING_MANIFEST', error: 'ZIP 包缺少 manifest.json。' };
  }

  let manifest;
  try {
    const manifestText = textDecoder.decode(archive['manifest.json']);
    manifest = JSON.parse(manifestText);
  } catch {
    return { ok: false, code: 'INVALID_MANIFEST', error: 'manifest.json 不是有效 UTF-8 JSON。' };
  }

  // Step 1: validate manifest structure first.
  const mCheck = validatePackManifest(manifest, { expectedKind });
  if (!mCheck.ok) return mCheck;
  const effectiveKind = expectedKind || manifest.kind;

  // Step 2: check bytes and sha256 for every manifest entry.
  const declared = new Map();
  let totalEntryBytes = 0;
  for (let i = 0; i < manifest.entries.length; i += 1) {
    const entryMeta = manifest.entries[i];
    if (!entryMeta || typeof entryMeta !== 'object') {
      return { ok: false, code: 'INVALID_MANIFEST', error: `manifest.entries[${i}] 不是有效对象。` };
    }
    const entryPath = entryMeta.path;
    if (typeof entryPath !== 'string' || !entryPath.startsWith('entries/')) {
      return {
        ok: false,
        code: 'INVALID_ENTRY_PATH',
        error: `manifest 条目必须位于 entries/ 前缀下：${String(entryPath || '')}`,
      };
    }
    const allowCheck = validateManifestEntryAllowlist(effectiveKind, entryPath);
    if (!allowCheck.ok) return allowCheck;
    if (declared.has(entryPath)) {
      return { ok: false, code: 'DUPLICATE_ENTRY', error: `manifest 包含重复条目：${entryPath}` };
    }
    const expectedSize = Number(entryMeta.bytes);
    if (!Number.isFinite(expectedSize) || expectedSize < 0) {
      return { ok: false, code: 'INVALID_MANIFEST', error: `manifest 条目 bytes 无效：${entryPath}` };
    }
    if (!SHA256_RE.test(String(entryMeta.sha256 || ''))) {
      return { ok: false, code: 'INVALID_MANIFEST', error: `manifest 条目 sha256 格式无效：${entryPath}` };
    }
    if (!Object.hasOwn(archive, entryPath)) {
      return { ok: false, code: 'MISSING_ENTRY', error: `ZIP 包缺少清单声明条目：${entryPath}` };
    }
    const actualBytes = toU8(archive[entryPath]);
    if (!actualBytes || actualBytes.byteLength !== expectedSize) {
      return { ok: false, code: 'SIZE_MISMATCH', error: `条目大小与清单不一致：${entryPath}` };
    }
    const actualSha = sha256Hex(actualBytes);
    if (actualSha !== entryMeta.sha256) {
      return { ok: false, code: 'HASH_MISMATCH', error: `条目 sha256 与清单不一致：${entryPath}` };
    }
    totalEntryBytes += actualBytes.byteLength;
    if (totalEntryBytes > maxTotal) {
      return { ok: false, code: 'PORTABLE_TOO_LARGE', error: `解压后条目总体积超出上限 (${maxTotal}B)。` };
    }
    declared.set(entryPath, { bytes: actualBytes, sha256: actualSha, sizeBytes: actualBytes.byteLength });
  }

  // Step 3: validate path safety for ALL zip entries and reject undeclared files.
  const outEntries = [];
  for (const name of rawNames) {
    if (name === 'manifest.json' || name === 'checksums.sha256') continue;
    const rawRel = name.startsWith('entries/') ? name.slice('entries/'.length) : name;
    const pCheck = validateArchiveRelPath(rawRel);
    if (!pCheck.ok) {
      return { ok: false, code: pCheck.code, error: `ZIP 条目路径非法 (${pCheck.code})：${name}` };
    }
    if (!isSafeRelativeEntryName(pCheck.basename)) {
      return { ok: false, code: 'INVALID_PATH_CHAR', error: `ZIP 条目文件名非法：${pCheck.basename}` };
    }
    if (!name.startsWith('entries/')) {
      return { ok: false, code: 'OUT_OF_PREFIX', error: `ZIP 包含非 entries/ 前缀条目：${name}` };
    }
    const kCheck = validateKindRule(effectiveKind, rawRel);
    if (!kCheck.ok) return kCheck;
    if (!declared.has(name)) {
      return { ok: false, code: 'UNDECLARED_ENTRY', error: `ZIP 包含未在清单中声明的条目：${name}` };
    }
    const info = declared.get(name);
    const secretHits = scanJsonBytesForSecrets(rawRel, info.bytes);
    if (secretHits.length > 0) {
      return {
        ok: false,
        code: 'SECRET_DETECTED',
        error: `条目检测到疑似凭证 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`,
        secretHits,
      };
    }
    outEntries.push({
      path: name,
      relPath: rawRel,
      bytes: info.bytes,
      sizeBytes: info.sizeBytes,
      sha256: info.sha256,
    });
  }

  outEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, manifest, entries: outEntries };
}
