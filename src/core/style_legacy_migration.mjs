// Pure legacy migration helpers projecting free-form preference dimensions onto builtin
// style pack parameters without writeback, and normalizing preference schema versions.
// Zero IO, zero wall-clock, zero randomness, strict downward DAG module. Max 140 cols.
import { DEFAULT_DIMENSIONS } from './author_preference.mjs';
import {
  findBuiltinStylePack,
  legacyStyleToPack,
  readLegacyStoryStylePreset,
} from './style_builtin_packs.mjs';

export const LEGACY_FREE_UNMAPPED_REASON = 'legacy_free_unmapped';
export const VERSION_UNSUPPORTED_CODE = 'VERSION_UNSUPPORTED';
export const BUILTIN_DIMENSIONS_PACK_ID = 'builtin.narrative.dimensions';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SEMVER_V1_RE = /^(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function cloneValuePreserve(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function buildBuiltinDimensionParamMap() {
  const pack = findBuiltinStylePack(BUILTIN_DIMENSIONS_PACK_ID);
  const map = new Map();
  if (pack && Array.isArray(pack.params)) {
    for (const p of pack.params) {
      if (p && typeof p.id === 'string') {
        map.set(p.id, { packId: pack.id, paramId: p.id, options: Array.isArray(p.options) ? p.options : [] });
      }
    }
  }
  return map;
}

function buildDimensionLookup(prefStore, defaultParamMap) {
  const byId = new Map();
  for (const def of DEFAULT_DIMENSIONS) {
    const paramMeta = defaultParamMap.get(def.id);
    byId.set(def.id, {
      id: def.id,
      label: def.label,
      kind: def.kind,
      options: Array.isArray(def.options) ? def.options : [],
      builtin: true,
      packId: paramMeta?.packId || BUILTIN_DIMENSIONS_PACK_ID,
      paramId: paramMeta?.paramId || def.id,
    });
  }
  if (isPlainObject(prefStore) && Array.isArray(prefStore.dimensions)) {
    for (const dim of prefStore.dimensions) {
      if (!isPlainObject(dim) || typeof dim.id !== 'string' || !dim.id || FORBIDDEN_KEYS.has(dim.id)) continue;
      const paramMeta = defaultParamMap.get(dim.id);
      const isBuiltinDefault = DEFAULT_DIMENSIONS.some((d) => d.id === dim.id);
      const options = Array.isArray(dim.options) ? dim.options : [];
      byId.set(dim.id, {
        id: dim.id,
        label: typeof dim.label === 'string' && dim.label ? dim.label : dim.id,
        kind: dim.kind === 'enum' ? 'enum' : 'free',
        options,
        builtin: isBuiltinDefault || dim.builtin === true,
        packId: paramMeta?.packId || null,
        paramId: paramMeta?.paramId || null,
      });
    }
  }
  return byId;
}

function resolveRawEntryValue(rawEntry) {
  if (isPlainObject(rawEntry)) {
    return {
      value: rawEntry.value,
      source: typeof rawEntry.source === 'string' ? rawEntry.source : undefined,
      seq: rawEntry.seq,
      turn: rawEntry.turn,
      active: rawEntry.active !== false,
    };
  }
  return {
    value: rawEntry,
    source: undefined,
    seq: undefined,
    turn: undefined,
    active: true,
  };
}

function buildMappedStyleEntry(scopeId, dimensionId, value) {
  const pack = legacyStyleToPack(value);
  if (!pack) return null;
  return {
    scopeId,
    dimensionId,
    packId: pack.id,
    paramId: 'style',
    value,
  };
}

function buildLegacyPresetProjection(preset, legacyStoryStyle) {
  if (legacyStoryStyle === undefined || legacyStoryStyle === null) return null;
  if (!isPlainObject(legacyStoryStyle)) return null;
  return readLegacyStoryStylePreset(legacyStoryStyle, preset || 'windblume');
}

function isStrictOptionMatch(options, value) {
  if (!Array.isArray(options) || options.length === 0) return false;
  if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) return false;
  for (let i = 0; i < options.length; i += 1) {
    if (options[i] === value) return true;
  }
  return false;
}

/**
 * Purely project legacy preference store free dimensions onto builtin style pack parameters.
 * Does not mutate inputs and does not return any writeback payload for author_preferences_v1
 * or story_style:<scope>. Unmapped values are preserved verbatim with reason 'legacy_free_unmapped'.
 */
export function projectLegacyFreeDimensions(prefStore, { preset = 'windblume', legacyStoryStyle = null } = {}) {
  const mapped = [];
  const unmapped = [];
  const legacyPreset = buildLegacyPresetProjection(preset, legacyStoryStyle);

  const defaultParamMap = buildBuiltinDimensionParamMap();
  const dimLookup = buildDimensionLookup(prefStore, defaultParamMap);
  const scopes = isPlainObject(prefStore) && isPlainObject(prefStore.scopes) ? prefStore.scopes : {};

  for (const scopeKey of Object.keys(scopes)) {
    if (FORBIDDEN_KEYS.has(scopeKey)) continue;
    const scope = scopes[scopeKey];
    if (!isPlainObject(scope)) continue;
    const scopeId = typeof scope.scopeId === 'string' && scope.scopeId ? scope.scopeId : scopeKey;
    const scopeType = typeof scope.scopeType === 'string' ? scope.scopeType : undefined;
    const scopeRef = typeof scope.scopeRef === 'string' ? scope.scopeRef : undefined;
    const values = isPlainObject(scope.values) ? scope.values : {};

    for (const dimId of Object.keys(values)) {
      if (FORBIDDEN_KEYS.has(dimId)) continue;
      const rawEntry = values[dimId];
      if (rawEntry === undefined || rawEntry === null) continue;
      const meta = resolveRawEntryValue(rawEntry);
      if (!meta.active) continue;

      const dim = dimLookup.get(dimId) || {
        id: dimId,
        label: dimId,
        kind: 'free',
        options: [],
        builtin: false,
        packId: null,
        paramId: null,
      };
      const value = cloneValuePreserve(meta.value);

      if (dim.kind === 'enum' && dimId === 'style') {
        if (isStrictOptionMatch(dim.options, meta.value) && meta.value !== 'auto') {
          const entry = buildMappedStyleEntry(scopeId, dimId, meta.value);
          if (entry) {
            mapped.push(entry);
            continue;
          }
        }
        if (meta.value === 'auto') continue;
        unmapped.push({
          scopeId,
          ...(scopeType !== undefined ? { scopeType } : {}),
          ...(scopeRef !== undefined ? { scopeRef } : {}),
          dimensionId: dimId,
          label: dim.label,
          value,
          ...(meta.source !== undefined ? { source: meta.source } : {}),
          ...(meta.seq !== undefined ? { seq: meta.seq } : {}),
          ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
          reason: LEGACY_FREE_UNMAPPED_REASON,
        });
        continue;
      }

      if (dim.kind !== 'free') continue;

      const hasTargetParam = Boolean(dim.packId && dim.paramId);
      if (hasTargetParam && isStrictOptionMatch(dim.options, meta.value)) {
        mapped.push({
          scopeId,
          dimensionId: dimId,
          packId: dim.packId,
          paramId: dim.paramId,
          value,
        });
      } else {
        unmapped.push({
          scopeId,
          ...(scopeType !== undefined ? { scopeType } : {}),
          ...(scopeRef !== undefined ? { scopeRef } : {}),
          dimensionId: dimId,
          label: dim.label,
          value,
          ...(meta.source !== undefined ? { source: meta.source } : {}),
          ...(meta.seq !== undefined ? { seq: meta.seq } : {}),
          ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
          reason: LEGACY_FREE_UNMAPPED_REASON,
        });
      }
    }
  }

  return {
    mapped,
    unmapped,
    legacyPreset,
  };
}

/**
 * Normalize legacy preference schema version to integer v1 when compatible.
 * '1.0.0' -> 1, integer 1 -> 1; everything else -> { ok: false, code: 'VERSION_UNSUPPORTED' }.
 */
export function normalizePreferenceSchemaVersion(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v === 1) {
    return 1;
  }
  if (typeof v === 'string') {
    const match = SEMVER_V1_RE.exec(v.trim());
    if (match && match[1] === '1' && v.trim() === '1.0.0') {
      return 1;
    }
  }
  return { ok: false, code: VERSION_UNSUPPORTED_CODE };
}
