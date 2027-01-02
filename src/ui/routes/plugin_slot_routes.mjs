// src/ui/routes/plugin_slot_routes.mjs - Version negotiation, replacement, disable/enable for plugin slots.
// GET  /api/plugins/slot-report  (read-only, never writes KV)
// POST /api/plugins/slot-action  { op: 'bind' | 'disable' | 'enable', capability, providerId }
// Zero external deps, server-only route module, <= 140 columns.

import {
  SLOT_CAPABILITIES,
  SLOT_PROVIDERS,
  ensurePluginRegistry,
  togglePluginEnabled,
  bindSlot,
  disableSlotProvider,
  slotReport,
} from '../../core/plugin_host.mjs';

const SLOT_REPORT_PATH = '/api/plugins/slot-report';
const SLOT_ACTION_PATH = '/api/plugins/slot-action';
const VALID_OPS = new Set(['bind', 'disable', 'enable']);

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function findCandidate(capability, providerId) {
  const list = SLOT_PROVIDERS[capability];
  if (!Array.isArray(list)) return null;
  return list.find((item) => item.id === providerId) || null;
}

function readState(ctx) {
  if (typeof ctx?.getKv !== 'function') return {};
  const raw = ctx.getKv('unified_studio_state', null);
  return isPlain(raw) ? raw : {};
}

function enableProvider(state, capability, providerId, candidate) {
  const baseReg = ensurePluginRegistry(state);
  const existing = baseReg.plugins[providerId];
  if (existing) {
    const toggled = togglePluginEnabled(baseReg, providerId, true);
    if (!toggled.ok) return toggled;
    return {
      ok: true,
      registry: toggled.registry,
      unchanged: existing.enabled === true,
    };
  }
  const nextEntry = {
    id: providerId,
    name: candidate?.label || providerId,
    category: '插件槽',
    version: candidate?.version || '1.0.0',
    enabled: true,
    custom: true,
    description: '由 plugin_slot_routes 创建的槽位启用记录。',
    params: {},
    hooks: [],
    commands: [],
  };
  return {
    ok: true,
    registry: { ...baseReg, plugins: { ...baseReg.plugins, [providerId]: nextEntry } },
    unchanged: false,
  };
}

export async function handlePluginSlotRoute({ method, pathname, request, response, ctx }) {
  if (pathname !== SLOT_REPORT_PATH && pathname !== SLOT_ACTION_PATH) return false;

  const send = (status, data) => {
    ctx.sendJson(response, status, data);
    return true;
  };

  if (pathname === SLOT_REPORT_PATH) {
    if (method !== 'GET') {
      return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
    }
    const state = readState(ctx);
    return send(200, { ok: true, report: slotReport(state) });
  }

  if (method !== 'POST') {
    return send(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  }

  const body = await ctx.readBody(request, true);
  const op = typeof body?.op === 'string' ? body.op.trim() : '';
  if (!VALID_OPS.has(op)) {
    return send(400, { ok: false, code: 'UNKNOWN_SLOT_OP' });
  }

  const capability = typeof body?.capability === 'string' ? body.capability.trim() : '';
  if (!SLOT_CAPABILITIES.includes(capability)) {
    return send(400, { ok: false, code: 'UNKNOWN_CAPABILITY', capability });
  }

  const providerId = typeof body?.providerId === 'string' ? body.providerId.trim() : '';
  const candidate = findCandidate(capability, providerId);
  if (!providerId || !candidate) {
    return send(400, { ok: false, code: 'UNKNOWN_PROVIDER', capability, providerId });
  }

  const state = readState(ctx);
  const curRev = Number.isInteger(state.studioRev) ? state.studioRev : 0;

  if (op === 'bind') {
    const res = bindSlot(state, { capability, providerId });
    if (!res.ok) {
      const status = res.code === 'INCOMPATIBLE_MAJOR' ? 409 : 400;
      return send(status, { ok: false, code: res.code, capability, providerId });
    }
    if (res.unchanged) {
      return send(200, { ok: true, unchanged: true, report: slotReport(state), studioRev: curRev });
    }
    const next = {
      ...state,
      pluginSlots: res.state.pluginSlots,
      pluginRegistry: state.pluginRegistry ? state.pluginRegistry : ensurePluginRegistry(state),
      studioRev: curRev + 1,
    };
    ctx.setKv('unified_studio_state', next);
    return send(200, { ok: true, unchanged: false, report: slotReport(next), studioRev: next.studioRev });
  }

  if (op === 'disable') {
    const res = disableSlotProvider(state, { capability, providerId });
    if (!res.ok) {
      return send(400, { ok: false, code: res.code, capability, providerId });
    }
    const next = {
      ...state,
      pluginSlots: state.pluginSlots || {},
      pluginRegistry: res.state.pluginRegistry,
      studioRev: curRev + 1,
    };
    ctx.setKv('unified_studio_state', next);
    return send(200, { ok: true, report: slotReport(next), studioRev: next.studioRev });
  }

  const enabledRes = enableProvider(state, capability, providerId, candidate);
  if (!enabledRes.ok) {
    return send(400, { ok: false, code: enabledRes.code, capability, providerId });
  }
  const next = {
    ...state,
    pluginSlots: state.pluginSlots || {},
    pluginRegistry: enabledRes.registry,
    studioRev: curRev + 1,
  };
  ctx.setKv('unified_studio_state', next);
  return send(200, { ok: true, report: slotReport(next), studioRev: next.studioRev });
}
