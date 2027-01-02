// Isolated unit test: project_runtime parks/clears/restores '#shard:' KV rows across switches.
// Uses only an in-memory SQLite database; never touches play/ or live server ports.
// Line width <= 140 columns.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createProjectRuntime } from '../src/infrastructure/project_runtime.mjs';
import {
  KV_SHARD_CHUNK_BYTES,
  KV_SHARD_THRESHOLD_BYTES,
  isShardHeader,
  joinShards,
  shardKeyFor,
  shardValue,
} from '../src/core/kv_shard.mjs';

test('project_runtime switchTo parks, clears, and restores sharded KV rows cleanly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE rp_kv (key TEXT PRIMARY KEY, value TEXT)');
    const runtime = createProjectRuntime(db, ['unified_studio_state', 'director_state']);

    const payload = {
      schema: 'p1.test.shard_switch.v1',
      title: '蒙德风花节分片测试',
      blocks: Array.from({ length: 8 }, (_, idx) => ({
        id: idx,
        text: `章节_${idx}_风花节日常记录_🌸✨_`.repeat(2000),
      })),
    };
    const rawJson = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(rawJson, 'utf8') > KV_SHARD_THRESHOLD_BYTES, 'payload must exceed 512KB');

    const plan = shardValue(rawJson, {
      key: 'unified_studio_state',
      thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
      chunkBytes: KV_SHARD_CHUNK_BYTES,
    });
    assert.equal(plan.sharded, true);
    assert.ok(plan.header.count >= 2, 'expected multiple shard rows');

    const insert = db.prepare('INSERT INTO rp_kv (key, value) VALUES (?, ?)');
    for (const row of plan.rows) {
      insert.run(row.key, row.value);
    }
    insert.run('director_state', JSON.stringify({ scene: 'market', beat: 3 }));
    insert.run('other_key', JSON.stringify({ keep: true, note: 'unrelated' }));

    // Switch project 'a' -> 'b': header, shard rows, and domain key must be parked out of active rp_kv.
    runtime.switchTo('a', 'b');

    const afterSwitchShards = db.prepare("SELECT key FROM rp_kv WHERE key GLOB '*#shard:*'").all();
    assert.equal(afterSwitchShards.length, 0, 'no #shard: rows should remain active after switchTo');

    const afterSwitchMain = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get('unified_studio_state');
    assert.equal(afterSwitchMain, undefined, 'unified_studio_state main row must be parked');

    const afterSwitchDomain = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get('director_state');
    assert.equal(afterSwitchDomain, undefined, 'non-sharded domain row must be parked');

    const afterSwitchOther = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get('other_key');
    assert.deepEqual(JSON.parse(afterSwitchOther.value), { keep: true, note: 'unrelated' });

    // Switch back 'b' -> 'a': header, all shard rows, and domain key must restore verbatim.
    runtime.switchTo('b', 'a');

    const restoredRows = db.prepare(
      "SELECT key, value FROM rp_kv WHERE key = 'unified_studio_state' OR key GLOB 'unified_studio_state#shard:*'",
    ).all();
    const headerRow = restoredRows.find((r) => r.key === 'unified_studio_state');
    assert.ok(headerRow, 'restored header row must exist');
    const restoredHeader = JSON.parse(headerRow.value);
    assert.equal(isShardHeader(restoredHeader), true);
    assert.equal(restoredHeader.count, plan.header.count);

    const chunks = [];
    for (let i = 0; i < restoredHeader.count; i += 1) {
      const shardRow = restoredRows.find((r) => r.key === shardKeyFor('unified_studio_state', i));
      assert.ok(shardRow, `missing restored shard ${i}`);
      chunks.push(shardRow.value);
    }
    const joined = joinShards(restoredHeader, chunks);
    assert.equal(joined.ok, true);
    assert.deepEqual(JSON.parse(joined.rawJson), payload);

    const restoredDomain = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get('director_state');
    assert.deepEqual(JSON.parse(restoredDomain.value), { scene: 'market', beat: 3 });

    const restoredOther = db.prepare('SELECT value FROM rp_kv WHERE key = ?').get('other_key');
    assert.deepEqual(JSON.parse(restoredOther.value), { keep: true, note: 'unrelated' });
  } finally {
    db.close();
  }
});
