// Tests for sharded history byte budgets (src/core/sharded_history.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  MAX_ENTRY_SLICE_BYTES,
  MAX_TOTAL_HISTORY_BYTES,
  createHistory,
  normalizeHistory,
  recordHistoryStep,
  stepUndo,
  stepRedo,
} from '../src/core/sharded_history.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';

const LINE_SPLIT = new RegExp('\\r?\\n');

function byteSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function makeLargeState(base, step) {
  const payload = 'x'.repeat(MAX_ENTRY_SLICE_BYTES + 32 * 1024);
  return {
    ...base,
    tick: step,
    actors: {
      ...base.actors,
      hero: { id: 'hero', name: 'Hero', timeline: [{ step, note: payload }] },
    },
    switches: {
      ...base.switches,
      [`flag_${step}`]: step % 2 === 0,
    },
  };
}

test('R8-1 oversized slices over 40 steps stay within total byte budget and mark dropped slices', () => {
  let history = createHistory();
  let state = createEmptyStudioState();

  for (let i = 1; i <= 40; i += 1) {
    const next = makeLargeState(state, i);
    const res = recordHistoryStep(history, state, next, { label: `step_${i}`, maxSteps: 40 });
    assert.equal(res.recorded, true);
    history = res.history;
    state = next;

    const latest = history.undo[history.undo.length - 1];
    assert.ok(Array.isArray(latest.droppedSlices), 'entry must expose droppedSlices marker');
    assert.ok(latest.droppedSlices.includes('actors'), 'oversized actors slice must be marked dropped');
    assert.equal(latest.after.actors.dropped, true);
    assert.equal(latest.after.actors.slice, 'actors');
    assert.ok(latest.after.actors.bytes > MAX_ENTRY_SLICE_BYTES);
    // Small changed slices in the same step remain intact.
    assert.deepEqual(latest.after.switches, next.switches);
    assert.equal(latest.after.tick, i);
  }

  assert.equal(history.undo.length, 40);
  assert.ok(byteSize(history) <= MAX_TOTAL_HISTORY_BYTES, 'history total bytes must not exceed budget');

  // Undo rolls back non-dropped slices while preserving the current oversized slice.
  const undone = stepUndo(history, state);
  assert.equal(undone.ok, true);
  assert.equal(undone.state.tick, 39);
  assert.equal(undone.state.switches.flag_40, undefined);
  assert.equal(undone.state.actors.hero.timeline[0].step, 40);
  assert.ok(byteSize(undone.history) <= MAX_TOTAL_HISTORY_BYTES);
});

test('R8-2 normal small-state recording, undo, and redo remain unchanged', () => {
  let h = createHistory();
  const s0 = createEmptyStudioState();
  const s1 = applyStudioAction(s0, { op: 'create_actor', name: '阿岚' }).state;
  const r1 = recordHistoryStep(h, s0, s1, { label: 'create_actor' });
  assert.equal(r1.recorded, true);
  assert.deepEqual(r1.changedSlices.includes('actors'), true);
  assert.equal(r1.history.undo[0].droppedSlices, undefined);
  h = r1.history;

  const s2 = applyStudioAction(s1, { op: 'toggle_global_switch', key: 'rain', value: true }).state;
  const r2 = recordHistoryStep(h, s1, s2, { label: 'toggle_switch' });
  assert.equal(r2.recorded, true);
  h = r2.history;
  assert.equal(h.undo.length, 2);

  const u1 = stepUndo(h, s2);
  assert.equal(u1.ok, true);
  assert.equal(Boolean(u1.state.switches.rain), false);
  assert.ok(Object.values(u1.state.actors).some((a) => a.name === '阿岚'));

  const u2 = stepUndo(u1.history, u1.state);
  assert.equal(u2.ok, true);
  assert.equal(Object.keys(u2.state.actors).length, 1);

  const rd1 = stepRedo(u2.history, u2.state);
  assert.equal(rd1.ok, true);
  assert.ok(Object.values(rd1.state.actors).some((a) => a.name === '阿岚'));
});

