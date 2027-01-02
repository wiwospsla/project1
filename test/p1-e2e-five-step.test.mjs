import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

const PW_CORE_PATH = process.env.P1_PW_CORE_PATH
  || 'D:/DeepSeekHarness/tools/playwright/node_modules/playwright-core';
const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const JOURNEY_SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'p1_e2e_five_step_journey.mjs');

test('R13 Phase 3: five-step real-browser E2E journey passes with +1 studioRev on create-oc only', { timeout: 120000 }, (t) => {
  if (!existsSync(PW_CORE_PATH)) {
    t.skip(`playwright-core not found at ${PW_CORE_PATH}`);
    return;
  }
  const edgePath = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!edgePath) {
    t.skip('Microsoft Edge (msedge.exe) not found on this machine');
    return;
  }

  const result = spawnSync(process.execPath, [JOURNEY_SCRIPT], {
    encoding: 'utf8',
    timeout: 110000,
    env: { ...process.env, P1_JOURNEY_EXPECT_FAIL: '' },
  });

  if (result.error) {
    assert.fail(`Failed to spawn journey script: ${result.error.message}`);
  }
  const stdoutLines = String(result.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = stdoutLines.at(-1) || '';

  assert.equal(
    result.status,
    0,
    `Journey exited ${result.status}. lastLine=${lastLine} stderr=${String(result.stderr || '').slice(0, 500)}`,
  );

  let payload;
  try {
    payload = JSON.parse(lastLine);
  } catch (err) {
    assert.fail(`Journey stdout last line is not valid JSON: ${lastLine} (${err.message})`);
  }

  assert.equal(payload.ok, true, `Expected ok===true, got ${lastLine}`);
  assert.deepEqual(payload.steps, ['home', 'create-oc', 'story-map', 'director', 'publish']);
  assert.equal(typeof payload.revBefore, 'number', `Expected numeric revBefore, got ${typeof payload.revBefore}`);
  assert.equal(typeof payload.revAfterCreate, 'number', `Expected numeric revAfterCreate, got ${typeof payload.revAfterCreate}`);
  assert.equal(typeof payload.revEnd, 'number', `Expected numeric revEnd, got ${typeof payload.revEnd}`);
  assert.equal(
    payload.revAfterCreate,
    payload.revBefore + 1,
    `Expected revAfterCreate === revBefore + 1 (${payload.revBefore} + 1), got ${payload.revAfterCreate}`,
  );
  assert.equal(
    payload.revEnd,
    payload.revAfterCreate,
    `Expected revEnd === revAfterCreate (${payload.revAfterCreate}), got ${payload.revEnd}`,
  );
  assert.ok(Array.isArray(payload.shots) && payload.shots.length === 5, 'Expected 5 screenshot paths');

  for (const shot of payload.shots) {
    assert.equal(existsSync(shot), true, `Screenshot missing: ${shot}`);
    const size = statSync(shot).size;
    assert.ok(size > 0, `Screenshot is empty (0 bytes): ${shot}`);
  }
});
