// src/ui/static/asset_pool.js - Byte-budgeted VRAM/RAM ImageBitmap pool with refCount,
// LRU eviction + explicit bitmap.close(), lookahead prefetching & stale-decode generation abort.
// Zero external dependencies. Safe fallback to HTMLImageElement if createImageBitmap is unavailable.

const DEFAULT_BUDGET_BYTES = 128 * 1024 * 1024; // 128MB decoded RGBA budget
const LOW_BUDGET_BYTES = 48 * 1024 * 1024;      // 48MB low-memory adaptive tier
const MAX_CONCURRENT_DECODES = 2;

export function createAssetPool({ budgetBytes = DEFAULT_BUDGET_BYTES } = {}) {
  const entries = new Map(); // url -> { state, source, width, height, bytes, refCount, touched, abort }
  let maxBudget = Math.max(8 * 1024 * 1024, Number(budgetBytes) || DEFAULT_BUDGET_BYTES);
  let usedBytes = 0;
  let activeDecodes = 0;
  let generation = 0;
  let clockSeq = 0;
  const stats = { hits: 0, misses: 0, evicted: 0, aborted: 0, errors: 0 };

  function nextTick() {
    clockSeq += 1;
    return clockSeq;
  }

  function releaseEntry(url) {
    const rec = entries.get(url);
    if (!rec) return;
    if (rec.abort) {
      try { rec.abort.abort(); } catch {}
    }
    if (rec.source && typeof rec.source.close === 'function') {
      try { rec.source.close(); } catch {}
    }
    usedBytes = Math.max(0, usedBytes - (rec.bytes || 0));
    entries.delete(url);
  }

  function evictIfNeeded(neededBytes = 0) {
    if (usedBytes + neededBytes <= maxBudget) return;
    const candidates = [...entries.entries()]
      .filter(([, r]) => r.refCount <= 0 && (r.state === 'ready' || r.state === 'err' || r.state === 'missing'))
      .sort((a, b) => a[1].touched - b[1].touched);
    for (const [url] of candidates) {
      if (usedBytes + neededBytes <= maxBudget) break;
      releaseEntry(url);
      stats.evicted += 1;
    }
  }

  function decodeBitmap(url, rec, myGen, onReady) {
    activeDecodes += 1;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    rec.abort = ctrl;

    const finish = (ok, imgOrBmp, w, h, status = 'ready') => {
      activeDecodes = Math.max(0, activeDecodes - 1);
      rec.abort = null;
      // Drop stale decode if pool generation advanced while decoding
      if (rec.gen !== myGen && rec.refCount <= 0) {
        if (imgOrBmp && typeof imgOrBmp.close === 'function') {
          try { imgOrBmp.close(); } catch {}
        }
        stats.aborted += 1;
        return;
      }
      if (!ok) {
        rec.state = status;
        rec.bytes = 0;
        stats.errors += 1;
        return;
      }
      const bytes = Math.max(0, (Number(w) || 0) * (Number(h) || 0) * 4);
      evictIfNeeded(bytes);
      rec.source = imgOrBmp;
      rec.width = w;
      rec.height = h;
      rec.bytes = bytes;
      rec.state = 'ready';
      rec.touched = nextTick();
      usedBytes += bytes;
      if (typeof onReady === 'function') onReady(url, rec);
    };

    if (typeof fetch === 'function' && typeof createImageBitmap === 'function') {
      fetch(url, ctrl ? { signal: ctrl.signal } : undefined)
        .then((r) => {
          if (r.status === 404) { const e = new Error('MISSING'); e.kind = 'missing'; throw e; }
          if (!r.ok) throw new Error(`HTTP_${r.status}`);
          return r.blob();
        })
        .then((blob) => createImageBitmap(blob))
        .then((bmp) => finish(true, bmp, bmp.width, bmp.height, 'ready'))
        .catch((err) => {
          if (err?.name === 'AbortError') {
            activeDecodes = Math.max(0, activeDecodes - 1);
            rec.abort = null;
            stats.aborted += 1;
            entries.delete(url);
            return;
          }
          finish(false, null, 0, 0, err?.kind === 'missing' ? 'missing' : 'err');
        });
      return;
    }

    const im = new Image();
    im.onload = () => finish(true, im, im.naturalWidth, im.naturalHeight, 'ready');
    im.onerror = () => finish(false, null, 0, 0, 'err');
    im.src = url;
  }

  function get(url, onReady = null) {
    if (!url) return null;
    const hit = entries.get(url);
    if (hit) {
      hit.touched = nextTick();
      if (hit.state === 'ready') { stats.hits += 1; return hit.source; }
      return null;
    }
    stats.misses += 1;
    if (activeDecodes >= MAX_CONCURRENT_DECODES) return null;
    const rec = {
      state: 'loading', source: null, width: 0, height: 0, bytes: 0,
      refCount: 0, touched: nextTick(), gen: generation, abort: null,
    };
    entries.set(url, rec);
    decodeBitmap(url, rec, generation, onReady);
    return null;
  }

  function getStatus(url) {
    return entries.get(url)?.state || 'unloaded';
  }

  function pinFrameUrls(urls = []) {
    for (const r of entries.values()) r.refCount = 0;
    for (const u of urls) {
      const rec = entries.get(u);
      if (rec) { rec.refCount += 1; rec.touched = nextTick(); }
    }
  }

  // Lookahead prefetching: advances generation so obsolete off-window decodes abort cleanly.
  function prefetch(urls = [], onReady = null) {
    generation += 1;
    const keepSet = new Set(urls.filter(Boolean));
    for (const [url, rec] of entries.entries()) {
      if (rec.state === 'loading' && rec.abort && !keepSet.has(url)) {
        try { rec.abort.abort(); } catch {}
      }
    }
    for (const u of keepSet) {
      if (activeDecodes >= MAX_CONCURRENT_DECODES) break;
      if (!entries.has(u)) get(u, onReady);
    }
  }

  function setLowMemoryMode(low) {
    maxBudget = low ? LOW_BUDGET_BYTES : DEFAULT_BUDGET_BYTES;
    evictIfNeeded(0);
  }

  function getStats() {
    return {
      ...stats,
      usedBytes,
      maxBudget,
      usedMB: Math.round((usedBytes / (1024 * 1024)) * 10) / 10,
      maxMB: Math.round((maxBudget / (1024 * 1024)) * 10) / 10,
      entryCount: entries.size,
      activeDecodes,
    };
  }

  function dispose() {
    for (const url of [...entries.keys()]) releaseEntry(url);
  }

  return { get, getStatus, pinFrameUrls, prefetch, setLowMemoryMode, getStats, dispose };
}
