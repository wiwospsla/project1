// Pure single-authority style selection store for P1 style plugins.
// Implements resolve -> plan -> apply with CAS concurrency control, idempotent
// hashing, append-only history/rollback, pack diffing, referential integrity,
// and MAX_* size limits via an injected storage adapter.
// Zero file I/O, zero database I/O, zero wall-clock, zero randomness.
import { PREF_PRECEDENCE } from './author_preference.mjs';
import { compileStyleEffect } from './style_compiler.mjs';
import {
  STYLE_LIMITS,
  STYLE_SCHEMA_VERSION,
  STYLE_SELECTION_SCHEMA,
  canonicalJson,
  hashStyleSelection,
  sha256Hex,
  validateStyleSelection,
} from './style_pack_schema.mjs';

export const STYLE_KV_KEY = 'style_selection_v1';
export const STYLE_RECEIPT_DOMAIN = 'style-selection-receipt-v1';

export const MAX_SELECTION_BYTES = 64 * 1024;
export const MAX_PACKS_PER_SELECTION = STYLE_LIMITS.MAX_PACKS;
export const MAX_HISTORY_ENTRIES = STYLE_LIMITS.MAX_HISTORY;
export const MAX_SCOPE_ID_LEN = 160;
export const MAX_PROJECT_ID_LEN = 96;
export const MAX_REASON_LEN = 240;
export const MAX_PARAMS_PER_PACK = STYLE_LIMITS.MAX_PARAMS;
export const MAX_PARAM_STR_LEN = 256;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UTF8_ENCODER = new TextEncoder();

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const byteLengthUtf8 = (str) => UTF8_ENCODER.encode(str).byteLength;

