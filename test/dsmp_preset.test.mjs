// test/dsmp_preset.test.mjs - DSMP Season 2 (Technoblade) 3-phase preset & purity tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DSMP_LOCATIONS,
  DSMP_NPCS,
  DSMP_PHASES,
  createDsmpRpState,
  createDsmpSimNodes,
} from '../src/core/presets.mjs';

test('DSMP-1 provides Technoblade 3-phase arc, locations, NPCs, lorebook & Syndicate sim nodes', () => {
  assert.equal(DSMP_PHASES.length, 3);
  assert.ok(DSMP_LOCATIONS.some((l) => l.id === 'snow_cabin'));
  assert.ok(DSMP_NPCS.techno && DSMP_NPCS.philza && DSMP_NPCS.dream);

  const st = createDsmpRpState();
  assert.equal(st.preset, 'dsmp_s2');
  assert.equal(st.companion, 'Technoblade');
  assert.equal(st.scene, 'snow_cabin');
  assert.equal(st.phaseIndex, 0);
  assert.ok(st.history.length >= 1);
  assert.ok(st.history[0].content.includes('退休种土豆'));

  const sim = createDsmpSimNodes();
  assert.ok(sim.nodes.some((n) => n.id === 'inst_syndicate'));
  assert.ok(sim.nodes.some((n) => n.id === 'act_techno'));
  assert.ok(sim.edges.length >= 5);
});
