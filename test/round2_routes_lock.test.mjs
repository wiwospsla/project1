// Round 2: studio optimistic lock (studioRev / expectedRev) over live HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('studio optimistic lock: studioRev exposed, stale 409 without mutation, match increments', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-lock-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const getState = async () => (await fetch(`${base}/api/studio/state`)).json();
    const post = (body) => fetch(`${base}/api/studio/action`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    const s0 = await getState();
    assert.equal(s0.studioRev, 0);

    const stale = await post({ op: 'toggle_global_switch', key: 'lock_probe', expectedRev: 99999 });
    assert.equal(stale.status, 409);
    const staleJson = await stale.json();
    assert.equal(staleJson.ok, false);
    assert.equal(staleJson.code, 'STALE_STUDIO_REV');
    assert.equal(staleJson.currentRev, 0);
    const s1 = await getState();
    assert.equal(s1.studioRev, 0);
    assert.deepEqual(s1.undoCount, s0.undoCount);

    const ok = await post({ op: 'toggle_global_switch', key: 'lock_probe', expectedRev: 0 });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).studioRev, 1);
    assert.equal((await getState()).studioRev, 1);

    const legacy = await post({ op: 'toggle_global_switch', key: 'lock_probe' });
    assert.equal(legacy.status, 200);
    assert.equal((await getState()).studioRev, 2);

    const reread = await post({ op: 'select_focus', expectedRev: 2 });
    assert.ok(reread.status === 200 || reread.status === 400);
    assert.equal((await getState()).studioRev, 2);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