function cloneDeep(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

function makePackRef(packId, packVersion) {
  return `${packId}@${packVersion}`;
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function normalizeScope(scope, fallbackProjectId = 'default') {
  if (typeof scope === 'string') {
    const scopeId = scope.trim() || 'default';
    return {
      projectId: String(fallbackProjectId || 'default').trim() || 'default',
      scopeId,
      scopeType: scopeId.includes(':') ? scopeId.split(':')[0] : 'project',
      layers: null,
    };
  }
  if (isPlainObject(scope)) {
    const projectId = isNonEmptyStr(scope.projectId)
      ? scope.projectId.trim()
      : (isNonEmptyStr(fallbackProjectId) ? fallbackProjectId.trim() : 'default');
    let scopeId = isNonEmptyStr(scope.scopeId) ? scope.scopeId.trim() : '';
    if (!scopeId && isNonEmptyStr(scope.scopeType)) {
      const ref = isNonEmptyStr(scope.scopeRef) ? scope.scopeRef.trim() : projectId;
      scopeId = `${scope.scopeType.trim()}:${ref}`;
    }
    if (!scopeId) scopeId = `project:${projectId}`;
    const scopeType = isNonEmptyStr(scope.scopeType) ? scope.scopeType.trim() : 'project';
    const layers = isPlainObject(scope.layers) ? scope.layers : null;
    return { projectId, scopeId, scopeType, layers };
  }
  const projectId = String(fallbackProjectId || 'default').trim() || 'default';
  return { projectId, scopeId: `project:${projectId}`, scopeType: 'project', layers: null };
}

export function buildStyleStorageKey(projectId, scopeId) {
  const proj = isNonEmptyStr(projectId) ? projectId.trim() : 'default';
  const scope = isNonEmptyStr(scopeId) ? scopeId.trim() : `project:${proj}`;
  return `${STYLE_KV_KEY}:${proj}:${scope}`;
}

function validateScopeBounds(scope) {
  if (!isNonEmptyStr(scope.projectId) || scope.projectId.length > MAX_PROJECT_ID_LEN) {
    return fail('STYLE_SCOPE_INVALID', 'projectId is empty or exceeds MAX_PROJECT_ID_LEN', {
      max: MAX_PROJECT_ID_LEN,
      length: typeof scope.projectId === 'string' ? scope.projectId.length : 0,
    });
  }
  if (!isNonEmptyStr(scope.scopeId) || scope.scopeId.length > MAX_SCOPE_ID_LEN) {
    return fail('STYLE_SCOPE_INVALID', 'scopeId is empty or exceeds MAX_SCOPE_ID_LEN', {
      max: MAX_SCOPE_ID_LEN,
      length: typeof scope.scopeId === 'string' ? scope.scopeId.length : 0,
    });
  }
  return { ok: true };
}

function normalizeCatalog(catalog) {
  const byRef = new Map();
  const list = [];
  if (!catalog) return { byRef, list, enforced: false };

  const addPack = (pack) => {
    if (!isPlainObject(pack)) return;
    const id = isNonEmptyStr(pack.id)
      ? pack.id.trim()
      : (isNonEmptyStr(pack.packId) ? pack.packId.trim() : '');
    const version = isNonEmptyStr(pack.packVersion) ? pack.packVersion.trim() : '';
    if (!id || !version) return;
    const ref = makePackRef(id, version);
    if (!byRef.has(ref)) {
      byRef.set(ref, pack);
      list.push(pack);
    }
  };

  if (catalog instanceof Map) {
    for (const val of catalog.values()) addPack(val);
    return { byRef, list, enforced: true };
  }
  if (Array.isArray(catalog)) {
    for (const pack of catalog) addPack(pack);
    return { byRef, list, enforced: true };
  }
  if (isPlainObject(catalog)) {
    for (const val of Object.values(catalog)) addPack(val);
    return { byRef, list, enforced: true };
  }
  return { byRef, list, enforced: false };
}

function normalizePackEntry(raw, index) {
  if (!isPlainObject(raw)) {
    return fail('STYLE_SELECTION_PACK_ENTRY_INVALID', `packs[${index}] must be a plain object`, { index });
  }
  let packId = isNonEmptyStr(raw.packId) ? raw.packId.trim() : '';
  let packVersion = isNonEmptyStr(raw.packVersion) ? raw.packVersion.trim() : '';
  if (!packId && isNonEmptyStr(raw.id)) packId = raw.id.trim();
  if (raw.ref !== undefined) {
    if (!isNonEmptyStr(raw.ref)) {
      return fail('STYLE_SELECTION_PACK_REF_INVALID', `packs[${index}].ref is invalid`, { index });
    }
    const at = raw.ref.lastIndexOf('@');
    if (at <= 0 || at === raw.ref.length - 1) {
      return fail('STYLE_SELECTION_PACK_REF_INVALID', `packs[${index}].ref must be packId@packVersion`, { index });
    }
    const refId = raw.ref.slice(0, at).trim();
    const refVer = raw.ref.slice(at + 1).trim();
    if (packId && packId !== refId) {
      return fail('STYLE_SELECTION_PACK_REF_MISMATCH', `packs[${index}].ref packId mismatch`, { index });
    }
    if (packVersion && packVersion !== refVer) {
      return fail('STYLE_SELECTION_PACK_REF_MISMATCH', `packs[${index}].ref packVersion mismatch`, { index });
    }
    packId = refId;
    packVersion = refVer;
  }
  if (!packId) {
    return fail('STYLE_PACK_ID_INVALID', `packs[${index}].packId is required`, { index });
  }
  if (!packVersion) {
    return fail('STYLE_PACK_VERSION_INVALID', `packs[${index}].packVersion is required`, { index, packId });
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    return fail('STYLE_SELECTION_PACK_ENABLED_INVALID', `packs[${index}].enabled must be boolean`, { index, packId });
  }
  const params = {};
  if (raw.params !== undefined) {
    if (!isPlainObject(raw.params)) {
      return fail('STYLE_SELECTION_PARAMS_INVALID', `packs[${index}].params must be a plain object`, { index, packId });
    }
    const keys = Object.keys(raw.params).sort();
    if (keys.length > MAX_PARAMS_PER_PACK) {
      return fail('STYLE_PARAMS_OVERFLOW', `packs[${index}].params exceeds MAX_PARAMS_PER_PACK`, {
        index,
        packId,
        count: keys.length,
        max: MAX_PARAMS_PER_PACK,
      });
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
        return fail('STYLE_PARAM_KEY_INVALID', `Forbidden parameter key: ${key}`, { index, packId, key });
      }
      const val = raw.params[key];
      if (typeof val === 'string') {
        if (val.length > MAX_PARAM_STR_LEN) {
          return fail('STYLE_PARAM_VALUE_TOO_LARGE', `Parameter ${key} exceeds MAX_PARAM_STR_LEN`, {
            index,
            packId,
            key,
            length: val.length,
            max: MAX_PARAM_STR_LEN,
          });
        }
      } else if (typeof val !== 'boolean' && !isFiniteNum(val)) {
        return fail('STYLE_SELECTION_PARAM_VALUE_INVALID', `Invalid parameter value for ${key}`, {
          index,
          packId,
          key,
        });
      }
      params[key] = val;
    }
  }
  return {
    ok: true,
    entry: {
      packId,
      packVersion,
      enabled,
      params,
    },
  };
}

function normalizePacksList(rawPacks) {
  if (!Array.isArray(rawPacks)) {
    return fail('STYLE_SELECTION_PACKS_INVALID', 'packs must be an array');
  }
  if (rawPacks.length > MAX_PACKS_PER_SELECTION) {
    return fail('STYLE_SELECTION_PACKS_OVERFLOW', 'packs exceeds MAX_PACKS_PER_SELECTION', {
      count: rawPacks.length,
      max: MAX_PACKS_PER_SELECTION,
    });
  }
  const byId = new Map();
  for (let i = 0; i < rawPacks.length; i += 1) {
    const res = normalizePackEntry(rawPacks[i], i);
    if (!res.ok) return res;
    byId.set(res.entry.packId, res.entry);
  }
  const normalized = Array.from(byId.values()).sort((a, b) => a.packId.localeCompare(b.packId));
  return { ok: true, packs: normalized };
}

function mergeLayeredPacks(layers) {
  const merged = new Map();
  const resolvedFrom = [];
  for (let i = PREF_PRECEDENCE.length - 1; i >= 0; i -= 1) {
    const layerName = PREF_PRECEDENCE[i];
    const layerPacks = layers[layerName];
    if (!Array.isArray(layerPacks) || layerPacks.length === 0) continue;
    const normRes = normalizePacksList(layerPacks);
    if (!normRes.ok) return normRes;
    resolvedFrom.push(layerName);
    for (const entry of normRes.packs) {
      merged.set(entry.packId, entry);
    }
  }
  const packs = Array.from(merged.values()).sort((a, b) => a.packId.localeCompare(b.packId));
  if (packs.length > MAX_PACKS_PER_SELECTION) {
    return fail('STYLE_SELECTION_PACKS_OVERFLOW', 'merged packs exceed MAX_PACKS_PER_SELECTION', {
      count: packs.length,
      max: MAX_PACKS_PER_SELECTION,
    });
  }
  return { ok: true, packs, resolvedFrom: resolvedFrom.reverse() };
}

function checkReferentialIntegrity(packs, catalogInfo) {
  if (!catalogInfo.enforced) return { ok: true };
  const missing = [];
  for (const entry of packs) {
    const ref = makePackRef(entry.packId, entry.packVersion);
    if (!catalogInfo.byRef.has(ref)) {
      missing.push(ref);
    }
  }
  if (missing.length > 0) {
    return fail(
      'STYLE_PACK_MISSING',
      `Referenced style pack(s) not found: ${missing.join(', ')}`,
      { missing },
    );
  }
  return { ok: true };
}

function selectPacksForCompile(packs, catalogInfo) {
  if (!catalogInfo.enforced) return [];
  const selected = [];
  for (const entry of packs) {
    const ref = makePackRef(entry.packId, entry.packVersion);
    const pack = catalogInfo.byRef.get(ref);
    if (pack) selected.push(pack);
  }
  return selected;
}

function buildSelectionObject({ rev, projectId, scopeId, packs, history }) {
  const base = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    rev,
    projectId,
    scopeId,
    packs: cloneDeep(packs),
    history: cloneDeep(history),
  };
  return {
    ...base,
    selectionHash: hashStyleSelection(base),
  };
}

