// Pure deterministic unified undo/redo powered by vendored fast-json-patch (RFC 6902).
// Records live exclusively inside state.patchUndo (no new KV key).
// Zero IO, zero clock, zero randomness, zero network, <= 140 cols per line.

import { applyPatch, compare, deepClone } from './vendor/fast-json-patch/index.js';

export const PATCH_UNDO_SCHEMA = 'p1.patch_undo.v1';
export const PATCH_UNDO_PLAN_SCHEMA = 'p1.patch_undo_plan.v1';
export const PATCH_UNDO_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const PATCH_UNDO_PROVIDER_ID = 'patch_undo';

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const validId = (id) => typeof id === 'string' && ID_RE.test(id);

function stripPatchUndo(state) {
  if (!isPlain(state)) return {};
  const copy = {};
  for (const [k, v] of Object.entries(state)) {
    if (k === 'patchUndo') continue;
    copy[k] = v;
  }
  return copy;
}

function cloneJson(v) {
  return v === undefined ? undefined : deepClone(v);
}

function normalizeStore(raw) {
  const groups = isPlain(raw?.groups) ? cloneJson(raw.groups) : {};
  const order = Array.isArray(raw?.order)
    ? raw.order.filter((id) => typeof id === 'string' && Object.hasOwn(groups, id))
    : Object.keys(groups);
  const settled = isPlain(raw?.settled) ? cloneJson(raw.settled) : {};
  return {
    schema: PATCH_UNDO_SCHEMA,
    groups,
    order,
    settled,
  };
}

function sanitizeGroupId(meta, order) {
  const raw = typeof meta?.groupId === 'string' ? meta.groupId.trim() : '';
  if (validId(raw)) return raw;
  const base = `pg_${order.length + 1}`;
  return validId(base) ? base : `pg_${Math.abs(order.length + 1)}`;
}

function applyOps(doc, ops) {
  const safeOps = Array.isArray(ops) ? ops : [];
  if (!safeOps.length) return cloneJson(doc);
  const res = applyPatch(cloneJson(doc), cloneJson(safeOps), true, false);
  return res.newDocument;
}

/**
 * Start a patch group against a baseline state snapshot.
 * Does not mutate state.
 */
export function beginPatchGroup(state, meta = {}) {
  const baseline = stripPatchUndo(state);
  const store = normalizeStore(state?.patchUndo);
  const groupId = sanitizeGroupId(meta, store.order);
  return {
    schema: PATCH_UNDO_SCHEMA,
    groupId,
    label: typeof meta?.label === 'string' ? meta.label : '',
    commandId: validId(meta?.commandId) ? meta.commandId : groupId,
    at: meta?.at ?? null,
    domains: Array.isArray(meta?.domains) ? meta.domains.map((d) => String(d)) : null,
    status: 'applied',
    before: cloneJson(baseline),
    current: cloneJson(baseline),
    patches: [],
    inverse: [],
  };
}

/**
 * Append RFC 6902 forward/inverse diffs from group.current to nextState.
 * Returns the updated group (without mutating the input state).
 */
export function appendPatch(group, nextState) {
  if (!isPlain(group) || !isPlain(group.current)) {
    throw new TypeError('appendPatch requires a group from beginPatchGroup');
  }
  const target = stripPatchUndo(nextState);
  const forward = compare(group.current, target);
  if (!forward.length) return group;
  return {
    ...group,
    current: cloneJson(target),
    patches: [...(Array.isArray(group.patches) ? group.patches : []), ...forward],
    inverse: compare(target, group.before),
  };
}

/**
 * Compute RFC 6902 inverse patch restoring after -> before.
 */
export function produceInverse(group) {
  if (!isPlain(group)) return [];
  if (isPlain(group.current) && isPlain(group.before)) {
    return compare(group.current, group.before);
  }
  if (Array.isArray(group.inverse)) return cloneJson(group.inverse);
  return [];
}

/**
 * Commit a built patch group into nextState.patchUndo (immutable return).
 */
