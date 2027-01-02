import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createLifeController, DEFAULT_LIFE_IDLE_WINDOW_MS } from '../src/ui/routes/life_routes.mjs';

function makeHarness({ initialStudio, initialRp, lifeClock = { enabled: true, intervalMs: 10000 } } = {}) {
  const store = new Map();
  store.set('life_clock', lifeClock);
  store.set('unified_studio_state', initialStudio || createEmptyStudioState());
  store.set('rp_mainline_state', initialRp || createRpWorldState());
  const setKvCalls = [];
  let txCount = 0;
  let lastPayload = null;
  const diagEvents = [];
  const timers = [];
  let nextTimerId = 1;

  const ctx = {
    getKv: (key) => store.get(key),
    setKv: (key, val) => {
      setKvCalls.push({ key, val });
      store.set(key, val);
    },
    transaction: (fn) => {
      txCount += 1;
      return fn();
    },
    getAssetSlots: () => ({}),
    portraitSlotFor: (id) => `portrait:${id}`,
    sendJson: (_res, status, payload) => {
      lastPayload = { status, payload };
      return lastPayload;
    },
    readBody: async () => ({}),
    diag: { record: (evt) => diagEvents.push(evt) },
  };

  const setTimeoutFn = (fn, delay) => {
    const entry = { id: nextTimerId++, fn, delay, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
    timers.push(entry);
    return entry;
  };
  const clearTimeoutFn = (entry) => {
    if (entry) entry.cleared = true;
  };

  function fireNextTimer() {
    const pending = timers.findLast((t) => !t.cleared);
    assert.ok(pending, 'expected a scheduled timer');
    pending.cleared = true;
    pending.fn();
  }

  return {
    store,
    ctx,
    setKvCalls,
    getTxCount: () => txCount,
    getLastPayload: () => lastPayload,
    diagEvents,
    timers,
    setTimeoutFn,
    clearTimeoutFn,
    fireNextTimer,
  };
}

test('life heartbeat skips tick during active HTTP window and resumes once idle', async () => {
  let now = 10_000;
  let lastActivity = 9_800; // 200ms ago (< 400ms idle window)
  const h = makeHarness();
  const life = createLifeController(h.ctx, 50, {
    nowFn: () => now,
    lastActivityFn: () => lastActivity,
    idleWindowMs: 400,
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });

  assert.equal(DEFAULT_LIFE_IDLE_WINDOW_MS, 0);
  life.start();
  assert.equal(h.timers.at(-1).unrefCalled, true);

  // Tick 1: recent activity 200ms ago -> must skip perform & keep studioRev unchanged
  h.fireNextTimer();
  assert.equal(life.getStats().skippedForActivity, 1);
  assert.equal(h.store.get('unified_studio_state').studioRev || 0, 0);
  assert.equal(h.setKvCalls.length, 0);
  assert.equal(h.getTxCount(), 0);

  // Tick 2: still active (399ms ago) -> skip again
  now = 10_199;
  h.fireNextTimer();
  assert.equal(life.getStats().skippedForActivity, 2);
  assert.equal(h.store.get('unified_studio_state').studioRev || 0, 0);
  assert.equal(h.setKvCalls.length, 0);

  // Verify view() surfaces skippedForActivity without mutating existing fields
  await life.handle('GET', { url: '/api/life' }, { setHeader() {} });
  assert.equal(h.getLastPayload().status, 200);
  assert.equal(h.getLastPayload().payload.skippedForActivity, 2);
  assert.equal(h.getLastPayload().payload.enabled, true);
  assert.equal(h.getLastPayload().payload.fault, '');

  // Advance clock past idle window (400ms elapsed) -> heartbeat steps normally
  now = 10_200;
  h.fireNextTimer();
  assert.equal(life.getStats().skippedForActivity, 2);
  const revAfterStep = h.store.get('unified_studio_state').studioRev || 0;
  assert.ok(revAfterStep >= 1, `expected studioRev to increment, got ${revAfterStep}`);
  assert.ok(h.setKvCalls.some((c) => c.key === 'unified_studio_state'));
  assert.equal(h.getTxCount(), 1);
  assert.equal(h.diagEvents.length, 0);

  // Wait another idle tick -> continues stepping without incrementing skippedForActivity
  now = 10_900;
  h.fireNextTimer();
  assert.equal(life.getStats().skippedForActivity, 2);
  assert.equal(h.store.get('unified_studio_state').studioRev, revAfterStep + 1);

  life.stop();
  assert.equal(life.getStats().stopped, true);
});

test('life heartbeat preserves busy and waitingFor skip semantics', async () => {
  let now = 50_000;
  const lastActivity = 10_000; // long idle
  const h = makeHarness();
  const life = createLifeController(h.ctx, 50, {
    nowFn: () => now,
    lastActivityFn: () => lastActivity,
    idleWindowMs: 400,
    setTimeoutFn: h.setTimeoutFn,
    clearTimeoutFn: h.clearTimeoutFn,
  });

  life.start();

  // Busy turn skips perform without counting as skippedForActivity
  await life.duringTurn(async () => {
    h.fireNextTimer();
    assert.equal(life.getStats().busy, 1);
    assert.equal(life.getStats().skippedForActivity, 0);
    assert.equal(h.setKvCalls.length, 0);
    assert.equal(h.store.get('unified_studio_state').studioRev || 0, 0);
  });
  assert.equal(life.getStats().busy, 0);

  // waitingFor(raw()) skips perform without counting as skippedForActivity
  const waitingStudio = createEmptyStudioState();
  waitingStudio.activeGamelet = { title: 'Test Gamelet', settled: false };
  h.store.set('unified_studio_state', waitingStudio);
  h.fireNextTimer();
  assert.equal(life.getStats().skippedForActivity, 0);
  assert.equal(h.setKvCalls.length, 0);
  assert.equal(h.store.get('unified_studio_state').studioRev || 0, 0);

  life.stop();
});

test('gate invariants: <=140 cols, empty dependencies, server <=1180 lines', () => {
  const root = resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies || {}, {});

  const serverText = readFileSync(resolve(root, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  const serverLines = serverText.split(/\r?\n/);
  if (serverLines.at(-1) === '') serverLines.pop();
  assert.ok(serverLines.length <= 1180, `server lines ${serverLines.length} exceeded 1180`);

  for (const rel of ['src/ui/routes/life_routes.mjs', 'test/p1-life-idle-gate.test.mjs']) {
    const lines = readFileSync(resolve(root, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      assert.ok(lines[i].length <= 140, `${rel}:${i + 1} length ${lines[i].length} > 140`);
    }
  }
});
