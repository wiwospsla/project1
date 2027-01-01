// src/core/full_backup.mjs - Pure core for Module 12 full local private backup/recovery.
// Zero IO, zero wall-clock/randomness defaults, zero credentials/secrets. Max 140 cols.

export const FULL_BACKUP_SCHEMA = 'p1.full_backup.v1';
export const FULL_BACKUP_SCHEMA_VERSION = 1;
export const FULL_BACKUP_PORTABLE_SCHEMA = 'p1.full_backup_portable.v1';
export const PUBLIC_EXPORT_SCHEMA = 'p1.public_share.v1';
export const BACKUP_KIND_PRIVATE = 'private_full_environment';
export const BACKUP_KIND_PORTABLE = 'private_full_portable';
export const RECOVERY_RECEIPT_SCHEMA = 'p1.recovery_receipt.v1';

export const FULL_BACKUP_LIMITS = Object.freeze({
  maxAssetFiles: 500,
  maxSingleAssetBytes: 4 * 1024 * 1024,
  maxTotalAssetsBytes: 64 * 1024 * 1024,
  maxPortableTotalBytes: 24 * 1024 * 1024,
  maxSqliteBytes: 32 * 1024 * 1024,
  maxManifestBytes: 4 * 1024 * 1024,
});

export const BACKUP_ID_RE = /^fbk_[a-zA-Z0-9_-]{6,80}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const SAFE_ENTRY_RE = /^[a-zA-Z0-9._-]+$/;

export const PRIVACY_NOTICE = '私有全量备份包含本地项目状态、人物记忆、手记、作品、任务回执、原始素材与完整 SQLite 快照；'
  + '不含 config 文件与外部会话日志。创建备份时会拦截显式凭证配置键（如 apiKey/accessToken/password）'
  + '与已知密钥格式，但不对自由叙事正文做词面删除；仅保存在本机，请勿公开上传。分享观众请使用导演页公开导出。';

export function isValidBackupId(id) {
  return typeof id === 'string' && BACKUP_ID_RE.test(id);
}

export function isSafeRelativeEntryName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name === '.' || name === '..' || name.includes('..')) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0') || name.includes(':')) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  return SAFE_ENTRY_RE.test(name);
}

export function validateArchiveRelPath(relPath, allowedPrefix = '') {
  if (typeof relPath !== 'string' || !relPath) return { ok: false, code: 'EMPTY_PATH' };
  if (relPath.includes('\0')) return { ok: false, code: 'NULL_BYTE' };
  if (relPath.includes('\\')) return { ok: false, code: 'BACKSLASH_PATH' };
  if (relPath.startsWith('/') || /^[a-zA-Z]:/.test(relPath)) return { ok: false, code: 'ABSOLUTE_PATH' };
  const parts = relPath.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return { ok: false, code: 'PATH_TRAVERSAL' };
  if (parts.some((p) => !SAFE_ENTRY_RE.test(p))) return { ok: false, code: 'INVALID_PATH_CHAR' };
  if (allowedPrefix && !relPath.startsWith(`${allowedPrefix}/`)) {
    return { ok: false, code: 'OUT_OF_PREFIX' };
  }
  return { ok: true, code: 'ok', parts, basename: parts[parts.length - 1] };
}

const NARRATIVE_PROSE_KEYS = new Set([
  'text', 'content', 'prose', 'story', 'dialogue', 'line', 'summary', 'description',
  'note', 'notes', 'body', 'message', 'prompt', 'title', 'label', 'name', 'bio',
  'editedBeat', 'chapter', 'reason', 'errorMessage', 'privacyNotice', 'caption',
]);

const EXACT_SECRET_CONFIG_KEYS = new Set([
  'apikey', 'api_key', 'api-key',
  'access_token', 'accesstoken', 'access-token',
  'refresh_token', 'refreshtoken', 'refresh-token',
  'auth_token', 'authtoken', 'auth-token',
  'bearer_token', 'bearertoken', 'bearer-token',
  'client_secret', 'clientsecret', 'client-secret',
  'private_key', 'privatekey', 'private-key',
  'password', 'passwd', 'llmkey', 'llm_key', 'llm-key',
  'openai_api_key', 'anthropic_api_key', 'gemini_api_key',
  'openskydive_api_key', 'codekey', 'codekey_api_key',
  'authorization',
]);

