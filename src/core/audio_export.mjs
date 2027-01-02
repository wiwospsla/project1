/**
 * Audio & subtitle export helpers for director timelines.
 * Pure, deterministic, zero IO (no fs/sqlite/globals/clock/random).
 *
 * Reuses:
 *   - film_export.mjs: buildWebVttFromManifest (same timestamp & escaping rules)
 *   - direction.mjs: DIRECTOR_TIMELINE_SCHEMA, hasEditableTimeline, timelineDuration
 *   - backup_pack.mjs: optional entries/subtitles.vtt and entries/audio/<name>
 */

import {
  buildWebVttFromManifest,
} from './film_export.mjs';
import {
  DIRECTOR_TIMELINE_SCHEMA,
  hasEditableTimeline,
  timelineDuration,
} from './direction.mjs';

export const AUDIO_EXPORT_SUBTITLE_ENTRY = 'entries/subtitles.vtt';
export const AUDIO_EXPORT_AUDIO_PREFIX = 'entries/audio/';
const textEncoder = new TextEncoder();

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function roundSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.max(0, n) * 1000) / 1000;
}

function extractTimeline(source) {
  if (!isRecord(source)) return null;
  if (hasEditableTimeline(source)) return source.timeline;
  if (source.schema === DIRECTOR_TIMELINE_SCHEMA && Array.isArray(source.tracks) && Array.isArray(source.clips)) {
    return source;
  }
  if (Array.isArray(source.tracks) && Array.isArray(source.clips)) {
    return source;
  }
  return null;
}

function clipDurationFromFields(clip) {
  const explicitDur = Number(clip?.duration);
  const inPt = Number(clip?.inPoint);
  const outPt = Number(clip?.outPoint);
  if (Number.isFinite(inPt) && Number.isFinite(outPt) && outPt > inPt && inPt >= 0) {
    const ranged = outPt - inPt;
    if (Number.isFinite(explicitDur) && explicitDur > 0) {
      return roundSec(Math.min(explicitDur, ranged));
    }
    return roundSec(ranged);
  }
  return Number.isFinite(explicitDur) && explicitDur > 0 ? roundSec(explicitDur) : 0;
}

function trackKindMap(timeline) {
  const map = new Map();
  if (!timeline || !Array.isArray(timeline.tracks)) return map;
  for (const t of timeline.tracks) {
    if (t && typeof t.id === 'string') map.set(t.id, t.kind || 'subtitle');
  }
  return map;
}

/**
 * Compute effective timeline duration (seconds) reflecting clip trims
 * (duration / inPoint / outPoint) rather than any cached/stale duration field.
 */
export function effectiveTimelineDuration(timeline) {
  const tl = extractTimeline(timeline);
  if (!tl || !Array.isArray(tl.clips) || !tl.clips.length) return 0;
  let maxEnd = 0;
  for (const c of tl.clips) {
    if (!isRecord(c)) continue;
    const start = roundSec(c.start);
    const dur = clipDurationFromFields(c);
    if (dur <= 0) continue;
    const end = roundSec(start + dur);
    if (end > maxEnd) maxEnd = end;
  }
  return maxEnd > 0 ? maxEnd : timelineDuration(tl);
}

/**
 * Resolve all audio-track clips from a director timeline into normalized export entries.
 * Compatible with legacy clips lacking fadeIn/fadeOut/inPoint/outPoint.
 */
