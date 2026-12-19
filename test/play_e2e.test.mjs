import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createShell } from '../src/shell/sqlite_shell.mjs';

const ROOT = resolve(import.meta.dirname, '..');

const runPlay = (dbPath, lines) =>
  new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ['src/cli/play.mjs', '--db', dbPath], { cwd: ROOT });
    let out = '';
    let err = '';
    let firstMs = null;
    const t0 = Date.now();
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (firstMs === null && out.includes('【你做了什么】')) firstMs = Date.now() - t0;
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolveRun({ code, out, err, firstMs }));
    child.stdin.write(lines.join('\n') + '\n');
    child.stdin.end();
  });

test('play e2e: real child process, 4 feedback labels, cold wake-up, clean exit, ledger grows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-play-'));
  const dbPath = join(dir, 'play.sqlite');
  try {
    const r = await runPlay(dbPath, ['abc', '1', '3', 'q']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.ok(r.firstMs !== null && r.firstMs < 60000, `first action took ${r.firstMs}ms`);
    for (const label of ['【你做了什么】', '【世界发生了什么】', '【为什么】', '【下一步你能做什么】']) {
      assert.ok(r.out.includes(label), 'missing ' + label);
    }
    assert.ok(r.out.includes('无法识别的输入'));
    assert.ok(r.out.includes('冷区唤醒: 远方议会'));
    assert.ok(r.out.includes('承诺到期触发'));

    const db = new DatabaseSync(dbPath, { readOnly: true });
    const n = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
    db.close();
    assert.ok(n > 5, `events rows ${n}`);

    const shell = createShell({ dbPath });
    try {
      assert.equal(shell.getSeq(), n);
      assert.equal(shell.rebuildFromLog(), shell.getStateHash());
      assert.ok(r.out.includes(shell.getStateHash().slice(0, 12)));
      const sim = shell.getReadOnlyViews({ perspectiveId: 'aran' }).sim;
      assert.equal(sim.worldTick, 2);
      assert.deepEqual(sim.coldOrigins, []);
    } finally {
      shell.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('play e2e: EOF without q exits cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-play-'));
  try {
    const r = await runPlay(join(dir, 'eof.sqlite'), ['2']);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes('【世界发生了什么】'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
