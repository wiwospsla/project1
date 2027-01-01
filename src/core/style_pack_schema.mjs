// Pure schema, validation, content-addressed hashing, and upcaster skeleton
// for style plugins (p1.style_pack.v1, p1.style_selection.v1, p1.style_effect.v1).
// Zero I/O, zero wall-clock, zero randomness, strict downward leaf module.
import { createHash } from 'node:crypto';

export const STYLE_PACK_SCHEMA = 'p1.style_pack.v1';
export const STYLE_SELECTION_SCHEMA = 'p1.style_selection.v1';
export const STYLE_EFFECT_SCHEMA = 'p1.style_effect.v1';
export const STYLE_SCHEMA_VERSION = 1;

export const STYLE_DOMAINS = Object.freeze([
  'narrative',
  'persona',
  'visual',
  'editorial',
]);

export const STYLE_PARAM_TYPES = Object.freeze([
  'number',
  'select',
  'boolean',
  'enum',
]);

export const STYLE_LIMITS = Object.freeze({
  MAX_PACK_ID_LEN: 96,
  MAX_LABEL_LEN: 120,
  MAX_PARAMS: 64,
  MAX_OPTIONS: 64,
  MAX_PACKS: 32,
  MAX_HISTORY: 200,
  MAX_PROMPT_ITEMS: 128,
  MAX_AFFECTED_OUTPUTS: 64,
  MAX_REQUIRES: 32,
});

export const STYLE_UPCASTERS = Object.freeze({
  [STYLE_PACK_SCHEMA]: Object.freeze([]),
  [STYLE_SELECTION_SCHEMA]: Object.freeze([]),
  [STYLE_EFFECT_SCHEMA]: Object.freeze([]),
});

const KNOWN_SCHEMAS = new Set([
  STYLE_PACK_SCHEMA,
  STYLE_SELECTION_SCHEMA,
  STYLE_EFFECT_SCHEMA,
]);

const VALID_DOMAINS = new Set(STYLE_DOMAINS);
const VALID_PARAM_TYPES = new Set(STYLE_PARAM_TYPES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FREE_TEXT_TYPES = new Set([
  'string',
  'text',
  'free',
  'free_text',
  'freetext',
  'textarea',
  'prompt',
]);

const SEMVER_RE = new RegExp(
  '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
  + '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?'
  + '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
);
const PACK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

const okResult = (details = null) => ({ ok: true, code: 'OK', details });
const errResult = (code, details = null) => ({ ok: false, code, details });

function isSafeKey(key) {
  return isNonEmptyStr(key) && key.length <= STYLE_LIMITS.MAX_PACK_ID_LEN && !FORBIDDEN_KEYS.has(key);
}

function isValidPackId(id) {
  return isSafeKey(id) && PACK_ID_RE.test(id);
}

function isValidSemver(ver) {
  return typeof ver === 'string' && SEMVER_RE.test(ver);
}

function parsePackRef(ref) {
  if (!isNonEmptyStr(ref)) return null;
  const idx = ref.lastIndexOf('@');
  if (idx <= 0 || idx === ref.length - 1) return null;
  const packId = ref.slice(0, idx);
  const packVersion = ref.slice(idx + 1);
  if (!isValidPackId(packId) || !isValidSemver(packVersion)) return null;
  return { packId, packVersion };
}

function canonicalNormalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalNormalize(item));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      out[key] = canonicalNormalize(value[key]);
    }
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalNormalize(value));
}

export function sha256Hex(value) {
  const raw = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(raw).digest('hex');
}