test('R8-3 normalizeHistory trims a ~34MB legacy sharded history without losing current state', () => {
  const currentState = createEmptyStudioState();
  currentState.switches = { keep_me: true };
  currentState.tick = 99;
  const currentSnapshot = JSON.stringify(currentState);

  // 40 entries * ~850KB ≈ 34MB total serialized JSON (simulating production rp_kv bloat).
  const bigBlob = 'a'.repeat(425 * 1024);
  const undo = [];
  for (let i = 0; i < 40; i += 1) {
    undo.push({
      label: `legacy_${i}`,
      slices: ['actors', 'tick'],
      before: { actors: { hero: { timeline: [bigBlob] } }, tick: i },
      after: { actors: { hero: { timeline: [bigBlob] } }, tick: i + 1 },
    });
  }
  const raw = { schema: 'p1.sharded_history.v1', undo, redo: [] };
  assert.ok(byteSize(raw) >= 33 * 1024 * 1024, 'fixture should represent ~34MB history');

  const normalized = normalizeHistory(raw);
  assert.equal(normalized.schema, 'p1.sharded_history.v1');
  assert.ok(byteSize(normalized) <= MAX_TOTAL_HISTORY_BYTES);
  assert.ok(normalized.undo.length > 0);
  for (const entry of normalized.undo) {
    assert.equal(entry.before.actors.dropped, true);
    assert.equal(entry.after.actors.dropped, true);
    assert.ok(entry.droppedSlices.includes('actors'));
  }
  // Current state must remain completely untouched.
  assert.equal(JSON.stringify(currentState), currentSnapshot);
});

test('R8-4 normalizeHistory deterministically evicts oldest undo then redo entries within budget', () => {
  // Slices stay under MAX_ENTRY_SLICE_BYTES so eviction is driven purely by MAX_TOTAL_HISTORY_BYTES.
  const sliceChunk = 'b'.repeat(180 * 1024);
  const mkEntry = (label) => ({
    label,
    slices: ['scenes'],
    before: { scenes: { body: sliceChunk } },
    after: { scenes: { body: sliceChunk } },
  });
  const undo = Array.from({ length: 4 }, (_, i) => mkEntry(`u${i}`));
  const redo = Array.from({ length: 6 }, (_, i) => mkEntry(`r${i}`));
  const raw = { schema: 'p1.sharded_history.v1', undo, redo };
  assert.ok(byteSize(raw) > MAX_TOTAL_HISTORY_BYTES);

  const normalized = normalizeHistory(raw);
  assert.ok(byteSize(normalized) <= MAX_TOTAL_HISTORY_BYTES);
  // All undo entries should be evicted before redo entries start getting dropped.
  assert.equal(normalized.undo.length, 0);
  assert.ok(normalized.redo.length > 0 && normalized.redo.length < redo.length);
  assert.equal(normalized.redo[normalized.redo.length - 1].label, 'r5');
  assert.notEqual(normalized.redo[0].label, 'r0');
});

test('R8-5 recording the same input twice produces identical deterministic history', () => {
  const s0 = createEmptyStudioState();
  const s1 = makeLargeState(s0, 1);
  const s2 = makeLargeState(s1, 2);

  const run = () => {
    let h = createHistory();
    h = recordHistoryStep(h, s0, s1, { label: 'a' }).history;
    h = recordHistoryStep(h, s1, s2, { label: 'b' }).history;
    return JSON.stringify(h);
  };

  assert.equal(run(), run());
});

test('R8-6 sharded_history.mjs stays pure, <= 140 cols, and avoids raw newline split', () => {
  const srcPath = resolve(import.meta.dirname, '..', 'src/core/sharded_history.mjs');
  const src = readFileSync(srcPath, 'utf8');
  for (const forbidden of ['node:fs', 'node:sqlite', 'Date.now', 'Math.random', 'globalThis']) {
    assert.equal(src.includes(forbidden), false, `forbidden token found: ${forbidden}`);
  }
  const rawSplit = new RegExp('\\.split\\(\\s*([\'"`])\\\\n\\1\\s*\\)');
  assert.equal(rawSplit.test(src), false, 'raw newline split is forbidden');
  src.split(LINE_SPLIT).forEach((line, idx) => {
    assert.ok(line.length <= 140, `line ${idx + 1} exceeds 140 cols (${line.length})`);
  });
});
