// Security guards: asset path confinement, secret redaction, umwelt (POV) filtering. Node built-ins only.
import { resolve, sep } from 'node:path';

export function safeResolveAssetPath(baseDir, untrustedName) {
  const bad = (code) => ({ ok: false, path: null, code });
  if (typeof baseDir !== 'string' || !baseDir) return bad('bad_base');
  if (typeof untrustedName !== 'string' || !untrustedName) return bad('bad_name');
  if (untrustedName.includes('\0')) return bad('null_byte');
  if (untrustedName.includes('\\')) return bad('backslash');
  if (untrustedName.startsWith('/') || /^[a-zA-Z]:/.test(untrustedName)) return bad('absolute');
  if (untrustedName.split('/').some((p) => p === '..')) return bad('traversal');
  const base = resolve(baseDir);
  const full = resolve(base, untrustedName);
  if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) return bad('escape');
  return { ok: true, path: full, code: 'ok' };
}

const SECRET_PATTERNS = [
  [/OPENSKYDIVE_API_KEY\s*[=:]\s*["']?[^\s"',;]+["']?/g, 'OPENSKYDIVE_API_KEY=[REDACTED]'],
  [/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [REDACTED]'],
  [/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED]'],
];

export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

const idSet = (a) => new Set(Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []);

// worldDoc: { entities: [{id,...}], facts: [{id, entityId?, tick, secret?}] }
// umwelt: { perceivedIds: string[], actionableIds: string[], knowledgeCutoff: number }
// Fail closed: invalid umwelt yields an empty view. Secret facts need their own id listed in perceivedIds.
export function filterByUmwelt(worldDoc, umwelt) {
  const empty = { ok: false, entities: [], facts: [], actionableIds: [], code: 'no_umwelt' };
  if (!umwelt || typeof umwelt !== 'object' || !Array.isArray(umwelt.perceivedIds)) return empty;
  const cutoff = umwelt.knowledgeCutoff;
  if (typeof cutoff !== 'number' || !Number.isFinite(cutoff)) return { ...empty, code: 'no_cutoff' };
  if (!worldDoc || typeof worldDoc !== 'object') return { ...empty, code: 'bad_world' };
  const perceived = idSet(umwelt.perceivedIds);
  const entities = (Array.isArray(worldDoc.entities) ? worldDoc.entities : [])
    .filter((e) => e && perceived.has(e.id) && !e.secret)
    .map((e) => ({ ...e }));
  const visible = new Set(entities.map((e) => e.id));
  const facts = (Array.isArray(worldDoc.facts) ? worldDoc.facts : []).filter((f) => {
    if (!f || typeof f.tick !== 'number' || f.tick > cutoff) return false;
    if (f.secret) return perceived.has(f.id);
    return perceived.has(f.id) || visible.has(f.entityId);
  }).map((f) => ({ ...f }));
  const actionable = [...idSet(umwelt.actionableIds)].filter((id) => visible.has(id));
  return { ok: true, entities, facts, actionableIds: actionable, code: 'ok' };
}
