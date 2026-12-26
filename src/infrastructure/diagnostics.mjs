// Bounded in-memory diagnostics ring. Every string is redacted and truncated before storage. Node built-ins only.
import { redactSecrets } from './security_guards.mjs';

const MAX_MESSAGE = 300;
const MAX_FIELD = 80;
const MAX_META_DEPTH = 4;
const LEVELS = ['debug', 'info', 'warn', 'error'];

// Truncate by code points so surrogate pairs are never split.
function clean(value, max) {
  const text = redactSecrets(value);
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function cleanMeta(value, depth = 0) {
  if (typeof value === 'string') return clean(value, MAX_MESSAGE);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_META_DEPTH || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => cleanMeta(v, depth + 1) ?? null);
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 30)) {
    const cv = cleanMeta(v, depth + 1);
    if (cv !== undefined) out[clean(k, MAX_FIELD)] = cv;
  }
  return out;
}

export function createDiagnostics({ maxEntries = 200 } = {}) {
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 200;
  const startedAt = Date.now();
  let seq = 0;
  let entries = [];

  function record({ level = 'info', scope = '', traceId = '', code = '', message = '', latencyMs } = {}) {
    const lv = LEVELS.includes(level) ? level : 'info';
    const entry = {
      seq: ++seq,
      ts: new Date().toISOString(),
      level: lv,
      scope: clean(scope, MAX_FIELD),
      traceId: clean(traceId, MAX_FIELD),
      code: clean(code, MAX_FIELD),
      message: clean(message, MAX_MESSAGE),
      latencyMs: Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
    };
    entries.push(entry);
    if (entries.length > cap) entries = entries.slice(entries.length - cap);
    return entry;
  }

  function list({ limit = 50, level } = {}) {
    const n = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(cap, Math.trunc(Number(limit)))) : 50;
    const rows = level ? entries.filter((e) => e.level === level) : entries;
    return rows.slice(-n).reverse().map((e) => ({ ...e }));
  }

  function counts() {
    const out = { total: entries.length, recorded: seq };
    for (const lv of LEVELS) out[lv] = entries.filter((e) => e.level === lv).length;
    return out;
  }

  function clear() {
    entries = [];
  }

  function exportBundle({ meta = {} } = {}) {
    return {
      kind: 'p1-diagnostics-bundle',
      generatedAt: new Date().toISOString(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      meta: cleanMeta(meta) ?? {},
      counts: counts(),
      entries: entries.map((e) => ({ ...e })),
    };
  }

  return { record, list, clear, counts, exportBundle };
}