export function resolveAudioClips(timeline) {
  const tl = extractTimeline(timeline);
  if (!tl || !Array.isArray(tl.clips)) return [];
  const kindByTrack = trackKindMap(tl);
  const out = [];
  for (const c of tl.clips) {
    if (!isRecord(c)) continue;
    const kind = c.kind || kindByTrack.get(c.trackId) || '';
    if (kind !== 'audio') continue;
    const start = roundSec(c.start);
    const inPoint = Number.isFinite(Number(c.inPoint)) && Number(c.inPoint) >= 0
      ? roundSec(c.inPoint)
      : roundSec(c.sourceOffset);
    const duration = clipDurationFromFields(c);
    const outPoint = Number.isFinite(Number(c.outPoint)) && Number(c.outPoint) > inPoint
      ? roundSec(Math.min(Number(c.outPoint), inPoint + duration))
      : roundSec(inPoint + duration);
    const maxFade = Math.max(0, duration);
    const fadeIn = Math.min(maxFade, roundSec(c.fadeIn));
    const fadeOut = Math.min(maxFade, roundSec(c.fadeOut));
    const assetId = typeof c.assetRef === 'string' ? c.assetRef : (typeof c.assetId === 'string' ? c.assetId : '');
    const url = typeof c.url === 'string' ? c.url : '';
    const entry = {
      id: String(c.id || ''),
      trackId: String(c.trackId || ''),
      start,
      duration,
      inPoint,
      outPoint,
      fadeIn,
      fadeOut,
      assetId,
      url,
    };
    out.push(entry);
  }
  out.sort((a, b) => (a.start - b.start) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

function buildManifestAdapter(source) {
  if (!isRecord(source)) return null;
  const tl = extractTimeline(source);
  if (tl) {
    const kindByTrack = trackKindMap(tl);
    const clips = tl.clips.map((c) => {
      const kind = c.kind || kindByTrack.get(c.trackId) || 'subtitle';
      return {
        id: String(c.id || ''),
        trackId: String(c.trackId || ''),
        kind,
        start: roundSec(c.start),
        duration: clipDurationFromFields(c),
        speaker: typeof c.speaker === 'string' ? c.speaker : '',
        text: typeof c.text === 'string' ? c.text : '',
      };
    });
    return {
      mode: 'timeline',
      titleDuration: Number(source.titleDuration) || 0,
      duration: effectiveTimelineDuration(tl),
      clips,
    };
  }
  if (Array.isArray(source.shots)) {
    let cursor = 0;
    const shots = source.shots.map((s) => {
      const dur = Number(s?.duration) > 0 ? roundSec(s.duration) : 0;
      const end = Number.isFinite(Number(s?.end)) && Number(s.end) > 0
        ? roundSec(s.end)
        : roundSec(cursor + dur);
      cursor = end;
      return {
        speaker: typeof s?.speaker === 'string' ? s.speaker : '',
        caption: typeof s?.caption === 'string' ? s.caption : (typeof s?.text === 'string' ? s.text : ''),
        duration: dur,
        end,
      };
    });
    return {
      mode: 'shots',
      titleDuration: Number(source.titleDuration) || 0,
      shots,
    };
  }
  return source;
}

/**
 * Build a valid WebVTT subtitle document from a board, timeline, or public film manifest.
 * Always delegates to film_export.buildWebVttFromManifest (single timestamp formatter & escaper).
 */
export function buildVttFromBoardOrTimeline(source, opts = {}) {
  const { offsetByTitleCard = false } = opts;
  const manifest = buildManifestAdapter(source);
  if (!manifest) return 'WEBVTT\n';
  return buildWebVttFromManifest(manifest, { offsetByTitleCard });
}

/**
 * Build a pure audio+subtitle export plan from a director timeline or board.
 * Returns { clips, totalDurationMs, vttText }.
 */
export function buildAudioPlan(timeline, opts = {}) {
  const clips = resolveAudioClips(timeline);
  const totalSec = effectiveTimelineDuration(timeline);
  const totalDurationMs = Math.max(0, Math.round(totalSec * 1000));
  const vttText = buildVttFromBoardOrTimeline(timeline, opts);
  return { clips, totalDurationMs, vttText };
}

/**
 * Sanitize an audio filename for use inside entries/audio/<name>.
 */
export function sanitizeAudioEntryName(rawName, fallbackExt = 'wav') {
  const cleaned = String(rawName ?? '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 64);
  if (!cleaned) return `track.${fallbackExt}`;
  if (/\.(wav|mp3|ogg|m4a|aac|flac|opus)$/i.test(cleaned)) return cleaned;
  return `${cleaned}.${fallbackExt}`;
}

/**
 * Build optional audio+subtitle pack entries compatible with backup_pack.mjs public_work allowlist.
 * Returns [] if neither subtitles nor audio bytes are supplied (preserves legacy pack layout).
 */
export function buildOptionalMediaPackEntries({ vttText = '', audioFiles = [] } = {}) {
  const res = [];
  if (typeof vttText === 'string' && vttText.startsWith('WEBVTT')) {
    res.push({ path: 'subtitles.vtt', content: vttText, bytes: textEncoder.encode(vttText) });
  }
  const usedNames = new Set();
  for (const item of Array.isArray(audioFiles) ? audioFiles : []) {
    if (!item || typeof item !== 'object') continue;
    const base = sanitizeAudioEntryName(item.name || item.filename || 'track.wav');
    let name = base;
    let seq = 2;
    while (usedNames.has(name)) {
      const dot = base.lastIndexOf('.');
      name = dot > 0 ? `${base.slice(0, dot)}_${seq}${base.slice(dot)}` : `${base}_${seq}`;
      seq += 1;
    }
    usedNames.add(name);
    if (item.bytes !== undefined) {
      res.push({ path: `audio/${name}`, bytes: item.bytes });
    } else if (typeof item.dataBase64 === 'string') {
      res.push({ path: `audio/${name}`, dataBase64: item.dataBase64 });
    }
  }
  return res;
}
