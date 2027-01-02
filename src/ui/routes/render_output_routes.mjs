// Read-only route for multi-format RendererDelegate preview/export.
// POST /api/director/render-output — never writes KV or runs transactions.
// Line width <= 140 columns.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VENDOR_OSS_ASSETS } from '../../core/film_export.mjs';
import {
  composeSceneData,
  listRegisteredRenderers,
  renderOutputWithFallback,
} from '../../core/renderer_outputs.mjs';
import { registerTheatreRenderer } from '../../core/theatre_renderer.mjs';

const RENDER_OUTPUT_PATH = '/api/director/render-output';
const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'static');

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

export async function handleRenderOutputRoute({ method, pathname, request, response, ctx }) {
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