function validateParamSpec(key, spec) {
  if (!isSafeKey(key)) {
    return errResult('STYLE_PARAM_KEY_INVALID', { key });
  }
  if (typeof spec === 'string') {
    return errResult('STYLE_PARAM_FREE_TEXT_FORBIDDEN', {
      key,
      reason: 'Bare string parameter definitions are forbidden',
    });
  }
  if (!isPlainObject(spec)) {
    return errResult('STYLE_PARAM_SPEC_INVALID', { key });
  }
  const type = spec.type;
  if (typeof type === 'string' && FREE_TEXT_TYPES.has(type.toLowerCase())) {
    return errResult('STYLE_PARAM_FREE_TEXT_FORBIDDEN', {
      key,
      type,
      reason: 'Free-text adjective parameters are forbidden',
    });
  }
  if (!VALID_PARAM_TYPES.has(type)) {
    return errResult('STYLE_PARAM_TYPE_INVALID', {
      key,
      type,
      allowed: [...STYLE_PARAM_TYPES],
    });
  }

  if (type === 'number') {
    if (!isFiniteNum(spec.min) || !isFiniteNum(spec.max)) {
      return errResult('STYLE_PARAM_RANGE_INVALID', {
        key,
        reason: 'number param requires finite min and max',
      });
    }
    if (spec.min > spec.max) {
      return errResult('STYLE_PARAM_RANGE_INVALID', {
        key,
        min: spec.min,
        max: spec.max,
      });
    }
    if (spec.step !== undefined && (!isFiniteNum(spec.step) || spec.step <= 0)) {
      return errResult('STYLE_PARAM_STEP_INVALID', { key, step: spec.step });
    }
    if (spec.default !== undefined) {
      if (!isFiniteNum(spec.default) || spec.default < spec.min || spec.default > spec.max) {
        return errResult('STYLE_PARAM_DEFAULT_INVALID', {
          key,
          default: spec.default,
          min: spec.min,
          max: spec.max,
        });
      }
    }
    return okResult();
  }

  if (type === 'select' || type === 'enum') {
    if (!Array.isArray(spec.options) || spec.options.length === 0) {
      return errResult('STYLE_PARAM_OPTIONS_INVALID', {
        key,
        type,
        reason: 'select/enum param requires non-empty options array',
      });
    }
    if (spec.options.length > STYLE_LIMITS.MAX_OPTIONS) {
      return errResult('STYLE_PARAM_OPTIONS_OVERFLOW', {
        key,
        count: spec.options.length,
        max: STYLE_LIMITS.MAX_OPTIONS,
      });
    }
    const seen = new Set();
    for (const opt of spec.options) {
      if (typeof opt !== 'string' && !isFiniteNum(opt)) {
        return errResult('STYLE_PARAM_OPTIONS_INVALID', {
          key,
          option: opt,
          reason: 'options must be strings or finite numbers',
        });
      }
      if (typeof opt === 'string' && opt.length === 0) {
        return errResult('STYLE_PARAM_OPTIONS_INVALID', {
          key,
          reason: 'option string must be non-empty',
        });
      }
      const token = `${typeof opt}:${opt}`;
      if (seen.has(token)) {
        return errResult('STYLE_PARAM_OPTIONS_DUPLICATE', { key, option: opt });
      }
      seen.add(token);
    }
    if (spec.default !== undefined && !spec.options.includes(spec.default)) {
      return errResult('STYLE_PARAM_DEFAULT_INVALID', {
        key,
        default: spec.default,
        options: spec.options,
      });
    }
    return okResult();
  }

  if (type === 'boolean') {
    if (spec.default !== undefined && typeof spec.default !== 'boolean') {
      return errResult('STYLE_PARAM_DEFAULT_INVALID', {
        key,
        default: spec.default,
      });
    }
    return okResult();
  }

  return errResult('STYLE_PARAM_TYPE_INVALID', { key, type });
}

