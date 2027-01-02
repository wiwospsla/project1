// src/infrastructure/full_backup_store.mjs - Server-owned full local backup/verify/import/restore.
// Reuses backupSqlite, verifySqliteBackup, safeResolveAssetPath, recoverJobsOnBoot. Max 140 cols.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { backupSqlite, checkpointSqlite, verifySqliteBackup } from './sqlite_ops.mjs';
import { safeResolveAssetPath } from './security_guards.mjs';
import { KV_PARTS_TABLE, listKvPartsKeys, readKvJsonForAnyKey } from './kv_parts_store.mjs';
import { recoverJobsOnBoot } from '../core/production_assistant.mjs';
import {
  FULL_BACKUP_LIMITS,
  PRIVACY_NOTICE,
  buildCoverageSummary,
  buildFullBackupManifest,
  buildPortableEnvelope,
  buildRecoveryReceipt,
  isValidBackupId,
  scanSqliteKvForSecrets,
  validateArchiveRelPath,
  validateManifestStructure,
  validatePortableEnvelope,
} from '../core/full_backup.mjs';

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function writeBytesAtomic(filePath, bytes) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, filePath);
}

function inspectSqliteContent(sqlitePath) {
  const conn = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const tables = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    const hasKv = tables.includes('rp_kv');
    const hasKvParts = tables.includes(KV_PARTS_TABLE);
    const hasAssets = tables.includes('uploaded_assets');
    const hasParked = tables.includes('project_runtime_v1');
    const hasParkedParts = tables.includes('project_runtime_parts_v1');

    const kvMap = new Map();
    const rawKvEntries = [];
    if (hasKv) {
      for (const row of conn.prepare('SELECT key, value FROM rp_kv').all()) {
        rawKvEntries.push([row.key, row.value]);
        try {
          kvMap.set(row.key, JSON.parse(row.value));
        } catch {
          kvMap.set(row.key, null);
        }
      }
    }
    const kvPartsRawEntries = [];
    if (hasKvParts) {
      for (const pk of listKvPartsKeys(conn)) {
        if (!kvMap.has(pk)) {
          try {
            const res = readKvJsonForAnyKey(conn, pk);
            kvMap.set(pk, res.hit ? res.value : null);
          } catch {
            kvMap.set(pk, null);
          }
        }
      }
      for (const row of conn.prepare(`SELECT key, part, value FROM ${KV_PARTS_TABLE}`).all()) {
        kvPartsRawEntries.push([`${KV_PARTS_TABLE}:${row.key}:${row.part}`, row.value]);
      }
    }
    const parkedRawKvEntries = hasParked
      ? conn.prepare('SELECT project, key, value FROM project_runtime_v1').all()
        .map((row) => [`project_runtime_v1:${row.project}:${row.key}`, row.value])
      : [];
    const parkedPartsRawEntries = hasParkedParts
      ? conn.prepare('SELECT project, key, part, value FROM project_runtime_parts_v1').all()
        .map((row) => [`project_runtime_parts_v1:${row.project}:${row.key}:${row.part}`, row.value])
      : [];
    const secretHits = scanSqliteKvForSecrets([
      ...rawKvEntries,
      ...kvPartsRawEntries,
      ...parkedRawKvEntries,
      ...parkedPartsRawEntries,
    ]);

    const assetRows = hasAssets
      ? conn.prepare(
        'SELECT asset_id AS assetId, slot, filename, mime, path, created_at AS createdAt '
          + 'FROM uploaded_assets ORDER BY created_at DESC, rowid DESC',
      ).all()
      : [];

    const parkedProjectSet = new Set(
      hasParked
        ? conn.prepare('SELECT DISTINCT project FROM project_runtime_v1 ORDER BY project').all().map((r) => r.project)
        : [],
    );
    if (hasParkedParts) {
      for (const r of conn.prepare('SELECT DISTINCT project FROM project_runtime_parts_v1 ORDER BY project').all()) {
        parkedProjectSet.add(r.project);
      }
    }
    const parkedProjects = [...parkedProjectSet].sort();

    const projectsIndex = kvMap.get('rp_projects_index');
    const activeProjectId = typeof projectsIndex?.activeId === 'string' && projectsIndex.activeId
      ? projectsIndex.activeId
      : 'default';
    const projects = Array.isArray(projectsIndex?.projects) ? projectsIndex.projects : [{ id: activeProjectId }];
    const sourceEpoch = typeof kvMap.get('rp_run_epoch') === 'string' && kvMap.get('rp_run_epoch')
      ? kvMap.get('rp_run_epoch')
      : 'initial';

    const workIndex = kvMap.get('director_work_index');
    const worksCount = workIndex && typeof workIndex === 'object' ? Object.keys(workIndex).length : 0;
    const gallery = kvMap.get('oc_gallery_v1');
    const galleryCount = gallery && typeof gallery === 'object' ? Object.keys(gallery).length : 0;

    const ocGraph = kvMap.get('oc_mind_graph_state');
    const memoriesCount = Array.isArray(ocGraph?.nodes)
      ? ocGraph.nodes.reduce((sum, n) => sum + (Array.isArray(n?.memories) ? n.memories.length : 0), 0)
      : 0;
    const ocParamsCount = Array.isArray(ocGraph?.nodes) ? ocGraph.nodes.length : 0;

    const jobsMap = kvMap.get('production_jobs_v1');
    const jobList = jobsMap && typeof jobsMap === 'object' ? Object.values(jobsMap) : [];
    const jobs = {
      total: jobList.length,
      interrupted: jobList.filter((j) => j && (j.status === 'queued' || j.status === 'running')).length,
      ready: jobList.filter((j) => j && j.status === 'ready').length,
      failed: jobList.filter((j) => j && j.status === 'failed').length,
      cancelled: jobList.filter((j) => j && j.status === 'cancelled').length,
    };

    let receiptsCount = 0;
    for (const k of kvMap.keys()) {
      if (k.startsWith('["turn-receipt-v1"')
        || k.startsWith('["studio-receipt-v1"')
        || k.startsWith('["backbone-receipt-v1"')
        || k.startsWith('["author-pref-receipt-v1"')) {
        receiptsCount += 1;
      }
    }

    let parkedMediaRefs = [];
    if (hasParked || hasParkedParts) {
      const refSet = new Set();
      if (hasParked) {
        const rows = conn.prepare(
          "SELECT value FROM project_runtime_v1 WHERE instr(value, '/assets/') > 0 OR instr(value, 'asset_') > 0",
        ).all();
        for (const r of rows) {
          for (const m of String(r.value || '').matchAll(/\/assets\/[\w.-]+|asset_[a-f0-9]+/g)) {
            refSet.add(m[0]);
          }
        }
      }
      if (hasParkedParts) {
        const rows = conn.prepare(
          "SELECT value FROM project_runtime_parts_v1 WHERE instr(value, '/assets/') > 0 OR instr(value, 'asset_') > 0",
        ).all();
        for (const r of rows) {
          for (const m of String(r.value || '').matchAll(/\/assets\/[\w.-]+|asset_[a-f0-9]+/g)) {
            refSet.add(m[0]);
          }
        }
      }
      parkedMediaRefs = [...refSet];
    }

    const prefState = kvMap.get('author_preferences_v1');
    const prefScopesCount = prefState?.scopes && typeof prefState.scopes === 'object'
      ? Object.keys(prefState.scopes).length
      : 0;
    const prefFeedbackCount = Array.isArray(prefState?.feedback) ? prefState.feedback.length : 0;

    return {
      tableCount: tables.length,
      tables,
      kvKeys: [...kvMap.keys()],
      assetRows,
      parkedProjects,
      parkedMediaRefs,
      activeProjectId,
      projects,
      sourceEpoch,
      worksCount,
      galleryCount,
      memoriesCount,
      ocParamsCount,
      jobs,
      receiptsCount,
      prefScopesCount,
      prefFeedbackCount,
      hasPreferences: kvMap.has('author_preferences_v1'),
      hasStory: kvMap.has('story_process_state') || kvMap.has('director_boards'),
      hasLife: kvMap.has('daily_rhythm_state') || kvMap.has('life_clock'),
      hasTimeline: kvMap.has('unified_studio_state') || kvMap.has('director_work_index'),
      hasWorld: kvMap.has('rp_mainline_state') || kvMap.has('world_sim_plus_state'),
      secretHits,
    };
  } finally {
    conn.close();
  }
}

