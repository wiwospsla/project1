// Pure recursively composable Mode engine using XState 5 with deterministic fallback.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Modes live inside existing unified_studio_state.modes (no separate KV key).

import { timeSlots } from './subject_index.mjs';

export const XSTATE_VERSION = '5.33.5';
export const MODE_LAYERS = Object.freeze(['param', 'asset', 'memory', 'relation', 'timeline', 'stage']);
export const MODE_LAYER_SET = new Set(MODE_LAYERS);
const TIME_SLOT_SET = new Set(timeSlots);
export const MODE_ERROR_CODES = Object.freeze({
  INVALID_MODES: 'INVALID_MODES',
  INVALID_MODE: 'INVALID_MODE',
  INVALID_LAYER: 'INVALID_LAYER',
  MODE_NOT_FOUND: 'MODE_NOT_FOUND',
  CYCLE_DETECTED: 'MODE_CYCLE_DETECTED',
  XSTATE_UNAVAILABLE: 'XSTATE_UNAVAILABLE',
  BUILD_FAILED: 'MODE_BUILD_FAILED',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
  PLAN_REQUIRED: 'MODE_PLAN_REQUIRED',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const clone = (value) => (value === undefined ? undefined : structuredClone(value));
const isPlain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function stableStringify(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

function hashText(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function validId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function normalizeTimeRange(raw) {
  if (!isPlain(raw)) return { from: null, to: null };
  const from = typeof raw.from === 'number' && Number.isFinite(raw.from) ? raw.from : null;
  const to = typeof raw.to === 'number' && Number.isFinite(raw.to) ? raw.to : null;
  if (typeof raw.slot === 'string' && TIME_SLOT_SET.has(raw.slot)) {
    return { slot: raw.slot, from, to };
  }
  return { from, to };
}

function copyTimeOutput(raw) {
  const from = raw?.from ?? null;
  const to = raw?.to ?? null;
  if (typeof raw?.slot === 'string' && TIME_SLOT_SET.has(raw.slot)) {
    return { slot: raw.slot, from, to };
  }
  return { from, to };
}

function normalizeLayerEntry(entry) {
  if (!isPlain(entry)) return { ok: false, code: MODE_ERROR_CODES.INVALID_LAYER, reason: 'layer_not_object' };
  if (!MODE_LAYER_SET.has(entry.layer)) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_LAYER, reason: `unsupported_layer:${String(entry.layer)}` };
  }
  const ref = typeof entry.ref === 'string' ? entry.ref.trim() : '';
  const subjectId = typeof entry.subjectId === 'string' ? entry.subjectId.trim() : '';
  const usage = typeof entry.usage === 'string' ? entry.usage.trim() : 'default';
  return {
    ok: true,
    value: { layer: entry.layer, subjectId, ref, usage: usage || 'default', time: normalizeTimeRange(entry.time) },
  };
}

export function normalizeModeEntry(id, raw) {
  if (!validId(id)) return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'invalid_mode_id' };
  if (!isPlain(raw)) return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'mode_not_object' };
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
  const enabled = raw.enabled !== false;
  const layers = [];
  if (raw.layers !== undefined && !Array.isArray(raw.layers)) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_LAYER, reason: 'layers_not_array' };
  }
  for (const item of raw.layers || []) {
    const res = normalizeLayerEntry(item);
    if (!res.ok) return res;
    layers.push(res.value);
  }
  const children = [];
  if (raw.children !== undefined && !Array.isArray(raw.children)) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'children_not_array' };
  }
  for (const cid of raw.children || []) {
    if (!validId(cid)) return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'invalid_child_id' };
    if (!children.includes(cid)) children.push(cid);
  }
  return { ok: true, value: { id, label, layers, children, enabled } };
}

export function normalizeModesMap(rawModes) {
  if (rawModes === null || rawModes === undefined) return {};
  if (!isPlain(rawModes)) return {};
  const out = {};
  for (const [id, entry] of Object.entries(rawModes)) {
    const norm = normalizeModeEntry(id, entry);
    if (norm.ok) out[id] = norm.value;
  }
  return out;
}

