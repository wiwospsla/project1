import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PACKS_PER_SELECTION,
  MAX_PARAM_STR_LEN,
  MAX_PROJECT_ID_LEN,
  MAX_REASON_LEN,
  MAX_SCOPE_ID_LEN,
  applyStyleSelection,
  createInMemoryStyleAdapter,
  createStyleStore,
  diffStyleSelections,
  planStyleApply,
  resolveStyleSelection,
  rollbackStyleSelection,
} from '../src/core/style_store.mjs';
import { STYLE_PACK_SCHEMA, STYLE_SCHEMA_VERSION } from '../src/core/style_pack_schema.mjs';

function makePack(id, packVersion, domain, params = {}) {
  return {
    schema: STYLE_PACK_SCHEMA,
    version: STYLE_SCHEMA_VERSION,
    id,
    packVersion,
    domain,
    label: `${id}@${packVersion}`,
    params,
  };
}

const CATALOG = Object.freeze([
  makePack('narrative.pacing', '1.0.0', 'narrative', {
    'pacing.density': { type: 'number', min: 0, max: 1, default: 0.5 },
    'dialogue.ratio': { type: 'number', min: 0, max: 1, default: 0.5 },
  }),
  makePack('narrative.pacing', '2.0.0', 'narrative', {
    'pacing.density': { type: 'number', min: 0, max: 1, default: 0.7 },
    'dialogue.ratio': { type: 'number', min: 0, max: 1, default: 0.4 },
  }),
  makePack('persona.restraint', '1.0.0', 'persona', {
    'persona.restraint': { type: 'number', min: 0, max: 1, default: 0.5 },
  }),
  makePack('visual.detail', '1.0.0', 'visual', {
    'detail.focus': {
      type: 'select',
      options: ['environment', 'action', 'relation', 'clue'],
      default: 'environment',
    },
  }),
]);

function assertNoTimestamps(obj, path = 'root') {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj)) {
    assert.equal(
      /(timestamp|createdAt|updatedAt|appliedAt|atMs)$/i.test(k),
      false,
      `Unexpected timestamp field at ${path}.${k}`,
    );
    if (v && typeof v === 'object') {
      assertNoTimestamps(v, `${path}.${k}`);
    }
  }
}

