// AssetDB closed loop: buildAssetIndex, planOrphanGc and live /api/assets/audit + /api/assets/gc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAssetIndex, planOrphanGc } from '../src/core/asset_pipeline.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const stored = [
  { assetId: 'asset_b', slot: 'bg', filename: 'b.png', mime: 'image/png', url: '/assets/asset_b.png', sizeBytes: 100 },
  { assetId: 'asset_a', slot: 'bgm', filename: 'a.wav', mime: 'audio/wav', url: '/assets/asset_a.wav', sizeBytes: 2048 },
  { assetId: 'asset_c', slot: 'bgm', filename: 'c.wav', mime: 'audio/wav', url: '/assets/asset_c.wav', sizeBytes: 50 },
];
const meta = { asset_a: { sha256: 'aaa' }, asset_b: { sha256: 'bbb' }, asset_c: { sha256: 'ccc' } };
const slots = { bg: { assetId: 'asset_b', url: '/assets/asset_b.png' } };
const studio = { scenes: { s1: { id: 's1', backdropUrl: '/assets/asset_b.png' } } };

test('buildAssetIndex is stable, sorted and carries refs', () => {
  const idx = buildAssetIndex(stored, meta, studio, slots);
  assert.deepEqual(idx.map((e) => e.assetId), ['asset_a', 'asset_b', 'asset_c']);
  const b = idx[1];
  assert.equal(b.refCount, 2);
  assert.deepEqual(b.refs, ['scene:s1', 'slot:bg']);
  assert.equal(b.orphan, false);
  assert.equal(b.contentHash, 'bbb');
  assert.equal(idx[0].orphan, true);
  assert.equal(idx[0].sizeBytes, 2048);
  const again = buildAssetIndex([...stored].reverse(), meta, studio, slots);
  assert.deepEqual(again, idx);
  assert.notEqual(idx[0].guid, idx[1].guid);
});

test('planOrphanGc never lists referenced assets or keepIds', () => {
  const plan = planOrphanGc(stored, studio, slots);
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.deletableIds, ['asset_a', 'asset_c']);
  assert.deepEqual(plan.referencedIds, ['asset_b']);
  assert.equal(plan.reclaimBytes, 2098);
  assert.equal(plan.totalCount, 3);
  const keep = planOrphanGc(stored, studio, slots, { keepIds: ['asset_a', 'asset_b'] });
  assert.deepEqual(keep.deletableIds, ['asset_c']);
  assert.deepEqual(keep.keptIds, ['asset_a']);
  assert.ok(!keep.deletableIds.includes('asset_b'));
});

test('HTTP audit exposes index/gcPlan; gc dry-run is inert and referenced deletion is 409', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-assetdb-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const post = async (url, body) => {
      const r = await fetch(base + url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    const up = (slot, text) => post('/api/assets/upload', {
      slot, filename: `${slot}.wav`, mime: 'audio/wav', dataBase64: Buffer.from(text).toString('base64'),
    });
    const kept = (await up('bgm', 'RIFF-kept-audio')).data;
    const orphan = (await up('avatar', 'RIFF-orphan-audio')).data;
    assert.ok(kept.ok && orphan.ok);
    await post('/api/assets/clear', { slot: 'avatar' });

    const audit = await (await fetch(`${base}/api/assets/audit`)).json();
    assert.equal(audit.totalCount, 2);
    assert.equal(audit.referencedCount, 1);
    assert.equal(audit.orphanCount, 1);
    assert.equal(audit.index.length, 2);
    assert.deepEqual(audit.gcPlan.deletableIds, [orphan.assetId]);
    assert.deepEqual(audit.gcPlan.referencedIds, [kept.assetId]);

    const dry = await post('/api/assets/gc', {});
    assert.equal(dry.status, 200);
    assert.equal(dry.data.dryRun, true);
    assert.deepEqual(dry.data.deletableIds, [orphan.assetId]);
    assert.equal((await fetch(base + orphan.url)).status, 200, 'dry run must not delete');

    const refused = await post('/api/assets/gc', { dryRun: false, assetIds: [kept.assetId] });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.code, 'ASSET_REFERENCED');
    assert.equal((await fetch(base + kept.url)).status, 200);

    const real = await post('/api/assets/gc', { dryRun: false, assetIds: [orphan.assetId] });
    assert.equal(real.status, 200);
    assert.deepEqual(real.data.deletedIds, [orphan.assetId]);
    assert.equal((await fetch(base + orphan.url)).status, 404);
    const after = await (await fetch(`${base}/api/assets/audit`)).json();
    assert.equal(after.totalCount, 1);
    assert.equal(after.orphanCount, 0);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});