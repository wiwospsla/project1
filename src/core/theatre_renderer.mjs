// Node-only Theatre.js (@theatre/core@0.7.2, Apache-2.0) renderer adapter.
// Pure calculation + offline HTML string generation; zero IO, zero clock, zero randomness.
// @theatre/studio (AGPL-3.0-only) is strictly excluded.
// Line width <= 140 columns.

import theatre from './vendor/theatre/node_modules/@theatre/core/dist/index.js';
import { sanitizeExportFilename } from './film_export.mjs';
import { registerOutputRenderer } from './renderer_outputs.mjs';

export const THEATRE_RENDERER_ID = 'theatre';
export const THEATRE_ENGINE = Object.freeze({
  name: '@theatre/core',
  version: '0.7.2',
  license: 'Apache-2.0',
  studioExcluded: true,
});

const THEATRE_EASE_HANDLES = Object.freeze([0.25, 0.85, 0.35, 1]);
const SHEET_ID = 'film';
const OBJECT_ID = 'frame';
const PROGRESS_PATH = JSON.stringify(['progress']);
const TENSION_PATH = JSON.stringify(['tension']);

let evalCounter = 0;

function getLoadedTheatre() {
  if (!theatre || typeof theatre.getProject !== 'function') {
    return null;
  }
  return theatre;
}

export function theatreEngineInfo() {
  try {
    const mod = getLoadedTheatre();
    const available = Boolean(mod);
    return {
      available,
      ...THEATRE_ENGINE,
      ...(available ? {} : { reason: 'THEATRE_EXPORT_MISSING' }),
    };
  } catch (err) {
    return {
      available: false,
      ...THEATRE_ENGINE,
      reason: String(err?.message || err),
    };
  }
}

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const byteLen = (str) => new TextEncoder().encode(String(str ?? '')).byteLength;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function extractTimelineItems(manifest) {
  if (!isPlain(manifest)) return [];
  if (manifest.mode === 'timeline' && Array.isArray(manifest.clips)) {
    const tracks = Array.isArray(manifest.tracks) ? manifest.tracks : [];
    const trackOrder = new Map(tracks.map((t, i) => [t?.id, Number.isFinite(t?.order) ? t.order : i]));
    const sorted = manifest.clips
      .filter((c) => isPlain(c))
      .slice()
      .sort((a, b) => {
        const ds = (Number(a.start) || 0) - (Number(b.start) || 0);
        if (ds !== 0) return ds;
        return (trackOrder.get(a.trackId) ?? 0) - (trackOrder.get(b.trackId) ?? 0);
      });
    return sorted.map((c, idx) => ({
      index: idx + 1,
      time: Math.max(0, Number(c.start) || 0),
      duration: Math.max(0.5, Number(c.duration) || 2),
      speaker: String(c.speaker ?? ''),
      text: String(c.text ?? ''),
      camera: String(c.camera ?? ''),
      motion: String(c.motion ?? ''),
      ref: Number.isInteger(c.ref) ? c.ref : -1,
    }));
  }
  const shots = Array.isArray(manifest.shots) ? manifest.shots : [];
  let cursor = 0;
  return shots.map((s, idx) => {
    const duration = Math.max(0.5, Number(s?.duration) || 2);
    const time = cursor;
    cursor += duration;
    const refs = Array.isArray(s?.refs) ? s.refs : [];
    const primaryRef = refs.find((r) => Number.isInteger(r) && r >= 0) ?? -1;
    return {
      index: idx + 1,
      time,
      duration,
      speaker: String(s?.speaker ?? ''),
      text: String(s?.caption ?? ''),
      camera: String(s?.camera ?? ''),
      motion: String(s?.motion ?? ''),
      ref: primaryRef,
    };
  });
}

function computeTotalLength(items) {
  if (!items.length) return 1;
  let maxEnd = 0;
  for (const item of items) {
    const end = item.time + item.duration;
    if (end > maxEnd) maxEnd = end;
  }
  return Math.max(1, maxEnd);
}