export function validateStylePack(pack) {
  if (!isPlainObject(pack)) {
    return errResult('STYLE_PACK_NOT_OBJECT');
  }
  if (pack.schema !== STYLE_PACK_SCHEMA) {
    return errResult('STYLE_SCHEMA_MISMATCH', {
      expected: STYLE_PACK_SCHEMA,
      actual: pack.schema,
    });
  }
  if (!Number.isInteger(pack.version) || pack.version !== STYLE_SCHEMA_VERSION) {
    return errResult('STYLE_SCHEMA_VERSION_UNSUPPORTED', {
      expected: STYLE_SCHEMA_VERSION,
      actual: pack.version,
    });
  }
  if (!isValidPackId(pack.id)) {
    return errResult('STYLE_PACK_ID_INVALID', { id: pack.id });
  }
  if (!isValidSemver(pack.packVersion)) {
    return errResult('STYLE_PACK_VERSION_INVALID', { packVersion: pack.packVersion });
  }
  if (!VALID_DOMAINS.has(pack.domain)) {
    return errResult('STYLE_PACK_DOMAIN_INVALID', {
      domain: pack.domain,
      allowed: [...STYLE_DOMAINS],
    });
  }
  if (!isNonEmptyStr(pack.label) || pack.label.length > STYLE_LIMITS.MAX_LABEL_LEN) {
    return errResult('STYLE_PACK_LABEL_INVALID', { label: pack.label });
  }
  if (pack.legacyStyle !== null && pack.legacyStyle !== undefined && typeof pack.legacyStyle !== 'string') {
    return errResult('STYLE_PACK_LEGACY_INVALID', { legacyStyle: pack.legacyStyle });
  }
  if (!isPlainObject(pack.params)) {
    return errResult('STYLE_PARAMS_INVALID', { reason: 'params must be a plain object' });
  }
  const paramKeys = Object.keys(pack.params);
  if (paramKeys.length > STYLE_LIMITS.MAX_PARAMS) {
    return errResult('STYLE_PARAMS_OVERFLOW', {
      count: paramKeys.length,
      max: STYLE_LIMITS.MAX_PARAMS,
    });
  }
  for (const key of paramKeys) {
    const res = validateParamSpec(key, pack.params[key]);
    if (!res.ok) return res;
  }
  if (pack.hooks !== undefined && !isPlainObject(pack.hooks) && !Array.isArray(pack.hooks)) {
    return errResult('STYLE_PACK_HOOKS_INVALID');
  }
  if (pack.requires !== undefined) {
    if (!Array.isArray(pack.requires)) {
      return errResult('STYLE_PACK_REQUIRES_INVALID');
    }
    if (pack.requires.length > STYLE_LIMITS.MAX_REQUIRES) {
      return errResult('STYLE_PACK_REQUIRES_OVERFLOW', {
        count: pack.requires.length,
        max: STYLE_LIMITS.MAX_REQUIRES,
      });
    }
    for (const req of pack.requires) {
      if (!isNonEmptyStr(req)) {
        return errResult('STYLE_PACK_REQUIRES_INVALID', { requirement: req });
      }
      if (req.includes('@') && !parsePackRef(req)) {
        return errResult('STYLE_PACK_REQUIRES_INVALID', { requirement: req });
      }
    }
  }
  return okResult({ id: pack.id, packVersion: pack.packVersion, domain: pack.domain });
}

function buildSelectionHashPayload(selection) {
  return {
    schema: selection.schema,
    version: selection.version,
    projectId: selection.projectId,
    scopeId: selection.scopeId,
    packs: selection.packs,
  };
}

export function hashStyleSelection(selection) {
  if (!isPlainObject(selection)) {
    throw new TypeError('hashStyleSelection requires a plain object');
  }
  return sha256Hex(buildSelectionHashPayload(selection));
}

function buildEffectHashPayload(effect) {
  return {
    schema: effect.schema,
    version: effect.version,
    selectionHash: effect.selectionHash,
    compilerRev: effect.compilerRev,
    decision: effect.decision,
    prompt: effect.prompt,
    render: effect.render,
    affectedOutputs: effect.affectedOutputs,
  };
}

export function hashStyleEffect(effect) {
  if (!isPlainObject(effect)) {
    throw new TypeError('hashStyleEffect requires a plain object');
  }
  return sha256Hex(buildEffectHashPayload(effect));
}

