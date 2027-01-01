import crypto from 'node:crypto';
import { basename } from 'node:path';
import { statSync, unlinkSync, writeFileSync } from 'node:fs';
import { safeResolveAssetPath } from '../../infrastructure/security_guards.mjs';
import { sniffImageDimensions, validateImageDimensions } from '../../core/render_arbiter.mjs';
import { computeContentKey, findDuplicateAsset, buildAssetIndex, planOrphanGc } from '../../core/asset_pipeline.mjs';
import { buildAssetAudit } from '../../infrastructure/asset_storage.mjs';
import { mediaKey } from '../../core/subject_index.mjs';
import { recordHistoryStep, normalizeHistory } from '../../core/sharded_history.mjs';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';
import {
  ASSET_COORDINATE_ERROR_CODES,
  planAssetClassification,
  applyAssetClassification,
  resolveAssetCoordinates,
} from '../../core/asset_classifier.mjs';

const COORDINATE_BAD_REQUEST_CODES = new Set([
  ASSET_COORDINATE_ERROR_CODES.INVALID_INPUT,
  ASSET_COORDINATE_ERROR_CODES.INVALID_ASSET_ID,
  ASSET_COORDINATE_ERROR_CODES.INVALID_LAYER,
  ASSET_COORDINATE_ERROR_CODES.INVALID_USAGE,
  ASSET_COORDINATE_ERROR_CODES.INVALID_TIME,
  ASSET_COORDINATE_ERROR_CODES.SUBJECT_NOT_FOUND,
  ASSET_COORDINATE_ERROR_CODES.INVALID_COMMAND,
]);

function coordinateErrorStatus(code) {
  if (code === ASSET_COORDINATE_ERROR_CODES.COMMAND_CONFLICT) return 409;
  if (COORDINATE_BAD_REQUEST_CODES.has(code)) return 400;
  return 400;
}

// Asset routes. ctx: { sendJson, readBody, getKv, setKv, transaction, listAssets, assetRoot, allowedSlots,
//   assetExtensions, maxAssetBytes, insertAsset, deleteAssetRow, getAssetSlots, setAssetSlots }.

// Real on-disk size for assets whose meta has no sizeBytes. Never throws; missing or unsafe files give 0.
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

function validSlot(allowed, slot) {
  return allowed.has(slot) || (typeof slot === 'string' && /^(?:frame|scene|portraitbyid)_[a-zA-Z0-9_-]{1,128}$/.test(slot));
}

function auditScope(getKv, inactiveReferences) {
  const studio = getKv('unified_studio_state', null) || createEmptyStudioState();
  const saves = [0, 1, 2, 3].map(i => getKv(`rp_quicksave_${i}`)?.world?.studio);
  const undo = getKv('rp_undo_stack', []).map(ref => typeof ref === 'string' ? getKv(ref) : ref);
  // `works` is the independent board index (metadata + asset refs); board_routes owns that key.
  const rawMeta = getKv('asset_meta_map', {}) || {};
  const protectedAssetMeta = {};
  for (const [id, m] of Object.entries(rawMeta)) {
    if (m && typeof m === 'object' && (m.origin === 'original' || m.protected === true || m.candidate === true || m.jobId)) {
      protectedAssetMeta[id] = m;
    }
  }
  return { ...studio, gallery:getKv('oc_gallery_v1'), boards:getKv('director_boards'), directorImages:getKv('director_images'),
    parked: inactiveReferences?.() || [], works: getKv('director_work_index'),
    productionJobs: getKv('production_jobs_v1', {}),
    assetMeta: protectedAssetMeta,
    restoreSources: [getKv('unified_studio_history'), ...undo, ...saves] };
}

