import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStudioAction, createEmptyStudioState } from '../src/core/unified_studio_store.mjs';

const run = (st, body) => {
  const r = applyStudioAction(st, body);
  assert.equal(r.ok, true, `${body.op} failed: ${r.code}`);
  return r;
};

function seed() {
  let st = createEmptyStudioState();
  st = run(st, { op: 'cube_upsert_iceberg', node: { id: 'ice_a', label: 'Wind', surfaceAt: 40, emergeAt: 75, emergence: 10 } }).state;
  st = run(st, { op: 'cube_upsert_bundle', bundle: { id: 'bun_a', label: 'Bundle A' } }).state;
  st = run(st, { op: 'cube_place_timeline', placement: { id: 'c1', refKind: 'bundle', refId: 'bun_a', startTick: 0, duration: 8 } }).state;
  st = run(st, { op: 'cube_place_timeline', placement: { id: 'c2', refKind: 'bundle', refId: 'bun_a', startTick: 8, duration: 4 } }).state;
  return st;
}

test('iceberg ops: evidence -> explain -> diagnose -> replay keep unrelated cube fields', () => {
  const st0 = seed();
  const r1 = run(st0, { op: 'iceberg_record_evidence', id: 'ice_a', source: 'rumor', delta: 20, note: 'n', tick: 1 });
  const cube = r1.state.cube;
  assert.equal(cube.icebergNodes.ice_a.emergence, 30);
  assert.equal(cube.icebergLog.evidenceLog.length, 1);
  assert.deepEqual(cube.timelinePlacements, st0.cube.timelinePlacements);
  assert.deepEqual(cube.facetBundles, st0.cube.facetBundles);
  assert.deepEqual(r1.state.actors, st0.actors);
  assert.equal(r1.state.lastResult.kind, 'iceberg_evidence');

  const ex = run(r1.state, { op: 'iceberg_explain', id: 'ice_a' });
  assert.equal(ex.icebergExplanation.topSources[0].source, 'rumor');
  assert.equal(ex.state, r1.state);

  const dg = run(r1.state, { op: 'iceberg_diagnose' });
  assert.equal(dg.icebergDiagnosis.ok, true);
  assert.ok(Array.isArray(dg.icebergDiagnosis.findings));

  const rp = run(r1.state, { op: 'iceberg_replay' });
  assert.equal(rp.icebergReplay.ok, true);
  assert.equal(rp.icebergReplay.applied, 1);
  assert.equal(rp.icebergReplay.baseline, 'initial_snapshot');
  assert.equal(rp.icebergReplay.matchesCurrent, true);
  assert.equal(rp.icebergReplay.hash, rp.icebergReplay.currentHash);
  assert.equal(typeof rp.icebergReplay.hash, 'string');
  assert.equal(rp.state, r1.state);
});

test('iceberg replay: true initial snapshot is captured once and replays to currentHash', () => {
  const st0 = seed();
  const r1 = run(st0, { op: 'iceberg_record_evidence', id: 'ice_a', source: 'rumor', delta: 20, tick: 1 });
  const baseline = r1.state.cube.icebergBaseline;
  assert.equal(baseline.ice_a.emergence, 10);
  assert.equal(st0.cube.icebergBaseline, undefined);
  const r2 = run(r1.state, { op: 'iceberg_record_evidence', id: 'ice_a', source: 'tip', delta: 7, tick: 2 });
  assert.equal(r2.state.cube.icebergNodes.ice_a.emergence, 37);
  assert.deepEqual(r2.state.cube.icebergBaseline, baseline);
  const rp = run(r2.state, { op: 'iceberg_replay' });
  assert.equal(rp.icebergReplay.baseline, 'initial_snapshot');
  assert.equal(rp.icebergReplay.applied, 2);
  assert.equal(rp.icebergReplay.matchesCurrent, true);
  assert.equal(rp.icebergReplay.hash, rp.icebergReplay.currentHash);
});

test('iceberg replay: without a baseline it honestly reports current_nodes', () => {
  const r1 = run(seed(), { op: 'iceberg_record_evidence', id: 'ice_a', source: 'rumor', delta: 20, tick: 1 });
  const cube = { ...r1.state.cube };
  delete cube.icebergBaseline;
  const rp = run({ ...r1.state, cube }, { op: 'iceberg_replay' });
  assert.equal(rp.icebergReplay.baseline, 'current_nodes');
});

