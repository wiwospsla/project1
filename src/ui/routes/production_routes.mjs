// src/ui/routes/production_routes.mjs - Module 09+10 HTTP API controller.
// Reuses asset_meta_map, assets table, project KV (production_jobs_v1), turn_receipts.mjs,
// board_routes.mjs (inspectWorkTarget / adoptAssetIntoWork), gallery_routes.mjs (adoptAssetIntoGallery),
// and the same imageGenerator / P1_IMAGE_ADAPTER contract as art_routes.mjs.

import crypto from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, statSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { safeResolveAssetPath } from '../../infrastructure/security_guards.mjs';
import { sniffImageDimensions, validateImageDimensions } from '../../core/render_arbiter.mjs';
import { computeContentKey, findDuplicateAsset, buildAssetIndex } from '../../core/asset_pipeline.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { createRpWorldState } from '../../core/rp_engine.mjs';
import { lifeWorld } from '../../core/life.mjs';
import { mediaKey } from '../../core/subject_index.mjs';
import { runEpoch, checkTurn, persistReceipt } from './turn_receipts.mjs';
import { inspectWorkTarget, adoptAssetIntoWork } from './board_routes.mjs';
import { adoptAssetIntoGallery } from './gallery_routes.mjs';
import {
  PRODUCTION_MODULE_VERSION,
  CANCEL_BILLING_NOTICE,
  ASSET_ORIGINS,
  ASSET_SCOPES,
  normalizeAssetMeta,
  normalizePricingContract,
  isAudioIntent,
  filterAssetCatalog,
  parseProductionIntent,
  buildTargetSnapshot,
  evaluateTargetValidity,
  canTransitionJob,
  recoverJobsOnBoot,
} from '../../core/production_assistant.mjs';
import { evaluateModuleGate, resolveModuleProviderState } from '../../core/module_runtime.mjs';
import {
  createBackboneRegistry,
  resolveBackbone,
  planBackbone,
  applyBackbone,
} from '../../core/backbone_contract.mjs';

const JOBS_KV = 'production_jobs_v1';
const MAX_CONCURRENT = 1;
const JOB_ID_RE = /^job_[a-zA-Z0-9_-]{6,64}$/;
const COMMAND_ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;
const PROD_BACKBONE_SCOPE = 'production';
const PROD_BACKBONE_OPS = ['production_import', 'production_meta_update', 'production_job_create',
  'production_job_retry', 'production_adopt_apply'];
const PROD_RECEIPTS_KEY = 'production_module_receipts';
const PROD_DEFAULT_SEED = 'production-plan-v1';

const prodStableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});

const prodProviderState = (getKv) => resolveModuleProviderState(getKv, 'production') || {
  enabled: true,
  providerId: 'studio.production',
  version: PRODUCTION_MODULE_VERSION,
  label: '内置制作控制层',
};

const prodReceipts = (getKv) => {
  const raw = getKv(PROD_RECEIPTS_KEY, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
};

const prodBackboneRegistry = (providerState = {}) => {
  const ver = typeof providerState.version === 'string' && /^\d+\.\d+\.\d+$/.test(providerState.version)
    ? providerState.version
    : PRODUCTION_MODULE_VERSION;
  return createBackboneRegistry([{
    id: providerState.providerId || 'studio.production',
    version: ver,
    enabled: providerState.enabled !== false,
    readOnly: false,
    observers: ['author'],
    reads: ['production_jobs_v1', 'asset_meta_map'],
    writes: ['production_jobs_v1', 'asset_meta_map'],
    operations: PROD_BACKBONE_OPS,
  }]);
};

const resolveProdBackboneEnvelope = (provider, { ref, purpose = 'plan', observer = 'author' } = {}) => (
  resolveBackbone(prodBackboneRegistry(provider), {
    providerId: provider.providerId || 'studio.production',
    observer: observer === 'author' ? 'author' : String(observer || 'author'),
    scope: PROD_BACKBONE_SCOPE,
    ref,
    purpose,
  })
);

function prodTargetRev(snapshot) {
  if (snapshot?.targetType === 'actor') return Number.isInteger(snapshot.actorRev) ? snapshot.actorRev : 0;
  return Number.isInteger(snapshot?.workRev) ? snapshot.workRev : 0;
}

function normalizeAdoptInput(body, snapshot, assetMeta, { fieldInput, freshConfirm, expectedRevInput }) {
  return {
    op: snapshot.targetType === 'actor' ? 'adopt_gallery_asset' : 'adopt_work_asset',
    assetId: String(body?.assetId || ''),
    jobId: body?.jobId || null,
    targetSnapshot: snapshot,
    freshConfirm: Boolean(freshConfirm),
    expectedRev: expectedRevInput,
    ...(snapshot.targetType === 'actor'
      ? {
          actorId: snapshot.actorId,
          label: body?.label || assetMeta?.label || '采用候选',
          category: body?.category || '日常',
          wear: body?.wear !== false,
        }
      : {
          workId: snapshot.workId,
          shotId: snapshot.shotId || null,
          clipId: snapshot.clipId || null,
          field: fieldInput,
        }),
  };
}

function buildProdBackbonePlan(provider, { ref, input, at = 0, seed = PROD_DEFAULT_SEED, observer = 'author' }) {
  const resolved = resolveProdBackboneEnvelope(provider, { ref, purpose: 'plan', observer });
  if (!resolved.ok) return resolved;
  return planBackbone(resolved, input, {
    ruleVersion: PRODUCTION_MODULE_VERSION,
    at,
    seed: String(seed || PROD_DEFAULT_SEED),
  });
}

function verifyProdAdoptBackbonePlan(provider, incomingPlan, expectedInput, { ref, at = 0 }) {
  const provId = provider.providerId || 'studio.production';
  const provVer = provider.version || PRODUCTION_MODULE_VERSION;
  if (incomingPlan?.schema !== 'p1.backbone_plan.v1'
    || typeof incomingPlan?.planId !== 'string'
    || !incomingPlan.planId.trim()) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_envelope' };
  }
  if (incomingPlan.providerId !== provId) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'provider_mismatch' };
  }
  if (incomingPlan.providerVersion !== provVer || incomingPlan.ruleVersion !== PRODUCTION_MODULE_VERSION) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'version_mismatch' };
  }
  if (incomingPlan.scope !== PROD_BACKBONE_SCOPE) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'scope_mismatch' };
  }
  if (incomingPlan.at !== at) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'base_rev_mismatch' };
  }
  if (typeof incomingPlan.seed !== 'string') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'seed_invalid' };
  }
  const canonical = buildProdBackbonePlan(provider, {
    ref,
    input: expectedInput,
    at,
    seed: incomingPlan.seed,
  });
  if (!canonical.ok) return canonical;
  if (canonical.planId !== incomingPlan.planId || prodStableJson(canonical.plan) !== prodStableJson(incomingPlan)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'canonical_plan_mismatch' };
  }
  return { ok: true, canonical };
}

function assetVisibleInProject(meta, projectId) {
  if (!meta || typeof meta !== 'object') return false;
  if (!projectId || projectId === 'all') return true;
  if (meta.projectId === projectId) return true;
  const assoc = meta.projectAssociations && typeof meta.projectAssociations === 'object' ? meta.projectAssociations : null;
  if (assoc && Object.hasOwn(assoc, projectId)) return true;
  return !meta.projectId;
}

function projectScopedAssetMeta(meta, projectId, fallbackPreset = 'windblume') {
  if (!meta || typeof meta !== 'object') return {};
  const assoc = meta.projectAssociations && typeof meta.projectAssociations === 'object'
    ? meta.projectAssociations[projectId]
    : null;
  if (meta.projectId && meta.projectId !== projectId && assoc && typeof assoc === 'object') {
    return {
      ...meta,
      projectId,
      preset: assoc.preset || fallbackPreset,
      origin: assoc.origin || 'imported',
      source: assoc.source || 'local_import',
      license: assoc.license || 'local-private',
      scope: assoc.scope || 'project',
      label: assoc.label || meta.filename || meta.url || '',
      tags: Array.isArray(assoc.tags) ? assoc.tags : [],
      protected: Boolean(meta.protected || assoc.protected || assoc.origin === 'original' || assoc.candidate),
      candidate: Boolean(assoc.candidate || assoc.origin === 'generated_candidate'),
      jobId: assoc.jobId || null,
      parentAssetId: assoc.parentAssetId || null,
      // Never leak owner project's provenance dictionary to another project
      projectAssociations: undefined,
    };
  }
  return { ...meta, projectAssociations: undefined };
}

function validateExplicitCommand(body, projectId, epoch) {
  const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
  if (!commandId || !COMMAND_ID_RE.test(commandId)) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND_ID', message: '必须提供稳定的 commandId（1–96 位字母/数字/_/-）。' };
  }
  const reqProject = body?.projectId;
  if (typeof reqProject !== 'string' || !reqProject.trim()) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND', message: '必须显式提供 projectId。' };
  }
  if (reqProject !== projectId) {
    return { ok: false, status: 409, code: 'SCOPE_MISMATCH', message: '工程已切换，请求作用域不匹配。' };
  }
  const reqEpoch = body?.epoch;
  if (typeof reqEpoch !== 'string' || !reqEpoch.trim()) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND', message: '必须显式提供 epoch。' };
  }
  if (reqEpoch !== epoch) {
    return { ok: false, status: 409, code: 'STALE_RUN', message: '运行代次已变更，请刷新后重试。' };
  }
  return { ok: true, commandId, projectId: reqProject, epoch: reqEpoch };
}

