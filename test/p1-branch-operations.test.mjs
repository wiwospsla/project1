import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createKvPartsStore, readKvJsonForAnyKey } from '../src/infrastructure/kv_parts_store.mjs';

for (const legacyBranch of [false, true]) test(`restore side state across branch, undo and restart (legacy=${legacyBranch})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-operations-'));
  let app, base;
  async function restart() {
    await app?.stop();
    app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
      dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir,'assets') });
    base = `http://127.0.0.1:${(await app.start(0,'127.0.0.1')).port}`;
  }
  await restart();
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function api(path, body) {
    const r = await fetch(base + path, body && { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
    const d = await r.json(); assert.ok(r.ok, `${path} ${d.code}`); return d;
  }
  const read = async () => {
    const { duel } = await api('/snapshot');
    return { duel: duel.stateHash, settlement: duel.lastSettlement, festival: (await api('/api/festival/state')).worldHash,
      daily: (await api('/api/festival/daily?t=3')).snapshot };
  };
  const op = op => api('/api/studio/action', { op, id:'start' });
  const defaults = await read();
  if (!legacyBranch) {
    await api('/api/duel/action', { action: 'GUARD' });
    await api('/api/festival/auto-tick', {});
    await api('/api/festival/daily/event', { t: 3, attr: 'warmth', delta: 25 });
  }
  const start = await read();
  await op('save_au_branch');
  await api('/api/duel/action', { action:'STRIKE' });
  await api('/api/festival/auto-tick', {});
  await api('/api/festival/daily/event', { t:3, attr:'warmth', delta:15 });
  if (legacyBranch) {
    const branchDb = new DatabaseSync(join(dir, 'data/db.sqlite'));
    try {
      const key = 'unified_studio_state';
      const old = readKvJsonForAnyKey(branchDb, key).value;
      for (const field of ['festival', 'duel', 'settlement', 'daily']) delete old.auBranches[0].rpBranch.world[field];
      createKvPartsStore(branchDb).write(key, old, {
        selectKv: branchDb.prepare('SELECT value FROM rp_kv WHERE key=?'),
        selectKvShardKeys: branchDb.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
        deleteKv: branchDb.prepare('DELETE FROM rp_kv WHERE key=?'),
      });
    } finally { branchDb.close(); }
  } else {
    for (const key of Object.keys(defaults)) assert.notDeepEqual(start[key], defaults[key], key);
  }
  const changed = await read();
  for (const k of Object.keys(start)) assert.notDeepEqual(changed[k], start[k], k);
  await api('/api/rp/save-slot', { slot:1 });
  await op('load_au_branch');
  assert.deepEqual(await read(), start);
  await restart();
  assert.deepEqual(await read(), start);
  await op('studio_undo');
  assert.deepEqual(await read(), changed);
  await op('studio_redo');
  assert.deepEqual(await read(), start);
  await api('/api/rp/load-slot', { slot:1 });
  assert.deepEqual(await read(), changed);
  const db = new DatabaseSync(join(dir, 'data/db.sqlite'));
  try {
    const legacy = readKvJsonForAnyKey(db, 'rp_quicksave_1').value;
    for (const key of ['festival', 'duel', 'settlement', 'daily']) delete legacy.world[key];
    createKvPartsStore(db).write('rp_quicksave_1', legacy, {
      selectKv: db.prepare('SELECT value FROM rp_kv WHERE key=?'),
      selectKvShardKeys: db.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
      deleteKv: db.prepare('DELETE FROM rp_kv WHERE key=?'),
    });
  } finally { db.close(); }
  await api('/api/rp/load-slot', { slot:1 });
  assert.deepEqual(await read(), defaults);
  await restart();
  assert.deepEqual(await read(), defaults);
});
