import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KV_UNCACHED_KEYS,
  isKvCacheable,
  createKvRawCache,
  readKvWithCache,
  writeKvWithGuard,
  diffKvShardRows,
  createPostBackfillCheckpointScheduler,
} from '../src/infrastructure/kv_wal_guard.mjs';
import {
  shardValue,
  joinShards,
  isShardHeader,
  shardKeyFor,
  shardKeyPrefix,
} from '../src/core/kv_shard.mjs';

function makeFakeKvStore() {
  const rows = new Map();
  let upserts = 0;
  let deletes = 0;
  let selectGets = 0;
  let selectAlls = 0;
  let selectKeyAlls = 0;
  const upsertLog = [];
  const deleteLog = [];
  return {
    rows,
    get upserts() { return upserts; },
    get deletes() { return deletes; },
    get selectGets() { return selectGets; },
    get selectAlls() { return selectAlls; },
    get selectKeyAlls() { return selectKeyAlls; },
    resetCounters() {
      upserts = 0;
      deletes = 0;
      selectGets = 0;
      selectAlls = 0;
      selectKeyAlls = 0;
      upsertLog.length = 0;
      deleteLog.length = 0;
    },
    upsertLog,
    deleteLog,
    selectKv: {
      get: (k) => {
        selectGets += 1;
        return rows.has(k) ? { value: rows.get(k) } : undefined;
      },
    },
    selectKvShardRows: {
      all: (prefix, rangeEnd) => {
        selectAlls += 1;
        const out = [];
        for (const [key, value] of rows.entries()) {
          if (key >= prefix && key < rangeEnd) out.push({ key, value });
        }
        return out;
      },
    },
    selectKvShardKeys: {
      all: (prefix, rangeEnd) => {
        selectKeyAlls += 1;
        const out = [];
        for (const key of rows.keys()) {
          if (key >= prefix && key < rangeEnd) out.push({ key });
        }
        return out;
      },
    },
    upsertKv: {
      run: (k, v) => {
        upserts += 1;
        upsertLog.push({ key: k, value: v });
        rows.set(k, v);
      },
    },
    deleteKv: {
      run: (k) => {
        deletes += 1;
        deleteLog.push(k);
        rows.delete(k);
      },
    },
  };
}

function makeFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const scheduled = [];
  const cleared = [];
  return {
    active,
    scheduled,
    cleared,
    setTimeoutFn(fn, delay) {
      const id = nextId++;
      let unrefed = false;
      const handle = {
        id,
        delay,
        fn,
        get unrefed() { return unrefed; },
        unref() { unrefed = true; return handle; },
      };
      active.set(id, handle);
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutFn(handle) {
      if (!handle) return;
      cleared.push(handle.id);
      active.delete(handle.id);
    },
    fireNext() {
      const next = active.values().next().value;
      if (!next) return false;
      active.delete(next.id);
      next.fn();
      return true;
    },
  };
}

test('kv_wal_guard cache: hit/invalidate semantics and rp_undo_revision never cached', () => {
  assert.ok(KV_UNCACHED_KEYS.has('rp_undo_revision'));
  assert.equal(isKvCacheable('rp_undo_revision'), false);
  assert.equal(isKvCacheable('festival_state'), true);

  const cache = createKvRawCache();
  assert.equal(cache.set('rp_undo_revision', { raw: '1' }), false);
  assert.equal(cache.get('rp_undo_revision'), undefined);
  assert.equal(cache.size, 0);

  assert.equal(cache.set('festival_state', { raw: '{"a":1}', sharded: false }), true);
  assert.equal(cache.has('festival_state'), true);
  assert.equal(cache.get('festival_state').raw, '{"a":1}');

  cache.invalidate('festival_state');
  assert.equal(cache.has('festival_state'), false);

  cache.set('k1', { raw: 'v1' });
  cache.set('k2', { raw: 'v2' });
  cache.invalidate();
  assert.equal(cache.size, 0);
});

