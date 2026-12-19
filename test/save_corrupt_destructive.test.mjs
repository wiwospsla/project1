import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256, canonicalStringify } from '../src/core/adt.mjs';
import {
  createReliefScenario, applyReliefCommand, makeCommand, ACTION_IDS, RELIEF_BOOT_EVENTS,
} from '../src/scenarios/relief_30m.mjs';
import { createShell } from '../src/shell/sqlite_shell.mjs';
import { saveScenario, loadScenario, ensureSaveSchema, writeScenarioInTx } from '../src/shell/save_store.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const runCli = (args, lines) =>
  new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['src/cli/play.mjs', ...args], { cwd: ROOT });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolveRun({ code, out, err }));
    child.stdin.write(lines.join('\n') + '\n');
    child.stdin.end();
  });

const withDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'p14-save-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const playN = (n) => {
  let s = createReliefScenario();
  for (let i = 0; i < n; i += 1) {
    const r = applyReliefCommand(s, makeCommand(s, ACTION_IDS[[2, 4, 5][i % 3]]));
    assert.equal(r.tag, 'OK', JSON.stringify(r));
    s = r.value.scenarioState;
  }
  return s;
};

const makeSave = (dir, name = 'ok.sqlite', n = 4, hotLimit = 3) => {
  const p = join(dir, name);
  const s = playN(n);
  const r = saveScenario(p, { saveId: 'relief30m', scenarioState: s, hotLimit, clock: () => 1 });
  assert.equal(r.tag, 'OK', JSON.stringify(r));
  return { p, s };
};

const tamper = (p, fn) => {
  const db = new DatabaseSync(p);
  try {
    fn(db);
  } finally {
    db.close();
  }
};

const rewriteState = (db, mutate) => {
  const row = db.prepare("SELECT state_json FROM scenario_saves WHERE save_id = 'relief30m'").get();
  const st = mutate(JSON.parse(row.state_json));
  db.prepare("UPDATE scenario_saves SET state_json = ?, state_hash = ? WHERE save_id = 'relief30m'")
    .run(canonicalStringify(st), sha256(st));
};

const expectErr = (p, code) => {
  const before = readFileSync(p);
  const r = loadScenario(p, 'relief30m');
  assert.equal(r.tag, 'ERR', JSON.stringify(r).slice(0, 200));
  assert.equal(r.code, code, JSON.stringify(r));
  assert.ok(before.equals(readFileSync(p)), 'file bytes must be unchanged by a failed load');
};

const FIRST4 = ['1', '乱说一气', '我要公开审计', '3', '5', 'q'];
const REST8 = ['2', '4', '6', '1', '3', '3', '5', '3', 'q'];

test('T1 cross-restart resume: 4 steps, quit, reload with zero drift, finish the remaining 8 steps', async () => {
  await withDir(async (dir) => {
    const db = join(dir, 'sub', 'relief.sqlite');
    const a = await runCli(['--scenario', 'relief30m', '--db', db], FIRST4);
    assert.equal(a.code, 0, a.err);
    const l1 = loadScenario(db, 'relief30m');
    assert.equal(l1.tag, 'OK', JSON.stringify(l1));
    const sum = l1.value.resumeSummary;
    const s = l1.value.scenarioState;
    assert.equal(sum.decisions, 4);
    assert.equal(sum.act, 3);
    assert.equal(sum.logicMinutes, 10);
    for (const k of ['stock', 'linTrust', 'councilTrust', 'debt', 'resentment']) assert.equal(sum[k], s[k], k);
    const idle = await runCli(['--scenario', 'relief30m', '--db', db], ['q']);
    assert.equal(idle.code, 0, idle.err);
    assert.equal(idle.err, '');
    assert.ok(idle.out.includes('【隔日读档摘要】'));
    assert.ok(idle.out.includes(sum.summaryText));
    const l2 = loadScenario(db, 'relief30m');
    assert.equal(l2.value.meta.stateHash, l1.value.meta.stateHash, 'no drift before step 5');
    assert.deepEqual(l2.value.scenarioState, s);
    const b = await runCli(['--scenario', 'relief30m', '--db', db], REST8);
    assert.equal(b.code, 0, b.err);
    assert.ok(b.out.includes('【隔日读档摘要】' + sum.summaryText));
    assert.match(b.out, /【终局】ENDING_[A-Z_]+/);
    const fin = loadScenario(db, 'relief30m');
    assert.equal(fin.value.scenarioState.decisions, 12);
    assert.notEqual(fin.value.scenarioState.ending, null);
    const again = await runCli(['--scenario', 'relief30m', '--db', db], ['q']);
    assert.equal(again.code, 0, 'a finished save just replays the ending');
  });
});

