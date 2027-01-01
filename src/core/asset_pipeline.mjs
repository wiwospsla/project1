// src/core/asset_pipeline.mjs - Content-addressed asset deduplication, reference auditing & safe orphan GC.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Note: callers pass raw bytes / asset list / StudioState so hashing & GC planning stay 100% testable.

export function computeContentKey(bytes) {
  // Deterministic 64-bit FNV-1a hex digest (pure JS, works identically in Node and browser ESM).
  // Server additionally computes crypto SHA-256 on disk; this pure key guarantees consistent dedup IDs.
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  const len = bytes?.length || 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  const lenHex = (len >>> 0).toString(16).padStart(8, '0');
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}_${lenHex}`;
}

export function findDuplicateAsset(existingAssets = [], contentHash = '', mime = '') {
  if (!contentHash) return null;
  for (const a of existingAssets) {
    if (a && a.contentHash === contentHash && (!mime || a.mime === mime)) return a;
  }
  return null;
}

// Collect every /assets/<file> URL currently referenced anywhere inside StudioState or assetSlots.
export function collectAssetReferences(studioState = {}, assetSlots = {}) {
  const refs = new Map(); // url -> Set<reason>
  const addRef = (url, reason) => {
    const u = String(url || '').trim();
    if (!u.startsWith('/assets/')) return;
    if (!refs.has(u)) refs.set(u, new Set());
    refs.get(u).add(reason);
  };

  for (const [slot, rec] of Object.entries(assetSlots || {})) {
    if (rec?.url) addRef(rec.url, `slot:${slot}`);
  }
  for (const b of Object.values(studioState?.cube?.facetBundles || {})) {
    for (const fr of b?.artFacet?.frames || []) {
      if (fr?.url) addRef(fr.url, `bundle:${b.id}:${fr.label || fr.state || 'frame'}`);
    }
    if (b?.audioFacet?.url) addRef(b.audioFacet.url, `bundle_audio:${b.id}`);
  }
  for (const a of Object.values(studioState?.actors || {})) {
    if (a?.portraitUrl) addRef(a.portraitUrl, `actor:${a.id}`);
    for (const layer of a?.wardrobe || []) {
      if (layer?.url) addRef(layer.url, `wardrobe:${a.id}:${layer.slot || 'layer'}`);
    }
  }
  for (const sc of Object.values(studioState?.scenes || {})) {
    if (sc?.backdropUrl) addRef(sc.backdropUrl, `scene:${sc.id}`);
    if (sc?.bgmUrl) addRef(sc.bgmUrl, `scene_bgm:${sc.id}`);
  }
  // Protect durable production job candidates & input refs (module 09+10).
  for (const job of Object.values(studioState?.productionJobs || {})) {
    if (!job || typeof job !== 'object') continue;
    const jid = job.jobId || 'unknown';
    for (const cand of Array.isArray(job.candidates) ? job.candidates : []) {
      if (cand?.url) addRef(cand.url, `job:${jid}:candidate`);
    }
    for (const ref of Array.isArray(job.allowedReferences) ? job.allowedReferences : []) {
      if (ref?.url) addRef(ref.url, `job:${jid}:ref`);
    }
  }
  // Protect originals and explicitly marked candidate/job assets in asset_meta_map.
  for (const [assetId, meta] of Object.entries(studioState?.assetMeta || {})) {
    if (!meta || typeof meta !== 'object') continue;
    if (meta.url && (meta.origin === 'original' || meta.protected === true || meta.candidate === true || meta.jobId)) {
      const tag = meta.origin === 'original' ? 'original' : (meta.candidate ? 'candidate' : 'protected');
      addRef(meta.url, `meta:${tag}:${assetId}`);
    }
  }
  // Cover nested VM commands, audio, timeline, undo shards and restore points.
  const seen = new Set();
  const pending = [studioState];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && value.startsWith('/assets/')) {
        const url = value.replace(/[?#].*$/, '');
        if (!refs.has(url)) addRef(url, `state:${key}`);
      } else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return refs;
}

// Plan safe orphan GC: NEVER deletes anything silently — returns referenced vs orphan lists & byte savings.
export function auditAssetLibrary(storedAssets = [], studioState = {}, assetSlots = {}) {
  const refMap = collectAssetReferences(studioState, assetSlots);
  const referenced = [];
  const orphans = [];
  let totalBytes = 0;
  let orphanBytes = 0;

  for (const rec of Array.isArray(storedAssets) ? storedAssets : []) {
    const url = rec?.url || (rec?.stored_name ? `/assets/${rec.stored_name}` : '');
    const sizeBytes = Math.max(0, Number(rec?.sizeBytes ?? rec?.size_bytes ?? 0));
    totalBytes += sizeBytes;
    const hit = refMap.get(url);
    if (hit && hit.size > 0) {
      referenced.push({ assetId: rec.asset_id || rec.assetId, url, refs: [...hit], sizeBytes });
    } else {
      orphanBytes += sizeBytes;
      orphans.push({ assetId: rec.asset_id || rec.assetId, url, filename: rec.filename || url, sizeBytes });
    }
  }

  return {
    ok: true,
    totalCount: referenced.length + orphans.length,
    referencedCount: referenced.length,
    orphanCount: orphans.length,
    totalBytes,
    orphanBytes,
    referenced,
    orphans,
  };
}

function assetUrlOf(rec) {
  return rec?.url || (rec?.stored_name ? `/assets/${rec.stored_name}` : '');
}

function assetIdOf(rec) {
  return String(rec?.assetId || rec?.asset_id || '');
}

function stableGuid(assetId, contentHash) {
  const raw = `${assetId}|${contentHash}`;
  const bytes = Array.from(raw, (ch) => ch.charCodeAt(0) & 0xff);
  const k = computeContentKey(bytes);
  return `guid_${k.slice(0, 16)}`;
}

// Rich, stably ordered asset index: GUID / contentHash / mime / size / tags / refCount / refs[] / orphan flag.
export function buildAssetIndex(storedAssets = [], metaMap = {}, studioState = {}, assetSlots = {}) {
  const refMap = collectAssetReferences(studioState, assetSlots);
  const list = Array.isArray(storedAssets) ? storedAssets : [];
  const entries = list.filter(Boolean).map((rec) => {
    const assetId = assetIdOf(rec);
    const meta = metaMap?.[assetId] || {};
    const url = assetUrlOf(rec);
    const contentHash = String(meta.sha256 || meta.contentKey || rec.contentHash || '');
    const sizeBytes = Math.max(0, Number(rec.sizeBytes ?? rec.size_bytes ?? meta.sizeBytes ?? 0)) || 0;
    const refs = [...(refMap.get(url) || [])].sort();
    const tags = [];
    if (rec.slot) tags.push(`slot:${rec.slot}`);
    const mime = String(rec.mime || '');
    if (mime) tags.push(`kind:${mime.split('/')[0]}`);
    return {
      assetId,
      guid: stableGuid(assetId, contentHash),
      contentHash,
      mime,
      sizeBytes,
      url,
      filename: rec.filename || meta.filename || url,
      tags,
      refCount: refs.length,
      refs,
      orphan: refs.length === 0,
    };
  });
  entries.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
  return entries;
}

// Dry-run only GC plan. Referenced assets and keepIds are never listed as deletable.
export function planOrphanGc(storedAssets = [], studioState = {}, assetSlots = {}, { keepIds = [] } = {}) {
  const keep = new Set((Array.isArray(keepIds) ? keepIds : []).map(String));
  const audit = auditAssetLibrary(storedAssets, studioState, assetSlots);
  const deletable = [];
  const kept = [];
  let reclaimBytes = 0;
  for (const o of audit.orphans) {
    const id = String(o.assetId);
    if (keep.has(id)) {
      kept.push(id);
    } else {
      deletable.push(id);
      reclaimBytes += o.sizeBytes;
    }
  }
  return {
    ok: true,
    dryRun: true,
    deletableIds: deletable.sort(),
    keptIds: kept.sort(),
    referencedIds: audit.referenced.map((r) => String(r.assetId)).sort(),
    reclaimBytes,
    totalCount: audit.totalCount,
  };
}
