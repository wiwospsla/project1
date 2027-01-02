// Browser-side read-only SceneData/board -> Canvas2D -> WebCodecs VP9 -> mp4/webm muxer exporter.
// Never writes KV; only POSTs plan/apply receipts to /api/director/video-export.
// Line width <= 140 columns.

import { makeBoard, sampleBoard } from '/core/direction.mjs';
import { applyStyleTokensCss } from '/style_tokens_client.js';
import {
  ArrayBufferTarget as Mp4Target,
  Muxer as Mp4Muxer,
} from '/vendor/mp4-muxer/mp4-muxer.js';
import {
  ArrayBufferTarget as WebmTarget,
  Muxer as WebmMuxer,
} from '/vendor/webm-muxer/webm-muxer.js';

const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 368;
const DEFAULT_FPS = 24;
const DEFAULT_BITRATE = 800_000;
const VP9_CODEC = 'vp09.00.10.08';
const SAMPLE_SCRIPT = [
  '旅人（微笑）：夜风从星落湖面吹过。',
  '守灯人（点头）：灯塔已经点亮，准备启程。',
].join('\n');

const SHOT_BG_PALETTE = [
  '#111827',
  '#172033',
  '#1b1e2e',
  '#13222b',
  '#221b2c',
  '#182420',
];

const elStatus = document.getElementById('ve-status');
const elSummary = document.getElementById('ve-summary');
const elSpec = document.getElementById('ve-spec');
const elCanvas = document.getElementById('ve-canvas');
const elBtnMp4 = document.getElementById('btn-export-mp4');
const elBtnWebm = document.getElementById('btn-export-webm');
const elBtnSample = document.getElementById('btn-load-sample');
const elReceipt = document.getElementById('ve-receipt');
const elDownloadWrap = document.getElementById('ve-download-wrap');
const elDownloadLink = document.getElementById('ve-download-link');
const ctx2d = elCanvas ? elCanvas.getContext('2d') : null;

let activeBoard = null;
let exportConfig = {
  width: DEFAULT_WIDTH,
  height: DEFAULT_HEIGHT,
  fps: DEFAULT_FPS,
  title: 'p1-video-export',
};
let busy = false;

function setStatus(text, kind = 'info') {
  if (!elStatus) return;
  elStatus.textContent = text;
  elStatus.dataset.kind = kind;
}

function setBusy(flag) {
  busy = flag;
  if (elBtnMp4) elBtnMp4.disabled = flag || !activeBoard?.shots?.length;
  if (elBtnWebm) elBtnWebm.disabled = flag || !activeBoard?.shots?.length;
}

