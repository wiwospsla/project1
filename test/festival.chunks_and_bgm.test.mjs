// RED test: P1 Independent Event Snapshot Packages (Export / Detach / Safe Import / Merge-Split 合散)
// + Local BGM audio upload & serving (audio/mpeg, audio/ogg, audio/wav) without external CDN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createFestivalState,
  applyFestivalAction,
  computeFestivalHash,
  exportEventSnapshotChunk,
  importEventSnapshotChunk,
  detachEventFromState,
  mergeEventSnapshots,
  splitEventSnapshot,
} from '../src/core/festival_kernel.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('FEST-CHUNK-1 independent event snapshot export / detach / safe import / merge-split isolates unmapped state', () => {
  let s = createFestivalState({ seed: 77 });
  s = applyFestivalAction(s, { opId: 'c1', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' }).state;
  const origHash = computeFestivalHash(s);

  // Export single invite chunk with SHA256 digest & mappable slots
  const chunk = exportEventSnapshotChunk(s, { inviteId: 'inv_dusk_bard' });
  assert.equal(chunk.ok, true);
  assert.equal(chunk.chunk.schema, 'p1.event_chunk.v1');
  assert.ok(chunk.chunk.sha256 && chunk.chunk.sha256.length === 64);

  // Detach removes ONLY that invite from target copy without mutating original state!
  const det = detachEventFromState(s, { inviteId: 'inv_dusk_bard' });
  assert.equal(det.ok, true);
  assert.equal(det.state.invites.some((i) => i.id === 'inv_dusk_bard'), false);
  assert.equal(s.invites.some((i) => i.id === 'inv_dusk_bard'), true);
  assert.equal(computeFestivalHash(s), origHash, 'detach must never mutate original state');

  // Tampered chunk fails integrity check (fail closed!)
  const tampered = structuredClone(chunk.chunk);
  tampered.payload.invite.title = '被篡改标题';
  const badImp = importEventSnapshotChunk(det.state, tampered);
  assert.equal(badImp.ok, false);
  assert.equal(badImp.code, 'CHUNK_HASH_MISMATCH');

  // Valid import restores the chunk cleanly without touching other invites/commitments
  const goodImp = importEventSnapshotChunk(det.state, chunk.chunk);
  assert.equal(goodImp.ok, true);
  assert.equal(goodImp.state.invites.some((i) => i.id === 'inv_dusk_bard'), true);
  assert.equal(goodImp.state.invites.some((i) => i.id === 'inv_morning_poem'), true);

  // Merge / Split ("合 / 散") upper-level bundle perspective
  const c2 = exportEventSnapshotChunk(s, { inviteId: 'inv_morning_poem' }).chunk;
  const merged = mergeEventSnapshots([chunk.chunk, c2], { bundleTitle: '风花诗会合辑' });
  assert.equal(merged.ok, true);
  assert.equal(merged.bundle.items.length, 2);
  const split = splitEventSnapshot(merged.bundle);
  assert.equal(split.ok, true);
  assert.equal(split.chunks.length, 2);
  assert.equal(split.chunks[0].sha256, chunk.chunk.sha256);
});

test('FEST-BGM-HTTP /api/assets/upload supports local audio/ogg BGM slot & /api/festival/chunk/* endpoints work live', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-bgm-chunk-'));
  const cfg = {
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  };
  const srv = createMondstadtRpgServer(cfg);
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;

    // Upload tiny local OGG bytes to 'bgm' slot
    const up = await (await fetch(`${base}/api/assets/upload`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slot: 'bgm', filename: 'wind.ogg', mime: 'audio/ogg',
        dataBase64: Buffer.from('OggS-tiny-local-test').toString('base64'),
      }),
    })).json();
    assert.equal(up.ok, true);
    assert.ok(up.url.endsWith('.ogg'));
    const audioRes = await fetch(`${base}${up.url}`);
    assert.equal(audioRes.status, 200);
    assert.ok((audioRes.headers.get('content-type') || '').includes('audio/ogg'));

    // Export & detach & re-import event chunk via HTTP
    const exp = await (await fetch(`${base}/api/festival/chunk/export?inviteId=inv_morning_poem`)).json();
    assert.equal(exp.ok, true);
    const det = await (await fetch(`${base}/api/festival/chunk/detach`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inviteId: 'inv_morning_poem' }),
    })).json();
    assert.equal(det.ok, true);
    assert.equal(det.view.visibleInvites.some((i) => i.id === 'inv_morning_poem'), false);

    const imp = await (await fetch(`${base}/api/festival/chunk/import`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chunk: exp.chunk }),
    })).json();
    assert.equal(imp.ok, true);
    assert.equal(imp.view.visibleInvites.some((i) => i.id === 'inv_morning_poem'), true);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
