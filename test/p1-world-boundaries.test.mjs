import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createActorCard } from '../src/core/entity_cards.mjs';
import { upsertIcebergNode, upsertFacetBundle } from '../src/core/cube_architecture.mjs';
import { runCubeRuntimeTick } from '../src/core/cube_runtime.mjs';

function setup(order, connected = true) {
  const s = createEmptyStudioState();
  s.actors.other = createActorCard({ id: 'other', name: '旁观者' });
  for (const id of order) s.cube = upsertIcebergNode(s.cube, { id, emergence: 74, ratePerTick: 2 }).cube;
  s.cube = upsertFacetBundle(s.cube, { id: 'send', icebergRef: 'origin',
    ports: { out: connected ? ['receive'] : [] } }).cube;
  s.cube = upsertFacetBundle(s.cube, { id: 'receive', icebergRef: 'dest', ports: { in: ['send'] },
    triggerFacet: { condition: { switchTrue: 'present' } },
    effectFacet: { commands: [{ op: 'add_belief', actorId: 'oc_1', text: '船已到港' }] } }).cube;
  s.switches.present = true;
  return s;
}

for (const order of [['origin', 'dest'], ['dest', 'origin']]) {
  test(`p1-world-boundaries delivery requires cause and next tick ${order.join('-')}`, () => {
    const step = s => runCubeRuntimeTick(s).state;
    const knows = s => s.actors.oc_1.beliefs.knows.includes('船已到港');
    const first = step(setup(order));
    assert.equal(knows(first), false);
    const resumed = JSON.parse(JSON.stringify(first));
    resumed.switches.present = false;
    const waiting = step(resumed);
    assert.equal(knows(waiting), false);
    waiting.switches.present = true;
    const delivered = step(waiting);
    assert.equal(knows(delivered), true);
    assert.equal(delivered.actors.other.beliefs.knows.includes('船已到港'), false);
    assert.equal(delivered.cube.icebergNodes.dest.waterLevel, 'aftermath');
    assert.deepEqual(runCubeRuntimeTick(delivered).emergedExecutions, []);
    assert.equal(knows(step(step(setup(order, false)))), false);
  });
}
