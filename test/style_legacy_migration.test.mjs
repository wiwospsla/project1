import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_DIMENSIONS,
  AUTHOR_PREFERENCE_SCHEMA,
  AUTHOR_PREFERENCE_VERSION,
  PREF_KV_KEY,
} from '../src/core/author_preference.mjs';
import { compileStyleEffect, computeStyleHash } from '../src/core/style_compiler.mjs';
import {
  BUILTIN_DIMENSIONS_PACK_ID,
  LEGACY_FREE_UNMAPPED_REASON,
  VERSION_UNSUPPORTED_CODE,
  normalizePreferenceSchemaVersion,
  projectLegacyFreeDimensions,
} from '../src/core/style_legacy_migration.mjs';

function makeFixtureStore() {
  return {
    schema: AUTHOR_PREFERENCE_SCHEMA,
    version: AUTHOR_PREFERENCE_VERSION,
    rev: 5,
    dimensions: [
      ...DEFAULT_DIMENSIONS.map((d) => ({ ...d, options: [...d.options], builtin: true })),
      {
        id: 'custom_mood',
        label: '自定义氛围',
        kind: 'free',
        options: ['清冷', '温暖'],
        description: '作者自建带选项维度',
        builtin: false,
      },
      {
        id: 'free_note',
        label: '自由备注',
        kind: 'free',
        options: [],
        description: '无受控选项的自由维度',
        builtin: false,
      },
    ],
    scopes: {
      'project:default': {
        scopeId: 'project:default',
        scopeType: 'project',
        scopeRef: 'default',
        label: '工程 default',
        enabled: true,
        rev: 3,
        values: {
          style: { value: 'subtle', source: 'explicit', seq: 1, turn: 2, active: true },
          pacing: { value: '紧凑', source: 'explicit', seq: 2, turn: 3, active: true },
          dialogue_density: { value: '留白较多', source: 'explicit', seq: 3, turn: 4, active: true },
          detail_focus: { value: '旧物线索', source: 'explicit', seq: 4, turn: 5, active: true },
          custom_mood: { value: '清冷', source: 'explicit', seq: 5, turn: 6, active: true },
          free_note: {
            value: '  保留前后空格与超长文本  '.repeat(12),
            source: 'explicit',
            seq: 6,
            turn: 7,
            active: true,
          },
        },
        history: [],
      },
      'work:w1': {
        scopeId: 'work:w1',
        scopeType: 'work',
        scopeRef: 'w1',
        label: '作品 w1',
        enabled: true,
        rev: 2,
        values: {
          pacing: { value: '极速跳切_超范围', source: 'explicit', seq: 1, turn: 8, active: true },
          detail_focus: { value: '关系张力', source: 'explicit', seq: 2, turn: 9, active: true },
          mystery_extra: { value: 42, source: 'explicit', seq: 3, turn: 10, active: true },
          inactive_dim: { value: '慢节奏', source: 'explicit', seq: 4, turn: 11, active: false },
          style: { value: 'auto', source: 'explicit', seq: 5, turn: 12, active: true },
        },
        history: [],
      },
    },
    feedback: [],
    revocations: [],
    evalRecords: [],
    blindPairs: [],
  };
}

test('3 builtin free dimensions map strictly by options onto builtin.narrative.dimensions', () => {
  const store = makeFixtureStore();
  const result = projectLegacyFreeDimensions(store, { preset: 'windblume' });

  const byKey = (scopeId, dimId) => result.mapped.find((m) => m.scopeId === scopeId && m.dimensionId === dimId);

  assert.deepEqual(byKey('project:default', 'pacing'), {
    scopeId: 'project:default',
    dimensionId: 'pacing',
    packId: BUILTIN_DIMENSIONS_PACK_ID,
    paramId: 'pacing',
    value: '紧凑',
  });
  assert.deepEqual(byKey('project:default', 'dialogue_density'), {
    scopeId: 'project:default',
    dimensionId: 'dialogue_density',
    packId: BUILTIN_DIMENSIONS_PACK_ID,
    paramId: 'dialogue_density',
    value: '留白较多',
  });
  assert.deepEqual(byKey('project:default', 'detail_focus'), {
    scopeId: 'project:default',
    dimensionId: 'detail_focus',
    packId: BUILTIN_DIMENSIONS_PACK_ID,
    paramId: 'detail_focus',
    value: '旧物线索',
  });
  assert.deepEqual(byKey('work:w1', 'detail_focus'), {
    scopeId: 'work:w1',
    dimensionId: 'detail_focus',
    packId: BUILTIN_DIMENSIONS_PACK_ID,
    paramId: 'detail_focus',
    value: '关系张力',
  });
  // Enum style maps to legacy narrative pack; 'auto' produces no pack entry.
  assert.deepEqual(byKey('project:default', 'style'), {
    scopeId: 'project:default',
    dimensionId: 'style',
    packId: 'builtin.narrative.subtle',
    paramId: 'style',
    value: 'subtle',
  });
  assert.equal(byKey('work:w1', 'style'), undefined);
  // Inactive values are skipped.
  assert.equal(byKey('work:w1', 'inactive_dim'), undefined);
  assert.equal(result.legacyPreset, null);
});

