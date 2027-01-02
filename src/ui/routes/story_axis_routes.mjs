// src/ui/routes/story_axis_routes.mjs
// R15 Phase 2: Independent HTTP endpoints for 4-axis story views & metadata.
// Reuses existing server ctx ({ getKv, setKv, sendJson, readBody, url }).
// Line width <= 140; imports relative or node: only.

import {
  FOUR_AXIS_IDS,
  isValidAxisId,
  resolveFourAxisState,
  planAxisUpdate,
  applyAxisUpdate,
  projectAxisView,
  getFourAxisMeta,
} from '../../core/story_four_axis.mjs';

export async function handleStoryAxisRoute({ method, pathname, request, response, ctx }) {
  const { getKv, setKv, sendJson, readBody, url } = ctx;

  if (method === 'GET' && pathname === '/api/story/axes') {
    sendJson(response, 200, getFourAxisMeta(getKv));
    return true;
  }

  const axisMatch = pathname.match(/^\/api\/story\/axis\/([a-z_]+)$/);
  if (axisMatch) {
    const axis = axisMatch[1];
    if (!isValidAxisId(axis)) {
      sendJson(response, 404, { ok: false, code: 'INVALID_AXIS', axis, allowed: [...FOUR_AXIS_IDS] });
      return true;
    }

    if (method === 'GET') {
      const parsed = url || (request?.url ? new URL(request.url, 'http://127.0.0.1') : null);
      const viewer = parsed?.searchParams?.get('viewer') || 'player';
      const view = projectAxisView(getKv, axis, { viewer });
      sendJson(response, 200, view);
      return true;
    }

    if (method === 'POST') {
      const body = (await readBody(request, true)) || {};
      const state = resolveFourAxisState(getKv);
      const planned = planAxisUpdate(state, { axis, patch: body.patch || body });
      if (!planned.ok) {
        sendJson(response, 400, { ok: false, code: planned.code, axis });
        return true;
      }
      const applied = applyAxisUpdate({ getKv, setKv }, planned, { commandId: body.commandId });
      if (!applied.ok) {
        const status = applied.code === 'STREAM_DISABLED' ? 409
          : (applied.code === 'COMMAND_CONFLICT' || applied.code === 'VERSION_CONFLICT' ? 409 : 400);
        sendJson(response, status, applied);
        return true;
      }
      sendJson(response, 200, {
        ok: true,
        replayed: applied.replayed,
        axis: applied.axis,
        key: applied.key,
        receipt: applied.receipt,
        version: applied.doc.version,
        hash: applied.doc.hash,
      });
      return true;
    }
  }

  return false;
}