function validateHistoryAppendOnly(history, previousHistory) {
  if (!Array.isArray(history)) {
    return errResult('STYLE_HISTORY_INVALID', { reason: 'history must be an array' });
  }
  if (history.length > STYLE_LIMITS.MAX_HISTORY) {
    return errResult('STYLE_HISTORY_OVERFLOW', {
      count: history.length,
      max: STYLE_LIMITS.MAX_HISTORY,
    });
  }
  let prevRev = -1;
  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (!isPlainObject(entry)) {
      return errResult('STYLE_HISTORY_ENTRY_INVALID', { index: i });
    }
    if (!Number.isInteger(entry.rev) || entry.rev < 0) {
      return errResult('STYLE_HISTORY_REV_INVALID', { index: i, rev: entry.rev });
    }
    if (entry.rev <= prevRev) {
      return errResult('STYLE_HISTORY_ORDER_INVALID', {
        index: i,
        rev: entry.rev,
        previousRev: prevRev,
      });
    }
    prevRev = entry.rev;
  }
  if (previousHistory !== undefined) {
    if (!Array.isArray(previousHistory)) {
      return errResult('STYLE_HISTORY_INVALID', { reason: 'previousHistory must be an array' });
    }
    if (history.length < previousHistory.length) {
      return errResult('STYLE_HISTORY_NOT_APPEND_ONLY', {
        reason: 'history truncated',
        previousLength: previousHistory.length,
        currentLength: history.length,
      });
    }
    for (let i = 0; i < previousHistory.length; i += 1) {
      if (canonicalJson(history[i]) !== canonicalJson(previousHistory[i])) {
        return errResult('STYLE_HISTORY_NOT_APPEND_ONLY', {
          reason: 'existing history entry modified in place',
          index: i,
        });
      }
    }
  }
  return okResult();
}

export function validateStyleSelection(selection, opts = {}) {
  if (!isPlainObject(selection)) {
    return errResult('STYLE_SELECTION_NOT_OBJECT');
  }
  if (selection.schema !== STYLE_SELECTION_SCHEMA) {
    return errResult('STYLE_SCHEMA_MISMATCH', {
      expected: STYLE_SELECTION_SCHEMA,
      actual: selection.schema,
    });
  }
  if (!Number.isInteger(selection.version) || selection.version !== STYLE_SCHEMA_VERSION) {
    return errResult('STYLE_SCHEMA_VERSION_UNSUPPORTED', {
      expected: STYLE_SCHEMA_VERSION,
      actual: selection.version,
    });
  }
  if (!Number.isInteger(selection.rev) || selection.rev < 0) {
    return errResult('STYLE_SELECTION_REV_INVALID', { rev: selection.rev });
  }
  if (!isNonEmptyStr(selection.projectId)) {
    return errResult('STYLE_SELECTION_PROJECT_INVALID', { projectId: selection.projectId });
  }
  if (!isNonEmptyStr(selection.scopeId)) {
    return errResult('STYLE_SELECTION_SCOPE_INVALID', { scopeId: selection.scopeId });
  }
  if (!Array.isArray(selection.packs)) {
    return errResult('STYLE_SELECTION_PACKS_INVALID', { reason: 'packs must be an array' });
  }
  if (selection.packs.length > STYLE_LIMITS.MAX_PACKS) {
    return errResult('STYLE_SELECTION_PACKS_OVERFLOW', {
      count: selection.packs.length,
      max: STYLE_LIMITS.MAX_PACKS,
    });
  }
  for (let i = 0; i < selection.packs.length; i += 1) {
    const item = selection.packs[i];
    if (!isPlainObject(item)) {
      return errResult('STYLE_SELECTION_PACK_ENTRY_INVALID', { index: i });
    }
    let packId = item.packId;
    let packVersion = item.packVersion;
    if (item.ref !== undefined) {
      const parsed = parsePackRef(item.ref);
      if (!parsed) {
        return errResult('STYLE_SELECTION_PACK_REF_INVALID', { index: i, ref: item.ref });
      }
      if (packId !== undefined && packId !== parsed.packId) {
        return errResult('STYLE_SELECTION_PACK_REF_MISMATCH', { index: i, ref: item.ref, packId });
      }
      if (packVersion !== undefined && packVersion !== parsed.packVersion) {
        return errResult('STYLE_SELECTION_PACK_REF_MISMATCH', { index: i, ref: item.ref, packVersion });
      }
      packId = parsed.packId;
      packVersion = parsed.packVersion;
    }
    if (!isValidPackId(packId)) {
      return errResult('STYLE_PACK_ID_INVALID', { index: i, packId });
    }
    if (!isValidSemver(packVersion)) {
      return errResult('STYLE_PACK_VERSION_INVALID', { index: i, packVersion });
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      return errResult('STYLE_SELECTION_PACK_ENABLED_INVALID', { index: i, enabled: item.enabled });
    }
    if (item.params !== undefined) {
      if (!isPlainObject(item.params)) {
        return errResult('STYLE_SELECTION_PARAMS_INVALID', { index: i });
      }
      for (const [k, v] of Object.entries(item.params)) {
        if (!isSafeKey(k)) {
          return errResult('STYLE_PARAM_KEY_INVALID', { index: i, key: k });
        }
        const okVal = typeof v === 'string' || typeof v === 'boolean' || isFiniteNum(v);
        if (!okVal) {
          return errResult('STYLE_SELECTION_PARAM_VALUE_INVALID', { index: i, key: k });
        }
      }
    }
  }
  if (typeof selection.selectionHash !== 'string' || !HEX64_RE.test(selection.selectionHash)) {
    return errResult('STYLE_SELECTION_HASH_INVALID', { selectionHash: selection.selectionHash });
  }
  if (opts.verifyHash === true) {
    const expected = hashStyleSelection(selection);
    if (selection.selectionHash !== expected) {
      return errResult('STYLE_SELECTION_HASH_MISMATCH', {
        expected,
        actual: selection.selectionHash,
      });
    }
  }
  const previousHistory = opts.previousHistory !== undefined
    ? opts.previousHistory
    : (isPlainObject(opts.previousSelection) ? opts.previousSelection.history : undefined);
  const histRes = validateHistoryAppendOnly(selection.history, previousHistory);
  if (!histRes.ok) return histRes;
  return okResult({ rev: selection.rev, selectionHash: selection.selectionHash });
}

