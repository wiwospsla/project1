// Pure zero-IO transparent sharding for oversized JSON KV entries in rp_kv.
// Only imports node:crypto; never touches filesystem or SQLite.
import { createHash } from 'node:crypto';

export const KV_SHARD_SCHEMA = 'p1.kv_shard.v1';
export const KV_SHARD_THRESHOLD_BYTES = 512 * 1024;
export const KV_SHARD_CHUNK_BYTES = 256 * 1024;

export function shardKeyPrefix(key) {
  return `${String(key)}#shard:`;
}

export function shardKeyFor(key, i) {
  return `${shardKeyPrefix(key)}${i}`;
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function utf8ByteLengthOfCodePoint(str, index) {
  const code = str.charCodeAt(index);
  if (code < 0x80) return { bytes: 1, step: 1 };
  if (code < 0x800) return { bytes: 2, step: 1 };
  if (isHighSurrogate(code) && index + 1 < str.length && isLowSurrogate(str.charCodeAt(index + 1))) {
    return { bytes: 4, step: 2 };
  }
  return { bytes: 3, step: 1 };
}

export function isShardHeader(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return parsed.$p1Shard === 1
    && Number.isSafeInteger(parsed.count) && parsed.count >= 1
    && Number.isSafeInteger(parsed.bytes) && parsed.bytes >= 0
    && typeof parsed.hash === 'string' && /^[0-9a-f]{64}$/.test(parsed.hash);
}

/**
 * Split a JSON-stringified value into UTF-8-bounded, surrogate-pair-safe shard rows
 * when it exceeds thresholdBytes.
 */
export function shardValue(rawJson, opts = {}) {
  const key = String(opts.key ?? '');
  const thresholdBytes = Number.isFinite(opts.thresholdBytes) && opts.thresholdBytes >= 0
    ? Math.trunc(opts.thresholdBytes)
    : KV_SHARD_THRESHOLD_BYTES;
  const chunkBytes = Number.isFinite(opts.chunkBytes) && opts.chunkBytes > 0
    ? Math.trunc(opts.chunkBytes)
    : KV_SHARD_CHUNK_BYTES;

  if (typeof rawJson !== 'string') {
    throw new TypeError('shardValue requires rawJson string');
  }

  const totalBytes = Buffer.byteLength(rawJson, 'utf8');
  if (totalBytes <= thresholdBytes) {
    return {
      sharded: false,
      rows: [{ key, value: rawJson }],
      header: null,
    };
  }

  const shardRows = [];
  let start = 0;
  while (start < rawJson.length) {
    // Fast jump: at most chunkBytes code units fit in chunkBytes UTF-8 bytes
    // (every UTF-16 code unit encodes to >= 1 UTF-8 byte; surrogate pairs 2 units -> 4 bytes).
    let end = Math.min(rawJson.length, start + chunkBytes);
    if (end < rawJson.length && isHighSurrogate(rawJson.charCodeAt(end - 1))
      && isLowSurrogate(rawJson.charCodeAt(end))) {
      end -= 1;
    }
    if (end <= start) {
      end = start + (isHighSurrogate(rawJson.charCodeAt(start))
        && start + 1 < rawJson.length
        && isLowSurrogate(rawJson.charCodeAt(start + 1)) ? 2 : 1);
    } else if (Buffer.byteLength(rawJson.slice(start, end), 'utf8') > chunkBytes) {
      // Binary search maximal UTF-8-bounded boundary avoiding split surrogate pairs.
      let lo = start + 1;
      let hi = end;
      let best = start;
      while (lo <= hi) {
        const rawMid = Math.floor((lo + hi) / 2);
        let mid = rawMid;
        if (mid < rawJson.length && isHighSurrogate(rawJson.charCodeAt(mid - 1))
          && isLowSurrogate(rawJson.charCodeAt(mid))) {
          mid -= 1;
        }
        if (mid <= start) {
          lo = rawMid + 1;
          continue;
        }
        if (Buffer.byteLength(rawJson.slice(start, mid), 'utf8') <= chunkBytes) {
          if (mid > best) best = mid;
          lo = rawMid + 1;
        } else {
          hi = rawMid - 1;
        }
      }
      if (best === start) {
        // Ensure forward progress if chunkBytes < single code point byte length.
        best = start + (isHighSurrogate(rawJson.charCodeAt(start))
          && start + 1 < rawJson.length
          && isLowSurrogate(rawJson.charCodeAt(start + 1)) ? 2 : 1);
      }
      end = best;
    }
    shardRows.push({
      key: shardKeyFor(key, shardRows.length),
      value: rawJson.slice(start, end),
    });
    start = end;
  }
  if (shardRows.length === 0) {
    shardRows.push({ key: shardKeyFor(key, 0), value: '' });
  }

  const header = {
    $p1Shard: 1,
    schema: KV_SHARD_SCHEMA,
    count: shardRows.length,
    bytes: totalBytes,
    hash: sha256Hex(rawJson),
  };

  return {
    sharded: true,
    header,
    rows: [{ key, value: JSON.stringify(header) }, ...shardRows],
  };
}

/**
 * Reassemble shard strings and verify exact byte length and SHA-256 hash.
 */
export function joinShards(header, chunks) {
  if (!isShardHeader(header) || !Array.isArray(chunks) || chunks.length !== header.count) {
    return { ok: false, code: 'KV_SHARD_CORRUPT' };
  }
  for (let i = 0; i < chunks.length; i += 1) {
    if (typeof chunks[i] !== 'string') {
      return { ok: false, code: 'KV_SHARD_CORRUPT' };
    }
  }
  const rawJson = chunks.join('');
  const actualBytes = Buffer.byteLength(rawJson, 'utf8');
  if (actualBytes !== header.bytes) {
    return { ok: false, code: 'KV_SHARD_CORRUPT' };
  }
  if (sha256Hex(rawJson) !== header.hash) {
    return { ok: false, code: 'KV_SHARD_CORRUPT' };
  }
  return { ok: true, rawJson };
}