function roundDim16(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 16 || n > 3840) return fallback;
  return Math.max(16, Math.min(3840, Math.round(n / 16) * 16));
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function wrapTextLines(ctx, text, maxWidth) {
  const chars = Array.from(String(text || ''));
  const lines = [];
  let line = '';
  for (const ch of chars) {
    if (ch === '\n') {
      lines.push(line);
      line = '';
      continue;
    }
    const test = line + ch;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = ch;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function drawFrame(board, seconds, width, height) {
  if (!ctx2d || !board) return;
  const sample = sampleBoard(board, seconds);
  const idx = sample.index >= 0 ? sample.index : 0;
  const shot = sample.shot || { speaker: '', text: '无镜头数据', caption: '无镜头数据' };
  const bg = SHOT_BG_PALETTE[idx % SHOT_BG_PALETTE.length];

  ctx2d.fillStyle = bg;
  ctx2d.fillRect(0, 0, width, height);

  ctx2d.fillStyle = 'rgba(103, 184, 255, 0.14)';
  ctx2d.fillRect(0, 0, width, 44);
  ctx2d.strokeStyle = 'rgba(154, 167, 189, 0.35)';
  ctx2d.lineWidth = 1;
  ctx2d.beginPath();
  ctx2d.moveTo(0, 44);
  ctx2d.lineTo(width, 44);
  ctx2d.stroke();

  ctx2d.fillStyle = '#e6edf7';
  ctx2d.font = 'bold 16px system-ui, "PingFang SC", sans-serif';
  const totalShots = board.shots.length;
  ctx2d.fillText(`镜头 ${idx + 1} / ${totalShots}`, 20, 28);

  const timeText = `${sample.seconds.toFixed(2)}s / ${sample.duration.toFixed(2)}s`;
  ctx2d.fillStyle = '#9aa7bd';
  ctx2d.font = '14px system-ui, monospace';
  const tw = ctx2d.measureText(timeText).width;
  ctx2d.fillText(timeText, width - tw - 20, 28);

  // Subtitle card at bottom
  const boxH = Math.round(height * 0.34);
  const boxY = height - boxH - 18;
  ctx2d.fillStyle = 'rgba(11, 15, 23, 0.88)';
  ctx2d.fillRect(20, boxY, width - 40, boxH);
  ctx2d.strokeStyle = '#3b4f70';
  ctx2d.lineWidth = 1.5;
  ctx2d.strokeRect(20, boxY, width - 40, boxH);

  const speaker = shot.speaker || '旁白';
  ctx2d.fillStyle = '#67b8ff';
  ctx2d.font = 'bold 16px system-ui, "PingFang SC", sans-serif';
  ctx2d.fillText(speaker, 36, boxY + 28);

  const caption = shot.caption || shot.text || '';
  ctx2d.fillStyle = '#e6edf7';
  ctx2d.font = '18px system-ui, "PingFang SC", sans-serif';
  const lines = wrapTextLines(ctx2d, caption, width - 72);
  lines.slice(0, 3).forEach((ln, i) => {
    ctx2d.fillText(ln, 36, boxY + 58 + i * 24);
  });

  // Deterministic progress bar
  const ratio = sample.duration > 0 ? Math.min(1, Math.max(0, sample.seconds / sample.duration)) : 0;
  ctx2d.fillStyle = '#253248';
  ctx2d.fillRect(0, height - 6, width, 6);
  ctx2d.fillStyle = '#67b8ff';
  ctx2d.fillRect(0, height - 6, Math.round(width * ratio), 6);
}

function boardFromUrlParams() {
  const params = new URLSearchParams(location.search);
  const width = roundDim16(params.get('width'), DEFAULT_WIDTH);
  const height = roundDim16(params.get('height'), DEFAULT_HEIGHT);
  const rawFps = Number(params.get('fps'));
  const fps = Number.isInteger(rawFps) && rawFps >= 1 && rawFps <= 120 ? rawFps : DEFAULT_FPS;
  const title = (params.get('title') || 'p1-video-export').trim().slice(0, 80) || 'p1-video-export';
  exportConfig = { width, height, fps, title };

  const boardParam = params.get('board');
  if (boardParam) {
    try {
      const parsed = JSON.parse(boardParam);
      if (parsed && Array.isArray(parsed.shots) && parsed.shots.length) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  const scriptParam = params.get('script');
  if (scriptParam) {
    const b = makeBoard(scriptParam, { style: 'film' });
    return b.shots.length ? b : null;
  }
  return null;
}

async function fetchReadOnlyBoard() {
  const fromUrl = boardFromUrlParams();
  if (fromUrl) return fromUrl;

  for (const url of ['/api/director/state', '/api/board']) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) continue;
      const data = await res.json();
      const cand = data?.board || data?.sceneData?.manifest || data?.director?.board || null;
      if (cand && Array.isArray(cand.shots) && cand.shots.length > 0) {
        return cand;
      }
    } catch {
      // ignore and fall through
    }
  }
  return null;
}

function updateSummary() {
  if (elCanvas) {
    elCanvas.width = exportConfig.width;
    elCanvas.height = exportConfig.height;
  }
  if (elSpec) {
    elSpec.textContent = `${exportConfig.width}×${exportConfig.height} · ${exportConfig.fps} fps · VP9 (${VP9_CODEC})`;
  }
  if (!activeBoard || !activeBoard.shots?.length) {
    if (elSummary) elSummary.textContent = '暂无可导出的分镜数据';
    if (elBtnSample) elBtnSample.hidden = false;
    setStatus('未检测到分镜数据，可点击「载入示例分镜」预览并导出。', 'info');
    setBusy(false);
    return;
  }
  if (elBtnSample) elBtnSample.hidden = true;
  const dur = sampleBoard(activeBoard, 0).duration;
  const frames = Math.max(1, Math.round(dur * exportConfig.fps));
  if (elSummary) {
    elSummary.textContent = `${activeBoard.shots.length} 镜 · ${dur.toFixed(2)}s · ${frames} 帧（只读）`;
  }
  drawFrame(activeBoard, 0, exportConfig.width, exportConfig.height);
  setStatus('已就绪：点击「导出 mp4」或「导出 webm」开始编码。', 'ok');
  setBusy(false);
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({ ok: false, code: 'BAD_JSON' }));
  return { status: res.status, json };
}

