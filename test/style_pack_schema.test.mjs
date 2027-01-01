import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  STYLE_PACK_SCHEMA,
  STYLE_SELECTION_SCHEMA,
  STYLE_EFFECT_SCHEMA,
  STYLE_SCHEMA_VERSION,
  STYLE_DOMAINS,
  STYLE_PARAM_TYPES,
  validateStylePack,
  validateStyleSelection,
  validateStyleEffect,
  hashStyleSelection,
  hashStyleEffect,
  upcastStyleSchema,
} from '../src/core/style_pack_schema.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

function makeValidPack(overrides = {}) {
  return {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    id: 'narrative.core.subtle',
    packVersion: '1.2.0',
    domain: 'narrative',
    label: '含蓄叙事包',
    legacyStyle: 'subtle',
    params: {
      density: { type: 'number', min: 0, max: 1, step: 0.1, default: 0.5 },
      pacing: { type: 'select', options: ['slow', 'balanced', 'tight'], default: 'balanced' },
      showSubtext: { type: 'boolean', default: true },
      focus: { type: 'enum', options: ['setting', 'action', 'dialogue'], default: 'action' },
    },
    hooks: { preCompile: 'normalizePacing' },
    requires: ['persona.base@1.0.0'],
    ...overrides,
  };
}

function makeValidSelection(overrides = {}) {
  const base = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    rev: 1,
    projectId: 'proj-alpha',
    scopeId: 'work:chap-1',
    packs: [
      {
        ref: 'narrative.core.subtle@1.2.0',
        packId: 'narrative.core.subtle',
        packVersion: '1.2.0',
        enabled: true,
        params: { density: 0.6, pacing: 'slow', showSubtext: true },
      },
    ],
    history: [
      { rev: 0, action: 'init', selectionHash: '0'.repeat(64) },
      { rev: 1, action: 'apply', selectionHash: '1'.repeat(64) },
    ],
    ...overrides,
  };
  return {
    ...base,
    selectionHash: overrides.selectionHash !== undefined ? overrides.selectionHash : hashStyleSelection(base),
  };
}

function makeValidEffect(overrides = {}) {
  const base = {
    schema: STYLE_EFFECT_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    selectionHash: 'a'.repeat(64),
    compilerRev: 'style-compiler-v1',
    decision: { weights: { subtle: 0.8, direct: 0.2 }, pacingScore: 0.4 },
    prompt: [
      { role: 'directive', domain: 'narrative', key: 'pacing', value: 'slow' },
      { role: 'constraint', domain: 'narrative', key: 'showSubtext', value: true },
    ],
    render: { transition: 'fade', motion: 'gentle', subtitleMode: 'line' },
    affectedOutputs: ['story_candidates', 'prompt_sections', 'film_render'],
    ...overrides,
  };
  return {
    ...base,
    effectHash: overrides.effectHash !== undefined ? overrides.effectHash : hashStyleEffect(base),
  };
}

test('validateStylePack accepts all four domains and controlled param types', () => {
  assert.deepEqual([...STYLE_DOMAINS], ['narrative', 'persona', 'visual', 'editorial']);
  assert.deepEqual([...STYLE_PARAM_TYPES], ['number', 'select', 'boolean', 'enum']);
  for (const domain of STYLE_DOMAINS) {
    const res = validateStylePack(makeValidPack({ domain, id: `${domain}.pack` }));
    assert.equal(res.ok, true);
    assert.equal(res.code, 'OK');
  }
});

test('validateStylePack rejects free-text adjective parameters', () => {
  for (const badType of ['string', 'text', 'free', 'free_text', 'freetext', 'textarea', 'prompt']) {
    const res = validateStylePack(makeValidPack({
      params: { tone: { type: badType, default: 'melancholic' } },
    }));
    assert.equal(res.ok, false, `expected ${badType} to be rejected`);
    assert.equal(res.code, 'STYLE_PARAM_FREE_TEXT_FORBIDDEN');
  }
  const bareString = validateStylePack(makeValidPack({
    params: { mood: 'dreamy and poetic' },
  }));
  assert.equal(bareString.ok, false);
  assert.equal(bareString.code, 'STYLE_PARAM_FREE_TEXT_FORBIDDEN');
});

