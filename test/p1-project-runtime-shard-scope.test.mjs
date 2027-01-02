// R12 Phase 2 step 1 acceptance: project_runtime '#shard:' filter is scoped strictly to domains.
// Uses only an in-memory SQLite database. Line width <= 140 columns.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { createProjectRuntime } from '../src/infrastructure/project_runtime.mjs';
import { shardKeyFor } from '../src/core/kv_shard.mjs';

test('project_runtime switchTo only parks #shard: rows belonging to configured domains', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE rp_kv (key TEXT PRIMARY KEY, value TEXT)');
    const runtime = createProjectRuntime(db, ['unified_studio_state', 'director_state']);

    const ins = db.prepare('INSERT INTO rp_kv (key, value) VALUES (?, ?)');
    ins.run('unified_studio_state', JSON.stringify({ $p1Shard: 1, count: 4 }));
    ins.run(shardKeyFor('unified_studio_state', 3), 'chunk-3');
    ins.run(shardKeyFor('director_state', 0), 'dir-chunk-0');
    // Unrelated domain shards must NOT be parked/cleared when switching projects.
    ins.run(shardKeyFor('other_domain', 0), 'other-chunk-0');
    ins.run('other_domain', JSON.stringify({ owner: 'global' }));
    // Prefix-collision check: a key that merely starts with a domain name must not match.
    ins.run(shardKeyFor('unified_studio_state_extra', 0), 'extra-chunk-0');

    runtime.switchTo('proj_a', 'proj_b');

    const getVal = (key) => db.prepare('SELECT value FROM rp_kv WHERE key = ?').get(key)?.value;
    // Domain shards must be parked out of rp_kv.
    assert.equal(getVal('unified_studio_state'), undefined);
    assert.equal(getVal(shardKeyFor('unified_studio_state', 3)), undefined);
    assert.equal(getVal(shardKeyFor('director_state', 0)), undefined);

    // Non-domain shards and keys must stay in active rp_kv.
    assert.equal(getVal(shardKeyFor('other_domain', 0)), 'other-chunk-0');
    assert.deepEqual(JSON.parse(getVal('other_domain')), { owner: 'global' });
    assert.equal(getVal(shardKeyFor('unified_studio_state_extra', 0)), 'extra-chunk-0');

    // Confirm parked table holds only the domain shard rows, not other_domain#shard:0.
    const parkedKeys = db.prepare('SELECT key FROM project_runtime_v1 WHERE project = ?').all('proj_a')
      .map((r) => r.key)
      .sort();
    assert.deepEqual(parkedKeys, [
      shardKeyFor('director_state', 0),
      'unified_studio_state',
      shardKeyFor('unified_studio_state', 3),
    ]);

    // Switching back restores the domain shards while leaving unrelated rows untouched.
    runtime.switchTo('proj_b', 'proj_a');
    assert.equal(getVal(shardKeyFor('unified_studio_state', 3)), 'chunk-3');
    assert.equal(getVal(shardKeyFor('director_state', 0)), 'dir-chunk-0');
    assert.equal(getVal(shardKeyFor('other_domain', 0)), 'other-chunk-0');
    assert.equal(getVal(shardKeyFor('unified_studio_state_extra', 0)), 'extra-chunk-0');
  } finally {
    db.close();
  }
});
