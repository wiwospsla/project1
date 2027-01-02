// Multi-format RendererDelegate outputs from a single cloned SceneData.
// Pure functions: zero IO, zero clock, zero randomness, <= 140 cols per line.
// Renders never write back; legacy interactive player serves as fallback.

import { renderOfflineFilmHtml, sanitizeExportFilename } from './film_export.mjs';

export const RENDERER_OUTPUT_SCHEMA = 'p1.renderer_output.v1';
export const OUTPUT_RENDERER_IDS = Object.freeze(['interactive', 'storyboard', 'comic', 'portrait']);

const SCENE_DATA_V2_SCHEMA = 'p1.scene_data.v2';
const LEGACY_LICENSE = 'MIT(项目自有)';

const RENDERER_META = Object.freeze([
  Object.freeze({
    id: 'interactive',
    label: '互动影像播放器（旧路径兜底）',
    artifact: 'html_offline',
    needs: Object.freeze(['manifest']),
    legacy: true,
    license: LEGACY_LICENSE,
  }),
  Object.freeze({
    id: 'storyboard',
    label: '手书 / 分镜动画草稿',
    artifact: 'html_offline',
    needs: Object.freeze(['manifest']),
    legacy: false,
    license: LEGACY_LICENSE,
  }),
  Object.freeze({
    id: 'comic',
    label: '漫剧 / 静态分镜页',
    artifact: 'html_offline',
    needs: Object.freeze(['manifest']),
    legacy: false,
    license: LEGACY_LICENSE,
  }),
  Object.freeze({
    id: 'portrait',
    label: '动态立绘（Rigby2D / 静态降级）',
    artifact: 'html_offline',
    needs: Object.freeze(['puppet']),
    legacy: false,
    license: LEGACY_LICENSE,
  }),
]);

const META_BY_ID = new Map(RENDERER_META.map((m) => [m.id, m]));
const REGISTERED_META = [];
const REGISTERED_STRATEGIES = new Map();
const RENDERER_ID_RE = /^[a-z0-9_-]{1,32}$/;

const clone = (v) => (v === undefined ? undefined : structuredClone(v));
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

function extractFrames(manifest) {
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
        const oa = trackOrder.get(a.trackId) ?? 0;
        const ob = trackOrder.get(b.trackId) ?? 0;
        return oa - ob;
      });
    return sorted.map((c, idx) => ({
      index: idx + 1,
      id: String(c.id ?? `clip_${idx + 1}`),
      kind: String(c.kind ?? 'clip'),
      start: Math.max(0, Number(c.start) || 0),
      duration: Math.max(0.5, Number(c.duration) || 2),
      speaker: String(c.speaker ?? ''),
      text: String(c.text ?? ''),
      camera: String(c.camera ?? ''),
      motion: String(c.motion ?? ''),
      transition: String(c.transition ?? ''),
      ref: Number.isInteger(c.ref) ? c.ref : -1,
    }));
  }
  const shots = Array.isArray(manifest.shots) ? manifest.shots : [];
  let cursor = 0;
  return shots.map((s, idx) => {
    const duration = Math.max(0.5, Number(s?.duration) || 2);
    const start = cursor;
    cursor += duration;
    const refs = Array.isArray(s?.refs) ? s.refs : [];
    const primaryRef = refs.find((r) => Number.isInteger(r) && r >= 0) ?? -1;
    return {
      index: idx + 1,
      id: String(s?.id ?? `shot_${idx + 1}`),
      kind: 'shot',
      start,
      duration,
      speaker: String(s?.speaker ?? ''),
      text: String(s?.caption ?? ''),
      camera: String(s?.camera ?? ''),
      motion: String(s?.motion ?? ''),
      transition: String(s?.transition ?? ''),
      ref: primaryRef,
    };
  });
}

function resolveRefImage(frame, embedded) {
  if (!Array.isArray(embedded) || frame.ref < 0 || frame.ref >= embedded.length) return '';
  const candidate = embedded[frame.ref];
  return typeof candidate === 'string' && candidate.startsWith('data:image/') ? candidate : '';
}