export function createFullBackupStore({
  db,
  backupDir,
  assetRoot,
  recoveryRoot = null,
  getAppVersion = () => 'unknown',
  limits = FULL_BACKUP_LIMITS,
}) {
  const fullDir = join(resolve(backupDir), 'full');
  const recoveriesDir = recoveryRoot
    ? resolve(recoveryRoot)
    : join(resolve(backupDir), 'recoveries');

  function resolveBackupFolder(backupId) {
    if (!isValidBackupId(backupId)) return null;
    const safe = safeResolveAssetPath(fullDir, backupId);
    if (!safe.ok) return null;
    return safe.path;
  }

  function createFullBackup({ label = 'manual', now = Date.now() } = {}) {
    mkdirSync(fullDir, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[-:.]/g, '').replace('T', '_').replace('Z', '');
    const rand = crypto.randomBytes(3).toString('hex');
    const safeLabel = String(label || 'manual').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24) || 'manual';
    const backupId = `fbk_${safeLabel}_${stamp}_${rand}`;
    const finalDir = resolveBackupFolder(backupId);
    if (!finalDir) return { ok: false, code: 'INVALID_BACKUP_ID', error: '无法生成安全的备份目录名。' };

    const stageDir = join(fullDir, `.staging_${backupId}`);
    const stageDbDir = join(stageDir, 'db');
    const stageAssetsDir = join(stageDir, 'assets');
    const tempSqDir = join(stageDir, '.sqlite_tmp');
    mkdirSync(stageDbDir, { recursive: true });
    mkdirSync(stageAssetsDir, { recursive: true });
    mkdirSync(tempSqDir, { recursive: true });

    try {
      // Reuse existing consistent SQLite backup (WAL checkpoint + VACUUM INTO + sha256 sidecar).
      const sqRes = backupSqlite(db, tempSqDir, { label: safeLabel, maxBackups: 1 });
      if (!sqRes.ok) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'SQLITE_BACKUP_FAILED', error: sqRes.error || 'SQLite 快照创建失败。' };
      }
      const sqTargetRel = 'db/rp_store.sqlite';
      const sqTargetPath = join(stageDir, sqTargetRel);
      copyFileSync(sqRes.backupPath, sqTargetPath);
      const sqSha = sha256File(sqTargetPath);
      const sqSize = statSync(sqTargetPath).size;
      writeFileSync(`${sqTargetPath}.sha256`, `${sqSha}  rp_store.sqlite\n`, 'utf8');
      rmSync(tempSqDir, { recursive: true, force: true });

      const sqVerify = verifySqliteBackup(sqTargetPath);
      if (!sqVerify.ok) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'SQLITE_VERIFY_FAILED', error: `SQLite 快照校验失败：${sqVerify.error}` };
      }

      const info = inspectSqliteContent(sqTargetPath);
      if (Array.isArray(info.secretHits) && info.secretHits.length > 0) {
        const hitPaths = info.secretHits.map((h) => h.path).slice(0, 4).join(', ');
        rmSync(stageDir, { recursive: true, force: true });
        return {
          ok: false,
          code: 'SECRET_DETECTED',
          error: `检测到 SQLite 内包含显式凭证配置字段或密钥格式（${hitPaths}），已拒绝创建私有全量备份以避免泄露。自由叙事正文不受影响。`,
          secretHits: info.secretHits.slice(0, 10).map((h) => ({ path: h.path, reason: h.reason })),
        };
      }
      const assets = [];
      const missingAssets = [];
      const omittedAssets = [];
      const copiedStoredNames = new Set();
      let totalAssetBytes = 0;

      for (const row of info.assetRows) {
        const storedName = String(row.path || '').trim();
        const safeSrc = safeResolveAssetPath(assetRoot, storedName);
        if (!safeSrc.ok || dirname(safeSrc.path) !== resolve(assetRoot)) {
          missingAssets.push({
            assetId: row.assetId,
            storedName,
            filename: row.filename,
            url: `/assets/${storedName}`,
            reason: 'UNSAFE_PATH',
          });
          continue;
        }
        const st = lstatSync(safeSrc.path, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          missingAssets.push({
            assetId: row.assetId,
            storedName,
            filename: row.filename,
            url: `/assets/${storedName}`,
            reason: st?.isSymbolicLink() ? 'SYMLINK_REFUSED' : 'MISSING_FILE',
          });
          continue;
        }
        if (assets.length >= limits.maxAssetFiles) {
          omittedAssets.push({
            assetId: row.assetId,
            storedName,
            filename: row.filename,
            reason: 'MAX_ASSET_FILES_EXCEEDED',
          });
          continue;
        }
        if (st.size > limits.maxSingleAssetBytes) {
          omittedAssets.push({
            assetId: row.assetId,
            storedName,
            filename: row.filename,
            reason: 'SINGLE_ASSET_TOO_LARGE',
          });
          continue;
        }
        if (totalAssetBytes + st.size > limits.maxTotalAssetsBytes) {
          omittedAssets.push({
            assetId: row.assetId,
            storedName,
            filename: row.filename,
            reason: 'TOTAL_ASSETS_LIMIT_EXCEEDED',
          });
          continue;
        }
        if (copiedStoredNames.has(storedName)) continue;
        copiedStoredNames.add(storedName);
        const destRel = `assets/${storedName}`;
        const destPath = join(stageDir, destRel);
        copyFileSync(safeSrc.path, destPath);
        const fileSha = sha256File(destPath);
        totalAssetBytes += st.size;
        assets.push({
          assetId: row.assetId,
          slot: row.slot,
          filename: row.filename,
          storedName,
          path: destRel,
          mime: row.mime,
          sizeBytes: st.size,
          sha256: fileSha,
          url: `/assets/${storedName}`,
          createdAt: row.createdAt,
        });
      }

      const coverage = buildCoverageSummary({
        kvKeys: info.kvKeys,
        projects: info.projects,
        activeProjectId: info.activeProjectId,
        parkedProjects: info.parkedProjects,
        assets,
        missingAssets,
        omittedAssets,
        worksCount: info.worksCount,
        galleryCount: info.galleryCount,
        jobs: info.jobs,
        receiptsCount: info.receiptsCount,
        memoriesCount: info.memoriesCount,
        hasStory: info.hasStory,
        hasLife: info.hasLife,
        hasTimeline: info.hasTimeline,
        hasWorld: info.hasWorld,
        tableCount: info.tableCount,
      });

      const manifest = buildFullBackupManifest({
        backupId,
        createdAt: now,
        label: safeLabel,
        appVersion: getAppVersion(),
        sourceEpoch: info.sourceEpoch,
        activeProjectId: info.activeProjectId,
        sqliteEntry: {
          path: sqTargetRel,
          sha256: sqSha,
          sizeBytes: sqSize,
          tableCount: sqVerify.tableCount,
          method: sqRes.method,
        },
        assets,
        missingAssets,
        omittedAssets,
        counts: {
          projects: info.projects.length,
          parkedProjects: info.parkedProjects.length,
          works: info.worksCount,
          gallery: info.galleryCount,
          memories: info.memoriesCount,
          ocNodes: info.ocParamsCount,
          jobs: info.jobs.total,
          interruptedJobs: info.jobs.interrupted,
          receipts: info.receiptsCount,
          tables: sqVerify.tableCount,
        },
        coverage,
        limits,
      });

      writeJsonAtomic(join(stageDir, 'manifest.json'), manifest);
      renameSync(stageDir, finalDir);
      return { ok: true, backupId, backupDir: finalDir, manifest };
    } catch (error) {
      rmSync(stageDir, { recursive: true, force: true });
      return { ok: false, code: 'FULL_BACKUP_FAILED', error: String(error?.message || error) };
    }
  }

  function listFullBackups() {
    if (!existsSync(fullDir)) return [];
    const items = [];
    for (const name of readdirSync(fullDir)) {
      if (!isValidBackupId(name)) continue;
      const folder = join(fullDir, name);
      const st = lstatSync(folder, { throwIfNoEntry: false });
      if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
      const manifest = readJsonSafe(join(folder, 'manifest.json'));
      if (!manifest) continue;
      items.push({
        backupId: name,
        label: manifest.label || 'manual',
        schema: manifest.schema,
        schemaVersion: manifest.schemaVersion,
        createdAt: manifest.createdAt,
        createdAtIso: manifest.createdAtIso,
        activeProjectId: manifest.activeProjectId,
        totalBytes: manifest.counts?.totalBytes || 0,
        counts: manifest.counts || {},
        mediaComplete: Boolean(manifest.coverage?.media?.complete),
        missingAssetsCount: Number(manifest.counts?.missingAssets || 0),
        omittedAssetsCount: Number(manifest.counts?.omittedAssets || 0),
        interruptedJobsCount: Number(manifest.counts?.interruptedJobs || 0),
        visibility: manifest.visibility || 'private_local_only',
      });
    }
    return items.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  }

  function verifyFullBackup(backupId) {
    const folder = resolveBackupFolder(backupId);
    if (!folder || !existsSync(folder)) {
      return { ok: false, code: 'BACKUP_NOT_FOUND', errors: ['找不到指定的备份 ID。'], warnings: [], missingDependencies: [] };
    }
    const manifestPath = join(folder, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return { ok: false, code: 'MISSING_MANIFEST', errors: ['备份目录缺少 manifest.json。'], warnings: [], missingDependencies: [] };
    }
    const manifest = readJsonSafe(manifestPath);
    const struct = validateManifestStructure(manifest);
    const errors = [...struct.errors];
    const warnings = [...struct.warnings];
    const missingDependencies = [...struct.missingDependencies];
    if (!struct.ok) {
      return {
        ok: false,
        code: struct.code,
        backupId,
        manifest,
        errors,
        warnings,
        missingDependencies,
        sqliteVerify: null,
        assetsVerified: 0,
        assetsTotal: Array.isArray(manifest?.assets) ? manifest.assets.length : 0,
      };
    }

    // Verify SQLite file path confinement, existence, size, SHA-256, and SQLite integrity_check.
    const sqRelCheck = validateArchiveRelPath(manifest.sqlite.path, 'db');
    let sqliteVerify = null;
    let sqliteMissing = false;
    let sqliteSymlink = false;
    if (!sqRelCheck.ok) {
      errors.push(`SQLite 路径不安全：${manifest.sqlite.path}`);
    } else {
      const sqSafe = safeResolveAssetPath(folder, manifest.sqlite.path);
      const sqSt = sqSafe.ok ? lstatSync(sqSafe.path, { throwIfNoEntry: false }) : null;
      if (!sqSafe.ok) {
        errors.push(`SQLite 路径越界：${manifest.sqlite.path}`);
      } else if (sqSt?.isSymbolicLink()) {
        sqliteSymlink = true;
        errors.push('SQLite 快照文件为非法符号链接。');
      } else if (!sqSt || !sqSt.isFile()) {
        sqliteMissing = true;
        errors.push('SQLite 快照文件缺失。');
      } else {
        const actualSha = sha256File(sqSafe.path);
        if (actualSha !== manifest.sqlite.sha256) {
          errors.push(`SQLite SHA-256 校验失败（预期 ${manifest.sqlite.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）。`);
        }
        const actualSize = sqSt.size;
        if (actualSize !== manifest.sqlite.sizeBytes) {
          errors.push(`SQLite 文件大小不一致（预期 ${manifest.sqlite.sizeBytes}B，实际 ${actualSize}B）。`);
        }
        sqliteVerify = verifySqliteBackup(sqSafe.path);
        if (!sqliteVerify.ok) {
          errors.push(`SQLite 完整性校验失败：${sqliteVerify.error}`);
        }
      }
    }

    // Verify every asset file confinement, existence, size, and SHA-256.
    let assetsVerified = 0;
    const tamperedAssets = [];
    const missingFiles = [];
    for (const a of manifest.assets) {
      const relCheck = validateArchiveRelPath(a.path, 'assets');
      if (!relCheck.ok) {
        errors.push(`素材路径非法：${a.path}`);
        continue;
      }
      const safe = safeResolveAssetPath(folder, a.path);
      const st = safe.ok ? lstatSync(safe.path, { throwIfNoEntry: false }) : null;
      if (!safe.ok || !st || st.isSymbolicLink() || !st.isFile()) {
        const detail = {
          kind: 'missing_asset_file',
          assetId: a.assetId,
          storedName: a.storedName,
          filename: a.filename,
          reason: 'FILE_MISSING_IN_BACKUP',
        };
        missingFiles.push(detail);
        missingDependencies.push(detail);
        errors.push(`备份中缺失声明的素材文件：${a.storedName}`);
        continue;
      }
      const actualSha = sha256File(safe.path);
      if (actualSha !== a.sha256) {
        tamperedAssets.push(a.storedName);
        errors.push(`素材 ${a.storedName} SHA-256 校验失败（文件被篡改或损坏）。`);
        continue;
      }
      if (st.size !== a.sizeBytes) {
        tamperedAssets.push(a.storedName);
        errors.push(`素材 ${a.storedName} 大小不一致。`);
        continue;
      }
      assetsVerified += 1;
    }

    // Also detect unexpected extra files inside backup/assets or backup/db (reject symlink or foreign files only if dangerous).
    const assetsFolder = join(folder, 'assets');
    if (existsSync(assetsFolder)) {
      const declared = new Set(manifest.assets.map((a) => a.storedName));
      for (const entry of readdirSync(assetsFolder)) {
        const st = lstatSync(join(assetsFolder, entry), { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) {
          errors.push(`备份 assets 目录含非法符号链接：${entry}`);
        } else if (!declared.has(entry)) {
          warnings.push(`备份 assets 目录存在未在清单中声明的额外文件：${entry}`);
        }
      }
    }

    const code = errors.length === 0
      ? 'ok'
      : (tamperedAssets.length > 0 || errors.some((e) => e.includes('SHA-256'))
        ? 'HASH_MISMATCH'
        : sqliteMissing
          ? 'MISSING_SQLITE'
          : missingFiles.length > 0
            ? 'MISSING_ASSET'
            : (sqliteSymlink || errors.some((e) => e.includes('路径非法') || e.includes('路径不安全')
              || e.includes('路径越界') || e.includes('符号链接')))
              ? 'PATH_TRAVERSAL'
              : 'VERIFY_FAILED');

    return {
      ok: errors.length === 0,
      code,
      backupId,
      manifest,
      errors,
      warnings,
      missingDependencies,
      sqliteVerify,
      assetsVerified,
      assetsTotal: manifest.assets.length,
      tamperedAssets,
      missingFiles,
      privacyNotice: PRIVACY_NOTICE,
    };
  }

  function previewFullBackup(backupId) {
    const v = verifyFullBackup(backupId);
    if (!v.manifest) {
      return { ok: false, code: v.code, errors: v.errors };
    }
    const m = v.manifest;
    return {
      ok: v.ok,
      code: v.code,
      backupId,
      verified: v.ok,
      errors: v.errors,
      warnings: v.warnings,
      missingDependencies: v.missingDependencies,
      privacyNotice: PRIVACY_NOTICE,
      summary: {
        label: m.label,
        schema: m.schema,
        schemaVersion: m.schemaVersion,
        createdAtIso: m.createdAtIso,
        activeProjectId: m.activeProjectId,
        parkedProjects: m.coverage?.parkedProjects || [],
        sourceEpoch: m.sourceEpoch,
        totalBytes: m.counts?.totalBytes || 0,
        counts: m.counts,
        media: m.coverage?.media || {},
        domains: m.coverage?.domains || {},
        excludedCategories: m.excludedCategories || [],
        interruptedJobsPolicy: m.interruptedJobsPolicy,
        willOverwriteLiveData: false,
        restoreTargetMode: 'new_isolated_directory',
      },
    };
  }

  function exportPortableBackup(backupId) {
    const v = verifyFullBackup(backupId);
    if (!v.ok) {
      return { ok: false, code: v.code, error: v.errors[0] || '备份校验未通过，拒绝导出。', verify: v };
    }
    const folder = resolveBackupFolder(backupId);
    const sqPath = join(folder, v.manifest.sqlite.path);
    const sqBytes = readFileSync(sqPath);
    const assetPayloads = [];
    let rawTotal = sqBytes.length;
    for (const a of v.manifest.assets) {
      const ab = readFileSync(join(folder, a.path));
      rawTotal += ab.length;
      if (rawTotal > limits.maxPortableTotalBytes) {
        return {
          ok: false,
          code: 'PORTABLE_TOO_LARGE',
          error: `备份总体积超过便携 JSON 导出上限 (${limits.maxPortableTotalBytes}B)，请直接使用本机备份目录。`,
        };
      }
      assetPayloads.push({
        assetId: a.assetId,
        storedName: a.storedName,
        path: a.path,
        mime: a.mime,
        sha256: a.sha256,
        sizeBytes: ab.length,
        dataBase64: ab.toString('base64'),
      });
    }
    const envelope = buildPortableEnvelope({
      manifest: v.manifest,
      sqliteBase64: sqBytes.toString('base64'),
      assetPayloads,
    });
    return { ok: true, backupId, filename: `${backupId}.p1backup.json`, envelope };
  }

  function importPortableBackup(envelope, { label = '' } = {}) {
    const check = validatePortableEnvelope(envelope);
    if (!check.ok) {
      return { ok: false, code: check.code, error: check.error, details: check.details || null };
    }
    const manifest = {
      ...envelope.manifest,
      label: label ? String(label).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 24) : envelope.manifest.label,
    };
    const backupId = manifest.backupId;
    const finalDir = resolveBackupFolder(backupId);
    if (!finalDir) return { ok: false, code: 'INVALID_BACKUP_ID', error: '导入包 backupId 非法。' };
    if (existsSync(finalDir)) {
      return { ok: false, code: 'BACKUP_ALREADY_EXISTS', backupId, error: '该备份 ID 已存在于本机，拒绝静默覆盖。' };
    }

    const stageDir = join(fullDir, `.import_${backupId}_${crypto.randomBytes(3).toString('hex')}`);
    mkdirSync(join(stageDir, 'db'), { recursive: true });
    mkdirSync(join(stageDir, 'assets'), { recursive: true });

    try {
      const sqBytes = Buffer.from(envelope.sqliteBase64, 'base64');
      if (!sqBytes.length || sha256Buffer(sqBytes) !== manifest.sqlite.sha256) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'HASH_MISMATCH', error: '导入的 SQLite 数据 SHA-256 与清单不一致，未写入任何文件。' };
      }
      if (sqBytes.length !== manifest.sqlite.sizeBytes) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'SIZE_MISMATCH', error: '导入的 SQLite 数据大小与清单不一致。' };
      }
      const sqSafe = safeResolveAssetPath(stageDir, manifest.sqlite.path);
      if (!sqSafe.ok) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'PATH_TRAVERSAL', error: '导入的 SQLite 路径非法。' };
      }
      writeBytesAtomic(sqSafe.path, sqBytes);
      writeFileSync(`${sqSafe.path}.sha256`, `${manifest.sqlite.sha256}  ${basename(sqSafe.path)}\n`, 'utf8');

      const sqVerify = verifySqliteBackup(sqSafe.path);
      if (!sqVerify.ok) {
        rmSync(stageDir, { recursive: true, force: true });
        return { ok: false, code: 'SQLITE_CORRUPT', error: `导入的 SQLite 完整性校验失败：${sqVerify.error}` };
      }

      const payloadByPath = new Map(envelope.assetPayloads.map((p) => [p.path, p]));
      for (const a of manifest.assets) {
        const p = payloadByPath.get(a.path);
        if (!p) {
          rmSync(stageDir, { recursive: true, force: true });
          return { ok: false, code: 'MISSING_ASSET', error: `导入包缺少声明的素材载荷：${a.storedName}` };
        }
        const bytes = Buffer.from(p.dataBase64, 'base64');
        if (sha256Buffer(bytes) !== a.sha256 || bytes.length !== a.sizeBytes) {
          rmSync(stageDir, { recursive: true, force: true });
          return { ok: false, code: 'HASH_MISMATCH', error: `导入素材 ${a.storedName} SHA-256 或大小不匹配。` };
        }
        const destSafe = safeResolveAssetPath(stageDir, a.path);
        if (!destSafe.ok) {
          rmSync(stageDir, { recursive: true, force: true });
          return { ok: false, code: 'PATH_TRAVERSAL', error: `导入素材路径非法：${a.path}` };
        }
        writeBytesAtomic(destSafe.path, bytes);
      }

      writeJsonAtomic(join(stageDir, 'manifest.json'), manifest);
      mkdirSync(fullDir, { recursive: true });
      renameSync(stageDir, finalDir);
      return { ok: true, backupId, backupDir: finalDir, manifest };
    } catch (error) {
      rmSync(stageDir, { recursive: true, force: true });
      return { ok: false, code: 'IMPORT_FAILED', error: String(error?.message || error) };
    }
  }

  function restoreToIsolatedCopy(backupId, { confirm = false, now = Date.now(), label = '' } = {}) {
    if (confirm !== true) {
      return {
        ok: false,
        code: 'CONFIRM_REQUIRED',
        error: '恢复到新隔离副本前必须显式确认（confirm: true）。',
      };
    }
    const verify = verifyFullBackup(backupId);
    if (!verify.ok) {
      return {
        ok: false,
        code: verify.code,
        error: verify.errors[0] || '备份校验失败，拒绝恢复（未创建任何部分副本）。',
        verify,
      };
    }

    mkdirSync(recoveriesDir, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[-:.]/g, '').replace('T', '_').replace('Z', '');
    const safeTag = String(label || verify.manifest.label || 'copy').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 20) || 'copy';
    const recoveryId = `rec_${safeTag}_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
    const recoveryDir = join(recoveriesDir, recoveryId);
    const stageDir = join(recoveriesDir, `.staging_${recoveryId}`);
    const stageData = join(stageDir, 'data');
    const stageAssets = join(stageDir, 'assets');
    const stageDbPath = join(stageData, 'rp_store.sqlite');
    mkdirSync(stageData, { recursive: true });
    mkdirSync(stageAssets, { recursive: true });

    try {
      const srcFolder = resolveBackupFolder(backupId);
      const srcSq = join(srcFolder, verify.manifest.sqlite.path);
      copyFileSync(srcSq, stageDbPath);

      let restoredAssetCount = 0;
      for (const a of verify.manifest.assets) {
        const destSafe = safeResolveAssetPath(stageAssets, a.storedName);
        if (!destSafe.ok || dirname(destSafe.path) !== resolve(stageAssets)) {
          throw new Error(`PATH_TRAVERSAL: ${a.storedName}`);
        }
        copyFileSync(join(srcFolder, a.path), destSafe.path);
        const copiedSha = sha256File(destSafe.path);
        if (copiedSha !== a.sha256) {
          throw new Error(`RESTORE_HASH_MISMATCH: ${a.storedName}`);
        }
        restoredAssetCount += 1;
      }

      // Open the NEW isolated DB ONLY — never touch live db or live assetsDir.
      const conn = new DatabaseSync(stageDbPath);
      let sourceEpoch = 'initial';
      const newEpoch = crypto.randomUUID();
      let parkedEpochsRotated = 0;
      const rotatedParkedProjects = [];
      let recoveredJobsCount = 0;
      try {
        conn.exec('PRAGMA journal_mode = WAL;');
        const epochRow = conn.prepare("SELECT value FROM rp_kv WHERE key = 'rp_run_epoch'").get();
        if (epochRow) {
          try { sourceEpoch = String(JSON.parse(epochRow.value) || 'initial'); } catch { sourceEpoch = 'initial'; }
        }
        // Rotate epoch to reject stale async adopt/commands from pre-recovery tabs.
        conn.prepare(
          'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run('rp_run_epoch', JSON.stringify(newEpoch));

        // Rotate epoch for every parked project in project_runtime_v1 so switching back
        // to a parked project cannot reinstate pre-backup async authority. History rows are preserved.
        const hasParkedTable = Boolean(
          conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_runtime_v1'").get(),
        );
        if (hasParkedTable) {
          const parkedProjectsRows = conn.prepare(
            'SELECT DISTINCT project FROM project_runtime_v1 ORDER BY project',
          ).all();
          const upsertParkedEpoch = conn.prepare(
            'INSERT INTO project_runtime_v1 (project, key, value) VALUES (?, ?, ?) '
              + 'ON CONFLICT(project, key) DO UPDATE SET value = excluded.value',
          );
          const readParkedEpoch = conn.prepare(
            "SELECT value FROM project_runtime_v1 WHERE project = ? AND key = 'rp_run_epoch'",
          );
          for (const row of parkedProjectsRows) {
            const proj = String(row.project || '');
            if (!proj) continue;
            const prevRow = readParkedEpoch.get(proj);
            let prevEpoch = null;
            if (prevRow) {
              try { prevEpoch = String(JSON.parse(prevRow.value) || 'initial'); } catch { prevEpoch = 'initial'; }
            }
            const nextParkedEpoch = crypto.randomUUID();
            upsertParkedEpoch.run(proj, 'rp_run_epoch', JSON.stringify(nextParkedEpoch));
            parkedEpochsRotated += 1;
            rotatedParkedProjects.push({
              project: proj,
              previousEpoch: prevEpoch,
              newEpoch: nextParkedEpoch,
            });
          }
        }

        // Mark interrupted queued/running external jobs as failed/needs_attention — never auto-retry paid work.
        const jobsRow = conn.prepare("SELECT value FROM rp_kv WHERE key = 'production_jobs_v1'").get();
        if (jobsRow) {
          const parsedJobs = JSON.parse(jobsRow.value);
          const rec = recoverJobsOnBoot(parsedJobs, now);
          recoveredJobsCount = rec.recoveredCount;
          if (recoveredJobsCount > 0) {
            const enriched = {};
            for (const [jid, job] of Object.entries(rec.jobs)) {
              if (job && parsedJobs?.[jid] && (parsedJobs[jid].status === 'queued' || parsedJobs[jid].status === 'running')) {
                enriched[jid] = {
                  ...job,
                  needsAttention: true,
                  autoRetried: false,
                  errorMessage: '恢复副本：原 queued/running 外部任务已标记为待处理/失败，未自动重试付费调用。',
                };
              } else {
                enriched[jid] = job;
              }
            }
            conn.prepare(
              'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            ).run('production_jobs_v1', JSON.stringify(enriched));
          }
        }

        // Write a real recovery metadata record inside the restored DB without fabricating turn receipts.
        conn.prepare(
          'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run('p1_last_recovery_meta', JSON.stringify({
          backupId,
          recoveryId,
          restoredAt: now,
          sourceEpoch,
          newEpoch,
          parkedEpochsRotated,
          rotatedParkedProjects,
          recoveredJobsCount,
          isolatedCopy: true,
        }));

        checkpointSqlite(conn, 'TRUNCATE');
      } finally {
        conn.close();
      }

      const finalDbPath = join(recoveryDir, 'data', 'rp_store.sqlite');
      const finalAssetsDir = join(recoveryDir, 'assets');
      const receipt = buildRecoveryReceipt({
        backupId,
        manifest: verify.manifest,
        restoredAt: now,
        recoveryDir,
        recoveryDbPath: finalDbPath,
        recoveryAssetsDir: finalAssetsDir,
        sourceEpoch,
        newEpoch,
        recoveredJobsCount,
        restoredAssetCount,
        missingDependencies: verify.missingDependencies,
        warnings: verify.warnings,
        verifySummary: {
          ok: true,
          sqliteIntegrity: verify.sqliteVerify?.integrity || 'ok',
          tableCount: verify.sqliteVerify?.tableCount || 0,
          assetsVerified: verify.assetsVerified,
          assetsTotal: verify.assetsTotal,
          mediaComplete: Boolean(verify.manifest?.coverage?.media?.complete)
            && verify.missingDependencies.length === 0,
          missingDependenciesCount: verify.missingDependencies.length,
        },
      });
      receipt.recoveryId = recoveryId;
      receipt.parkedEpochsRotated = parkedEpochsRotated;
      receipt.rotatedParkedProjects = rotatedParkedProjects;

      writeJsonAtomic(join(stageDir, 'recovery_receipt.json'), receipt);
      renameSync(stageDir, recoveryDir);

      // Persist receipt index in recoveriesDir (read-only metadata about server-owned copies).
      return { ok: true, recoveryId, recoveryDir, receipt };
    } catch (error) {
      rmSync(stageDir, { recursive: true, force: true });
      return { ok: false, code: 'RESTORE_FAILED', error: String(error?.message || error) };
    }
  }

  function listRecoveries() {
    if (!existsSync(recoveriesDir)) return [];
    const out = [];
    for (const name of readdirSync(recoveriesDir)) {
      if (!name.startsWith('rec_')) continue;
      const folder = join(recoveriesDir, name);
      const st = lstatSync(folder, { throwIfNoEntry: false });
      if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
      const receipt = readJsonSafe(join(folder, 'recovery_receipt.json'));
      if (receipt) out.push(receipt);
    }
    return out.sort((a, b) => (Number(b.restoredAt) || 0) - (Number(a.restoredAt) || 0));
  }

  return {
    fullDir,
    recoveriesDir,
    createFullBackup,
    listFullBackups,
    verifyFullBackup,
    previewFullBackup,
    exportPortableBackup,
    importPortableBackup,
    restoreToIsolatedCopy,
    listRecoveries,
  };
}