function computeReceiptId(storageKey, rev, selectionHash, previousHash) {
  return sha256Hex({
    domain: STYLE_RECEIPT_DOMAIN,
    storageKey,
    rev,
    selectionHash,
    previousHash: previousHash || null,
  });
}

function checkSelectionByteSize(selection) {
  const sizeBytes = byteLengthUtf8(canonicalJson(selection));
  if (sizeBytes > MAX_SELECTION_BYTES) {
    return fail('STYLE_SELECTION_TOO_LARGE', 'Selection payload exceeds MAX_SELECTION_BYTES', {
      sizeBytes,
      maxBytes: MAX_SELECTION_BYTES,
    });
  }
  return { ok: true, sizeBytes };
}

function normalizeReason(reason) {
  if (reason === undefined || reason === null) return { ok: true, reason: '' };
  if (typeof reason !== 'string') {
    return fail('STYLE_REASON_INVALID', 'reason must be a string');
  }
  const trimmed = reason.trim();
  if (trimmed.length > MAX_REASON_LEN) {
    return fail('STYLE_REASON_TOO_LARGE', 'reason exceeds MAX_REASON_LEN', {
      length: trimmed.length,
      max: MAX_REASON_LEN,
    });
  }
  return { ok: true, reason: trimmed };
}

function extractPacksArray(selectionOrPacks) {
  if (!selectionOrPacks) return [];
  if (Array.isArray(selectionOrPacks)) return selectionOrPacks;
  if (isPlainObject(selectionOrPacks) && Array.isArray(selectionOrPacks.packs)) {
    return selectionOrPacks.packs;
  }
  return [];
}

