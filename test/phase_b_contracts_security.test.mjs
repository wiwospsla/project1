import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SCHEMA_CONTRACTS, validateContractEnvelope, runSchemaMigrations } from '../src/core/contract_registry.mjs';
import { safeResolveAssetPath, redactSecrets, filterByUmwelt } from '../src/infrastructure/security_guards.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');
const ID = 'p1.story_cube.v1';

test('contracts: registry complete and unique', () => {
  assert.ok(SCHEMA_CONTRACTS.length >= 19);
  const seen = new Set();
  for (const c of SCHEMA_CONTRACTS) {
    assert.match(c.schema, /^p1\.[a-z_]+\.v1$/);
    assert.ok(c.version && c.owner && c.writerKey && c.migration, c.schema);
    assert.ok(!seen.has(c.schema));
    seen.add(c.schema);
  }
});

test('contracts: every registered schema id appears in its owner module', () => {
  for (const c of SCHEMA_CONTRACTS) {
    assert.ok(readFileSync(join(ROOT, c.owner), 'utf8').includes(c.schema), `${c.schema} not in ${c.owner}`);
  }
});

test('contracts: envelope validation rejects bad input', () => {
  assert.equal(validateContractEnvelope(ID, { schema: ID, version: 1 }).ok, true);
  assert.equal(validateContractEnvelope(ID, null).ok, false);
  assert.equal(validateContractEnvelope(ID, []).ok, false);
  assert.equal(validateContractEnvelope(ID, { schema: 'p1.other.v1', version: 1 }).ok, false);
  assert.equal(validateContractEnvelope(ID, { schema: ID }).ok, false);
  assert.equal(validateContractEnvelope('p1.nope.v1', { schema: 'p1.nope.v1', version: 1 }).ok, false);
});

test('contracts: migrations pass through, and fail closed on future/missing', () => {
  const same = runSchemaMigrations({ schema: ID, version: 1 }, ID, []);
  assert.deepEqual([same.ok, same.migrated, same.toVersion], [true, false, 1]);
  const future = runSchemaMigrations({ schema: ID, version: 9 }, ID, []);
  assert.equal(future.ok, false);
  const none = runSchemaMigrations({ schema: ID }, ID, []);
  assert.equal(none.ok, false);
  const bad = runSchemaMigrations({ schema: 'x', version: 1 }, ID, []);
  assert.equal(bad.ok, false);
});

test('contracts: forward step runs and missing step fails closed (version 0 -> 1)', () => {
  const doc = { schema: ID, version: 0, a: 1 };
  const miss = runSchemaMigrations(doc, ID, []);
  assert.equal(miss.ok, false);
  assert.equal(miss.error, 'missing_migration_0');
  assert.equal(miss.migrated, false);
  const ok = runSchemaMigrations(doc, ID, [{ from: 0, to: 1, up: (d) => ({ ...d, b: 2 }) }]);
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.fromVersion, ok.toVersion, ok.migrated, ok.doc.b, ok.doc.version], [0, 1, true, 2, 1]);
  assert.equal(doc.version, 0);
});

test('security: safeResolveAssetPath blocks escapes and allows valid names', () => {
  const base = join(ROOT, 'assets');
  for (const n of ['../secret', 'a/../../b', 'C:\\Windows\\win.ini', '/etc/passwd', 'a\0b.png', 'a\\b.png', '', 'D:x']) {
    const r = safeResolveAssetPath(base, n);
    assert.equal(r.ok, false, n);
    assert.equal(r.path, null);
  }
  const good = safeResolveAssetPath(base, 'bg/day.png');
  assert.equal(good.ok, true);
  assert.equal(good.path, join(base, 'bg', 'day.png'));
  assert.equal(safeResolveAssetPath(base, 'x.png').ok, true);
});

test('security: redactSecrets strips tokens', () => {
  const sk = 'sk-' + 'abcdef1234567890XYZ';
  const gk = 'AI' + 'zaSyA1234567890abcdefghijKLMN';
  const bt = 'Bearer ' + 'eyJhbGciOi.abc-def_123';
  const envv = 'OPENSKYDIVE_API_KEY=' + 'supersecretvalue99';
  const out = redactSecrets(`a ${sk} b ${gk} c ${bt} d ${envv} e`);
  for (const s of [sk, gk, 'eyJhbGciOi', 'supersecretvalue99']) assert.ok(!out.includes(s), s);
  assert.ok(out.startsWith('a ') && out.endsWith(' e'));
  assert.equal(redactSecrets(null), '');
});

const world = {
  entities: [{ id: 'e1', name: 'Amber' }, { id: 'e2', name: 'Hidden' }, { id: 'e3', name: 'Mole', secret: true }],
  facts: [
    { id: 'f1', entityId: 'e1', tick: 1, text: 'known' },
    { id: 'f2', entityId: 'e1', tick: 9, text: 'FUTURE' },
    { id: 'f3', entityId: 'e1', tick: 2, secret: true, text: 'SECRET' },
    { id: 'f4', entityId: 'e2', tick: 1, text: 'UNSEEN' },
    { id: 'f5', entityId: 'e1', text: 'NOTICK' },
  ],
};

test('umwelt: strict perceivedIds and knowledgeCutoff, zero leaks', () => {
  const v = filterByUmwelt(world, { perceivedIds: ['e1', 'e3'], actionableIds: ['e1', 'e2'], knowledgeCutoff: 5 });
  assert.equal(v.ok, true);
  assert.deepEqual(v.entities.map((e) => e.id), ['e1']);
  assert.deepEqual(v.facts.map((f) => f.id), ['f1']);
  assert.deepEqual(v.actionableIds, ['e1']);
  const dump = JSON.stringify(v);
  for (const s of ['FUTURE', 'SECRET', 'UNSEEN', 'NOTICK', 'Hidden', 'Mole']) assert.ok(!dump.includes(s), s);
  const withSecret = filterByUmwelt(world, { perceivedIds: ['e1', 'f3'], actionableIds: [], knowledgeCutoff: 5 });
  assert.deepEqual(withSecret.facts.map((f) => f.id), ['f1', 'f3']);
});

test('umwelt: fails closed on missing or malformed umwelt', () => {
  for (const u of [undefined, null, {}, { perceivedIds: ['e1'] }, { perceivedIds: 'e1', knowledgeCutoff: 5 }]) {
    const v = filterByUmwelt(world, u);
    assert.equal(v.ok, false);
    assert.deepEqual([v.entities, v.facts, v.actionableIds], [[], [], []]);
  }
  assert.equal(filterByUmwelt(null, { perceivedIds: [], knowledgeCutoff: 1 }).ok, false);
});

test('ci: workflow exists, runs npm test on Node 22 for main', () => {
  const y = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(y, /npm test/);
  assert.match(y, /npm run test:arch/);
  assert.match(y, /22\.x/);
  assert.match(y, /pull_request/);
});

test('style: new modules stay within 140 cols and zero-dep core purity', () => {
  const files = ['src/core/contract_registry.mjs', 'src/infrastructure/security_guards.mjs',
    'test/phase_b_contracts_security.test.mjs'];
  for (const f of files) {
    readFileSync(join(ROOT, f), 'utf8').split(LINE_SPLIT).forEach((l, i) => assert.ok(l.length <= 140, `${f}:${i + 1}`));
  }
  const core = readFileSync(join(ROOT, 'src/core/contract_registry.mjs'), 'utf8');
  assert.ok(!/globalThis|Date\.now|Math\.random|node:fs|node:sqlite|^import /m.test(core));
  assert.ok(readdirSync(join(ROOT, 'src/infrastructure')).includes('security_guards.mjs'));
});