export function commitPatchGroup(nextState, group) {
  const base = isPlain(nextState) ? cloneJson(nextState) : {};
  const store = normalizeStore(base.patchUndo);
  const finalized = {
    schema: PATCH_UNDO_SCHEMA,
    groupId: group.groupId,
    label: group.label || '',
    commandId: group.commandId || group.groupId,
    at: group.at ?? null,
    domains: Array.isArray(group.domains) ? [...group.domains] : null,
    status: 'applied',
    patches: cloneJson(group.patches || []),
    inverse: produceInverse(group),
    beforeKeys: isPlain(group.before) ? Object.keys(group.before) : [],
  };
  store.groups[group.groupId] = finalized;
  if (!store.order.includes(group.groupId)) store.order.push(group.groupId);
  base.patchUndo = store;
  return base;
}

/**
 * Read-only snapshot of state.patchUndo.
 */
export function resolvePatchUndo(state) {
  const store = normalizeStore(state?.patchUndo);
  const groups = store.order.map((id) => {
    const g = store.groups[id];
    return {
      groupId: g.groupId,
      label: g.label || '',
      commandId: g.commandId || g.groupId,
      status: g.status || 'applied',
      patchCount: Array.isArray(g.patches) ? g.patches.length : 0,
      inverseCount: Array.isArray(g.inverse) ? g.inverse.length : 0,
      domains: Array.isArray(g.domains) ? [...g.domains] : null,
      at: g.at ?? null,
    };
  });
  return {
    ok: true,
    schema: PATCH_UNDO_SCHEMA,
    count: groups.length,
    order: [...store.order],
    groups,
  };
}

/**
 * Pure read-only preview for undo/redo of a recorded patch group.
 * Never mutates state.
 */
export function planPatchUndo(state, opts = {}) {
  const groupId = typeof opts?.groupId === 'string' ? opts.groupId.trim() : '';
  const dir = opts?.dir === 'redo' ? 'redo' : 'undo';
  if (!validId(groupId)) {
    return { ok: false, code: 'INVALID_GROUP_ID', dir };
  }
  const store = normalizeStore(state?.patchUndo);
  const group = store.groups[groupId];
  if (!group) {
    return { ok: false, code: 'GROUP_NOT_FOUND', groupId, dir };
  }
  const targetStatus = dir === 'undo' ? 'undone' : 'applied';
  const settleKey = `${groupId}:${dir}`;
  const alreadySettled = group.status === targetStatus && Boolean(store.settled[settleKey]);
  if (alreadySettled) {
    return {
      ok: true,
      replayed: true,
      schema: PATCH_UNDO_PLAN_SCHEMA,
      groupId,
      dir,
      targetStatus,
      ops: [],
      commandId: opts?.commandId || `${groupId}:${dir}`,
      at: opts?.at ?? null,
      receipt: cloneJson(store.settled[settleKey]),
    };
  }
  if (group.status === targetStatus) {
    return { ok: false, code: dir === 'undo' ? 'ALREADY_UNDONE' : 'ALREADY_APPLIED', groupId, dir };
  }
  const ops = dir === 'undo' ? cloneJson(group.inverse || []) : cloneJson(group.patches || []);
  return {
    ok: true,
    replayed: false,
    schema: PATCH_UNDO_PLAN_SCHEMA,
    groupId,
    dir,
    targetStatus,
    ops,
    commandId: validId(opts?.commandId) ? opts.commandId : `${groupId}:${dir}`,
    at: opts?.at ?? null,
  };
}

/**
 * Apply a plan produced by planPatchUndo.
 * Returns a new state containing updated patchUndo metadata and a receipt.
 * Replaying the same groupId+dir returns { ok: true, replayed: true } without re-applying.
 */
