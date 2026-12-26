import { checkpointSqlite, backupSqlite, listSqliteBackups } from '../../infrastructure/sqlite_ops.mjs';

// Ops/health routes. ctx: { db, backupDir, diag, healthReport, sendJson }.
// Returns true when the request was handled, false so the caller can continue routing.
export async function handleOpsRoute({ method, pathname, request, response, ctx }) {
  const { db, backupDir, diag, healthReport, sendJson } = ctx;

  if (method === 'GET' && pathname === '/api/health') {
    sendJson(response, 200, healthReport());
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/checkpoint') {
    const result = checkpointSqlite(db);
    sendJson(response, result.ok ? 200 : 500, result);
    return true;
  }

  if (method === 'POST' && pathname === '/api/ops/backup') {
    const result = backupSqlite(db, backupDir, { label: 'manual' });
    sendJson(response, result.ok ? 200 : 500, result);
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/backups') {
    sendJson(response, 200, { ok: true, backups: listSqliteBackups(backupDir) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/diagnostics') {
    const params = new URL(request.url, 'http://127.0.0.1').searchParams;
    const limit = Number(params.get('limit')) || 50;
    const level = params.get('level') || undefined;
    sendJson(response, 200, { ok: true, counts: diag.counts(), entries: diag.list({ limit, level }) });
    return true;
  }

  if (method === 'GET' && pathname === '/api/ops/diagnostics/export') {
    const h = healthReport();
    const bundle = diag.exportBundle({
      meta: {
        version: h.version, nodeVersion: h.nodeVersion, dbIntegrity: h.db.integrity,
        safeMode: h.routes.safeMode, llmConfigured: h.llm.configured,
      },
    });
    const body = JSON.stringify({ ok: true, version: h.version, uptimeSec: h.uptimeSec, ...bundle });
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="p1-diagnostics.json"',
    });
    response.end(body);
    return true;
  }

  return false;
}