export function uploadAsset(ctx, response, body, bind = null) {
  const { sendJson, getKv, setKv, transaction, listAssets, assetRoot, allowedSlots } = ctx;
  const { assetExtensions, insertAsset } = ctx;
  let assetSlots = ctx.getAssetSlots();
  let { slot, filename, mime, dataBase64, dataUrl } = body;
  // Support unified dataUrl payloads (e.g. from FileReader.readAsDataURL) as well as raw mime/dataBase64.
  if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
    const m = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!m) return sendJson(response, 400, { ok: false, code: 'INVALID_DATA_URL' });
    mime = m[1].trim().toLowerCase();
    dataBase64 = m[2];
  }
  const ext = assetExtensions.get(mime);
  if (!ext) {
    return sendJson(response, 400, { ok: false, code: 'INVALID_MIME' });
  }
  if (!validSlot(allowedSlots, slot)) {
    return sendJson(response, 400, { ok: false, code: 'INVALID_SLOT' });
  }
  if (typeof dataBase64 !== 'string' || !dataBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
    return sendJson(response, 400, { ok: false, code: 'INVALID_BASE64' });
  }

  const bytes = Buffer.from(dataBase64, 'base64');
  if (!bytes.length || bytes.toString('base64') !== dataBase64) {
    return sendJson(response, 400, { ok: false, code: 'INVALID_BASE64' });
  }
  if (bytes.length > ctx.maxAssetBytes) {
    return sendJson(response, 400, { ok: false, code: 'ASSET_TOO_LARGE' });
  }
  // Compression-bomb guard: reject oversized image headers (e.g. 16000x16000 PNG) before saving.
  let imgMeta = null;
  if (mime.startsWith('image/')) {
    const dims = sniffImageDimensions(bytes);
    if (dims) {
      const check = validateImageDimensions(dims);
      if (!check.ok) return sendJson(response, 400, { ok: false, ...check });
      imgMeta = { width: check.width, height: check.height, decodedBytes: check.decodedBytes };
    }
  }

  // Content-addressed deduplication (SHA-256 prefix + pure contentKey fallback).
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 24);
  const contentKey = computeContentKey(bytes);
  const metaMap = getKv('asset_meta_map', {});
  const existingList = listAssets().map((a) => ({
    ...a,
    contentHash: metaMap[a.assetId]?.sha256 || metaMap[a.assetId]?.contentKey || '',
  }));
  const dup = findDuplicateAsset(existingList, sha256, mime);
  const name = typeof filename === 'string' ? basename(filename.replace(/\\/g, '/')).replace(/\0/g, '') : '';
  if (dup) {
    if (bind) {
      transaction(() => bind({assetId:dup.assetId, filename:name || dup.filename, mime, url:dup.url}));
      return true;
    }
    const nextSlotsDup = {
      ...assetSlots,
      [slot]: { assetId: dup.assetId, filename: name || dup.filename, mime, url: dup.url },
    };
    setKv('asset_slots', nextSlotsDup);
    assetSlots = nextSlotsDup;
    ctx.setAssetSlots(assetSlots);
    return sendJson(response, 200, {
      ok: true,
      deduplicated: true,
      assetId: dup.assetId,
      slot,
      url: dup.url,
      mime,
      imgMeta: metaMap[dup.assetId]?.imgMeta || imgMeta,
      slots: assetSlots,
    });
  }

  const assetId = 'asset_' + crypto.randomBytes(6).toString('hex');
  const storedName = `${assetId}${ext}`;
  const safeStored = safeResolveAssetPath(assetRoot, storedName);
  if (!safeStored.ok) return sendJson(response, 400, { ok: false, code: 'INVALID_ASSET_PATH' });
  const filePath = safeStored.path;
  const safeName = !name || name === '.' || name === '..' ? storedName : name;
  const url = '/assets/' + storedName;
  const nextSlots = {
    ...assetSlots,
    [slot]: { assetId, filename: safeName, mime, url }
  };
  const nextMeta = {
    ...metaMap,
    [assetId]: { sha256, contentKey, sizeBytes: bytes.length, imgMeta, url, filename: safeName },
  };

  writeFileSync(filePath, bytes, { flag: 'wx' });
  try {
    transaction(() => {
      insertAsset.run(assetId, slot, safeName, mime, storedName, Date.now());
      if (bind) bind(nextSlots[slot]);
      else setKv('asset_slots', nextSlots);
      setKv('asset_meta_map', nextMeta);
    });
  } catch (error) {
    try {
      unlinkSync(filePath);
    } catch {
      // Preserve the original database error if cleanup fails.
    }
    throw error;
  }

  if (bind) return true;
  assetSlots = nextSlots;
  ctx.setAssetSlots(assetSlots);
  return sendJson(response, 200, {
    ok: true, deduplicated: false, assetId, slot, url, mime, imgMeta, sizeBytes: bytes.length, slots: assetSlots,
  });
}

