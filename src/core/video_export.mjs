// Pure deterministic video export planning, container inspection, and plan/apply receipt logic.
// Zero IO, zero clock, zero randomness, zero network, <= 140 cols per line.

import { sampleBoard } from './direction.mjs';

export const VIDEO_EXPORT_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const VIDEO_EXPORT_PLAN_SCHEMA = 'p1.video_export_plan.v1';
export const VIDEO_CONTAINERS = Object.freeze(['mp4', 'webm']);
export const VIDEO_CONTAINER_MIME = Object.freeze({
  mp4: 'video/mp4',
  webm: 'video/webm',
});
export const VIDEO_DEFAULT_FPS = 24;
export const VIDEO_DEFAULT_WIDTH = 640;
export const VIDEO_DEFAULT_HEIGHT = 368;
const MIN_FPS = 1;
const MAX_FPS = 120;
const MIN_DIM = 16;
const MAX_DIM = 3840;
const MAX_DURATION_SEC = 3600;
const MAX_RECEIPT_HISTORY = 128;

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toBytes = (input) => {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
};

function readU32BE(buf, off) {
  return (
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0
  );
}

function readU64BE(buf, off) {
  const hi = readU32BE(buf, off);
  const lo = readU32BE(buf, off + 4);
  return hi * 4294967296 + lo;
}

function readAscii(buf, off, len) {
  let s = '';
  for (let i = 0; i < len && off + i < buf.length; i += 1) {
    s += String.fromCharCode(buf[off + i]);
  }
  return s;
}

function readF64BE(buf, off) {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 8);
  return dv.getFloat64(0, false);
}

function readF32BE(buf, off) {
  const dv = new DataView(buf.buffer, buf.byteOffset + off, 4);
  return dv.getFloat32(0, false);
}

