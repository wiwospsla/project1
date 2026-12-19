import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyGameToSim, createSimState } from '../src/streams/simulation.mjs';

test('an already consumed leak cannot mask another known leak', () => {
  const world = {
    worldTick: 2, origins: { council: { resources: { food: 1 } } },
    knowledge: { council: { audit: 0, a: 1, b: 2 } },
    facts: { audit: { predicate: 'audit_inquiry_active' },
      a: { predicate: 'secret_leak_arrived' }, b: { predicate: 'secret_leak_arrived' } },
  };
  let sim = createSimState();
  for (const id of ['a', 'b', null]) {
    const result = applyGameToSim(world, sim);
    assert.equal(result.burstFactId, id);
    sim = result.simState;
  }
  assert.equal(sim.burstCount, 2);
});