test('validateStylePack rejects invalid param types and malformed specs', () => {
  const badType = validateStylePack(makeValidPack({
    params: { custom: { type: 'slider' } },
  }));
  assert.equal(badType.ok, false);
  assert.equal(badType.code, 'STYLE_PARAM_TYPE_INVALID');

  const badRange = validateStylePack(makeValidPack({
    params: { density: { type: 'number', min: 10, max: 2 } },
  }));
  assert.equal(badRange.ok, false);
  assert.equal(badRange.code, 'STYLE_PARAM_RANGE_INVALID');

  const badDefault = validateStylePack(makeValidPack({
    params: { density: { type: 'number', min: 0, max: 1, default: 2 } },
  }));
  assert.equal(badDefault.ok, false);
  assert.equal(badDefault.code, 'STYLE_PARAM_DEFAULT_INVALID');

  const emptyOpts = validateStylePack(makeValidPack({
    params: { mode: { type: 'select', options: [] } },
  }));
  assert.equal(emptyOpts.ok, false);
  assert.equal(emptyOpts.code, 'STYLE_PARAM_OPTIONS_INVALID');

  const dupOpts = validateStylePack(makeValidPack({
    params: { mode: { type: 'enum', options: ['a', 'a'] } },
  }));
  assert.equal(dupOpts.ok, false);
  assert.equal(dupOpts.code, 'STYLE_PARAM_OPTIONS_DUPLICATE');

  const badVer = validateStylePack(makeValidPack({ packVersion: 'v1.0' }));
  assert.equal(badVer.ok, false);
  assert.equal(badVer.code, 'STYLE_PACK_VERSION_INVALID');

  const badDomain = validateStylePack(makeValidPack({ domain: 'audio' }));
  assert.equal(badDomain.ok, false);
  assert.equal(badDomain.code, 'STYLE_PACK_DOMAIN_INVALID');

  const badReq = validateStylePack(makeValidPack({ requires: ['broken@notsemver'] }));
  assert.equal(badReq.ok, false);
  assert.equal(badReq.code, 'STYLE_PACK_REQUIRES_INVALID');
});

test('validateStyleSelection checks packId@packVersion refs and hash verification', () => {
  const sel = makeValidSelection();
  const ok = validateStyleSelection(sel, { verifyHash: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'OK');

  const mismatch = makeValidSelection({
    packs: [{ ref: 'a.b@1.0.0', packId: 'a.c', packVersion: '1.0.0', params: {} }],
  });
  const resMismatch = validateStyleSelection(mismatch);
  assert.equal(resMismatch.ok, false);
  assert.equal(resMismatch.code, 'STYLE_SELECTION_PACK_REF_MISMATCH');

  const tampered = { ...sel, selectionHash: 'f'.repeat(64) };
  const resTamper = validateStyleSelection(tampered, { verifyHash: true });
  assert.equal(resTamper.ok, false);
  assert.equal(resTamper.code, 'STYLE_SELECTION_HASH_MISMATCH');
});

test('hashStyleSelection is deterministic and key-order independent', () => {
  const selA = {
    schema: STYLE_SELECTION_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    rev: 1,
    projectId: 'proj-alpha',
    scopeId: 'work:chap-1',
    packs: [
      {
        packId: 'p1',
        packVersion: '1.0.0',
        enabled: true,
        params: { a: 1, b: true, c: 'slow' },
      },
    ],
    history: [{ rev: 0, action: 'init' }],
  };
  const selB = {
    history: [{ rev: 0, action: 'init' }, { rev: 2, action: 'reapply' }],
    packs: [
      {
        params: { c: 'slow', a: 1, b: true },
        enabled: true,
        packVersion: '1.0.0',
        packId: 'p1',
      },
    ],
    scopeId: 'work:chap-1',
    projectId: 'proj-alpha',
    version: STYLE_SCHEMA_VERSION,
    rev: 99,
    schema: STYLE_SELECTION_SCHEMA,
  };
  const hashA1 = hashStyleSelection(selA);
  const hashA2 = hashStyleSelection(selA);
  const hashB = hashStyleSelection(selB);
  assert.equal(hashA1, hashA2);
  assert.equal(hashA1, hashB);
  assert.match(hashA1, /^[0-9a-f]{64}$/);
});

test('hashStyleEffect is deterministic and key-order independent', () => {
  const effA = {
    schema: STYLE_EFFECT_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    selectionHash: 'b'.repeat(64),
    compilerRev: 'c-1',
    decision: { x: 1, y: { p: 2, q: 3 } },
    prompt: [{ key: 'k', value: 'v' }],
    render: { transition: 'cut', motion: 'none' },
    affectedOutputs: ['story_candidates'],
  };
  const effB = {
    affectedOutputs: ['story_candidates'],
    render: { motion: 'none', transition: 'cut' },
    prompt: [{ value: 'v', key: 'k' }],
    decision: { y: { q: 3, p: 2 }, x: 1 },
    compilerRev: 'c-1',
    selectionHash: 'b'.repeat(64),
    version: STYLE_SCHEMA_VERSION,
    schema: STYLE_EFFECT_SCHEMA,
  };
  assert.equal(hashStyleEffect(effA), hashStyleEffect(effB));
});

test('validateStyleSelection enforces append-only history', () => {
  const prev = makeValidSelection();
  const appended = makeValidSelection({
    rev: 2,
    history: [
      ...prev.history,
      { rev: 2, action: 'update', selectionHash: '2'.repeat(64) },
    ],
  });
  assert.equal(validateStyleSelection(appended, { previousSelection: prev }).ok, true);

  const rewritten = makeValidSelection({
    rev: 2,
    history: [
      { rev: 0, action: 'TAMPERED', selectionHash: '0'.repeat(64) },
      prev.history[1],
      { rev: 2, action: 'update', selectionHash: '2'.repeat(64) },
    ],
  });
  const resRewrite = validateStyleSelection(rewritten, { previousSelection: prev });
  assert.equal(resRewrite.ok, false);
  assert.equal(resRewrite.code, 'STYLE_HISTORY_NOT_APPEND_ONLY');

  const truncated = makeValidSelection({
    rev: 1,
    history: [prev.history[0]],
  });
  const resTrunc = validateStyleSelection(truncated, { previousSelection: prev });
  assert.equal(resTrunc.ok, false);
  assert.equal(resTrunc.code, 'STYLE_HISTORY_NOT_APPEND_ONLY');

  const outOfOrder = makeValidSelection({
    history: [
      { rev: 2, action: 'later' },
      { rev: 1, action: 'earlier' },
    ],
  });
  const resOrder = validateStyleSelection(outOfOrder);
  assert.equal(resOrder.ok, false);
  assert.equal(resOrder.code, 'STYLE_HISTORY_ORDER_INVALID');
});

test('validateStyleEffect requires structured prompt array', () => {
  const okEff = makeValidEffect();
  assert.equal(validateStyleEffect(okEff, { verifyHash: true }).ok, true);

  const strPrompt = makeValidEffect({ prompt: 'write slowly and subtly' });
  const res = validateStyleEffect(strPrompt);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'STYLE_EFFECT_PROMPT_NOT_ARRAY');
});

