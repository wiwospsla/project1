import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createShell } from '../src/shell/sqlite_shell.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const seed = (shell) => {
  const evs = [
    { eventId: 'e1', type: 'REGISTER_ORIGIN', spec: { id: 'A', kind: 'CHARACTER', resources: { food: 5 } } },
    { eventId: 'e2', type: 'REGISTER_ORIGIN', spec: { id: 'B', kind: 'CHARACTER', resources: { food: 1 } } },
    { eventId: 'e3', type: 'MUTATE_RESOURCE', originId: 'A', key: 'food', delta: 2 },
    {
      eventId: 'e4',
      type: 'RECORD_FACT',
      fact: { factId: 'f1', subject: 'A', predicate: 'is', value: 1, status: 'explicit', visibleTo: [{ originId: 'B', delay: 1 }] },
    },
    { eventId: 'e5', type: 'ADVANCE_TICK', delta: 2 },
  ];
  for (const e of evs) assert.equal(shell.dispatch(e).adt.tag, 'OK');
};

const deepMutate = (v, depth = 0) => {
  if (v === null || typeof v !== 'object' || depth > 8) return;
  for (const k of Object.keys(v)) {
    deepMutate(v[k], depth + 1);
    v[k] = typeof v[k] === 'number' ? v[k] + 1 : 'tampered';
  }
};

test('readonly: 1000 view tampering attempts leave authority state untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-readonly-'));
  const shell = createShell({ dbPath: join(dir, 'ro.sqlite') });
  try {
    seed(shell);
    const hash0 = shell.getStateHash();
    const db = shell.openReadOnlyDb();
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
    const rows0 = count();
    assert.equal(rows0, 5);
    for (let i = 0; i < 1000; i += 1) {
      const views = shell.getReadOnlyViews({ perspectiveId: 'A' });
      assert.throws(() => {
        views.world.worldTick = 999 + i;
      }, TypeError);
      assert.throws(() => {
        views.world.states[0].resources.food = -1;
      }, TypeError);
      assert.throws(() => {
        views.game.knownFacts.push({ factId: 'x' });
      }, TypeError);
      const copy = structuredClone(views);
      deepMutate(copy);
      assert.notEqual(copy.world.worldTick, views.world.worldTick);
    }
    assert.equal(shell.getStateHash(), hash0);
    assert.equal(shell.rebuildFromLog(), hash0);
    assert.equal(count(), rows0);
    assert.equal(shell.getReadOnlyViews({ perspectiveId: 'A' }).world.stateHash, hash0);
  } finally {
    shell.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readonly: openReadOnlyDb rejects INSERT / UPDATE / DELETE natively', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-readonly-'));
  const shell = createShell({ dbPath: join(dir, 'ro2.sqlite') });
  try {
    seed(shell);
    const hash0 = shell.getStateHash();
    const db = shell.openReadOnlyDb();
    assert.throws(() => db.exec("INSERT INTO events(seq, event_id, event_json, state_hash, created_at) VALUES (99, 'x', '{}', 'h', 0)"));
    assert.throws(() => db.exec("UPDATE events SET event_id = 'hacked' WHERE seq = 1"));
    assert.throws(() => db.exec('DELETE FROM events'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 5);
    assert.equal(shell.rebuildFromLog(), hash0);
  } finally {
    shell.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const listMjs = (rel) => {
  const dir = join(ROOT, rel);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => join(dir, f));
};

const LINE_SPLIT = new RegExp('\\r?\\n');
const BAD_SPLIT = '.split(' + "'" + '\\' + 'n' + "'" + ')';

test('readonly: static scan of core purity, line length and split usage', () => {
  const core = listMjs('src/core');
  assert.ok(core.length >= 4);
  const forbidden = ['globalThis', 'Date' + '.now', 'Math' + '.random', 'node:' + 'fs', 'node:' + 'sqlite'];
  for (const file of core) {
    const text = readFileSync(file, 'utf8');
    for (const word of forbidden) assert.ok(!text.includes(word), `${file} contains ${word}`);
    const specs = [...text.matchAll(/(?:import|export)[^;]*?from\s+'([^']+)'/g)].map((m) => m[1]);
    for (const s of specs) assert.ok(s.startsWith('./') || s === 'node:crypto', `${file} imports ${s}`);
  }
  const all = [...core, ...listMjs('src/shell'), ...listMjs('src/cli'), ...listMjs('test')];
  assert.ok(all.length >= 11);
  for (const file of all) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(BAD_SPLIT), `${file} uses forbidden newline split`);
    text.split(LINE_SPLIT).forEach((line, i) => {
      assert.ok(line.length <= 140, `${file}:${i + 1} has ${line.length} chars`);
    });
  }
});
