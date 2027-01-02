// src/infrastructure/asset_import_io.mjs - Confined filesystem IO wrapper for R15 Phase 4 import.
// Keeps src/core/asset_one_click_import.mjs pure (zero fs/path imports).

import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { safeResolveAssetPath } from './security_guards.mjs';
import {
  IMPORT_ERROR_CODES,
  IMPORT_SCHEMA,
  analyzeImportBytes,
  applyOneClickImport,
  planOneClickImport,
  stableImportEntryId,
} from '../core/asset_one_click_import.mjs';

const toStr = (v, max = 1024) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// Guard file path strictly within one of the configured allowed root directories.
export function resolveAllowedImportPath(rawPath, allowedRoots = []) {
  const target = toStr(rawPath, 1024);
  if (!target || target.includes('\0')) {
    return { ok: false, code: IMPORT_ERROR_CODES.INVALID_PATH, reason: 'empty_or_null_path' };
  }
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [allowedRoots])
    .filter((r) => typeof r === 'string' && r.trim())
    .map((r) => {
      const abs = resolve(r);
      try { return realpathSync(abs); } catch { return abs; }
    });
  if (roots.length === 0) {
    return { ok: false, code: IMPORT_ERROR_CODES.PATH_FORBIDDEN, reason: 'no_allowed_roots' };
  }
  if (!isAbsolute(target)) {
    const norm = target.replace(/\\/g, '/');
    if (norm.split('/').some((seg) => seg === '..')) {
      return { ok: false, code: IMPORT_ERROR_CODES.PATH_FORBIDDEN, reason: 'traversal_rejected' };
    }
    for (const root of roots) {
      const safe = safeResolveAssetPath(root, norm);
      if (!safe.ok) continue;
      if (existsSync(safe.path)) {
        let real = safe.path;
        try { real = realpathSync(safe.path); } catch { /* ignore */ }
        const prefix = root.endsWith(sep) ? root : root + sep;
        if (real === root || real.startsWith(prefix)) {
          return { ok: true, path: real, root };
        }
        return { ok: false, code: IMPORT_ERROR_CODES.PATH_FORBIDDEN, reason: 'symlink_escape' };
      }
    }
    return { ok: false, code: IMPORT_ERROR_CODES.FILE_NOT_FOUND, reason: 'not_found_in_allowed_roots' };
  }
  const absTarget = resolve(target);
  if (!existsSync(absTarget)) {
    const inAny = roots.some((root) => {
      const prefix = root.endsWith(sep) ? root : root + sep;
      return absTarget === root || absTarget.startsWith(prefix);
    });
    return {
      ok: false,
      code: inAny ? IMPORT_ERROR_CODES.FILE_NOT_FOUND : IMPORT_ERROR_CODES.PATH_FORBIDDEN,
      reason: inAny ? 'file_not_found' : 'outside_allowed_roots',
    };
  }
  let realTarget = absTarget;
  try { realTarget = realpathSync(absTarget); } catch { /* ignore */ }
  for (const root of roots) {
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (realTarget === root || realTarget.startsWith(prefix)) {
      return { ok: true, path: realTarget, root };
    }
  }
  return { ok: false, code: IMPORT_ERROR_CODES.PATH_FORBIDDEN, reason: 'outside_allowed_roots' };
}

function writeDerivedArtifact(derivedRoot, entryId, analyzed) {
  if (!derivedRoot) return null;
  const targetDir = resolve(derivedRoot, 'imported');
  mkdirSync(targetDir, { recursive: true });
  const ext = analyzed.kind === 'text' ? '.txt' : (analyzed.magic ? `.${analyzed.magic.ext}` : analyzed.ext || '.bin');
  const fileName = `${entryId}.meta.json`;
  const safe = safeResolveAssetPath(targetDir, fileName);
  if (!safe.ok) return null;
  const payload = {
    schema: IMPORT_SCHEMA,
    entryId,
    filename: analyzed.filename,
    mime: analyzed.mime,
    kind: analyzed.kind,
    ext,
    sourceSha256: analyzed.sourceSha256,
    magic: analyzed.magic,
    textInfo: analyzed.textInfo,
    markdownSummary: analyzed.markdownInfo ? {
      headings: analyzed.markdownInfo.headings,
      tokenCount: analyzed.markdownInfo.tokenCount,
      engine: analyzed.markdownInfo.engine,
    } : null,
    imageInfo: analyzed.imageInfo,
    audioInfo: analyzed.audioInfo,
    excerpt: analyzed.excerpt,
  };
  writeFileSync(safe.path, JSON.stringify(payload, null, 2), 'utf8');
  return {
    derivedPath: safe.path,
    derivedUrl: `/assets/imported/${fileName}`,
  };
}