function activeProjectId(ctx) {
  const id = ctx.getKv('rp_projects_index')?.activeId;
  return typeof id === 'string' && id ? id : 'default';
}

function currentPreset(ctx) {
  return ctx.getKv('rp_mainline_state')?.preset || 'windblume';
}

function readJobs(ctx) {
  const raw = ctx.getKv(JOBS_KV, null);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function saveJobs(ctx, jobs) {
  ctx.setKv(JOBS_KV, jobs);
}

function updateJob(ctx, jobId, patchFn) {
  const jobs = readJobs(ctx);
  const current = jobs[jobId];
  if (!current) return null;
  const next = patchFn(current);
  if (!next) return current;
  saveJobs(ctx, { ...jobs, [jobId]: next });
  return next;
}

function diskAssetSize(assetRoot, asset) {
  try {
    const storedName = String(asset?.url || '').slice('/assets/'.length);
    const safe = safeResolveAssetPath(assetRoot, storedName);
    if (!safe.ok) return 0;
    const size = statSync(safe.path).size;
    return Number.isFinite(size) && size > 0 ? size : 0;
  } catch {
    return 0;
  }
}

function auditScopeForLibrary(ctx) {
  const studio = ctx.getKv('unified_studio_state', null) || createEmptyStudioState();
  const saves = [0, 1, 2, 3].map((i) => ctx.getKv(`rp_quicksave_${i}`)?.world?.studio);
  const undo = ctx.getKv('rp_undo_stack', []).map((ref) => (typeof ref === 'string' ? ctx.getKv(ref) : ref));
  return {
    ...studio,
    gallery: ctx.getKv('oc_gallery_v1'),
    boards: ctx.getKv('director_boards'),
    directorImages: ctx.getKv('director_images'),
    parked: ctx.inactiveReferences?.() || [],
    works: ctx.getKv('director_work_index'),
    productionJobs: readJobs(ctx),
    assetMeta: ctx.getKv('asset_meta_map', {}),
    restoreSources: [ctx.getKv('unified_studio_history'), ...undo, ...saves],
  };
}

function collectDetailedUsages(ctx, url) {
  const usages = [];
  if (!url) return usages;
  const slots = ctx.getAssetSlots?.() || {};
  for (const [slot, rec] of Object.entries(slots)) {
    if (rec?.url === url) usages.push({ kind: 'slot', id: slot, label: `槽位 ${slot}` });
  }
  const workIndex = ctx.getKv('director_work_index', {}) || {};
  for (const [workId, entry] of Object.entries(workIndex)) {
    if (!entry || typeof entry !== 'object') continue;
    const refs = Array.isArray(entry.assetRefs) ? entry.assetRefs : [];
    if (refs.includes(url)) {
      usages.push({
        kind: 'work',
        id: workId,
        projectId: entry.projectId,
        preset: entry.preset,
        label: `作品「${entry.title || '未命名作品'}」`,
        href: `/director?workId=${encodeURIComponent(workId)}`,
      });
    }
  }
  const gallery = ctx.getKv('oc_gallery_v1', {}) || {};
  for (const [key, rec] of Object.entries(gallery)) {
    if (!rec || typeof rec !== 'object') continue;
    const hit = Array.isArray(rec.looks) ? rec.looks.find((l) => l?.url === url) : null;
    if (hit) {
      usages.push({
        kind: 'actor',
        id: rec.base?.id || key,
        label: `人物「${rec.base?.name || rec.base?.id || key}」· 外观「${hit.label || '版本'}」`,
      });
    }
  }
  const jobs = readJobs(ctx);
  for (const job of Object.values(jobs)) {
    if (!job || typeof job !== 'object') continue;
    const isCand = Array.isArray(job.candidates) && job.candidates.some((c) => c?.url === url);
    if (isCand) {
      usages.push({
        kind: 'job_candidate',
        id: job.jobId,
        projectId: job.projectId,
        label: `任务候选 ${job.jobId}（${job.status}）`,
      });
    }
  }
  return usages;
}

function activeProjectLabel(ctx, projectId) {
  const idx = ctx.getKv('rp_projects_index');
  const found = Array.isArray(idx?.projects) ? idx.projects.find((p) => p && p.id === projectId) : null;
  if (found?.name && String(found.name).trim()) return String(found.name).trim();
  return projectId === 'default' ? '默认工程' : projectId;
}

function registerImmutableBytes(ctx, { bytes, mime, filename, slot = 'library_import', meta = {} }) {
  const maxBytes = Number(ctx.maxAssetBytes) || 2 * 1024 * 1024;
  const maxMb = (maxBytes / (1024 * 1024)).toFixed(maxBytes % (1024 * 1024) === 0 ? 0 : 1);
  const ext = ctx.assetExtensions.get(mime);
  if (!ext) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MIME',
      message: `不支持的文件格式（${mime || '未知'}），仅支持 PNG、JPEG、WebP、GIF 等受支持本地素材。`,
    };
  }
  if (!bytes?.length) {
    return { ok: false, status: 400, code: 'EMPTY_ASSET', message: '文件内容为空，无法导入。' };
  }
  if (bytes.length > maxBytes) {
    return {
      ok: false,
      status: 400,
      code: 'ASSET_TOO_LARGE',
      message: `文件体积 ${((bytes.length) / (1024 * 1024)).toFixed(2)} MiB 超过单文件上限 ${maxMb} MiB，请压缩或缩小尺寸后重试。`,
      maxAssetBytes: maxBytes,
    };
  }

  let imgMeta = null;
  if (mime.startsWith('image/')) {
    const dims = sniffImageDimensions(bytes);
    if (dims) {
      const check = validateImageDimensions(dims);
      if (!check.ok) {
        return {
          ok: false,
          status: 400,
          code: check.code || 'INVALID_DIMENSIONS',
          message: `图片尺寸校验未通过（${dims.width}×${dims.height}）：${check.code || '超出安全解码上限'}，请缩小分辨率后重试。`,
        };
      }
      imgMeta = { width: check.width, height: check.height, decodedBytes: check.decodedBytes };
    }
  }

  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  const contentKey = computeContentKey(bytes);
  const metaMap = ctx.getKv('asset_meta_map', {});
  const existing = ctx.listAssets().map((a) => ({
    ...a,
    contentHash: metaMap[a.assetId]?.sha256 || metaMap[a.assetId]?.contentKey || '',
  }));
  const dup = findDuplicateAsset(existing, sha256, mime);
  const projectId = meta.projectId || activeProjectId(ctx);
  const preset = meta.preset || currentPreset(ctx);

  if (dup) {
    const prevMeta = metaMap[dup.assetId] || {};
    const ownerProject = prevMeta.projectId || projectId;
    const prevAssoc = prevMeta.projectAssociations && typeof prevMeta.projectAssociations === 'object'
      ? prevMeta.projectAssociations
      : {};
    // Preserve immutable provenance & original protection. Never let project B overwrite project A's metadata.
    if (ownerProject === projectId) {
      const nextMeta = {
        ...prevMeta,
        protected: Boolean(
          prevMeta.protected || prevMeta.origin === 'original' || meta.protected || meta.origin === 'original' || meta.candidate,
        ),
        origin: prevMeta.origin === 'original' ? 'original' : (prevMeta.origin || meta.origin || 'imported'),
        sha256: prevMeta.sha256 || sha256,
        contentKey: prevMeta.contentKey || contentKey,
        sizeBytes: prevMeta.sizeBytes || bytes.length,
        imgMeta: prevMeta.imgMeta || imgMeta,
        url: dup.url,
        filename: prevMeta.filename || dup.filename,
        projectAssociations: {
          ...prevAssoc,
          ...(meta.projectAssociations && typeof meta.projectAssociations === 'object' ? meta.projectAssociations : {}),
        },
      };
      ctx.setKv('asset_meta_map', { ...metaMap, [dup.assetId]: nextMeta });
      return {
        ok: true,
        deduplicated: true,
        assetId: dup.assetId,
        url: dup.url,
        mime,
        filename: nextMeta.filename,
        meta: normalizeAssetMeta(projectScopedAssetMeta(nextMeta, projectId, preset), { ...dup, mime, url: dup.url }, projectId, preset),
      };
    }

    // Foreign-project duplicate: record a scoped association for projectId WITHOUT touching owner metadata.
    const existingAssoc = prevAssoc[projectId] && typeof prevAssoc[projectId] === 'object' ? prevAssoc[projectId] : null;
    const scopedAssoc = {
      projectId,
      preset,
      origin: existingAssoc?.origin === 'original'
        ? 'original'
        : (meta.origin === 'original' ? 'original' : (existingAssoc?.origin || meta.origin || 'imported')),
      protected: Boolean(existingAssoc?.protected || meta.protected || meta.origin === 'original' || meta.candidate),
      source: existingAssoc?.source || meta.source || 'local_import',
      license: existingAssoc?.license || meta.license || 'local-private',
      scope: existingAssoc?.scope || meta.scope || 'project',
      kind: existingAssoc?.kind || meta.kind || (mime.startsWith('audio/') ? 'audio' : 'image'),
      label: existingAssoc?.label || meta.label || filename || dup.filename,
      tags: Array.isArray(existingAssoc?.tags) ? existingAssoc.tags : (Array.isArray(meta.tags) ? meta.tags : []),
      candidate: Boolean(existingAssoc?.candidate || meta.candidate || meta.origin === 'generated_candidate'),
      jobId: existingAssoc?.jobId || meta.jobId || null,
      parentAssetId: existingAssoc?.parentAssetId || meta.parentAssetId || null,
      createdAt: existingAssoc?.createdAt || Date.now(),
    };
    const nextMeta = {
      ...prevMeta,
      // Upgrade physical GC protection monotonically, never weaken or overwrite owner fields.
      protected: Boolean(prevMeta.protected || prevMeta.origin === 'original' || scopedAssoc.protected),
      sha256: prevMeta.sha256 || sha256,
      contentKey: prevMeta.contentKey || contentKey,
      sizeBytes: prevMeta.sizeBytes || bytes.length,
      imgMeta: prevMeta.imgMeta || imgMeta,
      url: dup.url,
      filename: prevMeta.filename || dup.filename,
      projectAssociations: {
        ...prevAssoc,
        [projectId]: scopedAssoc,
      },
    };
    ctx.setKv('asset_meta_map', { ...metaMap, [dup.assetId]: nextMeta });
    return {
      ok: true,
      deduplicated: true,
      assetId: dup.assetId,
      url: dup.url,
      mime,
      filename: nextMeta.filename,
      meta: normalizeAssetMeta(projectScopedAssetMeta(nextMeta, projectId, preset), { ...dup, mime, url: dup.url }, projectId, preset),
    };
  }

  const assetId = 'asset_' + crypto.randomBytes(6).toString('hex');
  const storedName = `${assetId}${ext}`;
  const safeStored = safeResolveAssetPath(ctx.assetRoot, storedName);
  if (!safeStored.ok) return { ok: false, status: 400, code: 'INVALID_ASSET_PATH' };
  const cleanName = typeof filename === 'string' ? basename(filename.replace(/\\/g, '/')).replace(/\0/g, '') : '';
  const safeName = !cleanName || cleanName === '.' || cleanName === '..' ? storedName : cleanName;
  const url = '/assets/' + storedName;
  const now = Date.now();
  const entryMeta = {
    ...normalizeAssetMeta({
      ...meta,
      createdAt: now,
      sha256,
      contentKey,
      sizeBytes: bytes.length,
      imgMeta,
    }, { assetId, filename: safeName, mime, url, createdAt: now }, projectId, preset),
    url,
    filename: safeName,
  };

  writeFileSync(safeStored.path, bytes, { flag: 'wx' });
  try {
    ctx.transaction(() => {
      ctx.insertAsset.run(assetId, slot, safeName, mime, storedName, now);
      ctx.setKv('asset_meta_map', { ...metaMap, [assetId]: entryMeta });
    });
  } catch (error) {
    try { unlinkSync(safeStored.path); } catch { /* preserve db error */ }
    throw error;
  }
  return { ok: true, deduplicated: false, assetId, url, mime, filename: safeName, meta: entryMeta };
}