function indexPacksForDiff(rawPacks) {
  const map = new Map();
  for (const item of rawPacks) {
    if (!isPlainObject(item)) continue;
    const packId = isNonEmptyStr(item.packId)
      ? item.packId.trim()
      : (isNonEmptyStr(item.id) ? item.id.trim() : '');
    if (!packId) continue;
    map.set(packId, {
      packId,
      packVersion: isNonEmptyStr(item.packVersion) ? item.packVersion.trim() : '',
      enabled: item.enabled === undefined ? true : Boolean(item.enabled),
      params: isPlainObject(item.params) ? cloneDeep(item.params) : {},
    });
  }
  return map;
}

export function diffStyleSelections(oldSelection, newSelection) {
  const oldMap = indexPacksForDiff(extractPacksArray(oldSelection));
  const newMap = indexPacksForDiff(extractPacksArray(newSelection));
  const allIds = Array.from(new Set([...oldMap.keys(), ...newMap.keys()])).sort((a, b) => (
    a.localeCompare(b)
  ));
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const packId of allIds) {
    const before = oldMap.get(packId);
    const after = newMap.get(packId);
    if (!before && after) {
      added.push(cloneDeep(after));
    } else if (before && !after) {
      removed.push(cloneDeep(before));
    } else if (before && after) {
      const fields = [];
      if (before.packVersion !== after.packVersion) fields.push('packVersion');
      if (before.enabled !== after.enabled) fields.push('enabled');
      if (canonicalJson(before.params) !== canonicalJson(after.params)) fields.push('params');
      if (fields.length > 0) {
        changed.push({
          packId,
          fields,
          before: cloneDeep(before),
          after: cloneDeep(after),
        });
      } else {
        unchanged.push(cloneDeep(after));
      }
    }
  }

  return {
    added,
    removed,
    changed,
    unchanged,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0,
  };
}

