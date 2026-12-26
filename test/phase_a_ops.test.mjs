import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkpointSqlite, maybeAutoCheckpoint, backupSqlite, listSqliteBackups, verifySqliteBackup, restoreSqliteBackup,
} from '../src/infrastructure/sqlite_ops.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function tmp() {
  return mkdtempSync(join(tmpdir(), 'p1_ops_'));
}

function makeDb(dir, rows = 3) {
  const path = join(dir, 'src.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);');
  for (let i = 1; i <= rows; i += 1) db.prepare('INSERT INTO t (v) VALUES (?)').run(`row${i}`);
  return { db, path };
}

test('checkpointSqlite truncates WAL and rejects bad mode', () => {
  const dir = tmp();
  const { db } = makeDb(dir);
  const r = checkpointSqlite(db);
  assert.equal(r.ok, true);
  assert.equal(r.busy, 0);
  assert.equal(checkpointSqlite(db, 'BOGUS; DROP').ok, false);
  const mem = new DatabaseSync(':memory:');
  assert.doesNotThrow(() => checkpointSqlite(mem));
  mem.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('maybeAutoCheckpoint skips below threshold, truncates WAL at/above it, and skips :memory:', () => {
  const dir = tmp();
  const { db, path } = makeDb(dir, 200);
  db.exec('PRAGMA wal_autocheckpoint = 0;');
  for (let i = 0; i < 200; i += 1) db.prepare('INSERT INTO t (v) VALUES (?)').run('x'.repeat(400));
  const walBytes = statSync(`${path}-wal`).size;
  assert.ok(walBytes > 0);
  const skipped = maybeAutoCheckpoint(db, path, { thresholdBytes: walBytes + 1024 * 1024 });
  assert.equal(skipped.ran, false);
  assert.equal(statSync(`${path}-wal`).size, walBytes);
  const ran = maybeAutoCheckpoint(db, path, { thresholdBytes: walBytes, mode: 'TRUNCATE' });
  assert.equal(ran.ran, true);
  assert.equal(ran.ok, true);
  assert.ok(ran.walBytesAfter < walBytes);
  const mem = new DatabaseSync(':memory:');
  const m = maybeAutoCheckpoint(mem, ':memory:', { thresholdBytes: 0 });
  assert.equal(m.ran, false);
  mem.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('backupSqlite writes sha256 sidecar and prunes old backups', () => {
  const dir = tmp();
  const { db } = makeDb(dir);
  const backupDir = join(dir, 'backups');
  let last;
  for (let i = 0; i < 4; i += 1) last = backupSqlite(db, backupDir, { maxBackups: 2 });
  assert.equal(last.ok, true);
  assert.match(last.sha256, /^[0-9a-f]{64}$/);
  assert.ok(readFileSync(`${last.backupPath}.sha256`, 'utf8').startsWith(last.sha256));
  const list = listSqliteBackups(backupDir);
  assert.equal(list.length, 2);
  assert.equal(list[0].sha256, last.sha256);
  assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.sha256')).length, 2);
  assert.equal(verifySqliteBackup(last.backupPath).ok, true);
  assert.equal(backupSqlite(new DatabaseSync(':memory:'), join(dir, 'mem')).ok, true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('verifySqliteBackup detects tampered and corrupt backups', () => {
  const dir = tmp();
  const { db } = makeDb(dir);
  const b = backupSqlite(db, join(dir, 'b'));
  const good = verifySqliteBackup(b.backupPath);
  assert.equal(good.ok, true);
  assert.equal(good.integrity, 'ok');
  assert.equal(good.hashMatch, true);
  assert.ok(good.tableCount >= 1);
  const bytes = readFileSync(b.backupPath);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(b.backupPath, bytes);
  const bad = verifySqliteBackup(b.backupPath);
  assert.equal(bad.ok, false);
  assert.equal(bad.hashMatch, false);
  const junk = join(dir, 'p1_junk.sqlite');
  writeFileSync(junk, 'this is not a database'.repeat(50));
  assert.equal(verifySqliteBackup(junk).ok, false);
  assert.equal(verifySqliteBackup(join(dir, 'missing.sqlite')).ok, false);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('restoreSqliteBackup fails closed on corrupt backup and restores valid one', () => {
  const dir = tmp();
  const { db, path } = makeDb(dir, 3);
  const b = backupSqlite(db, join(dir, 'b'));
  db.prepare('INSERT INTO t (v) VALUES (?)').run('later');
  db.close();
  const before = readFileSync(path);
  const junk = join(dir, 'p1_junk.sqlite');
  writeFileSync(junk, 'garbage'.repeat(100));
  const refused = restoreSqliteBackup(junk, path);
  assert.equal(refused.ok, false);
  assert.ok(readFileSync(path).equals(before));
  const ok = restoreSqliteBackup(b.backupPath, path);
  assert.equal(ok.ok, true);
  assert.ok(existsSync(ok.safetyCopy));
  const re = new DatabaseSync(path);
  const rows = re.prepare('SELECT v FROM t ORDER BY id').all().map((r) => r.v);
  re.close();
  assert.deepEqual(rows, ['row1', 'row2', 'row3']);
  rmSync(dir, { recursive: true, force: true });
});

test('GET /api/health and ops routes work without leaking secrets', async () => {
  const dir = tmp();
  const saved = { k: process.env.P1_LLM_API_KEY, b: process.env.P1_LLM_BASE_URL };
  const secret = 'sk-' + 'SECRET-should-never-appear-12345';
  process.env.P1_LLM_API_KEY = secret;
  process.env.P1_LLM_BASE_URL = 'http://127.0.0.1:1';
  const server = createMondstadtRpgServer({
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath: join(dir, 'rp.sqlite'),
    assetsDir: join(dir, 'assets'),
  });
  const { port } = await server.start(0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/api/health`);
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes(secret));
    const body = JSON.parse(text);
    assert.equal(body.ok, true);
    assert.equal(body.db.integrity, 'ok');
    assert.equal(body.llm.configured, true);
    assert.equal(typeof body.uptimeSec, 'number');
    assert.equal(body.pid, process.pid);
    const cp = await (await fetch(`${base}/api/ops/checkpoint`, { method: 'POST' })).json();
    assert.equal(cp.ok, true);
    const bk = await (await fetch(`${base}/api/ops/backup`, { method: 'POST' })).json();
    assert.equal(bk.ok, true);
    const ls = await (await fetch(`${base}/api/ops/backups`)).json();
    assert.equal(ls.backups.length, 1);
    const after = await (await fetch(`${base}/api/health`)).json();
    assert.equal(after.backupsCount, 1);
  } finally {
    await server.stop();
    if (saved.k === undefined) delete process.env.P1_LLM_API_KEY; else process.env.P1_LLM_API_KEY = saved.k;
    if (saved.b === undefined) delete process.env.P1_LLM_BASE_URL; else process.env.P1_LLM_BASE_URL = saved.b;
    rmSync(dir, { recursive: true, force: true });
  }
});
