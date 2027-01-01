import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STYLE_COMPILER_REV,
  STYLE_EFFECT_SCHEMA,
  compileStyleEffect,
  createDefaultStyleEffect,
} from '../src/core/style_compiler.mjs';
import { listBuiltinStylePacks } from '../src/core/style_builtin_packs.mjs';

const pacingPack = {
  id: 'pack_pacing',
  packVersion: '1.0.0',
  domain: 'narrative',
  label: '节奏控制',
  legacyStyle: 'subtle',
  params: {
    'pacing.density': { type: 'number', min: 0, max: 1, default: 0.5 },
    'dialogue.ratio': { type: 'number', min: 0, max: 1, default: 0.5 },
    'detail.focus': { type: 'enum', options: ['environment', 'action', 'relation', 'clue'], default: 'action' },
  },
};

const visualPack = {
  id: 'pack_visual',
  packVersion: '1.0.0',
  domain: 'visual',
  label: '演出视听',
  params: {
    'render.transition': { type: 'enum', options: ['fade', 'cut', 'page', 'wipe'], default: 'fade' },
    'render.motion': { type: 'enum', options: ['none', 'ken_burns', 'zoom_out', 'drift'], default: 'none' },
    'render.subtitleMode': { type: 'enum', options: ['fade', 'instant'], default: 'fade' },
    'render.palette': { type: 'enum', options: ['neutral', 'warm_dusk', 'cool_mist', 'ink_paper', 'high_contrast'], default: 'neutral' },
    'render.cameraBias': { type: 'enum', options: ['balanced', 'wide', 'medium', 'close', 'portrait', 'panel'], default: 'balanced' },
  },
};

test('T1 monotonicity: pacing.density 0.2 vs 0.9 produces distinct decision weights and shotRate', () => {
  const low = compileStyleEffect(
    { packs: [{ packId: 'pack_pacing', enabled: true, params: { 'pacing.density': 0.2 } }] },
    [pacingPack],
  );
  const high = compileStyleEffect(
    { packs: [{ packId: 'pack_pacing', enabled: true, params: { 'pacing.density': 0.9 } }] },
    [pacingPack],
  );
  assert.equal(low.ok, true);
  assert.equal(high.ok, true);
  assert.equal(low.schema, STYLE_EFFECT_SCHEMA);
  assert.equal(low.compilerRev, STYLE_COMPILER_REV);
  assert.notEqual(low.effectHash, high.effectHash);
  assert.ok(high.decision.pacingDensity > low.decision.pacingDensity);
  assert.ok(high.decision.candidateWeights.actionBeat > low.decision.candidateWeights.actionBeat);
  assert.ok(high.decision.candidateWeights.detailBeat < low.decision.candidateWeights.detailBeat);
  assert.ok(high.render.shotRate > low.render.shotRate);
  assert.ok(low.affectedOutputs.includes('decision'));
  assert.ok(low.affectedOutputs.includes('prompt'));
  assert.ok(low.affectedOutputs.includes('render'));
});

test('T2 inert detection: param without consumer or unchanged custom compiler returns STYLE_PARAM_INERT', () => {
  const deadBuiltinPack = {
    id: 'pack_dead_builtin',
    packVersion: '1.0.0',
    domain: 'narrative',
    params: {
      'mystery.nop': { type: 'number', min: 0, max: 1, default: 0.3 },
    },
  };
  const r1 = compileStyleEffect(
    { packs: [{ packId: 'pack_dead_builtin', enabled: true, params: { 'mystery.nop': 0.8 } }] },
    [deadBuiltinPack],
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'STYLE_PARAM_INERT');

  const shellCustomPack = {
    id: 'pack_shell',
    packVersion: '1.0.0',
    domain: 'narrative',
    params: {
      'shell.knob': { type: 'number', min: 0, max: 1, default: 0.2 },
    },
    compiler: () => ({
      decision: { restraintBias: 0.7 },
      prompt: [{ key: 'fixed', rule: 'always same' }],
    }),
  };
  const r2 = compileStyleEffect(
    { packs: [{ packId: 'pack_shell', enabled: true, params: { 'shell.knob': 0.9 } }] },
    [shellCustomPack],
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'STYLE_PARAM_INERT');

  const undeclared = compileStyleEffect(
    { packs: [{ packId: 'pack_pacing', enabled: true, params: { 'ghost.param': 1 } }] },
    [pacingPack],
  );
  assert.equal(undeclared.ok, false);
  assert.equal(undeclared.code, 'STYLE_PARAM_INERT');
});

test('T3 determinism: compiling the same input twice yields identical effectHash and payload', () => {
  const selection = {
    packs: [
      { packId: 'pack_pacing', enabled: true, params: { 'pacing.density': 0.7, 'detail.focus': 'clue' } },
      { packId: 'pack_visual', enabled: true, params: { 'render.transition': 'wipe', 'render.palette': 'ink_paper' } },
    ],
  };
  const a = compileStyleEffect(selection, [pacingPack, visualPack]);
  const b = compileStyleEffect(selection, [pacingPack, visualPack]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.effectHash, b.effectHash);
  assert.equal(a.selectionHash, b.selectionHash);
  assert.deepEqual(a, b);
});