test('kv_wal_guard write/read: cache short-circuits unchanged, raw change penetrates, uncached always writes', () => {
  const store = makeFakeKvStore();
  const cache = createKvRawCache();
  const common = {
    selectKv: store.selectKv,
    selectKvShardRows: store.selectKvShardRows,
    upsertKv: store.upsertKv,
    deleteKv: store.deleteKv,
    shardKeyPrefix,
    shardValue,
    thresholdBytes: 64,
    chunkBytes: 32,
    cache,
  };

  // First write persists to store and warms cache.
  const w1 = writeKvWithGuard({ ...common, key: 'k', raw: '{"v":1}' });
  assert.equal(w1.wrote, true);
  assert.equal(store.upserts, 1);

  // Identical write hits cache and skips SQLite completely.
  const w2 = writeKvWithGuard({ ...common, key: 'k', raw: '{"v":1}' });
  assert.equal(w2.wrote, false);
  assert.equal(store.upserts, 1);

  // Raw change penetrates cache and persists.
  const w3 = writeKvWithGuard({ ...common, key: 'k', raw: '{"v":2}' });
  assert.equal(w3.wrote, true);
  assert.equal(store.upserts, 2);

  // Read returns latest value and keeps cache warm.
  const readVal = readKvWithCache({
    key: 'k',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  assert.deepEqual(readVal, { v: 2 });

  // Uncached key (rp_undo_revision) is never cached or short-circuited by kvRawCache;
  // row-level diff still avoids redundant writes when DB already holds the exact same value,
  // and any differing DB value is written straight through without hitting cache.
  const u1 = writeKvWithGuard({ ...common, key: 'rp_undo_revision', raw: 'null' });
  assert.equal(u1.wrote, true);
  assert.equal(cache.has('rp_undo_revision'), false);
  const u2 = writeKvWithGuard({ ...common, key: 'rp_undo_revision', raw: 'null' });
  assert.equal(u2.wrote, false);
  assert.equal(cache.has('rp_undo_revision'), false);
  store.rows.set('rp_undo_revision', '42');
  const u3 = writeKvWithGuard({ ...common, key: 'rp_undo_revision', raw: 'null' });
  assert.equal(u3.wrote, true);
  assert.equal(store.upserts, 4);
  assert.equal(cache.has('rp_undo_revision'), false);
});

test('kv_wal_guard diffKvShardRows: unchanged -> zero writes, modified shard only, stale shards deleted', () => {
  const plan = {
    sharded: true,
    header: { count: 2 },
    rows: [
      { key: 'doc', value: '{"$p1Shard":1,"count":2}' },
      { key: 'doc#shard:0', value: 'chunk-0' },
      { key: 'doc#shard:1', value: 'chunk-1-new' },
    ],
  };

  // Identical existing rows -> zero writes and zero deletes.
  const exact = diffKvShardRows(
    {
      ...plan,
      rows: [plan.rows[0], plan.rows[1], { key: 'doc#shard:1', value: 'chunk-1-old' }],
    },
    '{"$p1Shard":1,"count":2}',
    new Map([
      ['doc#shard:0', 'chunk-0'],
      ['doc#shard:1', 'chunk-1-old'],
    ]),
  );
  assert.deepEqual(exact.writes, []);
  assert.deepEqual(exact.deletes, []);

  // Changed shard + extra obsolete shard -> only changed row written, obsolete shard deleted.
  const partial = diffKvShardRows(
    plan,
    '{"$p1Shard":1,"count":2}',
    new Map([
      ['doc#shard:0', 'chunk-0'],
      ['doc#shard:1', 'chunk-1-old'],
      ['doc#shard:2', 'chunk-2-stale'],
    ]),
  );
  assert.deepEqual(partial.writes, [{ key: 'doc#shard:1', value: 'chunk-1-new' }]);
  assert.deepEqual(partial.deletes, ['doc#shard:2']);
  assert.equal(partial.maxRowBytes, Buffer.byteLength('{"$p1Shard":1,"count":2}', 'utf8'));
});

test('kv_wal_guard post-backfill scheduler: immediate run, max 2 busy retries (200/400ms), clean cancel', () => {
  const timers = makeFakeTimers();
  const reasons = [];
  const results = [];
  let stopped = false;

  const sched = createPostBackfillCheckpointScheduler({
    runCheckpoint: (reason) => {
      reasons.push(reason);
      return { ran: true, checkpoint: { busy: 1 }, walBytesAfter: 2048 };
    },
    needsRetry: (res) => Boolean(res?.checkpoint?.busy),
    isStopped: () => stopped,
    onResult: (res) => results.push(res),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  // Immediate execution + first 200ms retry scheduled and unref'd.
  sched.schedule();
  assert.deepEqual(reasons, ['post_backfill']);
  assert.equal(results.length, 1);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].delay, 200);
  assert.equal(timers.scheduled[0].unrefed, true);

  // Retry 1 -> schedules 400ms retry 2.
  assert.equal(timers.fireNext(), true);
  assert.deepEqual(reasons, ['post_backfill', 'post_backfill_retry_1']);
  assert.equal(timers.scheduled.length, 2);
  assert.equal(timers.scheduled[1].delay, 400);
  assert.equal(timers.scheduled[1].unrefed, true);

  // Retry 2 -> stops retrying (max 2).
  assert.equal(timers.fireNext(), true);
  assert.deepEqual(reasons, ['post_backfill', 'post_backfill_retry_1', 'post_backfill_retry_2']);
  assert.equal(timers.active.size, 0);

  // Cleanup cancels pending timer without leaking.
  const t2 = makeFakeTimers();
  const reasons2 = [];
  const sched2 = createPostBackfillCheckpointScheduler({
    runCheckpoint: (reason) => {
      reasons2.push(reason);
      return { ran: true, checkpoint: { busy: 1 } };
    },
    needsRetry: () => true,
    isStopped: () => stopped,
    setTimeoutFn: t2.setTimeoutFn,
    clearTimeoutFn: t2.clearTimeoutFn,
  });
  sched2.schedule();
  assert.equal(t2.active.size, 1);
  sched2.clear();
  assert.equal(t2.active.size, 0);
  assert.equal(t2.cleared.length, 1);

  // Stopped state suppresses execution.
  stopped = true;
  sched2.schedule();
  assert.deepEqual(reasons2, ['post_backfill']);
});

test('kv_wal_guard post-backfill scheduler: stops immediately when checkpoint succeeds', () => {
  const timers = makeFakeTimers();
  const reasons = [];
  const sched = createPostBackfillCheckpointScheduler({
    runCheckpoint: (reason) => {
      reasons.push(reason);
      return { ran: true, checkpoint: { busy: 0 }, walBytesAfter: 0 };
    },
    needsRetry: (res) => Number(res?.checkpoint?.busy ?? 0) > 0,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  sched.schedule();
  assert.deepEqual(reasons, ['post_backfill']);
  assert.equal(timers.scheduled.length, 0);
  assert.equal(timers.active.size, 0);
});

test('kv_wal_guard shard SHA-1 short-circuit: zero reread on hit, partial write on change, shrink deletes', () => {
  const store = makeFakeKvStore();
  const cache = createKvRawCache();
  const common = {
    selectKv: store.selectKv,
    selectKvShardRows: store.selectKvShardRows,
    upsertKv: store.upsertKv,
    deleteKv: store.deleteKv,
    shardKeyPrefix,
    shardValue,
    thresholdBytes: 64,
    chunkBytes: 64,
    cache,
  };

  // Build a multi-shard payload (>= 4 shards).
  const baseArr = Array.from({ length: 12 }, (_, i) => `item_${String(i).padStart(2, '0')}_payload_aaaa`);
  const raw1 = JSON.stringify({ items: baseArr });

  // 1) First write (no cached hashes): performs full baseline reread once and persists all shards.
  const w1 = writeKvWithGuard({ ...common, key: 'big', raw: raw1 });
  assert.equal(w1.isSharded, true);
  assert.ok(w1.shardCount >= 4, `expected >=4 shards, got ${w1.shardCount}`);
  assert.equal(w1.wrote, true);
  assert.equal(store.selectAlls, 1);
  assert.equal(store.upserts, w1.shardCount + 1);

  // 2) Identical repeat write: raw short-circuit -> 0 SELECT, 0 UPSERT, 0 DELETE.
  store.resetCounters();
  const w2 = writeKvWithGuard({ ...common, key: 'big', raw: raw1 });
  assert.equal(w2.wrote, false);
  assert.equal(store.selectGets, 0);
  assert.equal(store.selectAlls, 0);
  assert.equal(store.upserts, 0);
  assert.equal(store.deletes, 0);

  // 3) Modify only the last element: raw differs, shard SHA-1 cache skips unchanged shards!
  const arr2 = baseArr.slice();
  arr2[arr2.length - 1] = `item_11_payload_bbbb`;
  const raw2 = JSON.stringify({ items: arr2 });
  store.resetCounters();
  const w3 = writeKvWithGuard({ ...common, key: 'big', raw: raw2 });
  assert.equal(w3.wrote, true);
  assert.equal(store.selectAlls, 0, 'must NOT scan all shard rows when shard hash cache is warm');
  assert.ok(
    store.selectGets < w3.shardCount + 1,
    `expected partial shard reads (<${w3.shardCount + 1}), got ${store.selectGets}`,
  );
  assert.ok(
    store.upserts < w3.shardCount + 1,
    `expected partial shard writes (<${w3.shardCount + 1}), got ${store.upserts}`,
  );

  // Read back and verify latest content persisted intact.
  const r2 = readKvWithCache({
    key: 'big',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  assert.deepEqual(r2, { items: arr2 });

  // 4) Force raw-cache bypass (keep shard hashes? invalidate clears both; test direct hash reuse via new object).
  // Re-populate with an equivalent shard-hash cache state and write same raw2 with changed header only avoided.
  const savedHashes = cache.getShardHashes('big');
  cache.invalidate('big');
  cache.setShardHashes('big', savedHashes);
  store.resetCounters();
  const w4 = writeKvWithGuard({ ...common, key: 'big', raw: raw2 });
  assert.equal(w4.wrote, false);
  assert.equal(store.selectGets, 0, 'SHA-1 hit must skip SELECT completely');
  assert.equal(store.selectAlls, 0);
  assert.equal(store.upserts, 0);

  // 5) Shrink payload -> obsolete shards deleted.
  const raw3 = JSON.stringify({ items: ['tiny'] });
  store.resetCounters();
  const w5 = writeKvWithGuard({ ...common, key: 'big', raw: raw3 });
  assert.equal(w5.wrote, true);
  assert.equal(w5.isSharded, false);
  assert.equal(store.deletes, w1.shardCount);
  const r3 = readKvWithCache({
    key: 'big',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  assert.deepEqual(r3, { items: ['tiny'] });

  // 6) Invalidation clears shard hashes too.
  cache.invalidate('big');
  assert.equal(cache.getShardHashes('big'), undefined);
});

test('kv_wal_guard orphan cleanup: external unsharded overwrite and unknown #shard:* rows', () => {
  const store = makeFakeKvStore();
  const cache = createKvRawCache();
  const common = {
    selectKv: store.selectKv,
    selectKvShardRows: store.selectKvShardRows,
    selectKvShardKeys: store.selectKvShardKeys,
    upsertKv: store.upsertKv,
    deleteKv: store.deleteKv,
    shardKeyPrefix,
    shardValue,
    thresholdBytes: 64,
    chunkBytes: 64,
    cache,
  };

  // Case A: external unsharded overwrite leaves old #shard:* rows behind;
  // readKvWithCache overwrites cachedHashes with only the main key; next write must clean orphans.
  const arrA = Array.from({ length: 10 }, (_, i) => `row_${String(i).padStart(2, '0')}_payload_xxxx`);
  const rawA = JSON.stringify({ items: arrA });
  const wa1 = writeKvWithGuard({ ...common, key: 'ext', raw: rawA });
  assert.equal(wa1.isSharded, true);
  assert.ok(wa1.shardCount >= 3);

  // External DB overwrite: main row becomes small unsharded JSON, old #shard:* stay in DB.
  store.rows.set('ext', JSON.stringify({ items: ['small'] }));
  const readSmall = readKvWithCache({
    key: 'ext',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  assert.deepEqual(readSmall, { items: ['small'] });
  assert.deepEqual([...cache.getShardHashes('ext').keys()], ['ext']);

  // Write a different small value through guard -> all orphan shards deleted via key-only scan.
  store.resetCounters();
  const wa2 = writeKvWithGuard({ ...common, key: 'ext', raw: JSON.stringify({ items: ['small2'] }) });
  assert.equal(wa2.wrote, true);
  assert.equal(wa2.isSharded, false);
  assert.equal(store.selectAlls, 0, 'must use lightweight key-only scan instead of full value scan');
  assert.equal(store.selectKeyAlls, 1);
  assert.equal(store.deletes, wa1.shardCount);
  const leftoversA = [...store.rows.keys()].filter((k) => k.startsWith(shardKeyPrefix('ext')));
  assert.deepEqual(leftoversA, []);

  // Case B: fallback without selectKvShardKeys still cleans orphans when cache only holds main key.
  const arrB = Array.from({ length: 8 }, (_, i) => `b_${String(i).padStart(2, '0')}_payload_yyyy`);
  const wb1 = writeKvWithGuard({ ...common, key: 'ext_fb', raw: JSON.stringify({ items: arrB }) });
  assert.equal(wb1.isSharded, true);
  store.rows.set('ext_fb', JSON.stringify({ items: ['tiny'] }));
  readKvWithCache({
    key: 'ext_fb',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  store.resetCounters();
  const wb2 = writeKvWithGuard({
    ...common,
    selectKvShardKeys: undefined,
    key: 'ext_fb',
    raw: JSON.stringify({ items: ['tiny2'] }),
  });
  assert.equal(wb2.wrote, true);
  assert.equal(store.selectAlls, 1);
  assert.equal(store.deletes, wb1.shardCount);
  const leftoversB = [...store.rows.keys()].filter((k) => k.startsWith(shardKeyPrefix('ext_fb')));
  assert.deepEqual(leftoversB, []);

  // Case C: warm shard cache, DB unexpectedly gains unknown #shard:* rows;
  // next sharded write must clean unknown shards without full value scan.
  const arrC = Array.from({ length: 10 }, (_, i) => `c_${String(i).padStart(2, '0')}_payload_zzzz`);
  const wc1 = writeKvWithGuard({ ...common, key: 'unk', raw: JSON.stringify({ items: arrC }) });
  assert.equal(wc1.isSharded, true);
  const unknownKey1 = shardKeyFor('unk', 99);
  const unknownKey2 = `${shardKeyPrefix('unk')}ghost`;
  store.rows.set(unknownKey1, 'stale-orphan-99');
  store.rows.set(unknownKey2, 'stale-orphan-ghost');

  const arrC2 = arrC.slice();
  arrC2[arrC2.length - 1] = 'c_09_payload_wwww';
  store.resetCounters();
  const wc2 = writeKvWithGuard({ ...common, key: 'unk', raw: JSON.stringify({ items: arrC2 }) });
  assert.equal(wc2.wrote, true);
  assert.equal(store.selectAlls, 0, 'warm shard write must never run full shard value scan');
  assert.equal(store.selectKeyAlls, 1);
  assert.ok(store.deleteLog.includes(unknownKey1));
  assert.ok(store.deleteLog.includes(unknownKey2));
  assert.equal(store.rows.has(unknownKey1), false);
  assert.equal(store.rows.has(unknownKey2), false);

  // Content readback remains intact after unknown shard cleanup.
  const readC = readKvWithCache({
    key: 'unk',
    fallback: null,
    selectKv: store.selectKv,
    isShardHeader,
    shardKeyFor,
    joinShards,
    cache,
    onWarn: () => {},
  });
  assert.deepEqual(readC, { items: arrC2 });
});
