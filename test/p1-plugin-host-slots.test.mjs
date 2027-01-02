import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  SLOT_SCHEMA,
  SLOT_CAPABILITIES,
  SLOT_PROVIDERS,
  negotiateSlot,
  bindSlot,
  disableSlotProvider,
  slotReport,
  resolveCapability,
} from '../src/core/plugin_host.mjs';
import {
  RENDERER_IDS,
  renderScene,
  resolveSceneData,
} from '../src/core/renderer_delegate.mjs';
import {
  composeSceneData,
  renderOutputWithFallback,
} from '../src/core/renderer_outputs.mjs';
import { makeBoard } from '../src/core/direction.mjs';
import { buildPublicFilmManifest } from '../src/core/film_export.mjs';
import { planPuppetRig } from '../src/core/puppet_rig.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LINE_SPLIT = new RegExp('\\r?\\n');

function sampleManifest() {
  const board = makeBoard('安（挥手）：风起。', { style: 'film' });
  const { manifest } = buildPublicFilmManifest(board, {
    title: '槽位回退测试',
    aspectPresetId: '16:9-1080',
    resolveShotMedia: () => ['', '', ''],
    exportedAt: '2027-01-01T00:00:00.000Z',
  });
  return manifest;
}

test('negotiateSlot / bindSlot / disableSlotProvider / slotReport matrix', () => {
  const def = negotiateSlot({}, { capability: 'graph.render' });
  assert.equal(def.ok, true);
  assert.equal(def.capability, 'graph.render');
  assert.equal(def.providerId, 'cytoscape');
  assert.match(def.version, /^1\.\d+\.\d+$/);

  const badMajor = negotiateSlot({}, { capability: 'graph.render', required: { major: 2, minor: null } });
  assert.equal(badMajor.ok, false);
  assert.equal(badMajor.code, 'INCOMPATIBLE_MAJOR');
  assert.equal(badMajor.providerId, 'cytoscape');

  const unknownCap = negotiateSlot({}, { capability: 'nope.cap' });
  assert.equal(unknownCap.ok, false);
  assert.equal(unknownCap.code, 'UNKNOWN_CAPABILITY');

  const disabled = disableSlotProvider({}, { capability: 'graph.render', providerId: 'cytoscape' });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.enabled, false);
  const afterDisable = negotiateSlot(disabled.state, { capability: 'graph.render' });
  assert.equal(afterDisable.ok, false);
  assert.equal(afterDisable.code, 'PLUGIN_DISABLED');
  assert.equal(afterDisable.providerId, 'cytoscape');

  const rebound = bindSlot({}, { capability: 'graph.render', providerId: 'graph_svg' });
  assert.equal(rebound.ok, true);
  assert.equal(rebound.unchanged, false);
  const afterBind = negotiateSlot(rebound.state, { capability: 'graph.render' });
  assert.equal(afterBind.ok, true);
  assert.equal(afterBind.providerId, 'graph_svg');

  const sameAgain = bindSlot(rebound.state, { capability: 'graph.render', providerId: 'graph_svg' });
  assert.equal(sameAgain.ok, true);
  assert.equal(sameAgain.unchanged, true);

  const back = bindSlot(rebound.state, { capability: 'graph.render', providerId: 'cytoscape' });
  assert.equal(back.ok, true);
  assert.equal(back.unchanged, false);
  assert.equal(negotiateSlot(back.state, { capability: 'graph.render' }).providerId, 'cytoscape');

  const unknownProv = bindSlot({}, { capability: 'graph.render', providerId: 'missing_provider' });
  assert.equal(unknownProv.ok, false);
  assert.equal(unknownProv.code, 'UNKNOWN_PROVIDER');

  const report = slotReport({});
  assert.equal(report.schema, SLOT_SCHEMA);
  assert.equal(report.schema, 'p1.plugin_slot.v1');
  assert.deepEqual(report.slots.map((s) => s.capability), [...SLOT_CAPABILITIES]);
  for (const row of report.slots) {
    assert.equal(typeof row.code, 'string');
    assert.ok(row.code.length > 0);
    assert.equal(row.ok, true);
  }
});

test('graph.render replaceable slot preserves host capabilities and updates report', () => {
  const candidates = SLOT_PROVIDERS['graph.render'];
  assert.ok(Array.isArray(candidates) && candidates.length >= 2);

  let state = createEmptyStudioState();
  const baseCap = resolveCapability(state, 'gamelet.moves');
  assert.equal(baseCap.ok, true);

  const r1 = bindSlot(state, { capability: 'graph.render', providerId: 'graph_svg' });
  assert.equal(r1.ok, true);
  state = r1.state;

  const rep1 = slotReport(state).slots.find((s) => s.capability === 'graph.render');
  assert.equal(rep1.ok, true);
  assert.equal(rep1.providerId, 'graph_svg');
  assert.equal(rep1.version, candidates.find((c) => c.id === 'graph_svg').version);
  assert.equal(resolveCapability(state, 'gamelet.moves').ok, true);

  const r2 = bindSlot(state, { capability: 'graph.render', providerId: 'cytoscape' });
  assert.equal(r2.ok, true);
  const rep2 = slotReport(r2.state).slots.find((s) => s.capability === 'graph.render');
  assert.equal(rep2.ok, true);
  assert.equal(rep2.providerId, 'cytoscape');
  assert.equal(resolveCapability(r2.state, 'gamelet.moves').ok, true);
});

test('disabling render.keyframe slot leaves legacy interactive fallback working', () => {
  const disabled = disableSlotProvider({}, { capability: 'render.keyframe', providerId: 'theatre' });
  assert.equal(disabled.ok, true);
  const neg = negotiateSlot(disabled.state, { capability: 'render.keyframe', required: { major: 0, minor: null } });
  assert.equal(neg.ok, false);
  assert.equal(neg.code, 'PLUGIN_DISABLED');

  const sceneData = composeSceneData({ manifest: sampleManifest(), studioRev: 1 });
  const fallback = renderOutputWithFallback(sceneData, { rendererId: 'theatre' });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.fellBack, true);
  assert.equal(fallback.rendererId, 'interactive');
  assert.equal(fallback.requested, 'theatre');
  assert.ok(typeof fallback.html === 'string' && fallback.html.length > 0);
});

test('RENDERER_IDS includes theatre and renderScene returns structured result without throwing', () => {
  assert.ok(RENDERER_IDS.includes('rigby2d'));
  assert.ok(RENDERER_IDS.includes('theatre'));

  const base = createEmptyStudioState();
  const plan = planPuppetRig(base, {
    puppetId: 'slot_puppet',
    baseRef: '/base.png',
    topRef: '/top.png',
    baseSize: { width: 120, height: 120 },
    topSize: { width: 100, height: 100 },
  });
  assert.equal(plan.ok, true);
  const sceneData = resolveSceneData({ studioRev: 1, puppets: plan.plan.nextPuppets }, { puppetId: 'slot_puppet' });

  const res = renderScene(sceneData, { rendererId: 'theatre' });
  assert.equal(typeof res, 'object');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UNSUPPORTED_RENDERER');
  assert.equal(res.rendererId, 'theatre');
});

test('line width guard: modified and added files stay <= 140 cols', () => {
  const files = [
    'src/core/plugin_host.mjs',
    'src/core/renderer_delegate.mjs',
    'test/p1-plugin-host-slots.test.mjs',
  ];
  for (const rel of files) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(LINE_SPLIT);
    lines.forEach((line, idx) => {
      assert.ok(line.replace(/\r$/, '').length <= 140, `${rel}:${idx + 1} exceeds 140 cols`);
    });
  }
});
