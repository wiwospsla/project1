// Independent P1 mirror check: verifies lifecycle contract v6 (6 modes incl. CORRECT, L0-L4 honest gaps)
// and that EVERY registered theory handler/test file actually exists on disk (ZERO cross-repo imports!).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXPECTED_MODES = ['SUSPEND', 'EXPLORE', 'CORRECT', 'COMMIT', 'AUDIT', 'REFLECT'];
const EXPECTED_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'];

test('P1-LIFECYCLE-MIRROR contract v6 keeps all 6 modes, L0-L4 levels, honest L2 gaps, and wired local files', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'config', 'lifecycle_contract.json'), 'utf8');
  const c = JSON.parse(raw);

  assert.equal(c.schema, 'shared.lifecycle_contract.v1');
  assert.equal(c.version, 6);
  assert.deepEqual(c.modes, EXPECTED_MODES);
  assert.deepEqual(c.levels, EXPECTED_LEVELS);
  assert.equal(c.modeContracts.CORRECT.exit, 'verifiedFix');

  assert.ok(Array.isArray(c.theories) && c.theories.length >= 4);
  for (const t of c.theories) {
    assert.equal(t.status, 'wired', `theory ${t.id} must be wired`);
    assert.equal(fs.existsSync(path.join(ROOT, t.handler)), true, `missing handler: ${t.handler}`);
    assert.equal(fs.existsSync(path.join(ROOT, t.test)), true, `missing test: ${t.test}`);
  }

  assert.equal(c.maturityAttestation.honestDerivedLevel, 'L2');
  assert.ok(c.maturityAttestation.knownGaps.length >= 2, 'must honestly report known L3/L4 gaps');
});
