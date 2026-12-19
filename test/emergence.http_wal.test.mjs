// RED test for P1 Emergence HTTP + SQLite WAL persistence (Z6) and restart hash invariance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('EMERG-Z6 HTTP /api/emergence/* persists rerouted channels and potential across restart with identical hash', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-emerg-z6-'));
  const cfg = {
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  };

  const srv1 = createMondstadtRpgServer(cfg);
  let targetAfterReroute = '';
  let hashBeforeRestart = '';
  try {
    const { port } = await srv1.start(0);
    const base = `http://127.0.0.1:${port}`;

    const init = await (await fetch(`${base}/api/emergence/state`)).json();
    assert.equal(init.ok, true);
    assert.equal(init.lanes.streams.length, 3);

    const firstStory = init.lanes.streams[0].nodes[0];
    const altTarget = init.lanes.streams[2].nodes[0].id;
    assert.ok(firstStory?.id && altTarget);

    const tuned = await (await fetch(`${base}/api/emergence/tune`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: firstStory.id, deltaRate: 15, deltaP: 30 }),
    })).json();
    assert.equal(tuned.ok, true);

    const rerouted = await (await fetch(`${base}/api/emergence/route`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'event', id: firstStory.id, targetId: altTarget, deltaP: 45 }),
    })).json();
    assert.equal(rerouted.ok, true);
    targetAfterReroute = altTarget;

    const stepped = await (await fetch(`${base}/api/emergence/step`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticks: 5 }),
    })).json();
    assert.equal(stepped.ok, true);
    assert.equal(stepped.lanes.tick, 5);
    hashBeforeRestart = stepped.emergenceHash;
  } finally {
    await srv1.stop();
  }

  const srv2 = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv2.start(0);
    const base = `http://127.0.0.1:${port}`;
    const after = await (await fetch(`${base}/api/emergence/state?focusId=`)).json();
    assert.equal(after.ok, true);
    assert.equal(after.lanes.tick, 5);
    assert.equal(after.emergenceHash, hashBeforeRestart, 'Z6 restart hash must match exactly');
    const storyNode = after.lanes.streams[0].nodes[0];
    assert.equal(storyNode.targetId, targetAfterReroute, 'Z6 rerouted channel must persist across restart');
  } finally {
    await srv2.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