export function resolveStyleSelection(scope, packs, opts = {}) {
  const normalizedScope = normalizeScope(scope, opts.projectId);
  const scopeCheck = validateScopeBounds(normalizedScope);
  if (!scopeCheck.ok) return scopeCheck;

  const catalogInfo = normalizeCatalog(opts.catalog);
  let resolvedPacks = [];
  let resolvedFrom = [normalizedScope.scopeType];

  if (normalizedScope.layers) {
    const layerRes = mergeLayeredPacks(normalizedScope.layers);
    if (!layerRes.ok) return layerRes;
    resolvedPacks = layerRes.packs;
    resolvedFrom = layerRes.resolvedFrom;
  } else {
    const listRes = normalizePacksList(packs === undefined ? [] : packs);
    if (!listRes.ok) return listRes;
    resolvedPacks = listRes.packs;
  }

  const refCheck = checkReferentialIntegrity(resolvedPacks, catalogInfo);
  if (!refCheck.ok) return refCheck;

  const storageKey = buildStyleStorageKey(normalizedScope.projectId, normalizedScope.scopeId);
  const hashTarget = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    projectId: normalizedScope.projectId,
    scopeId: normalizedScope.scopeId,
    packs: resolvedPacks,
  };
  const selectionHash = hashStyleSelection(hashTarget);

  return {
    ok: true,
    projectId: normalizedScope.projectId,
    scopeId: normalizedScope.scopeId,
    scopeType: normalizedScope.scopeType,
    storageKey,
    resolvedFrom,
    precedence: PREF_PRECEDENCE,
    packs: cloneDeep(resolvedPacks),
    selectionHash,
  };
}

export function planStyleApply(input = {}) {
  const {
    current = null,
    scope,
    packs,
    catalog,
    expectedRev,
    reason,
    context = {},
    checkInert = false,
  } = input;

  const reasonRes = normalizeReason(reason);
  if (!reasonRes.ok) return reasonRes;

  if (current !== null && current !== undefined) {
    const currentCheck = validateStyleSelection(current, { verifyHash: true });
    if (!currentCheck.ok) {
      return fail(currentCheck.code, 'Current stored style selection is invalid', {
        details: currentCheck.details,
      });
    }
  }

  const currentDoc = isPlainObject(current) ? current : null;
  const currentRev = currentDoc ? currentDoc.rev : 0;
  const currentHash = currentDoc ? currentDoc.selectionHash : null;

  if (expectedRev !== undefined) {
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      return fail('STYLE_EXPECTED_REV_INVALID', 'expectedRev must be a non-negative integer', {
        expectedRev,
      });
    }
    if (expectedRev !== currentRev) {
      return fail('STYLE_REV_CONFLICT', 'Style selection revision conflict', {
        expectedRev,
        actualRev: currentRev,
        currentHash,
      });
    }
  }

  const resolveOpts = {
    projectId: currentDoc ? currentDoc.projectId : undefined,
    catalog,
  };
  const resolved = resolveStyleSelection(scope, packs, resolveOpts);
  if (!resolved.ok) return resolved;

  const candidateBase = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    projectId: resolved.projectId,
    scopeId: resolved.scopeId,
    packs: resolved.packs,
  };
  const selectionHash = hashStyleSelection(candidateBase);
  const idempotent = currentDoc !== null && currentDoc.selectionHash === selectionHash;
  const nextRev = idempotent ? currentRev : currentRev + 1;
  const diff = diffStyleSelections(currentDoc, candidateBase);

  const prevHistory = currentDoc ? cloneDeep(currentDoc.history) : [];
  const nextHistory = idempotent
    ? prevHistory
    : [
      ...prevHistory,
      {
        rev: nextRev,
        selectionHash,
        prevRev: currentDoc ? currentRev : null,
        prevHash: currentHash,
        op: 'apply',
        reason: reasonRes.reason,
        packs: cloneDeep(resolved.packs),
      },
    ];

  if (nextHistory.length > MAX_HISTORY_ENTRIES) {
    return fail('STYLE_HISTORY_OVERFLOW', 'history exceeds MAX_HISTORY_ENTRIES', {
      count: nextHistory.length,
      max: MAX_HISTORY_ENTRIES,
    });
  }

  const candidateSelection = buildSelectionObject({
    rev: nextRev,
    projectId: resolved.projectId,
    scopeId: resolved.scopeId,
    packs: resolved.packs,
    history: nextHistory,
  });

  const schemaCheck = validateStyleSelection(candidateSelection, {
    verifyHash: true,
    previousSelection: currentDoc || undefined,
  });
  if (!schemaCheck.ok) {
    return fail(schemaCheck.code, 'Candidate style selection failed validation', {
      details: schemaCheck.details,
    });
  }

  const sizeCheck = checkSelectionByteSize(candidateSelection);
  if (!sizeCheck.ok) return sizeCheck;

  let effect = null;
  const catalogInfo = normalizeCatalog(catalog);
  if (catalogInfo.enforced) {
    const selectedPacks = selectPacksForCompile(resolved.packs, catalogInfo);
    const compiled = compileStyleEffect(candidateSelection, selectedPacks, {
      ...context,
      checkInert,
    });
    if (!compiled.ok) return compiled;
    effect = compiled;
  }

  return {
    ok: true,
    persisted: false,
    dryRun: true,
    idempotent,
    storageKey: resolved.storageKey,
    projectId: resolved.projectId,
    scopeId: resolved.scopeId,
    currentRev,
    nextRev,
    currentHash,
    selectionHash,
    sizeBytes: sizeCheck.sizeBytes,
    diff,
    effect,
    candidateSelection,
  };
}