test('custom free dims, empty options dims, and out-of-range values go to unmapped verbatim', () => {
  const store = makeFixtureStore();
  const longRawValue = store.scopes['project:default'].values.free_note.value;
  const result = projectLegacyFreeDimensions(store, {
    preset: 'windblume',
    legacyStoryStyle: {
      enabled: true,
      rev: 4,
      history: [{ style: 'subtle', turn: 1 }, { style: 'echo', turn: 2 }],
    },
  });

  const findUnmapped = (scopeId, dimId) => result.unmapped.find((u) => u.scopeId === scopeId && u.dimensionId === dimId);

  const customMood = findUnmapped('project:default', 'custom_mood');
  assert.ok(customMood);
  assert.equal(customMood.reason, LEGACY_FREE_UNMAPPED_REASON);
  assert.equal(customMood.label, '自定义氛围');
  assert.equal(customMood.value, '清冷');

  const freeNote = findUnmapped('project:default', 'free_note');
  assert.ok(freeNote);
  assert.equal(freeNote.reason, LEGACY_FREE_UNMAPPED_REASON);
  assert.equal(freeNote.label, '自由备注');
  assert.equal(freeNote.value, longRawValue);
  assert.equal(freeNote.value.length, longRawValue.length);

  const outOfRange = findUnmapped('work:w1', 'pacing');
  assert.ok(outOfRange);
  assert.equal(outOfRange.reason, LEGACY_FREE_UNMAPPED_REASON);
  assert.equal(outOfRange.label, '节奏密度');
  assert.equal(outOfRange.value, '极速跳切_超范围');

  const unknownExtra = findUnmapped('work:w1', 'mystery_extra');
  assert.ok(unknownExtra);
  assert.equal(unknownExtra.reason, LEGACY_FREE_UNMAPPED_REASON);
  assert.equal(unknownExtra.value, 42);
  assert.equal(typeof unknownExtra.value, 'number');

  // Legacy preset projection preserves history without mutating legacyStoryStyle.
  assert.ok(result.legacyPreset);
  assert.equal(result.legacyPreset.kvKey, 'story_style:windblume');
  assert.equal(result.legacyPreset.preferred, 'echo');
  assert.equal(result.legacyPreset.history.length, 2);
});

test('strict option matching distinguishes string vs number types', () => {
  const store = {
    dimensions: [
      { id: 'num_dim', label: '数字维', kind: 'free', options: [1, 2, 3] },
    ],
    scopes: {
      'project:p': {
        scopeId: 'project:p',
        scopeType: 'project',
        scopeRef: 'p',
        enabled: true,
        values: {
          num_dim: { value: '1', active: true },
        },
      },
    },
  };
  const result = projectLegacyFreeDimensions(store);
  assert.equal(result.mapped.length, 0);
  assert.equal(result.unmapped.length, 1);
  assert.equal(result.unmapped[0].value, '1');
  assert.equal(result.unmapped[0].reason, 'legacy_free_unmapped');
});

test('projection does not mutate inputs and returns no writeback payloads', () => {
  const store = makeFixtureStore();
  const legacyStoryStyle = {
    enabled: true,
    rev: 2,
    history: [{ style: 'direct', turn: 1 }],
  };
  const storeBefore = structuredClone(store);
  const legacyBefore = structuredClone(legacyStoryStyle);

  const result = projectLegacyFreeDimensions(store, { preset: 'windblume', legacyStoryStyle });

  assert.deepEqual(store, storeBefore);
  assert.deepEqual(legacyStoryStyle, legacyBefore);

  assert.deepEqual(Object.keys(result).sort(), ['legacyPreset', 'mapped', 'unmapped']);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(PREF_KV_KEY), false);
  assert.equal(serialized.includes('"writeBack"'), false);
  assert.equal(serialized.includes('"patch"'), false);
});

