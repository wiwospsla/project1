// src/core/nle_timeline.mjs - Standalone Non-Linear Editing (NLE) timeline engine with real editing operations.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Only import: ./keyframe_engine.mjs (pure easing/lerp, no further imports, so no cycles).
// Units: ticks are timeline time. A clip plays source material from inPoint at `speed`, for `duration` timeline ticks.
// Keyframe ticks are CLIP-LOCAL (0..duration), so sliding or rippling a clip never rewrites its keyframes.
// Contract adapter: cube.timelinePlacements stay pure placements; NLE-only data rides in cube.nleMeta[clipId].

import { EASINGS, lerp } from './keyframe_engine.mjs';

export const NLE_TRANSITIONS = Object.freeze(['cut', 'fade', 'dissolve', 'wipe', 'slide']);
const REF_KINDS = Object.freeze(['bundle', 'iceberg', 'composite', 'art']);
const NLE_KEYS = Object.freeze(['label', 'inPoint', 'transitionIn', 'transitionOut', 'speed', 'keyframes', 'inner']);
const EPS = 1e-6;
const MIN_DURATION = 0.1;

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const r3 = (v) => Math.round(v * 1000) / 1000;
const isNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
const safeId = (s) => String(s).replace(/[^a-z0-9_]/gi, '_');
const fail = (proj, code, extra = {}) => ({ ok: false, code, proj, ...extra });
const isProj = (p) => Boolean(p) && p.schema === 'p1.nle_project.v1' && Array.isArray(p.clips) && Array.isArray(p.tracks);

const inPointOf = (c) => (isNum(c.inPoint) ? Number(c.inPoint) : 0);
const speedOf = (c) => (isNum(c.speed) ? Number(c.speed) : 1);
const laneOf = (c) => (isNum(c.lane) ? Number(c.lane) : 0);
const endOf = (c) => r3(c.startTick + c.duration);

const DEFAULT_TRACKS = Object.freeze([
  { id: 'trk_visual', label: '画面与过场', order: 0 },
  { id: 'trk_event', label: '事件与段落', order: 1 },
  { id: 'trk_cast', label: '人物与物件', order: 2 },
]);

export function createNleProject({ title = '未命名时间线', fps = 24, tracks } = {}) {
  const f = Number(fps);
  const list = Array.isArray(tracks) && tracks.length ? tracks : DEFAULT_TRACKS;
  const seen = new Set();
  const norm = [];
  for (const t of list) {
    const id = safeId(typeof t === 'string' ? t : (t?.id || ''));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    norm.push({ id, label: String((typeof t === 'object' && t?.label) || id).slice(0, 48), order: norm.length });
  }
  return {
    schema: 'p1.nle_project.v1',
    title: String(title).slice(0, 80),
    fps: Number.isFinite(f) && f > 0 ? f : 24,
    tracks: norm,
    clips: [],
    nextSeq: 1,
  };
}

function allIds(clips, out = new Set()) {
  for (const c of clips) {
    out.add(c.id);
    if (Array.isArray(c.inner)) allIds(c.inner, out);
  }
  return out;
}

function allocId(proj, prefix) {
  const used = allIds(proj.clips);
  let seq = Math.max(1, Math.trunc(Number(proj.nextSeq) || 1));
  while (used.has(`${prefix}_${seq}`)) seq += 1;
  return { id: `${prefix}_${seq}`, nextSeq: seq + 1 };
}