function adapterRead(adapter, key) {
  if (typeof adapter.read === 'function') return adapter.read(key);
  if (typeof adapter.get === 'function') return adapter.get(key);
  throw new TypeError('Style store adapter must provide read(key) or get(key)');
}

function adapterWrite(adapter, key, value) {
  if (typeof adapter.write === 'function') return adapter.write(key, value);
  if (typeof adapter.set === 'function') return adapter.set(key, value);
  throw new TypeError('Style store adapter must provide write(key, value) or set(key, value)');
}

export function createInMemoryStyleAdapter(initial = {}) {
  const store = new Map();
  let writeCount = 0;
  if (isPlainObject(initial)) {
    for (const [key, val] of Object.entries(initial)) {
      store.set(key, cloneDeep(val));
    }
  }
  return {
    read(key) {
      return store.has(key) ? cloneDeep(store.get(key)) : null;
    },
    write(key, value) {
      writeCount += 1;
      store.set(key, cloneDeep(value));
    },
    snapshot() {
      const out = {};
      for (const [key, val] of store.entries()) {
        out[key] = cloneDeep(val);
      }
      return out;
    },
    getWriteCount() {
      return writeCount;
    },
  };
}

export function applyStyleSelection(input = {}, adapter) {
  if (!adapter || typeof adapter !== 'object') {
    return fail('STYLE_ADAPTER_INVALID', 'A storage adapter is required for applyStyleSelection');
  }
  const { expectedRev } = input;
  if (!Number.isInteger(expectedRev) || expectedRev < 0) {
    return fail('STYLE_EXPECTED_REV_REQUIRED', 'expectedRev must be a non-negative integer for CAS apply', {
      expectedRev,
    });
  }

  const normalizedScope = normalizeScope(input.scope, input.projectId);
  const scopeCheck = validateScopeBounds(normalizedScope);
  if (!scopeCheck.ok) return scopeCheck;

  const storageKey = buildStyleStorageKey(normalizedScope.projectId, normalizedScope.scopeId);
  const currentRaw = adapterRead(adapter, storageKey);
  const current = currentRaw === undefined ? null : currentRaw;

  const planned = planStyleApply({
    ...input,
    current,
    scope: normalizedScope,
  });
  if (!planned.ok) return planned;

  const receiptId = computeReceiptId(
    storageKey,
    planned.nextRev,
    planned.selectionHash,
    planned.currentHash,
  );

  if (planned.idempotent) {
    return {
      ok: true,
      persisted: false,
      idempotent: true,
      storageKey,
      projectId: planned.projectId,
      scopeId: planned.scopeId,
      rev: planned.currentRev,
      previousRev: planned.currentRev,
      selectionHash: planned.selectionHash,
      previousHash: planned.currentHash,
      receiptId,
      diff: planned.diff,
      effect: planned.effect,
      selection: cloneDeep(current),
    };
  }

  adapterWrite(adapter, storageKey, cloneDeep(planned.candidateSelection));

  return {
    ok: true,
    persisted: true,
    idempotent: false,
    storageKey,
    projectId: planned.projectId,
    scopeId: planned.scopeId,
    rev: planned.nextRev,
    previousRev: planned.currentRev,
    selectionHash: planned.selectionHash,
    previousHash: planned.currentHash,
    receiptId,
    sizeBytes: planned.sizeBytes,
    diff: planned.diff,
    effect: planned.effect,
    selection: cloneDeep(planned.candidateSelection),
  };
}