test('T2 eight destructive save cases return the exact ERR and never modify the file', async () => {
  await withDir(async (dir) => {
    const empty = join(dir, 'empty.sqlite');
    writeFileSync(empty, '');
    expectErr(empty, 'CORRUPT_DB');
    const junk = join(dir, 'junk.sqlite');
    writeFileSync(junk, Buffer.from('this is definitely not a sqlite database '.repeat(40)));
    expectErr(junk, 'CORRUPT_DB');
    const good = makeSave(dir, 'trunc.sqlite').p;
    const bytes = readFileSync(good);
    const trunc = join(dir, 'trunc2.sqlite');
    writeFileSync(trunc, bytes.subarray(0, 100));
    expectErr(trunc, 'CORRUPT_DB');
    const sub = join(dir, 'adir.sqlite');
    mkdirSync(sub);
    const rd = loadScenario(sub, 'relief30m');
    assert.equal(rd.code, 'DB_PATH_IS_DIRECTORY');
    assert.equal(saveScenario(sub, { scenarioState: createReliefScenario() }).code, 'DB_PATH_IS_DIRECTORY');
    const bare = join(dir, 'bare.sqlite');
    tamper(bare, (db) => db.exec('CREATE TABLE other(x INTEGER);'));
    expectErr(bare, 'MISSING_SCHEMA');
    const h1 = makeSave(dir, 'hash1.sqlite').p;
    tamper(h1, (db) => {
      const row = db.prepare("SELECT state_json FROM scenario_saves WHERE save_id = 'relief30m'").get();
      const st = JSON.parse(row.state_json);
      st.stock += 1;
      db.prepare("UPDATE scenario_saves SET state_json = ? WHERE save_id = 'relief30m'").run(canonicalStringify(st));
    });
    expectErr(h1, 'HASH_MISMATCH');
    const j = makeSave(dir, 'json.sqlite').p;
    tamper(j, (db) => db.exec("UPDATE scenario_saves SET state_json = '{not json' WHERE save_id = 'relief30m'"));
    expectErr(j, 'CORRUPT_JSON');
    const v = makeSave(dir, 'ver.sqlite', 6, 2).p;
    tamper(v, (db) => {
      db.exec("UPDATE scenario_saves SET schema_version = 999 WHERE save_id = 'relief30m'");
      db.exec("UPDATE scenario_cold_pages SET payload_json = '[\"x\"]'");
    });
    expectErr(v, 'UNSUPPORTED_SCHEMA_VERSION');
    const f1 = makeSave(dir, 'field1.sqlite').p;
    tamper(f1, (db) => rewriteState(db, (st) => {
      delete st.worldState;
      return st;
    }));
    expectErr(f1, 'MISSING_OR_INVALID_FIELDS');
    const f2 = makeSave(dir, 'field2.sqlite').p;
    tamper(f2, (db) => rewriteState(db, (st) => ({ ...st, linTrust: '5000' })));
    expectErr(f2, 'MISSING_OR_INVALID_FIELDS');
  });
});

test('T3 cold/hot paging: exact cold pages on overflow, tampered page is rejected', async () => {
  await withDir(async (dir) => {
    const { p, s } = makeSave(dir, 'cold.sqlite', 5, 2);
    const r = loadScenario(p, 'relief30m');
    assert.equal(r.tag, 'OK', JSON.stringify(r));
    assert.equal(r.value.coldPageCount, 2, '5 observations, 2 hot, 3 cold in pages of 2');
    assert.deepEqual(r.value.coldPages.map((c) => c.seq), [0, 1]);
    assert.deepEqual(r.value.coldPages.flatMap((c) => c.payload), s.observations.slice(0, 3));
    const small = makeSave(dir, 'hot.sqlite', 2, 2);
    assert.equal(loadScenario(small.p, 'relief30m').value.coldPageCount, 0);
    tamper(p, (db) => db.exec("UPDATE scenario_cold_pages SET payload_json = '[1]' WHERE seq = 1"));
    expectErr(p, 'CORRUPT_COLD_PAGE');
  });
});

test('T4 CLI exits with code 1 on a corrupt save and leaves the bytes intact', async () => {
  await withDir(async (dir) => {
    const bad = join(dir, 'bad.sqlite');
    writeFileSync(bad, Buffer.from('garbage-bytes-not-sqlite '.repeat(50)));
    const before = readFileSync(bad);
    const r = await runCli(['--scenario', 'relief30m', '--db', bad], ['1', 'q']);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes('CORRUPT_DB'), r.err);
    assert.ok(before.equals(readFileSync(bad)));
    const old = join(dir, 'old.sqlite');
    tamper(old, (db) => db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY);'));
    const o = await runCli(['--scenario', 'relief30m', '--db', old], ['q']);
    assert.equal(o.code, 1);
    assert.ok(o.err.includes('MISSING_SCHEMA'), o.err);
  });
});