function buildClip(proj, spec = {}) {
  const refId = String(spec.refId || '').trim();
  if (!refId) return fail(proj, 'EMPTY_REF_ID');
  const refKind = spec.refKind === undefined ? 'bundle' : spec.refKind;
  if (!REF_KINDS.includes(refKind)) return fail(proj, 'BAD_REF_KIND');
  const trackId = spec.trackId === undefined ? proj.tracks[0]?.id : String(spec.trackId);
  if (!proj.tracks.some((t) => t.id === trackId)) return fail(proj, 'UNKNOWN_TRACK');
  if (!isNum(spec.duration) || Number(spec.duration) < MIN_DURATION) return fail(proj, 'BAD_DURATION');
  if (spec.startTick !== undefined && (!isNum(spec.startTick) || Number(spec.startTick) < 0)) return fail(proj, 'BAD_START');
  if (spec.inPoint !== undefined && (!isNum(spec.inPoint) || Number(spec.inPoint) < 0)) return fail(proj, 'BAD_IN_POINT');
  if (spec.speed !== undefined && (!isNum(spec.speed) || Number(spec.speed) <= 0)) return fail(proj, 'BAD_SPEED');
  const tin = spec.transitionIn === undefined ? 'cut' : spec.transitionIn;
  const tout = spec.transitionOut === undefined ? 'cut' : spec.transitionOut;
  if (!NLE_TRANSITIONS.includes(tin) || !NLE_TRANSITIONS.includes(tout)) return fail(proj, 'BAD_TRANSITION');
  let id;
  let nextSeq = proj.nextSeq;
  if (spec.id) {
    id = safeId(spec.id);
    if (allIds(proj.clips).has(id)) return fail(proj, 'DUPLICATE_ID');
  } else {
    ({ id, nextSeq } = allocId(proj, 'clip'));
  }
  const clip = {
    id,
    refKind,
    refId,
    label: String(spec.label || refId).slice(0, 48),
    trackId,
    startTick: r3(Number(spec.startTick) || 0),
    duration: r3(Number(spec.duration)),
    lane: Math.max(0, Math.trunc(Number(spec.lane) || 0)),
    inPoint: r3(Number(spec.inPoint) || 0),
    transitionIn: tin,
    transitionOut: tout,
    speed: spec.speed === undefined ? 1 : Number(spec.speed),
    keyframes: [],
  };
  return { ok: true, clip, proj: { ...proj, nextSeq } };
}

export function addClip(proj, spec = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const built = buildClip(proj, spec);
  if (!built.ok) return built;
  return { ok: true, id: built.clip.id, clip: built.clip, proj: { ...built.proj, clips: [...proj.clips, built.clip] } };
}

const findClip = (proj, id) => proj.clips.find((c) => c.id === id) || null;
const replaceClips = (proj, clips, nextSeq = proj.nextSeq) => ({ ...proj, clips, nextSeq });

// Keyframe helpers (clip-local ticks, one sorted list per prop).
const byTick = (a, b) => a.tick - b.tick;

function evalList(list, local) {
  if (!list.length) return undefined;
  if (local <= list[0].tick) return list[0].value;
  const last = list[list.length - 1];
  if (local >= last.tick) return last.value;
  let i = 0;
  while (i < list.length - 2 && list[i + 1].tick <= local) i += 1;
  const a = list[i];
  const b = list[i + 1];
  if (typeof a.value !== 'number' || typeof b.value !== 'number') return a.value;
  return lerp(a.value, b.value, (local - a.tick) / Math.max(EPS, b.tick - a.tick), a.easing);
}

function propsOf(keyframes) {
  const map = new Map();
  for (const k of keyframes || []) {
    if (!map.has(k.prop)) map.set(k.prop, []);
    map.get(k.prop).push(k);
  }
  for (const list of map.values()) list.sort(byTick);
  return map;
}

function splitKeyframes(keyframes, d1) {
  const a = [];
  const b = [];
  for (const [prop, list] of [...propsOf(keyframes).entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const v = evalList(list, d1);
    const before = list.filter((k) => k.tick <= d1 + EPS);
    const after = list.filter((k) => k.tick > d1 + EPS);
    a.push(...before.map((k) => ({ ...k })));
    if (after.length && !before.some((k) => Math.abs(k.tick - d1) <= EPS)) {
      a.push({ prop, tick: r3(d1), value: v, easing: before.length ? before[before.length - 1].easing : after[0].easing });
    }
    if (before.length) b.push({ prop, tick: 0, value: v, easing: before[before.length - 1].easing });
    b.push(...after.map((k) => ({ ...k, tick: r3(k.tick - d1) })));
  }
  return { a, b };
}

function splitInternal(proj, clip, atTick) {
  const d1 = r3(atTick - clip.startTick);
  const d2 = r3(clip.duration - d1);
  const { id, nextSeq } = allocId(proj, 'clip');
  const kf = splitKeyframes(clip.keyframes || [], d1);
  const left = { ...clone(clip), duration: d1, keyframes: kf.a };
  const right = {
    ...clone(clip),
    id,
    startTick: r3(atTick),
    duration: d2,
    inPoint: r3(inPointOf(clip) + d1 * speedOf(clip)),
    transitionIn: 'cut',
    keyframes: kf.b,
  };
  left.transitionOut = 'cut';
  right.transitionOut = clip.transitionOut === undefined ? 'cut' : clip.transitionOut;
  return { left, right, nextSeq };
}

export function splitClip(proj, clipId, atTick) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const clip = findClip(proj, clipId);
  if (!clip) return fail(proj, 'UNKNOWN_CLIP');
  if (Array.isArray(clip.inner) && clip.inner.length) return fail(proj, 'COMPOUND_NOT_SPLITTABLE');
  if (!isNum(atTick)) return fail(proj, 'BAD_TICK');
  const at = r3(Number(atTick));
  if (at <= clip.startTick + EPS || at >= endOf(clip) - EPS) return fail(proj, 'SPLIT_OUT_OF_RANGE');
  const { left, right, nextSeq } = splitInternal(proj, clip, at);
  const clips = [];
  for (const c of proj.clips) {
    clips.push(c.id === clipId ? left : c);
    if (c.id === clipId) clips.push(right);
  }
  return { ok: true, leftId: left.id, rightId: right.id, proj: replaceClips(proj, clips, nextSeq) };
}