function makeFilename(title, suffix, ext = 'html') {
  const base = title ? `${title}-${suffix}` : suffix;
  return sanitizeExportFilename(base, ext);
}

export function listOutputRenderers() {
  const all = [...RENDERER_META, ...REGISTERED_META];
  return all.map((m) => ({
    id: m.id,
    label: m.label,
    artifact: m.artifact,
    needs: [...m.needs],
    legacy: m.legacy,
    license: m.license,
  }));
}

export function listRegisteredRenderers() {
  return [...OUTPUT_RENDERER_IDS, ...REGISTERED_META.map((m) => m.id)];
}

export function registerOutputRenderer(id, meta, fn) {
  if (typeof id !== 'string' || !RENDERER_ID_RE.test(id)) {
    throw new Error(`INVALID_RENDERER_ID:${String(id)}`);
  }
  if (META_BY_ID.has(id) || REGISTERED_STRATEGIES.has(id)) {
    throw new Error(`RENDERER_ALREADY_REGISTERED:${id}`);
  }
  if (typeof fn !== 'function') {
    throw new Error(`INVALID_RENDERER_FN:${id}`);
  }
  const safeMeta = isPlain(meta) ? meta : {};
  const needs = Array.isArray(safeMeta.needs) && safeMeta.needs.length
    ? safeMeta.needs.filter((k) => typeof k === 'string' && k.length > 0)
    : ['manifest'];
  const entry = Object.freeze({
    id,
    label: String(safeMeta.label || id),
    artifact: String(safeMeta.artifact || 'html_offline'),
    needs: Object.freeze(needs),
    legacy: Boolean(safeMeta.legacy),
    license: String(safeMeta.license || LEGACY_LICENSE),
  });
  REGISTERED_META.push(entry);
  REGISTERED_STRATEGIES.set(id, fn);
  return entry;
}

export function composeSceneData({ manifest = null, puppet = null, studioRev = 0 } = {}) {
  const rev = Number.isInteger(studioRev) ? studioRev : 0;
  const clonedManifest = isPlain(manifest) ? clone(manifest) : null;
  const clonedPuppet = isPlain(puppet) ? clone(puppet) : null;
  const missing = [];
  if (!clonedManifest) missing.push('manifest');
  if (!clonedPuppet) missing.push('puppet');
  return {
    schema: SCENE_DATA_V2_SCHEMA,
    studioRev: rev,
    manifest: clonedManifest,
    puppet: clonedPuppet,
    missing,
  };
}

function renderInteractive(sceneData, { embedded, vendorBundles }) {
  const manifest = sceneData.manifest;
  const html = renderOfflineFilmHtml(manifest, embedded, vendorBundles);
  const shots = Array.isArray(manifest.shots) ? manifest.shots.length : 0;
  const clips = Array.isArray(manifest.clips) ? manifest.clips.length : 0;
  return {
    artifact: {
      kind: 'html_offline',
      filename: sanitizeExportFilename(manifest.title || '演出成品', 'html'),
      mime: 'text/html',
    },
    html,
    summary: {
      form: 'interactive',
      mode: manifest.mode === 'timeline' ? 'timeline' : 'shots',
      shots: manifest.mode === 'timeline' ? clips : shots,
      bytes: byteLen(html),
    },
  };
}

