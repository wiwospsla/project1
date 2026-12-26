// Standalone closed-loop tests for iceberg_engine.mjs and nle_timeline.mjs (no world kernel import).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createIcebergStore, upsertFactor, recordEvidence, stepIcebergStore, explainFactor,
  diagnoseIceberg, replayIceberg, hashIceberg, fromCubeIcebergs, toCubeIcebergs,
} from '../src/core/iceberg_engine.mjs';
import {
  createNleProject, addClip, splitClip, trimClip, rippleDeleteClip, rippleInsertClip, addKeyframe,
  evaluateClipProps, detectOverlaps, nestSelection, exportShootingScript, fromCubeTimeline, toCubeTimeline,
} from '../src/core/nle_timeline.mjs';
import { lerp } from '../src/core/keyframe_engine.mjs';
import {
  createEmptyCube, upsertIcebergNode, upsertFacetBundle, placeOnTimeline, stepIcebergNodes,
} from '../src/core/cube_architecture.mjs';

const must = (res) => {
  assert.equal(res.ok, true, `expected ok, got ${res.code}`);
  return res;
};
const clone = (v) => JSON.parse(JSON.stringify(v));

test('ICE-1 full lifecycle with multi-source evidence and hysteresis', () => {
  let store = createIcebergStore();
  store = must(upsertFactor(store, {
    id: 'ice_door', label: '暗门', emergence: 10, ratePerTick: 0, surfaceAt: 40, emergeAt: 75,
    sources: ['rumor', 'witness', 'ledger'], passiveFactors: [{ target: 'door', delta: 1 }],
  })).store;
  assert.equal(store.nodes.ice_door.waterLevel, 'submerged');
  store = must(recordEvidence(store, 'ice_door', { source: 'rumor', delta: 20 })).store;
  const second = must(recordEvidence(store, 'ice_door', { source: 'rumor', delta: 20 }));
  assert.equal(second.applied, 16, 'repeated source has diminishing returns');
  store = must(recordEvidence(second.store, 'ice_door', { source: 'witness', delta: 10 })).store;
  assert.equal(store.nodes.ice_door.emergence, 56);
  assert.equal(store.evidenceLog.length, 3);
  assert.deepEqual(store.nodes.ice_door.evidence.map((e) => e.source).sort(), ['rumor', 'witness']);

  let step = must(stepIcebergStore(store, 1));
  assert.deepEqual(step.transitions, [], 'evidence already moved the level to surfacing');
  assert.deepEqual(store.transitionLog.map((t) => `${t.from}>${t.to}`), ['submerged>surfacing']);
  assert.equal(step.passiveApplied.length, 1, 'passive effects still apply while surfacing');
  const ledger = must(recordEvidence(step.store, 'ice_door', { source: 'ledger', delta: 30 }));
  assert.deepEqual(ledger.transitions.map((t) => `${t.from}>${t.to}`), ['surfacing>emerged']);
  step = must(stepIcebergStore(ledger.store, 1));
  assert.deepEqual(step.transitions, []);
  step = must(stepIcebergStore(step.store, 3));
  assert.deepEqual(step.transitions.map((t) => `${t.from}>${t.to}`), ['emerged>aftermath']);
  store = step.store;
  assert.equal(store.nodes.ice_door.waterLevel, 'aftermath');
  assert.equal(store.nodes.ice_door.emergence, 30);

  const cooled = must(recordEvidence(store, 'ice_door', { source: 'late', delta: 50 }));
  assert.equal(cooled.status, 'cooldown');
  assert.equal(cooled.store.nodes.ice_door.emergence, 30);
  store = must(stepIcebergStore(cooled.store, 10)).store;
  assert.equal(store.nodes.ice_door.waterLevel, 'aftermath');
  const awake = must(recordEvidence(store, 'ice_door', { source: 'rescue', delta: 50 }));
  assert.equal(awake.status, 'applied');
  step = must(stepIcebergStore(awake.store, 1));
  assert.deepEqual(step.transitions.map((t) => `${t.from}>${t.to}`), ['aftermath>surfacing']);
  assert.equal(step.store.transitionLog.length, 4);

  // Hysteresis: wobbling around the surface threshold inside the buffer band never flickers.
  let h = must(upsertFactor(createIcebergStore(), { id: 'wob', emergence: 45, surfaceAt: 40, emergeAt: 80 })).store;
  assert.equal(h.nodes.wob.waterLevel, 'surfacing');
  const seen = [];
  for (const [i, d] of [-10, 10, -10, 10].entries()) {
    h = must(recordEvidence(h, 'wob', { source: `s${i}`, delta: d })).store;
    const r = must(stepIcebergStore(h, 1));
    seen.push(...r.transitions);
    h = r.store;
  }
  assert.equal(seen.length, 0);
  const big = must(recordEvidence(h, 'wob', { source: 'big', delta: -30 }));
  assert.deepEqual(big.transitions.map((t) => t.to), ['submerged']);
  h = big.store;
  assert.deepEqual(must(stepIcebergStore(h, 1)).transitions, []);

  // Regression: crossing surfaceAt / emergeAt via evidence flips the level at once and explain never contradicts it.
  let r = must(upsertFactor(createIcebergStore(), { id: 'famine', label: '北境粮荒', emergence: 30, surfaceAt: 40, emergeAt: 75 })).store;
  assert.equal(r.nodes.famine.waterLevel, 'submerged');
  r = must(recordEvidence(r, 'famine', { source: 'scout', delta: 18 })).store;
  assert.equal(r.nodes.famine.emergence, 48);
  assert.equal(r.nodes.famine.waterLevel, 'surfacing');
  assert.equal(r.transitionLog.at(-1).to, 'surfacing');
  assert.ok(!explainFactor(r, 'famine').text.includes('低于冒尖线，还差 0'));
  r = must(recordEvidence(r, 'famine', { source: 'granary', delta: 30 })).store;
  assert.equal(r.nodes.famine.waterLevel, 'emerged');
  assert.deepEqual(r.transitionLog.map((t) => t.to), ['surfacing', 'emerged']);
  const odd = { ...r, nodes: { famine: { ...r.nodes.famine, waterLevel: 'submerged' } } };
  assert.ok(!explainFactor(odd, 'famine').text.includes('低于冒尖线，还差 0'));
  assert.equal(recordEvidence(h, 'nope', { source: 'a', delta: 1 }).code, 'UNKNOWN_FACTOR');
  assert.equal(recordEvidence(h, 'wob', { source: '', delta: 1 }).code, 'EMPTY_SOURCE');
  assert.equal(recordEvidence(h, 'wob', { source: 'a', delta: 'x' }).code, 'BAD_DELTA');
});

