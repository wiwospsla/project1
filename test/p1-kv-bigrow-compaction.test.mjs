import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBigRowRewrite,
  planBigRowRewrite,
  readRowValue,
} from '../src/core/kv_compact.mjs';
import { KV_SHARD_THRESHOLD_BYTES, shardValue } from '../src/core/kv_shard.mjs';

function makeBigJson(tag, approxBytes) {
  const unit = JSON.stringify({ tag, line: '风起地之夜星光落在旧城墙上✨', idx: 12345 });
  const repeats = Math.ceil(approxBytes / Buffer.byteLength(unit, 'utf8'));
  const items = [];
  for (let i = 0; i < repeats; i += 1) {
    items.push({ tag, line: '风起地之夜星光落在旧城墙上✨', idx: i });
  }
  return JSON.stringify({ kind: tag, marker: `NEEDLE_${tag}_98765`, items });
}

test('kv_compact: rewrites ~1.8MB legacy big rows with exact readback consistency', () => {
  const targetSize = 1800 * 1024;
  const quicksaveVal = makeBigJson('quicksave', targetSize);
  const frameVal = makeBigJson('frame396', targetSize);
  assert.ok(Buffer.byteLength(quicksaveVal, 'utf8') > 1.7 * 1024 * 1024);
  assert.ok(Buffer.byteLength(frameVal, 'utf8') > 1.7 * 1024 * 1024);
  assert.ok(Buffer.byteLength(quicksaveVal, 'utf8') > KV_SHARD_THRESHOLD_BYTES);

  const smallRow = { key: 'ui_theme', value: '{"theme":"dark"}' };
  const rows = [
    smallRow,
    { key: 'rp_quicksave_0', value: quicksaveVal },
    { key: 'rp_frame_396_0', value: frameVal },
    { key: 'story_note', value: JSON.stringify({ note: 'kept verbatim' }) },
  ];

  const plan = planBigRowRewrite(rows);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.skippedShardRows, []);
  assert.deepEqual(
    plan.candidates.map((c) => c.key),
    ['rp_frame_396_0', 'rp_quicksave_0'],
  );

  const applied = applyBigRowRewrite(rows, plan, { commandId: 'cmd-kvc-1' });
  assert.equal(applied.ok, true);
  assert.equal(applied.receipt.schema, 'p1.backbone_receipt.v1');
  assert.equal(applied.receipt.action, 'kv_compact');
  assert.equal(applied.receipt.rewrittenCount, 2);

  // Reassembled values must equal original strings verbatim.
  assert.equal(readRowValue(applied.rows, 'rp_quicksave_0'), quicksaveVal);
  assert.equal(readRowValue(applied.rows, 'rp_frame_396_0'), frameVal);

  // Non-target rows are untouched verbatim.
  assert.deepEqual(
    applied.rows.find((r) => r.key === 'ui_theme'),
    smallRow,
  );
  assert.deepEqual(
    applied.rows.find((r) => r.key === 'story_note'),
    { key: 'story_note', value: JSON.stringify({ note: 'kept verbatim' }) },
  );

  // Header + shard rows must exist for both compacted keys.
  assert.ok(applied.rows.some((r) => r.key === 'rp_quicksave_0#shard:0'));
  assert.ok(applied.rows.some((r) => r.key === 'rp_frame_396_0#shard:0'));

  // SQL-like query semantics: key existence & substring match identical before/after.
  for (const [k, needle] of [
    ['rp_quicksave_0', 'NEEDLE_quicksave_98765'],
    ['rp_frame_396_0', 'NEEDLE_frame396_98765'],
    ['ui_theme', 'dark'],
  ]) {
    const beforeVal = readRowValue(rows, k);
    const afterVal = readRowValue(applied.rows, k);
    assert.equal(beforeVal !== null, afterVal !== null);
    assert.equal(beforeVal.includes(needle), afterVal.includes(needle));
  }
  assert.equal(readRowValue(applied.rows, 'missing_key'), null);
});

test('kv_compact: never double-rewrites already sharded rows', () => {
  const bigVal = makeBigJson('already', 700 * 1024);
  const sharded = shardValue(bigVal, { key: 'rp_old_sharded' });
  assert.equal(sharded.sharded, true);
  const untouched = { key: 'normal_key', value: '"hello"' };
  const rows = [...sharded.rows, untouched];

  const plan = planBigRowRewrite(rows);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.candidates, []);
  assert.ok(plan.skippedShardRows.some((s) => s.key === 'rp_old_sharded' && s.reason === 'shard_header'));
  assert.ok(plan.skippedShardRows.some((s) => s.key === 'rp_old_sharded#shard:0' && s.reason === 'shard_chunk'));

  const applied = applyBigRowRewrite(rows, plan);
  assert.equal(applied.ok, true);
  assert.equal(applied.rewritten.length, 0);
  assert.deepEqual(applied.rows, rows);
  assert.equal(readRowValue(applied.rows, 'rp_old_sharded'), bigVal);
});
