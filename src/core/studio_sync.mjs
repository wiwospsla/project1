// Multi-window CRDT sync for unified_studio_state powered by vendored yjs (MIT) + lib0 (MIT).
// Zero IO, pure deterministic helpers, zero network, <= 140 cols per line.
// No new KV keys; all merged fields preserve the exact unified_studio_state top-level shape.

import { createHash } from 'node:crypto';
import * as Y from './vendor/yjs/dist/yjs.js';

export const SYNC_SCHEMA = 'p1.studio_sync.v1';
export const SYNC_PLAN_SCHEMA = 'p1.studio_sync_plan.v1';
export const SYNC_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const SYNC_PROVIDER_ID = 'studio.yjs_sync';
export const SYNC_ACTION = 'studio_sync';
export const SYNC_MAP_NAME = 'studio';
export const SYNC_OPS_NAME = 'studioOps';

const DEFAULT_CLIENT_ID = 'client-local';
const COMMAND_ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isValidCommandId = (id) => typeof id === 'string' && COMMAND_ID_RE.test(id);

function cloneValue(val) {
  if (val === undefined) return undefined;
  try {
    return structuredClone(val);
  } catch {
    return JSON.parse(JSON.stringify(val));
  }
}

function stableStringify(val) {
  return JSON.stringify(val, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const sorted = {};
    for (const k of Object.keys(v).sort()) {
      sorted[k] = v[k];
    }
    return sorted;
  });
}

function hashHex(input) {
  return createHash('sha256').update(String(input)).digest('hex');
}

function toUint8Array(value) {
  if (value instanceof Uint8Array && !(value instanceof DataView)) {
    return value;
  }
  return null;
}

function clientIdToNumeric(clientId) {
  const hex = hashHex(`yjs-client:${String(clientId || DEFAULT_CLIENT_ID)}`).slice(0, 8);
  const num = Number.parseInt(hex, 16) & 0x7fffffff;
  return num > 0 ? num : 1;
}

function valuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}

function buildUpdateDigest(update) {
  const buf = toUint8Array(update);
  if (!buf) return 'invalid';
  return hashHex(Buffer.from(buf).toString('base64')).slice(0, 24);
}

/**
 * Normalize raw ops log from a Y.Array into plain records.
 */
function readOpsArray(opsArray) {
  const raw = opsArray.toArray();
  const out = [];
  for (const item of raw) {
    if (!isPlain(item) || typeof item.key !== 'string') continue;
    out.push({
      clientId: String(item.clientId || ''),
      key: item.key,
      value: cloneValue(item.value),
      clock: Number.isFinite(Number(item.clock)) ? Number(item.clock) : 0,
      prevClock: item.prevClock && isPlain(item.prevClock) ? cloneValue(item.prevClock) : null,
      opId: typeof item.opId === 'string' ? item.opId : '',
    });
  }
  return out;
}

/**
 * Detect concurrent conflicting writes to the same key by different clientIds.
 * Two ops from different clients conflict if they write different values to the same key
 * and neither causally observed the other's client clock when written (concurrent vector clocks).
 * If prevClock metadata is absent, any different-client write to the same key with distinct values
 * is treated as a conflict so no side's value is silently dropped.
 */
function computeConflicts(ops) {
  const byKey = new Map();
  for (const op of ops) {
    if (!op.key || !op.clientId) continue;
    let list = byKey.get(op.key);
    if (!list) {
      list = [];
      byKey.set(op.key, list);
    }
    list.push(op);
  }

  const conflicts = [];
  const sortedKeys = [...byKey.keys()].sort();
  for (const key of sortedKeys) {
    const keyOps = byKey.get(key);
    // Keep latest op per clientId for this key.
    const latestByClient = new Map();
    for (const op of keyOps) {
      const prev = latestByClient.get(op.clientId);
      if (!prev || op.clock >= prev.clock) {
        latestByClient.set(op.clientId, op);
      }
    }
    if (latestByClient.size < 2) continue;

    // Group ops that are concurrent with at least one other client's op with a different value.
    const entries = [...latestByClient.values()].sort((a, b) => a.clientId.localeCompare(b.clientId));
    const involved = new Map();
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        if (valuesEqual(a.value, b.value)) continue;
        const aSawB = a.prevClock ? Number(a.prevClock[b.clientId] || 0) >= b.clock : false;
        const bSawA = b.prevClock ? Number(b.prevClock[a.clientId] || 0) >= a.clock : false;
        if (!aSawB && !bSawA) {
          involved.set(a.clientId, { clientId: a.clientId, value: cloneValue(a.value) });
          involved.set(b.clientId, { clientId: b.clientId, value: cloneValue(b.value) });
        }
      }
    }
    if (involved.size >= 2) {
      const values = [...involved.values()].sort((a, b) => a.clientId.localeCompare(b.clientId));
      conflicts.push({ key, values });
    }
  }
  return conflicts;
}