test('ICE-2 explain, diagnose and deterministic replay', () => {
  const ops = [
    (s) => upsertFactor(s, { id: 'stuck', label: '死水', emergence: 20, ratePerTick: 0 }),
    (s) => upsertFactor(s, {
      id: 'ghosty', label: '幽灵线', emergence: 30, ratePerTick: 1, sources: ['ghost'],
      passiveFactors: [{ delta: 2 }],
    }),
    (s) => upsertFactor(s, { id: 'live', label: '活线', emergence: 5, ratePerTick: 2, sources: ['tip'] }),
    (s) => recordEvidence(s, 'live', { source: 'tip', delta: 12, note: '线人' }),
    (s) => recordEvidence(s, 'live', { source: 'diary', delta: 6 }),
    (s) => stepIcebergStore(s, 4),
    (s) => stepIcebergStore(s, 8),
    ...[1, 2, 3, 4].map((n) => (s) => upsertFactor(s, { id: `c${n}`, emergence: 50 })),
    (s) => stepIcebergStore(s, 1),
  ];
  let store = createIcebergStore();
  const states = [];
  for (const op of ops) {
    store = must(op(store)).store;
    states.push(store);
  }
  states.forEach((s) => {
    const r = replayIceberg({}, s.eventLog);
    assert.equal(r.ok, true);
    assert.equal(r.hash, hashIceberg(s));
    assert.deepEqual(r.store.nodes, s.nodes);
  });
  const again = replayIceberg({}, clone(store.eventLog));
  assert.equal(again.hash, replayIceberg({}, store.eventLog).hash);
  const tampered = clone(store.eventLog);
  tampered[3].delta += 1;
  assert.notEqual(replayIceberg({}, tampered).hash, hashIceberg(store));
  assert.equal(replayIceberg({}, [{ type: 'bogus' }]).code, 'BAD_EVENT');

  const ex = explainFactor(store, 'live');
  assert.equal(ex.ok, true);
  assert.match(ex.text, /活线/);
  assert.match(ex.text, new RegExp(ex.waterLevel === 'surfacing' ? '冒尖征兆' : '出水显现|深水潜伏'));
  assert.equal(ex.topSources[0].source, 'tip');
  assert.equal(ex.distanceToSurface, Math.round((store.nodes.live.surfaceAt - store.nodes.live.emergence) * 100) / 100);
  assert.equal(explainFactor(store, 'zzz').ok, false);
  assert.match(explainFactor(store, 'stuck').text, /深水潜伏|冒尖征兆/);

  const diag = diagnoseIceberg(store);
  const codes = diag.findings.map((f) => f.code);
  assert.equal(diag.healthy, false);
  assert.ok(codes.includes('stuck_factor'));
  assert.ok(codes.includes('missing_passive_target'));
  assert.ok(codes.includes('orphaned_source'));
  assert.ok(codes.includes('crowded_surfacing'));
  assert.ok(diag.findings.find((f) => f.code === 'stuck_factor' && f.id === 'stuck'));
  assert.ok(diag.findings.find((f) => f.code === 'orphaned_source' && f.source === 'ghost'));
  assert.equal(diagnoseIceberg(createIcebergStore()).healthy, true);
});

