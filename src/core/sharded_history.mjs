// src/core/sharded_history.mjs - Incremental slice-sharded Undo/Redo transaction stack.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Replaces naive full-state JSON deep clones inside history stacks with dirty-slice diffs:
//   Each transaction stores ONLY the top-level slices whose serialized content actually changed
//   (e.g. only `scenes` or only `cube`), dramatically shrinking SQLite history footprint.

const DEFAULT_MAX_STEPS = 40;
const TRACKED_SLICES = Object.freeze([
  'tick', 'activeActorId', 'activeSceneId', 'actors', 'scenes', 'switches',
  'pages', 'commonEvents', 'activeGamelet', 'vibeHistory', 'auBranches',
  'cube', 'pluginRegistry', 'lastResult',
]);

export function createHistory() {
  return { schema: 'p1.sharded_history.v1', undo: [], redo: [] };
}

function safeClone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function stableJson(v) {
  return JSON.stringify(v === undefined ? null : v);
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
      before[key] = safeClone(pv);
      after[key] = safeClone(nv);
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
    next[k] = safeClone(v);
  }
  return next;
}

export function normalizeHistory(raw) {
  if (raw && raw.schema === 'p1.sharded_history.v1') {
    return {
      schema: 'p1.sharded_history.v1',
      undo: Array.isArray(raw.undo) ? raw.undo : [],
      redo: Array.isArray(raw.redo) ? raw.redo : [],
    };
  }
  // Gracefully migrate legacy full-snapshot history arrays without losing ability to reset cleanly.
  if (raw && Array.isArray(raw.undo)) {
    return { schema: 'p1.sharded_history.v1', undo: [], redo: [] };
  }
  return createHistory();
}

export function recordHistoryStep(history, prevState, nextState, { label = '', maxSteps = DEFAULT_MAX_STEPS } = {}) {
  const h = normalizeHistory(history);
  const diff = diffStateSlices(prevState, nextState);
  if (!diff) return { recorded: false, history: h, changedSlices: [] };
  const entry = { label: String(label || '').slice(0, 48), ...diff };
  const cap = Math.max(1, Math.min(200, Math.trunc(Number(maxSteps) || DEFAULT_MAX_STEPS)));
  return {
    recorded: true,
    changedSlices: diff.slices,
    history: {
      schema: 'p1.sharded_history.v1',
      undo: [...h.undo, entry].slice(-cap),
      redo: [],
    },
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
    history: {
      schema: 'p1.sharded_history.v1',
      undo: h.undo.slice(0, -1),
      redo: [...h.redo, entry].slice(-DEFAULT_MAX_STEPS),
    },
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
    history: {
      schema: 'p1.sharded_history.v1',
      undo: [...h.undo, entry].slice(-DEFAULT_MAX_STEPS),
      redo: h.redo.slice(0, -1),
    },
  };
}
