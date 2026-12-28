import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fingerprint, resumePlan } from '../scripts/check_progress.mjs';

test('resume rechecks interrupted and failed steps, invalidates old results after changes', t => {
  const root = mkdtempSync(join(tmpdir(), 'p1-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['src', 'test', 'scripts']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'package.json'), '{}');
  const version = fingerprint(root);
  const record = { version, steps: { tests: { exit: 0 }, contracts: { exit: null }, smoke: { exit: 1 } } };
  assert.deepEqual(resumePlan(record, version).pending, ['contracts', 'smoke', 'browser']);
  writeFileSync(join(root, 'src', 'change.mjs'), 'export const result = 3;');
  assert.equal(resumePlan(record, fingerprint(root)).next, 'tests');
});
