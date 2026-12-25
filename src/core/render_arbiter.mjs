// src/core/render_arbiter.mjs - Deterministic layer conflict arbitration, scrub-vs-execute idempotency,
// and image compression-bomb / integrity guard.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Design:
//   1. Exclusive slots (backdrop, bgm, primaryExpr, activeSceneFrame): deterministic winner ordered by
//      trackPriority DESC -> startTick DESC -> placementId ASC. Reports explicit conflicts[] (never silent).
//   2. Additive/stack slots (overlays, particles, masks, subtitles): ordered strictly by zIndex ASC.
//   3. Numeric transform slots (zoom, shake, brightness, vignette): deterministic combiners + hard clamps.
//   4. Scrub (preview-only) vs Commit Tick (idempotent execution guarded by appliedEventKeys).
//   5. Asset dimension & decoded byte guard prevents 50KB PNG -> 16000x16000 (~1GB VRAM) crashes.

const MAX_ASSET_SIDE_PX = 4096;
const MAX_DECODED_BYTES = 64 * 1024 * 1024; // 64MB per single decoded bitmap
const MAX_APPLIED_KEYS = 512;

export const EXCLUSIVE_SLOTS = Object.freeze(['backdrop', 'bgm', 'primaryExpr', 'activeSceneFrame']);
export const STACK_SLOTS = Object.freeze(['overlay', 'mask', 'particle', 'subtitle']);

export const DEFAULT_TRACK_PRIORITY = Object.freeze({
  trk_visual: 30,
  trk_event: 20,
  trk_cast: 10,
});

const clampNum = (v, lo, hi, fallback = lo) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
};