export function trimClip(proj, clipId, patch = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const clip = findClip(proj, clipId);
  if (!clip) return fail(proj, 'UNKNOWN_CLIP');
  const next = { ...clip };
  if (patch.startTick !== undefined) {
    if (!isNum(patch.startTick) || Number(patch.startTick) < 0) return fail(proj, 'BAD_START');
    next.startTick = r3(Number(patch.startTick));
  }
  if (patch.duration !== undefined) {
    if (!isNum(patch.duration) || Number(patch.duration) < MIN_DURATION) return fail(proj, 'BAD_DURATION');
    next.duration = r3(Number(patch.duration));
  }
  if (patch.inPoint !== undefined) {
    if (!isNum(patch.inPoint) || Number(patch.inPoint) < 0) return fail(proj, 'BAD_IN_POINT');
    next.inPoint = r3(Number(patch.inPoint));
  }
  return { ok: true, clip: next, proj: replaceClips(proj, proj.clips.map((c) => (c.id === clipId ? next : c))) };
}

export function rippleDeleteClip(proj, clipId) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const gone = findClip(proj, clipId);
  if (!gone) return fail(proj, 'UNKNOWN_CLIP');
  const goneEnd = endOf(gone);
  const clips = [];
  for (const c of proj.clips) {
    if (c.id === clipId) continue;
    if (c.trackId === gone.trackId && c.startTick >= goneEnd - EPS) {
      clips.push({ ...c, startTick: Math.max(0, r3(c.startTick - gone.duration)) });
    } else {
      clips.push(c);
    }
  }
  return { ok: true, removed: gone, shifted: gone.duration, proj: replaceClips(proj, clips) };
}

export function rippleInsertClip(proj, spec = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const built = buildClip(proj, spec);
  if (!built.ok) return built;
  const ins = built.clip.startTick;
  const dur = built.clip.duration;
  let work = { ...built.proj, clips: [...proj.clips, built.clip] };
  const clips = [];
  for (const c of proj.clips) {
    if (c.trackId !== built.clip.trackId) {
      clips.push(c);
    } else if (c.startTick >= ins - EPS) {
      clips.push({ ...c, startTick: r3(c.startTick + dur) });
    } else if (endOf(c) > ins + EPS && !(Array.isArray(c.inner) && c.inner.length)) {
      const { left, right, nextSeq } = splitInternal(work, c, ins);
      work = { ...work, nextSeq };
      clips.push(left, { ...right, startTick: r3(right.startTick + dur) });
    } else if (endOf(c) > ins + EPS) {
      clips.push({ ...c, startTick: r3(c.startTick + dur) });
    } else {
      clips.push(c);
    }
  }
  clips.push(built.clip);
  return { ok: true, id: built.clip.id, clip: built.clip, proj: replaceClips(work, clips) };
}