function computePeakTime(items, totalLength) {
  if (items.length <= 1) return totalLength / 2;
  const lastTime = items[items.length - 1].time;
  if (lastTime <= 0) return totalLength / 2;
  const midIdx = Math.floor((items.length - 1) / 2);
  const midTime = items[midIdx].time;
  if (midTime > 0 && midTime < lastTime) return midTime;
  return lastTime / 2;
}

export function buildTheatreState(manifest) {
  const items = extractTimelineItems(manifest);
  const length = computeTotalLength(items);
  const endTime = items.length > 1 ? Math.max(items[items.length - 1].time, 0.5) : length;
  const peakTime = computePeakTime(items, endTime);
  const handles = [...THEATRE_EASE_HANDLES];
  const progressKeyframes = [
    { id: 'prog_0', position: 0, connectedRight: true, handles, value: 0 },
    { id: 'prog_1', position: endTime, connectedRight: false, handles, value: 1 },
  ];
  const tensionKeyframes = [
    { id: 'ten_0', position: 0, connectedRight: true, handles, value: 0 },
    { id: 'ten_1', position: peakTime, connectedRight: true, handles, value: 1 },
    { id: 'ten_2', position: endTime, connectedRight: false, handles, value: 0 },
  ];
  const trackIdByPropPath = {};
  trackIdByPropPath[PROGRESS_PATH] = 'track_progress';
  trackIdByPropPath[TENSION_PATH] = 'track_tension';
  return {
    definitionVersion: '0.4.0',
    sheetsById: {
      [SHEET_ID]: {
        staticOverrides: {
          byObject: {
            [OBJECT_ID]: { progress: 0, tension: 0 },
          },
        },
        sequence: {
          length: Math.max(length, endTime, 1),
          subUnitsPerUnit: 1,
          tracksByObject: {
            [OBJECT_ID]: {
              trackData: {
                track_progress: {
                  type: 'BasicKeyframedTrack',
                  keyframes: progressKeyframes,
                },
                track_tension: {
                  type: 'BasicKeyframedTrack',
                  keyframes: tensionKeyframes,
                },
              },
              trackIdByPropPath,
            },
          },
        },
      },
    },
  };
}

function nextProjectId() {
  evalCounter += 1;
  return `P1Th${evalCounter}`;
}

function makeProjectIdFromState(state) {
  const raw = JSON.stringify(state);
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hex = (h >>> 0).toString(16).padStart(8, '0');
  return `P1Th${hex}`;
}

const projectCache = new Map();

function getTheatreProject(theatre, state) {
  const key = JSON.stringify(state);
  if (projectCache.has(key)) return projectCache.get(key);
  let projectId = makeProjectIdFromState(state);
  const usedIds = new Set(Array.from(projectCache.values(), (entry) => entry.id));
  while (usedIds.has(projectId)) {
    projectId = nextProjectId();
  }
  const project = theatre.getProject(projectId, { state });
  const entry = { id: projectId, project };
  projectCache.set(key, entry);
  return entry;
}

function roundVal(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1e6) / 1e6;
}

export function evaluateTheatreFrames(manifest) {
  let mod;
  try {
    mod = getLoadedTheatre();
  } catch (err) {
    throw new Error(`THEATRE_ENGINE_UNAVAILABLE: ${String(err?.message || err)}`);
  }
  if (!mod || typeof mod.getProject !== 'function') {
    throw new Error('THEATRE_ENGINE_UNAVAILABLE');
  }
  const items = extractTimelineItems(manifest);
  const state = buildTheatreState(manifest);
  const { project } = getTheatreProject(mod, state);
  const sheet = project.sheet(SHEET_ID);
  const frameObj = sheet.object(OBJECT_ID, { progress: 0, tension: 0 });
  const sampleTimes = items.length > 1
    ? items.map((it) => it.time)
    : items.map(() => 0);
  return items.map((item, idx) => {
    sheet.sequence.position = sampleTimes[idx];
    const progress = roundVal(frameObj.value.progress);
    const tension = roundVal(frameObj.value.tension);
    return {
      index: item.index,
      time: item.time,
      duration: item.duration,
      progress,
      tension,
      speaker: item.speaker,
      text: item.text,
      camera: item.camera,
      motion: item.motion,
      ref: item.ref,
    };
  });
}

