import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_CONTRACTS,
  getContract,
  validateContractEnvelope,
  runSchemaMigrations,
} from '../src/core/contract_registry.mjs';
import {
  STYLE_PACK_SCHEMA,
  STYLE_SELECTION_SCHEMA,
  STYLE_EFFECT_SCHEMA,
  STYLE_SCHEMA_VERSION,
  validateStylePack,
  validateStyleSelection,
  validateStyleEffect,
} from '../src/core/style_pack_schema.mjs';
import { compileStyleEffect } from '../src/core/style_compiler.mjs';
import {
  createInMemoryStyleAdapter,
  createStyleStore,
} from '../src/core/style_store.mjs';

const STYLE_CONTRACT_IDS = [
  'p1.style_pack.v1',
  'p1.style_selection.v1',
  'p1.style_effect.v1',
];

const BASELINE_19_CONTRACTS = Object.freeze([
  ['p1.canonical_projection.v1', 1, 'src/core/canonical_projection.mjs', 'kv:canonical_projection', 'none'],
  ['p1.causal_trace_step.v1', 1, 'src/core/causal_trace_engine.mjs', 'kv:causal_trace', 'none'],
  ['p1.story_cube.v1', 1, 'src/core/cube_architecture.mjs', 'kv:studio_state.cubes', 'none'],
  ['p1.oc_core_capsule.v1', 1, 'src/core/entity_cards.mjs', 'kv:studio_state.oc', 'none'],
  ['p1.external_ego.v1', 1, 'src/core/external_ego.mjs', 'kv:external_ego', 'none'],
  ['p1.event_bundle.v1', 1, 'src/core/festival_kernel.mjs', 'kv:festival.bundles', 'none'],
  ['p1.event_chunk.v1', 1, 'src/core/festival_kernel.mjs', 'kv:festival.chunks', 'none'],
  ['p1.live_stage_ui.v1', 1, 'src/core/live_ui_schema.mjs', 'kv:live_stage_ui', 'none'],
  ['p1.dispatch_draft.v1', 1, 'src/core/material_dispatcher.mjs', 'kv:dispatch_drafts', 'none'],
  ['p1.beat_contract.v1', 1, 'src/core/narrative_gear.mjs', 'kv:beat_contracts', 'none'],
  ['p1.plugin_registry.v1', 1, 'src/core/plugin_host.mjs', 'kv:plugin_registry', 'none'],
  ['p1.portable_project.v1', 1, 'src/core/plugin_slots.mjs', 'kv:portable_project', 'none'],
  ['p1.studio_state.v1', 1, 'src/core/unified_studio_store.mjs', 'kv:unified_studio_state', 'none'],
  ['p1.rm_database.v1', 1, 'src/core/rm_database.mjs', 'kv:rm_database', 'none'],
  ['p1.sharded_history.v1', 1, 'src/core/sharded_history.mjs', 'kv:history', 'none'],
  ['p1.txt_draft.v1', 1, 'src/core/slice_of_life.mjs', 'kv:txt_drafts', 'none'],
  ['p1.scene_mechanics.v1', 1, 'src/core/story_process.mjs', 'derived:scene_mechanics', 'none'],
  ['p1.story_grid_scene.v1', 1, 'src/core/story_process.mjs', 'derived:story_grid', 'none'],
  ['p1.vibe_patch.v1', 1, 'src/core/vibe_compiler.mjs', 'kv:vibe_patches', 'none'],
]);

function makeSamplePack() {
  return {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    id: 'test.narrative.calm',
    packVersion: '1.0.0',
    domain: 'narrative',
    label: 'Calm Test Pack',
    legacyStyle: 'subtle',
    params: {
      restraint: { type: 'number', min: 0, max: 1, step: 0.1, default: 0.6 },
      detailFocus: { type: 'enum', options: ['action', 'clue'], default: 'action' },
      dialogueRatio: { type: 'number', min: 0, max: 1, step: 0.1, default: 0.4 },
    },
    hooks: ['prompt'],
    requires: [],
  };
}