export function findSecretKeysInObject(obj, path = '') {
  const hits = [];
  const badValRe = /(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|OPENSKYDIVE_API_KEY\s*[=:]\s*\S+)/i;
  const seen = new Set();
  const walk = (val, curPath, depth, keyName = '') => {
    if (depth > 12 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      if (badValRe.test(val)) hits.push({ path: curPath || 'root', reason: 'secret_value_pattern' });
      return;
    }
    if (typeof val !== 'object') return;
    if (seen.has(val)) return;
    seen.add(val);
    if (Array.isArray(val)) {
      for (let i = 0; i < Math.min(val.length, 256); i += 1) walk(val[i], `${curPath}[${i}]`, depth + 1, keyName);
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      const nextPath = curPath ? `${curPath}.${k}` : k;
      const lower = k.toLowerCase();
      if (EXACT_SECRET_CONFIG_KEYS.has(lower) && typeof v === 'string' && v.trim().length > 0) {
        hits.push({ path: nextPath, reason: 'secret_config_key' });
        continue;
      }
      if (NARRATIVE_PROSE_KEYS.has(k) && typeof v === 'string') {
        // Check prose strings only for unmistakable credential value formats (sk-, AIza, Bearer ...),
        // never by matching words like "secret", "token", or "password".
        if (badValRe.test(v)) hits.push({ path: nextPath, reason: 'secret_value_pattern' });
        continue;
      }
      walk(v, nextPath, depth + 1, k);
    }
  };
  walk(obj, path, 0);
  return hits;
}

export function scanSqliteKvForSecrets(kvEntries = []) {
  const hits = [];
  for (const [key, value] of kvEntries) {
    const keyLower = String(key || '').toLowerCase();
    if (EXACT_SECRET_CONFIG_KEYS.has(keyLower) && value !== null && value !== undefined && String(value).trim() !== '') {
      hits.push({ key: String(key), path: String(key), reason: 'secret_kv_key' });
      continue;
    }
    if (typeof value === 'string') {
      let parsed = null;
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      if (parsed && typeof parsed === 'object') {
        for (const h of findSecretKeysInObject(parsed, String(key))) {
          hits.push({ key: String(key), ...h });
        }
      } else {
        for (const h of findSecretKeysInObject(value, String(key))) {
          hits.push({ key: String(key), ...h });
        }
      }
    } else if (value && typeof value === 'object') {
      for (const h of findSecretKeysInObject(value, String(key))) {
        hits.push({ key: String(key), ...h });
      }
    }
  }
  return hits;
}

export function buildCoverageSummary({
  kvKeys = [],
  projects = [],
  activeProjectId = 'default',
  parkedProjects = [],
  assets = [],
  missingAssets = [],
  worksCount = 0,
  galleryCount = 0,
  jobs = { total: 0, interrupted: 0, ready: 0, failed: 0, cancelled: 0 },
  receiptsCount = 0,
  memoriesCount = 0,
  hasStory = false,
  hasLife = false,
  hasTimeline = false,
  hasWorld = false,
  hasPreferences = false,
  tableCount = 0,
  omittedAssets = [],
} = {}) {
  const keySet = new Set(kvKeys);
  const includedBytes = assets.reduce((sum, a) => sum + (Number(a.sizeBytes) || 0), 0);
  return {
    tableCount: Number(tableCount) || 0,
    kvCount: kvKeys.length,
    activeProjectId: String(activeProjectId || 'default'),
    projectCount: Math.max(1, projects.length),
    parkedProjectCount: parkedProjects.length,
    parkedProjects: [...parkedProjects],
    worksCount: Number(worksCount) || 0,
    galleryCount: Number(galleryCount) || 0,
    memoriesCount: Number(memoriesCount) || 0,
    receiptsCount: Number(receiptsCount) || 0,
    jobs: {
      total: Number(jobs.total) || 0,
      interrupted: Number(jobs.interrupted) || 0,
      ready: Number(jobs.ready) || 0,
      failed: Number(jobs.failed) || 0,
      cancelled: Number(jobs.cancelled) || 0,
    },
    media: {
      dbAssetCount: assets.length + missingAssets.length,
      includedCount: assets.length,
      missingCount: missingAssets.length,
      omittedCount: omittedAssets.length,
      totalBytes: includedBytes,
      complete: missingAssets.length === 0 && omittedAssets.length === 0,
      missingAssets: missingAssets.map((m) => ({
        assetId: m.assetId || null,
        filename: m.filename || '',
        url: m.url || '',
        reason: m.reason || 'MISSING_FILE',
      })),
      omittedAssets: omittedAssets.map((o) => ({
        assetId: o.assetId || null,
        filename: o.filename || '',
        reason: o.reason || 'LIMIT_EXCEEDED',
      })),
    },
    domains: {
      world: hasWorld || keySet.has('rp_mainline_state') || keySet.has('world_sim_plus_state'),
      story: hasStory || keySet.has('story_process_state') || keySet.has('director_boards'),
      life: hasLife || keySet.has('daily_rhythm_state') || keySet.has('life_clock'),
      timeline: hasTimeline || keySet.has('unified_studio_state') || keySet.has('director_work_index'),
      gallery: galleryCount > 0 || keySet.has('oc_gallery_v1'),
      preferences: hasPreferences || keySet.has('author_preferences_v1'),
      jobs: (Number(jobs.total) || 0) > 0 || keySet.has('production_jobs_v1'),
      receipts: receiptsCount > 0,
    },
  };
}