/**
 * Create a deterministic Y.Doc-backed sync session for a unified_studio_state snapshot.
 */
export function createSyncSession(state = {}, options = {}) {
  const clientId = typeof options?.clientId === 'string' && options.clientId.trim()
    ? options.clientId.trim()
    : DEFAULT_CLIENT_ID;
  const doc = new Y.Doc();
  // Assign a deterministic numeric Yjs clientID derived from string clientId.
  doc.clientID = clientIdToNumeric(clientId);

  const studioMap = doc.getMap(SYNC_MAP_NAME);
  const opsArray = doc.getArray(SYNC_OPS_NAME);
  const baseState = isPlain(state) ? state : {};
  const baseKeys = Object.keys(baseState).sort();
  let localClock = 0;

  if (baseKeys.length > 0) {
    // Seed initial snapshot deterministically using a fixed bootstrap clientID so two
    // sessions initialized from the same base state share identical base item IDs.
    const ownId = doc.clientID;
    doc.clientID = 1;
    doc.transact(() => {
      for (const k of baseKeys) {
        const v = baseState[k];
        if (v !== undefined) {
          studioMap.set(k, cloneValue(v));
        }
      }
    }, 'seed');
    doc.clientID = ownId;
  }

  // Track highest observed logical clock per string clientId.
  const observedClock = () => {
    const map = {};
    for (const op of readOpsArray(opsArray)) {
      if (!op.clientId) continue;
      const prev = map[op.clientId] || 0;
      if (op.clock > prev) map[op.clientId] = op.clock;
    }
    return map;
  };

  const applyLocal = (patch) => {
    if (!isPlain(patch) || typeof patch.key !== 'string' || !patch.key) {
      throw new TypeError('applyLocal requires { key, value }');
    }
    const { key, value } = patch;
    const prevClock = observedClock();
    const nextClock = Math.max(localClock, prevClock[clientId] || 0) + 1;
    localClock = nextClock;
    const opRecord = {
      clientId,
      key,
      value: cloneValue(value),
      clock: nextClock,
      prevClock,
      opId: `${clientId}:${nextClock}:${key}`,
    };
    doc.transact(() => {
      if (value === undefined) {
        studioMap.delete(key);
      } else {
        studioMap.set(key, cloneValue(value));
      }
      opsArray.push([opRecord]);
    }, `local:${clientId}`);
    return cloneValue(opRecord);
  };

  const encodeUpdate = (stateVector) => {
    if (stateVector !== undefined) {
      const sv = toUint8Array(stateVector);
      if (!sv) throw new TypeError('encodeUpdate stateVector must be a Uint8Array');
      return Y.encodeStateAsUpdate(doc, sv);
    }
    return Y.encodeStateAsUpdate(doc);
  };

  const encodeStateVector = () => Y.encodeStateVector(doc);

  const applyRemote = (update) => {
    const buf = toUint8Array(update);
    if (!buf || buf.byteLength === 0) {
      throw new TypeError('applyRemote requires a non-empty Uint8Array update');
    }
    Y.applyUpdate(doc, buf, 'remote');
  };

  const toState = () => {
    const out = {};
    const entries = [...studioMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [k, v] of entries) {
      out[k] = cloneValue(v);
    }
    return out;
  };

  const conflicts = () => computeConflicts(readOpsArray(opsArray));

  const getOps = () => readOpsArray(opsArray);

  return {
    schema: SYNC_SCHEMA,
    doc,
    clientId,
    applyLocal,
    encodeUpdate,
    encodeStateVector,
    applyRemote,
    toState,
    conflicts,
    getOps,
  };
}

/**
 * Merge a remote Yjs update into a local sync session.
 * Different top-level fields are both kept; same-field concurrent writes resolve
 * deterministically via Yjs CRDT rules while recording both values in conflicts().
 */
