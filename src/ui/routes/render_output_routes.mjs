// Read-only route for multi-format RendererDelegate preview/export.
// POST /api/director/render-output — never writes KV or runs transactions.
// Line width <= 140 columns.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VENDOR_OSS_ASSETS } from '../../core/film_export.mjs';
import {
  composeSceneData,
  listRegisteredRenderers,
  renderOutputWithFallback,
} from '../../core/renderer_outputs.mjs';
import { registerTheatreRenderer } from '../../core/theatre_renderer.mjs';
import { applyVideoExport, planVideoExport } from '../../core/video_export.mjs';

const RENDER_OUTPUT_PATH = '/api/director/render-output';
const VIDEO_EXPORT_PATH = '/api/director/video-export';
const VIDEO_EXPORT_FILE_PREFIX = '/api/director/video-export/file/';
const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'static');
const REPO_ROOT = resolve(STATIC_DIR, '..', '..', '..');
const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5.-]{1,96}\.(mp4|webm)$/;
const videoExportPlanCache = new Map();
const videoExportStateCache = new Map();
const videoExportFileIndex = new Map();
const MAX_VIDEO_EXPORT_CACHE = 64;

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

let cachedVendorBundles = null;

function vendorUrlToDiskPath(urlPath) {
  const rel = String(urlPath || '').replace(/^\/+/, '');
  return join(STATIC_DIR, ...rel.split('/'));
}

export function loadVendorBundlesFromDisk() {
  if (cachedVendorBundles) return cachedVendorBundles;
  const readAsset = (urlPath) => {
    try {
      return readFileSync(vendorUrlToDiskPath(urlPath), 'utf8');
    } catch {
      return '';
    }
  };
  const animeJs = readAsset(VENDOR_OSS_ASSETS.animejs.url);
  const animeLicense = readAsset(VENDOR_OSS_ASSETS.animejs.licenseUrl);
  const vttJs = readAsset(VENDOR_OSS_ASSETS.vttjs.url);
  const vttLicense = readAsset(VENDOR_OSS_ASSETS.vttjs.licenseUrl);
  const bundle = { animeJs, animeLicense, vttJs, vttLicense };
  if (animeJs && vttJs) {
    cachedVendorBundles = bundle;
  }
  return bundle;
}

function ensureTheatreRegistered() {
  if (!listRegisteredRenderers().includes('theatre')) {
    registerTheatreRenderer();
  }
}

function readStudioRev(ctx) {
  try {
    if (Number.isInteger(ctx?.studioRev)) return ctx.studioRev;
    if (typeof ctx?.getKv === 'function') {
      const state = ctx.getKv('unified_studio_state', null);
      if (Number.isInteger(state?.studioRev)) return state.studioRev;
    }
  } catch {
    return 0;
  }
  return 0;
}

function trimMap(map, limit = MAX_VIDEO_EXPORT_CACHE) {
  while (map.size > limit) {
    const first = map.keys().next().value;
    map.delete(first);
  }
}

function resolveVideoArtifactRoot(ctx) {
  if (typeof ctx?.backupDir === 'string' && ctx.backupDir.trim()) {
    return join(dirname(ctx.backupDir), 'artifacts');
  }
  return join(REPO_ROOT, 'artifacts');
}

function readExportStateSnapshot(ctx) {
  const studioRev = readStudioRev(ctx);
  const key = resolveVideoArtifactRoot(ctx);
  const cached = videoExportStateCache.get(key);
  if (cached && isPlain(cached)) {
    return { ...cached, studioRev };
  }
  return { studioRev, videoExports: {} };
}

function storeExportStateSnapshot(ctx, nextState) {
  const key = resolveVideoArtifactRoot(ctx);
  videoExportStateCache.set(key, nextState);
  trimMap(videoExportStateCache);
}