export function addKeyframe(proj, clipId, { prop, tick, value, easing = 'easeInOut' } = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const clip = findClip(proj, clipId);
  if (!clip) return fail(proj, 'UNKNOWN_CLIP');
  const name = String(prop || '').trim();
  if (!name) return fail(proj, 'EMPTY_PROP');
  if (!Object.prototype.hasOwnProperty.call(EASINGS, easing)) return fail(proj, 'BAD_EASING');
  if (!isNum(tick) || Number(tick) < 0 || Number(tick) > clip.duration + EPS) return fail(proj, 'KEYFRAME_OUT_OF_RANGE');
  const t = r3(Number(tick));
  const rest = (clip.keyframes || []).filter((k) => !(k.prop === name && Math.abs(k.tick - t) <= EPS));
  const keyframes = [...rest, { prop: name, tick: t, value, easing }]
    .sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : a.tick - b.tick));
  const next = { ...clip, keyframes };
  return { ok: true, clip: next, proj: replaceClips(proj, proj.clips.map((c) => (c.id === clipId ? next : c))) };
}

// atTick is an absolute timeline tick; it is converted to clip-local time and clamped to the clip.
export function evaluateClipProps(proj, clipId, atTick) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const clip = findClip(proj, clipId);
  if (!clip) return fail(proj, 'UNKNOWN_CLIP');
  const local = Math.max(0, Math.min(clip.duration, (Number(atTick) || 0) - clip.startTick));
  const props = {};
  for (const [name, list] of [...propsOf(clip.keyframes).entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    props[name] = evalList(list, local);
  }
  return { ok: true, clipId, atTick: Number(atTick) || 0, localTick: r3(local), props };
}

export function detectOverlaps(proj) {
  if (!isProj(proj)) return [];
  const out = [];
  const groups = new Map();
  for (const c of proj.clips) {
    const key = `${c.trackId}\u0000${laneOf(c)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const key of [...groups.keys()].sort()) {
    const list = groups.get(key).slice().sort((a, b) => a.startTick - b.startTick || (a.id < b.id ? -1 : 1));
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        if (b.startTick >= endOf(a) - EPS) break;
        out.push({
          trackId: a.trackId,
          lane: laneOf(a),
          a: a.id,
          b: b.id,
          overlapStart: b.startTick,
          overlapEnd: Math.min(endOf(a), endOf(b)),
        });
      }
    }
  }
  return out;
}

export function nestSelection(proj, clipIds, { label, trackId = 'trk_event' } = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  const ids = [...new Set(Array.isArray(clipIds) ? clipIds.map(String) : [])];
  if (!ids.length) return fail(proj, 'EMPTY_SELECTION');
  const picked = ids.map((id) => findClip(proj, id));
  if (picked.some((c) => !c)) return fail(proj, 'UNKNOWN_CLIP');
  if (!proj.tracks.some((t) => t.id === trackId)) return fail(proj, 'UNKNOWN_TRACK');
  const start = Math.min(...picked.map((c) => c.startTick));
  const end = Math.max(...picked.map((c) => endOf(c)));
  const { id, nextSeq } = allocId(proj, 'seq');
  const inner = picked
    .slice()
    .sort((a, b) => a.startTick - b.startTick || (a.id < b.id ? -1 : 1))
    .map((c) => ({ ...clone(c), startTick: r3(c.startTick - start) }));
  const compound = {
    id,
    refKind: 'composite',
    refId: id,
    label: String(label || `嵌套序列 ${id}`).slice(0, 48),
    trackId,
    startTick: r3(start),
    duration: r3(end - start),
    lane: 0,
    inPoint: 0,
    transitionIn: 'cut',
    transitionOut: 'cut',
    speed: 1,
    keyframes: [],
    inner,
  };
  const pickedSet = new Set(ids);
  const clips = proj.clips.filter((c) => !pickedSet.has(c.id));
  clips.push(compound);
  return { ok: true, id, clip: compound, proj: replaceClips(proj, clips, nextSeq) };
}

function flatten(proj, clips, offset, parentLabel, out) {
  for (const c of clips) {
    const start = r3(offset + c.startTick);
    if (Array.isArray(c.inner) && c.inner.length) {
      flatten(proj, c.inner, start, c.label || c.id, out);
      continue;
    }
    const track = proj.tracks.find((t) => t.id === c.trackId);
    out.push({
      clipId: c.id,
      label: c.label || c.refId,
      refKind: c.refKind,
      refId: c.refId,
      trackId: c.trackId,
      trackLabel: track?.label || c.trackId,
      trackOrder: track?.order ?? 999,
      startTick: start,
      endTick: r3(start + c.duration),
      startSec: Math.round((start / proj.fps) * 100) / 100,
      endSec: Math.round(((start + c.duration) / proj.fps) * 100) / 100,
      inPoint: inPointOf(c),
      speed: speedOf(c),
      transitionIn: c.transitionIn || 'cut',
      transitionOut: c.transitionOut || 'cut',
      keyframeCount: (c.keyframes || []).length,
      sequence: parentLabel,
    });
  }
  return out;
}

export function exportShootingScript(proj, { format = 'json' } = {}) {
  if (!isProj(proj)) return fail(proj, 'BAD_PROJECT');
  if (format !== 'json' && format !== 'markdown') return fail(proj, 'BAD_FORMAT');
  const shots = flatten(proj, proj.clips, 0, null, [])
    .sort((a, b) => a.startTick - b.startTick || a.trackOrder - b.trackOrder || (a.clipId < b.clipId ? -1 : 1))
    .map((s, i) => {
      const { trackOrder, ...rest } = s;
      return { shot: i + 1, ...rest };
    });
  const totalTicks = shots.reduce((m, s) => Math.max(m, s.endTick), 0);
  const data = {
    title: proj.title,
    fps: proj.fps,
    shotCount: shots.length,
    totalTicks,
    totalSeconds: Math.round((totalTicks / proj.fps) * 100) / 100,
    shots,
  };
  if (format === 'json') return { ok: true, format, data, text: JSON.stringify(data, null, 2) };
  const lines = [
    `# ${proj.title}`,
    '',
    `fps ${proj.fps}，共 ${data.shotCount} 个镜头，总长 ${totalTicks} 刻度（约 ${data.totalSeconds} 秒）`,
    '',
    '| # | 起止刻度 | 秒 | 轨道 | 内容 | 引用 | 入点 | 速度 | 转场 | 关键帧 |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of shots) {
    const where = s.sequence ? `${s.label}（${s.sequence}）` : s.label;
    lines.push(`| ${s.shot} | ${s.startTick}-${s.endTick} | ${s.startSec}-${s.endSec} | ${s.trackLabel} | ${where} `
      + `| ${s.refKind}:${s.refId} | ${s.inPoint} | ${s.speed}x | ${s.transitionIn}/${s.transitionOut} | ${s.keyframeCount} |`);
  }
  return { ok: true, format, data, text: lines.join('\n') };
}