function theatreRuntime(frames, files) {
  const stage = document.getElementById('th-stage');
  const badge = document.getElementById('th-badge');
  const art = document.getElementById('th-art');
  const metrics = document.getElementById('th-metrics');
  const spk = document.getElementById('th-speaker');
  const cap = document.getElementById('th-caption');
  const progBar = document.getElementById('th-progress-bar');
  const tenBar = document.getElementById('th-tension-bar');
  const list = Array.isArray(frames) ? frames : [];
  let idx = 0;
  let timer = 0;
  function show(i) {
    if (!list.length) {
      badge.textContent = 'KF 0 / 0';
      cap.textContent = '暂无关键帧';
      return;
    }
    const f = list[i % list.length];
    const pct = Math.max(0, Math.min(100, (Number(f.progress) || 0) * 100));
    const ten = Math.max(0, Math.min(100, (Number(f.tension) || 0) * 100));
    badge.textContent = 'KF #' + f.index + ' / ' + list.length + ' · t=' + f.time.toFixed(2) + 's';
    metrics.textContent = 'progress=' + f.progress.toFixed(4) +
      ' · tension=' + f.tension.toFixed(4) +
      (f.camera ? ' · ' + f.camera : '') +
      (f.motion ? ' · ' + f.motion : '');
    spk.textContent = f.speaker || '';
    spk.hidden = !f.speaker;
    cap.textContent = f.text || '（无字幕）';
    const src = f.ref >= 0 && files[f.ref] ? files[f.ref] : '';
    if (src) {
      art.src = src;
      art.hidden = false;
    } else {
      art.removeAttribute('src');
      art.hidden = true;
    }
    progBar.style.width = pct.toFixed(2) + '%';
    tenBar.style.width = ten.toFixed(2) + '%';
    stage.dataset.kfIndex = String(f.index);
    stage.dataset.kfProgress = String(f.progress);
    stage.dataset.kfTension = String(f.tension);
  }
  function scheduleNext() {
    if (!list.length) return;
    const f = list[idx % list.length];
    const waitMs = Math.max(500, Math.round((f.duration || 2) * 1000));
    timer = window.setTimeout(() => {
      idx = (idx + 1) % list.length;
      show(idx);
      scheduleNext();
    }, waitMs);
  }
  show(0);
  if (list.length > 1) scheduleNext();
  window.addEventListener('beforeunload', () => window.clearTimeout(timer));
}

function makeFilename(title, suffix, ext = 'html') {
  const base = title ? `${title}-${suffix}` : suffix;
  return sanitizeExportFilename(base, ext);
}

export function renderTheatreOutput(sceneData, ctx = {}) {
  if (!isPlain(sceneData) || !isPlain(sceneData.manifest)) {
    throw new Error('INVALID_SCENE_DATA');
  }
  const manifest = sceneData.manifest;
  const embedded = Array.isArray(ctx?.embedded) ? ctx.embedded : [];
  const frames = evaluateTheatreFrames(manifest);
  const titleEsc = escapeHtml(manifest.title || 'Theatre 关键帧影片');
  const mode = manifest.mode === 'timeline' ? 'timeline' : 'shots';
  const totalDuration = frames.reduce((acc, f) => acc + f.duration, 0);
  const safeFiles = embedded.map((item) => (typeof item === 'string' && item.startsWith('data:image/') ? item : ''));
  const payload = safeJsonForScript({ frames, files: safeFiles, engine: THEATRE_ENGINE });
  const kfListHtml = frames.map((f) => {
    const label = `#${f.index} t=${f.time.toFixed(2)}s p=${f.progress} tn=${f.tension}`;
    return `<li data-kf="${f.index}">${escapeHtml(label)}</li>`;
  }).join('');
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';";
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${titleEsc} · Theatre Keyframe</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#10141c;color:#e7edf8;font-family:system-ui,"PingFang SC",sans-serif;padding:24px}
.th-shell{max-width:960px;margin:0 auto}
.th-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:14px}
.th-head h1{margin:0;font-size:20px}
.th-stage{border:2px solid #3c4a66;border-radius:10px;background:#182030;padding:18px;min-height:340px;
  display:flex;flex-direction:column;justify-content:space-between;gap:10px}
