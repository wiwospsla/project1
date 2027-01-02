import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KV_SHARD_SCHEMA,
  KV_SHARD_THRESHOLD_BYTES,
  KV_SHARD_CHUNK_BYTES,
  shardValue,
  joinShards,
  isShardHeader,
  shardKeyFor,
  shardKeyPrefix,
} from '../src/core/kv_shard.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createDefaultOcGraph } from '../src/core/oc_mind_engine.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'p1_kv_shard_'));
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function makeLargeOcGraph(baseGraph, repeat = 12000) {
  const graph = structuredClone(baseGraph);
  const ids = ['jean', 'amber', 'venti', 'flora', 'demo_actor_clock', 'diluc', 'kaeya'];
  graph.nodes = ids.map((id, i) => ({
    ...structuredClone(baseGraph.nodes[i % baseGraph.nodes.length]),
    id: `oc_${id}`,
    label: `角色_${id}_风花🌸`,
    kind: 'oc',
    defense: `防御_${id}_🌿`.repeat(200),
    biography: [{
      t: i,
      event: `日常记录_${id}_风花节✨🎭`.repeat(repeat),
      scar: `印记_${id}_🔥`,
    }],
  }));
  return graph;
}

test('pure kv_shard: small JSON stays single unsharded row', () => {
  const raw = JSON.stringify({ hello: 'world', zh: '风花节', n: 42 });
  const plan = shardValue(raw, { key: 'small_key' });
  assert.equal(plan.sharded, false);
  assert.equal(plan.header, null);
  assert.equal(plan.rows.length, 1);
  assert.equal(plan.rows[0].key, 'small_key');
  assert.equal(plan.rows[0].value, raw);
  assert.equal(isShardHeader(JSON.parse(raw)), false);
});

test('pure kv_shard: 3MB JSON with CJK/emoji shards cleanly and detects tampering', () => {
  const payload = {
    schema: 'test.3mb',
    emoji: '🌸✨🎭𝄞𐐷'.repeat(2000),
    blocks: Array.from({ length: 12 }, (_, i) => ({
      id: i,
      text: `片段${i}_蒙德风花节_🎵🔥📖_`.repeat(12000),
    })),
  };
  const raw = JSON.stringify(payload);
  const totalBytes = Buffer.byteLength(raw, 'utf8');
  assert.ok(totalBytes > 3 * 1024 * 1024, `expected >3MB, got ${totalBytes}`);

  const plan = shardValue(raw, {
    key: 'unified_studio_state',
    thresholdBytes: KV_SHARD_THRESHOLD_BYTES,
    chunkBytes: KV_SHARD_CHUNK_BYTES,
  });
  assert.equal(plan.sharded, true);
  assert.equal(isShardHeader(plan.header), true);
  assert.equal(plan.header.schema, KV_SHARD_SCHEMA);
  assert.equal(plan.header.bytes, totalBytes);
  assert.equal(plan.rows[0].key, 'unified_studio_state');
  assert.deepEqual(JSON.parse(plan.rows[0].value), plan.header);

  const chunks = [];
  for (let i = 1; i < plan.rows.length; i += 1) {
    const row = plan.rows[i];
    assert.equal(row.key, shardKeyFor('unified_studio_state', i - 1));
    assert.ok(row.key.startsWith(shardKeyPrefix('unified_studio_state')));
    const chunkBytes = Buffer.byteLength(row.value, 'utf8');
    assert.ok(chunkBytes <= KV_SHARD_CHUNK_BYTES, `chunk ${i - 1} too big: ${chunkBytes}`);
    // Ensure no split UTF-16 surrogate pair at chunk boundaries.
    const first = row.value.charCodeAt(0);
    const last = row.value.charCodeAt(row.value.length - 1);
    assert.equal(first >= 0xdc00 && first <= 0xdfff, false, `chunk ${i - 1} starts with lone low surrogate`);
    assert.equal(last >= 0xd800 && last <= 0xdbff, false, `chunk ${i - 1} ends with lone high surrogate`);
    chunks.push(row.value);
  }

  const joined = joinShards(plan.header, chunks);
  assert.equal(joined.ok, true);
  assert.equal(joined.rawJson, raw);
  assert.deepEqual(JSON.parse(joined.rawJson), payload);

  // Tampering one shard must fail integrity check.
  const tampered = chunks.slice();
  tampered[0] = `${tampered[0].slice(0, -1)}X`;
  const bad = joinShards(plan.header, tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'KV_SHARD_CORRUPT');

  // Missing shard must fail integrity check.
  const missing = joinShards(plan.header, chunks.slice(0, -1));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'KV_SHARD_CORRUPT');
});

