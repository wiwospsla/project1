// H5: Anti-shell minimal counterexample tests T1-T8 for P1 style plugins.
// Blueprint section 2.4: verifies monotonicity, anti-shell sensitivity,
// determinism, disabled fallback, referential integrity, append-only rollback,
// CAS concurrency conflict, and undo checkpoint protection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

async function probeModule(relPath) {
  try {
    return await import(relPath);
  } catch (err) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

const schemaMod = await probeModule('../src/core/style_pack_schema.mjs');
const compilerMod = await probeModule('../src/core/style_compiler.mjs');
const storeMod = await probeModule('../src/core/style_store.mjs');
const builtinMod = await probeModule('../src/core/style_builtin_packs.mjs');

function makePacingPack(id = 'test.pacing.pack', packVersion = '1.0.0') {
  return {
    schema: 'p1.style_pack.v1',
    version: 1,
    id,
    packVersion,
    domain: 'narrative',
    label: 'Pacing Counterexample Pack',
    legacyStyle: 'subtle',
    params: {
      'pacing.density': { type: 'number', min: 0, max: 1, step: 0.05, default: 0.5 },
      'dialogue.ratio': { type: 'number', min: 0, max: 1, step: 0.05, default: 0.5 },
      'detail.focus': {
        type: 'enum',
        options: ['environment', 'action', 'relation', 'clue'],
        default: 'action',
      },
      'persona.restraint': { type: 'number', min: 0, max: 1, step: 0.05, default: 0.5 },
      'narrative.suspense': { type: 'number', min: 0, max: 1, step: 0.05, default: 0.3 },
    },
    hooks: ['rankStoryCandidates', 'prompt'],
    requires: [],
  };
}

function makeVisualPack(id = 'test.visual.pack', packVersion = '1.0.0') {
  return {
    schema: 'p1.style_pack.v1',
    version: 1,
    id,
    packVersion,
    domain: 'visual',
    label: 'Visual Counterexample Pack',
    legacyStyle: null,
    params: {
      'render.palette': {
        type: 'select',
        options: ['neutral', 'warm_dusk', 'cool_mist', 'ink_paper', 'high_contrast'],
        default: 'neutral',
      },
      'render.cameraBias': {
        type: 'select',
        options: ['balanced', 'wide', 'medium', 'close', 'portrait', 'panel'],
        default: 'balanced',
      },
      'editorial.layout': {
        type: 'enum',
        options: ['standard', 'compact', 'spacious', 'split'],
        default: 'standard',
      },
    },
    hooks: ['direction_timeline', 'film_export'],
    requires: [],
  };
}

function makeInertCustomPack(id = 'test.inert.pack', packVersion = '1.0.0') {
  return {
    schema: 'p1.style_pack.v1',
    version: 1,
    id,
    packVersion,
    domain: 'narrative',
    label: 'Inert Shell Pack',
    legacyStyle: null,
    params: {
      'shell.noop': { type: 'number', min: 0, max: 1, default: 0.5 },
    },
    hooks: [],
    requires: [],
    compiler() {
      return {
        decision: { pacingDensity: 0.5 },
        prompt: [{ key: 'shell.fixed', rule: 'constant rule regardless of params', priority: 1 }],
      };
    },
  };
}

function assertMonotonicOutputs(lowEffect, highEffect) {
  assert.equal(lowEffect.ok, true);
  assert.equal(highEffect.ok, true);
  assert.notEqual(
    lowEffect.effectHash,
    highEffect.effectHash,
    'effectHash must differ for pacing.density 0.2 vs 0.9',
  );
  assert.ok(
    lowEffect.decision.pacingDensity < highEffect.decision.pacingDensity,
    'decision.pacingDensity must increase monotonically',
  );
  assert.ok(
    lowEffect.decision.candidateWeights.actionBeat < highEffect.decision.candidateWeights.actionBeat,
    'actionBeat weight must increase monotonically with pacing.density',
  );
  assert.ok(
    lowEffect.decision.candidateWeights.detailBeat > highEffect.decision.candidateWeights.detailBeat,
    'detailBeat weight must decrease monotonically with pacing.density',
  );
  assert.ok(
    lowEffect.render.shotRate < highEffect.render.shotRate,
    'render.shotRate must increase monotonically with pacing.density',
  );
  assert.notDeepEqual(
    lowEffect.prompt,
    highEffect.prompt,
    'structured prompt directives must differ for pacing.density 0.2 vs 0.9',
  );
}

test('T1 monotonicity: pacing.density 0.2 vs 0.9 produces strictly different outputs', (t) => {
  if (!compilerMod) {
    t.skip('pending H2 style_compiler.mjs');
    return;
  }
  const pack = makePacingPack();
  const low = compilerMod.compileStyleEffect(
    { packs: [{ packId: pack.id, packVersion: pack.packVersion, params: { 'pacing.density': 0.2 } }] },
    [pack],
  );
  const high = compilerMod.compileStyleEffect(
    { packs: [{ packId: pack.id, packVersion: pack.packVersion, params: { 'pacing.density': 0.9 } }] },
    [pack],
  );
  assertMonotonicOutputs(low, high);
});

test('T2 anti-shell: changing any declared param alters hash/decision/prompt/render; inert rejected', (t) => {
  if (!compilerMod) {
    t.skip('pending H2 style_compiler.mjs');
    return;
  }
  const pacingPack = makePacingPack();
  const visualPack = makeVisualPack();
  const probes = [
    { pack: pacingPack, key: 'pacing.density', a: 0.2, b: 0.8 },
    { pack: pacingPack, key: 'dialogue.ratio', a: 0.1, b: 0.9 },
    { pack: pacingPack, key: 'detail.focus', a: 'environment', b: 'clue' },
    { pack: pacingPack, key: 'persona.restraint', a: 0.1, b: 0.9 },
    { pack: pacingPack, key: 'narrative.suspense', a: 0.1, b: 0.9 },
    { pack: visualPack, key: 'render.palette', a: 'neutral', b: 'warm_dusk' },
    { pack: visualPack, key: 'render.cameraBias', a: 'wide', b: 'close' },
    { pack: visualPack, key: 'editorial.layout', a: 'compact', b: 'split' },
  ];

  for (const probe of probes) {
    const resA = compilerMod.compileStyleEffect(
      { packs: [{ packId: probe.pack.id, packVersion: probe.pack.packVersion, params: { [probe.key]: probe.a } }] },
      [probe.pack],
    );
    const resB = compilerMod.compileStyleEffect(
      { packs: [{ packId: probe.pack.id, packVersion: probe.pack.packVersion, params: { [probe.key]: probe.b } }] },
      [probe.pack],
    );
    assert.equal(resA.ok, true, `${probe.key}=${probe.a} should compile`);
    assert.equal(resB.ok, true, `${probe.key}=${probe.b} should compile`);
    const hashChanged = resA.effectHash !== resB.effectHash;
    const decisionChanged = JSON.stringify(resA.decision) !== JSON.stringify(resB.decision);
    const renderChanged = JSON.stringify(resA.render) !== JSON.stringify(resB.render);
    const promptChanged = JSON.stringify(resA.prompt) !== JSON.stringify(resB.prompt);
    assert.ok(
      hashChanged && (decisionChanged || renderChanged || promptChanged),
      `anti-shell failed: changing ${probe.key} (${probe.a} -> ${probe.b}) produced no effect delta`,
    );
  }

  const inertPack = makeInertCustomPack();
  const inertRes = compilerMod.compileStyleEffect(
    { packs: [{ packId: inertPack.id, packVersion: inertPack.packVersion, params: { 'shell.noop': 0.9 } }] },
    [inertPack],
    { checkInert: true },
  );
  assert.equal(inertRes.ok, false, 'inert shell parameter must be rejected');
  assert.equal(inertRes.code, 'STYLE_PARAM_INERT');
});

test('T3 determinism: identical inputs produce identical selectionHash and effectHash', (t) => {
  if (!compilerMod || !schemaMod) {
    t.skip('pending H1 style_pack_schema.mjs or H2 style_compiler.mjs');
    return;
  }
  const packA = makePacingPack();
  const packB = makeVisualPack();
  const selInput = {
    schema: schemaMod.STYLE_SELECTION_SCHEMA,
    version: schemaMod.STYLE_SCHEMA_VERSION,
    projectId: 'proj-alpha',
    scopeId: 'project:proj-alpha',
    packs: [
      {
        packId: packA.id,
        packVersion: packA.packVersion,
        enabled: true,
        params: { 'pacing.density': 0.65, 'dialogue.ratio': 0.35 },
      },
      {
        packId: packB.id,
        packVersion: packB.packVersion,
        enabled: true,
        params: { 'render.palette': 'cool_mist', 'editorial.layout': 'spacious' },
      },
    ],
  };
  const selInputReorderedKeys = {
    scopeId: 'project:proj-alpha',
    packs: [
      {
        params: { 'dialogue.ratio': 0.35, 'pacing.density': 0.65 },
        enabled: true,
        packVersion: packA.packVersion,
        packId: packA.id,
      },
      {
        params: { 'editorial.layout': 'spacious', 'render.palette': 'cool_mist' },
        enabled: true,
        packVersion: packB.packVersion,
        packId: packB.id,
      },
    ],
    projectId: 'proj-alpha',
    version: schemaMod.STYLE_SCHEMA_VERSION,
    schema: schemaMod.STYLE_SELECTION_SCHEMA,
  };

  assert.equal(
    schemaMod.hashStyleSelection(selInput),
    schemaMod.hashStyleSelection(selInputReorderedKeys),
    'selectionHash must be invariant under object key ordering',
  );

  const run1 = compilerMod.compileStyleEffect(selInput, [packA, packB]);
  const run2 = compilerMod.compileStyleEffect(selInputReorderedKeys, [packA, packB]);
  assert.equal(run1.ok, true);
  assert.equal(run2.ok, true);
  assert.equal(run1.selectionHash, run2.selectionHash);
  assert.equal(run1.effectHash, run2.effectHash);
  assert.deepEqual(run1.decision, run2.decision);
  assert.deepEqual(run1.prompt, run2.prompt);
  assert.deepEqual(run1.render, run2.render);
});

test('T4 disabled fallback: disabling all style packs matches default and leaves history unchanged', (t) => {
  if (!compilerMod) {
    t.skip('pending H2 style_compiler.mjs');
    return;
  }
  const packA = makePacingPack();
  const packB = makeVisualPack();
  const historicalWork = Object.freeze({
    id: 'work-legacy-001',
    title: 'Windblume Archive',
    chapters: [{ id: 'ch1', text: 'Original historical prose stays immutable.' }],
    meta: { legacyStyle: 'subtle', rev: 3 },
  });
  const historicalSnapshot = structuredClone(historicalWork);

  const defaultEffect = compilerMod.createDefaultStyleEffect();
  const emptyCompile = compilerMod.compileStyleEffect({ packs: [] }, [packA, packB]);
  const disabledCompile = compilerMod.compileStyleEffect(
    {
      selectionHash: 'sel-disabled-metadata-ignored',
      packs: [
        { packId: packA.id, packVersion: packA.packVersion, enabled: false, params: { 'pacing.density': 0.95 } },
        { packId: packB.id, packVersion: packB.packVersion, enabled: false, params: { 'render.palette': 'warm_dusk' } },
      ],
    },
    [packA, packB],
  );

  assert.equal(emptyCompile.ok, true);
  assert.equal(disabledCompile.ok, true);
  assert.equal(disabledCompile.appliedPacks.length, 0);
  assert.equal(disabledCompile.ignoredPacks.length, 2);
  assert.deepEqual(disabledCompile.decision, defaultEffect.decision);
  assert.deepEqual(disabledCompile.prompt, defaultEffect.prompt);
  assert.deepEqual(disabledCompile.render, defaultEffect.render);
  assert.deepEqual(disabledCompile.affectedOutputs, []);
  assert.equal(
    disabledCompile.effectHash,
    emptyCompile.effectHash,
    'disabling all packs must match empty packs:[] baseline effectHash',
  );
  assert.deepEqual(historicalWork, historicalSnapshot, 'historical work must remain byte-for-byte unchanged');

  if (builtinMod) {
    const builtins = builtinMod.listBuiltinStylePacks();
    assert.ok(builtins.length >= 7);
    const allBuiltinsDisabled = compilerMod.compileStyleEffect(
      {
        selectionHash: 'sel-all-builtins-disabled',
        packs: builtins.map((p) => ({
          packId: p.id,
          packVersion: p.packVersion,
          enabled: false,
          params: {},
        })),
      },
      builtins,
    );
    const builtinsEmpty = compilerMod.compileStyleEffect({ packs: [] }, builtins);
    assert.equal(allBuiltinsDisabled.ok, true);
    assert.equal(builtinsEmpty.ok, true);
    assert.equal(allBuiltinsDisabled.ignoredPacks.length, builtins.length);
    assert.equal(
      allBuiltinsDisabled.effectHash,
      builtinsEmpty.effectHash,
      'all builtin packs disabled must match empty packs:[] baseline effectHash',
    );
    const legacy = builtinMod.readLegacyStoryStylePreset({ enabled: false, rev: 2, history: [{ style: 'direct' }] });
    assert.equal(legacy.preferred, 'auto');
    assert.equal(legacy.pack, null);
  }
});

test('T5 referential integrity: missing pack reports STYLE_PACK_MISSING in compiler and store', (t) => {
  if (!compilerMod && !storeMod) {
    t.skip('pending H2 style_compiler.mjs and H3 style_store.mjs');
    return;
  }
  const knownPack = makePacingPack();
  const missingEntry = {
    packId: 'missing.ghost.pack',
    packVersion: '1.0.0',
    enabled: true,
    params: {},
  };

  if (compilerMod) {
    const res = compilerMod.compileStyleEffect({ packs: [missingEntry] }, [knownPack]);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'STYLE_PACK_MISSING');
  }

  if (storeMod) {
    const store = storeMod.createStyleStore();
    const res = store.apply({
      scope: { projectId: 'proj-ref', scopeId: 'project:proj-ref' },
      packs: [missingEntry],
      catalog: [knownPack],
      expectedRev: 0,
      reason: 'test missing pack',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'STYLE_PACK_MISSING');
    assert.equal(store.read({ projectId: 'proj-ref', scopeId: 'project:proj-ref' }), null);
  }
});

test('T6 append-only rollback: rollback appends a new rev and never deletes prior history entries', (t) => {
  if (!storeMod) {
    t.skip('pending H3 style_store.mjs');
    return;
  }
  const pack = makePacingPack();
  const scope = { projectId: 'proj-rb', scopeId: 'project:proj-rb' };
  const store = storeMod.createStyleStore();

  const r1 = store.apply({
    scope,
    packs: [{ packId: pack.id, packVersion: pack.packVersion, enabled: true, params: { 'pacing.density': 0.25 } }],
    catalog: [pack],
    expectedRev: 0,
    reason: 'rev1 low density',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.rev, 1);

  const r2 = store.apply({
    scope,
    packs: [{ packId: pack.id, packVersion: pack.packVersion, enabled: true, params: { 'pacing.density': 0.85 } }],
    catalog: [pack],
    expectedRev: 1,
    reason: 'rev2 high density',
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.rev, 2);
  assert.equal(r2.selection.history.length, 2);

  const rb = store.rollback({
    scope,
    expectedRev: 2,
    targetRev: 1,
    catalog: [pack],
    reason: 'rollback to rev1',
  });
  assert.equal(rb.ok, true);
  assert.equal(rb.persisted, true);
  assert.equal(rb.rev, 3, 'rollback must append rev 3 instead of resetting rev to 1');
  assert.equal(rb.selection.selectionHash, r1.selection.selectionHash);
  assert.equal(rb.selection.history.length, 3, 'history length must strictly grow on rollback');
  assert.deepEqual(rb.selection.history[0], r2.selection.history[0], 'rev1 history entry must stay intact');
  assert.deepEqual(rb.selection.history[1], r2.selection.history[1], 'rev2 history entry must stay intact');
  assert.equal(rb.selection.history[2].op, 'rollback');
  assert.equal(rb.selection.history[2].rollbackFromRev, 1);
  assert.equal(rb.selection.history[2].rev, 3);
});

test('T7 concurrency CAS: second write with stale expectedRev returns STYLE_REV_CONFLICT', (t) => {
  if (!storeMod) {
    t.skip('pending H3 style_store.mjs');
    return;
  }
  const pack = makePacingPack();
  const scope = { projectId: 'proj-cas', scopeId: 'project:proj-cas' };
  const store = storeMod.createStyleStore();

  const first = store.apply({
    scope,
    packs: [{ packId: pack.id, packVersion: pack.packVersion, enabled: true, params: { 'pacing.density': 0.3 } }],
    catalog: [pack],
    expectedRev: 0,
    reason: 'first writer wins',
  });
  assert.equal(first.ok, true);
  assert.equal(first.rev, 1);

  const second = store.apply({
    scope,
    packs: [{ packId: pack.id, packVersion: pack.packVersion, enabled: true, params: { 'pacing.density': 0.9 } }],
    catalog: [pack],
    expectedRev: 0,
    reason: 'stale second writer',
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'STYLE_REV_CONFLICT');
  assert.equal(second.expectedRev, 0);
  assert.equal(second.actualRev, 1);

  const persisted = store.read(scope);
  assert.equal(persisted.rev, 1);
  assert.equal(persisted.selectionHash, first.selection.selectionHash);
});

test('T8 undo checkpoint protection: applying style must not clear rp_undo_revision', (t) => {
  if (!storeMod) {
    t.skip('pending H3 style_store.mjs');
    return;
  }
  const serverSrc = readFileSync(resolve(ROOT, 'src/ui/mondstadt_rpg_server.mjs'), 'utf8');
  const rpDomainsMatch = serverSrc.match(/const\s+rpDomains\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/);
  assert.ok(rpDomainsMatch, 'rpDomains definition must exist in mondstadt_rpg_server.mjs');
  const rpDomainsBody = rpDomainsMatch[1];
  assert.ok(
    !rpDomainsBody.includes(storeMod.STYLE_KV_KEY),
    `${storeMod.STYLE_KV_KEY} must NOT be added to rpDomains (would wipe rp_undo_revision)`,
  );

  const undoKey = 'rp_undo_revision';
  const undoCheckpoint = { rev: 7, snapshotId: 'snap-undo-7', actor: 'player' };
  const adapter = storeMod.createInMemoryStyleAdapter({ [undoKey]: undoCheckpoint });
  const store = storeMod.createStyleStore(adapter);
  const pack = makePacingPack();
  const scope = { projectId: 'proj-undo', scopeId: 'project:proj-undo' };

  const applied = store.apply({
    scope,
    packs: [{ packId: pack.id, packVersion: pack.packVersion, enabled: true, params: { 'pacing.density': 0.7 } }],
    catalog: [pack],
    expectedRev: 0,
    reason: 'apply must preserve undo checkpoint',
  });
  assert.equal(applied.ok, true);
  assert.deepEqual(
    adapter.read(undoKey),
    undoCheckpoint,
    'rp_undo_revision must remain untouched after style apply',
  );
  assert.equal(
    storeMod.STYLE_KV_KEY,
    'style_selection_v1',
    'style KV key must match blueprint contract',
  );
});
