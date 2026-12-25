// Tests for V4 orthogonal architecture (src/core/cube_architecture.mjs)
// Uses the user's exact "door animation" scenario to prove Iceberg, FacetBundle & Timeline independence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyCube,
  upsertIcebergNode,
  stepIcebergNodes,
  sinkIcebergToAftermath,
  upsertFacetBundle,
  replaceBundleFacet,
  placeOnTimeline,
  moveTimelinePlacement,
  removeTimelinePlacement,
  sampleCubeAtTick,
  upsertComposite,
  resolveCastingSlots,
} from '../src/core/cube_architecture.mjs';
import { createActorCard } from '../src/core/entity_cards.mjs';

test('V4-A1 Iceberg runs common factors silently underwater, surfaces on threshold & sinks to aftermath', () => {
  let cube = createEmptyCube();
  cube = upsertIcebergNode(cube, {
    id: 'ice_tower_door',
    label: '旧钟楼铁门',
    emergence: 20,
    ratePerTick: 15,
    surfaceAt: 40,
    emergeAt: 75,
    passiveFactors: [{ target: 'sc_tower.alertLevel', delta: 2 }],
  }).cube;
  assert.equal(cube.icebergNodes.ice_tower_door.waterLevel, 'submerged');

  // Tick 2 -> emergence 50 -> surfacing (silent common factor emitted)
  const s1 = stepIcebergNodes(cube, 2);
  assert.equal(s1.cube.icebergNodes.ice_tower_door.waterLevel, 'surfacing');
  assert.ok(s1.transitions.some((t) => t.to === 'surfacing'));
  assert.ok(s1.passiveApplied.some((p) => p.icebergId === 'ice_tower_door' && p.scaledDelta === 4));

  // Tick 2 more -> emergence 80 -> emerged
  const s2 = stepIcebergNodes(s1.cube, 2);
  assert.equal(s2.cube.icebergNodes.ice_tower_door.waterLevel, 'emerged');

  // Aftermath sinks back without deleting the node
  const aft = sinkIcebergToAftermath(s2.cube, 'ice_tower_door', '门轴松动，留下冷风');
  assert.equal(aft.cube.icebergNodes.ice_tower_door.waterLevel, 'aftermath');
  assert.ok(aft.cube.icebergNodes.ice_tower_door.aftermathNote.includes('门轴松动'));
});

test('V4-A2 Door animation proves Iceberg, FacetBundle & Timeline are 100% orthogonal', () => {
  let cube = createEmptyCube();
  cube = upsertIcebergNode(cube, {
    id: 'ice_door', label: '旧钟楼铁门', emergence: 25, ratePerTick: 0,
    passiveFactors: [{ target: 'exit.locked', delta: 1 }],
  }).cube;
  cube = upsertFacetBundle(cube, {
    id: 'bnd_door_open',
    label: '旧钟楼铁门被打开',
    category: '过场',
    triggerFacet: { mode: 'action', summary: '拿到铜钥匙或撞门两次' },
    artFacet: {
      label: '铁门序列',
      intro: '吱呀声先入',
      outro: '冷风留痕',
      frames: [
        { state: 'closed', label: '关着的铁门' },
        { state: 'ajar', label: '半开漏冷光' },
        { state: 'open', label: '敞开' },
      ],
    },
    effectFacet: {
      summary: '解锁路线 + 屋内戒备+25 + 湿脚印',
      commands: [{ op: 'set_switch', key: 'door_open', value: true }],
    },
    icebergRef: 'ice_door',
    form: 'cutscene',
  }).cube;
  const pl = placeOnTimeline(cube, {
    id: 'pl_door', refKind: 'bundle', refId: 'bnd_door_open', trackId: 'trk_event', startTick: 2, duration: 3,
  });
  cube = pl.cube;

  // 1) Playhead sampling resolves the right keyframe at tick 2, 3.5, 4.9
  assert.equal(sampleCubeAtTick(cube, 1).activeCount, 0);
  assert.equal(sampleCubeAtTick(cube, 2).items[0].activeFrame.state, 'closed');
  assert.equal(sampleCubeAtTick(cube, 3.5).items[0].activeFrame.state, 'ajar');
  assert.equal(sampleCubeAtTick(cube, 4.5).items[0].activeFrame.state, 'open');

  // 2) Slide placement on timeline -> iceberg & bundle untouched!
  const beforeIce = JSON.stringify(cube.icebergNodes);
  const beforeBnd = JSON.stringify(cube.facetBundles);
  cube = moveTimelinePlacement(cube, 'pl_door', { startTick: 5, duration: 4 }).cube;
  assert.equal(JSON.stringify(cube.icebergNodes), beforeIce);
  assert.equal(JSON.stringify(cube.facetBundles), beforeBnd);
  assert.equal(sampleCubeAtTick(cube, 2).activeCount, 0);
  assert.equal(sampleCubeAtTick(cube, 5.1).items[0].activeFrame.state, 'closed');

  // 3) Remove placement from timeline -> iceberg & bundle still intact!
  cube = removeTimelinePlacement(cube, 'pl_door').cube;
  assert.equal(cube.timelinePlacements.length, 0);
  assert.equal(JSON.stringify(cube.icebergNodes), beforeIce);
  assert.equal(JSON.stringify(cube.facetBundles), beforeBnd);

  // 4) Swap ONLY art facet (iron door -> wooden door) -> trigger & effects untouched!
  const oldTrigger = JSON.stringify(cube.facetBundles.bnd_door_open.triggerFacet);
  const oldEffect = JSON.stringify(cube.facetBundles.bnd_door_open.effectFacet);
  cube = replaceBundleFacet(cube, 'bnd_door_open', 'artFacet', {
    label: '旧木门序列', intro: '轻推淡入', outro: '静止留缝',
    frames: [{ state: 'wood_closed', label: '木门关' }, { state: 'wood_ajar', label: '木门缝' }],
  }).cube;
  assert.equal(cube.facetBundles.bnd_door_open.artFacet.label, '旧木门序列');
  assert.equal(JSON.stringify(cube.facetBundles.bnd_door_open.triggerFacet), oldTrigger);
  assert.equal(JSON.stringify(cube.facetBundles.bnd_door_open.effectFacet), oldEffect);
});

test('V4-A3 Composite prefab casting slots auto-assign matching OC actors across AUs', () => {
  const a1 = createActorCard({ id: 'oc_soft', name: '小夏', defense: '委婉安抚', overrides: { autonomy: 40 } });
  const a2 = createActorCard({ id: 'oc_guard', name: '阿岚', defense: '嘴硬核对证据', overrides: { autonomy: 85 } });
  let cube = createEmptyCube();
  cube = upsertComposite(cube, {
    id: 'cmp_confront',
    label: '雨夜对质桥段',
    memberIds: ['bnd_door_open'],
    castSlots: [
      { slotId: 'slot_stubborn', roleHint: '嘴硬的守门人', needTag: '嘴硬', minAutonomy: 70 },
      { slotId: 'slot_other', roleHint: '来访者', needTag: '' },
    ],
    form: 'wits_duel',
  }).cube;

  const assigned = resolveCastingSlots(cube.composites.cmp_confront, [a1, a2]);
  assert.equal(assigned[0].actorId, 'oc_guard', 'must match high-autonomy stubborn OC');
  assert.equal(assigned[1].actorId, 'oc_soft', 'must fill remaining slot without double-booking');
});