function inspectGalleryTarget(ctx, { actorId, preset, projectId }) {
  const activeProj = activeProjectId(ctx);
  const activePre = currentPreset(ctx);
  const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
  const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
  const world = lifeWorld(st, rp);
  const library = ctx.getKv('oc_gallery_v1', {}) || {};
  const actor = Object.values(world.actors || {}).find((a) => a && a.id === actorId);
  if (!actor) {
    return { exists: false, projectId: activeProj, preset: activePre, epoch: runEpoch(ctx) };
  }
  const slotOf = (a) => ctx.portraitSlotFor(a.linkedOcId || `card:${a.id}`, rp);
  const identity = JSON.stringify([activePre, slotOf(actor)]);
  const record = library[identity] || {};
  return {
    exists: true,
    actorId: actor.id,
    name: actor.name,
    actorRev: record.rev || 0,
    projectId: activeProj,
    preset: activePre,
    epoch: runEpoch(ctx),
    locked: false,
  };
}

function liveTargetForSnapshot(ctx, snapshot) {
  const proj = activeProjectId(ctx);
  const pre = currentPreset(ctx);
  const ep = runEpoch(ctx);
  if (!snapshot) return { projectId: proj, preset: pre, epoch: ep, exists: false };
  if (snapshot.targetType === 'actor') {
    return inspectGalleryTarget(ctx, { actorId: snapshot.actorId, preset: pre, projectId: proj });
  }
  if (snapshot.targetType === 'library') {
    return { exists: true, projectId: proj, preset: pre, epoch: ep };
  }
  const info = inspectWorkTarget(ctx, {
    workId: snapshot.workId,
    preset: pre,
    projectId: proj,
    shotId: snapshot.shotId,
    clipId: snapshot.clipId,
  });
  return { ...info, projectId: proj, preset: pre, epoch: ep };
}

function allowedReferencesForContext(ctx, { workId = null, actorId = null, requestedUrls = [] } = {}) {
  const metaMap = ctx.getKv('asset_meta_map', {}) || {};
  const allowed = [];
  const seen = new Set();
  const pushUrl = (url, label) => {
    if (!url || typeof url !== 'string' || !url.startsWith('/assets/') || seen.has(url)) return;
    const hit = Object.entries(metaMap).find(([, m]) => m?.url === url);
    const assetId = hit?.[0] || null;
    const rawMeta = hit?.[1] || {};
    const proj = activeProjectId(ctx);
    if (rawMeta.projectId && !assetVisibleInProject(rawMeta, proj)) return; // never leak foreign project refs
    const meta = projectScopedAssetMeta(rawMeta, proj, currentPreset(ctx));
    seen.add(url);
    allowed.push({ assetId, url, label: label || meta.label || assetId || url, origin: meta.origin || 'imported' });
  };
  if (workId) {
    const entry = (ctx.getKv('director_work_index', {}) || {})[workId];
    if (entry?.projectId === activeProjectId(ctx)) {
      for (const u of entry.assetRefs || []) pushUrl(u, '当前作品引用');
    }
  }
  if (actorId) {
    const rp = ctx.getKv('rp_mainline_state') || createRpWorldState();
    const st = ctx.getKv('unified_studio_state') || createEmptyStudioState();
    const slot = ctx.portraitSlotFor(`card:${actorId}`, rp);
    const key = mediaKey(currentPreset(ctx), slot, 'image', 'default');
    const active = st.cube?.mediaBindings?.[key];
    if (active?.url) pushUrl(active.url, '当前角色立绘');
    if (active?.original?.url) pushUrl(active.original.url, '当前角色原图');
  }
  for (const u of Array.isArray(requestedUrls) ? requestedUrls : []) pushUrl(u);
  return allowed;
}