// Parse PNG/GIF/WebP/JPEG dimensions safely from a Uint8Array/Buffer header without decoding pixels.
export function sniffImageDimensions(bytes) {
  if (!bytes || bytes.length < 16) return null;
  // PNG: 8-byte sig + IHDR width/height at offset 16..24 (big-endian)
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { format: 'png', width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  // GIF: "GIF87a" / "GIF89a" + little-endian uint16 width/height at offset 6..10
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { format: 'gif', width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (tag === 'VP8X' && bytes.length >= 30) {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { format: 'webp', width: w, height: h };
    }
    if (tag === 'VP8L' && bytes.length >= 25) {
      const b0 = bytes[21]; const b1 = bytes[22]; const b2 = bytes[23]; const b3 = bytes[24];
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { format: 'webp', width: w, height: h };
    }
    if (tag === 'VP8 ' && bytes.length >= 30) {
      return { format: 'webp', width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
  }
  // JPEG: scan SOF0..SOF3 markers
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return { format: 'jpeg', height: view.getUint16(i + 5, false), width: view.getUint16(i + 7, false) };
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  return null;
}

export function validateImageDimensions(dims, { maxSide = MAX_ASSET_SIDE_PX, maxBytes = MAX_DECODED_BYTES } = {}) {
  if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height) || dims.width <= 0 || dims.height <= 0) {
    return { ok: false, status: 'corrupt', code: 'INVALID_IMAGE_DIMENSIONS' };
  }
  const decodedBytes = dims.width * dims.height * 4;
  if (dims.width > maxSide || dims.height > maxSide || decodedBytes > maxBytes) {
    return {
      ok: false,
      status: 'oversized',
      code: 'IMAGE_TOO_LARGE_FOR_VRAM',
      width: dims.width,
      height: dims.height,
      decodedBytes,
      maxSide,
      maxBytes,
    };
  }
  return { ok: true, status: 'ready', width: dims.width, height: dims.height, decodedBytes };
}

function compareWinners(a, b) {
  const pa = Number(a.priority) || 0;
  const pb = Number(b.priority) || 0;
  if (pb !== pa) return pb - pa;
  const sa = Number(a.startTick) || 0;
  const sb = Number(b.startTick) || 0;
  if (sb !== sa) return sb - sa;
  return String(a.sourceId || '').localeCompare(String(b.sourceId || ''));
}

// Arbitrate competing render/audio/transform claims from multiple clips and plugins deterministically.
export function arbitrateRenderClaims(claims = [], { trackPriorities = DEFAULT_TRACK_PRIORITY } = {}) {
  const exclusiveBuckets = Object.fromEntries(EXCLUSIVE_SLOTS.map((k) => [k, []]));
  const stacks = Object.fromEntries(STACK_SLOTS.map((k) => [k, []]));
  const conflicts = [];
  const transforms = { zoom: 1.0, shake: 0, brightness: 1.0, vignette: 0 };

  for (const raw of Array.isArray(claims) ? claims : []) {
    if (!raw || !raw.slot) continue;
    const priority = raw.priority !== undefined
      ? Number(raw.priority)
      : (trackPriorities[raw.trackId] ?? 0);
    const entry = { ...raw, priority };

    if (exclusiveBuckets[raw.slot]) {
      exclusiveBuckets[raw.slot].push(entry);
    } else if (stacks[raw.slot]) {
      stacks[raw.slot].push(entry);
    } else if (raw.slot === 'transform') {
      if (Number.isFinite(Number(raw.zoom))) transforms.zoom *= Number(raw.zoom);
      if (Number.isFinite(Number(raw.shake))) transforms.shake = Math.max(transforms.shake, Number(raw.shake));
      if (Number.isFinite(Number(raw.brightness))) transforms.brightness *= Number(raw.brightness);
      if (Number.isFinite(Number(raw.vignette))) transforms.vignette = Math.max(transforms.vignette, Number(raw.vignette));
    }
  }

  const winners = {};
  for (const slot of EXCLUSIVE_SLOTS) {
    const bucket = exclusiveBuckets[slot];
    if (bucket.length === 0) { winners[slot] = null; continue; }
    bucket.sort(compareWinners);
    winners[slot] = bucket[0];
    if (bucket.length > 1) {
      conflicts.push({
        slot,
        winnerId: bucket[0].sourceId || '',
        winnerTrack: bucket[0].trackId || '',
        losers: bucket.slice(1).map((x) => ({ sourceId: x.sourceId || '', trackId: x.trackId || '', priority: x.priority })),
      });
    }
  }

  for (const slot of STACK_SLOTS) {
    stacks[slot].sort((a, b) => (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0));
  }

  return {
    winners,
    stacks,
    transforms: {
      zoom: Math.round(clampNum(transforms.zoom, 0.5, 2.5, 1.0) * 1000) / 1000,
      shake: Math.round(clampNum(transforms.shake, 0, 12, 0) * 1000) / 1000,
      brightness: Math.round(clampNum(transforms.brightness, 0.2, 1.6, 1.0) * 1000) / 1000,
      vignette: Math.round(clampNum(transforms.vignette, 0, 0.92, 0) * 1000) / 1000,
    },
    conflicts,
  };
}

// Compute an idempotent execution key for a simulation/cue event so scrubbing back never double-fires.
export function makeEventExecutionKey({ tick = 0, sourceId = '', op = '' } = {}) {
  const bucket = Math.round((Number(tick) || 0) * 100);
  return `${bucket}:${String(sourceId)}:${String(op)}`;
}

// Filter a list of cue events according to mode ('scrub' NEVER executes side effects; 'commit' deduplicates).
export function gateEventExecution(events = [], appliedKeys = [], { mode = 'scrub' } = {}) {
  if (mode !== 'commit') {
    return { executed: [], skipped: events.length, appliedKeys: Array.isArray(appliedKeys) ? [...appliedKeys] : [] };
  }
  const seen = new Set(Array.isArray(appliedKeys) ? appliedKeys : []);
  const executed = [];
  let skipped = 0;
  for (const ev of Array.isArray(events) ? events : []) {
    const key = ev.key || makeEventExecutionKey(ev);
    if (seen.has(key)) { skipped += 1; continue; }
    seen.add(key);
    executed.push({ ...ev, key });
  }
  const nextKeys = [...seen].slice(-MAX_APPLIED_KEYS);
  return { executed, skipped, appliedKeys: nextKeys };
}

export function computeFrameSignature(parts = {}) {
  return JSON.stringify([
    parts.imageUrl || '',
    parts.width || 0,
    parts.height || 0,
    parts.vignette ?? 0,
    parts.tint || '',
    parts.brightness ?? 1,
    parts.maskMode || '',
  ]);
}
