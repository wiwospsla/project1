// src/core/sharded_history.mjs - Incremental slice-sharded Undo/Redo transaction stack.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Replaces naive full-state JSON deep clones inside history stacks with dirty-slice diffs:
//   Each transaction stores ONLY the top-level slices whose serialized content actually changed
//   (e.g. only `scenes` or only `cube`), dramatically shrinking SQLite history footprint.

const DEFAULT_MAX_STEPS = 40;
export const MAX_ENTRY_SLICE_BYTES = 256 * 1024;
export const MAX_TOTAL_HISTORY_BYTES = 2 * 1024 * 1024;
const HISTORY_SCHEMA = 'p1.sharded_history.v1';
const TRACKED_SLICES = Object.freeze([
  'tick', 'lifeTick', 'activeActorId', 'activeSceneId', 'actors', 'scenes', 'switches',
  'pages', 'commonEvents', 'activeGamelet', 'pendingGamelets', 'vibeHistory', 'auBranches',
  'cube', 'pluginRegistry', 'lastResult', 'stageAudio', 'rpBranch',
]);

export function createHistory() {
  return { schema: HISTORY_SCHEMA, undo: [], redo: [] };
}

function safeClone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function stableJson(v) {
  return JSON.stringify(v === undefined ? null : v);
}

// Pure UTF-8 byte length estimator (no TextEncoder/Buffer/node: globals).
function utf8ByteLength(text) {
  const s = String(text);
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonByteLength(value) {
  return utf8ByteLength(stableJson(value));
}

function isDroppedSlice(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && value.dropped === true && typeof value.slice === 'string' && typeof value.bytes === 'number');
}

function makeDroppedSlice(key, bytes) {
  return { dropped: true, bytes, slice: key };
}

function enforceSliceBudget(key, value, maxSliceBytes = MAX_ENTRY_SLICE_BYTES) {
  if (isDroppedSlice(value)) return value;
  const serialized = stableJson(value);
  const bytes = utf8ByteLength(serialized);
  if (bytes > maxSliceBytes) return makeDroppedSlice(key, bytes);
  return value;
}

function compactEntry(entry, maxSliceBytes = MAX_ENTRY_SLICE_BYTES) {
  if (!entry || typeof entry !== 'object') return entry;
  const before = {};
  const after = {};
  let hasDropped = false;
  const droppedSlices = [];
  const beforeMap = entry.before && typeof entry.before === 'object' ? entry.before : {};
  const afterMap = entry.after && typeof entry.after === 'object' ? entry.after : {};
  const keys = Array.isArray(entry.slices)
    ? entry.slices
    : [...new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])];
  for (const key of keys) {
    let sliceDropped = false;
    if (Object.prototype.hasOwnProperty.call(beforeMap, key)) {
      before[key] = enforceSliceBudget(key, beforeMap[key], maxSliceBytes);
      if (isDroppedSlice(before[key])) sliceDropped = true;
    }
    if (Object.prototype.hasOwnProperty.call(afterMap, key)) {
      after[key] = enforceSliceBudget(key, afterMap[key], maxSliceBytes);
      if (isDroppedSlice(after[key])) sliceDropped = true;
    }
    if (sliceDropped) {
      hasDropped = true;
      droppedSlices.push(key);
    }
  }
  const out = { ...entry, slices: keys, before, after };
  if (hasDropped) out.droppedSlices = droppedSlices;
  else if (Object.prototype.hasOwnProperty.call(out, 'droppedSlices')) delete out.droppedSlices;
  return out;
}

function historyTotalBytes(undo, redo) {
  return jsonByteLength({ schema: HISTORY_SCHEMA, undo, redo });
}

// Deterministic eviction: drop oldest undo entries first, then oldest redo entries.
function trimHistoryBudget(undoList, redoList, maxTotalBytes = MAX_TOTAL_HISTORY_BYTES) {
  const undo = undoList.slice();
  const redo = redoList.slice();
  let total = historyTotalBytes(undo, redo);
  if (total <= maxTotalBytes) return { schema: HISTORY_SCHEMA, undo, redo };
  const baseBytes = jsonByteLength({ schema: HISTORY_SCHEMA, undo: [], redo: [] });
  const undoSizes = undo.map((e) => jsonByteLength(e));
  const redoSizes = redo.map((e) => jsonByteLength(e));
  // Estimate overhead (commas between items) conservatively via exact recomputation when near boundary.
  let est = baseBytes
    + undoSizes.reduce((a, b) => a + b, 0) + Math.max(0, undo.length - 1)
    + redoSizes.reduce((a, b) => a + b, 0) + Math.max(0, redo.length - 1);
  let uIdx = 0;
  let rIdx = 0;
  while (uIdx < undo.length && est > maxTotalBytes) {
    est -= undoSizes[uIdx] + (uIdx < undo.length - 1 ? 1 : 0);
    uIdx += 1;
  }
  while (rIdx < redo.length && est > maxTotalBytes) {
    est -= redoSizes[rIdx] + (rIdx < redo.length - 1 ? 1 : 0);
    rIdx += 1;
  }
  const trimmedUndo = uIdx > 0 ? undo.slice(uIdx) : undo;
  const trimmedRedo = rIdx > 0 ? redo.slice(rIdx) : redo;
  while (trimmedUndo.length > 0 && historyTotalBytes(trimmedUndo, trimmedRedo) > maxTotalBytes) {
    trimmedUndo.shift();
  }
  while (trimmedRedo.length > 0 && historyTotalBytes(trimmedUndo, trimmedRedo) > maxTotalBytes) {
    trimmedRedo.shift();
  }
  return { schema: HISTORY_SCHEMA, undo: trimmedUndo, redo: trimmedRedo };
}