describe('style_store', () => {
  it('runs resolve -> plan -> apply with deterministic receipt and no timestamps', () => {
    const adapter = createInMemoryStyleAdapter();
    const store = createStyleStore(adapter);
    const scope = { projectId: 'proj-alpha', scopeId: 'work:scene-1' };
    const packs = [
      { packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.8 } },
    ];

    const resolved = store.resolve(scope, packs, { catalog: CATALOG });
    assert.equal(resolved.ok, true);
    assert.match(resolved.selectionHash, /^[0-9a-f]{64}$/);

    const beforePlan = adapter.snapshot();
    const planned = store.plan({ scope, packs, catalog: CATALOG, expectedRev: 0, reason: 'initial' });
    assert.equal(planned.ok, true);
    assert.equal(planned.persisted, false);
    assert.equal(planned.dryRun, true);
    assert.equal(planned.nextRev, 1);
    assert.equal(planned.idempotent, false);
    assert.equal(planned.effect.ok, true);
    assert.deepEqual(adapter.snapshot(), beforePlan);
    assert.equal(adapter.getWriteCount(), 0);

    const receipt = store.apply({ scope, packs, catalog: CATALOG, expectedRev: 0, reason: 'initial' });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.persisted, true);
    assert.equal(receipt.idempotent, false);
    assert.equal(receipt.rev, 1);
    assert.equal(receipt.previousRev, 0);
    assert.equal(receipt.selectionHash, resolved.selectionHash);
    assert.equal(adapter.getWriteCount(), 1);
    assertNoTimestamps(receipt);
  });

  it('rejects concurrent apply with the same expectedRev (STYLE_REV_CONFLICT)', () => {
    const adapter = createInMemoryStyleAdapter();
    const store = createStyleStore(adapter);
    const scope = { projectId: 'proj-cas', scopeId: 'work:cas-1' };

    const first = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 0,
      packs: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.2 } }],
    });
    assert.equal(first.ok, true);
    assert.equal(first.rev, 1);

    const second = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 0,
      packs: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.9 } }],
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'STYLE_REV_CONFLICT');
    assert.equal(second.expectedRev, 0);
    assert.equal(second.actualRev, 1);

    const stored = store.read(scope);
    assert.equal(stored.rev, 1);
    assert.equal(stored.packs[0].params['pacing.density'], 0.2);

    const missingExpected = store.apply({
      scope,
      catalog: CATALOG,
      packs: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.5 } }],
    });
    assert.equal(missingExpected.ok, false);
    assert.equal(missingExpected.code, 'STYLE_EXPECTED_REV_REQUIRED');
  });

  it('is idempotent when selectionHash matches current and does not bump rev', () => {
    const adapter = createInMemoryStyleAdapter();
    const store = createStyleStore(adapter);
    const scope = { projectId: 'proj-idem', scopeId: 'work:idem-1' };

    const r1 = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 0,
      packs: [
        {
          packId: 'narrative.pacing',
          packVersion: '1.0.0',
          params: { 'pacing.density': 0.6, 'dialogue.ratio': 0.3 },
        },
      ],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.rev, 1);
    assert.equal(adapter.getWriteCount(), 1);

    // Same params in reverse key order must produce the same selectionHash.
    const r2 = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 1,
      packs: [
        {
          packId: 'narrative.pacing',
          packVersion: '1.0.0',
          params: { 'dialogue.ratio': 0.3, 'pacing.density': 0.6 },
        },
      ],
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.idempotent, true);
    assert.equal(r2.persisted, false);
    assert.equal(r2.rev, 1);
    assert.equal(r2.selectionHash, r1.selectionHash);
    assert.equal(adapter.getWriteCount(), 1);
    assert.equal(store.read(scope).history.length, 1);
  });

  it('rolls back by appending a new rev and never deletes prior history', () => {
    const adapter = createInMemoryStyleAdapter();
    const store = createStyleStore(adapter);
    const scope = { projectId: 'proj-rb', scopeId: 'work:rb-1' };

    const r1 = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 0,
      reason: 'v1',
      packs: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.25 } }],
    });
    assert.equal(r1.rev, 1);

    const r2 = store.apply({
      scope,
      catalog: CATALOG,
      expectedRev: 1,
      reason: 'v2',
      packs: [{ packId: 'narrative.pacing', packVersion: '2.0.0', params: { 'pacing.density': 0.85 } }],
    });
    assert.equal(r2.rev, 2);

    const histBeforeRollback = structuredClone(store.read(scope).history);
    const conflictRb = store.rollback({ scope, catalog: CATALOG, expectedRev: 1, targetRev: 1 });
    assert.equal(conflictRb.ok, false);
    assert.equal(conflictRb.code, 'STYLE_REV_CONFLICT');

    const missingRb = store.rollback({ scope, catalog: CATALOG, expectedRev: 2, targetRev: 99 });
    assert.equal(missingRb.ok, false);
    assert.equal(missingRb.code, 'STYLE_ROLLBACK_REV_MISSING');

    const rb = store.rollback({
      scope,
      catalog: CATALOG,
      expectedRev: 2,
      targetRev: 1,
      reason: 'revert to rev 1',
    });
    assert.equal(rb.ok, true);
    assert.equal(rb.persisted, true);
    assert.equal(rb.rev, 3);
    assert.equal(rb.rollbackFromRev, 1);
    assert.equal(rb.selectionHash, r1.selectionHash);
    assertNoTimestamps(rb);

    const after = store.read(scope);
    assert.equal(after.history.length, 3);
    assert.deepEqual(after.history.slice(0, 2), histBeforeRollback);
    assert.equal(after.history[2].rev, 3);
    assert.equal(after.history[2].op, 'rollback');
    assert.equal(after.history[2].rollbackFromRev, 1);

    // Rolling back to a rev whose hash already matches current is idempotent.
    const rbIdem = store.rollback({ scope, catalog: CATALOG, expectedRev: 3, targetRev: 1 });
    assert.equal(rbIdem.ok, true);
    assert.equal(rbIdem.idempotent, true);
    assert.equal(rbIdem.rev, 3);
    assert.equal(store.read(scope).history.length, 3);
  });

  it('computes diff with added, removed, changed, and unchanged packs', () => {
    const oldSel = {
      packs: [
        { packId: 'narrative.pacing', packVersion: '1.0.0', enabled: true, params: { 'pacing.density': 0.3 } },
        { packId: 'persona.restraint', packVersion: '1.0.0', enabled: true, params: { 'persona.restraint': 0.5 } },
        { packId: 'visual.detail', packVersion: '1.0.0', enabled: true, params: { 'detail.focus': 'clue' } },
      ],
    };
    const newSel = {
      packs: [
        { packId: 'narrative.pacing', packVersion: '2.0.0', enabled: true, params: { 'pacing.density': 0.8 } },
        { packId: 'visual.detail', packVersion: '1.0.0', enabled: true, params: { 'detail.focus': 'clue' } },
        { packId: 'editorial.layout', packVersion: '1.0.0', enabled: true, params: {} },
      ],
    };

    const diff = diffStyleSelections(oldSel, newSel);
    assert.equal(diff.hasChanges, true);
    assert.deepEqual(diff.added.map((p) => p.packId), ['editorial.layout']);
    assert.deepEqual(diff.removed.map((p) => p.packId), ['persona.restraint']);
    assert.deepEqual(diff.unchanged.map((p) => p.packId), ['visual.detail']);
    assert.equal(diff.changed.length, 1);
    assert.equal(diff.changed[0].packId, 'narrative.pacing');
    assert.deepEqual(diff.changed[0].fields, ['packVersion', 'params']);

    const emptyDiff = diffStyleSelections(oldSel, oldSel);
    assert.equal(emptyDiff.hasChanges, false);
    assert.equal(emptyDiff.added.length, 0);
    assert.equal(emptyDiff.removed.length, 0);
    assert.equal(emptyDiff.changed.length, 0);
  });

  it('enforces referential integrity and returns STYLE_PACK_MISSING', () => {
    const adapter = createInMemoryStyleAdapter();
    const resMissingPack = resolveStyleSelection(
      { projectId: 'proj-ref', scopeId: 'work:1' },
      [{ packId: 'nonexistent.pack', packVersion: '1.0.0' }],
      { catalog: CATALOG },
    );
    assert.equal(resMissingPack.ok, false);
    assert.equal(resMissingPack.code, 'STYLE_PACK_MISSING');
    assert.deepEqual(resMissingPack.missing, ['nonexistent.pack@1.0.0']);

    const resMissingVer = applyStyleSelection(
      {
        scope: { projectId: 'proj-ref', scopeId: 'work:1' },
        catalog: CATALOG,
        expectedRev: 0,
        packs: [{ packId: 'narrative.pacing', packVersion: '9.9.9' }],
      },
      adapter,
    );
    assert.equal(resMissingVer.ok, false);
    assert.equal(resMissingVer.code, 'STYLE_PACK_MISSING');
    assert.equal(adapter.getWriteCount(), 0);
  });

  it('enforces MAX_* limits and pre-write validation', () => {
    const adapter = createInMemoryStyleAdapter();
    const tooManyPacks = Array.from({ length: MAX_PACKS_PER_SELECTION + 1 }, (_, i) => ({
      packId: `pack.${i}`,
      packVersion: '1.0.0',
    }));
    const overflowPacks = applyStyleSelection(
      { scope: 'work:1', expectedRev: 0, packs: tooManyPacks },
      adapter,
    );
    assert.equal(overflowPacks.ok, false);
    assert.equal(overflowPacks.code, 'STYLE_SELECTION_PACKS_OVERFLOW');

    const badScope = applyStyleSelection(
      {
        scope: { projectId: 'p'.repeat(MAX_PROJECT_ID_LEN + 1), scopeId: 'work:1' },
        expectedRev: 0,
        packs: [],
      },
      adapter,
    );
    assert.equal(badScope.ok, false);
    assert.equal(badScope.code, 'STYLE_SCOPE_INVALID');

    const badScopeId = applyStyleSelection(
      {
        scope: { projectId: 'proj-ok', scopeId: 's'.repeat(MAX_SCOPE_ID_LEN + 1) },
        expectedRev: 0,
        packs: [],
      },
      adapter,
    );
    assert.equal(badScopeId.ok, false);
    assert.equal(badScopeId.code, 'STYLE_SCOPE_INVALID');

    const badReason = applyStyleSelection(
      {
        scope: { projectId: 'proj-ok', scopeId: 'work:1' },
        expectedRev: 0,
        packs: [],
        reason: 'r'.repeat(MAX_REASON_LEN + 1),
      },
      adapter,
    );
    assert.equal(badReason.ok, false);
    assert.equal(badReason.code, 'STYLE_REASON_TOO_LARGE');

    const badParamStr = applyStyleSelection(
      {
        scope: { projectId: 'proj-ok', scopeId: 'work:1' },
        expectedRev: 0,
        packs: [
          {
            packId: 'narrative.pacing',
            packVersion: '1.0.0',
            params: { extra: 'x'.repeat(MAX_PARAM_STR_LEN + 1) },
          },
        ],
      },
      adapter,
    );
    assert.equal(badParamStr.ok, false);
    assert.equal(badParamStr.code, 'STYLE_PARAM_VALUE_TOO_LARGE');
    assert.equal(adapter.getWriteCount(), 0);
  });

  it('guarantees dry-run plan never writes or mutates existing state', () => {
    const adapter = createInMemoryStyleAdapter();
    const scope = { projectId: 'proj-dry', scopeId: 'work:dry-1' };
    const r1 = applyStyleSelection(
      {
        scope,
        catalog: CATALOG,
        expectedRev: 0,
        packs: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.3 } }],
      },
      adapter,
    );
    assert.equal(r1.ok, true);

    const storedBefore = structuredClone(adapter.snapshot());
    const currentBefore = structuredClone(r1.selection);
    const writesBefore = adapter.getWriteCount();

    const planned = planStyleApply({
      current: r1.selection,
      scope,
      catalog: CATALOG,
      expectedRev: 1,
      packs: [
        { packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.9 } },
        { packId: 'persona.restraint', packVersion: '1.0.0', params: { 'persona.restraint': 0.2 } },
      ],
    });
    assert.equal(planned.ok, true);
    assert.equal(planned.dryRun, true);
    assert.equal(planned.persisted, false);
    assert.equal(planned.nextRev, 2);
    assert.deepEqual(adapter.snapshot(), storedBefore);
    assert.deepEqual(r1.selection, currentBefore);
    assert.equal(adapter.getWriteCount(), writesBefore);
  });

  it('resolves layered scopes following PREF_PRECEDENCE order', () => {
    const resolved = resolveStyleSelection(
      {
        projectId: 'proj-layer',
        scopeId: 'request:r-1',
        layers: {
          default: [{ packId: 'narrative.pacing', packVersion: '1.0.0', params: { 'pacing.density': 0.2 } }],
          project: [{ packId: 'persona.restraint', packVersion: '1.0.0', params: { 'persona.restraint': 0.7 } }],
          request: [{ packId: 'narrative.pacing', packVersion: '2.0.0', params: { 'pacing.density': 0.9 } }],
        },
      },
      undefined,
      { catalog: CATALOG },
    );
    assert.equal(resolved.ok, true);
    assert.deepEqual(resolved.resolvedFrom, ['request', 'project', 'default']);
    const pacing = resolved.packs.find((p) => p.packId === 'narrative.pacing');
    const restraint = resolved.packs.find((p) => p.packId === 'persona.restraint');
    assert.equal(pacing.packVersion, '2.0.0');
    assert.equal(pacing.params['pacing.density'], 0.9);
    assert.equal(restraint.params['persona.restraint'], 0.7);
  });

  it('supports rollbackStyleSelection directly with injected adapter', () => {
    const adapter = createInMemoryStyleAdapter();
    const res = rollbackStyleSelection(
      { scope: { projectId: 'missing', scopeId: 'work:0' }, expectedRev: 0, targetRev: 0 },
      adapter,
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'STYLE_SELECTION_NOT_FOUND');
  });
});
