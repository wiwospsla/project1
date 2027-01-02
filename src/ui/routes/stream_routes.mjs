// src/ui/routes/stream_routes.mjs
// R15 Phase 1: HTTP endpoints for independent three-stream (world / story / gamelet) toggles.
// Reuses existing server ctx ({ getKv, setKv, sendJson, readBody, url }).
// Line width <= 140; imports relative or node: only.

import {
  resolveThreeStreamState,
  planStreamToggle,
  applyStreamToggle,
  STREAM_WRITE_WHITELIST,
  THREE_STREAM_IDS,
} from '../../core/three_stream_runtime.mjs';

export async function handleStreamRoute({ method, pathname, request, response, ctx }) {
  const { getKv, setKv, sendJson, readBody, url } = ctx;

  if (method === 'GET' && pathname === '/api/streams/state') {
    const viewer = url?.searchParams?.get('viewer') || 'author';
    const state = resolveThreeStreamState(getKv);
    const streams = {};
    for (const id of THREE_STREAM_IDS) {
      const s = state.streams[id];
      streams[id] = {
        stream: s.stream,
        on: s.on,
        machineState: s.machineState,
        machineId: s.machineId,
        whitelist: [...STREAM_WRITE_WHITELIST[id]],
      };
    }
    sendJson(response, 200, {
      ok: true,
      viewer,
      schema: state.schema,
      version: state.version,
      engine: state.engine,
      lastCommandId: state.lastCommandId,
      streams,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/streams/toggle') {
    const body = (await readBody(request, true)) || {};
    const { stream, on, eventType, commandId } = body;
    const curState = resolveThreeStreamState(getKv);
    const planned = planStreamToggle(curState, { stream, on, eventType });
    if (!planned.ok) {
      sendJson(response, 400, { ok: false, code: planned.code, stream });
      return true;
    }
    const applied = applyStreamToggle({ getKv, setKv }, planned, { commandId });
    if (!applied.ok) {
      const status = applied.code === 'COMMAND_CONFLICT' || applied.code === 'VERSION_CONFLICT' ? 409 : 400;
      sendJson(response, status, { ok: false, code: applied.code, stream });
      return true;
    }
    sendJson(response, 200, {
      ok: true,
      replayed: applied.replayed,
      receipt: applied.receipt,
      state: {
        schema: applied.state.schema,
        version: applied.state.version,
        engine: applied.state.engine,
        lastCommandId: applied.state.lastCommandId,
        streams: applied.state.streams,
      },
    });
    return true;
  }

  return false;
}