test('pure kv_shard: surrogate pairs across chunk boundaries and tiny chunkBytes terminate', () => {
  const cases = [
    { name: 'emoji exact chunk=4', raw: '😀'.repeat(100), thresholdBytes: 10, chunkBytes: 4 },
    { name: 'emoji tiny chunk=1', raw: '😀abc😀', thresholdBytes: 1, chunkBytes: 1 },
    { name: 'emoji tiny chunk=2', raw: 'a😀b🌸c', thresholdBytes: 1, chunkBytes: 2 },
    { name: 'emoji tiny chunk=3', raw: '🌸✨🎭𝄞𐐷'.repeat(20), thresholdBytes: 1, chunkBytes: 3 },
    { name: 'emoji odd chunk=5', raw: '😀'.repeat(100), thresholdBytes: 10, chunkBytes: 5 },
    { name: 'emoji odd chunk=7', raw: 'a' + '🌸'.repeat(100), thresholdBytes: 10, chunkBytes: 7 },
    { name: 'long CJK+emoji chunk=100', raw: '风花节🌸'.repeat(500), thresholdBytes: 100, chunkBytes: 100 },
  ];

  for (const tc of cases) {
    const plan = shardValue(tc.raw, {
      key: 'edge_key',
      thresholdBytes: tc.thresholdBytes,
      chunkBytes: tc.chunkBytes,
    });
    assert.equal(plan.sharded, true, `${tc.name}: expected sharded`);
    assert.equal(plan.rows.length, plan.header.count + 1, `${tc.name}: rows count`);
    const chunks = [];
    for (let i = 1; i < plan.rows.length; i += 1) {
      const value = plan.rows[i].value;
      assert.ok(value.length > 0, `${tc.name}: empty chunk ${i - 1}`);
      const first = value.charCodeAt(0);
      const last = value.charCodeAt(value.length - 1);
      assert.equal(first >= 0xdc00 && first <= 0xdfff, false, `${tc.name}: lone low surrogate`);
      assert.equal(last >= 0xd800 && last <= 0xdbff, false, `${tc.name}: lone high surrogate`);
      if (tc.chunkBytes >= 4) {
        const b = Buffer.byteLength(value, 'utf8');
        assert.ok(b <= tc.chunkBytes, `${tc.name}: chunk ${i - 1} bytes ${b} > ${tc.chunkBytes}`);
      }
      chunks.push(value);
    }
    const joined = joinShards(plan.header, chunks);
    assert.equal(joined.ok, true, `${tc.name}: joinShards ok`);
    assert.equal(joined.rawJson, tc.raw, `${tc.name}: lossless roundtrip`);
  }
});

