// Tests for narrative_gear.mjs (classical narratology wired into live RP steering)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileBeatContract,
  formatBeatContractLines,
} from '../src/core/narrative_gear.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';
import { compileStudioSteeringForRp } from '../src/core/studio_rp_bridge.mjs';
import { createStoryProcessState, setStructureMode } from '../src/core/story_process.mjs';

test('GEAR-1 compiles classic narratology BeatContract (McKee/StoryGrid/Truby/Egri/Fabula/Genette/Chekhov)', () => {
  const st = createEmptyStudioState();
  const c = compileBeatContract(st, { preset: 'windblume', focalization: 'internal' });
  assert.equal(c.ok, true);
  assert.equal(c.schema, 'p1.beat_contract.v1');
  assert.equal(c.storyGridOk, true);
  assert.ok(c.premise.length > 0, 'Egri premise must be present');
  assert.ok(c.controllingIdea.length > 0, 'Story Grid controlling idea must be present');
  assert.ok(c.turningEngine.rule.includes('McKee Gap'), 'conflict mode must emit McKee Gap');
  assert.ok(c.dramaticIrony.length > 0, 'dramatic irony gap must be computed');
  assert.ok(c.openForeshadows.length >= 2, 'Chekhov open guns must be surfaced');
  assert.ok(c.institutions.length >= 2, 'real institution tensions must be surfaced');

  const lines = formatBeatContractLines(c);
  assert.ok(lines.includes('聚焦视角(Genette)'));
  assert.ok(lines.includes('戏剧反讽差'));
  assert.ok(lines.includes('推动引擎(conflict_mckee_coyne)'));
  assert.ok(lines.includes('硬禁止红线'));
});

test('GEAR-2 respects Kishotenketsu structure mode and DSMP S2 preset inside compileStudioSteeringForRp', () => {
  let st = createEmptyStudioState();
  st = applyStudioAction(st, { op: 'update_actor_profile', name: 'Technoblade' }).state;
  const dsmpSp = setStructureMode(createStoryProcessState('dsmp_s2'), 'kishotenketsu').state;
  st = { ...st, preset: 'dsmp_s2', storyProcess: dsmpSp };

  const c = compileBeatContract(st, { focalization: 'external' });
  assert.equal(c.structureMode, 'kishotenketsu');
  assert.ok(c.turningEngine.rule.includes('起承转合'));
  assert.ok(c.focalizationZh.includes('外聚焦'));
  assert.ok(c.weakness.length > 0 && c.moralNeed.length > 0, 'Truby weakness/moralNeed matched for Technoblade');

  const steer = compileStudioSteeringForRp(st);
  assert.ok(steer.includes('起承转合'), 'studio_rp_bridge must embed live narrative_gear contract');
  assert.ok(steer.includes('恩情债') || steer.includes('松散同盟'), 'DSMP institutional friction must appear');
});