export function buildFullBackupManifest({
  backupId,
  createdAt,
  label = 'manual',
  appVersion = 'unknown',
  sourceEpoch = 'initial',
  activeProjectId = 'default',
  sqliteEntry,
  assets = [],
  missingAssets = [],
  omittedAssets = [],
  counts = {},
  coverage = {},
  excludedCategories = ['config_files', 'external_session_logs', 'runtime_prompts'],
  limits = FULL_BACKUP_LIMITS,
}) {
  return {
    schema: FULL_BACKUP_SCHEMA,
    schemaVersion: FULL_BACKUP_SCHEMA_VERSION,
    kind: BACKUP_KIND_PRIVATE,
    visibility: 'private_local_only',
    privacyNotice: PRIVACY_NOTICE,
    backupId: String(backupId),
    label: String(label || 'manual').slice(0, 48),
    createdAt: Number(createdAt),
    createdAtIso: new Date(Number(createdAt)).toISOString(),
    appVersion: String(appVersion || 'unknown'),
    sourceEpoch: String(sourceEpoch || 'initial'),
    activeProjectId: String(activeProjectId || 'default'),
    sqlite: {
      path: sqliteEntry.path,
      sha256: sqliteEntry.sha256,
      sizeBytes: Number(sqliteEntry.sizeBytes) || 0,
      tableCount: Number(sqliteEntry.tableCount) || 0,
      method: String(sqliteEntry.method || 'vacuum_into'),
    },
    assets: assets.map((a) => ({
      assetId: String(a.assetId),
      slot: String(a.slot || ''),
      filename: String(a.filename || ''),
      storedName: String(a.storedName),
      path: String(a.path),
      mime: String(a.mime || ''),
      sizeBytes: Number(a.sizeBytes) || 0,
      sha256: String(a.sha256),
      url: String(a.url || `/assets/${a.storedName}`),
      createdAt: Number(a.createdAt) || 0,
    })),
    missingAssets: missingAssets.map((m) => ({
      assetId: String(m.assetId || ''),
      storedName: String(m.storedName || ''),
      filename: String(m.filename || ''),
      url: String(m.url || ''),
      reason: String(m.reason || 'MISSING_FILE'),
    })),
    omittedAssets: omittedAssets.map((o) => ({
      assetId: String(o.assetId || ''),
      storedName: String(o.storedName || ''),
      filename: String(o.filename || ''),
      reason: String(o.reason || 'LIMIT_EXCEEDED'),
    })),
    counts: {
      assets: assets.length,
      missingAssets: missingAssets.length,
      omittedAssets: omittedAssets.length,
      totalBytes: (Number(sqliteEntry.sizeBytes) || 0)
        + assets.reduce((sum, a) => sum + (Number(a.sizeBytes) || 0), 0),
      ...counts,
    },
    coverage,
    excludedCategories: [...excludedCategories],
    limits: { ...limits },
    interruptedJobsPolicy: 'mark_failed_needs_attention_no_auto_retry',
    publicShareSeparate: true,
  };
}

