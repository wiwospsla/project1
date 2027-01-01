/**
 * Publishable self-contained offline HTML film builder & preflight validator.
 *
 * Pure, deterministic, dependency-free (works in both Node and browser ES modules).
 *
 * Format policy:
 *   - Produces a portable, self-contained offline HTML film work (`.html`),
 *     with zero external requests and no encoder dependency.
 *
 * Music & copyright policy:
 *   - Never generates, synthesizes, fetches, or seeds any music.
 *   - If no authorized user-provided local audio asset is referenced, the film
 *     is marked silent (`hasAudio: false`, `audioPolicy: 'silent'`).
 *
 * Privacy policy:
 *   - Builds a strict public allowlist containing only audience-facing title,
 *     end card, aspect ratio/resolution, style, timing, layered image/audio
 *     indices, and rendered speaker/caption text.
 *   - Never emits private memories, drafts, internal DB paths, credentials,
 *     workId, projectId, shotId, actorId, sceneId, assetRef, sourceSnapshot,
 *     storyDraftProvenance, or edit-lock flags.
 */

import {
  playbackManifest,
  timelinePlaybackManifest,
  hasEditableTimeline,
  timelineDuration,
  sampleBoard,
  normalizeTransition,
  normalizeMotion,
  normalizeSubtitleMode,
} from './direction.mjs';

export const FILM_EXPORT_SCHEMA = 'p1.public_film.v1';
export const FILM_EXPORT_FORMAT = 'html_offline';

export const PUBLIC_FILM_ALLOWED_KEYS = Object.freeze([
  'schema',
  'format',
  'title',
  'credit',
  'endText',
  'aspect',
  'width',
  'height',
  'aspectPresetId',
  'exportedAt',
  'mode',
  'style',
  'duration',
  'shots',
  'tracks',
  'clips',
  'titleDuration',
  'endDuration',
  'contentDuration',
  'hasAudio',
  'audioPolicy',
]);

export const PUBLIC_FILM_SHOT_ALLOWED_KEYS = Object.freeze([
  'id',
  'end',
  'duration',
  'refs',
  'sound',
  'wait',
  'speaker',
  'caption',
  'camera',
  'transition',
  'motion',
  'subtitleMode',
]);

export const PUBLIC_FILM_TRACK_ALLOWED_KEYS = Object.freeze([
  'id',
  'kind',
  'order',
]);

export const PUBLIC_FILM_CLIP_ALLOWED_KEYS = Object.freeze([
  'id',
  'trackId',
  'kind',
  'start',
  'sourceOffset',
  'duration',
  'zIndex',
  'ref',
  'speaker',
  'text',
  'subtitleMode',
  'camera',
  'transition',
  'motion',
]);

const PUBLIC_FILM_ALLOWED_KEY_SET = new Set(PUBLIC_FILM_ALLOWED_KEYS);
const PUBLIC_FILM_SHOT_ALLOWED_KEY_SET = new Set(PUBLIC_FILM_SHOT_ALLOWED_KEYS);
const PUBLIC_FILM_TRACK_ALLOWED_KEY_SET = new Set(PUBLIC_FILM_TRACK_ALLOWED_KEYS);
const PUBLIC_FILM_CLIP_ALLOWED_KEY_SET = new Set(PUBLIC_FILM_CLIP_ALLOWED_KEYS);