test('ICE-3 lossless cube round-trip keeps unrelated cube fields', () => {
  let cube = createEmptyCube();
  cube = upsertIcebergNode(cube, { id: 'ice_a', label: '旧案', emergence: 30, ratePerTick: 1 }).cube;
  cube = upsertFacetBundle(cube, { id: 'bnd_a', label: '对峙', icebergRef: 'ice_a' }).cube;
  cube = placeOnTimeline(cube, { id: 'pl_a', refId: 'bnd_a', startTick: 1, duration: 3 }).cube;
  const frozen = clone(cube);

  assert.deepEqual(toCubeIcebergs(fromCubeIcebergs(cube), cube).cube, cube, 'unedited round trip is identical');

  let store = fromCubeIcebergs(cube);
  store = must(upsertFactor(store, { id: 'ice_b', label: '新线', emergence: 50, sources: ['x'] })).store;
  store = must(recordEvidence(store, 'ice_a', { source: 'x', delta: 15 })).store;
  store = must(stepIcebergStore(store, 2)).store;
  const out = must(toCubeIcebergs(store, cube)).cube;
  assert.deepEqual(cube, frozen, 'input cube is never mutated');
  assert.deepEqual(out.facetBundles, cube.facetBundles);
  assert.deepEqual(out.timelinePlacements, cube.timelinePlacements);
  assert.deepEqual(out.timelineTracks, cube.timelineTracks);
  assert.deepEqual(out.composites, cube.composites);
  assert.equal(out.schema, cube.schema);
  assert.equal(out.tick, 2);
  assert.ok(out.icebergNodes.ice_b);
  assert.equal(out.icebergNodes.ice_a.emergence, 30 + 15 + 2);
  assert.equal(out.icebergNodes.ice_a.waterLevel, 'surfacing');
  assert.ok(out.icebergLog.evidenceLog.length >= 1);
  const back = fromCubeIcebergs(out);
  assert.equal(hashIceberg(back), hashIceberg(store));
  assert.equal(stepIcebergNodes(out, 1).ok, true, 'cube kernel still accepts the standalone nodes');
});

const newProj = () => createNleProject({ title: '第一幕', fps: 24 });