function cubeLabelOf(cube, id) {
  return cube?.facetBundles?.[id]?.label || cube?.icebergNodes?.[id]?.label || cube?.composites?.[id]?.label || id;
}

// Contract adapter. Placements stay pure; NLE-only fields live in cube.nleMeta keyed by clip id.
export function fromCubeTimeline(cube) {
  const meta = cube?.nleMeta && typeof cube.nleMeta === 'object' ? cube.nleMeta : {};
  const labelOf = (id) => cubeLabelOf(cube, id);
  const clips = (cube?.timelinePlacements || []).map((p) => {
    const m = clone(meta[p.id] || {});
    const label = m.label || labelOf(p.refId);
    return { ...clone(p), ...m, label };
  });
  const tracks = Array.isArray(cube?.timelineTracks) && cube.timelineTracks.length
    ? clone(cube.timelineTracks)
    : clone(DEFAULT_TRACKS);
  return {
    schema: 'p1.nle_project.v1',
    title: String(cube?.title || '立方体时间线').slice(0, 80),
    fps: 24,
    tracks,
    clips,
    nextSeq: Math.max(1, Math.trunc(Number(cube?.nextSeq) || 1)),
  };
}

export function toCubeTimeline(proj, cube) {
  if (!isProj(proj)) return { ok: false, code: 'BAD_PROJECT', cube };
  const base = cube || {};
  const placements = [];
  const meta = {};
  for (const c of proj.clips) {
    const placement = {};
    const extra = {};
    for (const [k, v] of Object.entries(clone(c))) {
      if (k === 'label' && v === cubeLabelOf(base, c.refId)) continue;
      if (NLE_KEYS.includes(k)) extra[k] = v;
      else placement[k] = v;
    }
    placements.push(placement);
    if (Object.keys(extra).length) meta[c.id] = extra;
  }
  const next = {
    ...base,
    timelineTracks: clone(proj.tracks),
    timelinePlacements: placements,
    nextSeq: Math.max(Math.trunc(Number(base.nextSeq) || 1), proj.nextSeq),
  };
  if (Object.keys(meta).length || base.nleMeta) next.nleMeta = meta;
  return { ok: true, cube: next };
}
