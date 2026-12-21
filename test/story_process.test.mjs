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
});