test('NLE-1 splitClip preserves inPoint, duration and metadata, and fails closed', () => {
  let proj = newProj();
  proj = must(addClip(proj, {
    id: 'a', refKind: 'bundle', refId: 'b1', label: '开场', trackId: 'trk_event', startTick: 2, duration: 6,
    inPoint: 1, speed: 2, transitionIn: 'fade', transitionOut: 'dissolve',
  })).proj;
  const res = must(splitClip(proj, 'a', 5));
  const [l, r] = [res.proj.clips.find((c) => c.id === res.leftId), res.proj.clips.find((c) => c.id === res.rightId)];
  assert.equal(res.proj.clips.length, 2);
  assert.equal(l.startTick, 2);
  assert.equal(l.duration, 3);
  assert.equal(l.inPoint, 1);
  assert.equal(r.startTick, 5);
  assert.equal(r.duration, 3);
  assert.equal(r.inPoint, 7);
  assert.equal(l.duration + r.duration, 6);
  for (const c of [l, r]) {
    assert.equal(c.speed, 2);
    assert.equal(c.refId, 'b1');
    assert.equal(c.label, '开场');
    assert.equal(c.trackId, 'trk_event');
  }
  assert.equal(l.transitionIn, 'fade');
  assert.equal(r.transitionOut, 'dissolve');
  assert.notEqual(l.id, r.id);
  for (const bad of [2, 8, 9, 0, -1, Number.NaN, 'x']) {
    const f = splitClip(proj, 'a', bad);
    assert.equal(f.ok, false, `split at ${bad}`);
    assert.equal(f.proj, proj, 'failed edit returns the untouched project');
  }
  assert.equal(splitClip(proj, 'nope', 4).code, 'UNKNOWN_CLIP');
  const trimmed = must(trimClip(proj, 'a', { duration: 2, inPoint: 4 }));
  assert.equal(trimmed.clip.duration, 2);
  assert.equal(trimmed.clip.inPoint, 4);
  assert.equal(proj.clips[0].duration, 6, 'trim is non-destructive to the previous project value');
  assert.equal(trimClip(proj, 'a', { duration: 0 }).code, 'BAD_DURATION');
  assert.equal(addClip(proj, { refId: 'x', trackId: 'ghost', duration: 1 }).code, 'UNKNOWN_TRACK');
});

test('NLE-2 ripple delete and insert stay on their own track and never go negative', () => {
  let proj = newProj();
  const add = (spec) => { proj = must(addClip(proj, spec)).proj; };
  add({ id: 'e1', refId: 'b1', trackId: 'trk_event', startTick: 0, duration: 4 });
  add({ id: 'e2', refId: 'b2', trackId: 'trk_event', startTick: 4, duration: 4 });
  add({ id: 'e3', refId: 'b3', trackId: 'trk_event', startTick: 8, duration: 2 });
  add({ id: 'v1', refId: 'art1', refKind: 'art', trackId: 'trk_visual', startTick: 4, duration: 2 });
  const startOf = (p, id) => p.clips.find((c) => c.id === id)?.startTick;

  const del = must(rippleDeleteClip(proj, 'e2'));
  assert.equal(del.proj.clips.length, 3);
  assert.equal(startOf(del.proj, 'e1'), 0);
  assert.equal(startOf(del.proj, 'e3'), 4, 'zero gap after ripple delete');
  assert.equal(startOf(del.proj, 'v1'), 4, 'other tracks untouched');
  const first = must(rippleDeleteClip(proj, 'e1'));
  assert.ok(first.proj.clips.every((c) => c.startTick >= 0));
  assert.equal(startOf(first.proj, 'e2'), 0);
  assert.equal(startOf(first.proj, 'e3'), 4);
  assert.equal(rippleDeleteClip(proj, 'zzz').code, 'UNKNOWN_CLIP');

  const ins = must(rippleInsertClip(proj, { id: 'n1', refId: 'bn', trackId: 'trk_event', startTick: 2, duration: 3 }));
  const ev = ins.proj.clips.filter((c) => c.trackId === 'trk_event').sort((a, b) => a.startTick - b.startTick);
  assert.deepEqual(ev.map((c) => [c.startTick, c.duration]), [[0, 2], [2, 3], [5, 2], [7, 4], [11, 2]]);
  assert.equal(ev[2].inPoint, 2, 'straddling clip was split with an inPoint offset');
  assert.deepEqual(detectOverlaps(ins.proj), []);
  assert.equal(startOf(ins.proj, 'v1'), 4);
  const total = ev.reduce((s, c) => s + c.duration, 0);
  assert.equal(total, 4 + 4 + 2 + 3);
  const atEnd = must(rippleInsertClip(proj, { refId: 'tail', trackId: 'trk_event', startTick: 10, duration: 1 }));
  assert.equal(atEnd.proj.clips.length, 5);
  assert.equal(rippleInsertClip(proj, { refId: 'x', trackId: 'trk_event', startTick: -1, duration: 1 }).code, 'BAD_START');
});