export function createProductionController({
  routeCtx,
  adapterPath = process.env.P1_IMAGE_ADAPTER || '',
  imageGenerator = null,
  maxConcurrent = MAX_CONCURRENT,
} = {}) {
  const activeControllers = new Map(); // jobId -> AbortController
  const queue = [];
  let runningCount = 0;

  // Determine provider mode honestly (no global credential mutation, no fabricated pricing).
  function providerInfo() {
    if (typeof imageGenerator === 'function') {
      return {
        configured: true,
        mode: 'local_mock',
        label: '本地模拟适配器（测试/离线可用，费用为 0）',
        pricing: { known: true, perImage: 0, currency: 'LOCAL_MOCK', source: 'local_mock', capEnforced: true },
      };
    }
    if (adapterPath) {
      // External pricing is UNKNOWN unless a trusted adapter contract explicitly supplies it.
      // Never accept client-supplied pricing or fabricate defaults like $0.04/image.
      const trustedPricing = normalizePricingContract(
        routeCtx.getAdapterPricing?.(adapterPath) || null,
      );
      return {
        configured: true,
        mode: 'external',
        label: trustedPricing
          ? `已配置外部生图适配器（报价来源：${trustedPricing.source}）`
          : '已配置外部生图适配器（价格未知，产生外部调用）',
        pricing: trustedPricing || { known: false, perImage: null, currency: 'UNKNOWN', source: 'unknown', capEnforced: false },
      };
    }
    return {
      configured: false,
      mode: 'offline',
      label: '未启用生图适配器（可本地导入、浏览与手动绑定）',
      pricing: { known: true, perImage: 0, currency: 'NONE', source: 'offline', capEnforced: true },
    };
  }

  // Startup recovery: mark interrupted running/queued jobs failed without auto paid retry.
  function recoverOnBoot() {
    const jobs = readJobs(routeCtx);
    const { jobs: next, recoveredCount } = recoverJobsOnBoot(jobs, Date.now());
    if (recoveredCount > 0) saveJobs(routeCtx, next);
    return recoveredCount;
  }

  async function runOneJob(jobId) {
    const jobs = readJobs(routeCtx);
    const job = jobs[jobId];
    if (!job || job.status !== 'queued') return;
    if (!canTransitionJob(job.status, 'running')) return;

    const controller = new AbortController();
    activeControllers.set(jobId, controller);
    updateJob(routeCtx, jobId, (j) => ({
      ...j,
      status: 'running',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }));

    let dir = null;
    try {
      const pInfo = providerInfo();
      if (!pInfo.configured) {
        throw Object.assign(new Error('当前服务未启用生图适配器'), { code: 'PROVIDER_UNAVAILABLE' });
      }
      const run = typeof imageGenerator === 'function'
        ? imageGenerator
        : (await import(pathToFileURL(adapterPath).href)).generateImage;
      dir = mkdtempSync(join(tmpdir(), 'p1-prod-job-'));
      const result = await run({
        prompt: job.prompt,
        size: job.size,
        n: job.count || 1,
        outDir: dir,
        name: jobId,
        signal: controller.signal,
        timeoutMs: 600000,
      });

      // Re-read job in case it was cancelled while awaiting adapter.
      const latest = readJobs(routeCtx)[jobId];
      if (!latest || latest.status === 'cancelled') return;

      const files = Array.isArray(result?.files) ? result.files : [];
      if (!files.length) throw Object.assign(new Error('适配器未返回候选图片'), { code: 'EMPTY_RESULT' });

      const candidates = [];
      for (let i = 0; i < files.length; i += 1) {
        const bytes = readFileSync(files[i]);
        const registered = registerImmutableBytes(routeCtx, {
          bytes,
          mime: 'image/png',
          filename: `${jobId}_cand_${i + 1}.png`,
          slot: 'production_candidate',
          meta: {
            origin: 'generated_candidate',
            candidate: true,
            protected: true,
            jobId,
            projectId: job.projectId,
            preset: job.preset,
            scope: job.targetSnapshot?.workId ? 'work' : (job.targetSnapshot?.actorId ? 'actor' : 'project'),
            kind: job.assetKind || 'image',
            label: `${job.targetSnapshot?.label || job.assetKind || '候选'} · #${i + 1}`,
            source: pInfo.mode === 'local_mock' ? 'local_mock_adapter' : 'external_adapter',
            license: pInfo.mode === 'local_mock' ? 'local-synthetic' : 'generated-unverified',
            tags: ['candidate', job.assetKind || 'image', job.targetSnapshot?.workId ? 'work' : 'library'],
          },
        });
        if (!registered.ok) {
          throw Object.assign(new Error(`候选入库失败：${registered.code}`), { code: registered.code });
        }
        candidates.push({
          assetId: registered.assetId,
          url: registered.url,
          filename: registered.filename,
          mime: registered.mime,
          deduplicated: registered.deduplicated,
          createdAt: Date.now(),
        });
      }

      updateJob(routeCtx, jobId, (j) => {
        if (j.status === 'cancelled') {
          // Keep candidates even if cancelled mid-flight so nothing generated/paid is silently lost.
          return { ...j, candidates: [...(j.candidates || []), ...candidates], updatedAt: Date.now() };
        }
        return {
          ...j,
          status: 'ready',
          candidates: [...(j.candidates || []), ...candidates],
          finishedAt: Date.now(),
          updatedAt: Date.now(),
        };
      });
    } catch (error) {
      updateJob(routeCtx, jobId, (j) => {
        if (j.status === 'cancelled') return j;
        return {
          ...j,
          status: 'failed',
          errorCode: error?.code || (controller.signal.aborted ? 'CANCELLED' : 'ADAPTER_ERROR'),
          errorMessage: error?.message || '生成未完成，未自动重试。',
          finishedAt: Date.now(),
          updatedAt: Date.now(),
        };
      });
    } finally {
      activeControllers.delete(jobId);
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      runningCount = Math.max(0, runningCount - 1);
      pumpQueue();
    }
  }

  function pumpQueue() {
    while (runningCount < maxConcurrent && queue.length > 0) {
      const nextId = queue.shift();
      const job = readJobs(routeCtx)[nextId];
      if (!job || job.status !== 'queued') continue;
      runningCount += 1;
      void runOneJob(nextId);
    }
  }

  function enqueueJob(jobId) {
    if (!queue.includes(jobId)) queue.push(jobId);
    pumpQueue();
  }

  function createJobFromRequest(body, projectId, preset, epoch, { allowImplicitCommand = false } = {}) {
    const pInfo = providerInfo();
    if (!pInfo.configured) {
      return { ok: false, status: 503, code: 'PROVIDER_UNAVAILABLE', message: '当前服务未启用生图适配器，可导入本地图片。' };
    }
    if (body?.confirmed !== true) {
      return { ok: false, status: 400, code: 'CONFIRM_REQUIRED', message: '执行前需显式确认目标、数量、约束与费用说明。' };
    }

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || prompt.length > 2500) {
      return { ok: false, status: 400, code: 'INVALID_PROMPT', message: '提示词长度需在 1–2500 字之间。' };
    }

    // Explicit command/project/epoch + full fingerprint receipt replay BEFORE creating a second paid task.
    const hasExplicitCmd = Object.hasOwn(body, 'commandId') || Object.hasOwn(body, 'projectId') || Object.hasOwn(body, 'epoch');
    let cmdInfo = null;
    if (!allowImplicitCommand || hasExplicitCmd) {
      const checked = validateExplicitCommand(body, projectId, epoch);
      if (!checked.ok) return checked;
      cmdInfo = checked;
    }

    const fingerprintPayload = cmdInfo ? {
      op: body.retryOfJobId ? 'retry_production_job' : 'create_production_job',
      commandId: cmdInfo.commandId,
      projectId: cmdInfo.projectId,
      epoch: cmdInfo.epoch,
      preset,
      confirmed: true,
      prompt,
      assetKind: typeof body.assetKind === 'string' ? body.assetKind : null,
      costCap: body.costCap ?? null,
      unknownPriceAcknowledged: body.unknownPriceAcknowledged === true,
      userCapDisclaimerAccepted: body.userCapDisclaimerAccepted === true,
      target: body.target && typeof body.target === 'object' ? {
        targetType: body.target.targetType || null,
        workId: body.target.workId || null,
        workRev: Number.isInteger(body.target.workRev) ? body.target.workRev : null,
        shotId: body.target.shotId || null,
        shotGeneration: body.target.shotGeneration ?? null,
        clipId: body.target.clipId || null,
        field: body.target.field || null,
        actorId: body.target.actorId || null,
        actorRev: Number.isInteger(body.target.actorRev) ? body.target.actorRev : null,
        label: body.target.label || '',
      } : null,
      referenceUrls: Array.isArray(body.referenceUrls) ? body.referenceUrls : [],
      retryOfJobId: body.retryOfJobId || null,
    } : null;

    const command = cmdInfo ? checkTurn(routeCtx, projectId, fingerprintPayload, 'turn-receipt-v1') : null;
    if (command?.error) {
      const status = command.error === 'INVALID_COMMAND_ID' ? 400 : 409;
      return {
        ok: false, status, code: command.error,
        message: command.error === 'COMMAND_CONFLICT' ? '同一 commandId 对应了不同的请求参数。' : '命令回执校验未通过。',
      };
    }
      if (command?.prior) {
        const saved = routeCtx.getKv(JSON.stringify(['turn-receipt-v1', projectId, command.prior.commandId]), null);
        const priorJobId = saved?.response?.jobId;
        const priorJob = priorJobId ? readJobs(routeCtx)[priorJobId] : null;
        if (priorJob) {
          return { ok: true, status: 200, replayed: true, job: priorJob, receipt: command.prior };
        }
        if (saved?.response?.job) {
          return { ok: true, status: 200, replayed: true, job: saved.response.job, receipt: command.prior };
        }
        return { ok: false, status: 409, code: 'COMMAND_CONFLICT', message: '找不到回执对应的任务记录。' };
      }

    if (isAudioIntent(prompt)) {
      return {
        ok: false,
        status: 400,
        code: 'UNSUPPORTED_AUDIO_REQUEST',
        message: '当前生产助手不支持音乐/音效/语音生成，请导入本地音频文件。不会静默生成无关图片。',
      };
    }

    const allowedRefs = allowedReferencesForContext(routeCtx, {
      workId: body.target?.workId,
      actorId: body.target?.actorId,
      requestedUrls: body.referenceUrls,
    });
    const plan = parseProductionIntent(prompt, {
      defaultKind: body.assetKind,
      providerMode: pInfo.mode,
      pricing: pInfo.pricing?.known ? pInfo.pricing : null,
      costCap: body.costCap,
      allowedReferences: allowedRefs,
    });
    if (plan.audioRequested) {
      return {
        ok: false,
        status: 400,
        code: 'UNSUPPORTED_AUDIO_REQUEST',
        message: '当前生产助手不支持音乐/音效/语音生成，请导入本地音频文件。不会静默生成无关图片。',
      };
    }
    const assetKind = ['actor', 'scene', 'prop'].includes(body.assetKind) ? body.assetKind : plan.assetKind;
    if (!['actor', 'scene', 'prop'].includes(assetKind)) {
      return { ok: false, status: 400, code: 'INVALID_ASSET_KIND', message: '请选择明确的素材类型（人物/场景/道具）。' };
    }
    if (plan.costEstimate.overCap) {
      return { ok: false, status: 400, code: 'COST_OVER_CAP', message: '预计费用超过预算上限，请调整数量或上限。' };
    }
    if (plan.costEstimate.requiresUnknownPriceAck) {
      if (body.unknownPriceAcknowledged !== true || body.userCapDisclaimerAccepted !== true) {
        return {
          ok: false,
          status: 400,
          code: 'UNKNOWN_PRICE_ACK_REQUIRED',
          message: '外部适配器价格未知：须显式确认未知价格及用户预算上限免责声明（本系统无法承诺强制拦截外部账单）。',
        };
      }
    }

    const t = body.target && typeof body.target === 'object' ? body.target : {};
    let snapshot;
    if (t.targetType === 'actor' && t.actorId) {
      const live = inspectGalleryTarget(routeCtx, { actorId: t.actorId, preset, projectId });
      if (!live.exists) return { ok: false, status: 404, code: 'ACTOR_NOT_FOUND', message: '找不到目标角色。' };
      snapshot = buildTargetSnapshot({
        projectId, preset, epoch, targetType: 'actor',
        actorId: live.actorId, actorRev: live.actorRev, label: t.label || live.name || live.actorId,
      });
    } else if (t.workId) {
      const live = inspectWorkTarget(routeCtx, {
        workId: t.workId, preset, projectId, shotId: t.shotId || null, clipId: t.clipId || null,
      });
      if (!live.workExists) return { ok: false, status: 404, code: 'WORK_NOT_FOUND', message: '找不到目标作品。' };
      if (t.shotId && !live.shotExists) return { ok: false, status: 404, code: 'SHOT_NOT_FOUND', message: '找不到目标镜头。' };
      if (t.clipId && !live.clipExists) return { ok: false, status: 404, code: 'CLIP_NOT_FOUND', message: '找不到目标片段。' };
      snapshot = buildTargetSnapshot({
        projectId, preset, epoch, targetType: t.clipId ? 'clip' : 'shot',
        workId: live.workId, workRev: live.workRev,
        shotId: t.shotId || null, shotGeneration: live.shotGeneration,
        shotLocked: live.locked, shotLabel: t.shotLabel || live.shot?.speaker || live.shot?.text?.slice(0, 24) || '',
        clipId: t.clipId || null,
        field: t.field === 'actorId' ? 'actorId' : 'sceneId',
        label: t.label || live.title,
      });
    } else {
      snapshot = buildTargetSnapshot({ projectId, preset, epoch, targetType: 'library', label: t.label || '素材库' });
    }

    const now = Date.now();
    const jobId = 'job_' + crypto.randomBytes(6).toString('hex');
    const job = {
      jobId,
      projectId,
      preset,
      epoch,
      status: 'queued',
      prompt,
      assetKind,
      count: plan.count,
      size: assetKind === 'actor' ? '1024x1408' : '1536x864',
      constraints: plan.constraints,
      allowedReferences: allowedRefs,
      costEstimate: plan.costEstimate,
      unknownPriceAcknowledged: body.unknownPriceAcknowledged === true,
      userCapDisclaimerAccepted: body.userCapDisclaimerAccepted === true,
      parserMode: plan.parserMode,
      targetSnapshot: snapshot,
      candidates: [],
      retryOfJobId: body.retryOfJobId || null,
      commandId: cmdInfo?.commandId || null,
      createdAt: now,
      updatedAt: now,
      cancelDisclosure: null,
      errorCode: null,
      errorMessage: null,
    };
    let receipt = null;
    const commitWrite = () => {
      const jobs = readJobs(routeCtx);
      saveJobs(routeCtx, { ...jobs, [jobId]: job });
      if (command?.key) {
        receipt = persistReceipt(routeCtx, command, 1, { response: { jobId, projectId, epoch } });
      }
    };
    if (typeof routeCtx.transaction === 'function') routeCtx.transaction(commitWrite);
    else commitWrite();

    enqueueJob(jobId);
    return { ok: true, status: 201, replayed: false, job, receipt };
  }

  async function handle({ method, pathname, request, response }) {
    if (!pathname.startsWith('/api/production/')) return false;
    const send = (status, data) => { routeCtx.sendJson(response, status, data); return true; };
    const projectId = activeProjectId(routeCtx);
    const preset = currentPreset(routeCtx);
    const epoch = runEpoch(routeCtx);

    // GET /api/production/status
    if (method === 'GET' && pathname === '/api/production/status') {
      const jobs = Object.values(readJobs(routeCtx)).filter((j) => j?.projectId === projectId);
      const activeJobs = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
      const maxAssetBytes = Number(routeCtx.maxAssetBytes) || 2 * 1024 * 1024;
      const maxBodyBytes = Number(routeCtx.maxBodyBytes) || 4 * 1024 * 1024;
      const importAcceptMimes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].filter((m) => routeCtx.assetExtensions?.has(m));
      return send(200, {
        ok: true,
        moduleVersion: PRODUCTION_MODULE_VERSION,
        projectId,
        projectLabel: activeProjectLabel(routeCtx, projectId),
        preset,
        epoch,
        provider: providerInfo(),
        concurrencyLimit: maxConcurrent,
        runningCount,
        activeJobs,
        totalJobs: jobs.length,
        origins: ASSET_ORIGINS,
        scopes: ASSET_SCOPES,
        importLimits: {
          maxAssetBytes,
          maxBodyBytes,
          acceptMimes: importAcceptMimes,
          mode: 'sequential_single_file',
        },
      });
    }

    // GET /api/production/library
    if (method === 'GET' && pathname === '/api/production/library') {
      const urlObj = new URL(String(request?.url || ''), 'http://127.0.0.1');
      const query = {
        q: urlObj.searchParams.get('q') || '',
        kind: urlObj.searchParams.get('kind') || '',
        origin: urlObj.searchParams.get('origin') || '',
        scope: urlObj.searchParams.get('scope') || '',
        license: urlObj.searchParams.get('license') || '',
        status: urlObj.searchParams.get('status') || '',
        projectId: urlObj.searchParams.get('projectId') || projectId,
      };
      const metaMap = routeCtx.getKv('asset_meta_map', {}) || {};
      const stored = routeCtx.listAssets().map((a) => ({
        ...a,
        sizeBytes: Number(metaMap[a.assetId]?.sizeBytes) || diskAssetSize(routeCtx.assetRoot, a),
      }));
      const scopeObj = auditScopeForLibrary(routeCtx);
      const baseIndex = buildAssetIndex(stored, metaMap, scopeObj, routeCtx.getAssetSlots());
      const enriched = baseIndex
        .filter((entry) => {
          const raw = metaMap[entry.assetId] || {};
          return assetVisibleInProject(raw, query.projectId);
        })
        .map((entry) => {
          const rawMeta = metaMap[entry.assetId] || {};
          const scopedMeta = projectScopedAssetMeta(rawMeta, projectId, preset);
          const meta = normalizeAssetMeta(scopedMeta, entry, projectId, preset);
          const usages = collectDetailedUsages(routeCtx, entry.url).filter((u) => !u.projectId || u.projectId === projectId);
          const versions = baseIndex
            .filter((other) => {
              const om = metaMap[other.assetId] || {};
              if (!assetVisibleInProject(om, query.projectId)) return false;
              const scopedOm = projectScopedAssetMeta(om, projectId, preset);
              return other.assetId === entry.assetId
                || scopedOm.parentAssetId === entry.assetId
                || (meta.parentAssetId && other.assetId === meta.parentAssetId);
            })
            .map((v) => {
              const vm = projectScopedAssetMeta(metaMap[v.assetId] || {}, projectId, preset);
              const normVm = normalizeAssetMeta(vm, v, projectId, preset);
              return { assetId: v.assetId, url: v.url, label: vm.label || v.filename, origin: normVm.origin, version: normVm.version };
            });
          return {
            ...entry,
            meta,
            usages,
            versions,
            protected: Boolean(meta.protected || usages.length > 0),
          };
        });
      const items = filterAssetCatalog(enriched, query);
      return send(200, {
        ok: true,
        projectId,
        projectLabel: activeProjectLabel(routeCtx, projectId),
        preset,
        totalCount: enriched.length,
        filteredCount: items.length,
        items,
      });
    }

    // POST /api/production/library/import (standalone immutable local import, no model needed)
    if (method === 'POST' && pathname === '/api/production/library/import') {
      const gate = evaluateModuleGate(routeCtx.getKv, 'production', ['production_import']);
      if (!gate.ok) return send(gate.status, gate);
      const body = await routeCtx.readBody(request);
      if (!body || typeof body.dataUrl !== 'string') {
        return send(400, { ok: false, code: 'INVALID_DATA_URL', message: '请选择有效的本地图片。' });
      }
      const m = body.dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) return send(400, { ok: false, code: 'INVALID_DATA_URL', message: '图片 dataUrl 格式不正确，请重新选择文件。' });
      const mime = m[1].trim().toLowerCase();
      const b64 = m[2];
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length || bytes.toString('base64') !== b64) {
        return send(400, { ok: false, code: 'INVALID_BASE64', message: '图片编码无效或文件内容损坏。' });
      }
      const origin = body.origin === 'original' ? 'original' : (body.origin === 'derived' ? 'derived' : 'imported');
      const label = typeof body.label === 'string' && body.label.trim()
        ? body.label.trim().slice(0, 120)
        : (typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim().slice(0, 120) : '本地导入素材');
      const license = typeof body.license === 'string' && body.license.trim()
        ? body.license.trim().slice(0, 120)
        : 'local-private';
      const source = typeof body.source === 'string' && body.source.trim()
        ? body.source.trim().slice(0, 200)
        : 'local_import';
      const reg = registerImmutableBytes(routeCtx, {
        bytes,
        mime,
        filename: body.filename || 'import.png',
        slot: 'library_import',
        meta: {
          origin,
          protected: origin === 'original' || body.protected === true,
          source,
          license,
          scope: ASSET_SCOPES.includes(body.scope) ? body.scope : 'project',
          kind: body.kind || (mime.startsWith('audio/') ? 'audio' : 'image'),
          label,
          tags: Array.isArray(body.tags) ? body.tags : [],
          parentAssetId: body.parentAssetId || null,
          projectId,
          preset,
        },
      });
      if (!reg.ok) {
        return send(reg.status || 400, {
          ok: false,
          code: reg.code,
          message: reg.message || `导入校验未通过（${reg.code}）`,
          ...(reg.maxAssetBytes ? { maxAssetBytes: reg.maxAssetBytes } : {}),
        });
      }
      return send(200, { ok: true, ...reg, projectId, preset });
    }

    // POST /api/production/library/meta (update descriptive meta only, image bytes remain immutable)
    if (method === 'POST' && pathname === '/api/production/library/meta') {
      const gate = evaluateModuleGate(routeCtx.getKv, 'production', ['production_meta_update']);
      if (!gate.ok) return send(gate.status, gate);
      const body = await routeCtx.readBody(request);
      const assetId = String(body?.assetId || '');
      const metaMap = routeCtx.getKv('asset_meta_map', {}) || {};
      if (!assetId || !metaMap[assetId]) return send(404, { ok: false, code: 'ASSET_NOT_FOUND' });
      const prev = metaMap[assetId];
      if (prev.projectId && !assetVisibleInProject(prev, projectId)) return send(409, { ok: false, code: 'PROJECT_MISMATCH' });
      if (prev.projectId && prev.projectId !== projectId) {
        const prevAssoc = prev.projectAssociations && typeof prev.projectAssociations === 'object' ? prev.projectAssociations : {};
        const curAssoc = prevAssoc[projectId] && typeof prevAssoc[projectId] === 'object' ? prevAssoc[projectId] : {};
        const nextAssoc = {
          ...curAssoc,
          projectId,
          preset,
          ...(typeof body.label === 'string' ? { label: body.label.trim().slice(0, 120) } : {}),
          ...(typeof body.source === 'string' ? { source: body.source.trim().slice(0, 200) } : {}),
          ...(typeof body.license === 'string' ? { license: body.license.trim().slice(0, 120) } : {}),
          ...(ASSET_SCOPES.includes(body.scope) ? { scope: body.scope } : {}),
          ...(Array.isArray(body.tags) ? { tags: [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20) } : {}),
          ...(body.protected === true ? { protected: true } : {}),
        };
        const nextMeta = {
          ...prev,
          ...(body.protected === true ? { protected: true } : {}),
          projectAssociations: { ...prevAssoc, [projectId]: nextAssoc },
        };
        routeCtx.setKv('asset_meta_map', { ...metaMap, [assetId]: nextMeta });
        const scoped = projectScopedAssetMeta(nextMeta, projectId, preset);
        return send(200, { ok: true, assetId, meta: normalizeAssetMeta(scoped, { assetId, url: prev.url }, projectId, preset) });
      }
      const nextMeta = {
        ...prev,
        ...(typeof body.label === 'string' ? { label: body.label.trim().slice(0, 120) } : {}),
        ...(typeof body.source === 'string' ? { source: body.source.trim().slice(0, 200) } : {}),
        ...(typeof body.license === 'string' ? { license: body.license.trim().slice(0, 120) } : {}),
        ...(ASSET_SCOPES.includes(body.scope) ? { scope: body.scope } : {}),
        ...(Array.isArray(body.tags) ? { tags: [...new Set(body.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20) } : {}),
        ...(body.protected === true ? { protected: true } : {}),
      };
      routeCtx.setKv('asset_meta_map', { ...metaMap, [assetId]: nextMeta });
      const scoped = projectScopedAssetMeta(nextMeta, projectId, preset);
      return send(200, { ok: true, assetId, meta: normalizeAssetMeta(scoped, { assetId, url: prev.url }, projectId, preset) });
    }

    // POST /api/production/assistant/plan (deterministic parser, zero side effects)
    if (method === 'POST' && pathname === '/api/production/assistant/plan') {
      const body = await routeCtx.readBody(request);
      const pInfo = providerInfo();
      const target = body?.target && typeof body.target === 'object' ? body.target : {};
      let targetSnapshot = null;
      let targetStatus = { ok: true, status: 'valid', reasons: [] };

      if (target.targetType === 'actor' && target.actorId) {
        const live = inspectGalleryTarget(routeCtx, { actorId: target.actorId, preset, projectId });
        targetSnapshot = buildTargetSnapshot({
          projectId, preset, epoch, targetType: 'actor',
          actorId: target.actorId, actorRev: live.exists ? live.actorRev : null, label: live.name || target.actorId,
        });
        targetStatus = evaluateTargetValidity(targetSnapshot, live);
      } else if (target.workId) {
        const live = inspectWorkTarget(routeCtx, {
          workId: target.workId, preset, projectId, shotId: target.shotId || null, clipId: target.clipId || null,
        });
        targetSnapshot = buildTargetSnapshot({
          projectId, preset, epoch, targetType: target.clipId ? 'clip' : 'shot',
          workId: target.workId, workRev: live.workExists ? live.workRev : null,
          shotId: target.shotId || null, shotGeneration: live.shotGeneration,
          shotLocked: live.locked, clipId: target.clipId || null,
          field: target.field === 'actorId' ? 'actorId' : 'sceneId',
          label: live.title || target.label || '',
        });
        targetStatus = evaluateTargetValidity(targetSnapshot, { ...live, projectId, preset, epoch });
      } else {
        targetSnapshot = buildTargetSnapshot({ projectId, preset, epoch, targetType: 'library', label: '素材库' });
      }

      const allowedReferences = allowedReferencesForContext(routeCtx, {
        workId: target.workId,
        actorId: target.actorId,
        requestedUrls: body?.referenceUrls,
      });
      const plan = parseProductionIntent(body?.intent || '', {
        defaultKind: body?.assetKind,
        providerMode: pInfo.mode,
        pricing: pInfo.pricing?.known ? pInfo.pricing : null,
        costCap: body?.costCap,
        allowedReferences,
      });
      const provider = prodProviderState(routeCtx.getKv);
      const bbRef = targetSnapshot.targetType === 'actor'
        ? { id: targetSnapshot.actorId || 'actor', kind: 'actor' }
        : (targetSnapshot.workId
          ? { id: targetSnapshot.shotId || targetSnapshot.clipId || targetSnapshot.workId, kind: targetSnapshot.targetType }
          : { id: 'library', kind: 'library' });
      const bbInput = {
        op: 'assistant_plan',
        intent: typeof body?.intent === 'string' ? body.intent : '',
        assetKind: plan.assetKind,
        count: plan.count,
        constraints: plan.constraints,
        allowedReferences,
        costCap: body?.costCap ?? null,
        targetSnapshot,
      };
      const bbPlan = buildProdBackbonePlan(provider, {
        ref: bbRef,
        input: bbInput,
        at: prodTargetRev(targetSnapshot),
        seed: body?.seed || PROD_DEFAULT_SEED,
        observer: body?.observer || 'author',
      });
      const bbEnvelope = bbPlan.ok ? {
        persisted: false,
        planId: bbPlan.planId,
        backbonePlan: bbPlan.plan,
        backbonePlanId: bbPlan.planId,
      } : { persisted: false };
      return send(200, {
        ok: true,
        projectId,
        preset,
        epoch,
        provider: pInfo,
        plan,
        targetSnapshot,
        targetStatus,
        ...bbEnvelope,
      });
    }

    // GET /api/production/jobs
    if (method === 'GET' && pathname === '/api/production/jobs') {
      const urlObj = new URL(String(request?.url || ''), 'http://127.0.0.1');
      const filterWork = urlObj.searchParams.get('workId') || '';
      const filterShot = urlObj.searchParams.get('shotId') || '';
      const filterActor = urlObj.searchParams.get('actorId') || '';
      const filterStatus = urlObj.searchParams.get('status') || '';
      const list = Object.values(readJobs(routeCtx))
        .filter((j) => j && j.projectId === projectId)
        .filter((j) => !filterWork || j.targetSnapshot?.workId === filterWork)
        .filter((j) => !filterShot || j.targetSnapshot?.shotId === filterShot)
        .filter((j) => !filterActor || j.targetSnapshot?.actorId === filterActor)
        .filter((j) => !filterStatus || j.status === filterStatus)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return send(200, { ok: true, projectId, preset, epoch, jobs: list });
    }

    // GET /api/production/jobs/:jobId
    const jobMatch = pathname.match(/^\/api\/production\/jobs\/([^/]+)$/);
    if (method === 'GET' && jobMatch) {
      const jobId = decodeURIComponent(jobMatch[1]);
      if (!JOB_ID_RE.test(jobId)) return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      const job = readJobs(routeCtx)[jobId];
      if (!job || job.projectId !== projectId) return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      const validity = evaluateTargetValidity(job.targetSnapshot, liveTargetForSnapshot(routeCtx, job.targetSnapshot));
      return send(200, { ok: true, job, targetValidity: validity });
    }

    // POST /api/production/jobs
    if (method === 'POST' && pathname === '/api/production/jobs') {
      const gate = evaluateModuleGate(routeCtx.getKv, 'production', ['production_job_create']);
      if (!gate.ok) return send(gate.status, gate);
      const body = await routeCtx.readBody(request);
      const created = createJobFromRequest(body, projectId, preset, epoch);
      if (!created.ok) return send(created.status, { ok: false, code: created.code, message: created.message });
      return send(created.status, {
        ok: true, replayed: Boolean(created.replayed), job: created.job,
        ...(created.receipt ? { receipt: created.receipt } : {}),
      });
    }

    // POST /api/production/jobs/:jobId/cancel
    const cancelMatch = pathname.match(/^\/api\/production\/jobs\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      const jobId = decodeURIComponent(cancelMatch[1]);
      const existing = readJobs(routeCtx)[jobId];
      if (!existing || existing.projectId !== projectId) return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      if (['ready', 'cancelled', 'failed'].includes(existing.status)) {
        return send(200, { ok: true, job: existing, alreadyTerminal: true, disclosure: CANCEL_BILLING_NOTICE });
      }
      const ctrl = activeControllers.get(jobId);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
      }
      const qIdx = queue.indexOf(jobId);
      if (qIdx >= 0) queue.splice(qIdx, 1);
      const updated = updateJob(routeCtx, jobId, (j) => ({
        ...j,
        status: 'cancelled',
        cancelledAt: Date.now(),
        updatedAt: Date.now(),
        cancelDisclosure: CANCEL_BILLING_NOTICE,
      }));
      return send(200, { ok: true, job: updated, disclosure: CANCEL_BILLING_NOTICE });
    }

    // POST /api/production/jobs/:jobId/retry (explicit retry only; preserves original job & candidate)
    const retryMatch = pathname.match(/^\/api\/production\/jobs\/([^/]+)\/retry$/);
    if (method === 'POST' && retryMatch) {
      const gate = evaluateModuleGate(routeCtx.getKv, 'production', ['production_job_retry']);
      if (!gate.ok) return send(gate.status, gate);
      const jobId = decodeURIComponent(retryMatch[1]);
      const body = await routeCtx.readBody(request, true);
      const existing = readJobs(routeCtx)[jobId];
      if (!existing || existing.projectId !== projectId) return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      if (body?.confirmed !== true) {
        return send(400, { ok: false, code: 'CONFIRM_REQUIRED', message: '手动重试前需显式确认。' });
      }
      const created = createJobFromRequest({
        confirmed: true,
        commandId: body?.commandId,
        projectId: body?.projectId,
        epoch: body?.epoch,
        prompt: existing.prompt,
        assetKind: existing.assetKind,
        costCap: body?.costCap ?? existing.costEstimate?.cap,
        unknownPriceAcknowledged: body?.unknownPriceAcknowledged === true || existing.unknownPriceAcknowledged === true,
        userCapDisclaimerAccepted: body?.userCapDisclaimerAccepted === true || existing.userCapDisclaimerAccepted === true,
        target: existing.targetSnapshot,
        retryOfJobId: existing.jobId,
      }, projectId, preset, epoch);
      if (!created.ok) return send(created.status, { ok: false, code: created.code, message: created.message });
      return send(created.status, {
        ok: true, replayed: Boolean(created.replayed), job: created.job,
        previousJobId: existing.jobId, ...(created.receipt ? { receipt: created.receipt } : {}),
      });
    }

    // POST /api/production/adopt/preview
    if (method === 'POST' && pathname === '/api/production/adopt/preview') {
      const body = await routeCtx.readBody(request);
      const metaMap = routeCtx.getKv('asset_meta_map', {}) || {};
      const rawAssetMeta = metaMap[body?.assetId];
      if (!rawAssetMeta || (rawAssetMeta.projectId && !assetVisibleInProject(rawAssetMeta, projectId))) {
        return send(404, { ok: false, code: 'ASSET_NOT_FOUND', message: '找不到该候选素材或不属于当前工程。' });
      }
      const assetMeta = projectScopedAssetMeta(rawAssetMeta, projectId, preset);
      const job = body?.jobId ? readJobs(routeCtx)[body.jobId] : null;
      if (body?.jobId && (!job || job.projectId !== projectId)) {
        return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      }
      const snapshot = body?.targetSnapshot || job?.targetSnapshot || buildTargetSnapshot({
        projectId, preset, epoch, ...(body?.target || {}),
      });
      const live = liveTargetForSnapshot(routeCtx, snapshot);
      const validity = evaluateTargetValidity(snapshot, live);
      const canFreshAdopt = validity.status === 'stale';
      const freshConfirm = body?.freshConfirm === true;
      const expectedRevInput = body?.expectedRev !== undefined && body?.expectedRev !== null
        ? Number(body.expectedRev)
        : null;
      const fieldInput = body?.field === 'actorId' || body?.field === 'sceneId' || body?.field === 'bgmId'
        ? body.field
        : (snapshot.field || 'sceneId');
      const provider = prodProviderState(routeCtx.getKv);
      const bbRef = snapshot.targetType === 'actor'
        ? { id: snapshot.actorId || 'actor', kind: 'actor' }
        : { id: snapshot.shotId || snapshot.clipId || snapshot.workId || 'work', kind: snapshot.targetType || 'work' };
      const bbInput = normalizeAdoptInput(body, snapshot, assetMeta, {
        fieldInput,
        freshConfirm,
        expectedRevInput,
      });
      const bbPlan = buildProdBackbonePlan(provider, {
        ref: bbRef,
        input: bbInput,
        at: prodTargetRev(snapshot),
        seed: body?.seed || PROD_DEFAULT_SEED,
        observer: body?.observer || 'author',
      });
      const bbEnvelope = bbPlan.ok ? {
        persisted: false,
        planId: bbPlan.planId,
        plan: bbPlan.plan,
        backbonePlan: bbPlan.plan,
      } : { persisted: false };
      return send(200, {
        ok: true,
        assetId: body.assetId,
        assetUrl: assetMeta.url,
        snapshot,
        currentTarget: live,
        validity,
        canAdopt: validity.ok,
        canFreshAdopt,
        ...bbEnvelope,
      });
    }

    // POST /api/production/adopt/apply (atomic owner write + receipt replay BEFORE version check + stale refusal)
    if (method === 'POST' && pathname === '/api/production/adopt/apply') {
      const gate = evaluateModuleGate(routeCtx.getKv, 'production', ['production_adopt_apply']);
      if (!gate.ok) return send(gate.status, gate);
      const body = await routeCtx.readBody(request);
      // 1. Validate explicit stable commandId, projectId, and epoch first.
      const cmdInfo = validateExplicitCommand(body, projectId, epoch);
      if (!cmdInfo.ok) {
        return send(cmdInfo.status, { ok: false, code: cmdInfo.code, message: cmdInfo.message });
      }

      // 2. Scope/permission checks (asset & job must belong to or be associated with active projectId).
      const metaMap = routeCtx.getKv('asset_meta_map', {}) || {};
      const rawAssetMeta = metaMap[body?.assetId];
      if (!rawAssetMeta || (rawAssetMeta.projectId && !assetVisibleInProject(rawAssetMeta, projectId))) {
        return send(404, { ok: false, code: 'ASSET_NOT_FOUND', message: '找不到该素材或不属于当前工程。' });
      }
      const assetMeta = projectScopedAssetMeta(rawAssetMeta, projectId, preset);
      const job = body?.jobId ? readJobs(routeCtx)[body.jobId] : null;
      if (body?.jobId && (!job || job.projectId !== projectId)) {
        return send(404, { ok: false, code: 'JOB_NOT_FOUND' });
      }
      const snapshot = body?.targetSnapshot || job?.targetSnapshot || buildTargetSnapshot({
        projectId, preset, epoch, ...(body?.target || {}),
      });
      const freshConfirm = body?.freshConfirm === true;
      const expectedRevInput = body?.expectedRev !== undefined && body?.expectedRev !== null
        ? Number(body.expectedRev)
        : null;
      const fieldInput = body?.field === 'actorId' || body?.field === 'sceneId' || body?.field === 'bgmId'
        ? body.field
        : (snapshot.field || 'sceneId');

      const incomingPlan = body?.plan || null;
      const isBackbonePlan = Boolean(incomingPlan && typeof incomingPlan === 'object'
        && (incomingPlan.schema === 'p1.backbone_plan.v1' || Object.hasOwn(body, 'plan')));
      const provider = prodProviderState(routeCtx.getKv);
      const bbRef = snapshot.targetType === 'actor'
        ? { id: snapshot.actorId || 'actor', kind: 'actor' }
        : { id: snapshot.shotId || snapshot.clipId || snapshot.workId || 'work', kind: snapshot.targetType || 'work' };
      const bbInput = normalizeAdoptInput(body, snapshot, assetMeta, {
        fieldInput,
        freshConfirm,
        expectedRevInput,
      });
      const targetAt = prodTargetRev(snapshot);
      let bbCanonical = null;
      if (isBackbonePlan) {
        if (!incomingPlan || typeof incomingPlan !== 'object'
          || incomingPlan.schema !== 'p1.backbone_plan.v1'
          || typeof incomingPlan.planId !== 'string'
          || !incomingPlan.planId.trim()) {
          return send(409, {
            ok: false,
            code: 'PLAN_TAMPERED',
            reason: 'invalid_plan_envelope',
            message: '采用计划被篡改或已失真，请重新预演后再应用。',
          });
        }
        const bbReceipts = prodReceipts(routeCtx.getKv);
        const priorBbReceipt = Object.hasOwn(bbReceipts, cmdInfo.commandId)
          ? bbReceipts[cmdInfo.commandId]
          : null;
        const bbCheck = applyBackbone({
          plan: incomingPlan,
          commandId: cmdInfo.commandId,
          targetVersion: expectedRevInput ?? targetAt,
          authorization: body?.authorization || { observer: 'author' },
          priorReceipt: priorBbReceipt,
        });
        if (!bbCheck.ok) {
          const st = bbCheck.code === 'COMMAND_CONFLICT' ? 409
            : (bbCheck.code === 'AUTHORIZATION_REQUIRED' ? 403 : 400);
          return send(st, {
            ok: false,
            code: bbCheck.code,
            message: bbCheck.code === 'COMMAND_CONFLICT'
              ? '同一 commandId 对应了不同的采用计划。'
              : '采用计划信封校验未通过。',
          });
        }
        if (bbCheck.replayed) {
          const savedTurn = routeCtx.getKv(JSON.stringify(['turn-receipt-v1', projectId, cmdInfo.commandId]), null);
          const resp = savedTurn?.response && typeof savedTurn.response === 'object' ? savedTurn.response : {};
          return send(200, {
            ok: true,
            replayed: true,
            receipt: bbCheck.receipt,
            ...resp,
          });
        }
        const verified = verifyProdAdoptBackbonePlan(provider, incomingPlan, bbInput, {
          ref: bbRef,
          at: targetAt,
        });
        if (!verified.ok) {
          return send(409, {
            ok: false,
            code: verified.code,
            reason: verified.reason,
            message: '采用计划被篡改或已失真，请重新预演后再应用。',
          });
        }
        bbCanonical = verified.canonical;
      }

      // 3. Build complete canonical fingerprint payload and replay existing receipt BEFORE version checks.
      const requestFingerprintPayload = snapshot.targetType === 'actor'
        ? {
            op: 'adopt_gallery_asset',
            commandId: cmdInfo.commandId,
            projectId: cmdInfo.projectId,
            epoch: cmdInfo.epoch,
            preset,
            assetId: String(body.assetId),
            jobId: body.jobId || null,
            actorId: snapshot.actorId,
            targetSnapshot: snapshot,
            freshConfirm,
            expectedRev: expectedRevInput,
            label: body.label || assetMeta.label || '采用候选',
            category: body.category || '日常',
            wear: body.wear !== false,
          }
        : {
            op: 'adopt_work_asset',
            commandId: cmdInfo.commandId,
            projectId: cmdInfo.projectId,
            epoch: cmdInfo.epoch,
            preset,
            assetId: String(body.assetId),
            jobId: body.jobId || null,
            workId: snapshot.workId,
            shotId: snapshot.shotId || null,
            clipId: snapshot.clipId || null,
            field: fieldInput,
            targetSnapshot: snapshot,
            freshConfirm,
            expectedRev: expectedRevInput,
          };

      const receiptCheck = checkTurn(routeCtx, projectId, requestFingerprintPayload, 'turn-receipt-v1');
      if (receiptCheck?.error) {
        return send(receiptCheck.error === 'INVALID_COMMAND_ID' ? 400 : 409, {
          ok: false,
          code: receiptCheck.error,
          message: receiptCheck.error === 'COMMAND_CONFLICT' ? '同一 commandId 对应了不同的采用请求参数。' : '命令回执校验未通过。',
        });
      }
      if (receiptCheck?.prior) {
        const saved = routeCtx.getKv(JSON.stringify(['turn-receipt-v1', projectId, receiptCheck.prior.commandId]), null);
        const resp = saved?.response && typeof saved.response === 'object' ? saved.response : {};
        return send(200, {
          ok: true,
          replayed: true,
          receipt: receiptCheck.prior,
          ...resp,
        });
      }

      // 4. Only for a brand-new command, evaluate live target validity & version checks.
      const live = liveTargetForSnapshot(routeCtx, snapshot);
      const validity = evaluateTargetValidity(snapshot, live);
      if (!validity.ok) {
        // Hard block locked/deleted/recreated/scope_mismatch even with freshConfirm.
        if (validity.status !== 'stale' || !freshConfirm) {
          return send(409, {
            ok: false,
            code: `TARGET_${validity.status.toUpperCase()}`,
            validity,
            currentTarget: live,
            message: validity.reasons[0] || '目标已变化，已拒绝静默覆盖。候选仍保留在素材库。',
          });
        }
      }

      const persistBbReceipt = (res) => {
        if (!bbCanonical || !res.ok || res.replayed) return res;
        const bbReceipt = Object.freeze({
          ...res.receipt,
          schema: 'p1.backbone_receipt.v1',
          planId: bbCanonical.planId,
          providerId: provider.providerId || 'studio.production',
          targetVersion: expectedRevInput ?? targetAt,
          committed: true,
        });
        const nextReceipts = { ...prodReceipts(routeCtx.getKv), [cmdInfo.commandId]: bbReceipt };
        routeCtx.setKv(PROD_RECEIPTS_KEY, nextReceipts);
        return { ...res, receipt: bbReceipt };
      };

      if (snapshot.targetType === 'actor') {
        const expectedRev = freshConfirm ? Number(expectedRevInput ?? live.actorRev) : (snapshot.actorRev ?? live.actorRev);
        const res = adoptAssetIntoGallery(routeCtx, {
          actorId: snapshot.actorId,
          preset,
          projectId,
          expectedRev,
          asset: { assetId: body.assetId, url: assetMeta.url, filename: assetMeta.filename, mime: assetMeta.mime || 'image/png' },
          label: body.label || assetMeta.label || '采用候选',
          category: body.category || '日常',
          wear: body.wear !== false,
          commandId: cmdInfo.commandId,
          epoch: cmdInfo.epoch,
          requestFingerprintPayload,
        });
        if (!res.ok) return send(res.status || 409, res);
        return send(200, persistBbReceipt(res));
      }

      if (snapshot.targetType === 'shot' || snapshot.targetType === 'clip') {
        const expectedRev = freshConfirm ? Number(expectedRevInput ?? live.workRev) : (snapshot.workRev ?? live.workRev);
        const res = adoptAssetIntoWork(routeCtx, {
          workId: snapshot.workId,
          preset,
          projectId,
          expectedRev,
          shotId: snapshot.shotId || null,
          clipId: snapshot.clipId || null,
          field: fieldInput,
          assetUrl: assetMeta.url,
          commandId: cmdInfo.commandId,
          epoch: cmdInfo.epoch,
          requestFingerprintPayload,
        });
        if (!res.ok) return send(res.status || 409, res);
        return send(200, persistBbReceipt(res));
      }

      return send(400, { ok: false, code: 'UNSUPPORTED_TARGET_TYPE' });
    }

    return send(404, { ok: false, code: 'NOT_FOUND' });
  }

  return { handle, recoverOnBoot, providerInfo };
}