.th-badge{display:inline-block;background:#3a7bd5;color:#fff;padding:3px 10px;border-radius:6px;font-size:12px;font-weight:700}
.th-metrics{font-family:ui-monospace,monospace;font-size:12px;color:#9bb6e0}
.th-art{max-width:100%;max-height:260px;object-fit:contain;margin:4px auto;display:block;border:1px solid #3c4a66}
.th-text{border-top:1px solid #2d3850;padding-top:10px}
.th-speaker{font-weight:700;margin-right:8px;color:#7cc4ff}
.th-bars{display:grid;gap:6px;margin-top:12px}
.th-bar{height:8px;background:#232d42;border-radius:4px;overflow:hidden}
.th-bar>i{display:block;height:100%;width:0;transition:width .25s ease}
.th-prog>i{background:#4da3ff}
.th-ten>i{background:#ff7b6b}
.th-kfs{margin:12px 0 0;padding-left:18px;font-family:ui-monospace,monospace;font-size:12px;color:#9bb6e0}
</style>
</head>
<body data-p1-form="theatre-keyframe" data-p1-mode="${mode}" data-p1-engine="@theatre/core@0.7.2">
<div class="th-shell">
  <header class="th-head">
    <h1>${titleEsc}</h1>
    <span>Theatre Keyframe · ${frames.length} 关键帧 · ${totalDuration.toFixed(1)} 秒 · Apache-2.0</span>
  </header>
  <main id="th-stage" class="th-stage" data-kf-index="0" data-kf-progress="0" data-kf-tension="0">
    <div><span id="th-badge" class="th-badge">KF #1 / ${frames.length}</span></div>
    <div id="th-metrics" class="th-metrics"></div>
    <img id="th-art" class="th-art" alt="" hidden>
    <div class="th-text">
      <span id="th-speaker" class="th-speaker" hidden></span>
      <span id="th-caption"></span>
    </div>
  </main>
  <div class="th-bars">
    <div class="th-bar th-prog"><i id="th-progress-bar"></i></div>
    <div class="th-bar th-ten"><i id="th-tension-bar"></i></div>
  </div>
  <ol class="th-kfs">${kfListHtml}</ol>
</div>
<script>
(function(){
  const payload = ${payload};
  window.__P1_THEATRE_FRAMES__ = payload.frames;
  (${theatreRuntime.toString()})(payload.frames, payload.files);
})();
</script>
</body>
</html>`;
  return {
    artifact: {
      kind: 'html_offline',
      filename: makeFilename(manifest.title || 'theatre-film', 'theatre'),
      mime: 'text/html',
    },
    html,
    summary: {
      form: 'theatre-keyframe',
      engine: `${THEATRE_ENGINE.name}@${THEATRE_ENGINE.version}`,
      license: THEATRE_ENGINE.license,
      mode,
      frames: frames.length,
      duration: Math.round(totalDuration * 1000) / 1000,
      bytes: byteLen(html),
    },
  };
}

export function registerTheatreRenderer() {
  return registerOutputRenderer(
    THEATRE_RENDERER_ID,
    {
      label: 'Theatre.js 关键帧驱动渲染器（Apache-2.0）',
      artifact: 'html_offline',
      needs: ['manifest'],
      legacy: false,
      license: 'Apache-2.0',
    },
    renderTheatreOutput,
  );
}