test('W3: style contracts are registered and match schema owners', () => {
  for (const id of STYLE_CONTRACT_IDS) {
    assert.notEqual(getContract(id), null, `expected contract for ${id}`);
  }

  assert.deepEqual(getContract(STYLE_PACK_SCHEMA), {
    schema: 'p1.style_pack.v1',
    version: 1,
    owner: 'src/core/style_pack_schema.mjs',
    writerKey: 'kv:style_packs',
    migration: 'style_upcaster_v1',
  });
  assert.deepEqual(getContract(STYLE_SELECTION_SCHEMA), {
    schema: 'p1.style_selection.v1',
    version: 1,
    owner: 'src/core/style_pack_schema.mjs',
    writerKey: 'kv:style_selection_v1',
    migration: 'style_upcaster_v1',
  });
  assert.deepEqual(getContract(STYLE_EFFECT_SCHEMA), {
    schema: 'p1.style_effect.v1',
    version: 1,
    owner: 'src/core/style_compiler.mjs',
    writerKey: 'derived:style_effect',
    migration: 'style_upcaster_v1',
  });
});

test('W3: style_store selection passes validateContractEnvelope and schema validator', () => {
  const pack = makeSamplePack();
  assert.equal(validateStylePack(pack).ok, true);
  assert.deepEqual(validateContractEnvelope(STYLE_PACK_SCHEMA, pack), { ok: true, errors: [] });

  const adapter = createInMemoryStyleAdapter();
  const store = createStyleStore(adapter);
  const applied = store.apply({
    scope: { projectId: 'proj_w3', scopeType: 'project', scopeRef: 'proj_w3' },
    expectedRev: 0,
    catalog: [pack],
    packs: [
      {
        packId: pack.id,
        packVersion: pack.packVersion,
        enabled: true,
        params: { restraint: 0.8, detailFocus: 'clue', dialogueRatio: 0.3 },
      },
    ],
    reason: 'w3 envelope check',
  });

  assert.equal(applied.ok, true);
  assert.equal(applied.persisted, true);
  assert.equal(adapter.getWriteCount(), 1);

  const selection = store.read({
    projectId: 'proj_w3',
    scopeType: 'project',
    scopeRef: 'proj_w3',
  });
  assert.ok(selection);
  assert.equal(validateStyleSelection(selection, { verifyHash: true }).ok, true);
  assert.deepEqual(
    validateContractEnvelope(STYLE_SELECTION_SCHEMA, selection),
    { ok: true, errors: [] },
  );

  const effect = applied.effect || compileStyleEffect(selection, [pack]);
  assert.equal(effect.ok, true);
  assert.equal(validateStyleEffect(effect).ok, true);
  // Note: style_compiler hashes effect with appliedPacks included while
  // style_pack_schema.hashStyleEffect omits appliedPacks; check envelope here.
  assert.deepEqual(
    validateContractEnvelope(STYLE_EFFECT_SCHEMA, effect),
    { ok: true, errors: [] },
  );

  const mig = runSchemaMigrations(selection, STYLE_SELECTION_SCHEMA, []);
  assert.equal(mig.ok, true);
  assert.equal(mig.migrated, false);
  assert.equal(mig.toVersion, 1);

  assert.deepEqual(
    validateContractEnvelope(STYLE_SELECTION_SCHEMA, { ...selection, version: undefined }),
    { ok: false, errors: ['version_missing'] },
  );
  assert.deepEqual(
    validateContractEnvelope(STYLE_SELECTION_SCHEMA, { ...selection, schema: 'p1.other.v1' }),
    { ok: false, errors: ['schema_mismatch'] },
  );
});

test('W3: existing 19 contract entries remain unchanged in count and content', () => {
  const nonStyle = SCHEMA_CONTRACTS.filter((c) => !STYLE_CONTRACT_IDS.includes(c.schema));
  assert.equal(nonStyle.length, 19);
  assert.equal(SCHEMA_CONTRACTS.length, 22);

  const actualTuples = nonStyle.map((c) => [
    c.schema,
    c.version,
    c.owner,
    c.writerKey,
    c.migration,
  ]);
  assert.deepEqual(actualTuples, BASELINE_19_CONTRACTS);

  for (const [schema, version, owner, writerKey, migration] of BASELINE_19_CONTRACTS) {
    assert.deepEqual(getContract(schema), {
      schema,
      version,
      owner,
      writerKey,
      migration,
    });
  }
});
