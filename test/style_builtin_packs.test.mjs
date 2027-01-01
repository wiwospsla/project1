import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DIMENSIONS } from '../src/core/author_preference.mjs';
import {
  ALLOWED_STYLE_PARAM_TYPES,
  BUILTIN_STYLE_DOMAINS,
  LEGACY_STYLES,
  STYLE_PACK_SCHEMA,
  STYLE_PACK_VERSION,
  findBuiltinStylePack,
  legacyStoryStyleKvKey,
  legacyStyleToPack,
  listBuiltinStylePacks,
  readLegacyStoryStylePreset,
} from '../src/core/style_builtin_packs.mjs';

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ALLOWED_TYPES = new Set(ALLOWED_STYLE_PARAM_TYPES);
const ALLOWED_DOMAINS = new Set(BUILTIN_STYLE_DOMAINS);

test('listBuiltinStylePacks returns valid p1.style_pack.v1 entries across all four domains', () => {
  const packs = listBuiltinStylePacks();
  assert.ok(Array.isArray(packs) && packs.length >= 7, 'should expose all builtin packs');

  const seenKeys = new Set();
  const seenDomains = new Set();

  for (const pack of packs) {
    assert.equal(pack.schema, STYLE_PACK_SCHEMA);
    assert.equal(pack.version, STYLE_PACK_VERSION);
    assert.equal(typeof pack.id, 'string');
    assert.ok(pack.id.length > 0);
    assert.match(pack.packVersion, SEMVER_RE);
    assert.ok(ALLOWED_DOMAINS.has(pack.domain), `invalid domain: ${pack.domain}`);
    assert.equal(typeof pack.label, 'string');
    assert.ok(pack.label.length > 0);
    assert.ok(pack.legacyStyle === null || LEGACY_STYLES.includes(pack.legacyStyle));
    assert.ok(Array.isArray(pack.params) && pack.params.length > 0);
    assert.ok(Array.isArray(pack.hooks) && pack.hooks.length > 0);
    assert.ok(Array.isArray(pack.requires));
    assert.ok(pack.effects && typeof pack.effects === 'object');
    assert.equal(Object.isFrozen(pack), true);

    const refKey = `${pack.id}@${pack.packVersion}`;
    assert.equal(seenKeys.has(refKey), false, `duplicate pack ref: ${refKey}`);
    seenKeys.add(refKey);
    seenDomains.add(pack.domain);

    const paramIds = new Set();
    for (const param of pack.params) {
      assert.equal(typeof param.id, 'string');
      assert.ok(param.id.length > 0);
      assert.equal(paramIds.has(param.id), false, `duplicate param ${param.id} in ${pack.id}`);
      paramIds.add(param.id);
      assert.ok(ALLOWED_TYPES.has(param.type), `disallowed param type ${param.type} in ${pack.id}.${param.id}`);
      assert.notEqual(param.type, 'free');
      assert.notEqual(param.type, 'text');
      assert.notEqual(param.type, 'string');

      if (param.type === 'number') {
        assert.equal(typeof param.min, 'number');
        assert.equal(typeof param.max, 'number');
        assert.ok(param.min < param.max);
        assert.equal(typeof param.default, 'number');
        assert.ok(param.default >= param.min && param.default <= param.max);
      } else if (param.type === 'boolean') {
        assert.equal(typeof param.default, 'boolean');
      } else {
        assert.ok(Array.isArray(param.options) && param.options.length >= 2);
        assert.ok(param.options.includes(param.default));
      }
    }
  }

  for (const domain of BUILTIN_STYLE_DOMAINS) {
    assert.ok(seenDomains.has(domain), `missing builtin pack for domain: ${domain}`);
  }
});

test('mutating the returned array from listBuiltinStylePacks does not alter catalog', () => {
  const first = listBuiltinStylePacks();
  const originalLen = first.length;
  first.pop();
  assert.equal(listBuiltinStylePacks().length, originalLen);
});

test('legacyStyleToPack maps subtle, direct, and echo cleanly and ignores auto or unknown values', () => {
  for (const style of LEGACY_STYLES) {
    const pack = legacyStyleToPack(style);
    assert.ok(pack, `expected pack for legacy style ${style}`);
    assert.equal(pack.legacyStyle, style);
    assert.equal(pack.domain, 'narrative');
    assert.equal(pack.schema, STYLE_PACK_SCHEMA);
  }
  assert.equal(legacyStyleToPack(' DIRECT ').legacyStyle, 'direct');
  assert.equal(legacyStyleToPack('auto'), null);
  assert.equal(legacyStyleToPack(''), null);
  assert.equal(legacyStyleToPack('unknown'), null);
  assert.equal(legacyStyleToPack(null), null);
});

test('findBuiltinStylePack resolves by id with optional exact packVersion matching', () => {
  const subtle = findBuiltinStylePack('builtin.narrative.subtle');
  assert.ok(subtle);
  assert.equal(subtle.legacyStyle, 'subtle');

  const exact = findBuiltinStylePack('builtin.narrative.echo', '1.0.0');
  assert.ok(exact);
  assert.equal(exact.id, 'builtin.narrative.echo');

  assert.equal(findBuiltinStylePack('builtin.narrative.echo', '9.9.9'), null);
  assert.equal(findBuiltinStylePack('builtin.missing.pack'), null);
  assert.equal(findBuiltinStylePack(''), null);
});

test('builtin.narrative.dimensions wraps all 4 author_preference DEFAULT_DIMENSIONS as controlled params', () => {
  const pack = findBuiltinStylePack('builtin.narrative.dimensions');
  assert.ok(pack);
  assert.equal(pack.domain, 'narrative');
  assert.equal(pack.legacyStyle, null);

  const expectedIds = DEFAULT_DIMENSIONS.map((d) => d.id);
  const actualIds = pack.params.map((p) => p.id);
  assert.deepEqual(actualIds, expectedIds);

  for (const dim of DEFAULT_DIMENSIONS) {
    const param = pack.params.find((p) => p.id === dim.id);
    assert.ok(param);
    assert.ok(ALLOWED_TYPES.has(param.type));
    assert.deepEqual(param.options, dim.options);
  }
});

test('readLegacyStoryStylePreset keeps story_style:scopeId compatible without dropping old history', () => {
  const saved = {
    enabled: true,
    rev: 4,
    history: [
      { style: 'subtle', turn: 1 },
      { style: 'echo', turn: 2 },
      { style: 'echo', turn: 3 },
    ],
  };
  const preset = readLegacyStoryStylePreset(saved, 'windblume');
  assert.equal(preset.kvKey, legacyStoryStyleKvKey('windblume'));
  assert.equal(preset.kvKey, 'story_style:windblume');
  assert.equal(preset.layer, 'legacy_preset');
  assert.equal(preset.isLegacyFallback, true);
  assert.equal(preset.enabled, true);
  assert.equal(preset.rev, 4);
  assert.equal(preset.preferred, 'echo');
  assert.deepEqual(preset.counts, { subtle: 1, direct: 0, echo: 2 });
  assert.equal(preset.history.length, 3);
  assert.equal(preset.pack?.id, 'builtin.narrative.echo');

  const disabled = readLegacyStoryStylePreset({ enabled: false, rev: 1, history: [{ style: 'direct' }] }, 'dsmp_s2');
  assert.equal(disabled.kvKey, 'story_style:dsmp_s2');
  assert.equal(disabled.preferred, 'auto');
  assert.equal(disabled.pack, null);
  assert.equal(disabled.history.length, 1);
  assert.deepEqual(disabled.counts, { subtle: 0, direct: 1, echo: 0 });
});
