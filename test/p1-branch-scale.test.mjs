import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { isPartsEligibleKey, readKvJsonForAnyKey } from '../src/infrastructure/kv_parts_store.mjs';

test('branch storage stays bounded per edit and undo restores evictions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-scale-'));
  const dbPath = join(dir, 'data/db.sqlite');
  const app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath, assetsDir: join(dir,'assets') });
  const { port } = await app.start(0, '127.0.0.1');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(async () => { db.close(); await app.stop(); rmSync(dir,{recursive:true,force:true}); });
  const call = async (route, body, status = 200) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${route}`, body && {method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data = await r.json(); assert.equal(r.status, status, data.code); return data;
  };
  const op = (op,id) => call('studio/action',{op,id});
  const bytes = key => isPartsEligibleKey(key)
    ? (db.prepare('SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS n FROM rp_kv_parts WHERE key=?').get(key).n
      || db.prepare('SELECT length(CAST(value AS BLOB)) AS n FROM rp_kv WHERE key=?').get(key)?.n || 0)
    : db.prepare('SELECT length(CAST(value AS BLOB)) AS n FROM rp_kv WHERE key=?').get(key).n;
  const snapshots = () => readKvJsonForAnyKey(db, 'unified_studio_state').value.auBranches;
  const sets = [[]];
  for (let i=1; i<=12; i++) {
    await op('save_au_branch', `branch_${i}`);
    sets.push(snapshots());
    if ([1,4,8,12].includes(i)) {
      await call('rp/save-slot',{slot:1});
      console.log(i, bytes('unified_studio_state'), bytes('unified_studio_history'), bytes('rp_quicksave_1'));
    }
  }
  const historyBytes = bytes('unified_studio_history');
  const stateBytes = bytes('unified_studio_state');
  for (let i=11; i>=0; i--) { await op('studio_undo'); assert.deepEqual(snapshots(), sets[i]); }
  for (let i=1; i<=12; i++) { await op('studio_redo'); assert.deepEqual(snapshots(), sets[i]); }
  await call('studio/action', { op: 'save_au_branch', id: 'branch_8', label: '重写第八条线' });
  const replaced = snapshots();
  assert.equal(replaced.at(-1).label, '重写第八条线');
  await op('studio_undo'); assert.deepEqual(snapshots(), sets[12]);
  await op('studio_redo'); assert.deepEqual(snapshots(), replaced);
  await call('rp/preset',{preset:'dsmp_s2'});
  const before = await call('rp/state');
  const denied = await call('studio/action',{op:'load_au_branch',id:'branch_12'},409);
  assert.equal(denied.code,'BRANCH_PRESET_MISMATCH');
  assert.deepEqual((await call('rp/state')).state,before.state);
  assert.ok(historyBytes < stateBytes * 3, `history=${historyBytes}, state=${stateBytes}`);
});
