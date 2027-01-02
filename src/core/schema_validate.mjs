// src/core/schema_validate.mjs - Unified JSON Schema validator powered by vendored ajv 8.21.0.
// Lazy-loads CJS ajv via default ESM import of ./vendor/ajv/dist/ajv.js; degrades without throwing.
// Zero network, zero package.json deps, <= 140 cols per line.
import AjvCtor from './vendor/ajv/dist/ajv.js';

export const SCHEMA_VALIDATION_CODE = 'SCHEMA_INVALID';
export const UNKNOWN_SCHEMA_CODE = 'UNKNOWN_SCHEMA';
const MAX_SUMMARY_LEN = 120;
const SHA256_HEX_RE = '^[a-f0-9]{64}$';
const SEMVER_RE = '^\\d+\\.\\d+\\.\\d+$';

const PACK_KINDS = Object.freeze([
  'public_work',
  'private_full',
  'oc_pack',
  'life_pack',
  'style_pack',
  'story_pack',
  'board_pack',
]);

const PACK_SOURCE_SCHEMAS = Object.freeze([
  'p1.public_share.v1',
  'p1.full_backup_portable.v1',
  'p1.oc_core_capsule.v1',
  'p1.txt_draft.v1',
  'p1.style_pack.v1',
  'p1.story_cube.v1',
  'p1.live_stage_ui.v1',
]);

const PLUGIN_HOOK_ENUM = Object.freeze([
  'onTick',
  'onTurnBefore',
  'onTurnAfter',
  'onIcebergEmerge',
  'onBundleExecute',
  'onRenderFrame',
  'onAudioEvent',
]);

