// test/rpgmaker_plus.test.mjs - RPG Maker Plus semantic DSL compiler & runtime tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileSemanticScript, runSemanticScene } from '../src/core/rpgmaker_plus.mjs';

test('RPGPLUS-1 compiles semantic DSL (mood/promise/keep/if/say/hook) without numbered switches', () => {
  const script = [
    '# 风花节暮色场景',
    '@mood warm_evening',
    '@promise lantern_walk',
    '@say 安柏: 晚上一起去看花灯吗？ [tension=warm]',
    '@keep lantern_walk',
    '@if promise_lantern_walk_kept => 她笑着记下了这个约定。',
    '@hook onSceneEnd dusk',
  ].join('\n');
  const res = runSemanticScene(script);
  assert.equal(res.ok, true);
  assert.equal(res.world.switches.mood_warm_evening, true);
  assert.equal(res.world.switches.promise_lantern_walk_kept, true);
  assert.equal(res.openPromises.length, 0);
  assert.equal(res.trust, 10);
  assert.equal(res.lines.length, 2);
  assert.equal(res.hookEvents.length, 0);
});

test('RPGPLUS-2 fails closed on unknown directive and auto-inserts breath beat after 3 high-tension lines', () => {
  const bad = compileSemanticScript('@eval rm -rf /');
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].code, 'UNKNOWN_OR_INVALID_DIRECTIVE');

  const intense = [
    '@say 守卫: 警报响了！ [tension=high]',
    '@say 守卫: 城门失守！ [tension=high]',
    '@say 守卫: 敌人冲进广场！ [tension=high]',
    '@say 琴: 稳住阵线。 [tension=calm]',
  ].join('\n');
  const r = runSemanticScene(intense, { autoBreathBeat: true });
  assert.equal(r.ok, true);
  assert.equal(r.breathInserted, true);
  assert.ok(r.lines.some((l) => l.autoBreath === true));
});