test('server integration: sharded write, legacy read fallback, orphan cleanup, and kvOversized clear', async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'rp.sqlite');
  const warnings = [];

  const serverOpts = {
    configPath: join(dir, 'config.json'),
    dataPath: join(dir, 'user.json'),
    dbPath,
    assetsDir: join(dir, 'assets'),
    walOptions: {
      kvWarnBytes: 1024 * 1024,
      onWarn: (msg) => warnings.push(String(msg)),
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn: () => {},
    },
  };

  let server = createMondstadtRpgServer(serverOpts);
  try {
    let { port } = await server.start(0);
    let base = `http://127.0.0.1:${port}`;

    // 1. Seed a legacy unsharded >2MB oc_mind_graph_state (non-parts-eligible) directly in SQLite.
    const shardTargetKey = 'oc_mind_graph_state';
    const baseGraph = createDefaultOcGraph('windblume');
    const largeGraph = makeLargeOcGraph(baseGraph, 12000);
    const legacyState = {
      ...largeGraph,
      tick: 7,
    };
    const legacyRaw = JSON.stringify(legacyState);
    assert.ok(Buffer.byteLength(legacyRaw, 'utf8') > 2 * 1024 * 1024, 'legacy payload must be >2MB');

    const seedDb = new DatabaseSync(dbPath);
    try {
      seedDb.prepare(
        'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(shardTargetKey, legacyRaw);
    } finally {
      seedDb.close();
    }

    // 2. Legacy unsharded >2MB row must still be readable cleanly through server API.
    const readRes = await fetch(`${base}/api/oc-sim/state`);
    assert.equal(readRes.status, 200);
    const readJson = await readRes.json();
    assert.equal(readJson.ok, true);
    assert.equal(readJson.graph.nodes.length, 7);
    assert.equal(readJson.graph.nodes.find((n) => n.id === 'oc_jean')?.label, largeGraph.nodes[0].label);
    assert.equal(readJson.graph.tick, 7);

    // 3. Mutate state via server API so setKv rewrites oc_mind_graph_state using sharding.
    const actRes = await postJson(`${base}/api/oc-sim/propagate`, {
      sourceId: 'oc_jean',
      impulse: 12,
      apply: true,
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.json.ok, true);

    // Inspect SQLite directly: no row should exceed 1MB, and header + shard rows exist.
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    let firstShardCount = 0;
    try {
      const rows = checkDb.prepare(
        "SELECT key, value FROM rp_kv WHERE key = 'oc_mind_graph_state' OR key LIKE 'oc_mind_graph_state#shard:%'",
      ).all();
      const headerRow = rows.find((r) => r.key === shardTargetKey);
      assert.ok(headerRow, 'header row must exist');
      const header = JSON.parse(headerRow.value);
      assert.equal(isShardHeader(header), true);
      firstShardCount = header.count;
      assert.ok(firstShardCount >= 8, `expected multiple shards, got ${firstShardCount}`);

      const shardRows = rows.filter((r) => r.key.startsWith(`${shardTargetKey}#shard:`));
      assert.equal(shardRows.length, firstShardCount);

      let maxRowBytes = 0;
      for (const r of rows) {
        const b = Buffer.byteLength(r.value, 'utf8');
        if (b > maxRowBytes) maxRowBytes = b;
      }
      assert.ok(maxRowBytes < 1024 * 1024, `max rp_kv row must be <1MB, got ${maxRowBytes}`);

      // Verify exact byte-for-byte reassembly of stored shards matches full original biographies + bumped tick.
      const orderedChunks = [];
      for (let i = 0; i < header.count; i += 1) {
        orderedChunks.push(rows.find((r) => r.key === shardKeyFor(shardTargetKey, i))?.value);
      }
      const joined = joinShards(header, orderedChunks);
      assert.equal(joined.ok, true);
      const storedObj = JSON.parse(joined.rawJson);
      assert.deepEqual(
        storedObj.nodes.map((n) => ({ id: n.id, label: n.label, defense: n.defense, biography: n.biography })),
        legacyState.nodes.map((n) => ({ id: n.id, label: n.label, defense: n.defense, biography: n.biography })),
      );
      assert.equal(storedObj.tick, 8);
    } finally {
      checkDb.close();
    }

    // 4. Read back via API: must deepEqual original node biographies and bumped tick.
    const afterRes = await (await fetch(`${base}/api/oc-sim/state`)).json();
    assert.equal(afterRes.ok, true);
    assert.deepEqual(
      afterRes.graph.nodes.map((n) => ({ id: n.id, label: n.label, defense: n.defense, biography: n.biography })),
      readJson.graph.nodes.map((n) => ({ id: n.id, label: n.label, defense: n.defense, biography: n.biography })),
    );
    assert.equal(afterRes.graph.tick, 8);

    // 5. /api/health must NOT report oc_mind_graph_state in kvOversized.
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    const oversizedKeys = (health.db.kvOversized || []).map((x) => x.key);
    assert.equal(oversizedKeys.includes(shardTargetKey), false, 'sharded key must not be oversized');
    assert.ok(warnings.some((w) => w.includes(`[KV_SIZE_SHARDED] key=${shardTargetKey}`)));

    // 6. Shrink oc_mind_graph_state via direct legacy-small payload + write: orphans must be deleted.
    const shrinkDb = new DatabaseSync(dbPath);
    try {
      const smallState = {
        ...baseGraph,
        tick: 1,
        nodes: [{ ...structuredClone(baseGraph.nodes[0]), id: 'oc_jean', label: '琴', biography: [] }],
        edges: [],
      };
      // Trigger orphan cleanup by keeping old shards and writing small state via server action.
      shrinkDb.prepare(
        'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(shardTargetKey, JSON.stringify(smallState));
    } finally {
      shrinkDb.close();
    }

    const shrinkAct = await postJson(`${base}/api/oc-sim/propagate`, {
      sourceId: 'oc_jean',
      impulse: 5,
      apply: true,
    });
    assert.equal(shrinkAct.status, 200);
    assert.equal(shrinkAct.json.ok, true);

    const orphanDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cnt = orphanDb.prepare(
        "SELECT count(*) AS n FROM rp_kv WHERE key LIKE 'oc_mind_graph_state#shard:%'",
      ).get().n;
      assert.equal(Number(cnt), 0, `expected 0 orphan shards after shrink, got ${cnt}`);
    } finally {
      orphanDb.close();
    }

    // 7. Corrupt a shard in a sharded key: server must not crash and warns on read.
    const reopenDb = new DatabaseSync(dbPath);
    try {
      const hdr = JSON.stringify({
        $p1Shard: 1,
        schema: KV_SHARD_SCHEMA,
        count: 2,
        bytes: 10,
        hash: '0'.repeat(64),
      });
      reopenDb.prepare(
        'INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(shardTargetKey, hdr);
      reopenDb.prepare('DELETE FROM rp_kv WHERE key LIKE ?').run(`${shardTargetKey}#shard:%`);
      reopenDb.prepare('INSERT INTO rp_kv (key, value) VALUES (?, ?)').run(`${shardTargetKey}#shard:0`, 'bad');
    } finally {
      reopenDb.close();
    }

    const corruptRes = await fetch(`${base}/api/oc-sim/state`);
    assert.equal(corruptRes.status, 200);
    assert.ok(warnings.some((w) => w.includes(`[KV_SHARD_CORRUPT] key=${shardTargetKey}`)));
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('line widths and server ratchet stay within hard bounds', () => {
  for (const rel of ['src/core/kv_shard.mjs', 'test/p1-kv-shard.test.mjs']) {
    const lines = readFileSync(resolve(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.length <= 140, `${rel}:${idx + 1} exceeds 140 cols (${line.length})`);
    });
  }
  const serverLines = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8').split(LINE_SPLIT);
  assert.ok(serverLines.length <= 1180, `mondstadt_rpg_server.mjs exceeds 1180 lines: ${serverLines.length}`);
});