export function validateManifestStructure(manifest, { maxSupportedSchemaVersion = FULL_BACKUP_SCHEMA_VERSION } = {}) {
  const errors = [];
  const warnings = [];
  const missingDependencies = [];

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      errors: ['备份清单不是有效 JSON 对象。'],
      warnings,
      missingDependencies,
    };
  }

  if (manifest.schema === PUBLIC_EXPORT_SCHEMA || manifest.kind === 'public_share') {
    return {
      ok: false,
      code: 'NOT_A_FULL_BACKUP',
      errors: ['这是公开分享导出，不包含私有完整环境与 SQLite 快照，不能用于全量恢复。'],
      warnings,
      missingDependencies,
    };
  }

  if (manifest.schema !== FULL_BACKUP_SCHEMA) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEMA',
      errors: [`不支持的备份 schema：${String(manifest.schema || 'missing')}`],
      warnings,
      missingDependencies,
    };
  }

  const sv = Number(manifest.schemaVersion);
  if (!Number.isInteger(sv) || sv < 1) {
    return {
      ok: false,
      code: 'INVALID_SCHEMA_VERSION',
      errors: ['备份 schemaVersion 无效。'],
      warnings,
      missingDependencies,
    };
  }
  if (sv > maxSupportedSchemaVersion) {
    return {
      ok: false,
      code: 'FUTURE_SCHEMA',
      errors: [`备份 schemaVersion (${sv}) 高于当前程序支持上限 (${maxSupportedSchemaVersion})，拒绝恢复以避免损坏数据。`],
      warnings,
      missingDependencies,
    };
  }

  if (!isValidBackupId(manifest.backupId)) {
    errors.push(`备份 ID 不合法：${String(manifest.backupId || '')}`);
  }
  if (!Number.isFinite(Number(manifest.createdAt))) {
    errors.push('备份创建时间 createdAt 缺失或无效。');
  }

  const sq = manifest.sqlite;
  if (!sq || typeof sq !== 'object') {
    errors.push('缺少 SQLite 快照清单字段。');
  } else {
    const pCheck = validateArchiveRelPath(sq.path, 'db');
    if (!pCheck.ok) errors.push(`SQLite 路径非法 (${pCheck.code})：${String(sq.path || '')}`);
    if (!SHA256_RE.test(String(sq.sha256 || ''))) errors.push('SQLite sha256 摘要格式无效。');
    if (!Number.isFinite(Number(sq.sizeBytes)) || Number(sq.sizeBytes) <= 0) {
      errors.push('SQLite sizeBytes 无效。');
    } else if (Number(sq.sizeBytes) > FULL_BACKUP_LIMITS.maxSqliteBytes) {
      errors.push(`SQLite 文件超出大小限制 (${FULL_BACKUP_LIMITS.maxSqliteBytes}B)。`);
    }
  }

  if (!Array.isArray(manifest.assets)) {
    errors.push('assets 清单必须是数组。');
  } else {
    if (manifest.assets.length > FULL_BACKUP_LIMITS.maxAssetFiles) {
      errors.push(`素材数量 (${manifest.assets.length}) 超出上限 (${FULL_BACKUP_LIMITS.maxAssetFiles})。`);
    }
    const seenIds = new Set();
    const seenPaths = new Set();
    const seenStored = new Set();
    let totalAssetBytes = 0;
    for (let i = 0; i < manifest.assets.length; i += 1) {
      const a = manifest.assets[i];
      if (!a || typeof a !== 'object') {
        errors.push(`assets[${i}] 不是有效对象。`);
        continue;
      }
      if (!a.assetId || typeof a.assetId !== 'string') {
        errors.push(`assets[${i}].assetId 缺失。`);
      } else if (seenIds.has(a.assetId)) {
        errors.push(`检测到重复 assetId：${a.assetId}`);
      } else {
        seenIds.add(a.assetId);
      }

      if (!isSafeRelativeEntryName(a.storedName)) {
        errors.push(`assets[${i}].storedName 含非法字符或路径穿越：${String(a.storedName || '')}`);
      } else if (seenStored.has(a.storedName)) {
        errors.push(`检测到重复素材文件名：${a.storedName}`);
      } else {
        seenStored.add(a.storedName);
      }

      const ap = validateArchiveRelPath(a.path, 'assets');
      if (!ap.ok) {
        errors.push(`assets[${i}].path 非法 (${ap.code})：${String(a.path || '')}`);
      } else if (seenPaths.has(a.path)) {
        errors.push(`检测到重复归档路径：${a.path}`);
      } else {
        seenPaths.add(a.path);
        if (ap.basename !== a.storedName) {
          errors.push(`assets[${i}].path 文件名与 storedName 不一致：${a.path}`);
        }
      }

      if (!SHA256_RE.test(String(a.sha256 || ''))) {
        errors.push(`assets[${i}].sha256 无效。`);
      }
      const sz = Number(a.sizeBytes);
      if (!Number.isFinite(sz) || sz <= 0) {
        errors.push(`assets[${i}].sizeBytes 无效。`);
      } else {
        totalAssetBytes += sz;
        if (sz > FULL_BACKUP_LIMITS.maxSingleAssetBytes) {
          errors.push(`素材 ${a.storedName} 超出单文件上限 (${FULL_BACKUP_LIMITS.maxSingleAssetBytes}B)。`);
        }
      }
    }
    if (totalAssetBytes > FULL_BACKUP_LIMITS.maxTotalAssetsBytes) {
      errors.push(`素材总大小 (${totalAssetBytes}B) 超出上限 (${FULL_BACKUP_LIMITS.maxTotalAssetsBytes}B)。`);
    }
  }

  if (Array.isArray(manifest.missingAssets) && manifest.missingAssets.length > 0) {
    for (const m of manifest.missingAssets) {
      missingDependencies.push({
        kind: 'missing_asset',
        assetId: m.assetId || null,
        storedName: m.storedName || '',
        filename: m.filename || '',
        url: m.url || '',
        reason: m.reason || 'MISSING_FILE',
      });
    }
    warnings.push(`备份创建时已有 ${manifest.missingAssets.length} 个缺失素材文件。`);
  }

  if (Array.isArray(manifest.omittedAssets) && manifest.omittedAssets.length > 0) {
    for (const o of manifest.omittedAssets) {
      missingDependencies.push({
        kind: 'omitted_asset',
        assetId: o.assetId || null,
        storedName: o.storedName || '',
        filename: o.filename || '',
        reason: o.reason || 'LIMIT_EXCEEDED',
      });
    }
    warnings.push(`备份因大小/数量上限省略了 ${manifest.omittedAssets.length} 个素材文件。`);
  }

  const secretHits = findSecretKeysInObject(manifest);
  if (secretHits.length > 0) {
    errors.push(`清单检测到疑似凭证字段 (${secretHits.map((h) => h.path).slice(0, 3).join(', ')})。`);
  }

  const code = errors.length > 0
    ? (errors.some((e) => e.includes('路径非法') || e.includes('路径穿越') || e.includes('非法') || e.includes('文件名与 storedName 不一致'))
      ? 'PATH_TRAVERSAL'
      : errors.some((e) => e.includes('重复')) ? 'DUPLICATE_ENTRY'
        : errors.some((e) => e.includes('疑似凭证')) ? 'SECRET_DETECTED'
          : 'INVALID_MANIFEST')
    : 'ok';

  return {
    ok: errors.length === 0,
    code,
    errors,
    warnings,
    missingDependencies,
  };
}

