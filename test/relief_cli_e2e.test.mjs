import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createShell } from '../src/shell/sqlite_shell.mjs';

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

const countEvents = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const n = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  db.close();
  return n;
};

test('relief30m CLI: numbered and free-text input play 12 decisions to a real ending and persist to SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-relief-'));
  const dbPath = join(dir, 'relief.sqlite');
  try {
    const first = await runCli(['--scenario', 'relief30m', '--db', dbPath], ['1', '随便说点什么', '3', 'q']);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.err, '');
    assert.ok(first.out.includes('没听懂'), 'unparseable free text is answered with the legal options');
    assert.ok(first.out.includes('【逻辑时间】5/30 分钟'), 'two decisions advance the logical clock by one tick');
    const views = first.out.match(/【三流】.*/g);
    assert.equal(views.length, 3);
    assert.match(views[1], /人心债务 1500/);
    assert.match(views[2], /怨恨 1000/);
    const mid = countEvents(dbPath);
    assert.ok(mid > 9, `events rows ${mid}`);
    const again = await runCli(['--scenario', 'relief30m', '--db', dbPath], ['q']);
    assert.ok(again.out.includes(views[2]));
    assert.equal(again.code, 0, again.err); assert.ok(again.out.includes('【隔日读档摘要】'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const dir2 = mkdtempSync(join(tmpdir(), 'p13-relief-'));
  const db2 = join(dir2, 'full.sqlite');
  try {
    const lines = ['1', '乱说一气', '我要公开审计', '3', '5', '2', '4', '6', '1', '3', '3', '5', '3', 'q'];
    const r = await runCli(['--scenario', 'relief30m', '--db', db2], lines);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.match(r.out, /【终局】ENDING_[A-Z_]+/);
    assert.ok(r.out.includes('逆向三学剖析'));
    for (const d of ['PHILOSOPHY', 'LOGIC', 'THINKING']) assert.ok(r.out.includes(d + ':'), d);
    assert.ok(r.out.includes('【逻辑时间】30/30 分钟'));
    const n = countEvents(db2);
    assert.ok(n > 20, `events rows ${n}`);
    const shell = createShell({ dbPath: db2 });
    try {
      assert.equal(shell.getSeq(), n);
      assert.equal(shell.rebuildFromLog(), shell.getStateHash());
      assert.ok(r.out.includes(shell.getStateHash().slice(0, 12)));
      assert.equal(shell.getReadOnlyViews({ perspectiveId: 'aran' }).sim.worldTick, 6);
    } finally {
      shell.close();
    }
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('default CLI behaviour without --scenario is unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p13-default-'));
  try {
    const r = await runCli(['--db', join(dir, 'd.sqlite')], ['3', 'q']);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes('冷区唤醒: 远方议会'));
    const bad = await runCli(['--scenario', 'nope', '--db', join(dir, 'e.sqlite')], ['q']);
    assert.equal(bad.code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const listMjs = (dir) =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? listMjs(p) : p.endsWith('.mjs') ? [p] : [];
  });

const importsOf = (text) => [...text.matchAll(/(?:from\s+|import\s*\()\s*'([^']+)'/g)].map((m) => m[1]);
const BARE_SPLIT = ".split('" + '\\' + "n')";

test('repo static checks: width <= 140, no bare newline split, no external deps, strict DAG without cycles', () => {
  const files = [...listMjs(join(ROOT, 'src')), ...listMjs(join(ROOT, 'test'))];
  const graph = new Map();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const name = relative(ROOT, f);
    text.split(/\r?\n/).forEach((line, i) => assert.ok([...line].length <= 140, `${name}:${i + 1} is too wide`));
    assert.ok(!text.includes(BARE_SPLIT), `${name} uses a bare newline split`);
    const deps = importsOf(text);
    for (const d of deps) assert.ok(d.startsWith('.') || d.startsWith('node:'), `${name} imports external ${d}`);
    graph.set(f, deps.filter((d) => d.startsWith('.')).map((d) => resolve(dirname(f), d)));
  }
  const state = new Map();
  const visit = (f, path) => {
    if (state.get(f) === 2) return;
    assert.notEqual(state.get(f), 1, 'import cycle: ' + [...path, f].map((p) => relative(ROOT, p)).join(' -> '));
    state.set(f, 1);
    for (const d of graph.get(f) || []) visit(d, [...path, f]);
    state.set(f, 2);
  };
  for (const f of graph.keys()) visit(f, []);
  const layer = (n) => (n.includes('core') ? 0 : n.includes('streams') ? 1 : n.includes('ir') ? 2 : n.includes('scenarios') ? 3 : 4);
  const down = (name, bannedRe) => {
    for (const d of graph.get(join(ROOT, name)) || []) assert.ok(!bannedRe.test(relative(ROOT, d)), `${name} -> ${d}`);
  };
  down('src/ir/operator_ir.mjs', /scenarios|shell|cli/);
  down('src/scenarios/relief_30m.mjs', /shell|cli|streams/);
  down('src/shell/hfg_adapter.mjs', /cli/);
  assert.ok(layer('src/core/x') < layer('src/cli/x'));
  const pure = ['src/ir/operator_ir.mjs', 'src/scenarios/relief_30m.mjs'];
  for (const p of pure) {
    const text = readFileSync(join(ROOT, p), 'utf8');
    const banned = [/Date\.now/, /Math\.random/, /globalThis/, /node:fs/, /process\./, /performance\./];
    for (const re of banned) assert.ok(!re.test(text), `${p} ${re}`);
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
});