function pickAllowedRecord(src, allowedSet, droppedCounter) {
  const out = {};
  if (!isRecord(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!allowedSet.has(k)) {
      droppedCounter.count += 1;
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Filter a public film manifest strictly through the declared allowlist.
 * Undeclared keys (top-level and nested in shots/tracks/clips) are dropped
 * silently and counted without exposing their names or values.
 *
 * @param {object} rawManifest
 * @returns {{ manifest: object, droppedKeyCount: number }}
 */
export function filterPublicFilmManifest(rawManifest) {
  const droppedCounter = { count: 0 };
  if (!isRecord(rawManifest)) {
    return { manifest: {}, droppedKeyCount: 0 };
  }
  const picked = pickAllowedRecord(rawManifest, PUBLIC_FILM_ALLOWED_KEY_SET, droppedCounter);
  if (Array.isArray(picked.shots)) {
    picked.shots = picked.shots.map(s => pickAllowedRecord(s, PUBLIC_FILM_SHOT_ALLOWED_KEY_SET, droppedCounter));
  }
  if (Array.isArray(picked.tracks)) {
    picked.tracks = picked.tracks.map(t => pickAllowedRecord(t, PUBLIC_FILM_TRACK_ALLOWED_KEY_SET, droppedCounter));
  }
  if (Array.isArray(picked.clips)) {
    picked.clips = picked.clips.map(c => pickAllowedRecord(c, PUBLIC_FILM_CLIP_ALLOWED_KEY_SET, droppedCounter));
  }
  return { manifest: picked, droppedKeyCount: droppedCounter.count };
}

export const VENDOR_OSS_ASSETS = Object.freeze({
  animejs: Object.freeze({
    name: 'anime.js',
    version: '5.1.0',
    packageVersion: '5.1.0',
    distBanner: '@version v5.1.0',
    license: 'MIT',
    copyright: 'Copyright (c) 2025 Julian Garnier',
    repoUrl: 'https://github.com/juliangarnier/anime',
    commit: '271ec6787976305647d63cb4d406a8b3ca4fe447',
    commitDate: '2026-12-16T08:51:44Z',
    sourcePath: 'dist/bundles/anime.umd.min.js',
    gitBlobSha: 'd80378fa00a06bdcc6ed858653ac699cf28ac308',
    url: '/vendor/animejs/anime.umd.min.js',
    licenseUrl: '/vendor/animejs/LICENSE.md',
    licenseSourcePath: 'LICENSE.md',
    licenseGitBlobSha: 'f999fa58ebdda6d8d0f3ae581ebdfe821f09603a',
    licenseBytes: 1075,
    licenseSha256: '3f3e835a9952cfc2a6ca836fb95b3257c981f24fa3ef51249055acb09931897b',
    sha256: '9df840054841d06180fd6c745210647316baaef08b63b066497c38c4590defd2',
    bytes: 131263,
  }),
  vttjs: Object.freeze({
    name: 'mozilla/vtt.js',
    version: '0.13.0 (bundle header: v0.12.1)',
    packageVersion: '0.13.0',
    distBanner: 'v0.12.1 built on 03-12-2015',
    bannerNote: '上游在 package.json 0.13.0 提交中保留了未重新生成注释头的预构建 dist/vtt.min.js（banner 仍显示 v0.12.1 built on 03-12-2015）。',
    license: 'Apache-2.0',
    copyright: 'Copyright (c) Mozilla Foundation and vtt.js contributors (Apache License 2.0)',
    repoUrl: 'https://github.com/mozilla/vtt.js',
    commit: '42ca104e8845bfc4485e8579d62cac6feaa00de9',
    commitDate: '2019-03-28T04:25:15Z',
    sourcePath: 'dist/vtt.min.js',
    gitBlobSha: '8a501172badf48e9b22305d2e70b2246450add04',
    url: '/vendor/vttjs/vtt.min.js',
    licenseUrl: '/vendor/vttjs/LICENSE',
    licenseSourcePath: 'LICENSE',
    licenseGitBlobSha: 'e454a52586f29b8ce8a6799163eac1f875e9ac01',
    licenseBytes: 10175,
    licenseSha256: '809fa1ed21450f59827d1e9aec720bbc4b687434fa22283c6cb5dd82a47ab9c0',
    sha256: '71d142bfd4757ba43cca64d2846b59628751d04e6140f68984cd51f39179b1fb',
    bytes: 49190,
  }),
});

const DEFAULT_ANIME_MIT_NOTICE = 'MIT License\n\n' +
  'Copyright (c) 2025 Julian Garnier\n\n' +
  'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated ' +
  'documentation files (the "Software"), to deal in the Software without restriction, including without ' +
  'limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of ' +
  'the Software, and to permit persons to whom the Software is furnished to do so, subject to the following ' +
  'conditions:\n\n' +
  'The above copyright notice and this permission notice shall be included in all copies or substantial ' +
  'portions of the Software.\n\n' +
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT ' +
  'LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO ' +
  'EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER ' +
  'IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE ' +
  'USE OR OTHER DEALINGS IN THE SOFTWARE.';

const DEFAULT_VTT_APACHE_NOTICE = 'Apache License, Version 2.0 (January 2004)\n' +
  'http://www.apache.org/licenses/\n\n' +
  'mozilla/vtt.js (bundled vtt.min.js)\n' +
  'Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in ' +
  'compliance with the License. Unless required by applicable law or agreed to in writing, software ' +
  'distributed under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY ' +
  'KIND, either express or implied. See the License for the specific language governing permissions and ' +
  'limitations under the License.';

function formatVttTimestamp(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function escapeVttText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/-->/g, '--\\>')
    .replace(/\n{2,}/g, '\n');
}

/**
 * Generate a WebVTT subtitle document from a public film manifest.
 * Times are relative to total film time when offsetByTitleCard is true.
 */
export function buildWebVttFromManifest(manifest, { offsetByTitleCard = true } = {}) {
  const lines = ['WEBVTT', ''];
  if (!isRecord(manifest)) return lines.join('\n');
  const titleOffset = offsetByTitleCard ? Math.max(0, Number(manifest.titleDuration) || 0) : 0;
  let cueIdx = 0;

  if (manifest.mode === 'timeline' && Array.isArray(manifest.clips)) {
    const subs = manifest.clips
      .filter(c => c && c.kind === 'subtitle' && (c.speaker || c.text) && Number(c.duration) > 0)
      .slice()
      .sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
    for (const c of subs) {
      const start = titleOffset + Math.max(0, Number(c.start) || 0);
      const end = titleOffset + Math.max(0, (Number(c.start) || 0) + (Number(c.duration) || 0));
      if (end <= start) continue;
      cueIdx += 1;
      const speaker = cleanText(c.speaker, 120).replace(/[<>]/g, '');
      const text = escapeVttText(c.text || '');
      lines.push(String(cueIdx));
      lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`);
      lines.push(speaker ? `<v ${speaker}>${text}` : text);
      lines.push('');
    }
  } else if (Array.isArray(manifest.shots)) {
    for (const s of manifest.shots) {
      if (!s || (!s.speaker && !s.caption)) continue;
      const dur = Math.max(0, Number(s.duration) || 0);
      const endRel = Math.max(0, Number(s.end) || 0);
      const startRel = Math.max(0, endRel - dur);
      if (endRel <= startRel) continue;
      cueIdx += 1;
      const speaker = cleanText(s.speaker, 120).replace(/[<>]/g, '');
      const text = escapeVttText(s.caption || '');
      lines.push(String(cueIdx));
      lines.push(`${formatVttTimestamp(titleOffset + startRel)} --> ${formatVttTimestamp(titleOffset + endRel)}`);
      lines.push(speaker ? `<v ${speaker}>${text}` : text);
      lines.push('');
    }
  }
  return lines.join('\n');
}

export const FILM_ASPECT_PRESETS = Object.freeze([
  { id: '16:9-1080', label: '横屏 16:9 · 1920×1080（推荐）', width: 1920, height: 1080, aspect: '16/9' },
  { id: '16:9-720', label: '横屏 16:9 · 1280×720（轻量）', width: 1280, height: 720, aspect: '16/9' },
  { id: '9:16-1080', label: '竖屏 9:16 · 1080×1920（手机）', width: 1080, height: 1920, aspect: '9/16' },
  { id: '4:3-1440', label: '经典 4:3 · 1440×1080', width: 1440, height: 1080, aspect: '4/3' },
  { id: '1:1-1080', label: '方画幅 1:1 · 1080×1080', width: 1080, height: 1080, aspect: '1/1' },
]);

export function findAspectPreset(presetId) {
  return FILM_ASPECT_PRESETS.find(p => p.id === presetId) || FILM_ASPECT_PRESETS[0];
}

const DEFAULT_TITLE_CARD_SECONDS = 2.0;
const DEFAULT_END_CARD_SECONDS = 2.5;
const FORBIDDEN_INTERNAL_KEY_RE = new RegExp(
  '^(workId|projectId|shotId|actorId|sceneId|assetRef|sourceRef|sourceSnapshot|' +
  'storyDraftProvenance|privateNote|statementId|locked|resumed|draft|password|' +
  'token|secret|apiKey|cookie|dbPath|sqlitePath)$',
  'i',
);
const SENSITIVE_TEXT_RE = /(?:[A-Za-z]:\\|\/(?:Users|home|var|etc|tmp)\/|sqlite\b|BEGIN [A-Z ]+PRIVATE KEY|sk-[A-Za-z0-9_-]{16,})/i;

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clampSeconds(v, fallback, min = 0, max = 10) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

function cleanText(v, maxLen = 120) {
  return String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

export function isAllowedLocalAssetUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  const s = url.trim();
  if (/^https?:/i.test(s) || /^\/\//.test(s)) return false;
  if (/^data:(image\/(png|jpeg|webp|gif|avif)|audio\/[\w.+-]+);base64,/i.test(s)) return true;
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') && !s.includes('..') && !/[\r\n]/.test(s)) {
    return /\.(png|jpe?g|webp|gif|avif|mp3|wav|ogg|m4a|aac|flac|opus)$/i.test(s.split('?')[0]);
  }
  return false;
}

export function sanitizeExportFilename(title, ext = 'html') {
  const base = cleanText(title, 48)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '') || '演出成品';
  const safeExt = String(ext).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'html';
  return `${base}.${safeExt}`;
}

function checkSensitiveLeak(obj, path = '$', hits = []) {
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) checkSensitiveLeak(obj[i], `${path}[${i}]`, hits);
    return hits;
  }
  if (isRecord(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (FORBIDDEN_INTERNAL_KEY_RE.test(k)) {
        hits.push({ path: `${path}.${k}`, reason: 'FORBIDDEN_KEY', key: k });
      }
      checkSensitiveLeak(v, `${path}.${k}`, hits);
    }
    return hits;
  }
  if (typeof obj === 'string' && !obj.startsWith('data:') && SENSITIVE_TEXT_RE.test(obj)) {
    hits.push({ path, reason: 'SENSITIVE_VALUE' });
  }
  return hits;
}

/**
 * Validate a board before export and return an actionable preflight report.
 * Never mutates the input board.
 *
 * @param {object} board
 * @param {object} opts
 * @param {(shot: object) => [string, string, string]} opts.resolveShotMedia
 * @param {(clip: object, kind: string) => string} opts.resolveTimelineAsset
 * @param {string} [opts.title]
 * @param {string} [opts.credit]
 * @param {string} [opts.aspectPresetId]
 * @param {boolean} [opts.includeTitleCard]
 * @param {boolean} [opts.includeEndCard]
 * @param {number} [opts.titleDuration]
 * @param {number} [opts.endDuration]
 */
export function preflightFilmExport(board, opts = {}) {
  const {
    resolveShotMedia = () => ['', '', ''],
    resolveTimelineAsset = () => '',
    title = '',
    credit = '',
    aspectPresetId = '16:9-1080',
    includeTitleCard = true,
    includeEndCard = true,
    titleDuration = DEFAULT_TITLE_CARD_SECONDS,
    endDuration = DEFAULT_END_CARD_SECONDS,
  } = opts;

  const issues = [];
  const missingAssets = [];
  const warnings = [];
  const preset = findAspectPreset(aspectPresetId);
  const useTimeline = hasEditableTimeline(board);
  const mode = useTimeline ? 'timeline' : 'shots';

  if (!isRecord(board) || !Array.isArray(board.shots)) {
    issues.push({ code: 'INVALID_BOARD', message: '当前作品结构无效，无法导出。' });
    return {
      ok: false,
      mode,
      format: FILM_EXPORT_FORMAT,
      preset,
      duration: 0,
      contentDuration: 0,
      titleDuration: 0,
      endDuration: 0,
      hasAudio: false,
      audioPolicy: 'silent',
      audioCount: 0,
      imageCount: 0,
      assetUrls: [],
      missingAssets,
      issues,
      warnings,
      privacyOk: true,
    };
  }

  const contentDuration = useTimeline
    ? timelineDuration(board.timeline)
    : sampleBoard(board, 0).duration;

  if (contentDuration <= 0) {
    issues.push({
      code: 'EMPTY_CONTENT',
      message: useTimeline ? '独立多轨时间轴为空，请先添加片段后再导出。' : '尚未生成镜头卡，请先输入剧本并生成镜头后再导出。',
    });
  }

  const imageUrlSet = new Set();
  const audioUrlSet = new Set();
  const assetUrls = [];
  const addUrl = (url, kind) => {
    if (!url) return;
    if (!assetUrls.includes(url)) assetUrls.push(url);
    if (kind === 'audio') audioUrlSet.add(url);
    else imageUrlSet.add(url);
  };

  if (useTimeline) {
    const trackById = new Map((board.timeline.tracks || []).map(t => [t.id, t]));
    const clips = Array.isArray(board.timeline.clips) ? board.timeline.clips : [];
    for (const clip of clips) {
      const trk = trackById.get(clip.trackId);
      const kind = trk?.kind || 'subtitle';
      if (kind === 'subtitle' || !clip.assetRef) continue;
      const url = resolveTimelineAsset(clip, kind) || '';
      if (!url) {
        missingAssets.push({
          scope: 'timeline',
          clipId: clip.id,
          shotId: clip.shotId || null,
          trackLabel: trk?.label || kind,
          kind,
          field: kind === 'background' ? 'sceneId' : (kind === 'portrait' ? 'actorId' : 'sound'),
          label: cleanText(clip.label || clip.id, 60),
          reason: 'MISSING_LOCAL_ASSET',
          actionHint: kind === 'audio' ? '请在多轨面板重新绑定本地自有配乐，或留空保持静音。' : '请在多轨面板重新绑定本地图片素材，或清除该片段引用。',
        });
      } else if (!isAllowedLocalAssetUrl(url)) {
        missingAssets.push({
          scope: 'timeline',
          clipId: clip.id,
          shotId: clip.shotId || null,
          trackLabel: trk?.label || kind,
          kind,
          field: kind === 'background' ? 'sceneId' : (kind === 'portrait' ? 'actorId' : 'sound'),
          label: cleanText(clip.label || clip.id, 60),
          reason: 'UNSUPPORTED_OR_EXTERNAL_URL',
          actionHint: '为保证离线可播且不引入外部链接，请改用本地已保存素材。',
        });
      } else {
        addUrl(url, kind);
      }
    }
  } else {
    const fieldLabels = { sceneId: '背景', actorId: '立绘', sound: '配乐' };
    const kindMap = { sceneId: 'background', actorId: 'portrait', sound: 'audio' };
    board.shots.forEach((shot, idx) => {
      const media = resolveShotMedia(shot) || ['', '', ''];
      ['sceneId', 'actorId', 'sound'].forEach((field, i) => {
        if (!shot[field]) return;
        const url = media[i] || '';
        const kind = kindMap[field];
        if (!url) {
          missingAssets.push({
            scope: 'shot',
            shotIndex: idx,
            shotId: shot.id,
            trackLabel: `第 ${idx + 1} 镜 · ${fieldLabels[field]}`,
            kind,
            field,
            label: cleanText(shot.speaker || shot.text || `第 ${idx + 1} 镜`, 40),
            reason: 'MISSING_LOCAL_ASSET',
            actionHint: field === 'sound'
              ? `定位到第 ${idx + 1} 镜，重新选择本地自有配乐或设为「无配乐」。`
              : `定位到第 ${idx + 1} 镜，重新绑定${fieldLabels[field]}图片或设为「无${fieldLabels[field]}」。`,
          });
        } else if (!isAllowedLocalAssetUrl(url)) {
          missingAssets.push({
            scope: 'shot',
            shotIndex: idx,
            shotId: shot.id,
            trackLabel: `第 ${idx + 1} 镜 · ${fieldLabels[field]}`,
            kind,
            field,
            label: cleanText(shot.speaker || shot.text || `第 ${idx + 1} 镜`, 40),
            reason: 'UNSUPPORTED_OR_EXTERNAL_URL',
            actionHint: '仅支持内嵌本地图片/音频资源，请替换外链或不支持的路径。',
          });
        } else {
          addUrl(url, kind);
        }
      });
    });
  }

  if (missingAssets.length) {
    issues.push({
      code: 'MISSING_ASSET',
      message: `检测到 ${missingAssets.length} 处素材缺失或不可离线嵌入，请先修复或移除引用后再导出。`,
    });
  }

  const effTitleDur = includeTitleCard && contentDuration > 0 ? clampSeconds(titleDuration, DEFAULT_TITLE_CARD_SECONDS, 0.5, 8) : 0;
  const effEndDur = includeEndCard && contentDuration > 0 ? clampSeconds(endDuration, DEFAULT_END_CARD_SECONDS, 0.5, 10) : 0;
  const hasAudio = audioUrlSet.size > 0;
  if (!hasAudio) {
    warnings.push({
      code: 'SILENT_EXPORT',
      message: '当前作品未绑定授权本地配乐，将按静音成品导出（不会自动添加或生成任何音乐）。',
    });
  }
  if (!useTimeline && board.shots.some(s => s.wait)) {
    warnings.push({
      code: 'INTERACTIVE_WAIT_PRESERVED',
      message: '作品含「等待继续」停顿点，观众在离线播放器中可点击「继续」或拖动进度条观看。',
    });
  }

  const cleanTitle = cleanText(title || '', 80) || '未命名影像作品';
  const cleanCredit = cleanText(credit || '', 120);

  return {
    ok: issues.length === 0,
    mode,
    format: FILM_EXPORT_FORMAT,
    formatLabel: '独立离线 HTML 影像作品',
    preset,
    title: cleanTitle,
    credit: cleanCredit,
    contentDuration: Math.round(contentDuration * 1000) / 1000,
    titleDuration: effTitleDur,
    endDuration: effEndDur,
    duration: Math.round((effTitleDur + contentDuration + effEndDur) * 1000) / 1000,
    hasAudio,
    audioPolicy: hasAudio ? 'user_local_only' : 'silent',
    audioCount: audioUrlSet.size,
    imageCount: imageUrlSet.size,
    shotCount: useTimeline ? (board.timeline.clips || []).length : board.shots.length,
    assetUrls,
    missingAssets,
    issues,
    warnings,
    privacyOk: true,
    privacySummary: '仅包含公开标题、片尾署名、画面分层、字幕/台词与已绑定本地媒体；不含私有记忆、草稿、内部数据库路径或凭据。',
  };
}

/**
 * Build a strictly allowlisted public film manifest (no internal IDs or private state).
 * Always reuses direction.mjs `playbackManifest` / `timelinePlaybackManifest`.
 */
export function buildPublicFilmManifest(board, opts = {}) {
  const preflight = preflightFilmExport(board, opts);
  if (!preflight.ok) {
    const err = new Error(preflight.issues[0]?.code || 'PREFLIGHT_FAILED');
    err.code = preflight.issues[0]?.code || 'PREFLIGHT_FAILED';
    err.preflight = preflight;
    throw err;
  }

  const {
    resolveShotMedia = () => ['', '', ''],
    resolveTimelineAsset = () => '',
    exportedAt = new Date().toISOString(),
    endText = '完',
  } = opts;

  const isTimeline = preflight.mode === 'timeline';
  const base = isTimeline
    ? timelinePlaybackManifest(board, resolveTimelineAsset)
    : playbackManifest(board, resolveShotMedia);

  // Build strict allowlist payload (strip any unexpected properties defensively).
  let body;
  if (isTimeline) {
    body = {
      mode: 'timeline',
      style: String(base.work.style || 'vn'),
      duration: preflight.contentDuration,
      tracks: base.work.tracks.map(t => ({
        id: String(t.id),
        kind: String(t.kind),
        order: Number(t.order) || 0,
      })),
      clips: base.work.clips.map(c => {
        const clean = {
          id: String(c.id),
          trackId: String(c.trackId),
          kind: String(c.kind),
          start: Number(c.start) || 0,
          sourceOffset: Number(c.sourceOffset) || 0,
          duration: Number(c.duration) || 0,
          zIndex: Number.isInteger(c.zIndex) ? c.zIndex : 0,
          ref: Number.isInteger(c.ref) ? c.ref : -1,
        };
        if (c.kind === 'subtitle') {
          clean.speaker = cleanText(c.speaker, 120);
          clean.text = String(c.text ?? '');
          clean.subtitleMode = normalizeSubtitleMode(c.subtitleMode, 'fade');
        } else if (c.kind === 'background' || c.kind === 'portrait') {
          clean.camera = cleanText(c.camera, 40) || (c.kind === 'portrait' ? 'portrait' : 'medium');
          clean.transition = normalizeTransition(c.transition, 'fade');
          clean.motion = normalizeMotion(c.motion, 'none');
        }
        return clean;
      }),
    };
  } else {
    body = {
      mode: 'shots',
      style: String(base.work.style || 'vn'),
      duration: preflight.contentDuration,
      shots: base.work.shots.map((s, idx) => ({
        id: idx,
        end: Number(s.end) || 0,
        duration: Number(s.duration) || 0,
        refs: [
          Number.isInteger(s.refs?.[0]) ? s.refs[0] : -1,
          Number.isInteger(s.refs?.[1]) ? s.refs[1] : -1,
          Number.isInteger(s.refs?.[2]) ? s.refs[2] : -1,
        ],
        sound: Number.isInteger(s.sound) ? s.sound : -1,
        wait: Boolean(s.wait),
        speaker: cleanText(s.speaker, 120),
        caption: String(s.caption ?? ''),
        camera: cleanText(s.camera, 40) || 'medium',
        transition: normalizeTransition(s.transition, 'fade'),
        motion: normalizeMotion(s.motion, 'none'),
        subtitleMode: normalizeSubtitleMode(s.subtitleMode, 'fade'),
      })),
    };
  }

  const rawManifest = {
    schema: FILM_EXPORT_SCHEMA,
    format: FILM_EXPORT_FORMAT,
    title: preflight.title,
    credit: preflight.credit,
    endText: cleanText(endText, 40) || '完',
    aspect: preflight.preset.aspect,
    width: preflight.preset.width,
    height: preflight.preset.height,
    aspectPresetId: preflight.preset.id,
    exportedAt: String(exportedAt),
    ...body,
    titleDuration: preflight.titleDuration,
    endDuration: preflight.endDuration,
    contentDuration: preflight.contentDuration,
    duration: preflight.duration,
    hasAudio: preflight.hasAudio,
    audioPolicy: preflight.audioPolicy,
  };

  // Defense layer 1: explicit allowlist copy (undeclared keys dropped, count only).
  const { manifest, droppedKeyCount } = filterPublicFilmManifest(rawManifest);

  // Defense layer 2: existing blacklist + sensitive value scan.
  const leaks = checkSensitiveLeak(manifest);
  if (leaks.length) {
    const err = new Error('PRIVACY_GUARD_BLOCKED');
    err.code = 'PRIVACY_GUARD_BLOCKED';
    err.leaks = leaks;
    throw err;
  }

  return { manifest, urls: base.urls, preflight, droppedKeyCount };
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

const OFFLINE_PLAYER_CSS = `
:root{
  --paper:#faf7ef;--paper-soft:#efeadd;--surface:#fffdf8;
  --ink:#233c37;--muted:#5a5243;--pine:#24554a;--pine-deep:#193e38;
  --gold:#7d5326;--gold-bright:#b88446;--gold-soft:#f4e9cd;--rule:#d6cebc;
  color-scheme:light;
  font:14px/1.55 system-ui,'Microsoft YaHei',sans-serif;
}
*{box-sizing:border-box}
body{
  margin:0;min-height:100dvh;background:#101918;color:#f5f0e6;
  display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px
}
.film-shell{width:min(1120px,100%);display:flex;flex-direction:column;gap:12px}
.film-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:0 2px}
.film-head h1{margin:0;font-size:18px;font-family:'Noto Serif SC','Songti SC',SimSun,serif;color:#fff6db;letter-spacing:.04em}
.film-badge{font-size:12px;color:#dfc499;background:#193e38;border:1px solid #3c6b61;border-radius:999px;padding:2px 10px}
.film-viewport{
  position:relative;width:100%;max-height:74dvh;margin:0 auto;
  display:flex;align-items:center;justify-content:center;overflow:hidden;
  border-radius:12px;background:#090f0e;box-shadow:0 20px 64px #00000070;border:1px solid #2b4440
}
#stage{
  position:relative;width:100%;max-width:100%;max-height:74dvh;overflow:hidden;isolation:isolate;
  background:radial-gradient(ellipse at 72% 28%,#3b4f4b,transparent 58%),linear-gradient(155deg,#1f2d2c,#0d1514 82%);
  color:#fff;container-type:inline-size
}
#stage img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:-1;transition:transform .25s ease}
#stage #person{object-fit:contain;transform-origin:center 20%}
#stage[data-camera=wide] #person{transform:scale(.69);transform-origin:bottom}
#stage[data-camera=medium] #person{transform:scale(1.18)}
#stage[data-camera=close] img{transform:scale(1.42)}
#stage[data-camera=detail] img{transform:scale(1.75)}
#stage[data-style=film]{box-shadow:inset 0 18px 0 #07090a,inset 0 -18px 0 #07090a}
#stage[data-style=film] #subtitle{
  text-align:center;background:linear-gradient(transparent,#000d 45%);
  inset:auto 0 18px;border-radius:0;padding:5% 6% 3%
}
#stage[data-style=comic]{border:5px solid #e7e5d8}
#stage[data-style=comic] #subtitle{
  background:#fffdf3;color:#151616;border:2px solid #151616;
  border-radius:16px;width:fit-content;max-width:90%
}
#stage[data-style=comic] #name{color:#24554a}
#slate{
  position:absolute;top:4%;left:3.5%;font-size:clamp(11px,1.5cqw,14px);
  background:#0000007a;color:#f5ebd4;border-radius:5px;padding:3px 9px;backdrop-filter:blur(2px)
}
#slate:empty{display:none}
#phase-pill{
  position:absolute;top:4%;right:3.5%;z-index:6;font-size:clamp(11px,1.5cqw,13px);
  background:#193e38e6;color:#f4e9cd;border:1px solid #b88446aa;border-radius:999px;padding:2px 9px
}
#phase-pill:empty{display:none}
#subtitle{
  position:absolute;inset:auto 4% 6%;padding:3% 4%;background:#0c1413d9;border-radius:8px;
  max-height:58%;overflow:auto;overflow-wrap:anywhere;font-size:clamp(14px,3cqw,28px);
  line-height:1.45;white-space:pre-wrap;text-shadow:0 1px 3px #000
}
#subtitle[hidden]{display:none}
#name{display:block;color:#dfc499;font-size:.8em;margin-bottom:.15em;font-weight:600}
#name:empty{display:none}
#card-overlay{
  position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:12px;padding:8%;text-align:center;
  background:radial-gradient(circle at 50% 42%,#24554a48,#0b1312f0 74%);z-index:5
}
#card-overlay[hidden]{display:none}
#card-title{
  font-family:'Noto Serif SC','Songti SC',SimSun,serif;
  font-size:clamp(22px,5cqw,48px);color:#fff6db;letter-spacing:.08em;line-height:1.25
}
#card-sub{font-size:clamp(13px,2.2cqw,20px);color:#dfc499;max-width:85%}
#card-meta{font-size:clamp(11px,1.6cqw,14px);color:#b7c9c3;margin-top:6px}
.film-controls{background:#182422;border:1px solid #2b4440;border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.film-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button{
  font:inherit;font-size:14px;padding:7px 14px;border-radius:7px;
  border:1px solid #486b63;background:#203632;color:#f6efdf;cursor:pointer;white-space:nowrap
}
button:hover:enabled{background:#294943;border-color:#b88446}
button.primary{background:#b88446;border-color:#b88446;color:#1d140a;font-weight:650}
button.primary:hover:enabled{background:#cea068}
button:disabled{opacity:.55;cursor:not-allowed}
button:focus-visible,input:focus-visible{outline:3px solid #e0a85b;outline-offset:2px}
#seek{width:100%;accent-color:#b88446;cursor:pointer;margin:0}
#clock{margin-left:auto;font-variant-numeric:tabular-nums;font-size:13px;color:#dfc499}
.film-foot{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:#9eb3ad}
.oss-licenses{
  width:min(1120px,100%);margin-top:8px;border:1px solid #2b4440;
  border-radius:8px;background:#14201e;color:#c9d8d3;font-size:12px
}
.oss-licenses summary{cursor:pointer;padding:8px 12px;color:#dfc499;font-weight:600;user-select:none}
.oss-licenses-body{padding:0 12px 12px;display:grid;gap:10px}
.oss-license-block{border-top:1px dashed #2e4b45;padding-top:8px}
.oss-license-block h2{margin:0 0 4px;font-size:13px;color:#fff6db;font-family:system-ui,'Microsoft YaHei',sans-serif}
.oss-provenance{
  margin:4px 0;font-family:ui-monospace,Consolas,monospace;
  font-size:11px;line-height:1.45;color:#9eb3ad;overflow-wrap:anywhere
}
.oss-license-block pre{
  margin:4px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;
  font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.45;
  color:#b7c9c3;max-height:180px;overflow:auto;
  background:#0e1716;padding:8px;border-radius:6px;border:1px solid #243c37
}
#stage img.ken-burns-active{transition:none}
@media(max-width:680px){
  body{padding:10px;justify-content:flex-start}
  .film-head h1{font-size:16px}
  .film-bar{gap:6px}
  button{flex:1 1 auto;min-height:40px;padding:8px 10px}
  #clock{width:100%;margin-left:0;text-align:right}
}
`;

function offlineFilmPlayerRuntime(work, files, webVttText) {
  const el = id => document.getElementById(id);
  const stage = el('stage');
  const back = el('back');
  const person = el('person');
  const slate = el('slate');
  const phasePill = el('phase-pill');
  const subtitle = el('subtitle');
  const nameEl = el('name');
  const lineEl = el('line');
  const cardOverlay = el('card-overlay');
  const cardTitle = el('card-title');
  const cardSub = el('card-sub');
  const cardMeta = el('card-meta');
  const seek = el('seek');
  const clock = el('clock');
  const playBtn = el('play');
  const resumeBtn = el('resume');
  const replayBtn = el('replay');
  const muteBtn = el('mute');

  const EPS = 1e-6;
  const totalDur = Math.max(0, Number(work.duration) || 0);
  const titleDur = Math.max(0, Number(work.titleDuration) || 0);
  const contentDur = Math.max(0, Number(work.contentDuration) || 0);
  const endDur = Math.max(0, Number(work.endDuration) || 0);
  const audio = new Audio();
  audio.loop = true;

  let cur = 0;
  let playing = false;
  let muted = !work.hasAudio;
  let raf = 0;
  let last = 0;
  let music = '';
  let resumed = new Set();
  let waitingShotId = null;

  // --- OSS integration 1: mozilla/vtt.js WebVTT cue parser ---
  let vttCues = [];
  let vttEngine = 'none';
  try {
    if (typeof webVttText === 'string' && webVttText.trim() && window.WebVTT && typeof window.WebVTT.Parser === 'function') {
      const parser = new window.WebVTT.Parser(window, window.WebVTT.StringDecoder());
      parser.oncue = cue => {
        const raw = String(cue.text || '');
        const match = /^<v\s+([^>]+)>([\s\S]*)$/.exec(raw);
        vttCues.push({
          id: String(cue.id || ''),
          startTime: Number(cue.startTime) || 0,
          endTime: Number(cue.endTime) || 0,
          speaker: match ? match[1].trim() : '',
          text: match ? match[2] : raw,
        });
      };
      parser.onparsingerror = () => {};
      parser.parse(webVttText);
      parser.flush();
      vttEngine = 'vtt.js';
    }
  } catch {
    vttCues = [];
    vttEngine = 'fallback';
  }

  function findActiveVttCue(timeSec) {
    if (!vttCues.length) return null;
    for (let i = 0; i < vttCues.length; i++) {
      const c = vttCues[i];
      if (timeSec >= c.startTime - EPS && (timeSec < c.endTime - EPS || (i === vttCues.length - 1 && timeSec <= c.endTime + EPS))) {
        return c;
      }
    }
    return null;
  }

  // --- OSS integration 2: anime.js 5.1.0 per-segment timeline motion & transitions ---
  let animeEngine = 'none';
  let motionTimeline = null;
  const animeLib = window.anime;
  const hasAnime = Boolean(animeLib && typeof animeLib.createTimeline === 'function');
  const normTransition = v => (v === 'cut' || v === 'page' || v === 'wipe' || v === 'fade') ? v : 'fade';
  const normMotion = v => (v === 'ken_burns' || v === 'zoom_out' || v === 'drift' || v === 'none') ? v : 'none';
  const normSubMode = v => (v === 'instant' || v === 'fade') ? v : 'fade';
  const bgLayer = document.createElement('div');
  const actorLayer = document.createElement('div');
  // Proxy state objects driven deterministically by anime.js createTimeline().seek(ms)
  const bgAnimState = { scale: 1, x: 0, y: 0, opacity: 1, wipeRight: 0 };
  const actorAnimState = { scale: 1, x: 0, y: 0, opacity: 1, wipeRight: 0 };
  const subAnimState = { opacity: 1 };
  const cardAnimState = { opacity: 1 };

  function buildMotionVars(targetState, motion, isPortrait) {
    if (motion === 'ken_burns') return { scale: [1.0, 1.07], translateX: [0, 0], translateY: [0, 0] };
    if (motion === 'zoom_out') return { scale: [1.07, 1.0], translateX: [0, 0], translateY: [0, 0] };
    if (motion === 'drift') {
      return isPortrait
        ? { scale: [1, 1], translateX: [0, 0], translateY: [6, -4] }
        : { scale: [1, 1], translateX: [-8, 8], translateY: [0, 0] };
    }
    return { scale: [1, 1], translateX: [0, 0], translateY: [0, 0] };
  }

  function addSegmentToTimeline(tl, state, startSec, durSec, motion, transition, isPortrait) {
    const startMs = Math.max(0, Math.round(startSec * 1000));
    const durMs = Math.max(100, Math.round(durSec * 1000));
    const mVars = buildMotionVars(state, motion, isPortrait);
    // Reset + segment motion
    tl.add(state, {
      scale: mVars.scale,
      x: mVars.translateX,
      y: mVars.translateY,
      duration: durMs,
      ease: motion === 'drift' ? 'inOutSine' : 'linear',
    }, startMs);
    // Segment entry transition
    if (transition === 'cut') {
      tl.add(state, { opacity: [1, 1], wipeRight: [0, 0], duration: Math.min(20, durMs), ease: 'linear' }, startMs);
    } else if (transition === 'page') {
      const trMs = Math.max(40, Math.min(380, Math.round(durMs * 0.25)));
      const baseX = mVars.translateX[0];
      tl.add(state, {
        opacity: [0.25, 1],
        x: [baseX + 26, baseX],
        wipeRight: [0, 0],
        duration: trMs,
        ease: 'outCubic',
      }, startMs);
    } else if (transition === 'wipe') {
      const trMs = Math.max(40, Math.min(450, Math.round(durMs * 0.3)));
      tl.add(state, {
        opacity: [1, 1],
        wipeRight: [100, 0],
        duration: trMs,
        ease: 'outCubic',
      }, startMs);
    } else {
      const trMs = Math.max(40, Math.min(450, Math.round(durMs * 0.3)));
      tl.add(state, {
        opacity: [0, 1],
        wipeRight: [0, 0],
        duration: trMs,
        ease: 'outQuad',
      }, startMs);
    }
  }

  function addSubtitleSegment(tl, startSec, durSec, mode) {
    const startMs = Math.max(0, Math.round(startSec * 1000));
    const durMs = Math.max(50, Math.round(durSec * 1000));
    if (mode === 'instant') {
      tl.add(subAnimState, { opacity: [1, 1], duration: Math.min(20, durMs), ease: 'linear' }, startMs);
    } else {
      const fadeMs = Math.max(40, Math.min(250, Math.round(durMs * 0.25)));
      tl.add(subAnimState, { opacity: [0.2, 1], duration: fadeMs, ease: 'outQuad' }, startMs);
    }
  }

  function evalMotionFallback(localSec, durSec, motion, isPortrait) {
    const p = durSec > 0 ? Math.max(0, Math.min(1, localSec / durSec)) : 0;
    if (motion === 'ken_burns') return { scale: 1 + 0.07 * p, x: 0, y: 0 };
    if (motion === 'zoom_out') return { scale: 1.07 - 0.07 * p, x: 0, y: 0 };
    if (motion === 'drift') {
      const e = 0.5 - 0.5 * Math.cos(Math.PI * p);
      return isPortrait ? { scale: 1, x: 0, y: 6 - 10 * e } : { scale: 1, x: -8 + 16 * e, y: 0 };
    }
    return { scale: 1, x: 0, y: 0 };
  }

  function evalTransitionFallback(localSec, durSec, transition) {
    if (transition === 'cut') return { opacity: 1, tx: 0, clipPath: '' };
    if (transition === 'page') {
      const tr = Math.max(0.04, Math.min(0.38, durSec * 0.25));
      const p = Math.max(0, Math.min(1, localSec / tr));
      const e = 1 - Math.pow(1 - p, 3);
      return { opacity: 0.25 + 0.75 * e, tx: 26 * (1 - e), clipPath: '' };
    }
    if (transition === 'wipe') {
      const tr = Math.max(0.04, Math.min(0.45, durSec * 0.3));
      const p = Math.max(0, Math.min(1, localSec / tr));
      const e = 1 - Math.pow(1 - p, 3);
      const rightPct = Number((100 * (1 - e)).toFixed(2));
      return { opacity: 1, tx: 0, clipPath: rightPct > 0 ? `inset(0 ${rightPct}% 0 0)` : '' };
    }
    const tr = Math.max(0.04, Math.min(0.45, durSec * 0.3));
    const p = Math.max(0, Math.min(1, localSec / tr));
    const e = 1 - (1 - p) * (1 - p);
    return { opacity: e, tx: 0, clipPath: '' };
  }

  function evalSubtitleOpacityFallback(localSec, durSec, mode) {
    if (mode === 'instant') return 1;
    const tr = Math.max(0.04, Math.min(0.25, durSec * 0.25));
    const p = Math.max(0, Math.min(1, localSec / tr));
    const e = 1 - (1 - p) * (1 - p);
    return 0.2 + 0.8 * e;
  }

  function formatMotionTransform(state, motion, isPortrait, camera) {
    const camScale = camera === 'close'
      ? 1.42
      : (camera === 'detail'
        ? 1.75
        : (isPortrait ? (camera === 'wide' ? 0.69 : (camera === 'medium' ? 1.18 : 1)) : 1));
    const s = Number((state.scale || 1).toFixed(4));
    const x = Number((state.x || 0).toFixed(2));
    const y = Number((state.y || 0).toFixed(2));
    if (motion === 'none' && x === 0 && y === 0 && Math.abs(s - 1) < 1e-4) {
      return camScale === 1 ? 'none' : `scale(${camScale})`;
    }
    const totalScale = Number((camScale * s).toFixed(4));
    const parts = [];
    if (x !== 0 || y !== 0) parts.push(`translate(${x}px, ${y}px)`);
    if (Math.abs(totalScale - 1) >= 1e-4) parts.push(`scale(${totalScale})`);
    return parts.length ? parts.join(' ') : 'none';
  }

  function buildAuthorTimeline() {
    if (!hasAnime || totalDur <= 0) return null;
    const tl = animeLib.createTimeline({ autoplay: false });
    const totalMs = Math.max(100, Math.round(totalDur * 1000));
    if (titleDur > 0) {
      tl.add(cardAnimState, {
        opacity: [0.92, 1],
        duration: Math.max(100, Math.round(titleDur * 1000)),
        ease: 'outQuad',
      }, 0);
    }
    if (work.mode === 'timeline') {
      const clips = Array.isArray(work.clips)
        ? work.clips.slice().sort((a, b) => a.start - b.start || (a.zIndex || 0) - (b.zIndex || 0))
        : [];
      for (const c of clips) {
        if (c.kind === 'background') {
          addSegmentToTimeline(tl, bgAnimState, titleDur + c.start, c.duration, normMotion(c.motion), normTransition(c.transition), false);
        } else if (c.kind === 'portrait') {
          addSegmentToTimeline(
            tl, actorAnimState, titleDur + c.start, c.duration, normMotion(c.motion), normTransition(c.transition), true,
          );
        } else if (c.kind === 'subtitle') {
          addSubtitleSegment(tl, titleDur + c.start, c.duration, normSubMode(c.subtitleMode));
        }
      }
    } else {
      const shots = Array.isArray(work.shots) ? work.shots : [];
      for (const s of shots) {
        const start = Math.max(0, (Number(s.end) || 0) - (Number(s.duration) || 0));
        const dur = Math.max(0.1, Number(s.duration) || 0.1);
        const m = normMotion(s.motion);
        const tr = normTransition(s.transition);
        const sm = normSubMode(s.subtitleMode);
        addSegmentToTimeline(tl, bgAnimState, titleDur + start, dur, m, tr, false);
        addSegmentToTimeline(tl, actorAnimState, titleDur + start, dur, m, tr, true);
        addSubtitleSegment(tl, titleDur + start, dur, sm);
      }
    }
    if (endDur > 0) {
      tl.add(cardAnimState, {
        opacity: [0.88, 1],
        duration: Math.max(100, Math.round(endDur * 1000)),
        ease: 'outQuad',
      }, Math.max(0, totalMs - Math.round(endDur * 1000)));
    }
    if (typeof tl.seek === 'function') tl.seek(0);
    return tl;
  }

  try {
    motionTimeline = buildAuthorTimeline();
    if (motionTimeline) {
      back.classList.add('ken-burns-active');
      person.classList.add('ken-burns-active');
      animeEngine = `anime.js@${animeLib.version || '5.1.0'}`;
    }
  } catch {
    motionTimeline = null;
    animeEngine = 'fallback';
  }

  function syncMotionTimeline(timeSec) {
    if (!motionTimeline || typeof motionTimeline.seek !== 'function') return false;
    try {
      const targetMs = Math.max(0, Math.min(Math.round(totalDur * 1000), Math.round((Number(timeSec) || 0) * 1000)));
      motionTimeline.seek(targetMs);
      return true;
    } catch {
      return false;
    }
  }

  function applySegmentPresentation(localSec, durSec, motion, transition, subtitleMode, camera, bgOnly = null, acOnly = null) {
    const m = normMotion(motion);
    const tr = normTransition(transition);
    const sm = normSubMode(subtitleMode);
    const bgM = bgOnly ? normMotion(bgOnly.motion) : m;
    const bgTr = bgOnly ? normTransition(bgOnly.transition) : tr;
    const acM = acOnly ? normMotion(acOnly.motion) : m;
    const acTr = acOnly ? normTransition(acOnly.transition) : tr;

    const bgDur = bgOnly ? Math.max(0.1, Number(bgOnly.duration) || durSec) : Math.max(0.1, durSec);
    const acDur = acOnly ? Math.max(0.1, Number(acOnly.duration) || durSec) : Math.max(0.1, durSec);
    const bgLocal = bgOnly ? Math.max(0, bgOnly.localSec) : Math.max(0, localSec);
    const acLocal = acOnly ? Math.max(0, acOnly.localSec) : Math.max(0, localSec);

    // Deterministic segment math keeps live seek, anime.js timeline, and paused jumps identical.
    const bgMv = evalMotionFallback(bgLocal, bgDur, bgM, false);
    const bgTv = evalTransitionFallback(bgLocal, bgDur, bgTr);
    const bgState = { scale: bgMv.scale, x: bgMv.x + bgTv.tx, y: bgMv.y };

    const acMv = evalMotionFallback(acLocal, acDur, acM, true);
    const acTv = evalTransitionFallback(acLocal, acDur, acTr);
    const acState = { scale: acMv.scale, x: acMv.x + acTv.tx, y: acMv.y };

    // When anime.js is active, also keep the timeline seeked for provenance/runtime parity.
    if (motionTimeline) {
      bgAnimState.scale = bgState.scale;
      bgAnimState.x = bgState.x;
      bgAnimState.y = bgState.y;
      bgAnimState.opacity = bgTv.opacity;
      bgAnimState.wipeRight = bgTv.clipPath ? (Number.parseFloat(bgTv.clipPath.slice(8)) || 0) : 0;
      actorAnimState.scale = acState.scale;
      actorAnimState.x = acState.x;
      actorAnimState.y = acState.y;
      actorAnimState.opacity = acTv.opacity;
      actorAnimState.wipeRight = acTv.clipPath ? (Number.parseFloat(acTv.clipPath.slice(8)) || 0) : 0;
    }

    back.style.transform = formatMotionTransform(bgState, bgM, false, camera);
    back.style.opacity = String(Number(bgTv.opacity.toFixed(3)));
    back.style.clipPath = bgTv.clipPath || '';
    person.style.transform = formatMotionTransform(acState, acM, true, camera);
    person.style.opacity = String(Number(acTv.opacity.toFixed(3)));
    person.style.clipPath = acTv.clipPath || '';

    const subOpacity = evalSubtitleOpacityFallback(localSec, durSec, sm);
    subtitle.style.opacity = String(Number(subOpacity.toFixed(3)));

    stage.dataset.motion = m;
    stage.dataset.transition = tr;
    stage.dataset.subtitleMode = sm;
    stage.dataset.bgScale = String(Number(bgState.scale.toFixed(4)));
  }

  // Keep unused placeholders suppressed in strict static checks.
  void bgLayer; void actorLayer;

  stage.style.aspectRatio = work.aspect || '16/9';
  stage.dataset.style = work.style || 'vn';
  stage.dataset.motionEngine = animeEngine;
  stage.dataset.subtitleEngine = vttEngine;
  seek.max = String(totalDur || 1);

  if (muteBtn) {
    if (!work.hasAudio) {
      muteBtn.hidden = true;
    } else {
      muteBtn.hidden = false;
      muteBtn.onclick = () => {
        muted = !muted;
        audio.muted = muted;
        muteBtn.textContent = muted ? '已静音' : '声音开';
        muteBtn.setAttribute('aria-pressed', String(muted));
      };
    }
  }

  function setImg(node, url) {
    node.hidden = !url;
    if (!url) node.removeAttribute('src');
    else if (node.getAttribute('src') !== url) node.src = url;
  }

  function setAudio(url, offsetSec) {
    if (url !== music) {
      audio.pause();
      music = url;
      if (url) {
        audio.src = url;
        audio.muted = muted;
      } else {
        audio.removeAttribute('src');
      }
      if (playing && url && !muted) audio.play().catch(() => {});
    }
    if (url && Number.isFinite(audio.duration) && audio.duration > 0) {
      const target = Math.max(0, offsetSec || 0) % audio.duration;
      if (Math.abs(audio.currentTime - target) > 0.35) {
        try { audio.currentTime = target; } catch {}
      }
    }
  }

  function pickOverlap(arr) {
    if (!arr.length) return null;
    return arr.reduce((a, b) => {
      if (a.zIndex !== b.zIndex) return a.zIndex > b.zIndex ? a : b;
      if (Math.abs(a.start - b.start) > EPS) return a.start > b.start ? a : b;
      return a.id >= b.id ? a : b;
    });
  }

  function sampleShots(ct) {
    const shots = Array.isArray(work.shots) ? work.shots : [];
    if (!shots.length) return { shot: null, index: -1, waiting: false, contentTime: 0, audioOffset: 0 };
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const start = s.end - s.duration;
      const waiting = ct >= s.end - EPS && Boolean(s.wait) && !resumed.has(s.id);
      if (ct < s.end - EPS || waiting || i === shots.length - 1) {
        const clamped = Math.min(s.end, Math.max(start, ct));
        let audioOffset = Math.max(0, clamped - start);
        for (let j = i - 1; s.sound >= 0 && j >= 0 && shots[j].sound === s.sound; j--) {
          audioOffset += shots[j].duration;
        }
        return { shot: s, index: i, waiting, contentTime: clamped, audioOffset };
      }
    }
    const lastShot = shots[shots.length - 1];
    return { shot: lastShot, index: shots.length - 1, waiting: false, contentTime: contentDur, audioOffset: 0 };
  }

  function sampleMulti(ct) {
    const byKind = { background: [], portrait: [], subtitle: [], audio: [] };
    for (const c of work.clips || []) {
      const end = c.start + c.duration;
      if (contentDur > 0 && ct >= c.start - EPS && (ct < end - EPS || (ct >= contentDur - EPS && end >= contentDur - EPS))) {
        if (byKind[c.kind]) byKind[c.kind].push(c);
      }
    }
    return {
      bg: pickOverlap(byKind.background),
      ac: pickOverlap(byKind.portrait),
      sb: pickOverlap(byKind.subtitle),
      au: pickOverlap(byKind.audio),
    };
  }

  let lastCueSignature = '';

  function applySubtitle(speaker, text, subtitleMode = 'fade', subLocalSec = 0, subDurSec = 1) {
    const hasSub = Boolean(speaker || text);
    subtitle.hidden = !hasSub;
    nameEl.textContent = speaker || '';
    lineEl.textContent = text || '';
    const sm = normSubMode(subtitleMode);
    if (hasSub) {
      if (sm === 'instant') {
        subtitle.style.opacity = '1';
      } else {
        const op = evalSubtitleOpacityFallback(subLocalSec, subDurSec, sm);
        subtitle.style.opacity = String(Number(op.toFixed(3)));
        const sig = `${speaker || ''}\u0000${text || ''}`;
        if (sig !== lastCueSignature && playing && animeLib && typeof animeLib.animate === 'function') {
          try {
            animeLib.animate(subtitle, { opacity: [0.2, 1], duration: Math.min(250, Math.round(subDurSec * 250)), ease: 'outQuad' });
          } catch {}
        }
      }
    } else {
      subtitle.style.opacity = '0';
    }
    lastCueSignature = `${speaker || ''}\u0000${text || ''}`;
  }

  function pause() {
    playing = false;
    cancelAnimationFrame(raf);
    audio.pause();
    playBtn.textContent = cur >= totalDur - EPS && totalDur > 0 ? '重播' : '播放';
  }

  function show(timeSec) {
    cur = Math.min(totalDur, Math.max(0, Number(timeSec) || 0));
    seek.value = String(cur);
    clock.textContent = `${cur.toFixed(1)} / ${totalDur.toFixed(1)} 秒`;
    waitingShotId = null;
    resumeBtn.hidden = true;
    playBtn.hidden = false;
    syncMotionTimeline(cur);

    const inTitle = titleDur > 0 && cur < titleDur - EPS;
    const inEnd = endDur > 0 && cur >= titleDur + contentDur - EPS && cur <= totalDur + EPS;

    if (inTitle) {
      cardOverlay.hidden = false;
      subtitle.hidden = true;
      setImg(back, '');
      setImg(person, '');
      back.style.transform = '';
      back.style.clipPath = '';
      person.style.transform = '';
      person.style.clipPath = '';
      setAudio('', 0);
      slate.textContent = '';
      phasePill.textContent = '片头';
      cardTitle.textContent = work.title || '影像作品';
      cardSub.textContent = work.credit || `${work.width}×${work.height} · ${work.hasAudio ? '含授权本地配乐' : '静音版本'}`;
      cardMeta.textContent = `总时长 ${totalDur.toFixed(1)} 秒 · 离线独立回放包`;
      stage.dataset.phase = 'title';
      stage.dataset.motion = 'none';
      stage.dataset.transition = 'fade';
      stage.dataset.subtitleMode = 'fade';
      return;
    }

    if (inEnd && cur >= titleDur + contentDur - EPS) {
      cardOverlay.hidden = false;
      subtitle.hidden = true;
      setImg(back, '');
      setImg(person, '');
      back.style.transform = '';
      back.style.clipPath = '';
      person.style.transform = '';
      person.style.clipPath = '';
      setAudio('', 0);
      slate.textContent = '';
      phasePill.textContent = '片尾';
      cardTitle.textContent = work.endText || '完';
      cardSub.textContent = work.title || '';
      cardMeta.textContent = work.credit ? `${work.credit} · 感谢观看` : '感谢观看';
      stage.dataset.phase = 'end';
      stage.dataset.motion = 'none';
      stage.dataset.transition = 'fade';
      stage.dataset.subtitleMode = 'fade';
      if (cur >= totalDur - EPS && playing) pause();
      return;
    }

    cardOverlay.hidden = true;
    phasePill.textContent = '';
    stage.dataset.phase = 'content';
    const ct = Math.min(contentDur, Math.max(0, cur - titleDur));
    const vttCue = findActiveVttCue(cur);

    if (work.mode === 'timeline') {
      const { bg, ac, sb, au } = sampleMulti(ct);
      setImg(back, bg && bg.ref >= 0 ? (files[bg.ref] || '') : '');
      setImg(person, ac && ac.ref >= 0 ? (files[ac.ref] || '') : '');
      const cam = bg?.camera || ac?.camera || '';
      stage.dataset.camera = cam;
      slate.textContent = '独立多轨';
      const subMode = normSubMode(sb?.subtitleMode);
      const subLocal = sb ? Math.max(0, ct - sb.start) : 0;
      const subDur = sb ? Math.max(0.1, sb.duration) : 1;
      applySegmentPresentation(
        subLocal,
        subDur,
        bg?.motion || ac?.motion || 'none',
        bg?.transition || ac?.transition || 'fade',
        subMode,
        cam,
        bg ? { motion: bg.motion, transition: bg.transition, duration: bg.duration, localSec: Math.max(0, ct - bg.start) } : null,
        ac ? { motion: ac.motion, transition: ac.transition, duration: ac.duration, localSec: Math.max(0, ct - ac.start) } : null,
      );
      const speaker = vttCue ? (vttCue.speaker || sb?.speaker || '') : (sb?.speaker || '');
      const text = vttCue ? vttCue.text : (sb?.text || '');
      applySubtitle(speaker, text, subMode, subLocal, subDur);
      const songUrl = au && au.ref >= 0 ? (files[au.ref] || '') : '';
      const songOffset = au ? ((au.sourceOffset || 0) + Math.max(0, ct - au.start)) : 0;
      setAudio(songUrl, songOffset);
    } else {
      const { shot, index, waiting, contentTime, audioOffset } = sampleShots(ct);
      if (waiting && shot) {
        cur = Math.min(totalDur, titleDur + contentTime);
        seek.value = String(cur);
        clock.textContent = `${cur.toFixed(1)} / ${totalDur.toFixed(1)} 秒`;
        waitingShotId = shot.id;
        pause();
        resumeBtn.hidden = false;
        playBtn.hidden = true;
      }
      const bgUrl = shot && shot.refs[0] >= 0 ? (files[shot.refs[0]] || '') : '';
      const acUrl = shot && shot.refs[1] >= 0 ? (files[shot.refs[1]] || '') : '';
      const songUrl = shot && shot.refs[2] >= 0 ? (files[shot.refs[2]] || '') : '';
      setImg(back, bgUrl);
      setImg(person, acUrl);
      const cam = shot?.camera || '';
      stage.dataset.camera = cam;
      slate.textContent = shot ? `第 ${index + 1} 镜` : '';
      const shotStart = shot ? Math.max(0, shot.end - shot.duration) : 0;
      const shotLocal = shot ? Math.max(0, contentTime - shotStart) : 0;
      const shotDur = shot ? Math.max(0.1, shot.duration) : 1;
      const subMode = normSubMode(shot?.subtitleMode);
      applySegmentPresentation(
        shotLocal,
        shotDur,
        shot?.motion || 'none',
        shot?.transition || 'fade',
        subMode,
        cam,
      );
      const speaker = vttCue ? (vttCue.speaker || shot?.speaker || '') : (shot?.speaker || '');
      const text = vttCue ? vttCue.text : (shot?.caption || '');
      applySubtitle(speaker, text, subMode, shotLocal, shotDur);
      setAudio(songUrl, audioOffset);
    }

    if (cur >= totalDur - EPS && playing && !waitingShotId) pause();
  }

  function tick(now) {
    if (!playing) return;
    const dt = Math.max(0, Math.min(0.25, (now - last) / 1000));
    last = now;
    show(cur + dt);
    if (playing) raf = requestAnimationFrame(tick);
  }

  function start() {
    if (playing || !totalDur) return;
    if (waitingShotId !== null) return;
    if (cur >= totalDur - EPS) {
      resumed = new Set();
      cur = 0;
    }
    playing = true;
    playBtn.textContent = '暂停';
    last = performance.now();
    if (music && !muted) audio.play().catch(() => {});
    raf = requestAnimationFrame(tick);
  }

  function seekTo(val) {
    pause();
    const t = Math.min(totalDur, Math.max(0, Number(val) || 0));
    if (work.mode !== 'timeline' && Array.isArray(work.shots)) {
      const ct = Math.max(0, t - titleDur);
      resumed = new Set(work.shots.filter(s => s.wait && s.end <= ct && s.end < contentDur).map(s => s.id));
    }
    show(t);
  }

  playBtn.onclick = () => {
    if (playing) pause();
    else if (cur >= totalDur - EPS) { resumed = new Set(); show(0); start(); }
    else start();
  };
  resumeBtn.onclick = () => {
    if (waitingShotId !== null) resumed.add(waitingShotId);
    waitingShotId = null;
    show(cur);
    start();
  };
  replayBtn.onclick = () => {
    pause();
    resumed = new Set();
    show(0);
    start();
  };
  seek.oninput = e => seekTo(e.target.value);
  document.addEventListener('keydown', e => {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (waitingShotId !== null) resumeBtn.click();
      else playBtn.click();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
  });

  show(0);
  // Expose read-only inspection hook for automated offline verification.
  window.__P1_FILM__ = Object.freeze({
    schema: work.schema,
    format: work.format,
    duration: totalDur,
    width: work.width,
    height: work.height,
    aspect: work.aspect,
    hasAudio: Boolean(work.hasAudio),
    audioPolicy: work.audioPolicy,
    motionEngine: animeEngine,
    subtitleEngine: vttEngine,
    vttCueCount: vttCues.length,
    getVttCues: () => vttCues.map(c => ({ ...c })),
    seekTo,
    play: start,
    pause,
    replay: () => replayBtn.click(),
    getTime: () => cur,
    getPhase: () => stage.dataset.phase || '',
  });
}

function escapeScriptClose(src) {
  return String(src ?? '').replace(/<\/(script)/gi, '<\\/$1');
}

/**
 * Render a complete, self-contained offline HTML film package string.
 * Zero external requests, zero fonts/CDN fetches, all assets embedded as data URLs.
 * Integrates vendored anime.js (MIT) and mozilla/vtt.js (Apache-2.0) inline with license footer.
 */
export function renderOfflineFilmHtml(manifest, embeddedDataUrls = [], options = {}) {
  if (!isRecord(manifest) || manifest.schema !== FILM_EXPORT_SCHEMA) {
    const err = new Error('INVALID_FILM_MANIFEST');
    err.code = 'INVALID_FILM_MANIFEST';
    throw err;
  }
  // Defense layer 1: explicit allowlist copy strips undeclared keys before rendering.
  const { manifest: safeManifest } = filterPublicFilmManifest(manifest);
  // Defense layer 2: existing blacklist + sensitive value scan (check original input
  // as well so forbidden keys or secrets cannot slip silently into callers' audits).
  const leaks = checkSensitiveLeak(manifest);
  if (leaks.length) {
    const err = new Error('PRIVACY_GUARD_BLOCKED');
    err.code = 'PRIVACY_GUARD_BLOCKED';
    err.leaks = leaks;
    throw err;
  }
  const safeLeaks = checkSensitiveLeak(safeManifest);
  if (safeLeaks.length) {
    const err = new Error('PRIVACY_GUARD_BLOCKED');
    err.code = 'PRIVACY_GUARD_BLOCKED';
    err.leaks = safeLeaks;
    throw err;
  }
  for (const dataUrl of embeddedDataUrls) {
    if (typeof dataUrl !== 'string' || !/^data:(image\/(png|jpeg|webp|gif|avif)|audio\/[\w.+-]+);base64,/i.test(dataUrl)) {
      const err = new Error('INVALID_EMBEDDED_ASSET');
      err.code = 'INVALID_EMBEDDED_ASSET';
      throw err;
    }
  }
  const needsDefaults = !options || (!options.animeJs && !options.vttJs);
  const loaded = needsDefaults && typeof options?.loadVendorBundles === 'function' ? options.loadVendorBundles() : null;
  const defaults = isRecord(loaded) ? loaded : {};
  const animeJs = typeof options?.animeJs === 'string' ? options.animeJs : (defaults.animeJs || '');
  const animeLicense = typeof options?.animeLicense === 'string' && options.animeLicense.trim()
    ? options.animeLicense.trim()
    : (defaults.animeLicense?.trim() || DEFAULT_ANIME_MIT_NOTICE);
  const vttJs = typeof options?.vttJs === 'string' ? options.vttJs : (defaults.vttJs || '');
  const vttLicense = typeof options?.vttLicense === 'string' && options.vttLicense.trim()
    ? options.vttLicense.trim()
    : (defaults.vttLicense?.trim() || DEFAULT_VTT_APACHE_NOTICE);

  const webVttText = buildWebVttFromManifest(safeManifest, { offsetByTitleCard: true });
  const titleEsc = escapeHtml(safeManifest.title);
  const audioLabel = safeManifest.hasAudio ? '含已授权本地配乐' : '静音版本（未绑定配乐）';
  const payloadJson = safeJsonForScript({ work: safeManifest, files: embeddedDataUrls, webVtt: webVttText });
  const csp = "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';";
  const animeScriptTag = animeJs ? `<script>\n${escapeScriptClose(animeJs)}\n</script>` : '';
  const vttScriptTag = vttJs ? `<script>\n${escapeScriptClose(vttJs)}\n</script>` : '';

  const animeMeta = VENDOR_OSS_ASSETS.animejs;
  const vttMeta = VENDOR_OSS_ASSETS.vttjs;
  const animeProvenance = [
    animeMeta.repoUrl,
    `commit ${animeMeta.commit} (${animeMeta.commitDate})`,
    `${animeMeta.sourcePath} (package ${animeMeta.packageVersion}, banner ${animeMeta.distBanner})`,
    `blob ${animeMeta.gitBlobSha}`,
    `${animeMeta.bytes} bytes`,
    `sha256 ${animeMeta.sha256}`,
    `${animeMeta.licenseSourcePath} blob ${animeMeta.licenseGitBlobSha}` +
      ` (${animeMeta.licenseBytes} bytes, sha256 ${animeMeta.licenseSha256})`,
  ].join(' | ');
  const vttProvenance = [
    vttMeta.repoUrl,
    `commit ${vttMeta.commit} (${vttMeta.commitDate})`,
    `${vttMeta.sourcePath} (package ${vttMeta.packageVersion}, banner ${vttMeta.distBanner})`,
    `blob ${vttMeta.gitBlobSha}`,
    `${vttMeta.bytes} bytes`,
    `sha256 ${vttMeta.sha256}`,
    `${vttMeta.licenseSourcePath} blob ${vttMeta.licenseGitBlobSha}` +
      ` (${vttMeta.licenseBytes} bytes, sha256 ${vttMeta.licenseSha256})`,
  ].join(' | ');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${titleEsc} · 离线影像</title>
<style>${OFFLINE_PLAYER_CSS}</style>
</head>
<body class="player">
<div class="film-shell">
  <header class="film-head">
    <h1>${titleEsc}</h1>
    <span class="film-badge">独立离线 HTML 影像作品 · ${safeManifest.width}×${safeManifest.height} · ${audioLabel}</span>
  </header>
  <main class="film-viewport">
    <div id="stage" role="region" aria-label="影像播放画面">
      <img id="back" hidden alt="">
      <img id="person" hidden alt="">
      <span id="slate"></span>
      <span id="phase-pill"></span>
      <div id="subtitle" hidden><b id="name"></b><div id="line"></div></div>
      <div id="card-overlay" hidden>
        <div id="card-title"></div>
        <div id="card-sub"></div>
        <div id="card-meta"></div>
      </div>
    </div>
  </main>
  <section class="film-controls" aria-label="播放控制">
    <input id="seek" type="range" min="0" step="any" value="0" aria-label="定位播放时间">
    <div class="film-bar">
      <button id="replay" type="button">回放</button>
      <button id="play" type="button" class="primary">播放</button>
      <button id="resume" type="button" class="primary" hidden>继续</button>
      <button id="mute" type="button" aria-pressed="false" hidden>声音开</button>
      <output id="clock" aria-live="off">0.0 / ${Number(safeManifest.duration || 0).toFixed(1)} 秒</output>
    </div>
  </section>
  <footer class="film-foot">
    <span>本地完全离线可播 · 零外链 · 不含私有草稿或内部路径</span>
    <span>格式：独立离线 HTML 影像作品</span>
  </footer>
  <details class="oss-licenses" id="oss-licenses">
    <summary>开源许可声明 (OSS Licenses) · anime.js (MIT) &amp; mozilla/vtt.js (Apache-2.0)</summary>
    <div class="oss-licenses-body">
      <section class="oss-license-block">
        <h2>anime.js ${escapeHtml(animeMeta.packageVersion)} — MIT License</h2>
        <div>${escapeHtml(animeMeta.copyright)} · 用于离线时间轴平滑补间、Ken-Burns 缓动与字幕淡入。</div>
        <div class="oss-provenance">${escapeHtml(animeProvenance)}</div>
        <pre>${escapeHtml(animeLicense)}</pre>
      </section>
      <section class="oss-license-block">
        <h2>
          mozilla/vtt.js (package ${escapeHtml(vttMeta.packageVersion)}
          / bundle banner ${escapeHtml(vttMeta.distBanner)}) — Apache License 2.0
        </h2>
        <div>${escapeHtml(vttMeta.copyright)} · 用于离线 WebVTT 字幕解析与时间轴对齐。${escapeHtml(vttMeta.bannerNote)}</div>
        <div class="oss-provenance">${escapeHtml(vttProvenance)}</div>
        <pre>${escapeHtml(vttLicense)}</pre>
      </section>
    </div>
  </details>
</div>
${vttScriptTag}
${animeScriptTag}
<script>
(function(){
  const payload = ${payloadJson};
  (${offlineFilmPlayerRuntime.toString()})(payload.work, payload.files, payload.webVtt);
})();
</script>
</body>
</html>`;
}