export function mergeConcurrent(localSession, remoteUpdate) {
  if (!localSession || typeof localSession.applyRemote !== 'function' || typeof localSession.toState !== 'function') {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      reason: 'invalid_local_session',
      degraded: true,
      fallbackLocal: true,
    };
  }
  const buf = toUint8Array(remoteUpdate);
  if (!buf || buf.byteLength === 0) {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      reason: 'update_not_uint8array',
      degraded: true,
      fallbackLocal: true,
      state: localSession.toState(),
      conflicts: localSession.conflicts(),
      mergedKeys: [],
    };
  }
  const before = localSession.toState();
  try {
    localSession.applyRemote(buf);
  } catch (err) {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      reason: String(err?.message || err || 'apply_update_failed').slice(0, 120),
      degraded: true,
      fallbackLocal: true,
      state: before,
      conflicts: localSession.conflicts(),
      mergedKeys: [],
    };
  }
  let after;
  try {
    after = localSession.toState();
  } catch (err) {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      reason: String(err?.message || err || 'to_state_failed').slice(0, 120),
      degraded: true,
      fallbackLocal: true,
      state: before,
      conflicts: [],
      mergedKeys: [],
    };
  }
  const conflictList = localSession.conflicts();
  const keySet = new Set([...Object.keys(before), ...Object.keys(after)]);
  const mergedKeys = [];
  for (const k of [...keySet].sort()) {
    const hadBefore = Object.hasOwn(before, k);
    const hasAfter = Object.hasOwn(after, k);
    if (hadBefore !== hasAfter || !valuesEqual(before[k], after[k])) {
      mergedKeys.push(k);
    }
  }
  for (const c of conflictList) {
    if (!mergedKeys.includes(c.key)) {
      mergedKeys.push(c.key);
    }
  }
  mergedKeys.sort();
  return {
    ok: true,
    schema: SYNC_SCHEMA,
    state: after,
    conflicts: conflictList,
    mergedKeys,
    degraded: false,
  };
}

/**
 * Pure read-only preview for applying a remote Yjs update to a studio state.
 * Never mutates input state. Supports idempotent replay via receipt lookup.
 */
export function planSyncApply(state, opts = {}) {
  const safeState = isPlain(state) ? state : {};
  const commandId = isValidCommandId(opts?.commandId) ? opts.commandId : '';
  const update = opts?.update;
  const clientId = typeof opts?.clientId === 'string' && opts.clientId.trim()
    ? opts.clientId.trim()
    : 'server-sync';
  const priorReceipts = isPlain(opts?.receipts) ? opts.receipts : null;

  if (commandId && priorReceipts && priorReceipts[commandId]) {
    const prior = cloneValue(priorReceipts[commandId]);
    return {
      ok: true,
      replayed: true,
      schema: SYNC_PLAN_SCHEMA,
      planId: prior.planId || `sync-plan:${commandId}`,
      commandId,
      clientId,
      mergedKeys: Array.isArray(prior.mergedKeys) ? [...prior.mergedKeys] : [],
      conflicts: Array.isArray(prior.conflicts) ? cloneValue(prior.conflicts) : [],
      degraded: Boolean(prior.degraded),
      receipt: prior,
      update: null,
    };
  }

  const updateBuf = toUint8Array(update);
  const digest = buildUpdateDigest(updateBuf);
  const planId = `sync-plan:${hashHex(`${commandId || 'auto'}:${digest}`).slice(0, 16)}`;

  if (!updateBuf || updateBuf.byteLength === 0) {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      schema: SYNC_PLAN_SCHEMA,
      planId,
      commandId: commandId || planId,
      clientId,
      fallbackLocal: true,
      degraded: true,
      mergedKeys: [],
      conflicts: [],
      state: cloneValue(safeState),
      reason: 'update_not_uint8array',
    };
  }

  // Rehearse merge inside an isolated session without mutating caller state.
  const probe = createSyncSession(safeState, { clientId });
  const merged = mergeConcurrent(probe, updateBuf);
  if (!merged.ok) {
    return {
      ok: false,
      code: 'SYNC_UPDATE_INVALID',
      schema: SYNC_PLAN_SCHEMA,
      planId,
      commandId: commandId || planId,
      clientId,
      fallbackLocal: true,
      degraded: true,
      mergedKeys: [],
      conflicts: [],
      state: cloneValue(safeState),
      reason: merged.reason || 'merge_failed',
    };
  }

  return {
    ok: true,
    replayed: false,
    schema: SYNC_PLAN_SCHEMA,
    planId,
    commandId: commandId || planId,
    clientId,
    mergedKeys: merged.mergedKeys,
    conflicts: merged.conflicts,
    degraded: false,
    update: new Uint8Array(updateBuf),
    previewState: merged.state,
  };
}

/**
 * Apply a planned (or direct) sync update onto studio state, emitting p1.backbone_receipt.v1.
 * On invalid/corrupted update, returns fallbackLocal:true with degraded:true while preserving
 * local state and any localApplied patch so no local data is ever lost.
 */