export function rollbackStyleSelection(input = {}, adapter) {
  if (!adapter || typeof adapter !== 'object') {
    return fail('STYLE_ADAPTER_INVALID', 'A storage adapter is required for rollbackStyleSelection');
  }
  const { scope, expectedRev, targetRev, catalog, reason, context = {} } = input;
  if (!Number.isInteger(expectedRev) || expectedRev < 0) {
    return fail('STYLE_EXPECTED_REV_REQUIRED', 'expectedRev must be a non-negative integer for CAS rollback', {
      expectedRev,
    });
  }
  if (!Number.isInteger(targetRev) || targetRev < 0) {
    return fail('STYLE_ROLLBACK_REV_INVALID', 'targetRev must be a non-negative integer', { targetRev });
  }
  const reasonRes = normalizeReason(reason);
  if (!reasonRes.ok) return reasonRes;

  const normalizedScope = normalizeScope(scope, input.projectId);
  const scopeCheck = validateScopeBounds(normalizedScope);
  if (!scopeCheck.ok) return scopeCheck;

  const storageKey = buildStyleStorageKey(normalizedScope.projectId, normalizedScope.scopeId);
  const current = adapterRead(adapter, storageKey);
  if (!isPlainObject(current)) {
    return fail('STYLE_SELECTION_NOT_FOUND', 'No existing style selection to roll back', { storageKey });
  }

  const currentCheck = validateStyleSelection(current, { verifyHash: true });
  if (!currentCheck.ok) {
    return fail(currentCheck.code, 'Current stored style selection is invalid', {
      details: currentCheck.details,
    });
  }

  if (expectedRev !== current.rev) {
    return fail('STYLE_REV_CONFLICT', 'Style selection revision conflict during rollback', {
      expectedRev,
      actualRev: current.rev,
      currentHash: current.selectionHash,
    });
  }

  const targetEntry = current.history.find((entry) => entry && entry.rev === targetRev);
  if (!targetEntry || !Array.isArray(targetEntry.packs)) {
    return fail('STYLE_ROLLBACK_REV_MISSING', `History revision ${targetRev} not found`, { targetRev });
  }

  const catalogInfo = normalizeCatalog(catalog);
  const refCheck = checkReferentialIntegrity(targetEntry.packs, catalogInfo);
  if (!refCheck.ok) return refCheck;

  const nextPacks = cloneDeep(targetEntry.packs);
  const candidateBase = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    projectId: current.projectId,
    scopeId: current.scopeId,
    packs: nextPacks,
  };
  const nextHash = hashStyleSelection(candidateBase);
  const diff = diffStyleSelections(current, candidateBase);

  if (nextHash === current.selectionHash) {
    const receiptId = computeReceiptId(storageKey, current.rev, nextHash, current.selectionHash);
    return {
      ok: true,
      persisted: false,
      idempotent: true,
      storageKey,
      projectId: current.projectId,
      scopeId: current.scopeId,
      rev: current.rev,
      previousRev: current.rev,
      rollbackFromRev: targetRev,
      selectionHash: nextHash,
      previousHash: current.selectionHash,
      receiptId,
      diff,
      effect: null,
      selection: cloneDeep(current),
    };
  }

  const nextRev = current.rev + 1;
  const nextHistory = [
    ...cloneDeep(current.history),
    {
      rev: nextRev,
      selectionHash: nextHash,
      prevRev: current.rev,
      prevHash: current.selectionHash,
      op: 'rollback',
      rollbackFromRev: targetRev,
      reason: reasonRes.reason,
      packs: cloneDeep(nextPacks),
    },
  ];

  if (nextHistory.length > MAX_HISTORY_ENTRIES) {
    return fail('STYLE_HISTORY_OVERFLOW', 'history exceeds MAX_HISTORY_ENTRIES', {
      count: nextHistory.length,
      max: MAX_HISTORY_ENTRIES,
    });
  }

  const nextSelection = buildSelectionObject({
    rev: nextRev,
    projectId: current.projectId,
    scopeId: current.scopeId,
    packs: nextPacks,
    history: nextHistory,
  });

  const schemaCheck = validateStyleSelection(nextSelection, {
    verifyHash: true,
    previousSelection: current,
  });
  if (!schemaCheck.ok) {
    return fail(schemaCheck.code, 'Rollback style selection failed validation', {
      details: schemaCheck.details,
    });
  }

  const sizeCheck = checkSelectionByteSize(nextSelection);
  if (!sizeCheck.ok) return sizeCheck;

  let effect = null;
  if (catalogInfo.enforced) {
    const selectedPacks = selectPacksForCompile(nextPacks, catalogInfo);
    const compiled = compileStyleEffect(nextSelection, selectedPacks, context);
    if (!compiled.ok) return compiled;
    effect = compiled;
  }

  adapterWrite(adapter, storageKey, cloneDeep(nextSelection));
  const receiptId = computeReceiptId(storageKey, nextRev, nextHash, current.selectionHash);

  return {
    ok: true,
    persisted: true,
    idempotent: false,
    storageKey,
    projectId: current.projectId,
    scopeId: current.scopeId,
    rev: nextRev,
    previousRev: current.rev,
    rollbackFromRev: targetRev,
    selectionHash: nextHash,
    previousHash: current.selectionHash,
    receiptId,
    sizeBytes: sizeCheck.sizeBytes,
    diff,
    effect,
    selection: cloneDeep(nextSelection),
  };
}