export function buildPortableEnvelope({ manifest, sqliteBase64, assetPayloads = [] }) {
  return {
    schema: FULL_BACKUP_PORTABLE_SCHEMA,
    schemaVersion: FULL_BACKUP_SCHEMA_VERSION,
    kind: BACKUP_KIND_PORTABLE,
    visibility: 'private_local_only',
    privacyNotice: PRIVACY_NOTICE,
    manifest,
    sqliteBase64,
    assetPayloads,
  };
}

export function validatePortableEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, code: 'INVALID_PORTABLE_BUNDLE', error: '导入文件不是有效 JSON 对象。' };
  }
  if (envelope.schema === PUBLIC_EXPORT_SCHEMA || envelope.kind === 'public_share') {
    return {
      ok: false,
      code: 'NOT_A_FULL_BACKUP',
      error: '这是公开分享导出，不能作为私有全量备份导入。',
    };
  }
  if (envelope.schema !== FULL_BACKUP_PORTABLE_SCHEMA) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SCHEMA',
      error: `不支持的便携包 schema：${String(envelope.schema || 'missing')}`,
    };
  }
  const sv = Number(envelope.schemaVersion);
  if (!Number.isInteger(sv) || sv > FULL_BACKUP_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'FUTURE_SCHEMA',
      error: `便携包 schemaVersion (${String(envelope.schemaVersion)}) 高于当前支持版本 (${FULL_BACKUP_SCHEMA_VERSION})。`,
    };
  }
  if (typeof envelope.sqliteBase64 !== 'string' || !envelope.sqliteBase64.length) {
    return { ok: false, code: 'MISSING_SQLITE_PAYLOAD', error: '便携包缺少 SQLite 数据载荷。' };
  }
  if (!Array.isArray(envelope.assetPayloads)) {
    return { ok: false, code: 'INVALID_ASSET_PAYLOADS', error: '便携包 assetPayloads 必须是数组。' };
  }
  const check = validateManifestStructure(envelope.manifest);
  if (!check.ok) {
    return { ok: false, code: check.code, error: check.errors[0] || '清单校验失败。', details: check };
  }
  const seen = new Set();
  for (const item of envelope.assetPayloads) {
    if (!item || typeof item !== 'object') {
      return { ok: false, code: 'INVALID_ASSET_PAYLOADS', error: '便携包内包含无效素材项。' };
    }
    const pCheck = validateArchiveRelPath(item.path, 'assets');
    if (!pCheck.ok) {
      return { ok: false, code: 'PATH_TRAVERSAL', error: `素材载荷路径非法：${String(item.path || '')}` };
    }
    if (seen.has(item.path)) {
      return { ok: false, code: 'DUPLICATE_ENTRY', error: `素材载荷路径重复：${item.path}` };
    }
    seen.add(item.path);
    if (typeof item.dataBase64 !== 'string') {
      return { ok: false, code: 'INVALID_ASSET_PAYLOADS', error: `素材载荷 ${item.path} 缺少 dataBase64。` };
    }
  }
  return { ok: true, code: 'ok', details: check };
}