// End-to-end one-click import from a confined file path or uploaded bytes/base64/text.
// Never modifies the source file; writes derived metadata to a separate path under derivedRoot.
export async function runOneClickImport(state, input = {}, {
  allowedRoots = [],
  derivedRoot = '',
} = {}) {
  if (!isPlain(input)) {
    return { ok: false, code: IMPORT_ERROR_CODES.INVALID_INPUT };
  }
  let bytes = null;
  let filename = toStr(input.filename, 200);
  let sourcePath = null;
  let sourceSha256Before = null;
  let sourceSha256After = null;
  let sourceMtimeBefore = null;
  let sourceMtimeAfter = null;

  if (typeof input.path === 'string' && input.path.trim()) {
    const resolved = resolveAllowedImportPath(input.path, allowedRoots);
    if (!resolved.ok) return resolved;
    sourcePath = resolved.path;
    const stBefore = statSync(sourcePath);
    sourceMtimeBefore = stBefore.mtimeMs;
    bytes = readFileSync(sourcePath);
    sourceSha256Before = sha256Hex(bytes);
    if (!filename) filename = basename(sourcePath);
  } else if (Buffer.isBuffer(input.bytes) || input.bytes instanceof Uint8Array) {
    bytes = Buffer.from(input.bytes);
    sourceSha256Before = sha256Hex(bytes);
    sourceSha256After = sourceSha256Before;
  } else if (typeof input.dataBase64 === 'string' && input.dataBase64.trim()) {
    bytes = Buffer.from(input.dataBase64.trim(), 'base64');
    sourceSha256Before = sha256Hex(bytes);
    sourceSha256After = sourceSha256Before;
  } else if (typeof input.text === 'string') {
    bytes = Buffer.from(input.text, 'utf8');
    sourceSha256Before = sha256Hex(bytes);
    sourceSha256After = sourceSha256Before;
    if (!filename) filename = 'note.txt';
  } else {
    return { ok: false, code: IMPORT_ERROR_CODES.EMPTY_PAYLOAD };
  }

  const analyzed = await analyzeImportBytes(bytes, {
    filename: filename || 'untitled.bin',
    description: input.description,
    author: input.author,
    time: input.time,
    declaredMime: input.mime,
  });
  if (!analyzed.ok) return analyzed;

  const entryId = stableImportEntryId(analyzed.sourceSha256, analyzed.filename);
  const derived = derivedRoot ? writeDerivedArtifact(derivedRoot, entryId, analyzed) : null;

  const planned = planOneClickImport(state, analyzed, {
    entryId,
    subjectName: input.subjectName,
    tags: input.tags,
    layer: input.layer,
    usage: input.usage,
    time: input.time,
    sourceRef: sourcePath ? basename(sourcePath) : analyzed.filename,
    derivedPath: derived?.derivedPath || null,
    derivedUrl: derived?.derivedUrl || null,
  });
  if (!planned.ok) return planned;

  const applied = applyOneClickImport(state, planned, { commandId: input.commandId || '' });
  if (!applied.ok) return applied;

  if (sourcePath) {
    const stAfter = statSync(sourcePath);
    sourceMtimeAfter = stAfter.mtimeMs;
    sourceSha256After = sha256Hex(readFileSync(sourcePath));
  }

  return {
    ok: true,
    replayed: applied.replayed,
    state: applied.state,
    entry: applied.entry,
    receipt: applied.receipt,
    derivedPath: derived?.derivedPath || null,
    derivedUrl: derived?.derivedUrl || null,
    sourceSha256Before,
    sourceSha256After,
    sourceMtimeBefore,
    sourceMtimeAfter,
    knownSubjects: applied.knownSubjects,
    pendingClaimCandidates: applied.pendingClaimCandidates,
    pending_claim: Boolean(applied.entry?.pending_claim),
    actorCountBefore: planned.actorCountBefore,
    actorCountAfter: Object.keys(isPlain(applied.state?.actors) ? applied.state.actors : {}).length,
  };
}