function applyBudgetToHistory(undo, redo, opts = {}) {
  const maxSliceBytes = Math.max(64, Math.trunc(Number(opts.maxSliceBytes) || MAX_ENTRY_SLICE_BYTES));
  const maxTotalBytes = Math.max(128, Math.trunc(Number(opts.maxTotalBytes) || MAX_TOTAL_HISTORY_BYTES));
  const compactedUndo = undo.map((e) => compactEntry(e, maxSliceBytes));
  const compactedRedo = redo.map((e) => compactEntry(e, maxSliceBytes));
  return trimHistoryBudget(compactedUndo, compactedRedo, maxTotalBytes);
}

// Immutable branch snapshots can be shared by id. Store only replacements and the desired order.
function branchPatch(rows, other) {
  const local = (rows || []).filter(b => b.kind !== 'world_model');
  const previous = new Map((other || []).filter(b => b.kind !== 'world_model').map(b => [b.id, b]));
  const changed = local.filter(b => !previous.has(b.id) || stableJson(b) !== stableJson(previous.get(b.id)));
  return { order: local.map(b => b.id), changed: safeClone(changed) };
}

// Compute minimal slice-level diff between prevState and nextState.
// Returns null if no tracked slice changed (prevents empty no-op Undo entries).
export function diffStateSlices(prevState, nextState) {
  const before = {};
  const after = {};
  const changed = [];
  for (const key of TRACKED_SLICES) {
    const pv = prevState?.[key];
    const nv = nextState?.[key];
    if (stableJson(pv) !== stableJson(nv)) {
      before[key] = key === 'auBranches' ? branchPatch(pv, nv) : safeClone(pv);
      after[key] = key === 'auBranches' ? branchPatch(nv, pv) : safeClone(nv);
      changed.push(key);
    }
  }
  if (changed.length === 0) return null;
  return { slices: changed, before, after };
}

export function applySlicePatch(baseState, patchMap = {}) {
  const next = { ...baseState };
  for (const [k, v] of Object.entries(patchMap || {})) {
    if (!TRACKED_SLICES.includes(k)) continue;
    if (isDroppedSlice(v)) continue;
    if (k === 'auBranches') {
      const forecasts = (baseState.auBranches || []).filter(b => b.kind === 'world_model');
      if (Array.isArray(v) || !v) {
        next[k] = [...safeClone((v || []).filter(b => b.kind !== 'world_model')), ...forecasts];
      } else {
        const branches = new Map((baseState.auBranches || []).filter(b => b.kind !== 'world_model').map(b => [b.id, b]));
        for (const b of v.changed) branches.set(b.id, safeClone(b));
        next[k] = [...v.order.map(id => {
          if (!branches.has(id)) throw new Error('MISSING_BRANCH_SNAPSHOT');
          return branches.get(id);
        }), ...forecasts];
      }
    } else next[k] = safeClone(v);
  }
  return next;
}

export function normalizeHistory(raw, opts = {}) {
  if (raw && raw.schema === HISTORY_SCHEMA) {
    const rawUndo = Array.isArray(raw.undo) ? raw.undo : [];
    const rawRedo = Array.isArray(raw.redo) ? raw.redo : [];
    return applyBudgetToHistory(rawUndo, rawRedo, opts);
  }
  // Gracefully migrate legacy full-snapshot history arrays without losing ability to reset cleanly.
  if (raw && Array.isArray(raw.undo)) {
    return createHistory();
  }
  return createHistory();
}

export function recordHistoryStep(history, prevState, nextState, opts = {}) {
  const { label = '', maxSteps = DEFAULT_MAX_STEPS } = opts;
  const h = normalizeHistory(history, opts);
  const diff = diffStateSlices(prevState, nextState);
  if (!diff) return { recorded: false, history: h, changedSlices: [] };
  const maxSliceBytes = Math.max(64, Math.trunc(Number(opts.maxSliceBytes) || MAX_ENTRY_SLICE_BYTES));
  const maxTotalBytes = Math.max(128, Math.trunc(Number(opts.maxTotalBytes) || MAX_TOTAL_HISTORY_BYTES));
  const entry = compactEntry({ label: String(label || '').slice(0, 48), ...diff }, maxSliceBytes);
  const cap = Math.max(1, Math.min(200, Math.trunc(Number(maxSteps) || DEFAULT_MAX_STEPS)));
  const undo = [...h.undo, entry].slice(-cap);
  return {
    recorded: true,
    changedSlices: diff.slices,
    history: trimHistoryBudget(undo, [], maxTotalBytes),
  };
}

export function stepUndo(history, currentState) {
  const h = normalizeHistory(history);
  if (h.undo.length === 0) return { ok: false, state: currentState, history: h, restoredSlices: [] };
  const entry = h.undo[h.undo.length - 1];
  const prevState = applySlicePatch(currentState, entry.before);
  return {
    ok: true,
    label: entry.label || '',
    restoredSlices: entry.slices || [],
    state: prevState,
    history: trimHistoryBudget(h.undo.slice(0, -1), [...h.redo, entry].slice(-DEFAULT_MAX_STEPS)),
  };
}

export function stepRedo(history, currentState) {
  const h = normalizeHistory(history);
  if (h.redo.length === 0) return { ok: false, state: currentState, history: h, restoredSlices: [] };
  const entry = h.redo[h.redo.length - 1];
  const nextState = applySlicePatch(currentState, entry.after);
  return {
    ok: true,
    label: entry.label || '',
    restoredSlices: entry.slices || [],
    state: nextState,
    history: trimHistoryBudget([...h.undo, entry].slice(-DEFAULT_MAX_STEPS), h.redo.slice(0, -1)),
  };
}
