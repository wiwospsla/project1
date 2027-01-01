// HTTP route handler for P1 style plugin system (/api/style/*).
// Follows resolve -> plan (dryRun preview, no write) -> apply (CAS expectedRev, 409 STYLE_REV_CONFLICT).
// Uses style_selection_v1:* keys via ctx.getKv/ctx.setKv without adding them to rpDomains.
import { evaluateModuleGate, hasAuthorAuthorization } from '../../core/module_runtime.mjs';
import { listBuiltinStylePacks } from '../../core/style_builtin_packs.mjs';
import {
  applyStyleSelection,
  buildStyleStorageKey,
  planStyleApply,
  resolveStyleSelection,
  rollbackStyleSelection,
} from '../../core/style_store.mjs';

function activeProjectId(ctx) {
  const id = ctx.getKv('rp_projects_index', null)?.activeId;
  return typeof id === 'string' && id.trim() ? id.trim() : 'default';
}

function searchParams(request) {
  try {
    return new URL(request.url || '/', 'http://127.0.0.1').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function createKvStyleAdapter(ctx) {
  return {
    read: (key) => ctx.getKv(key, null),
    write: (key, value) => ctx.setKv(key, value),
  };
}

function resolveRequestScope(body, params, ctx) {
  const fallbackProject = activeProjectId(ctx);
  if (body?.scope && typeof body.scope === 'object') {
    return body.scope;
  }
  const projectId = typeof body?.projectId === 'string' && body.projectId.trim()
    ? body.projectId.trim()
    : (params?.get('projectId')?.trim() || fallbackProject);
  const rawScopeId = typeof body?.scopeId === 'string' && body.scopeId.trim()
    ? body.scopeId.trim()
    : (params?.get('scopeId')?.trim() || (typeof body?.scope === 'string' ? body.scope.trim() : ''));
  return {
    projectId,
    scopeId: rawScopeId || `project:${projectId}`,
  };
}

function statusForErrorCode(code) {
  if (code === 'STYLE_REV_CONFLICT') return 409;
  if (code === 'STYLE_SELECTION_NOT_FOUND' || code === 'STYLE_ROLLBACK_REV_MISSING') return 404;
  return 400;
}

function mergeCatalog(bodyCatalog) {
  const builtins = listBuiltinStylePacks();
  if (!Array.isArray(bodyCatalog) || bodyCatalog.length === 0) return builtins;
  return [...builtins, ...bodyCatalog];
}

export async function handleStyleRoute({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/style')) return false;
  if (pathname !== '/api/style' && !pathname.startsWith('/api/style/')) return false;

  const send = (status, data) => {
    ctx.sendJson(response, status, data);
    return true;
  };
  const params = searchParams(request);
  const adapter = createKvStyleAdapter(ctx);

  if (method === 'GET' && pathname === '/api/style/packs') {
    const domainFilter = params.get('domain')?.trim() || '';
    const allPacks = listBuiltinStylePacks();
    const packs = domainFilter ? allPacks.filter((p) => p.domain === domainFilter) : allPacks;
    return send(200, { ok: true, packs, total: packs.length });
  }

  if (method === 'GET' && pathname === '/api/style/selection') {
    const scope = resolveRequestScope(null, params, ctx);
    const storageKey = buildStyleStorageKey(scope.projectId, scope.scopeId);
    const selection = adapter.read(storageKey);
    return send(200, {
      ok: true,
      storageKey,
      projectId: scope.projectId,
      scopeId: scope.scopeId,
      rev: selection?.rev ?? 0,
      selection: selection || null,
    });
  }

  if (method === 'POST' && pathname === '/api/style/resolve') {
    const body = await ctx.readBody(request, true);
    const scope = resolveRequestScope(body, params, ctx);
    const catalog = mergeCatalog(body?.catalog);
    const resolved = resolveStyleSelection(scope, body?.packs, {
      projectId: scope.projectId,
      catalog,
    });
    if (!resolved.ok) return send(statusForErrorCode(resolved.code), resolved);
    return send(200, resolved);
  }

  if (method === 'POST' && pathname === '/api/style/plan') {
    const body = await ctx.readBody(request, true);
    const scope = resolveRequestScope(body, params, ctx);
    const storageKey = buildStyleStorageKey(scope.projectId, scope.scopeId);
    const current = adapter.read(storageKey);
    const catalog = mergeCatalog(body?.catalog);
    const planned = planStyleApply({
      current,
      scope,
      packs: body?.packs,
      catalog,
      expectedRev: body?.expectedRev,
      reason: body?.reason,
      context: body?.context || {},
      checkInert: body?.checkInert === true,
    });
    if (!planned.ok) return send(statusForErrorCode(planned.code), planned);
    return send(200, { ...planned, persisted: false, dryRun: true });
  }

  if (method === 'POST' && pathname === '/api/style/apply') {
    const body = await ctx.readBody(request, true);
    const scope = resolveRequestScope(body, params, ctx);
    const catalog = mergeCatalog(body?.catalog);
    if (body?.dryRun === true || body?.mode === 'plan') {
      const storageKey = buildStyleStorageKey(scope.projectId, scope.scopeId);
      const current = adapter.read(storageKey);
      const planned = planStyleApply({
        current,
        scope,
        packs: body?.packs,
        catalog,
        expectedRev: body?.expectedRev,
        reason: body?.reason,
        context: body?.context || {},
        checkInert: body?.checkInert === true,
      });
      if (!planned.ok) return send(statusForErrorCode(planned.code), planned);
      return send(200, { ...planned, persisted: false, dryRun: true });
    }
    if (!hasAuthorAuthorization(body)) {
      return send(403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
      });
    }
    const gate = evaluateModuleGate(ctx.getKv, 'preference', ['style_apply']);
    if (!gate.ok) return send(gate.status || 409, gate);
    const applied = applyStyleSelection({
      scope,
      projectId: scope.projectId,
      packs: body?.packs,
      catalog,
      expectedRev: body?.expectedRev,
      reason: body?.reason,
      context: body?.context || {},
      checkInert: body?.checkInert === true,
    }, adapter);
    if (!applied.ok) return send(statusForErrorCode(applied.code), applied);
    return send(200, applied);
  }

  if (method === 'POST' && pathname === '/api/style/rollback') {
    const body = await ctx.readBody(request, true);
    if (!hasAuthorAuthorization(body)) {
      return send(403, {
        ok: false,
        code: 'AUTHORIZATION_REQUIRED',
      });
    }
    const gate = evaluateModuleGate(ctx.getKv, 'preference', ['style_apply']);
    if (!gate.ok) return send(gate.status || 409, gate);
    const scope = resolveRequestScope(body, params, ctx);
    const catalog = mergeCatalog(body?.catalog);
    const rolled = rollbackStyleSelection({
      scope,
      projectId: scope.projectId,
      expectedRev: body?.expectedRev,
      targetRev: body?.targetRev,
      catalog,
      reason: body?.reason,
      context: body?.context || {},
    }, adapter);
    if (!rolled.ok) return send(statusForErrorCode(rolled.code), rolled);
    return send(200, rolled);
  }

  return send(404, { ok: false, code: 'NOT_FOUND' });
}
