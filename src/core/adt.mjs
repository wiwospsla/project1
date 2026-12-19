import { createHash } from 'node:crypto';

export const ok = (value) => ({ tag: 'OK', value });
export const err = (code, detail = null) => ({ tag: 'ERR', code, detail });
export const skip = (reason) => ({ tag: 'SKIP', reason });
export const isOk = (r) => r !== null && typeof r === 'object' && r.tag === 'OK';
export const isErr = (r) => r !== null && typeof r === 'object' && r.tag === 'ERR';
export const isSkip = (r) => r !== null && typeof r === 'object' && r.tag === 'SKIP';

const MAX_DEPTH = 64;

export const hasOwn = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
export const getOwn = (o, k, dflt) => (hasOwn(o, k) ? o[k] : dflt);

export const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

export const isNat = (v) => Number.isSafeInteger(v) && v >= 0;

// Integer-only JSON data: null, boolean, string, safe integer, arrays, plain objects.
export const isData = (v, depth = 0) => {
  if (depth > MAX_DEPTH) return false;
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true;
  if (typeof v === 'number') return Number.isSafeInteger(v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i += 1) if (!isData(v[i], depth + 1)) return false;
    return true;
  }
  if (isPlainObject(v)) return Object.keys(v).every((k) => isData(v[k], depth + 1));
  return false;
};

export const canonicalStringify = (value, depth = 0) => {
  if (depth > 256) return '"[DEPTH]"';
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i += 1) items.push(canonicalStringify(value[i], depth + 1));
    return '[' + items.join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => typeof value[k] !== 'undefined' && typeof value[k] !== 'function');
    keys.sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k], depth + 1)).join(',') + '}';
  }
  return 'null';
};

export const sha256 = (value) => createHash('sha256').update(canonicalStringify(value), 'utf8').digest('hex');

export const deepClone = (value, depth = 0) => {
  if (depth > 256) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Array.from({ length: value.length }, (_, i) => deepClone(value[i], depth + 1));
  return Object.fromEntries(Object.keys(value).map((k) => [k, deepClone(value[k], depth + 1)]));
};

export const deepFreeze = (value, depth = 0) => {
  if (depth > 256 || value === null || typeof value !== 'object') return value;
  for (const k of Object.keys(value)) deepFreeze(value[k], depth + 1);
  return Object.freeze(value);
};
