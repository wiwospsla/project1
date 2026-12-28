// Tests for E1 (render_arbiter), E2 (asset_pipeline), and E4 (plugin_slots fault isolation + 5 plugins).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sniffImageDimensions,
  validateImageDimensions,
  arbitrateRenderClaims,
  gateEventExecution,
  computeFrameSignature,
} from '../src/core/render_arbiter.mjs';
import {
  computeContentKey,
  findDuplicateAsset,
  auditAssetLibrary,
} from '../src/core/asset_pipeline.mjs';
import {
  createDefaultSlotHub,
  registerSlotContribution,
  executeActionSlot,
  resetPluginBreaker,
  projectChatBubbles,
  projectLetterDossier,
  exportProjectBundle,
  importProjectBundle,
  TYPED_SLOTS,
} from '../src/core/plugin_slots.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';

test('E1-1 render_arbiter picks deterministic winner for competing backdrop claims & reports conflicts', () => {
  const res = arbitrateRenderClaims([
    { slot: 'backdrop', sourceId: 'pl_low', trackId: 'trk_event', startTick: 1, url: '/assets/a.png' },
    { slot: 'backdrop', sourceId: 'pl_high', trackId: 'trk_visual', startTick: 0, url: '/assets/b.png' },
    { slot: 'overlay', sourceId: 'ov_top', zIndex: 90 },
    { slot: 'overlay', sourceId: 'ov_bot', zIndex: 10 },
    { slot: 'transform', zoom: 1.5, shake: 4 },
    { slot: 'transform', zoom: 2.0, shake: 20 }, // exceeds clamp
  ]);
  assert.equal(res.winners.backdrop.sourceId, 'pl_high');
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].slot, 'backdrop');
  assert.equal(res.conflicts[0].losers[0].sourceId, 'pl_low');
  assert.deepEqual(res.stacks.overlay.map((x) => x.sourceId), ['ov_bot', 'ov_top']);
  assert.equal(res.transforms.zoom, 2.5, 'zoom must clamp at 2.5');
  assert.equal(res.transforms.shake, 12, 'shake must clamp at 12');
});

test('E1-2 scrub NEVER executes side effects & commit deduplicates via appliedEventKeys', () => {
  const events = [{ tick: 2, sourceId: 'bnd_door', op: 'open_switch' }];
  const scrub = gateEventExecution(events, [], { mode: 'scrub' });
  assert.equal(scrub.executed.length, 0);
  assert.equal(scrub.skipped, 1);

  const c1 = gateEventExecution(events, scrub.appliedKeys, { mode: 'commit' });
  assert.equal(c1.executed.length, 1);

  const c2 = gateEventExecution(events, c1.appliedKeys, { mode: 'commit' });
  assert.equal(c2.executed.length, 0, 'replaying same tick/event must be idempotent');
  assert.equal(c2.skipped, 1);
});

test('E1-3 compression-bomb guard rejects oversized 16000x16000 PNG header', () => {
  // Craft minimal 24-byte PNG header with width=16000, height=16000
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(buf.buffer);
  dv.setUint32(16, 16000, false);
  dv.setUint32(20, 16000, false);
  const dims = sniffImageDimensions(buf);
  assert.equal(dims.width, 16000);
  assert.equal(dims.height, 16000);
  const v = validateImageDimensions(dims);
  assert.equal(v.ok, false);
  assert.equal(v.status, 'oversized');
  assert.equal(v.code, 'IMAGE_TOO_LARGE_FOR_VRAM');
  assert.ok(computeFrameSignature({ imageUrl: '/assets/a.png', width: 800 }) !== computeFrameSignature({ imageUrl: '/assets/b.png' }));
});

test('E2-1 content-addressed dedup finds identical bytes & orphan GC never flags referenced images', () => {
  const b1 = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const b2 = new Uint8Array([1, 2, 3, 4, 5, 6]);
  const b3 = new Uint8Array([9, 9, 9, 9, 9, 9]);
  assert.equal(computeContentKey(b1), computeContentKey(b2));
  assert.notEqual(computeContentKey(b1), computeContentKey(b3));

  const dup = findDuplicateAsset([{ assetId: 'a1', url: '/assets/a1.png', mime: 'image/png', contentHash: 'h_abc' }], 'h_abc', 'image/png');
  assert.equal(dup.assetId, 'a1');

  const st = createEmptyStudioState();
  st.scenes.sc_1.backdropUrl = '/assets/used_bg.png';
  const audit = auditAssetLibrary([
    { assetId: 'a_used', url: '/assets/used_bg.png', sizeBytes: 1024 },
    { assetId: 'a_orphan', url: '/assets/orphan.png', sizeBytes: 2048 },
  ], st, {});
  assert.equal(audit.referencedCount, 1);
  assert.equal(audit.orphanCount, 1);
  assert.equal(audit.orphans[0].assetId, 'a_orphan');
  assert.equal(audit.orphanBytes, 2048);
});

test('E4-1 typed slots expose transition metadata and isolate crashing plugins', () => {
  const hub = createDefaultSlotHub();
  for (const slot of ['facet', 'action', 'render_layer', 'audio', 'view_mode', 'io', 'transition']) {
    assert.ok(TYPED_SLOTS.includes(`${slot}_slot`));
  }
  const transitions = hub.contributions.transition_slot;
  assert.equal(transitions.find(c => c.id === 'cut').schema.durationMs, 0);
  for (const c of transitions) assert.equal(c.handler({}).trace.durationMs, c.schema.durationMs);
  registerSlotContribution(hub, 'action_slot', {
    pluginId: 'ext_boom',
    id: 'boom_op',
    handler: () => { throw new Error('BOOM_INSIDE_PLUGIN'); },
  });

  const st = createEmptyStudioState();
  const r1 = executeActionSlot(hub, 'boom_op', st);
  assert.equal(r1.ok, false);
  assert.equal(r1.bypassed, false);
  const r2 = executeActionSlot(hub, 'boom_op', st);
  assert.equal(r2.bypassed, false);
  const r3 = executeActionSlot(hub, 'boom_op', st);
  assert.equal(r3.bypassed, true, '3 consecutive errors must trip circuit breaker');

  // 4th call bypasses cleanly without invoking crashing handler
  const r4 = executeActionSlot(hub, 'boom_op', st);
  assert.equal(r4.code, 'PLUGIN_BYPASSED');

  // Reset restores plugin health
  const rst = resetPluginBreaker(hub, 'ext_boom');
  assert.equal(rst.health.bypassed, false);
});

test('E4-2 built-in 5 extension plugins execute cleanly (dice_check, chat, dossier, portable export)', () => {
  const hub = createDefaultSlotHub();
  const st = createEmptyStudioState();

  const dice = executeActionSlot(hub, 'dice_check', st, { difficulty: 8, modifier: 1, seed: 3 });
  assert.equal(dice.ok, true);
  assert.ok(['clean_advance', 'costly_advance', 'complication_shift'].includes(dice.trace.tier));
  assert.ok(dice.trace.costVector, 'must emit non-binary costVector');

  const bubbles = projectChatBubbles(st);
  assert.ok(Array.isArray(bubbles));

  const dossier = projectLetterDossier(st);
  assert.ok(dossier && dossier.title.includes(st.actors.oc_1.name));

  const pkg = exportProjectBundle(st, { core_compositor: { vignetteStrength: 0.6 } });
  const restored = importProjectBundle(pkg);
  assert.equal(restored.ok, true);
  assert.equal(restored.state.schema, 'p1.studio_state.v1');
});