export function detectModeCycle(modes, rootId) {
  const map = isPlain(modes) ? modes : {};
  const visiting = new Set();
  const visited = new Set();
  const trail = [];
  function dfs(id) {
    if (visiting.has(id)) {
      const idx = trail.indexOf(id);
      return [...trail.slice(idx >= 0 ? idx : 0), id];
    }
    if (visited.has(id)) return null;
    const node = map[id];
    if (!node || !Array.isArray(node.children)) {
      visited.add(id);
      return null;
    }
    visiting.add(id);
    trail.push(id);
    for (const cid of node.children) {
      const cycle = dfs(cid);
      if (cycle) return cycle;
    }
    trail.pop();
    visiting.delete(id);
    visited.add(id);
    return null;
  }
  if (rootId !== undefined && rootId !== null) return dfs(rootId);
  for (const id of Object.keys(map)) {
    const cycle = dfs(id);
    if (cycle) return cycle;
  }
  return null;
}

let modeEngineLoader = null;

export function setModeEngineLoader(loader) {
  modeEngineLoader = typeof loader === 'function' ? loader : null;
}

function getEngineFromLoader(loaderOpt) {
  const loader = typeof loaderOpt === 'function' ? loaderOpt : modeEngineLoader;
  if (!loader) return null;
  try {
    const mod = loader();
    if (mod && typeof mod.createMachine === 'function') {
      return {
        createMachine: mod.createMachine,
        createActor: typeof mod.createActor === 'function' ? mod.createActor : null,
        version: typeof mod.version === 'string' && mod.version ? mod.version : XSTATE_VERSION,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizeStateKey(id) {
  return String(id).replace(/[^A-Za-z0-9_]/g, '_');
}

function buildLayerParallelStates(layers, keyPrefix) {
  const states = {};
  layers.forEach((item, idx) => {
    const key = `${keyPrefix}_layer_${idx}_${sanitizeStateKey(item.layer)}`;
    states[key] = {
      initial: 'active',
      meta: { kind: 'layer', layer: item.layer, subjectId: item.subjectId, ref: item.ref, usage: item.usage, time: item.time },
      states: { active: {} },
    };
  });
  return states;
}

function buildModeConfigNode(modes, modeId, stack = []) {
  const mode = modes[modeId];
  if (!mode) return { ok: false, code: MODE_ERROR_CODES.MODE_NOT_FOUND, modeId };
  if (stack.includes(modeId)) {
    const cycle = [...stack.slice(stack.indexOf(modeId)), modeId];
    return { ok: false, code: MODE_ERROR_CODES.CYCLE_DETECTED, cycle };
  }
  const nextStack = [...stack, modeId];
  const enabledChildren = (mode.children || []).filter((cid) => !modes[cid] || modes[cid].enabled !== false);
  const layers = Array.isArray(mode.layers) ? mode.layers : [];
  const prefix = sanitizeStateKey(modeId);
  const parallelStates = buildLayerParallelStates(layers, prefix);
  for (const cid of enabledChildren) {
    if (!modes[cid]) continue;
    const childRes = buildModeConfigNode(modes, cid, nextStack);
    if (!childRes.ok) return childRes;
    parallelStates[`child_${sanitizeStateKey(cid)}`] = childRes.config;
  }
  const keys = Object.keys(parallelStates);
  if (keys.length === 0) {
    return { ok: true, config: { id: `mode_${prefix}`, meta: { kind: 'mode', modeId, label: mode.label } } };
  }
  if (keys.length === 1) {
    const onlyKey = keys[0];
    return {
      ok: true,
      config: {
        id: `mode_${prefix}`,
        initial: onlyKey,
        meta: { kind: 'mode', modeId, label: mode.label },
        states: parallelStates,
      },
    };
  }
  return {
    ok: true,
    config: {
      id: `mode_${prefix}`,
      type: 'parallel',
      meta: { kind: 'mode', modeId, label: mode.label },
      states: parallelStates,
    },
  };
}

export function buildModeMachine(modes, rootId, opts = {}) {
  if (!isPlain(modes)) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_MODES, error: 'modes_must_be_object' };
  }
  if (!validId(rootId) || !modes[rootId]) {
    return { ok: false, code: MODE_ERROR_CODES.MODE_NOT_FOUND, rootId: rootId ?? null };
  }
  const cycle = detectModeCycle(modes, rootId);
  if (cycle) {
    return { ok: false, code: MODE_ERROR_CODES.CYCLE_DETECTED, rootId, cycle };
  }
  const built = buildModeConfigNode(modes, rootId, []);
  if (!built.ok) return { ...built, rootId };
  const machineConfig = {
    ...built.config,
    context: { rootId, modeIds: Object.keys(modes) },
  };
  const engine = getEngineFromLoader(opts.loader || opts.xstate);
  if (!engine) {
    return { ok: false, code: MODE_ERROR_CODES.XSTATE_UNAVAILABLE, rootId, config: machineConfig };
  }
  try {
    const machine = engine.createMachine(machineConfig);
    return { ok: true, engine: 'xstate', xstateVersion: engine.version, rootId, config: machineConfig, machine };
  } catch (err) {
    return {
      ok: false,
      code: MODE_ERROR_CODES.BUILD_FAILED,
      rootId,
      config: machineConfig,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function pickRootId(modes, preferred) {
  if (preferred && modes[preferred]) return preferred;
  const ids = Object.keys(modes);
  if (ids.length === 0) return null;
  const referenced = new Set();
  for (const m of Object.values(modes)) {
    for (const cid of m?.children || []) referenced.add(cid);
  }
  const roots = ids.filter((id) => !referenced.has(id) && modes[id]?.enabled !== false);
  if (roots.length > 0) return roots[0];
  const enabled = ids.filter((id) => modes[id]?.enabled !== false);
  return enabled[0] || ids[0];
}

function layerMatches(layer, query) {
  if (query.subjectId && layer.subjectId && layer.subjectId !== query.subjectId) return false;
  if (query.usage && layer.usage && layer.usage !== 'default' && layer.usage !== query.usage) return false;
  if (typeof query.at === 'number' && Number.isFinite(query.at)) {
    const from = layer.time?.from;
    const to = layer.time?.to;
    if (typeof from === 'number' && query.at < from) return false;
    if (typeof to === 'number' && query.at > to) return false;
  }
  return true;
}

function collectFallback(modes, rootId, query) {
  const path = [];
  const activeLayers = [];
  const missing = [];
  function walk(id, stack) {
    if (stack.includes(id)) {
      return { ok: false, cycle: [...stack.slice(stack.indexOf(id)), id] };
    }
    const mode = modes[id];
    if (!mode) {
      missing.push(id);
      return { ok: true };
    }
    if (mode.enabled === false) return { ok: true };
    path.push(id);
    for (const item of mode.layers || []) {
      if (layerMatches(item, query)) {
        activeLayers.push({
          layer: item.layer,
          ref: item.ref,
          usage: item.usage,
          time: copyTimeOutput(item.time),
        });
      }
    }
    const nextStack = [...stack, id];
    for (const cid of mode.children || []) {
      const res = walk(cid, nextStack);
      if (!res.ok) return res;
    }
    return { ok: true };
  }
  const walked = walk(rootId, []);
  if (!walked.ok) return { ok: false, cycle: walked.cycle, path, activeLayers, missing };
  return { ok: true, path, activeLayers, missing };
}

function collectFromXStateMachine(machine, createActor, modes, rootId, query) {
  const path = [];
  const activeLayers = [];
  const missing = [];
  const visitedNodes = [];
  function traverse(node) {
    if (!node || typeof node !== 'object') return;
    visitedNodes.push(node);
    const meta = node.meta;
    if (meta && meta.kind === 'mode' && typeof meta.modeId === 'string') {
      path.push(meta.modeId);
      const mode = modes[meta.modeId];
      for (const cid of mode?.children || []) {
        if (!modes[cid]) missing.push(cid);
      }
    } else if (meta && meta.kind === 'layer') {
      if (layerMatches(meta, query)) {
        activeLayers.push({
          layer: meta.layer,
          ref: meta.ref,
          usage: meta.usage,
          time: copyTimeOutput(meta.time),
        });
      }
    }
    if (node.states && typeof node.states === 'object') {
      for (const child of Object.values(node.states)) traverse(child);
    }
  }
  if (typeof createActor === 'function') {
    const actor = createActor(machine);
    actor.start();
    const snap = actor.getSnapshot();
    const nodes = Array.isArray(snap?._nodes) ? snap._nodes : [];
    for (const n of nodes) {
      const meta = n?.meta;
      if (meta && meta.kind === 'mode' && typeof meta.modeId === 'string') {
        if (!path.includes(meta.modeId)) path.push(meta.modeId);
        for (const cid of modes[meta.modeId]?.children || []) {
          if (!modes[cid] && !missing.includes(cid)) missing.push(cid);
        }
      } else if (meta && meta.kind === 'layer' && layerMatches(meta, query)) {
        activeLayers.push({
          layer: meta.layer,
          ref: meta.ref,
          usage: meta.usage,
          time: copyTimeOutput(meta.time),
        });
      }
    }
    actor.stop();
  }
  if (path.length === 0) traverse(machine.root || machine.config);
  return { ok: true, path, activeLayers, missing, rootId };
}

export function resolveModeContext(state, query = {}, opts = {}) {
  const modes = normalizeModesMap(isPlain(state) ? state.modes : {});
  const q = isPlain(query) ? query : {};
  const loaderOpt = typeof opts === 'function' ? opts : (opts?.loader || null);
  const rootId = pickRootId(modes, q.rootId || opts?.rootId);
  if (!rootId) {
    const engine = getEngineFromLoader(loaderOpt);
    return {
      ok: true,
      engine: engine ? 'xstate' : 'fallback',
      xstateVersion: engine ? engine.version : null,
      rootId: null,
      path: [],
      activeLayers: [],
      missing: [],
    };
  }
  const cycle = detectModeCycle(modes, rootId);
  if (cycle) {
    const engine = getEngineFromLoader(loaderOpt);
    return {
      ok: false,
      code: MODE_ERROR_CODES.CYCLE_DETECTED,
      engine: engine ? 'xstate' : 'fallback',
      xstateVersion: engine ? engine.version : null,
      rootId,
      path: cycle,
      activeLayers: [],
      missing: [],
    };
  }
  const engine = getEngineFromLoader(loaderOpt);
  if (engine) {
    const built = buildModeMachine(modes, rootId, { loader: () => engine });
    if (built.ok) {
      try {
        const res = collectFromXStateMachine(built.machine, engine.createActor, modes, rootId, q);
        return {
          ok: true,
          engine: 'xstate',
          xstateVersion: engine.version,
          rootId,
          path: res.path,
          activeLayers: res.activeLayers,
          missing: res.missing,
        };
      } catch {
        // Fall through to pure JS evaluator if runtime traversal fails.
      }
    }
  }
  const fb = collectFallback(modes, rootId, q);
  if (!fb.ok) {
    return {
      ok: false,
      code: MODE_ERROR_CODES.CYCLE_DETECTED,
      engine: 'fallback',
      xstateVersion: null,
      rootId,
      path: fb.cycle || [],
      activeLayers: [],
      missing: fb.missing,
    };
  }
  return {
    ok: true,
    engine: 'fallback',
    xstateVersion: null,
    rootId,
    path: fb.path,
    activeLayers: fb.activeLayers,
    missing: fb.missing,
  };
}

export function buildModeTreeSummary(state) {
  const modes = normalizeModesMap(isPlain(state) ? state.modes : {});
  const ids = Object.keys(modes);
  const resolved = resolveModeContext({ modes }, {});
  return {
    count: ids.length,
    ids,
    modes,
    resolved,
  };
}

export function planModeComposition(state, input = {}) {
  const baseModes = normalizeModesMap(isPlain(state) ? state.modes : {});
  const nextModes = clone(baseModes);
  const ops = Array.isArray(input?.ops) ? input.ops : (input?.mode ? [{ op: 'upsert', mode: input.mode }] : []);
  if (ops.length === 0) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'no_mode_ops' };
  }
  const changedIds = [];
  for (const rawOp of ops) {
    const op = rawOp?.op || 'upsert';
    if (op === 'remove' || op === 'delete') {
      const id = rawOp.id || rawOp.modeId;
      if (!validId(id)) return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: 'invalid_mode_id' };
      delete nextModes[id];
      changedIds.push(id);
    } else if (op === 'upsert' || op === 'set') {
      const candidate = rawOp.mode || rawOp;
      const norm = normalizeModeEntry(candidate.id, candidate);
      if (!norm.ok) return norm;
      nextModes[norm.value.id] = norm.value;
      changedIds.push(norm.value.id);
    } else {
      return { ok: false, code: MODE_ERROR_CODES.INVALID_MODE, reason: `unsupported_op:${String(op)}` };
    }
  }
  const cycle = detectModeCycle(nextModes, input?.rootId);
  if (cycle) {
    return { ok: false, code: MODE_ERROR_CODES.CYCLE_DETECTED, cycle };
  }
  const preview = resolveModeContext({ modes: nextModes }, {
    rootId: input?.rootId,
    subjectId: input?.subjectId,
    at: input?.at,
    usage: input?.usage,
  });
  const planBody = {
    schema: 'p1.mode_plan.v1',
    ops: clone(ops),
    nextModes,
    changedIds,
    rootId: preview.rootId,
    baseRev: Number.isInteger(state?.studioRev) ? state.studioRev : 0,
  };
  const planId = `mp_${hashText(stableStringify(planBody))}`;
  const inputDigest = hashText(stableStringify({ ops, rootId: input?.rootId ?? null }));
  return {
    ok: true,
    planId,
    plan: { ...planBody, planId, inputDigest },
    preview,
    changedIds,
  };
}

export function applyModeComposition(state, planEnvelope, opts = {}) {
  const plan = planEnvelope?.plan || planEnvelope;
  const commandId = opts?.commandId;
  if (!plan?.planId || !isPlain(plan.nextModes) || !validId(commandId)) {
    return { ok: false, code: MODE_ERROR_CODES.INVALID_COMMAND };
  }
  const receipts = isPlain(state?.modeReceipts) ? state.modeReceipts : {};
  const prior = receipts[commandId];
  if (prior) {
    const samePlan = prior.planId === plan.planId && prior.commandId === commandId;
    const sameDigest = Boolean(prior.inputDigest && plan.inputDigest && prior.inputDigest === plan.inputDigest);
    if (samePlan || sameDigest) {
      return { ok: true, replayed: true, state, receipt: clone(prior) };
    }
    return { ok: false, code: MODE_ERROR_CODES.COMMAND_CONFLICT, commandId, planId: plan.planId };
  }
  const cycle = detectModeCycle(plan.nextModes, plan.rootId);
  if (cycle) {
    return { ok: false, code: MODE_ERROR_CODES.CYCLE_DETECTED, cycle };
  }
  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: plan.planId,
    ...(plan.inputDigest ? { inputDigest: plan.inputDigest } : {}),
    targetVersion: baseRev + 1,
    providerId: 'mode_composition',
    changedIds: [...(plan.changedIds || [])],
    committed: true,
  };
  const nextState = {
    ...state,
    modes: clone(plan.nextModes),
    modeReceipts: { ...receipts, [commandId]: receipt },
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}