function storyboardRuntime(frames, files) {
  const stage = document.getElementById('sb-stage');
  const badge = document.getElementById('sb-badge');
  const art = document.getElementById('sb-art');
  const meta = document.getElementById('sb-meta');
  const spk = document.getElementById('sb-speaker');
  const cap = document.getElementById('sb-caption');
  const prog = document.getElementById('sb-progress');
  const list = Array.isArray(frames) ? frames : [];
  let idx = 0;
  let timer = 0;
  function show(i) {
    if (!list.length) {
      badge.textContent = '0 / 0';
      cap.textContent = '暂无分镜';
      return;
    }
    const f = list[i % list.length];
    badge.textContent = '#' + f.index + ' / ' + list.length;
    meta.textContent = [f.duration.toFixed(1) + 's', f.camera, f.motion].filter(Boolean).join(' · ');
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
    prog.style.width = (((i % list.length) + 1) / list.length * 100).toFixed(1) + '%';
    stage.dataset.frameIndex = String(f.index);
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
  // AUTOPLAY: advance sequentially by each frame's duration without wait/branch controls.
  show(0);
  if (list.length > 1) scheduleNext();
  window.addEventListener('beforeunload', () => window.clearTimeout(timer));
}

function renderStoryboard(sceneData, { embedded }) {
  const manifest = sceneData.manifest;
  const frames = extractFrames(manifest);
  const titleEsc = escapeHtml(manifest.title || '分镜动画草稿');
  const payload = safeJsonForScript({ frames, files: Array.isArray(embedded) ? embedded : [] });
  const totalDuration = frames.reduce((acc, f) => acc + f.duration, 0);
  const mode = manifest.mode === 'timeline' ? 'timeline' : 'shots';
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';";
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${titleEsc} · 手书分镜动画</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f7f2e8;color:#2c261f;font-family:system-ui,"PingFang SC",sans-serif;padding:24px}
.sb-shell{max-width:960px;margin:0 auto}
.sb-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:14px}
.sb-head h1{margin:0;font-size:20px}
.sb-card{position:relative;border:3px solid #2c261f;border-radius:10px;background:#fffdf7;padding:18px;
  box-shadow:6px 6px 0 #2c261f;min-height:360px;display:flex;flex-direction:column;justify-content:space-between}
.sb-badge{position:absolute;top:12px;left:12px;background:#2c261f;color:#fffdf7;padding:3px 10px;
  border-radius:999px;font-weight:700;font-size:13px}
.sb-meta{text-align:right;font-size:12px;color:#6e6252;margin-bottom:8px}
.sb-art{max-width:100%;max-height:280px;object-fit:contain;margin:8px auto;display:block;border:2px dashed #c8bca8}
.sb-text{border-top:2px dashed #c8bca8;padding-top:12px;margin-top:12px}
.sb-speaker{display:inline-block;font-weight:700;margin-right:8px}
.sb-bar{height:6px;background:#e4dac7;border-radius:4px;overflow:hidden;margin-top:14px}
.sb-bar>i{display:block;height:100%;width:0;background:#2c261f;transition:width .25s ease}
</style>
</head>
<body data-p1-form="storyboard" data-p1-mode="${mode}" data-p1-autoplay="AUTOPLAY">
<div class="sb-shell">
  <header class="sb-head">
    <h1>${titleEsc}</h1>
    <span>手书 / 分镜动画草稿 · ${frames.length} 镜 · ${totalDuration.toFixed(1)} 秒 · AUTOPLAY</span>
  </header>
  <main id="sb-stage" class="sb-card" data-frame-index="0">
    <span id="sb-badge" class="sb-badge">#1 / ${frames.length}</span>
    <div id="sb-meta" class="sb-meta"></div>
    <img id="sb-art" class="sb-art" alt="" hidden>
    <div class="sb-text">
      <span id="sb-speaker" class="sb-speaker" hidden></span>
      <span id="sb-caption"></span>
    </div>
  </main>
  <div class="sb-bar"><i id="sb-progress"></i></div>
</div>
<script>
(function(){
  const mode = 'AUTOPLAY';
  const payload = ${payload};
  (${storyboardRuntime.toString()})(payload.frames, payload.files, mode);
})();
</script>
</body>
</html>`;
  return {
    artifact: {
      kind: 'html_offline',
      filename: makeFilename(manifest.title || '分镜动画', 'storyboard'),
      mime: 'text/html',
    },
    html,
    summary: {
      form: 'storyboard',
      mode,
      shots: frames.length,
      duration: Math.round(totalDuration * 1000) / 1000,
      autoplay: true,
      bytes: byteLen(html),
    },
  };
}

function renderComic(sceneData, { embedded }) {
  const manifest = sceneData.manifest;
  const frames = extractFrames(manifest);
  const titleEsc = escapeHtml(manifest.title || '漫剧分镜页');
  const mode = manifest.mode === 'timeline' ? 'timeline' : 'shots';
  const panelsHtml = frames.map((f) => {
    const imgSrc = resolveRefImage(f, embedded);
    const imgTag = imgSrc
      ? `<img class="cm-art" src="${escapeHtml(imgSrc)}" alt="镜 ${f.index}">`
      : '<div class="cm-art cm-empty">画面占位</div>';
    const metaText = [f.camera, f.motion].filter(Boolean).join(' · ');
    const speakerTag = f.speaker ? `<b class="cm-speaker">${escapeHtml(f.speaker)}</b>` : '';
    const textTag = `<p class="cm-caption">${escapeHtml(f.text || '（无字幕）')}</p>`;
    const metaTag = metaText ? `<span class="cm-meta">${escapeHtml(metaText)}</span>` : '';
    return `<article class="cm-panel" data-panel-index="${f.index}">
      <header class="cm-panel-head">
        <span class="cm-no">#${f.index}</span>
        ${metaTag}
      </header>
      ${imgTag}
      <div class="cm-bubble">${speakerTag}${textTag}</div>
    </article>`;
  }).join('\n');
  const csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline';";
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${titleEsc} · 漫剧分镜页</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#1f2328;color:#1b1f24;font-family:system-ui,"PingFang SC",sans-serif;padding:24px}
.cm-shell{max-width:960px;margin:0 auto;background:#faf8f4;padding:20px;border-radius:8px}
.cm-head{border-bottom:3px solid #1b1f24;padding-bottom:10px;margin-bottom:18px;display:flex;justify-content:space-between}
.cm-head h1{margin:0;font-size:20px}
.cm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}
.cm-panel{border:3px solid #1b1f24;background:#fff;display:flex;flex-direction:column}
.cm-panel-head{display:flex;justify-content:space-between;padding:6px 10px;background:#1b1f24;color:#fff;font-size:12px}
.cm-no{font-weight:700}
.cm-art{width:100%;height:190px;object-fit:cover;display:block;background:#ebe6dc}
.cm-empty{display:flex;align-items:center;justify-content:center;color:#6e675d;font-size:13px}
.cm-bubble{padding:10px 12px;border-top:2px solid #1b1f24;font-size:14px;line-height:1.5}
.cm-speaker{display:block;margin-bottom:4px;font-size:12px;color:#4a4339}
.cm-caption{margin:0}
</style>
</head>
<body data-p1-form="comic" data-p1-mode="${mode}">
<div class="cm-shell">
  <header class="cm-head">
    <h1>${titleEsc}</h1>
    <span>漫剧 / 静态分镜页 · ${frames.length} 格</span>
  </header>
  <section class="cm-grid">
    ${panelsHtml}
  </section>
</div>
</body>
</html>`;
  return {
    artifact: {
      kind: 'html_offline',
      filename: makeFilename(manifest.title || '漫剧分镜', 'comic'),
      mime: 'text/html',
    },
    html,
    summary: {
      form: 'comic',
      mode,
      panels: frames.length,
      autoplay: false,
      bytes: byteLen(html),
    },
  };
}

function buildRigbyInlineScript(rigby2dSources) {
  if (!isPlain(rigby2dSources)) return { embedded: false, script: '', moduleCount: 0 };
  const entries = Object.entries(rigby2dSources).filter(
    ([name, src]) => typeof name === 'string' && name.trim() && typeof src === 'string',
  );
  if (!entries.length) return { embedded: false, script: '', moduleCount: 0 };
  const mapJson = safeJsonForScript(Object.fromEntries(entries));
  const script = `<script type="module">
const sources = ${mapJson};
const urlMap = new Map();
const sortedNames = Object.keys(sources);
for (const name of sortedNames) {
  const rewritten = sources[name].replace(/from\\s+['"]\\.\\/([^'"]+)['"]/g, (_, target) => {
    const key = './' + target;
    return 'from "' + (urlMap.get(key) || key) + '"';
  });
  const blob = new Blob([rewritten], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  urlMap.set(name, url);
  urlMap.set('./' + name.replace(/^\\.\\//, ''), url);
}
window.__P1_RIGBY2D_MODULES__ = Object.fromEntries(urlMap);
const entryUrl = urlMap.get('draw.js') || urlMap.get('./draw.js') || '';
if (entryUrl) {
  import(entryUrl).then((mod) => {
    window.__P1_RIGBY2D_READY__ = true;
    document.body.dataset.p1Rigby2d = 'loaded';
    if (typeof window.__P1_PORTRAIT_BOOT__ === 'function') window.__P1_PORTRAIT_BOOT__(mod);
  }).catch((err) => {
    document.body.dataset.p1Rigby2d = 'error';
    const note = document.getElementById('pt-note');
    if (note) note.textContent = 'Rigby2D 加载失败，已回退静态海报：' + String(err?.message || err);
  });
}
</script>`;
  return { embedded: true, script, moduleCount: entries.length };
}

function renderPortrait(sceneData, { rigby2dSources }) {
  const puppet = sceneData.puppet;
  const skeleton = isPlain(puppet.skeleton) ? puppet.skeleton : {};
  const bones = Array.isArray(skeleton.bones) ? skeleton.bones : [];
  const slots = Array.isArray(skeleton.slots) ? skeleton.slots : [];
  const images = isPlain(puppet.images) ? puppet.images : {};
  const pose = isPlain(puppet.pose) ? puppet.pose : {};
  const puppetId = String(puppet.puppetId || 'portrait');
  const titleEsc = escapeHtml(puppetId);
  const inlineRigby = buildRigbyInlineScript(rigby2dSources);
  const degraded = !inlineRigby.embedded;
  const statusText = degraded
    ? '未内嵌 Rigby2D 运行时源码，当前以静态 setup pose 海报降级展示。'
    : `已内嵌 Rigby2D 模块（${inlineRigby.moduleCount} 个），支持离线摆姿势。`;
  const payload = safeJsonForScript({ puppetId, skeleton, images, pose, degraded });
  const boneRows = bones.map((b) => {
    const name = escapeHtml(b?.name || 'bone');
    const x = Number(b?.x || 0).toFixed(1);
    const y = Number(b?.y || 0).toFixed(1);
    const rot = Number(b?.rotation || 0).toFixed(1);
    return `<li><strong>${name}</strong> (${x}, ${y}) rot ${rot}°</li>`;
  }).join('');
  const csp = degraded
    ? "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';"
    : "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline' blob:;";
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${titleEsc} · 动态立绘</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#141821;color:#e6edf7;font-family:system-ui,"PingFang SC",sans-serif;padding:24px}
.pt-shell{max-width:840px;margin:0 auto}
.pt-head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:12px}
.pt-head h1{margin:0;font-size:20px}
.pt-stage{border:2px solid #3b465e;border-radius:10px;background:#1c2230;padding:18px;display:flex;gap:18px}
.pt-canvas{width:320px;height:360px;border:1px dashed #6a7aa0;background:
  linear-gradient(45deg,#252d40 25%,transparent 25%),
  linear-gradient(-45deg,#252d40 25%,transparent 25%);background-size:20px 20px;display:block}
.pt-side{flex:1;font-size:13px;line-height:1.6}
.pt-note{padding:8px 10px;border-radius:6px;background:#263047;margin:0 0 12px}
.pt-bones{margin:0;padding-left:18px;max-height:240px;overflow:auto}
</style>
</head>
<body data-p1-form="portrait" data-p1-degraded="${degraded ? 'true' : 'false'}">
<div class="pt-shell">
  <header class="pt-head">
    <h1>${titleEsc}</h1>
    <span>动态立绘 · ${bones.length} 骨骼 · ${slots.length} 插槽</span>
  </header>
  <main class="pt-stage">
    <canvas id="pt-canvas" class="pt-canvas" width="320" height="360"></canvas>
    <section class="pt-side">
      <p id="pt-note" class="pt-note">${escapeHtml(statusText)}</p>
      <ul class="pt-bones">${boneRows}</ul>
    </section>
  </main>
</div>
<script>
(function(){
  const data = ${payload};
  window.__P1_PORTRAIT_DATA__ = data;
  const canvas = document.getElementById('pt-canvas');
  const ctx = canvas ? canvas.getContext('2d') : null;
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const cx = canvas.width / 2;
    const cy = canvas.height / 2 + 40;
    const bones = Array.isArray(data.skeleton.bones) ? data.skeleton.bones : [];
    ctx.strokeStyle = '#7bd3ff';
    ctx.fillStyle = '#e6edf7';
    ctx.lineWidth = 2;
    bones.forEach((b) => {
      const bx = cx + (Number(b.x) || 0) * 0.5;
      const by = cy - (Number(b.y) || 0) * 0.5;
      const len = (Number(b.length) || 20) * 0.5;
      const rad = ((Number(b.rotation) || 0) * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + Math.cos(rad) * len, by - Math.sin(rad) * len);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(bx, by, 3.5, 0, Math.PI * 2);
      ctx.fill();
    });
  }
})();
</script>
${inlineRigby.script}
</body>
</html>`;
  return {
    artifact: {
      kind: 'html_offline',
      filename: makeFilename(puppetId, 'portrait'),
      mime: 'text/html',
    },
    html,
    summary: {
      form: 'portrait',
      bones: bones.length,
      slots: slots.length,
      images: Object.keys(images).length,
      degraded,
      rigby2dEmbedded: inlineRigby.embedded,
      bytes: byteLen(html),
    },
  };
}

const STRATEGIES = Object.freeze({
  interactive: renderInteractive,
  storyboard: renderStoryboard,
  comic: renderComic,
  portrait: renderPortrait,
});

export function renderOutput(
  sceneData,
  {
    rendererId = 'interactive',
    embedded = [],
    vendorBundles = {},
    rigby2dSources = null,
    options = {},
  } = {},
) {
  const meta = META_BY_ID.get(rendererId) || REGISTERED_META.find((m) => m.id === rendererId);
  if (!meta) {
    return { ok: false, code: 'UNKNOWN_RENDERER', rendererId };
  }
  if (!isPlain(sceneData)) {
    return { ok: false, code: 'INVALID_SCENE_DATA' };
  }
  const missing = meta.needs.filter((key) => !isPlain(sceneData[key]));
  if (missing.length) {
    return { ok: false, code: 'RENDERER_INPUT_MISSING', rendererId, missing };
  }
  try {
    if (options && typeof options.forceThrow === 'string') {
      throw new Error(options.forceThrow);
    }
    const safeScene = clone(sceneData);
    const safeEmbedded = Array.isArray(embedded) ? clone(embedded) : [];
    const safeBundles = isPlain(vendorBundles) ? clone(vendorBundles) : {};
    const safeRigby = isPlain(rigby2dSources) ? clone(rigby2dSources) : null;
    const strategy = STRATEGIES[rendererId] || REGISTERED_STRATEGIES.get(rendererId);
    const out = strategy(safeScene, {
      embedded: safeEmbedded,
      vendorBundles: safeBundles,
      rigby2dSources: safeRigby,
      options: isPlain(options) ? clone(options) : {},
    });
    return {
      ok: true,
      rendererId,
      artifact: out.artifact,
      html: out.html,
      summary: out.summary,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'RENDERER_FAILED',
      rendererId,
      reason: String(err?.message || err || 'unknown error'),
    };
  }
}

export function renderOutputWithFallback(sceneData, opts = {}) {
  const requested = opts && typeof opts.rendererId === 'string' ? opts.rendererId : 'interactive';
  const primary = renderOutput(sceneData, opts);
  if (primary.ok) {
    return {
      ...primary,
      requested,
      fellBack: false,
    };
  }
  if (requested === 'interactive') {
    return {
      ok: false,
      code: 'ALL_RENDERERS_FAILED',
      requested,
      reason: primary.reason || primary.code,
      errors: [primary],
    };
  }
  const fallbackOpts = {
    ...opts,
    rendererId: 'interactive',
    options: isPlain(opts?.options) ? { ...opts.options } : {},
  };
  delete fallbackOpts.options.forceThrow;
  const fallback = renderOutput(sceneData, fallbackOpts);
  if (fallback.ok) {
    return {
      ...fallback,
      requested,
      fellBack: true,
      reason: primary.reason || primary.code,
    };
  }
  return {
    ok: false,
    code: 'ALL_RENDERERS_FAILED',
    requested,
    reason: fallback.reason || fallback.code,
    errors: [primary, fallback],
  };
}