test('unmapped values never appear in compiled prompt or style hash inputs', () => {
  const sentinelA = 'UNMAPPED_SENTINEL_ALPHA_9911';
  const sentinelB = 'UNMAPPED_SENTINEL_BETA_2288';
  const makeStoreWithUnmapped = (freeText) => ({
    schema: AUTHOR_PREFERENCE_SCHEMA,
    version: AUTHOR_PREFERENCE_VERSION,
    dimensions: [
      ...DEFAULT_DIMENSIONS.map((d) => ({ ...d, options: [...d.options], builtin: true })),
      { id: 'free_note', label: '自由备注', kind: 'free', options: [] },
    ],
    scopes: {
      'project:default': {
        scopeId: 'project:default',
        scopeType: 'project',
        scopeRef: 'default',
        enabled: true,
        values: {
          style: { value: 'subtle', active: true },
          free_note: { value: freeText, active: true },
        },
      },
    },
  });

  const projA = projectLegacyFreeDimensions(makeStoreWithUnmapped(sentinelA));
  const projB = projectLegacyFreeDimensions(makeStoreWithUnmapped(sentinelB));

  assert.equal(projA.unmapped.length, 1);
  assert.equal(projA.unmapped[0].value, sentinelA);
  assert.equal(projB.unmapped.length, 1);
  assert.equal(projB.unmapped[0].value, sentinelB);

  const toSelection = (proj) => ({
    packs: proj.mapped
      .filter((m) => m.packId === 'builtin.narrative.subtle')
      .map((m) => ({ packId: m.packId, packVersion: '1.0.0', enabled: true, params: {} })),
  });
  const selA = toSelection(projA);
  const selB = toSelection(projB);

  const hashA = computeStyleHash(selA);
  const hashB = computeStyleHash(selB);
  assert.equal(hashA, hashB);

  const packDef = {
    id: 'builtin.narrative.subtle',
    packVersion: '1.0.0',
    domain: 'narrative',
    legacyStyle: 'subtle',
    params: [],
  };
  const effA = compileStyleEffect(selA, [packDef]);
  const effB = compileStyleEffect(selB, [packDef]);
  assert.equal(effA.ok, true);
  assert.equal(effB.ok, true);
  assert.equal(effA.effectHash, effB.effectHash);
  assert.equal(effA.selectionHash, effB.selectionHash);
  assert.equal(JSON.stringify(effA.prompt).includes(sentinelA), false);
  assert.equal(JSON.stringify(effB.prompt).includes(sentinelB), false);
});

test('normalizePreferenceSchemaVersion accepts 1.0.0 and integer 1 and rejects others', () => {
  assert.equal(normalizePreferenceSchemaVersion('1.0.0'), 1);
  assert.equal(normalizePreferenceSchemaVersion(' 1.0.0 '), 1);
  assert.equal(normalizePreferenceSchemaVersion(1), 1);

  const unsupported = [
    null,
    undefined,
    '',
    '1',
    '1.0',
    '1.0.1',
    '2.0.0',
    '1.0.0-alpha',
    0,
    2,
    1.5,
    NaN,
    Infinity,
    true,
    {},
    [],
  ];
  for (const val of unsupported) {
    assert.deepEqual(normalizePreferenceSchemaVersion(val), {
      ok: false,
      code: VERSION_UNSUPPORTED_CODE,
    }, `expected VERSION_UNSUPPORTED for ${String(val)}`);
  }
});

test('style_legacy_migration.mjs satisfies purity and line-length hard gates', () => {
  const src = readFileSync(new URL('../src/core/style_legacy_migration.mjs', import.meta.url), 'utf8');
  for (const banned of ['node:fs', 'node:sqlite', 'Date.now', 'Math.random', 'globalThis']) {
    assert.equal(src.includes(banned), false, `banned literal found: ${banned}`);
  }
  const lines = src.split(new RegExp('\\r?\\n'));
  for (let i = 0; i < lines.length; i += 1) {
    assert.ok(lines[i].length <= 140, `line ${i + 1} exceeds 140 chars (${lines[i].length})`);
  }
});