function iterMp4Boxes(buf, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = readU32BE(buf, off);
    const type = readAscii(buf, off + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readU64BE(buf, off + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (!Number.isFinite(size) || size < headerSize || off + size > end) break;
    boxes.push({ type, start: off, dataStart: off + headerSize, end: off + size });
    off += size;
  }
  return boxes;
}

function findMp4Box(buf, start, end, type) {
  for (const box of iterMp4Boxes(buf, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

function parseMp4Container(buf) {
  const fail = (message) => ({ ok: false, code: 'INVALID_CONTAINER', container: 'mp4', message });
  if (buf.length < 16) return fail('MP4 buffer too short');
  const topBoxes = iterMp4Boxes(buf, 0, buf.length);
  const ftyp = topBoxes.find((b) => b.type === 'ftyp');
  if (!ftyp) return fail('MP4 missing ftyp box');
  const moov = topBoxes.find((b) => b.type === 'moov');
  if (!moov) return fail('MP4 missing moov box');
  const mvhd = findMp4Box(buf, moov.dataStart, moov.end, 'mvhd');
  if (!mvhd || mvhd.end - mvhd.dataStart < 20) return fail('MP4 missing valid mvhd box');

  const mvhdVer = buf[mvhd.dataStart];
  let timescale = 0;
  let mvhdDuration = 0;
  if (mvhdVer === 1) {
    if (mvhd.end - mvhd.dataStart < 32) return fail('MP4 truncated mvhd v1 box');
    timescale = readU32BE(buf, mvhd.dataStart + 20);
    mvhdDuration = readU64BE(buf, mvhd.dataStart + 24);
  } else {
    timescale = readU32BE(buf, mvhd.dataStart + 12);
    mvhdDuration = readU32BE(buf, mvhd.dataStart + 16);
  }
  if (!timescale) return fail('MP4 mvhd timescale is zero');

  let width = 0;
  let height = 0;
  let frameCount = 0;
  let sttsDurationSec = 0;
  let mdhdDurationSec = 0;

  for (const trak of iterMp4Boxes(buf, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = findMp4Box(buf, trak.dataStart, trak.end, 'tkhd');
    const mdia = findMp4Box(buf, trak.dataStart, trak.end, 'mdia');
    if (!mdia) continue;
    const hdlr = findMp4Box(buf, mdia.dataStart, mdia.end, 'hdlr');
    const handler = hdlr && hdlr.end - hdlr.dataStart >= 12
      ? readAscii(buf, hdlr.dataStart + 8, 4)
      : '';
    if (handler && handler !== 'vide') continue;

    if (tkhd) {
      const tkhdVer = buf[tkhd.dataStart];
      const wOff = tkhd.dataStart + (tkhdVer === 1 ? 88 : 76);
      if (wOff + 8 <= tkhd.end) {
        width = readU32BE(buf, wOff) >>> 16;
        height = readU32BE(buf, wOff + 4) >>> 16;
      }
    }

    const mdhd = findMp4Box(buf, mdia.dataStart, mdia.end, 'mdhd');
    let mdTimescale = timescale;
    if (mdhd && mdhd.end - mdhd.dataStart >= 20) {
      const mdVer = buf[mdhd.dataStart];
      if (mdVer === 1 && mdhd.end - mdhd.dataStart >= 32) {
        mdTimescale = readU32BE(buf, mdhd.dataStart + 20) || timescale;
        mdhdDurationSec = readU64BE(buf, mdhd.dataStart + 24) / mdTimescale;
      } else {
        mdTimescale = readU32BE(buf, mdhd.dataStart + 12) || timescale;
        mdhdDurationSec = readU32BE(buf, mdhd.dataStart + 16) / mdTimescale;
      }
    }

    const minf = findMp4Box(buf, mdia.dataStart, mdia.end, 'minf');
    const stbl = minf ? findMp4Box(buf, minf.dataStart, minf.end, 'stbl') : null;
    if (stbl) {
      const stts = findMp4Box(buf, stbl.dataStart, stbl.end, 'stts');
      if (stts && stts.end - stts.dataStart >= 8) {
        const count = readU32BE(buf, stts.dataStart + 4);
        let p = stts.dataStart + 8;
        let samples = 0;
        let ticks = 0;
        for (let i = 0; i < count && p + 8 <= stts.end; i += 1) {
          const sc = readU32BE(buf, p);
          const sd = readU32BE(buf, p + 4);
          samples += sc;
          ticks += sc * sd;
          p += 8;
        }
        frameCount = samples;
        if (mdTimescale > 0 && ticks > 0) {
          sttsDurationSec = ticks / mdTimescale;
        }
      }
      if (!width || !height) {
        const stsd = findMp4Box(buf, stbl.dataStart, stbl.end, 'stsd');
        if (stsd && stsd.end - stsd.dataStart >= 40) {
          const entryStart = stsd.dataStart + 8;
          width = ((buf[entryStart + 32] << 8) | buf[entryStart + 33]) >>> 0;
          height = ((buf[entryStart + 34] << 8) | buf[entryStart + 35]) >>> 0;
        }
      }
    }
    break;
  }

  const mvhdDurationSec = mvhdDuration / timescale;
  const durationSec = mvhdDurationSec > 0 ? mvhdDurationSec : (sttsDurationSec || mdhdDurationSec);
  const durationMs = Math.round(durationSec * 1000);
  if (!(width > 0 && height > 0)) return fail('MP4 missing video track dimensions');
  if (!(durationMs > 0)) return fail('MP4 duration is zero');
  const fps = frameCount > 0 && durationSec > 0
    ? Math.round((frameCount / durationSec) * 100) / 100
    : 0;
  return {
    ok: true,
    container: 'mp4',
    width,
    height,
    durationMs,
    frameCount,
    timescale,
    fps,
  };
}

function readEbmlVint(buf, off, end, keepMarker = false) {
  if (off >= end) return null;
  const first = buf[off];
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || off + len > end) return null;
  let value = keepMarker ? first : (first & (mask - 1));
  let unknown = !keepMarker && (first & (mask - 1)) === (mask - 1);
  for (let i = 1; i < len; i += 1) {
    value = value * 256 + buf[off + i];
    if (buf[off + i] !== 0xff) unknown = false;
  }
  return { value, len, unknown: !keepMarker && unknown };
}

function readEbmlUint(buf, start, size) {
  let v = 0;
  for (let i = 0; i < size; i += 1) v = v * 256 + buf[start + i];
  return v;
}

function readEbmlFloat(buf, start, size) {
  if (size === 4) return readF32BE(buf, start);
  if (size === 8) return readF64BE(buf, start);
  return 0;
}

function parseEbmlChildren(buf, start, end) {
  const out = [];
  let off = start;
  while (off < end) {
    const id = readEbmlVint(buf, off, end, true);
    if (!id) break;
    off += id.len;
    const size = readEbmlVint(buf, off, end, false);
    if (!size) break;
    off += size.len;
    const dataEnd = size.unknown ? end : Math.min(end, off + size.value);
    out.push({ id: id.value, start: off, size: dataEnd - off, end: dataEnd, unknown: size.unknown });
    if (size.unknown) break;
    off = dataEnd;
  }
  return out;
}

function parseWebmContainer(buf) {
  const fail = (message) => ({ ok: false, code: 'INVALID_CONTAINER', container: 'webm', message });
  if (buf.length < 16) return fail('WebM buffer too short');
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return fail('WebM missing EBML header');
  }
  const top = parseEbmlChildren(buf, 0, buf.length);
  const seg = top.find((el) => el.id === 0x18538067);
  if (!seg) return fail('WebM missing Segment element');

  let timecodeScaleNs = 1000000;
  let rawDuration = 0;
  let width = 0;
  let height = 0;
  let defaultDurationNs = 0;
  let frameCount = 0;

  const segKids = parseEbmlChildren(buf, seg.start, seg.end);
  for (const el of segKids) {
    if (el.id === 0x1549a966) {
      for (const infoEl of parseEbmlChildren(buf, el.start, el.end)) {
        if (infoEl.id === 0x2ad7b1) timecodeScaleNs = readEbmlUint(buf, infoEl.start, infoEl.size);
        if (infoEl.id === 0x4489) rawDuration = readEbmlFloat(buf, infoEl.start, infoEl.size);
      }
    } else if (el.id === 0x1654ae6b) {
      for (const trk of parseEbmlChildren(buf, el.start, el.end)) {
        if (trk.id !== 0xae) continue;
        let trackType = 0;
        let trkDefDur = 0;
        let pw = 0;
        let ph = 0;
        for (const f of parseEbmlChildren(buf, trk.start, trk.end)) {
          if (f.id === 0x83) trackType = readEbmlUint(buf, f.start, f.size);
          if (f.id === 0x23e383) trkDefDur = readEbmlUint(buf, f.start, f.size);
          if (f.id === 0xe0) {
            for (const v of parseEbmlChildren(buf, f.start, f.end)) {
              if (v.id === 0xb0) pw = readEbmlUint(buf, v.start, v.size);
              if (v.id === 0xba) ph = readEbmlUint(buf, v.start, v.size);
            }
          }
        }
        if (trackType === 1 || (!width && pw > 0 && ph > 0)) {
          width = pw;
          height = ph;
          defaultDurationNs = trkDefDur;
        }
      }
    } else if (el.id === 0x1f43b675) {
      for (const cl of parseEbmlChildren(buf, el.start, el.end)) {
        if (cl.id === 0xa3) frameCount += 1;
        else if (cl.id === 0xa0) {
          for (const bg of parseEbmlChildren(buf, cl.start, cl.end)) {
            if (bg.id === 0xa1) frameCount += 1;
          }
        }
      }
    }
  }

  if (!(width > 0 && height > 0)) return fail('WebM missing video track dimensions');
  let durationMs = rawDuration > 0 && timecodeScaleNs > 0
    ? Math.round((rawDuration * timecodeScaleNs) / 1e6)
    : 0;
  if (!durationMs && frameCount > 0 && defaultDurationNs > 0) {
    durationMs = Math.round((frameCount * defaultDurationNs) / 1e6);
  }
  if (!(durationMs > 0)) return fail('WebM duration is zero');
  if (!frameCount && defaultDurationNs > 0) {
    frameCount = Math.round((durationMs * 1e6) / defaultDurationNs);
  }
  const fps = defaultDurationNs > 0
    ? Math.round((1e9 / defaultDurationNs) * 100) / 100
    : (frameCount > 0 ? Math.round((frameCount / (durationMs / 1000)) * 100) / 100 : 0);

  return {
    ok: true,
    container: 'webm',
    width,
    height,
    durationMs,
    frameCount,
    fps,
  };
}

export function parseVideoContainer(input) {
  const buf = toBytes(input);
  if (!buf || buf.length < 12) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: 'Input bytes missing or too short',
    };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return parseWebmContainer(buf);
  }
  const boxType = readAscii(buf, 4, 4);
  if (boxType === 'ftyp') {
    return parseMp4Container(buf);
  }
  return {
    ok: false,
    code: 'INVALID_CONTAINER',
    message: 'Unrecognized container signature (expected mp4 ftyp or webm EBML)',
  };
}

function hashPlanKey(str) {
  let h1 = 2166136261 >>> 0;
  let h2 = 3735928559 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ ch, 2246822507) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function extractSourceBoard(opts) {
  if (isPlain(opts?.board) && Array.isArray(opts.board.shots)) {
    return opts.board;
  }
  const sd = opts?.sceneData;
  if (isPlain(sd) && isPlain(sd.manifest)) {
    const m = sd.manifest;
    if (Array.isArray(m.shots) && m.shots.length > 0) {
      return {
        style: m.style || 'film',
        shots: m.shots.map((s, i) => ({
          id: String(s?.id ?? `shot-${i + 1}`),
          text: String(s?.text ?? s?.caption ?? ''),
          caption: String(s?.caption ?? s?.text ?? ''),
          speaker: String(s?.speaker ?? ''),
          duration: Number(s?.duration) || 0,
        })),
        resumed: [],
      };
    }
    if (m.mode === 'timeline' && Array.isArray(m.clips) && m.clips.length > 0) {
      const subClips = m.clips.filter((c) => isPlain(c) && (c.kind === 'subtitle' || c.text));
      const base = subClips.length ? subClips : m.clips.filter((c) => isPlain(c));
      return {
        style: m.style || 'film',
        shots: base.map((c, i) => ({
          id: String(c?.id ?? `clip-${i + 1}`),
          text: String(c?.text ?? ''),
          caption: String(c?.text ?? ''),
          speaker: String(c?.speaker ?? ''),
          duration: Number(c?.duration) || 0,
        })),
        resumed: [],
      };
    }
  }
  return null;
}

function computeTimelineStats(board) {
  const sampled = sampleBoard(board, 0);
  if (sampled.duration > 0) {
    return { durationSec: sampled.duration, shotCount: board.shots.length };
  }
  let total = 0;
  for (const s of board.shots) {
    const d = Number(s?.duration);
    if (!Number.isFinite(d) || d <= 0) return { durationSec: 0, shotCount: board.shots.length };
    total += d;
  }
  return { durationSec: total, shotCount: board.shots.length };
}

function makePlanId(plan) {
  const sig = JSON.stringify({
    container: plan.container,
    fps: plan.fps,
    width: plan.width,
    height: plan.height,
    frameCount: plan.frameCount,
    durationMs: plan.durationMs,
    shotCount: plan.shotCount,
    title: plan.title,
  });
  return `vexp_${hashPlanKey(sig)}`;
}

function sanitizeFilename(title, container) {
  const raw = String(title || 'video-export')
    .trim()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${raw || 'video-export'}.${container}`;
}

export function planVideoExport(state, opts = {}) {
  const container = typeof opts?.container === 'string' ? opts.container.trim().toLowerCase() : 'mp4';
  if (!VIDEO_CONTAINERS.includes(container)) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: `Unsupported container: ${String(opts?.container)} (expected mp4 or webm)`,
    };
  }
  const fps = opts?.fps === undefined ? VIDEO_DEFAULT_FPS : Number(opts.fps);
  if (!Number.isInteger(fps) || fps < MIN_FPS || fps > MAX_FPS) {
    return {
      ok: false,
      code: 'INVALID_VIDEO_EXPORT',
      message: `fps must be an integer in ${MIN_FPS}..${MAX_FPS}, got ${String(opts?.fps)}`,
    };
  }
  const width = opts?.width === undefined ? VIDEO_DEFAULT_WIDTH : Number(opts.width);
  const height = opts?.height === undefined ? VIDEO_DEFAULT_HEIGHT : Number(opts.height);
  const validDim = (n) => Number.isInteger(n) && n >= MIN_DIM && n <= MAX_DIM && n % 16 === 0;
  if (!validDim(width) || !validDim(height)) {
    return {
      ok: false,
      code: 'INVALID_VIDEO_EXPORT',
      message: `width/height must be multiples of 16 in ${MIN_DIM}..${MAX_DIM}, got ${width}x${height}`,
    };
  }
  const board = extractSourceBoard(opts);
  if (!board || !Array.isArray(board.shots) || board.shots.length === 0) {
    return {
      ok: false,
      code: 'INVALID_VIDEO_EXPORT',
      message: 'Export requires a board or sceneData with at least one shot',
    };
  }
  const { durationSec, shotCount } = computeTimelineStats(board);
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > MAX_DURATION_SEC) {
    return {
      ok: false,
      code: 'INVALID_VIDEO_EXPORT',
      message: `Invalid timeline duration: ${String(durationSec)}s`,
    };
  }
  const frameCount = Math.max(1, Math.round(durationSec * fps));
  const durationMs = Math.round((frameCount / fps) * 1000);
  const title = typeof opts?.title === 'string' && opts.title.trim()
    ? opts.title.trim().slice(0, 80)
    : 'p1-video-export';
  const studioRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const plan = {
    schema: VIDEO_EXPORT_PLAN_SCHEMA,
    container,
    mime: VIDEO_CONTAINER_MIME[container],
    fps,
    width,
    height,
    shotCount,
    frameCount,
    durationMs,
    durationSec: Math.round((durationMs / 1000) * 1000) / 1000,
    title,
    filename: sanitizeFilename(title, container),
    codec: container === 'mp4' ? 'vp09.00.10.08' : 'vp09.00.10.08',
    muxerCodec: container === 'mp4' ? 'vp9' : 'V_VP9',
    studioRev,
  };
  const planId = makePlanId(plan);
  return {
    ok: true,
    planId,
    plan: { ...plan, planId },
  };
}

function resolvePlanAndOptions(state, planOrOpts) {
  if (isPlain(planOrOpts) && isPlain(planOrOpts.plan) && planOrOpts.ok === true) {
    return { ok: true, planId: planOrOpts.planId || planOrOpts.plan.planId, plan: planOrOpts.plan };
  }
  if (
    isPlain(planOrOpts)
    && planOrOpts.schema === VIDEO_EXPORT_PLAN_SCHEMA
    && VIDEO_CONTAINERS.includes(planOrOpts.container)
    && Number.isInteger(planOrOpts.frameCount)
    && Number.isInteger(planOrOpts.durationMs)
  ) {
    const planId = planOrOpts.planId || makePlanId(planOrOpts);
    return { ok: true, planId, plan: { ...planOrOpts, planId } };
  }
  return planVideoExport(state, planOrOpts);
}

export function applyVideoExport(state, planOrOpts, payload, opts = {}) {
  const resolved = resolvePlanAndOptions(state, planOrOpts);
  if (!resolved.ok) return resolved;
  const { planId, plan } = resolved;
  const commandId = typeof opts?.commandId === 'string' && opts.commandId.trim()
    ? opts.commandId.trim()
    : (typeof planOrOpts?.commandId === 'string' && planOrOpts.commandId.trim()
      ? planOrOpts.commandId.trim()
      : `${planId}:cmd`);

  const receipts = isPlain(state?.videoExports) ? state.videoExports : null;
  if (receipts && Object.hasOwn(receipts, commandId)) {
    return {
      ok: true,
      replayed: true,
      state,
      receipt: structuredClone(receipts[commandId]),
    };
  }

  const bytes = toBytes(payload);
  if (!bytes || bytes.length === 0) {
    return {
      ok: false,
      code: 'INVALID_CONTAINER',
      message: 'Video export payload is empty',
    };
  }
  const parsed = parseVideoContainer(bytes);
  if (!parsed.ok) return parsed;
  if (parsed.container !== plan.container) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      message: `Container mismatch: expected ${plan.container}, got ${parsed.container}`,
    };
  }
  if (parsed.width !== plan.width || parsed.height !== plan.height) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      message: `Dimension mismatch: expected ${plan.width}x${plan.height}, got ${parsed.width}x${parsed.height}`,
    };
  }
  const frameToleranceMs = Math.ceil(1000 / plan.fps) + 5;
  const durationDiffMs = Math.abs(parsed.durationMs - plan.durationMs);
  if (durationDiffMs > frameToleranceMs) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      message: `Duration mismatch: expected ${plan.durationMs}ms, got ${parsed.durationMs}ms (diff ${durationDiffMs}ms)`,
    };
  }
  if (parsed.frameCount > 0 && Math.abs(parsed.frameCount - plan.frameCount) > 1) {
    const diff = parsed.frameCount - plan.frameCount;
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      message: `Frame count mismatch: expected ${plan.frameCount}, got ${parsed.frameCount} (diff ${diff})`,
    };
  }

  const receipt = {
    schema: VIDEO_EXPORT_RECEIPT_SCHEMA,
    action: 'export_video',
    planId,
    commandId,
    studioRev: Number.isInteger(state?.studioRev) ? state.studioRev : 0,
    artifact: {
      kind: 'video',
      container: plan.container,
      filename: plan.filename,
      mime: plan.mime,
      bytes: bytes.byteLength,
      width: parsed.width,
      height: parsed.height,
      fps: plan.fps,
      frameCount: parsed.frameCount || plan.frameCount,
      durationMs: parsed.durationMs,
    },
  };

  const nextExports = { ...(receipts || {}) };
  nextExports[commandId] = structuredClone(receipt);
  const keys = Object.keys(nextExports);
  if (keys.length > MAX_RECEIPT_HISTORY) {
    for (const k of keys.slice(0, keys.length - MAX_RECEIPT_HISTORY)) {
      delete nextExports[k];
    }
  }
  const nextState = isPlain(state)
    ? { ...structuredClone(state), videoExports: nextExports }
    : { videoExports: nextExports };

  return {
    ok: true,
    replayed: false,
    state: nextState,
    receipt,
  };
}