export function applyPatchUndo(state, plan) {
  if (!isPlain(plan) || plan.ok === false || !validId(plan.groupId)) {
    return { ok: false, code: plan?.code || 'INVALID_PLAN' };
  }
  const dir = plan.dir === 'redo' ? 'redo' : 'undo';
  const store = normalizeStore(state?.patchUndo);
  const group = store.groups[plan.groupId];
  if (!group) {
    return { ok: false, code: 'GROUP_NOT_FOUND', groupId: plan.groupId, dir };
  }
  const settleKey = `${plan.groupId}:${dir}`;
  if (plan.replayed || (group.status === plan.targetStatus && store.settled[settleKey])) {
    return {
      ok: true,
      replayed: true,
      state,
      receipt: cloneJson(store.settled[settleKey] || plan.receipt || null),
    };
  }

  const baseBody = stripPatchUndo(state);
  const nextBody = applyOps(baseBody, plan.ops);
  const nextStatus = dir === 'undo' ? 'undone' : 'applied';
  const receipt = {
    schema: PATCH_UNDO_RECEIPT_SCHEMA,
    commandId: validId(plan.commandId) ? plan.commandId : `${plan.groupId}:${dir}`,
    groupId: plan.groupId,
    providerId: PATCH_UNDO_PROVIDER_ID,
    action: dir,
    status: nextStatus,
    at: plan.at ?? null,
    opCount: Array.isArray(plan.ops) ? plan.ops.length : 0,
    committed: true,
  };

  store.groups[plan.groupId] = {
    ...group,
    status: nextStatus,
  };
  store.settled[settleKey] = cloneJson(receipt);
  const nextState = {
    ...nextBody,
    patchUndo: store,
  };
  return {
    ok: true,
    replayed: false,
    state: nextState,
    receipt: cloneJson(receipt),
  };
}

/**
 * Convenience wrapper to undo a recorded patch group by groupId.
 */
export function undoPatchGroup(state, groupId, opts = {}) {
  const plan = planPatchUndo(state, { ...opts, groupId, dir: 'undo' });
  if (!plan.ok) return plan;
  return applyPatchUndo(state, plan);
}

/**
 * Convenience wrapper to redo an undone patch group by groupId.
 */
export function redoPatchGroup(state, groupId, opts = {}) {
  const plan = planPatchUndo(state, { ...opts, groupId, dir: 'redo' });
  if (!plan.ok) return plan;
  return applyPatchUndo(state, plan);
}

function restoreSliceForCompare(currentMap, deltaMap) {
  const next = isPlain(currentMap) ? cloneJson(currentMap) : {};
  if (!isPlain(deltaMap)) return next;
  for (const [key, val] of Object.entries(deltaMap)) {
    if (val === null || val === undefined) delete next[key];
    else next[key] = cloneJson(val);
  }
  return next;
}

/**
 * Bridge existing state.intentRuns[commandId] into a unified RFC 6902 patch group
 * without changing intent_orchestrator.mjs behavior.
 */
export function recordIntentRunAsPatchGroup(state, commandId, opts = {}) {
  if (!validId(commandId)) {
    return { ok: false, code: 'INVALID_COMMAND', commandId };
  }
  const runs = isPlain(state?.intentRuns) ? state.intentRuns : {};
  const record = runs[commandId];
  if (!record || !isPlain(record.before) || !isPlain(record.after)) {
    return { ok: false, code: 'RUN_NOT_FOUND', commandId };
  }
  const domains = Object.keys(record.before);
  const beforeState = stripPatchUndo(state);
  const afterState = cloneJson(beforeState);
  for (const domain of domains) {
    beforeState[domain] = restoreSliceForCompare(state?.[domain], record.before[domain]);
  }
  if (isPlain(afterState.intentRuns)) {
    delete afterState.intentRuns[commandId];
    delete beforeState.intentRuns[commandId];
  }
  const groupId = validId(opts?.groupId) ? opts.groupId : `intent:${commandId}`;
  const group = appendPatch(
    beginPatchGroup(beforeState, {
      groupId,
      commandId,
      label: record.text || `intent:${commandId}`,
      at: opts?.at ?? record.at ?? null,
      domains,
    }),
    afterState,
  );
  // Restore intentRuns inside current state while keeping patchUndo metadata attached.
  const nextState = commitPatchGroup(state, group);
  return {
    ok: true,
    groupId,
    group: cloneJson(nextState.patchUndo.groups[groupId]),
    state: nextState,
  };
}