export async function handleAssetRoute({ method, pathname, request, response, ctx }) {
  const { sendJson, readBody, getKv, setKv, transaction, listAssets, assetRoot, allowedSlots } = ctx;
  const { deleteAssetRow } = ctx;
  const send = (...args) => { sendJson(...args); return true; };
  const assetSlots = ctx.getAssetSlots();

  if (method === 'POST' && ['/api/assets/upload','/api/assets/clear'].includes(pathname)) {
    const assetGate = evaluateModuleGate(getKv, 'asset', [pathname.endsWith('/clear') ? 'asset_clear' : 'asset_upload']);
    if (!assetGate.ok) return send(response, assetGate.status, assetGate);
    const body = await readBody(request);
    const { slot } = body;
    const st = getKv('unified_studio_state');
    const rp = getKv('rp_mainline_state');
    const bindings = st?.cube?.mediaBindings;
    const timed = mediaKey(rp?.preset,slot,'image',rp?.slot || 'dusk');
    const key = slot === `scene_${rp?.scene || 'windblume_plaza'}` && bindings?.[timed]
      ? timed : mediaKey(rp?.preset,slot,'image','default');
    if (bindings?.[key]) {
      let saved;
      const replace = asset => {
        const mediaBindings = {...bindings};
        if (asset) mediaBindings[key] = asset;
        else delete mediaBindings[key];
        saved = {...st,studioRev:(st.studioRev || 0)+1,cube:{...st.cube,mediaBindings}};
        const rec = recordHistoryStep(getKv('unified_studio_history'),st,saved,{label:'subject_media'});
        setKv('unified_studio_state',saved);
        setKv('unified_studio_history',rec.history);
      };
      if (pathname.endsWith('/clear')) transaction(() => replace(null));
      else uploadAsset(ctx,response,body,replace);
      if (!saved) return true;
      return send(response,200,{ok:true,slot,cleared:body.clear || pathname.endsWith('/clear'),...saved.cube.mediaBindings[key]});
    }
    if (pathname.endsWith('/upload')) {
      uploadAsset(ctx, response, body);
      return true;
    }
    if (!validSlot(allowedSlots, slot)) return send(response,400,{ok:false,code:'INVALID_SLOT'});
    const nextSlots = {...ctx.getAssetSlots()};
    delete nextSlots[slot];
    setKv('asset_slots',nextSlots);
    ctx.setAssetSlots(nextSlots);
    return send(response,200,{ok:true,slot,cleared:true,slots:nextSlots});
  }

  if (method === 'GET' && pathname === '/api/assets/audit') {
    const metaMap = getKv('asset_meta_map', {});
    const stored = listAssets().map((a) => ({
      ...a,
      sizeBytes: Number(metaMap[a.assetId]?.sizeBytes) || diskAssetSize(assetRoot, a),
    }));
    const studioSt = auditScope(getKv,ctx.inactiveReferences);
    return send(response, 200, {
      ...buildAssetAudit(stored, studioSt, assetSlots),
      index: buildAssetIndex(stored, metaMap, studioSt, assetSlots),
      gcPlan: planOrphanGc(stored, studioSt, assetSlots),
    });
  }

  if (method === 'POST' && pathname === '/api/assets/gc') {
    const body = await readBody(request, true);
    const activeProject = getKv('rp_projects_index')?.activeId || 'default';
    if (body?.projectId !== undefined && String(body.projectId) !== String(activeProject)) {
      return send(response, 409, { ok: false, code: 'PROJECT_MISMATCH', activeProjectId: activeProject });
    }
    const dryRun = body?.dryRun !== false;
    if (!dryRun) {
      const assetGate = evaluateModuleGate(getKv, 'asset', ['asset_gc']);
      if (!assetGate.ok) return send(response, assetGate.status, assetGate);
    }
    const assetIds = Array.isArray(body?.assetIds) ? body.assetIds.map(String) : [];
    const metaMap = getKv('asset_meta_map', {});
    const stored = listAssets().map((a) => ({ ...a, sizeBytes: metaMap[a.assetId]?.sizeBytes ?? 0 }));
    const studioSt = auditScope(getKv,ctx.inactiveReferences);
    const plan = planOrphanGc(stored, studioSt, assetSlots);
    if (dryRun) return send(response, 200, plan);
    const known = new Set(stored.map((a) => a.assetId));
    const deletable = new Set(plan.deletableIds);
    const referenced = assetIds.filter((id) => plan.referencedIds.includes(id));
    if (referenced.length) {
      return send(response, 409, { ok: false, code: 'ASSET_REFERENCED', referencedIds: referenced });
    }
    const unknown = assetIds.filter((id) => !known.has(id) || !deletable.has(id));
    if (unknown.length) return send(response, 404, { ok: false, code: 'ASSET_NOT_DELETABLE', assetIds: unknown });
    const targets = stored.filter((a) => assetIds.includes(a.assetId));
    const files = [];
    for (const a of targets) {
      const safe = safeResolveAssetPath(assetRoot, a.url.slice('/assets/'.length));
      if (!safe.ok) return send(response, 400, { ok: false, code: 'INVALID_ASSET_PATH', assetId: a.assetId });
      files.push(safe.path);
    }
    const nextMeta = { ...metaMap };
    transaction(() => {
      for (const a of targets) {
        deleteAssetRow.run(a.assetId);
        delete nextMeta[a.assetId];
      }
      setKv('asset_meta_map', nextMeta);
    });
    for (const p of files) {
      try { unlinkSync(p); } catch { /* file already gone; DB row is removed */ }
    }
    const reclaimBytes = targets.reduce((n, a) => n + (a.sizeBytes || 0), 0);
    return send(response, 200, { ok: true, dryRun: false, deletedIds: targets.map((a) => a.assetId), reclaimBytes });
  }

  if (method === 'GET' && pathname === '/api/assets/coordinates') {
    const url = new URL(request.url || '/api/assets/coordinates', 'http://127.0.0.1');
    const p = url.searchParams;
    const atRaw = p.get('at');
    const at = atRaw !== null && atRaw !== '' && Number.isFinite(Number(atRaw)) ? Number(atRaw) : undefined;
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    const layerParam = p.has('layer') ? p.get('layer').trim() : undefined;
    const usageParam = p.has('usage') ? p.get('usage').trim() : undefined;
    const slotParam = p.has('slot') ? p.get('slot').trim() : undefined;
    if (layerParam === '') {
      return send(response, 400, { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_LAYER, layer: '' });
    }
    if (usageParam === '') {
      return send(response, 400, { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_USAGE, usage: '' });
    }
    if (slotParam === '') {
      return send(response, 400, {
        ok: false,
        code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME,
        slot: '',
        reason: 'unknown_time_slot',
      });
    }
    const resolved = resolveAssetCoordinates(st, {
      subjectId: p.has('subjectId') ? p.get('subjectId') : undefined,
      layer: layerParam,
      usage: usageParam,
      slot: slotParam,
      at,
      includeReview: p.has('includeReview') ? p.get('includeReview') : undefined,
    });
    if (!resolved.ok) return send(response, coordinateErrorStatus(resolved.code), resolved);
    return send(response, 200, { ...resolved, studioRev: st.studioRev || 0 });
  }

  if (method === 'POST' && pathname === '/api/assets/coordinates/plan') {
    const body = await readBody(request, true);
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    const metaMap = getKv('asset_meta_map', {}) || {};
    const planned = planAssetClassification(st, {
      ...(body || {}),
      ...(body?.claims !== undefined ? { claims: body.claims } : {}),
      metaMap: body?.metaMap || metaMap,
    });
    return send(response, planned.ok ? 200 : coordinateErrorStatus(planned.code), planned);
  }

  if (method === 'POST' && pathname === '/api/assets/coordinates/apply') {
    const body = await readBody(request, true);
    const st = getKv('unified_studio_state', null) || createEmptyStudioState();
    const metaMap = getKv('asset_meta_map', {}) || {};
    const hasClaims = Array.isArray(body?.claims) && body.claims.length > 0;
    let plan;
    if (body?.plan && !hasClaims) {
      plan = { ok: true, plan: body.plan, planId: body.plan.planId };
    } else if (body?.plan && hasClaims) {
      const merged = { ...st, assetCoordinates: body.plan.nextCoordinates || st.assetCoordinates };
      plan = planAssetClassification(merged, {
        claims: body.claims,
        subjects: body.subjects,
        items: body.items,
        assets: body.assets,
        asset: body.asset,
        meta: body.meta,
        usages: body.usages,
        usage: body.usage,
        time: body.time,
        at: body.at,
        providers: body.providers,
        metaMap: body?.metaMap || metaMap,
      });
    } else {
      plan = planAssetClassification(st, {
        ...(body || {}),
        ...(body?.claims !== undefined ? { claims: body.claims } : {}),
        metaMap: body?.metaMap || metaMap,
      });
    }
    if (!plan.ok) return send(response, coordinateErrorStatus(plan.code), plan);
    const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
    const applied = applyAssetClassification(st, plan, { commandId });
    if (!applied.ok) return send(response, coordinateErrorStatus(applied.code), applied);
    if (!applied.replayed) {
      const next = { ...applied.state, studioRev: (st.studioRev || 0) + 1 };
      transaction(() => {
        const hist = normalizeHistory(getKv('unified_studio_history'));
        const rec = recordHistoryStep(hist, st, next, { label: 'asset_coordinates' });
        setKv('unified_studio_state', next);
        setKv('unified_studio_history', rec.history);
      });
      return send(response, 200, {
        ok: true,
        replayed: false,
        studioRev: next.studioRev,
        receipt: applied.receipt,
        assetCoordinates: next.assetCoordinates,
      });
    }
    return send(response, 200, {
      ok: true,
      replayed: true,
      studioRev: st.studioRev || 0,
      receipt: applied.receipt,
      assetCoordinates: st.assetCoordinates || {},
    });
  }

  return false;
}