test('T4 fallback when disabled or empty: matches default baseline effect', () => {
  const baseline = createDefaultStyleEffect();
  const empty = compileStyleEffect({ packs: [] }, [pacingPack, visualPack]);
  const allDisabled = compileStyleEffect(
    {
      packs: [
        { packId: 'pack_pacing', enabled: false, params: { 'pacing.density': 0.95 } },
        { packId: 'pack_visual', enabled: false, params: { 'render.transition': 'cut' } },
      ],
    },
    [pacingPack, visualPack],
  );
  assert.equal(empty.ok, true);
  assert.equal(allDisabled.ok, true);
  assert.deepEqual(empty.decision, baseline.decision);
  assert.deepEqual(empty.prompt, baseline.prompt);
  assert.deepEqual(empty.render, baseline.render);
  assert.deepEqual(empty.affectedOutputs, []);
  assert.deepEqual(allDisabled.decision, baseline.decision);
  assert.deepEqual(allDisabled.prompt, baseline.prompt);
  assert.deepEqual(allDisabled.render, baseline.render);
  assert.equal(empty.effectHash, allDisabled.effectHash);
});

test('all 8 builtin packs disabled match empty packs:[] baseline effectHash regardless of selectionHash', () => {
  const builtins = listBuiltinStylePacks();
  assert.equal(builtins.length, 8);
  const empty = compileStyleEffect({ packs: [] }, builtins);
  const allDisabled = compileStyleEffect(
    {
      selectionHash: 'external-selection-hash-with-disabled-packs',
      packs: builtins.map((p) => ({
        packId: p.id,
        packVersion: p.packVersion,
        enabled: false,
        params: {},
      })),
    },
    builtins,
  );
  assert.equal(empty.ok, true);
  assert.equal(allDisabled.ok, true);
  assert.equal(allDisabled.appliedPacks.length, 0);
  assert.equal(allDisabled.ignoredPacks.length, 8);
  assert.deepEqual(allDisabled.decision, empty.decision);
  assert.deepEqual(allDisabled.prompt, empty.prompt);
  assert.deepEqual(allDisabled.render, empty.render);
  assert.deepEqual(allDisabled.affectedOutputs, []);
  assert.equal(allDisabled.effectHash, empty.effectHash);
  assert.notEqual(allDisabled.selectionHash, empty.selectionHash);
});

test('effectHash is deterministic and independent of object key order and selectionHash metadata', () => {
  const a = compileStyleEffect(
    {
      selectionHash: 'sel-a',
      packs: [{ packId: 'pack_pacing', enabled: true, params: { 'pacing.density': 0.7, 'detail.focus': 'clue' } }],
    },
    [pacingPack],
  );
  const b = compileStyleEffect(
    {
      packs: [{ params: { 'detail.focus': 'clue', 'pacing.density': 0.7 }, enabled: true, packId: 'pack_pacing' }],
      selectionHash: 'sel-b',
    },
    [pacingPack],
  );
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.effectHash, b.effectHash);
  assert.notEqual(a.selectionHash, b.selectionHash);
});

test('ordered layering: later enabled pack overrides earlier render/decision values', () => {
  const v1 = {
    ...visualPack,
    id: 'pack_visual_base',
  };
  const v2 = {
    ...visualPack,
    id: 'pack_visual_override',
  };
  const eff = compileStyleEffect(
    {
      packs: [
        { packId: 'pack_visual_base', enabled: true, params: { 'render.transition': 'fade', 'render.palette': 'cool_mist' } },
        { packId: 'pack_visual_override', enabled: true, params: { 'render.transition': 'cut', 'render.cameraBias': 'close' } },
      ],
    },
    [v1, v2],
  );
  assert.equal(eff.ok, true);
  assert.equal(eff.render.transition, 'cut');
  assert.equal(eff.render.cameraBias, 'close');
  assert.deepEqual(eff.appliedPacks.map((p) => p.packId), ['pack_visual_base', 'pack_visual_override']);
});

test('invalid transition is rejected explicitly', () => {
  const badEnumPack = {
    id: 'pack_bad_transition',
    packVersion: '1.0.0',
    domain: 'visual',
    params: {
      'render.transition': { type: 'enum', options: ['fade', 'zoom_spin'], default: 'fade' },
    },
  };
  const res = compileStyleEffect(
    { packs: [{ packId: 'pack_bad_transition', enabled: true, params: { 'render.transition': 'zoom_spin' } }] },
    [badEnumPack],
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'STYLE_INVALID_TRANSITION');

  const resFromHook = compileStyleEffect(
    { packs: [{ packId: 'pack_hook_bad', enabled: true, params: {} }] },
    [{
      id: 'pack_hook_bad',
      packVersion: '1.0.0',
      domain: 'visual',
      params: {},
      compiler: () => ({ render: { transition: 'spiral' } }),
    }],
  );
  assert.equal(resFromHook.ok, false);
  assert.equal(resFromHook.code, 'STYLE_INVALID_TRANSITION');
});