const SCHEMAS = Object.freeze({
  pack: Object.freeze({
    type: 'object',
    required: ['schema', 'kind', 'packVersion', 'createdAt', 'generator', 'entryCount', 'entries', 'sourceSchema'],
    properties: {
      schema: { const: 'p1.pack_manifest.v1' },
      kind: { type: 'string', enum: PACK_KINDS },
      packVersion: { type: 'integer', minimum: 1, maximum: 1 },
      version: { type: 'string', pattern: SEMVER_RE },
      formatExt: { type: 'string', minLength: 1 },
      migratedFrom: { type: 'string', minLength: 1 },
      label: { type: 'string', minLength: 1 },
      createdAt: { type: 'string', minLength: 1 },
      generator: { type: 'string', minLength: 1 },
      entryCount: { type: 'integer', minimum: 0 },
      sourceSchema: { type: 'string', enum: PACK_SOURCE_SCHEMAS },
      entries: {
        type: 'array',
        items: {
          type: 'object',
          required: ['path', 'bytes', 'sha256'],
          properties: {
            path: { type: 'string', pattern: '^entries/' },
            bytes: { type: 'number', minimum: 0 },
            sha256: { type: 'string', pattern: SHA256_HEX_RE },
          },
          additionalProperties: true,
        },
      },
    },
    additionalProperties: true,
  }),

  plugin_manifest: Object.freeze({
    type: 'object',
    required: ['id'],
    properties: {
      id: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1 },
      category: { type: 'string', minLength: 1 },
      version: { type: 'string', pattern: SEMVER_RE },
      enabled: { type: 'boolean' },
      custom: { type: 'boolean' },
      description: { type: 'string' },
      params: { type: 'object', additionalProperties: true },
      hooks: {
        type: 'array',
        items: { type: 'string', enum: PLUGIN_HOOK_ENUM },
      },
      commands: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', minLength: 1 },
            label: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
    },
    additionalProperties: true,
  }),

  patch_undo_group: Object.freeze({
    type: 'object',
    required: ['schema', 'groupId', 'status', 'patches', 'inverse'],
    properties: {
      schema: { const: 'p1.patch_undo.v1' },
      groupId: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,96}$' },
      label: { type: 'string' },
      commandId: { type: 'string', minLength: 1 },
      at: { type: ['string', 'number', 'null'] },
      domains: { type: ['array', 'null'], items: { type: 'string' } },
      status: { type: 'string', enum: ['applied', 'undone'] },
      patches: {
        type: 'array',
        items: {
          type: 'object',
          required: ['op', 'path'],
          properties: {
            op: { type: 'string', enum: ['add', 'remove', 'replace', 'move', 'copy', 'test'] },
            path: { type: 'string' },
            from: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      inverse: {
        type: 'array',
        items: {
          type: 'object',
          required: ['op', 'path'],
          properties: {
            op: { type: 'string', enum: ['add', 'remove', 'replace', 'move', 'copy', 'test'] },
            path: { type: 'string' },
            from: { type: 'string' },
          },
          additionalProperties: true,
        },
      },
      beforeKeys: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  }),

  video_export_plan: Object.freeze({
    type: 'object',
    required: [
      'schema',
      'container',
      'mime',
      'fps',
      'width',
      'height',
      'shotCount',
      'frameCount',
      'durationMs',
      'durationSec',
      'title',
      'filename',
      'codec',
      'muxerCodec',
      'studioRev',
    ],
    properties: {
      schema: { const: 'p1.video_export_plan.v1' },
      planId: { type: 'string', minLength: 1 },
      container: { type: 'string', enum: ['mp4', 'webm'] },
      mime: { type: 'string', enum: ['video/mp4', 'video/webm'] },
      fps: { type: 'integer', minimum: 1, maximum: 120 },
      width: { type: 'integer', minimum: 16, maximum: 3840 },
      height: { type: 'integer', minimum: 16, maximum: 3840 },
      shotCount: { type: 'integer', minimum: 1 },
      frameCount: { type: 'integer', minimum: 1 },
      durationMs: { type: 'integer', minimum: 1 },
      durationSec: { type: 'number', minimum: 0 },
      title: { type: 'string', minLength: 1 },
      filename: { type: 'string', minLength: 1 },
      codec: { type: 'string', minLength: 1 },
      muxerCodec: { type: 'string', minLength: 1 },
      studioRev: { type: 'integer', minimum: 0 },
    },
    additionalProperties: true,
  }),
});

let cachedState = null;

function createDefaultAjvInstance() {
  const Ctor = typeof AjvCtor === 'function' ? AjvCtor : AjvCtor?.default || AjvCtor?.Ajv;
  return new Ctor({ allErrors: true, strict: false });
}

function initValidator() {
  if (cachedState) return cachedState;
  try {
    const ajv = createDefaultAjvInstance();
    if (!ajv || typeof ajv.compile !== 'function') {
      cachedState = { ready: false, ajv: null, compiled: new Map(), reason: 'ajv compile missing' };
      return cachedState;
    }
    const compiled = new Map();
    for (const [kind, schema] of Object.entries(SCHEMAS)) {
      compiled.set(kind, ajv.compile(schema));
    }
    cachedState = { ready: true, ajv, compiled, reason: '' };
  } catch (err) {
    cachedState = {
      ready: false,
      ajv: null,
      compiled: new Map(),
      reason: String(err?.message || err || 'ajv load failed').slice(0, 120),
    };
  }
  return cachedState;
}

export function resetSchemaValidator(override = undefined) {
  if (override === undefined) {
    cachedState = null;
    return;
  }
  if (override === null || override === false) {
    cachedState = { ready: false, ajv: null, compiled: new Map(), reason: 'ajv disabled by caller' };
    return;
  }
  try {
    const ajv = typeof override === 'function' ? override() : override;
    if (!ajv || typeof ajv.compile !== 'function') {
      cachedState = { ready: false, ajv: null, compiled: new Map(), reason: 'invalid ajv override' };
      return;
    }
    const compiled = new Map();
    for (const [kind, schema] of Object.entries(SCHEMAS)) {
      compiled.set(kind, ajv.compile(schema));
    }
    cachedState = { ready: true, ajv, compiled, reason: '' };
  } catch (err) {
    cachedState = {
      ready: false,
      ajv: null,
      compiled: new Map(),
      reason: String(err?.message || err || 'ajv override failed').slice(0, 120),
    };
  }
}

export function listSchemas() {
  return Object.keys(SCHEMAS);
}

export function getSchema(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(SCHEMAS, kind)) return null;
  return SCHEMAS[kind];
}

export function isSchemaValidatorReady() {
  return Boolean(initValidator().ready);
}

function normalizeErrors(rawErrors) {
  const list = Array.isArray(rawErrors) ? rawErrors : [];
  return list.slice(0, 12).map((e) => ({
    instancePath: String(e?.instancePath || ''),
    keyword: String(e?.keyword || 'unknown'),
    message: String(e?.message || 'schema validation failed'),
  }));
}

function buildSummary(kind, errors) {
  const first = errors[0];
  if (!first) return `${kind} 校验未通过`.slice(0, MAX_SUMMARY_LEN);
  const where = first.instancePath ? `${first.instancePath} ` : '';
  const text = `${kind} 校验失败：${where}${first.message}`;
  return text.length > MAX_SUMMARY_LEN ? `${text.slice(0, MAX_SUMMARY_LEN - 1)}…` : text;
}

function resolveTransientState(ajvOption) {
  if (ajvOption === null || ajvOption === false) {
    return { ready: false, compiled: new Map(), reason: 'ajv unavailable' };
  }
  if (ajvOption === undefined) return initValidator();
  try {
    const ajv = typeof ajvOption === 'function' ? ajvOption() : ajvOption;
    if (!ajv || typeof ajv.compile !== 'function') {
      return { ready: false, compiled: new Map(), reason: 'invalid ajv option' };
    }
    return { ready: true, ajv, compiled: null, reason: '' };
  } catch (err) {
    return { ready: false, compiled: new Map(), reason: String(err?.message || err || 'ajv init failed') };
  }
}

export function validateWithSchema(kind, payload, options = {}) {
  if (typeof kind !== 'string' || !Object.hasOwn(SCHEMAS, kind)) {
    return { ok: false, code: UNKNOWN_SCHEMA_CODE, kind: String(kind ?? '') };
  }
  try {
    const hasAjvOpt = options && typeof options === 'object' && Object.hasOwn(options, 'ajv');
    const st = hasAjvOpt ? resolveTransientState(options.ajv) : initValidator();
    if (!st.ready) {
      return { ok: true, degraded: true, reason: st.reason || 'ajv unavailable' };
    }
    const validate = st.compiled ? st.compiled.get(kind) : st.ajv.compile(SCHEMAS[kind]);
    if (typeof validate !== 'function') {
      return { ok: true, degraded: true, reason: `missing validator for ${kind}` };
    }
    const ok = Boolean(validate(payload));
    if (ok) return { ok: true };
    const errors = normalizeErrors(validate.errors);
    return {
      ok: false,
      code: SCHEMA_VALIDATION_CODE,
      kind,
      errors,
      summary: buildSummary(kind, errors),
    };
  } catch (err) {
    return {
      ok: true,
      degraded: true,
      reason: String(err?.message || err || 'schema validation error').slice(0, 120),
    };
  }
}
