// Pure zero-IO planner and rewriter for oversized legacy rp_kv rows using kv_shard.mjs.
// Only imports relative modules and node:crypto. Max 140 cols.
import { createHash } from 'node:crypto';
import {
  KV_SHARD_CHUNK_BYTES,
  KV_SHARD_THRESHOLD_BYTES,
  isShardHeader,
  joinShards,
  shardKeyFor,
  shardValue,
} from './kv_shard.mjs';

export const KV_COMPACT_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';

const SHARD_KEY_RE = /^(.+)#shard:(\d+)$/;

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function tryParseShardHeader(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('"$p1Shard"')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isShardHeader(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isShardChunkKey(key) {
  return SHARD_KEY_RE.test(String(key || ''));
}

function estimateChunkCount(byteLength, chunkBytes) {
  if (byteLength <= 0) return 1;
  return Math.max(1, Math.ceil(byteLength / chunkBytes));
}

/**
 * Read-only scan of rp_kv-like rows to find oversized non-sharded rows eligible for sharding.
 * Never mutates input rows.
 */
export function planBigRowRewrite(rows, opts = {}) {
  if (!Array.isArray(rows)) {
    return { ok: false, code: 'INVALID_ROWS', error: 'rows 必须是数组。' };
  }
  const threshold = Number.isFinite(opts.threshold) && opts.threshold >= 0
    ? Math.trunc(opts.threshold)
    : KV_SHARD_THRESHOLD_BYTES;
  const chunkBytes = Number.isFinite(opts.chunkBytes) && opts.chunkBytes > 0
    ? Math.trunc(opts.chunkBytes)
    : KV_SHARD_CHUNK_BYTES;

  const candidates = [];
  const skippedShardRows = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = String(row.key ?? '');
    const value = typeof row.value === 'string' ? row.value : '';
    if (!key) continue;

    if (isShardChunkKey(key)) {
      skippedShardRows.push({ key, reason: 'shard_chunk' });
      continue;
    }
    if (tryParseShardHeader(value)) {
      skippedShardRows.push({ key, reason: 'shard_header' });
      continue;
    }

    const bytes = Buffer.byteLength(value, 'utf8');
    if (bytes > threshold) {
      candidates.push({
        key,
        bytes,
        chunkCount: estimateChunkCount(bytes, chunkBytes),
      });
    }
  }

  candidates.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  skippedShardRows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const digest = sha256Hex(JSON.stringify({ threshold, chunkBytes, candidates }));
  const planId = `kvc_${digest.slice(0, 20)}`;

  return {
    ok: true,
    planId,
    threshold,
    chunkBytes,
    candidates,
    skippedShardRows,
  };
}

/**
 * Rewrite only the candidate legacy big rows into header + key#shard:i rows using kv_shard.shardValue.
 * Already-sharded rows and all non-candidate rows are preserved verbatim.
 */
export function applyBigRowRewrite(rows, plan, opts = {}) {
  if (!Array.isArray(rows)) {
    return { ok: false, code: 'INVALID_ROWS', error: 'rows 必须是数组。' };
  }
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.candidates)) {
    return { ok: false, code: 'INVALID_PLAN', error: '缺少有效的压缩计划 plan。' };
  }

  const thresholdBytes = Number.isFinite(plan.threshold) && plan.threshold >= 0
    ? Math.trunc(plan.threshold)
    : KV_SHARD_THRESHOLD_BYTES;
  const chunkBytes = Number.isFinite(plan.chunkBytes) && plan.chunkBytes > 0
    ? Math.trunc(plan.chunkBytes)
    : KV_SHARD_CHUNK_BYTES;

  const candidateKeys = new Set(plan.candidates.map((c) => String(c?.key ?? '')).filter(Boolean));
  const nextRows = [];
  const rewritten = [];
  const skippedShardRows = Array.isArray(plan.skippedShardRows)
    ? plan.skippedShardRows.map((s) => ({ ...s }))
    : [];
  const skippedSeen = new Set(skippedShardRows.map((s) => s.key));

  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      nextRows.push(row);
      continue;
    }
    const key = String(row.key ?? '');
    const value = row.value;

    if (!candidateKeys.has(key)) {
      nextRows.push({ key: row.key, value: row.value });
      continue;
    }

    if (isShardChunkKey(key)) {
      if (!skippedSeen.has(key)) {
        skippedShardRows.push({ key, reason: 'shard_chunk' });
        skippedSeen.add(key);
      }
      nextRows.push({ key: row.key, value: row.value });
      continue;
    }

    if (tryParseShardHeader(value)) {
      if (!skippedSeen.has(key)) {
        skippedShardRows.push({ key, reason: 'shard_header' });
        skippedSeen.add(key);
      }
      nextRows.push({ key: row.key, value: row.value });
      continue;
    }

    if (typeof value !== 'string') {
      nextRows.push({ key: row.key, value: row.value });
      continue;
    }

    const result = shardValue(value, { key, thresholdBytes, chunkBytes });
    if (!result.sharded) {
      nextRows.push({ key: row.key, value: row.value });
      continue;
    }
    for (const part of result.rows) {
      nextRows.push({ key: part.key, value: part.value });
    }
    rewritten.push({
      key,
      bytes: result.header.bytes,
      chunkCount: result.header.count,
      hash: result.header.hash,
    });
  }

  const commandId = typeof opts.commandId === 'string' && opts.commandId.trim()
    ? opts.commandId.trim()
    : `cmd_${String(plan.planId || 'compact')}`;

  const receipt = {
    schema: KV_COMPACT_RECEIPT_SCHEMA,
    action: 'kv_compact',
    commandId,
    planId: String(plan.planId || ''),
    thresholdBytes,
    chunkBytes,
    rewrittenCount: rewritten.length,
    rewrittenKeys: rewritten.map((r) => r.key),
    skippedShardCount: skippedShardRows.length,
    totalShardedBytes: rewritten.reduce((sum, r) => sum + r.bytes, 0),
  };

  return {
    ok: true,
    rows: nextRows,
    rewritten,
    skippedShardRows,
    receipt,
  };
}

/**
 * Read a row's logical string value transparently across unsharded and sharded rows.
 * Uses kv_shard.joinShards to verify exact byte length and SHA-256 integrity.
 */
export function readRowValue(rows, key) {
  if (!Array.isArray(rows)) return null;
  const targetKey = String(key ?? '');
  const byKey = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    byKey.set(String(row.key ?? ''), row.value);
  }
  if (!byKey.has(targetKey)) return null;
  const raw = byKey.get(targetKey);
  if (typeof raw !== 'string') return raw;

  const header = tryParseShardHeader(raw);
  if (!header) return raw;

  const chunks = [];
  for (let i = 0; i < header.count; i += 1) {
    const ck = shardKeyFor(targetKey, i);
    if (!byKey.has(ck)) return null;
    chunks.push(byKey.get(ck));
  }
  const joined = joinShards(header, chunks);
  return joined.ok ? joined.rawJson : null;
}
