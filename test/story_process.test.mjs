// test/story_process.test.mjs - Externalized Storytelling Process (Story/Game/Character Logic + Philosophy/State) tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStoryProcessState,
  setSyuzhetMode,
  upsertForeshadow,
  updateCharacterBdi,
  addAuthorOverride,
  auditStoryProcess,
  compileStorySteeringBlock,
  evaluateStoryGridScene,
  setStructureMode,
  evaluateSceneMechanics,
  createDsmpStoryProcessState,
} from '../src/core/story_process.mjs';

test('STORYPROC-1 enforces grounded Fabula/Syuzhet, Chekhov gun evidence, and BDI+ToM blind spots', () => {
  const s0 = createStoryProcessState();
  assert.ok(s0.institutions.length >= 3);
  assert.ok(s0.characters.jean.philosophy.includes('康德'));
  assert.ok(s0.characters.diluc.philosophy.includes('尼采'));

  const sy = setSyuzhetMode(s0, 'mystery');
  assert.equal(sy.ok, true);
  assert.equal(sy.state.syuzhetMode, 'mystery');
  assert.equal(setSyuzhetMode(s0, 'invalid_mode').ok, false);

  // Payoff without evidence MUST be rejected (prevents fake closure of dangling plot holes)
  const badGun = upsertForeshadow(sy.state, { id: 'gun_poem', status: 'paid_off', evidence: '' });
  assert.equal(badGun.ok, false);
  assert.equal(badGun.code, 'MISSING_PAYOFF_EVIDENCE');

  const okGun = upsertForeshadow(sy.state, {
    id: 'gun_poem', status: 'paid_off', tick: 6, evidence: '迪卢克在二楼亲口承认刻痕来自去年旧约',
  });
  assert.equal(okGun.ok, true);

  const bdi = updateCharacterBdi(okGun.state, {
    id: 'jean', intention: '先私下核对旧约再决定是否戒严', blindSpot: '尚不知酒馆二楼已有目击者',
  });
  assert.equal(bdi.ok, true);
  const ov = addAuthorOverride(bdi.state, '禁止让琴无故全知或为了讨好玩家突然放弃秩序原则');
  assert.equal(ov.ok, true);

  const aud = auditStoryProcess(ov.state);
  assert.equal(aud.ok, true);
  assert.equal(aud.paidGunCount, 1);
  assert.equal(aud.overrideCount, 1);

  const block = compileStorySteeringBlock(ov.state, { activeActorId: 'jean' });
  assert.ok(block.includes('角色逻辑(BDI/琴)'));
  assert.ok(block.includes('认知盲区=尚不知酒馆二楼已有目击者'));
  assert.ok(block.includes('作者纠偏红线'));
  assert.ok(block.includes('正式法令 vs 民间潜规则'));
  assert.ok(block.includes('Story Grid 控制思想'));
  assert.equal(aud.storyGridOk, true);

  // Shawn Coyne Story Grid 5 Commandments + Value Shift gate
  const flatScene = evaluateStoryGridScene({
    incitingIncident: '出现问题', startValue: '平静', endValue: '平静',
  });
  assert.equal(flatScene.ok, false);
  assert.equal(flatScene.verdict, 'SCENE_FLAT_OR_INCOMPLETE');
  assert.equal(flatScene.hasValueShift, false);

  const realScene = evaluateStoryGridScene({
    incitingIncident: '诗签出现',
    progressiveComplications: '行会拒交临时税',
    crisis: '强压戒严还是公开旧约',
    climax: '当众坦白旧约',
    resolution: '短期撕裂但换回公信',
    startValue: '隐瞒表象(-)',
    endValue: '互信重建(+)',
  });
  assert.equal(realScene.ok, true);
  assert.equal(realScene.verdict, 'SCENE_WORKS');
});

test('STORYPROC-2 integrates McKee Gap, Truby arcs/opposition, Kishotenketsu mode, and DSMP blueprint', () => {
  const wb = createStoryProcessState('windblume');
  assert.equal(wb.structureMode, 'conflict');
  assert.ok(wb.premise && wb.sceneGap.expected !== wb.sceneGap.actual);
  assert.ok(wb.webOfOpposition.length >= 3);
  const mechWb = evaluateSceneMechanics(wb);
  assert.equal(mechWb.ok, true);
  assert.equal(mechWb.hasGap, true);
  assert.equal(mechWb.hasCharacterArcs, true);

  const kisho = setStructureMode(wb, 'kishotenketsu');
  assert.equal(kisho.ok, true);
  assert.equal(setStructureMode(wb, 'unknown').ok, false);
  const kishoBlock = compileStorySteeringBlock(kisho.state, { activeActorId: 'venti' });
  assert.ok(kishoBlock.includes('起承转合(Kishōtenketsu)'));
  assert.ok(kishoBlock.includes('弱点/道德需求(Truby)'));
  assert.ok(kishoBlock.includes('对抗关系网(Truby)'));

  const dsmp = createStoryProcessState('dsmp_s2');
  assert.equal(dsmp.preset, 'dsmp_s2');
  assert.equal(dsmp.characters.techno.name, 'Technoblade');
  assert.equal(evaluateSceneMechanics(dsmp).ok, true);
  const dsmpBlock = compileStorySteeringBlock(dsmp, { activeActorId: 'techno' });
  assert.ok(dsmpBlock.includes('McKee Gap'));
  assert.ok(dsmpBlock.includes('Technoblade'));
  assert.equal(createDsmpStoryProcessState().preset, 'dsmp_s2');
});
