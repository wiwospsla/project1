// src/ui/routes/asset_import_routes.mjs - R15 Phase 4 HTTP routes for one-click asset import.
// Keeps all import logic in src/core/asset_one_click_import.mjs; persists coordinates inside
// unified_studio_state.assetCoordinates (no new KV key). Guards path traversal strictly.

import { dirname, resolve } from 'node:path';
import { createEmptyStudioState } from '../../core/unified_studio_store.mjs';
import {
  IMPORT_ERROR_CODES,
  confirmPendingSubject,
  listImportedEntries,
  listPendingClaimCandidates,
  searchImportedEntries,
} from '../../core/asset_one_click_import.mjs';
import { runOneClickImport } from '../../infrastructure/asset_import_io.mjs';

function errorStatus(code) {
  if (code === IMPORT_ERROR_CODES.PATH_FORBIDDEN) return 403;
  if (code === IMPORT_ERROR_CODES.FILE_NOT_FOUND) return 404;
  if (code === IMPORT_ERROR_CODES.COMMAND_CONFLICT) return 409;
  return 400;
}

function getAllowedRoots(ctx) {
  const roots = [];
  if (typeof ctx.assetRoot === 'string' && ctx.assetRoot.trim()) {
    roots.push(resolve(ctx.assetRoot));
  }
  if (Array.isArray(ctx.importAllowedRoots)) {
    for (const r of ctx.importAllowedRoots) {
      if (typeof r === 'string' && r.trim()) roots.push(resolve(r));
    }
  }
  if (typeof ctx.dbPath === 'string' && ctx.dbPath.trim()) {
    roots.push(resolve(dirname(ctx.dbPath)));
  }
  return [...new Set(roots)];
}

export async function handleAssetImportRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/assets/import')) return false;
  const { sendJson, readBody, getKv, setKv, transaction } = ctx;
  const send = (status, payload) => {
    sendJson(response, status, payload);
    return true;
  };
  const readStudio = () => getKv('unified_studio_state', null) || createEmptyStudioState();

  if (method === 'POST' && pathname === '/api/assets/import') {
    const body = (await readBody(request, true)) || {};
    const st = readStudio();
    const allowedRoots = getAllowedRoots(ctx);
    const derivedRoot = typeof ctx.assetRoot === 'string' && ctx.assetRoot.trim()
      ? resolve(ctx.assetRoot)
      : '';
    const result = await runOneClickImport(st, body, { allowedRoots, derivedRoot });
    if (!result.ok) {
      return send(errorStatus(result.code), {
        ok: false,
        code: result.code,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    }
    if (!result.replayed) {
      const save = () => setKv('unified_studio_state', result.state);
      if (typeof transaction === 'function') transaction(save);
      else save();
    }
    return send(200, {
      ok: true,
      replayed: result.replayed,
      entry: result.entry,
      receipt: result.receipt,
      derivedPath: result.derivedPath,
      derivedUrl: result.derivedUrl,
      sourceSha256Before: result.sourceSha256Before,
      sourceSha256After: result.sourceSha256After,
      sourceMtimeBefore: result.sourceMtimeBefore,
      sourceMtimeAfter: result.sourceMtimeAfter,
      knownSubjects: result.knownSubjects,
      pendingClaimCandidates: result.pendingClaimCandidates,
      pending_claim: result.pending_claim,
      actorCountBefore: result.actorCountBefore,
      actorCountAfter: result.actorCountAfter,
    });
  }

  if (method === 'GET' && pathname === '/api/assets/import/entries') {
    const url = new URL(request.url || '/api/assets/import/entries', 'http://127.0.0.1');
    const viewer = url.searchParams.get('viewer') || '';
    const query = url.searchParams.get('q') || '';
    const pendingOnly = url.searchParams.get('pendingOnly') === '1'
      || url.searchParams.get('pendingOnly') === 'true';
    const st = readStudio();
    if (query) {
      const searched = searchImportedEntries(st, query, { viewer, pendingOnly });
      return send(200, { ...searched, total: searched.hits.length, entries: searched.hits });
    }
    const listed = listImportedEntries(st, { viewer, pendingOnly });
    return send(200, listed);
  }

  if (method === 'GET' && pathname === '/api/assets/import/pending') {
    const st = readStudio();
    return send(200, listPendingClaimCandidates(st));
  }

  if (method === 'POST' && pathname === '/api/assets/import/confirm-subject') {
    const body = (await readBody(request, true)) || {};
    const st = readStudio();
    const res = confirmPendingSubject(st, {
      entryId: body.entryId,
      subjectName: body.subjectName,
      subjectId: body.subjectId,
      commandId: body.commandId,
    });
    if (!res.ok) return send(errorStatus(res.code), res);
    if (!res.replayed) {
      const save = () => setKv('unified_studio_state', res.state);
      if (typeof transaction === 'function') transaction(save);
      else save();
    }
    return send(200, {
      ok: true,
      replayed: res.replayed,
      subject: res.subject,
      createdActor: Boolean(res.createdActor),
      entry: res.entry,
      receipt: res.receipt,
    });
  }

  return send(404, { ok: false, code: 'NOT_FOUND' });
}