function handleVideoExportFileDownload({ method, pathname, response, ctx }) {
  const rest = pathname.slice(VIDEO_EXPORT_FILE_PREFIX.length);
  const parts = rest.split('/').filter(Boolean);
  if (method !== 'GET') {
    ctx.sendJson(response, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    return true;
  }
  if (parts.length !== 2) {
    ctx.sendJson(response, 400, { ok: false, code: 'INVALID_ARTIFACT_PATH' });
    return true;
  }
  const [exportId, rawName] = parts;
  let filename = '';
  try {
    filename = decodeURIComponent(rawName);
  } catch {
    ctx.sendJson(response, 400, { ok: false, code: 'INVALID_ARTIFACT_PATH' });
    return true;
  }
  if (
    !SAFE_ARTIFACT_ID_RE.test(exportId)
    || !SAFE_FILENAME_RE.test(filename)
    || basename(filename) !== filename
  ) {
    ctx.sendJson(response, 400, { ok: false, code: 'INVALID_ARTIFACT_PATH' });
    return true;
  }
  const artifactRoot = resolveVideoArtifactRoot(ctx);
  const fullPath = resolve(artifactRoot, exportId, filename);
  const rootPrefix = resolve(artifactRoot) + (process.platform === 'win32' ? '\\' : '/');
  if (!fullPath.startsWith(rootPrefix) || !existsSync(fullPath)) {
    ctx.sendJson(response, 404, { ok: false, code: 'ARTIFACT_NOT_FOUND' });
    return true;
  }
  const data = readFileSync(fullPath);
  const mime = filename.toLowerCase().endsWith('.webm') ? 'video/webm' : 'video/mp4';
  response.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(data.byteLength),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  response.end(data);
  return true;
}

async function handleVideoExportPost({ method, request, response, ctx }) {
  const send = (status, data) => {
    ctx.sendJson(response, status, data);
    return true;
  };
  if (method !== 'POST') {
    return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  }
  const body = await ctx.readBody(request, true);
  const op = typeof body?.op === 'string' ? body.op.trim() : '';
  const stateBefore = readExportStateSnapshot(ctx);

  if (op === 'plan') {
    const planRes = planVideoExport(stateBefore, body);
    if (!planRes.ok) return send(400, planRes);
    videoExportPlanCache.set(planRes.planId, planRes);
    trimMap(videoExportPlanCache);
    return send(200, { ...planRes, studioRev: stateBefore.studioRev });
  }

  if (op === 'apply') {
    const planId = typeof body?.planId === 'string' ? body.planId.trim() : '';
    const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
    const cachedPlan = planId ? videoExportPlanCache.get(planId) : null;
    const planInput = cachedPlan || body?.plan || body;
    const b64 = typeof body?.dataBase64 === 'string' ? body.dataBase64.trim() : '';
    if (!b64) {
      return send(400, { ok: false, code: 'INVALID_CONTAINER', message: 'Missing dataBase64' });
    }
    const cleanB64 = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const bytes = Buffer.from(cleanB64, 'base64');
    const applied = applyVideoExport(stateBefore, planInput, bytes, { commandId });
    if (!applied.ok) return send(400, applied);
    storeExportStateSnapshot(ctx, applied.state);

    const effectiveCmd = applied.receipt.commandId;
    const existingMeta = videoExportFileIndex.get(effectiveCmd);
    if (applied.replayed && existingMeta && existsSync(existingMeta.diskPath)) {
      return send(200, {
        ok: true,
        replayed: true,
        studioRev: applied.state.studioRev,
        receipt: applied.receipt,
        artifact: existingMeta.artifact,
      });
    }

    const artifactRoot = resolveVideoArtifactRoot(ctx);
    const stamp = Date.now();
    const rand = randomBytes(4).toString('hex');
    const exportId = `video-export-${stamp}-${rand}`;
    const dir = join(artifactRoot, exportId);
    mkdirSync(dir, { recursive: true });
    const safeName = applied.receipt.artifact.filename.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_');
    const diskPath = join(dir, safeName);
    writeFileSync(diskPath, bytes);
    const url = `${VIDEO_EXPORT_FILE_PREFIX}${exportId}/${encodeURIComponent(safeName)}`;
    const artifact = {
      ...applied.receipt.artifact,
      exportId,
      url,
    };
    videoExportFileIndex.set(effectiveCmd, { diskPath, artifact });
    trimMap(videoExportFileIndex);
    return send(200, {
      ok: true,
      replayed: Boolean(applied.replayed),
      studioRev: applied.state.studioRev,
      receipt: applied.receipt,
      artifact,
    });
  }

  return send(400, { ok: false, code: 'INVALID_OP', message: 'Expected op: plan or apply' });
}

export async function handleRenderOutputRoute({ method, pathname, request, response, ctx }) {
  if (pathname.startsWith(VIDEO_EXPORT_FILE_PREFIX)) {
    return handleVideoExportFileDownload({ method, pathname, response, ctx });
  }
  if (pathname === VIDEO_EXPORT_PATH) {
    return handleVideoExportPost({ method, request, response, ctx });
  }
  if (pathname !== RENDER_OUTPUT_PATH) return false;
  const send = (status, data) => {
    ctx.sendJson(response, status, data);
    return true;
  };
  if (method !== 'POST') {
    return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  }

  const body = await ctx.readBody(request, true);
  const rendererId = typeof body?.rendererId === 'string' && body.rendererId.trim()
    ? body.rendererId.trim()
    : 'interactive';
  const manifest = body?.manifest;
  if (!isPlain(manifest) || (!manifest.title && !manifest.mode)) {
    return send(400, { ok: false, code: 'INVALID_MANIFEST' });
  }

  ensureTheatreRegistered();
  const known = listRegisteredRenderers();
  if (!known.includes(rendererId)) {
    return send(400, { ok: false, code: 'UNKNOWN_RENDERER', rendererId });
  }

  const embedded = Array.isArray(body?.embedded) ? body.embedded : [];
  const options = isPlain(body?.options) ? body.options : {};
  const sceneData = composeSceneData({
    manifest,
    puppet: null,
    studioRev: readStudioRev(ctx),
  });
  const vendorBundles = loadVendorBundlesFromDisk();
  const result = renderOutputWithFallback(sceneData, {
    rendererId,
    embedded,
    vendorBundles,
    options,
  });
  if (!result.ok) {
    return send(result.code === 'UNKNOWN_RENDERER' ? 400 : 500, result);
  }
  return send(200, {
    ok: true,
    rendererId: result.rendererId,
    requested: result.requested,
    fellBack: Boolean(result.fellBack),
    ...(result.reason ? { reason: result.reason } : {}),
    artifact: result.artifact,
    html: result.html,
    summary: result.summary,
  });
}