export function buildRecoveryReceipt({
  backupId,
  manifest,
  restoredAt,
  recoveryDir,
  recoveryDbPath,
  recoveryAssetsDir,
  sourceEpoch,
  newEpoch,
  recoveredJobsCount = 0,
  restoredAssetCount = 0,
  missingDependencies = [],
  warnings = [],
  verifySummary = {},
  suggestedPort = 0,
}) {
  return {
    schema: RECOVERY_RECEIPT_SCHEMA,
    backupId: String(backupId),
    backupLabel: String(manifest?.label || 'manual'),
    backupCreatedAt: Number(manifest?.createdAt || 0),
    restoredAt: Number(restoredAt),
    restoredAtIso: new Date(Number(restoredAt)).toISOString(),
    isolatedCopy: true,
    overwroteLiveData: false,
    recoveryDir: String(recoveryDir),
    recoveryDbPath: String(recoveryDbPath),
    recoveryAssetsDir: String(recoveryAssetsDir),
    activeProjectId: String(manifest?.activeProjectId || 'default'),
    parkedProjects: Array.isArray(manifest?.coverage?.parkedProjects)
      ? [...manifest.coverage.parkedProjects]
      : [],
    sourceEpoch: String(sourceEpoch || 'initial'),
    newEpoch: String(newEpoch),
    epochRotated: String(sourceEpoch || 'initial') !== String(newEpoch),
    recoveredJobsCount: Number(recoveredJobsCount) || 0,
    autoRetryPaidJobs: false,
    restoredAssetCount: Number(restoredAssetCount) || 0,
    missingDependencies: [...missingDependencies],
    warnings: [...warnings],
    verify: verifySummary,
    localInstructions: [
      '原始备份与当前正在运行的实例均未被修改。',
      '本恢复结果是全新的隔离副本，不会替换当前运行服务。',
      `如需独立启动该恢复副本，可在本地使用 dbPath=${recoveryDbPath} 与 assetsDir=${recoveryAssetsDir}。`,
      '已中断的 queued/running 外部生成任务已标记为 failed / needs_attention，绝不会自动重试付费调用。',
      '运行代次 epoch 已轮换，旧页面的异步采用请求会被拒绝，防止误写入新恢复实例。',
    ],
    suggestedPort: Number(suggestedPort) || 0,
    privacyNotice: PRIVACY_NOTICE,
  };
}