test('upcastStyleSchema handles known, unknown, future, and migrated versions', () => {
  const pack = makeValidPack();
  const same = upcastStyleSchema(pack);
  assert.equal(same.ok, true);
  assert.equal(same.migrated, false);
  assert.equal(same.code, 'OK');

  const unknownSchema = upcastStyleSchema({ schema: 'p1.unknown.v1', version: 1 });
  assert.equal(unknownSchema.ok, false);
  assert.equal(unknownSchema.code, 'STYLE_SCHEMA_UNKNOWN');

  const badVer = upcastStyleSchema({ ...pack, version: '1.0.0' });
  assert.equal(badVer.ok, false);
  assert.equal(badVer.code, 'STYLE_SCHEMA_VERSION_INVALID');

  const futureVer = upcastStyleSchema({ ...pack, version: 99 });
  assert.equal(futureVer.ok, false);
  assert.equal(futureVer.code, 'STYLE_SCHEMA_VERSION_UNSUPPORTED');

  const migrated = upcastStyleSchema(pack, {
    targetVersion: 2,
    upcasters: {
      [STYLE_PACK_SCHEMA]: [
        { from: 1, to: 2, up: (doc) => ({ ...doc, label: `${doc.label}[v2]` }) },
      ],
    },
  });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migrated, true);
  assert.equal(migrated.fromVersion, 1);
  assert.equal(migrated.toVersion, 2);
  assert.equal(migrated.doc.version, 2);
  assert.equal(migrated.doc.label, '含蓄叙事包[v2]');

  const missingStep = upcastStyleSchema(pack, { targetVersion: 2, upcasters: {} });
  assert.equal(missingStep.ok, false);
  assert.equal(missingStep.code, 'STYLE_SCHEMA_UPCAST_MISSING');
});

test('style_pack_schema.mjs respects core purity and column gates', () => {
  const src = readFileSync(resolve(ROOT, 'src/core/style_pack_schema.mjs'), 'utf8');
  const lines = src.split(LINE_SPLIT);
  lines.forEach((line, idx) => {
    assert.ok(line.length <= 140, `line ${idx + 1} exceeds 140 cols (${line.length})`);
  });
  const forbidden = ['node:fs', 'node:sqlite', 'Date.now', 'Math.random', 'globalThis'];
  for (const token of forbidden) {
    assert.ok(!src.includes(token), `forbidden literal found in core module: ${token}`);
  }
  const rawSplit = new RegExp('\\.split\\(\\s*([\'\"`])\\\\n\\1\\s*\\)');
  assert.ok(!rawSplit.test(src), 'raw newline split is forbidden');
});