async function encodeWithWebCodecs(board, container, plan) {
  if (typeof VideoEncoder !== 'function' || typeof VideoFrame !== 'function') {
    throw new Error('当前浏览器不支持 WebCodecs VideoEncoder');
  }
  const { width, height, fps, frameCount } = plan;
  const config = {
    codec: VP9_CODEC,
    width,
    height,
    bitrate: DEFAULT_BITRATE,
    framerate: fps,
  };
  const support = await VideoEncoder.isConfigSupported(config);
  if (!support.supported) {
    throw new Error(`浏览器不支持 VP9 编码配置: ${width}x${height} ${VP9_CODEC}`);
  }

  let muxer;
  let target;
  if (container === 'mp4') {
    target = new Mp4Target();
    muxer = new Mp4Muxer({
      target,
      video: { codec: 'vp9', width, height },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });
  } else {
    target = new WebmTarget();
    muxer = new WebmMuxer({
      target,
      video: { codec: 'V_VP9', width, height, frameRate: fps },
      firstTimestampBehavior: 'offset',
    });
  }

  let encodeError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => { encodeError = err; },
  });
  encoder.configure(config);

  const frameDurUs = Math.round(1_000_000 / fps);
  for (let i = 0; i < frameCount; i += 1) {
    if (encodeError) throw encodeError;
    const timestampUs = Math.round((i * 1_000_000) / fps);
    const sec = i / fps;
    drawFrame(board, sec, width, height);
    const vf = new VideoFrame(elCanvas, { timestamp: timestampUs, duration: frameDurUs });
    const keyFrame = i === 0 || i % Math.max(1, fps) === 0;
    encoder.encode(vf, { keyFrame });
    vf.close();
  }

  await encoder.flush();
  encoder.close();
  if (encodeError) throw encodeError;
  muxer.finalize();
  return new Uint8Array(target.buffer);
}

async function runExport(container) {
  if (busy || !activeBoard?.shots?.length) return;
  setBusy(true);
  if (elDownloadWrap) elDownloadWrap.hidden = true;
  if (elReceipt) elReceipt.hidden = true;

  try {
    setStatus(`正在生成 ${container} 导出计划（只读预演）…`);
    const planResp = await postJson('/api/director/video-export', {
      op: 'plan',
      board: activeBoard,
      container,
      fps: exportConfig.fps,
      width: exportConfig.width,
      height: exportConfig.height,
      title: exportConfig.title,
    });
    if (!planResp.json?.ok) {
      throw new Error(`plan 失败: ${planResp.json?.code || planResp.status} ${planResp.json?.message || ''}`);
    }
    const { planId, plan } = planResp.json;
    setStatus(`正在编码 ${container}（${plan.frameCount} 帧，${plan.width}×${plan.height}@${plan.fps}fps）…`);
    const bytes = await encodeWithWebCodecs(activeBoard, container, plan);

    setStatus(`编码完成（${bytes.byteLength} bytes），正在提交回执…`);
    const commandId = `${planId}-${Date.now().toString(36)}`;
    const applyResp = await postJson('/api/director/video-export', {
      op: 'apply',
      planId,
      plan,
      commandId,
      dataBase64: bytesToBase64(bytes),
    });
    if (!applyResp.json?.ok) {
      throw new Error(`apply 失败: ${applyResp.json?.code || applyResp.status} ${applyResp.json?.message || ''}`);
    }

    const { receipt, artifact, replayed, studioRev } = applyResp.json;
    window.__P1_LAST_VIDEO_EXPORT__ = applyResp.json;
    if (elReceipt) {
      elReceipt.textContent = JSON.stringify({ replayed, studioRev, receipt, artifact }, null, 2);
      elReceipt.hidden = false;
    }
    if (elDownloadLink && elDownloadWrap && artifact?.url) {
      elDownloadLink.href = artifact.url;
      elDownloadLink.textContent = `打开 ${artifact.filename}（${artifact.bytes} bytes）`;
      elDownloadWrap.hidden = false;
    }
    setStatus(
      `导出成功：${container.toUpperCase()} · ${artifact.width}×${artifact.height}`
      + ` · ${artifact.durationMs}ms · ${artifact.frameCount} 帧 · studioRev=${studioRev}`,
      'ok',
    );
  } catch (err) {
    setStatus(`导出失败：${err?.message || String(err)}`, 'error');
    window.__P1_LAST_VIDEO_EXPORT__ = { ok: false, error: err?.message || String(err) };
  } finally {
    setBusy(false);
  }
}

async function boot() {
  try {
    await fetch('/api/style/tokens?format=css')
      .then((r) => (r.ok ? r.text() : ''))
      .then((css) => { if (css) applyStyleTokensCss(css); })
      .catch(() => {});
  } catch {
    // ignore optional theme token fetch
  }
  activeBoard = await fetchReadOnlyBoard();
  updateSummary();
  if (elBtnMp4) elBtnMp4.addEventListener('click', () => runExport('mp4'));
  if (elBtnWebm) elBtnWebm.addEventListener('click', () => runExport('webm'));
  if (elBtnSample) {
    elBtnSample.addEventListener('click', () => {
      activeBoard = makeBoard(SAMPLE_SCRIPT, { style: 'film' });
      updateSummary();
    });
  }
}

boot();
