// Tests for P1 RPG Maker MZ-aligned Gear Bus (src/core/gear_bus.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGearState,
  defaultEventPages,
  findActiveEventPage,
  makeSelfSwitchKey,
  runGearBusTurn,
} from '../src/core/gear_bus.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createDefaultWorldSim } from '../src/core/world_sim_plus.mjs';
import { createDefaultWindblumeEmergence } from '../src/core/emergence_engine.mjs';
import { createDirectorState } from '../src/core/event_director.mjs';
import { createStoryProcessState } from '../src/core/story_process.mjs';
import { createFestivalState } from '../src/core/festival_kernel.mjs';
import { createDuelState } from '../src/core/duel_layer_b.mjs';

test('GEAR-BUS-1 resolves highest-priority RPG Maker event page and isolates self-switches', () => {
  const pages = defaultEventPages();
  const base = createGearState({ variables: { trust: 50, tension: 20 } });
  assert.equal(findActiveEventPage(pages, base, { mapId: 'snow_cabin', eventId: 'scene_director' }).id, 'page_ambient_calm');

  const highTrust = createGearState({ variables: { trust: 75, tension: 20 } });
  assert.equal(findActiveEventPage(pages, highTrust, { mapId: 'snow_cabin', eventId: 'scene_director' }).id, 'page_trust_warm_echo');

  const crisis = createGearState({ variables: { trust: 75, tension: 70 } });
  assert.equal(findActiveEventPage(pages, crisis, { mapId: 'snow_cabin', eventId: 'scene_director' }).id, 'page_tension_crisis');

  // Self-switch B set ONLY for snow_cabin must suppress crisis page there, NOT in windblume_plaza!
  const selfKey = makeSelfSwitchKey('snow_cabin', 'scene_director', 'B');
  const firedInCabin = createGearState({ variables: { trust: 75, tension: 70 }, selfSwitches: { [selfKey]: true } });
  assert.equal(
    findActiveEventPage(pages, firedInCabin, { mapId: 'snow_cabin', eventId: 'scene_director' }).id,
    'page_trust_warm_echo',
  );
  assert.equal(
    findActiveEventPage(pages, firedInCabin, { mapId: 'windblume_plaza', eventId: 'scene_director' }).id,
    'page_tension_crisis',
  );
});

test('GEAR-BUS-2 drives all 7 P1 engines in one deterministic low-compute turn incl. DSMP steering', () => {
  const rp = {
    ...createRpWorldState(),
    preset: 'dsmp_s2',
    scene: 'snow_cabin',
    variables: { trust: 65, tension: 72, coins: 40 },
    companion: 'Technoblade',
  };
  const out = runGearBusTurn({
    rpState: rp,
    simState: createDefaultWorldSim(),
    emergenceState: createDefaultWindblumeEmergence(),
    directorState: createDirectorState(),
    storyProcessState: createStoryProcessState('dsmp_s2'),
    festivalState: createFestivalState({ seed: 42 }),
    duelState: createDuelState({ seed: 42 }),
    gearState: createGearState(),
    playerAction: '质问北境雪屋的密信真相',
  });
  assert.equal(out.ok, true);
  assert.equal(out.gearTrace.gearsTurned, 7);
  assert.equal(out.gearState.variables.tension, 72);
  assert.equal(out.activePage.id, 'page_tension_crisis');
  assert.equal(out.gearState.switches.crisis_alert, true);
  assert.equal(out.gearState.selfSwitches[makeSelfSwitchKey('snow_cabin', 'scene_director', 'B')], true);
  assert.ok(out.compactSteeringBlock.includes('高张力自动抢占危机页'));
  assert.ok(out.compactSteeringBlock.includes('承诺账本(festival)='));
  assert.ok(out.compactSteeringBlock.includes('博弈账本(duel)='));
  assert.ok(out.storySteering.length > 0, 'DSMP preset must also receive story_process steering');
});