export function applySyncApply(state, plan, opts = {}) {
  const safeState = isPlain(state) ? cloneValue(state) : {};
  const commandId = isValidCommandId(opts?.commandId)
    ? opts.commandId
    : (isValidCommandId(plan?.commandId) ? plan.commandId : 'sync-auto');
  const priorReceipts = isPlain(opts?.receipts) ? opts.receipts : null;
  const localApplied = isPlain(opts?.localApplied) ? cloneValue(opts.localApplied) : null;

  const fallbackWith = (code, reason, planId = `sync-plan:${hashHex(commandId).slice(0, 16)}`) => {
    const recovered = cloneValue(safeState);
    if (localApplied && typeof localApplied.key === 'string' && localApplied.key) {
      recovered[localApplied.key] = cloneValue(localApplied.value);
    }
    const receipt = Object.freeze({
      schema: SYNC_RECEIPT_SCHEMA,
      providerId: SYNC_PROVIDER_ID,
      action: SYNC_ACTION,
      commandId,
      planId,
      mergedKeys: [],
      conflicts: [],
      degraded: true,
      fallbackLocal: true,
      committed: false,
    });
    return {
      ok: false,
      code,
      reason,
      fallbackLocal: true,
      degraded: true,
      localApplied,
      state: recovered,
      mergedKeys: [],
      conflicts: [],
      receipt,
      replayed: false,
    };
  };

  if (priorReceipts && priorReceipts[commandId]) {
    const prior = cloneValue(priorReceipts[commandId]);
    return {
      ok: true,
      replayed: true,
      schema: SYNC_SCHEMA,
      state: safeState,
      mergedKeys: Array.isArray(prior.mergedKeys) ? [...prior.mergedKeys] : [],
      conflicts: Array.isArray(prior.conflicts) ? cloneValue(prior.conflicts) : [],
      degraded: Boolean(prior.degraded),
      receipt: prior,
    };
  }

  if (plan?.replayed && plan?.receipt) {
    return {
      ok: true,
      replayed: true,
      schema: SYNC_SCHEMA,
      state: safeState,
      mergedKeys: Array.isArray(plan.receipt.mergedKeys) ? [...plan.receipt.mergedKeys] : [],
      conflicts: Array.isArray(plan.receipt.conflicts) ? cloneValue(plan.receipt.conflicts) : [],
      degraded: Boolean(plan.receipt.degraded),
      receipt: cloneValue(plan.receipt),
    };
  }

  if (!isPlain(plan) || plan.ok === false) {
    return fallbackWith(
      plan?.code || 'SYNC_UPDATE_INVALID',
      plan?.reason || 'invalid_plan',
      plan?.planId || undefined,
    );
  }

  const updateBuf = toUint8Array(plan.update);
  if (!updateBuf || updateBuf.byteLength === 0) {
    return fallbackWith('SYNC_UPDATE_INVALID', 'missing_plan_update', plan.planId);
  }

  const session = createSyncSession(safeState, { clientId: plan.clientId || 'server-sync' });
  if (localApplied && typeof localApplied.key === 'string' && localApplied.key) {
    session.applyLocal(localApplied);
  }
  const merged = mergeConcurrent(session, updateBuf);
  if (!merged.ok) {
    return fallbackWith(merged.code || 'SYNC_UPDATE_INVALID', merged.reason || 'merge_failed', plan.planId);
  }

  const receipt = Object.freeze({
    schema: SYNC_RECEIPT_SCHEMA,
    providerId: SYNC_PROVIDER_ID,
    action: SYNC_ACTION,
    commandId,
    planId: plan.planId || `sync-plan:${hashHex(commandId).slice(0, 16)}`,
    mergedKeys: [...merged.mergedKeys],
    conflicts: cloneValue(merged.conflicts),
    degraded: false,
    committed: true,
  });

  return {
    ok: true,
    replayed: false,
    schema: SYNC_SCHEMA,
    state: merged.state,
    mergedKeys: [...merged.mergedKeys],
    conflicts: cloneValue(merged.conflicts),
    degraded: false,
    receipt,
  };
}

/**
 * Check whether the vendored Yjs runtime is usable.
 */
export function isYjsReady() {
  try {
    if (typeof Y.Doc !== 'function') return false;
    const d = new Y.Doc();
    d.getMap('probe').set('ok', true);
    const out = Y.encodeStateAsUpdate(d);
    return out instanceof Uint8Array && out.byteLength > 0;
  } catch {
    return false;
  }
}

export { Y };