test('T5 input contract and missing cold-page table', async () => {
  await withDir(async (dir) => {
    const p = join(dir, 'in.sqlite');
    const s = playN(2);
    for (const name of ['', '   ', '\t\n']) {
      const r = saveScenario(p, { saveId: 'x', scenarioName: name, scenarioState: s });
      assert.equal(r.tag, 'ERR');
      assert.equal(r.code, 'INVALID_SCENARIO_NAME');
    }
    for (const bad of [NaN, -1, 1.5, Infinity, '7']) {
      const r = saveScenario(p, { saveId: 'x', scenarioState: s, clock: () => bad });
      assert.equal(r.code, 'INVALID_CLOCK', String(bad));
    }
    const good = makeSave(dir, 'nocold.sqlite').p;
    tamper(good, (db) => db.exec('DROP TABLE scenario_cold_pages;'));
    const r = loadScenario(good, 'relief30m');
    assert.equal(r.tag, 'ERR');
    assert.equal(r.code, 'MISSING_SCHEMA');
    assert.equal(r.detail, 'scenario_cold_pages');
  });
});

test('T6 cold pages interleaved across save_ids load in seq order', async () => {
  await withDir(async (dir) => {
    const p = join(dir, 'multi.sqlite');
    const save = (id, n) => saveScenario(p, { saveId: id, scenarioState: playN(n), hotLimit: 1, clock: () => 5 });
    assert.equal(save('A', 4).tag, 'OK');
    assert.equal(save('B', 5).tag, 'OK');
    assert.equal(save('A', 6).tag, 'OK');
    const a = loadScenario(p, 'A');
    const b = loadScenario(p, 'B');
    assert.equal(a.tag, 'OK', JSON.stringify(a));
    assert.equal(b.tag, 'OK', JSON.stringify(b));
    assert.deepEqual(a.value.coldPages.map((c) => c.seq), [0, 1, 2, 3, 4]);
    assert.deepEqual(b.value.coldPages.map((c) => c.seq), [0, 1, 2, 3]);
  });
});

test('T7 injected crash inside dispatchBatchWithTx rolls back events, snapshots and save atomically', async () => {
  await withDir(async (dir) => {
    const p = join(dir, 'atomic.sqlite');
    const mk = (s) => (db) => {
      ensureSaveSchema(db);
      return writeScenarioInTx(db, { saveId: 'relief30m', scenarioName: 'relief30m', scenarioState: s, hotLimit: 3, clock: () => 9 });
    };
    const counts = () => {
      const db = new DatabaseSync(p, { readOnly: true });
      try {
        const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
        const sv = db.prepare("SELECT decisions, state_hash FROM scenario_saves WHERE save_id = 'relief30m'").get();
        return { ev: n('events'), sn: n('snapshots'), cold: n('scenario_cold_pages'), sv };
      } finally {
        db.close();
      }
    };
    const s0 = createReliefScenario();
    let shell = createShell({ dbPath: p });
    assert.equal(shell.dispatchBatchWithTx(RELIEF_BOOT_EVENTS, mk(s0)).adt.tag, 'OK');
    const hash0 = shell.getStateHash();
    const seq0 = shell.getSeq();
    const before = counts();
    const step1 = applyReliefCommand(s0, makeCommand(s0, ACTION_IDS[2]));
    assert.equal(step1.tag, 'OK');
    const thrown = shell.dispatchBatchWithTx(step1.value.events, (db) => {
      mk(step1.value.scenarioState)(db);
      throw new Error('INJECTED_CRASH');
    });
    assert.equal(thrown.adt.tag, 'ERR');
    assert.ok(String(thrown.adt.detail).includes('INJECTED_CRASH'), JSON.stringify(thrown.adt));
    assert.equal(shell.getSeq(), seq0);
    assert.equal(shell.getStateHash(), hash0);
    const rejected = shell.dispatchBatchWithTx(step1.value.events, () => ({ tag: 'ERR', code: 'NOPE' }));
    assert.equal(rejected.adt.code, 'NOPE');
    assert.equal(shell.getSeq(), seq0);
    shell.close();
    assert.deepEqual(counts(), before);
    shell = createShell({ dbPath: p });
    try {
      assert.equal(shell.getSeq(), seq0);
      assert.equal(shell.getStateHash(), hash0);
      assert.equal(shell.rebuildFromLog(), hash0);
      assert.equal(loadScenario(p, 'relief30m').value.scenarioState.decisions, 0);
      assert.equal(shell.dispatchBatchWithTx(step1.value.events, mk(step1.value.scenarioState)).adt.tag, 'OK');
      assert.equal(counts().sv.decisions, 1);
    } finally {
      shell.close();
    }
  });
});