export function validateStyleEffect(effect, opts = {}) {
  if (!isPlainObject(effect)) {
    return errResult('STYLE_EFFECT_NOT_OBJECT');
  }
  if (effect.schema !== STYLE_EFFECT_SCHEMA) {
    return errResult('STYLE_SCHEMA_MISMATCH', {
      expected: STYLE_EFFECT_SCHEMA,
      actual: effect.schema,
    });
  }
  if (!Number.isInteger(effect.version) || effect.version !== STYLE_SCHEMA_VERSION) {
    return errResult('STYLE_SCHEMA_VERSION_UNSUPPORTED', {
      expected: STYLE_SCHEMA_VERSION,
      actual: effect.version,
    });
  }
  if (typeof effect.selectionHash !== 'string' || !HEX64_RE.test(effect.selectionHash)) {
    return errResult('STYLE_EFFECT_SELECTION_HASH_INVALID', {
      selectionHash: effect.selectionHash,
    });
  }
  if (!isNonEmptyStr(effect.compilerRev)) {
    return errResult('STYLE_EFFECT_COMPILER_REV_INVALID', { compilerRev: effect.compilerRev });
  }
  if (!isPlainObject(effect.decision)) {
    return errResult('STYLE_EFFECT_DECISION_INVALID');
  }
  if (!Array.isArray(effect.prompt)) {
    return errResult('STYLE_EFFECT_PROMPT_NOT_ARRAY', {
      reason: 'prompt must be a structured array, not a concatenated string',
    });
  }
  if (effect.prompt.length > STYLE_LIMITS.MAX_PROMPT_ITEMS) {
    return errResult('STYLE_EFFECT_PROMPT_OVERFLOW', {
      count: effect.prompt.length,
      max: STYLE_LIMITS.MAX_PROMPT_ITEMS,
    });
  }
  if (!isPlainObject(effect.render)) {
    return errResult('STYLE_EFFECT_RENDER_INVALID');
  }
  if (!Array.isArray(effect.affectedOutputs)) {
    return errResult('STYLE_EFFECT_OUTPUTS_INVALID');
  }
  if (effect.affectedOutputs.length > STYLE_LIMITS.MAX_AFFECTED_OUTPUTS) {
    return errResult('STYLE_EFFECT_OUTPUTS_OVERFLOW', {
      count: effect.affectedOutputs.length,
      max: STYLE_LIMITS.MAX_AFFECTED_OUTPUTS,
    });
  }
  for (let i = 0; i < effect.affectedOutputs.length; i += 1) {
    if (!isNonEmptyStr(effect.affectedOutputs[i])) {
      return errResult('STYLE_EFFECT_OUTPUTS_INVALID', { index: i });
    }
  }
  if (typeof effect.effectHash !== 'string' || !HEX64_RE.test(effect.effectHash)) {
    return errResult('STYLE_EFFECT_HASH_INVALID', { effectHash: effect.effectHash });
  }
  if (opts.verifyHash === true) {
    const expected = hashStyleEffect(effect);
    if (effect.effectHash !== expected) {
      return errResult('STYLE_EFFECT_HASH_MISMATCH', {
        expected,
        actual: effect.effectHash,
      });
    }
  }
  return okResult({ effectHash: effect.effectHash, selectionHash: effect.selectionHash });
}

