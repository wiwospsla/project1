// src/core/studio_ego_ops.mjs - Studio action router for the Externalized Point-Line-Plane Ego framework.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import {
  syncExternalEgoFromStudio,
  propagateEgoSignal,
  stepExternalEgo,
  auditExternalEgo,
  upsertEgoPlane,
  upsertEgoNode,
  upsertEgoEdge,
  confirmEgoItem,
  confirmAllDraftEgo,
  removeEgoItem,
} from './external_ego.mjs';
import { resolveStoryProcess } from './narrative_gear.mjs';

export function applyEgoOp(cur, op, body = {}) {
  if (!String(op || '').startsWith('ego_')) return null;

  const sp = resolveStoryProcess(cur);

  if (op === 'ego_sync') {
    const ego = syncExternalEgoFromStudio(cur, { sp });
    return {
      ok: true,
      egoAudit: ego.lastAudit,
      state: { ...cur, ego, lastResult: { kind: 'ego_synced', nodes: ego.lastAudit.nodeCount, edges: ego.lastAudit.edgeCount } },
    };
  }
  if (op === 'ego_audit') {
    const ego = syncExternalEgoFromStudio(cur, { sp });
    return { ok: true, egoAudit: auditExternalEgo(ego), state: { ...cur, ego } };
  }
  if (op === 'ego_upsert_plane') {
    const r = upsertEgoPlane(syncExternalEgoFromStudio(cur, { sp }), body.plane || body);
    if (!r.ok) return r;
    return { ok: true, egoId: r.id, state: { ...cur, ego: r.ego, lastResult: { kind: 'ego_plane_saved', id: r.id } } };
  }
  if (op === 'ego_upsert_node') {
    const r = upsertEgoNode(syncExternalEgoFromStudio(cur, { sp }), body.node || body);
    if (!r.ok) return r;
    return { ok: true, egoId: r.id, state: { ...cur, ego: r.ego, lastResult: { kind: 'ego_node_saved', id: r.id } } };
  }
  if (op === 'ego_upsert_edge') {
    const r = upsertEgoEdge(syncExternalEgoFromStudio(cur, { sp }), body.edge || body);
    if (!r.ok) return r;
    return { ok: true, egoId: r.id, state: { ...cur, ego: r.ego, lastResult: { kind: 'ego_edge_saved', id: r.id } } };
  }
  if (op === 'ego_confirm') {
    const base = syncExternalEgoFromStudio(cur, { sp });
    const r = confirmEgoItem(base, String(body.kind || 'edge'), String(body.id || ''), String(body.status || 'confirmed'));
    if (!r.ok) return r;
    return {
      ok: true,
      state: {
        ...cur,
        ego: r.ego,
        lastResult: { kind: 'ego_confirmed', id: body.id, status: body.status || 'confirmed' },
      },
    };
  }
  if (op === 'ego_confirm_all') {
    const r = confirmAllDraftEgo(syncExternalEgoFromStudio(cur, { sp }));
    return { ok: true, egoAudit: r.ego.lastAudit, state: { ...cur, ego: r.ego, lastResult: { kind: 'ego_all_confirmed' } } };
  }
  if (op === 'ego_remove') {
    const base = syncExternalEgoFromStudio(cur, { sp });
    const r = removeEgoItem(base, String(body.kind || 'edge'), String(body.id || ''));
    if (!r.ok) return r;
    return { ok: true, state: { ...cur, ego: r.ego, lastResult: { kind: 'ego_removed', id: body.id } } };
  }
  if (op === 'ego_pulse') {
    const base = { ...cur, ego: syncExternalEgoFromStudio(cur, { sp }) };
    const r = propagateEgoSignal(base, {
      sourceNodeId: String(body.sourceNodeId || ''),
      signal: Number(body.signal) || 10,
      ticks: Number(body.ticks) || 0,
      syncBack: body.syncBack !== false,
      commit: body.commit !== false,
      reason: String(body.reason || 'manual_pulse'),
    });
    return {
      ok: true,
      egoPulse: { fired: r.fired, blocked: r.blocked, queuedCount: r.queuedCount, tick: r.tick },
      state: r.state ? { ...r.state, lastResult: { kind: 'ego_pulsed', fired: r.fired.length, blocked: r.blocked.length } } : base,
    };
  }
  if (op === 'ego_step') {
    const r = stepExternalEgo(cur, { ticks: Number(body.ticks) || 1, eventText: String(body.eventText || ''), sp });
    return {
      ok: true,
      egoPulse: { fired: r.fired, blocked: r.blocked, queuedCount: r.queuedCount, tick: r.tick },
      state: { ...r.state, lastResult: { kind: 'ego_stepped', fired: r.fired.length, queued: r.queuedCount } },
    };
  }
  return null;
}