test('NLE-3 keyframes, overlaps, nesting and shooting script export', () => {
  let proj = newProj();
  proj = must(addClip(proj, { id: 'k', refId: 'b1', trackId: 'trk_visual', startTick: 2, duration: 4 })).proj;
  proj = must(addKeyframe(proj, 'k', { prop: 'opacity', tick: 0, value: 0, easing: 'linear' })).proj;
  proj = must(addKeyframe(proj, 'k', { prop: 'opacity', tick: 4, value: 1, easing: 'linear' })).proj;
  proj = must(addKeyframe(proj, 'k', { prop: 'zoom', tick: 0, value: 1 })).proj;
  proj = must(addKeyframe(proj, 'k', { prop: 'zoom', tick: 4, value: 2 })).proj;
  assert.equal(evaluateClipProps(proj, 'k', 4).props.opacity, 0.5);
  assert.equal(evaluateClipProps(proj, 'k', 3).props.zoom, lerp(1, 2, 0.25, 'easeInOut'));
  assert.equal(evaluateClipProps(proj, 'k', 0).props.opacity, 0);
  assert.equal(evaluateClipProps(proj, 'k', 99).props.opacity, 1);
  assert.equal(addKeyframe(proj, 'k', { prop: 'opacity', tick: 1, value: 1, easing: 'bogus' }).code, 'BAD_EASING');
  assert.equal(addKeyframe(proj, 'k', { prop: 'opacity', tick: 9, value: 1 }).code, 'KEYFRAME_OUT_OF_RANGE');
  const cut = must(splitClip(proj, 'k', 4));
  assert.equal(evaluateClipProps(cut.proj, cut.rightId, 4).props.opacity, 0.5, 'split keeps the curve continuous');
  assert.equal(evaluateClipProps(cut.proj, cut.leftId, 4).props.opacity, 0.5);
  assert.equal(evaluateClipProps(cut.proj, cut.rightId, 6).props.opacity, 1);

  proj = must(addClip(proj, { id: 'o1', refId: 'b2', trackId: 'trk_visual', startTick: 5, duration: 3 })).proj;
  proj = must(addClip(proj, { id: 'o2', refId: 'b3', trackId: 'trk_visual', startTick: 5, duration: 1, lane: 1 })).proj;
  proj = must(addClip(proj, { id: 'ev', label: '会面', refId: 'b4', trackId: 'trk_event', startTick: 0, duration: 2 })).proj;
  const overlaps = detectOverlaps(proj);
  assert.deepEqual(overlaps.map((o) => [o.a, o.b, o.overlapStart, o.overlapEnd]), [['k', 'o1', 5, 6]]);

  const nested = must(nestSelection(proj, ['k', 'o1'], { label: '追逐戏' }));
  const comp = nested.clip;
  assert.equal(comp.refKind, 'composite');
  assert.equal(comp.trackId, 'trk_event');
  assert.equal(comp.startTick, 2);
  assert.equal(comp.duration, 6);
  assert.deepEqual(comp.inner.map((c) => [c.id, c.startTick]), [['k', 0], ['o1', 3]]);
  assert.equal(nested.proj.clips.some((c) => c.id === 'k'), false);
  assert.equal(comp.inner[0].keyframes.length, 4, 'inner clips are preserved intact');
  assert.equal(nestSelection(proj, [], {}).code, 'EMPTY_SELECTION');
  assert.equal(nestSelection(proj, ['k', 'nope'], {}).code, 'UNKNOWN_CLIP');

  const json = must(exportShootingScript(nested.proj, { format: 'json' }));
  const parsed = JSON.parse(json.text);
  assert.deepEqual(parsed.shots.map((s) => s.clipId), ['ev', 'k', 'o1', 'o2']);
  assert.deepEqual(parsed.shots.map((s) => s.shot), [1, 2, 3, 4]);
  assert.equal(parsed.shots[2].startTick, 5);
  assert.equal(parsed.shots[1].sequence, '追逐戏');
  assert.equal(parsed.fps, 24);
  assert.equal(parsed.totalTicks, 8);
  const md = must(exportShootingScript(nested.proj, { format: 'markdown' }));
  assert.match(md.text, /^# 第一幕/);
  assert.match(md.text, /追逐戏/);
  assert.equal(md.text.split(new RegExp('\\r?\\n')).filter((l) => l.startsWith('| ')).length, 5);
  assert.equal(exportShootingScript(proj, { format: 'xml' }).code, 'BAD_FORMAT');
});

test('NLE-4 lossless cube timeline round-trip keeps icebergs and bundles', () => {
  let cube = createEmptyCube();
  cube = upsertIcebergNode(cube, { id: 'ice_a', label: '旧案', emergence: 30 }).cube;
  cube = upsertFacetBundle(cube, { id: 'bnd_a', label: '对峙', icebergRef: 'ice_a' }).cube;
  cube = placeOnTimeline(cube, { id: 'pl_a', refId: 'bnd_a', trackId: 'trk_event', startTick: 0, duration: 4 }).cube;
  cube = placeOnTimeline(cube, { id: 'pl_b', refId: 'bnd_a', trackId: 'trk_event', startTick: 4, duration: 4 }).cube;
  cube = placeOnTimeline(cube, { id: 'pl_c', refId: 'bnd_a', trackId: 'trk_visual', startTick: 4, duration: 2 }).cube;
  const frozen = clone(cube);
  assert.deepEqual(toCubeTimeline(fromCubeTimeline(cube), cube).cube, cube, 'unedited round trip is identical');
  const script = must(exportShootingScript(fromCubeTimeline(cube), { format: 'markdown' }));
  assert.ok(script.text.includes('对峙'), 'shooting script shows the bundle label, not the raw id');

  let proj = fromCubeTimeline(cube);
  proj = must(splitClip(proj, 'pl_a', 2)).proj;
  proj = must(rippleDeleteClip(proj, 'pl_b')).proj;
  proj = must(addKeyframe(proj, 'pl_c', { prop: 'opacity', tick: 0, value: 0 })).proj;
  const out = must(toCubeTimeline(proj, cube)).cube;
  assert.deepEqual(cube, frozen, 'input cube is never mutated');
  assert.deepEqual(out.icebergNodes, cube.icebergNodes);
  assert.deepEqual(out.facetBundles, cube.facetBundles);
  assert.deepEqual(out.composites, cube.composites);
  assert.deepEqual(out.timelineTracks, cube.timelineTracks);
  assert.equal(out.timelinePlacements.length, 3);
  const pure = ['duration', 'id', 'lane', 'refId', 'refKind', 'startTick', 'trackId'];
  for (const p of out.timelinePlacements) assert.deepEqual(Object.keys(p).sort(), pure, 'placements stay pure');
  const right = out.timelinePlacements.find((p) => p.startTick === 2 && p.trackId === 'trk_event');
  assert.equal(right.duration, 2);
  assert.equal(out.nleMeta[right.id].inPoint, 2);
  assert.equal(out.nleMeta.pl_c.keyframes.length, 1);
  assert.ok(out.nextSeq > cube.nextSeq - 1);
  const again = fromCubeTimeline(out);
  assert.deepEqual(again.clips, proj.clips.map((c) => again.clips.find((x) => x.id === c.id)));
  assert.equal(again.clips.find((c) => c.id === right.id).inPoint, 2);
});
