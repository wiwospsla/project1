// Single registry of active p1.*.v1 schemas. Pure ESM, no I/O, no ambient globals.
const C = (schema, owner, writerKey, migration = 'none') => Object.freeze({
  schema, version: 1, owner, writerKey, migration,
});

export const SCHEMA_CONTRACTS = Object.freeze([
  C('p1.canonical_projection.v1', 'src/core/canonical_projection.mjs', 'kv:canonical_projection'),
  C('p1.causal_trace_step.v1', 'src/core/causal_trace_engine.mjs', 'kv:causal_trace'),
  C('p1.story_cube.v1', 'src/core/cube_architecture.mjs', 'kv:studio_state.cubes'),
  C('p1.oc_core_capsule.v1', 'src/core/entity_cards.mjs', 'kv:studio_state.oc'),
  C('p1.external_ego.v1', 'src/core/external_ego.mjs', 'kv:external_ego'),
  C('p1.event_bundle.v1', 'src/core/festival_kernel.mjs', 'kv:festival.bundles'),
  C('p1.event_chunk.v1', 'src/core/festival_kernel.mjs', 'kv:festival.chunks'),
  C('p1.live_stage_ui.v1', 'src/core/live_ui_schema.mjs', 'kv:live_stage_ui'),
  C('p1.dispatch_draft.v1', 'src/core/material_dispatcher.mjs', 'kv:dispatch_drafts'),
  C('p1.beat_contract.v1', 'src/core/narrative_gear.mjs', 'kv:beat_contracts'),
  C('p1.plugin_registry.v1', 'src/core/plugin_host.mjs', 'kv:plugin_registry'),
  C('p1.portable_project.v1', 'src/core/plugin_slots.mjs', 'kv:portable_project'),
  // Real persisted studio KV key is unified_studio_state (not studio_state).
  C('p1.studio_state.v1', 'src/core/unified_studio_store.mjs', 'kv:unified_studio_state'),
  C('p1.rm_database.v1', 'src/core/rm_database.mjs', 'kv:rm_database'),
  C('p1.sharded_history.v1', 'src/core/sharded_history.mjs', 'kv:history'),
  C('p1.txt_draft.v1', 'src/core/slice_of_life.mjs', 'kv:txt_drafts'),
  // Purely computed in story_process.mjs (evaluateSceneMechanics / evaluateStoryGridScene);
  // never persisted as standalone rp_kv keys.
  C('p1.scene_mechanics.v1', 'src/core/story_process.mjs', 'derived:scene_mechanics'),
  C('p1.story_grid_scene.v1', 'src/core/story_process.mjs', 'derived:story_grid'),
  C('p1.style_effect.v1', 'src/core/style_compiler.mjs', 'derived:style_effect', 'style_upcaster_v1'),
  C('p1.style_pack.v1', 'src/core/style_pack_schema.mjs', 'kv:style_packs', 'style_upcaster_v1'),
  C('p1.style_selection.v1', 'src/core/style_pack_schema.mjs', 'kv:style_selection_v1', 'style_upcaster_v1'),
  C('p1.vibe_patch.v1', 'src/core/vibe_compiler.mjs', 'kv:vibe_patches'),
]);

const BY_ID = new Map(SCHEMA_CONTRACTS.map((c) => [c.schema, c]));
const VERSION_STR_RE = /^v?(\d+)(?:\.\d+){0,2}$/i;

export function normalizeContractVersion(version) {
  if (Number.isInteger(version) && version >= 0) return version;
  if (typeof version === 'string') {
    const trimmed = version.trim();
    const m = VERSION_STR_RE.exec(trimmed);
    if (m) return Number(m[1]);
  }
  return null;
}

export function getContract(schemaId) {
  return BY_ID.get(schemaId) || null;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateContractEnvelope(schemaId, payload) {
  const errors = [];
  const contract = BY_ID.get(schemaId);
  if (!contract) errors.push('unknown_schema');
  if (!isObj(payload)) {
    errors.push('payload_not_object');
  } else {
    if (payload.schema !== schemaId) errors.push('schema_mismatch');
    const v = payload.version;
    if (v === undefined || v === null || v === '') errors.push('version_missing');
    else if (contract) {
      const norm = normalizeContractVersion(v);
      const target = normalizeContractVersion(contract.version);
      if (norm === null || target === null || norm !== target) errors.push('version_unsupported');
    }
  }
  return { ok: errors.length === 0, errors };
}

// Built-in schema migration steps keyed by schema id.
export const SCHEMA_MIGRATIONS = Object.freeze({
  'p1.style_selection.v1': Object.freeze([
    Object.freeze({
      from: 0,
      to: 1,
      up(doc) {
        const next = { ...doc };
        const projectId = typeof next.projectId === 'string' && next.projectId.trim()
          ? next.projectId
          : 'default';
        const scopeId = typeof next.scopeId === 'string' && next.scopeId.trim()
          ? next.scopeId
          : projectId;
        const rev = Number.isInteger(next.rev) && next.rev >= 0 ? next.rev : 0;
        const packs = Array.isArray(next.packs) ? next.packs : [];
        const history = Array.isArray(next.history) ? next.history : [];
        return {
          ...next,
          schema: 'p1.style_selection.v1',
          version: 1,
          projectId,
          scopeId,
          rev,
          packs,
          history,
        };
      },
    }),
  ]),
});

// migrations: [{ from: n, to: n + 1, up: (doc) => doc }]; target is the registered contract version.
export function runSchemaMigrations(doc, schemaId, migrations) {
  const fail = (from, to, error) => ({ ok: false, fromVersion: from, toVersion: to, migrated: false, doc, error });
  const contract = BY_ID.get(schemaId);
  if (!contract) return fail(null, null, 'unknown_schema');
  if (!isObj(doc) || doc.schema !== schemaId) return fail(null, contract.version, 'schema_mismatch');
  const from = normalizeContractVersion(doc.version);
  if (!Number.isInteger(from)) return fail(null, contract.version, 'version_missing');
  const target = contract.version;
  if (from > target) return fail(from, target, 'version_from_future');
  const steps = Array.isArray(migrations)
    ? migrations
    : (Object.hasOwn(SCHEMA_MIGRATIONS, schemaId) ? SCHEMA_MIGRATIONS[schemaId] : []);
  let cur = doc;
  let v = from;
  while (v < target) {
    const step = steps.find((m) => m && m.from === v && typeof m.up === 'function');
    if (!step) return fail(from, target, `missing_migration_${v}`);
    let next;
    try {
      next = step.up(structuredClone(cur));
    } catch (e) {
      return fail(from, target, `migration_threw_${v}`);
    }
    if (!isObj(next)) return fail(from, target, `migration_invalid_${v}`);
    v = Number.isInteger(step.to) && step.to > v ? step.to : v + 1;
    cur = { ...next, schema: schemaId, version: v };
  }
  return { ok: true, fromVersion: from, toVersion: v, migrated: v !== from, doc: cur, error: null };
}
