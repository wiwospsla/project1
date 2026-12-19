// RED test for P1 Game/Contention Layer B (decoupled from story/UI, B -> S one-way).
// Covers:
//   Z1: Strip story/dialogue/UI completely -> two decision paths still diverge & removing counter rule breaks path A.
//   Z2: Full reskin (original theater / replaced assets+dialogue / headless) -> identical canonical state hash.
//   Z4: No dominant single-button strategy across distinct enemy intents (anti-Excel trivial game).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDuelState,
  ENEMY_INTENTS,
  PLAYER_ACTIONS,
  stepDuelTurn,
  computeDuelHash,
  projectDuelTheater,
} from '../src/core/duel_layer_b.mjs';

test('Z1 strip story/UI: two strategies diverge deterministically; counter requires focus & interrupts charge', () => {
  const s0 = createDuelState({ seed: 42, enemyIntent: ENEMY_INTENTS.CHARGE });

  // Path A: guard (builds focus + cuts charge dmg) -> next turn interrupt (spends focus, cancels charge!)
  const a1 = stepDuelTurn(s0, { action: PLAYER_ACTIONS.GUARD });
  assert.equal(a1.ok, true);
  assert.ok(a1.state.player.focus > s0.player.focus, 'GUARD builds focus');
  assert.equal(a1.settlement.enemyIntentResolved, ENEMY_INTENTS.CHARGE);
  assert.ok(a1.state.player.hp > 0);

  const sCharge = { ...a1.state, enemy: { ...a1.state.enemy, intent: ENEMY_INTENTS.CHARGE } };
  const a2 = stepDuelTurn(sCharge, { action: PLAYER_ACTIONS.INTERRUPT });
  assert.equal(a2.ok, true);
  assert.equal(a2.settlement.interrupted, true, 'INTERRUPT with focus cancels enemy charge');
  assert.equal(a2.settlement.damageToPlayer, 0, 'cancelled charge deals zero damage');
  assert.ok(a2.state.enemy.hp < sCharge.enemy.hp, 'successful interrupt damages enemy');

  // Path B: spam STRIKE into CHARGE -> eats full heavy damage, diverges sharply from Path A
  const b1 = stepDuelTurn(s0, { action: PLAYER_ACTIONS.STRIKE });
  const b2 = stepDuelTurn({ ...b1.state, enemy: { ...b1.state.enemy, intent: ENEMY_INTENTS.CHARGE } },
    { action: PLAYER_ACTIONS.STRIKE });
  assert.notEqual(computeDuelHash(a2.state), computeDuelHash(b2.state), 'distinct paths must produce distinct hashes');
  assert.ok(a2.state.player.hp > b2.state.player.hp, 'countering charge preserves significantly more HP');

  // Over-commitment / insufficient focus fails closed or triggers backlash (A5 resource risk)
  const lowFocus = createDuelState({ seed: 42, enemyIntent: ENEMY_INTENTS.CHARGE, playerFocus: 0 });
  const back = stepDuelTurn(lowFocus, { action: PLAYER_ACTIONS.INTERRUPT });
  assert.equal(back.ok, true);
  assert.equal(back.settlement.interrupted, false, 'INTERRUPT without focus cannot cancel charge');
  assert.ok(back.settlement.damageToPlayer >= 6, 'failed interrupt eats full charge backlash');
});

test('Z2 reskin isomorphism: original / custom uploaded assets+dialogue / headless share exact state hash', () => {
  const s0 = createDuelState({ seed: 777, enemyIntent: ENEMY_INTENTS.STRIKE });
  const turn = stepDuelTurn(s0, { action: PLAYER_ACTIONS.STRIKE });
  const baseHash = computeDuelHash(turn.state);

  const theaterDefault = projectDuelTheater(turn.settlement, { skin: { bg: 'tavern.png', portrait: 'kaeya.png' } });
  const theaterReskin = projectDuelTheater(turn.settlement, {
    skin: { bg: 'custom_upload_1.webp', portrait: 'custom_face.png' },
    dialogueMap: { STRIKE: '完全自定义台词，试图篡改 AP=999！' },
  });
  const theaterHeadless = projectDuelTheater(turn.settlement, { mode: 'headless' });

  // S layer cannot mutate B layer settlement packet or canonical hash
  assert.equal(theaterDefault.stateHash, baseHash);
  assert.equal(theaterReskin.stateHash, baseHash);
  assert.equal(theaterHeadless.stateHash, baseHash);
  assert.equal(turn.settlement.playerFocusAfter, turn.state.player.focus, 'settlement remains unmutated by skin');
  assert.equal(Object.isFrozen(turn.settlement), true, 'settlement packet must be frozen read-only');
});

test('Z4 anti-trivial strategy: no single button dominates every enemy intent', () => {
  const vsStrike = createDuelState({ seed: 9, enemyIntent: ENEMY_INTENTS.STRIKE, playerHp: 12, enemyHp: 10, playerFocus: 2 });
  const vsCharge = createDuelState({ seed: 9, enemyIntent: ENEMY_INTENTS.CHARGE, playerHp: 12, enemyHp: 10, playerFocus: 2 });
  const vsKill = createDuelState({ seed: 9, enemyIntent: ENEMY_INTENTS.STRIKE, playerHp: 12, enemyHp: 4, playerFocus: 2 });

  const scoreOf = (s) => s.player.hp - s.enemy.hp + (s.outcome === 'WIN' ? 50 : s.outcome === 'LOSE' ? -50 : 0);

  // In kill range, STRIKE finishes immediately and dominates
  const kStrike = stepDuelTurn(vsKill, { action: PLAYER_ACTIONS.STRIKE });
  const kGuard = stepDuelTurn(vsKill, { action: PLAYER_ACTIONS.GUARD });
  assert.equal(kStrike.state.outcome, 'WIN', 'STRIKE wins immediately when enemy is in kill range');
  assert.ok(scoreOf(kStrike.state) > scoreOf(kGuard.state));

  // Against CHARGE with focus, INTERRUPT beats both STRIKE and GUARD
  const cInt = stepDuelTurn(vsCharge, { action: PLAYER_ACTIONS.INTERRUPT });
  const cStrike = stepDuelTurn(vsCharge, { action: PLAYER_ACTIONS.STRIKE });
  const cGuard = stepDuelTurn(vsCharge, { action: PLAYER_ACTIONS.GUARD });
  assert.ok(scoreOf(cInt.state) > scoreOf(cStrike.state), 'INTERRUPT beats STRIKE vs CHARGE with focus');
  assert.ok(scoreOf(cInt.state) > scoreOf(cGuard.state), 'INTERRUPT beats GUARD vs CHARGE with focus');

  // Against STRIKE with no focus, GUARD builds resource and protects HP vs reckless INTERRUPT
  const sNoFocus = createDuelState({ seed: 9, enemyIntent: ENEMY_INTENTS.STRIKE, playerHp: 6, enemyHp: 10, playerFocus: 0 });
  const nGuard = stepDuelTurn(sNoFocus, { action: PLAYER_ACTIONS.GUARD });
  const nInt = stepDuelTurn(sNoFocus, { action: PLAYER_ACTIONS.INTERRUPT });
  assert.ok(scoreOf(nGuard.state) > scoreOf(nInt.state), 'GUARD beats empty-focus INTERRUPT');
  assert.notEqual(computeDuelHash(vsStrike), computeDuelHash(vsCharge));
});