export function createStyleStore(adapter = createInMemoryStyleAdapter()) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('createStyleStore requires a storage adapter object');
  }
  if (typeof adapter.read !== 'function' && typeof adapter.get !== 'function') {
    throw new TypeError('Style store adapter must provide read(key) or get(key)');
  }
  if (typeof adapter.write !== 'function' && typeof adapter.set !== 'function') {
    throw new TypeError('Style store adapter must provide write(key, value) or set(key, value)');
  }

  return {
    getKey(scope, projectId) {
      const s = normalizeScope(scope, projectId);
      return buildStyleStorageKey(s.projectId, s.scopeId);
    },
    read(scope, projectId) {
      const s = normalizeScope(scope, projectId);
      const key = buildStyleStorageKey(s.projectId, s.scopeId);
      const val = adapterRead(adapter, key);
      return val === undefined ? null : cloneDeep(val);
    },
    resolve(scope, packs, opts) {
      return resolveStyleSelection(scope, packs, opts);
    },
    diff(oldSelection, newSelection) {
      return diffStyleSelections(oldSelection, newSelection);
    },
    plan(input = {}) {
      const normalizedScope = normalizeScope(input.scope, input.projectId);
      const key = buildStyleStorageKey(normalizedScope.projectId, normalizedScope.scopeId);
      const current = input.current !== undefined ? input.current : adapterRead(adapter, key);
      return planStyleApply({
        ...input,
        current: current === undefined ? null : current,
        scope: normalizedScope,
      });
    },
    apply(input = {}) {
      return applyStyleSelection(input, adapter);
    },
    rollback(input = {}) {
      return rollbackStyleSelection(input, adapter);
    },
  };
}