test('iceberg ops: bad inputs fail without mutating state', () => {
  const st = seed();
  assert.equal(applyStudioAction(st, { op: 'iceberg_record_evidence', id: 'nope', source: 's', delta: 1 }).code, 'UNKNOWN_FACTOR');
  assert.equal(applyStudioAction(st, { op: 'iceberg_record_evidence', id: 'ice_a', source: '', delta: 1 }).code, 'EMPTY_SOURCE');
  assert.equal(applyStudioAction(st, { op: 'iceberg_explain', id: 'nope' }).code, 'UNKNOWN_FACTOR');
});

test('nle ops: split -> ripple_delete -> overlaps -> nest -> export_script', () => {
  const st0 = seed();
  const sp = run(st0, { op: 'nle_split', clipId: 'c1', atTick: 3 });
  const ids = sp.state.cube.timelinePlacements.map((p) => p.id);
  assert.equal(ids.length, 3);
  assert.deepEqual(sp.state.cube.facetBundles, st0.cube.facetBundles);
  assert.deepEqual(sp.state.cube.icebergNodes, st0.cube.icebergNodes);

  const leftId = ids[0];
  const rightId = ids[1];
  const del = run(sp.state, { op: 'nle_ripple_delete', clipId: leftId });
  const starts = Object.fromEntries(del.state.cube.timelinePlacements.map((p) => [p.id, p.startTick]));
  assert.equal(starts[rightId], 0);
  assert.equal(starts.c2, 5);

  const ov0 = run(del.state, { op: 'nle_overlaps' });
  assert.deepEqual(ov0.nleOverlaps, []);
  const tr = run(del.state, { op: 'nle_trim', clipId: rightId, duration: 9 });
  const ov1 = run(tr.state, { op: 'nle_overlaps' });
  assert.equal(ov1.nleOverlaps.length, 1);
  assert.equal(ov1.state, tr.state);

  const kf = run(del.state, { op: 'nle_add_keyframe', clipId: 'c2', prop: 'opacity', tick: 1, value: 0.5 });
  assert.equal(kf.state.cube.nleMeta.c2.keyframes.length, 1);

  const ins = run(del.state, { op: 'nle_ripple_insert', refKind: 'bundle', refId: 'bun_a', startTick: 0, duration: 2 });
  assert.equal(ins.state.cube.timelinePlacements.length, 3);

  const nest = run(del.state, { op: 'nle_nest', clipIds: [rightId, 'c2'], label: 'Act' });
  assert.equal(nest.state.cube.timelinePlacements.length, 1);
  const nestId = nest.state.cube.timelinePlacements[0].id;
  assert.equal(nest.state.cube.nleMeta[nestId].inner.length, 2);

  const md = run(nest.state, { op: 'nle_export_script', format: 'markdown' });
  assert.equal(md.format, 'markdown');
  assert.match(md.shootingScript.text, /\| # \|/);
  const js = run(nest.state, { op: 'nle_export_script', format: 'json' });
  assert.equal(js.shootingScript.data.shotCount, 2);
  assert.equal(JSON.parse(js.shootingScript.text).shotCount, 2);
  assert.equal(js.state, nest.state);
});

test('nle ops: invalid requests return error codes', () => {
  const st = seed();
  assert.equal(applyStudioAction(st, { op: 'nle_split', clipId: 'zz', atTick: 1 }).code, 'UNKNOWN_CLIP');
  assert.equal(applyStudioAction(st, { op: 'nle_split', clipId: 'c1', atTick: 99 }).code, 'SPLIT_OUT_OF_RANGE');
  assert.equal(applyStudioAction(st, { op: 'nle_export_script', format: 'xml' }).code, 'BAD_FORMAT');
  assert.equal(applyStudioAction(st, { op: 'nle_nest', clipIds: [] }).code, 'EMPTY_SELECTION');
});

test('nle round-trip: timeline untouched by iceberg ops and vice versa', () => {
  const st0 = seed();
  const a = run(st0, { op: 'nle_trim', clipId: 'c2', duration: 3 });
  const b = run(a.state, { op: 'iceberg_record_evidence', id: 'ice_a', source: 's', delta: 5 });
  assert.deepEqual(b.state.cube.timelinePlacements, a.state.cube.timelinePlacements);
  assert.deepEqual(b.state.cube.timelineTracks, st0.cube.timelineTracks);
  assert.equal(b.state.cube.timelinePlacements.find((p) => p.id === 'c2').duration, 3);
});
