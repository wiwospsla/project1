// src/infrastructure/asset_storage.mjs - Asset upload parsing and audit; delegates to core/asset_pipeline.mjs.
import { auditAssetLibrary } from '../core/asset_pipeline.mjs';

export function parseAssetDataUrl(dataUrl, maxBytes = 2 * 1024 * 1024) {
  if (typeof dataUrl !== 'string') return { ok: false, code: 'INVALID_DATA_URL' };
  const m = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { ok: false, code: 'INVALID_DATA_URL' };
  const dataBase64 = m[2];
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) return { ok: false, code: 'INVALID_BASE64' };
  const bytes = Buffer.from(dataBase64, 'base64');
  if (!bytes.length || bytes.toString('base64') !== dataBase64) return { ok: false, code: 'INVALID_BASE64' };
  if (bytes.length > maxBytes) return { ok: false, code: 'ASSET_TOO_LARGE' };
  return { ok: true, mime: m[1].trim().toLowerCase(), dataBase64, bytes };
}

export function buildAssetAudit(stored, studioState, assetSlots) {
  return auditAssetLibrary(stored, studioState, assetSlots);
}