export function upcastStyleSchema(doc, opts = {}) {
  const fail = (code, fromVersion, toVersion, details = null) => ({
    ok: false,
    code,
    fromVersion,
    toVersion,
    migrated: false,
    doc,
    details,
  });
  if (!isPlainObject(doc)) {
    return fail('STYLE_SCHEMA_NOT_OBJECT', null, null);
  }
  if (!KNOWN_SCHEMAS.has(doc.schema)) {
    return fail('STYLE_SCHEMA_UNKNOWN', null, null, { schema: doc.schema });
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) {
    return fail('STYLE_SCHEMA_VERSION_INVALID', doc.version ?? null, null, {
      version: doc.version,
    });
  }
  const targetVersion = Number.isInteger(opts.targetVersion)
    ? opts.targetVersion
    : STYLE_SCHEMA_VERSION;
  const fromVersion = doc.version;
  if (fromVersion > targetVersion) {
    return fail('STYLE_SCHEMA_VERSION_UNSUPPORTED', fromVersion, targetVersion, {
      schema: doc.schema,
      reason: 'version is newer than supported target',
    });
  }
  if (fromVersion === targetVersion) {
    return {
      ok: true,
      code: 'OK',
      fromVersion,
      toVersion: targetVersion,
      migrated: false,
      doc,
      details: null,
    };
  }
  const registry = isPlainObject(opts.upcasters) ? opts.upcasters : STYLE_UPCASTERS;
  const chain = Array.isArray(registry[doc.schema]) ? registry[doc.schema] : [];
  let current = structuredClone(doc);
  let ver = fromVersion;
  while (ver < targetVersion) {
    const step = chain.find((m) => m && m.from === ver && typeof m.up === 'function');
    if (!step) {
      return fail('STYLE_SCHEMA_UPCAST_MISSING', fromVersion, targetVersion, {
        schema: doc.schema,
        missingFrom: ver,
      });
    }
    let next;
    try {
      next = step.up(structuredClone(current));
    } catch (err) {
      return fail('STYLE_SCHEMA_UPCAST_FAILED', fromVersion, targetVersion, {
        schema: doc.schema,
        stepFrom: ver,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!isPlainObject(next)) {
      return fail('STYLE_SCHEMA_UPCAST_FAILED', fromVersion, targetVersion, {
        schema: doc.schema,
        stepFrom: ver,
        reason: 'upcaster must return a plain object',
      });
    }
    const nextVer = Number.isInteger(step.to) && step.to > ver ? step.to : ver + 1;
    current = { ...next, schema: doc.schema, version: nextVer };
    ver = nextVer;
  }
  return {
    ok: true,
    code: 'OK',
    fromVersion,
    toVersion: ver,
    migrated: true,
    doc: current,
    details: null,
  };
}
