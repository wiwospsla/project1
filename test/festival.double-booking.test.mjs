// P1 Windblume Festival RED test (non-combat: expression, witness, irreversible commitments).
// NO HP, NO attacks, NO renaming HP to Mood.
// Covers GPT independent Z-checks:
//   1. Double-booking mutual exclusion: accepting A blocks directly accepting B in same time slot.
//   2. Rescheduling to B produces an irreversible BROKEN_PROMISE fact for A and spawns a substitute event.
//   3. Duplicate / repeated submissions cannot double-occupy a slot (idempotent guard).
//   4. Determinism & replay: identical sequence + seed yields identical worldHash.
//   5. Reskin & 5-dim text mapping isomorphism: changing bg/portrait/dialogue/POV/detail NEVER changes worldHash.
//   6. Privacy isolation: player view for actor B cannot read actor A's private invitation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFestivalState,
  applyFestivalAction,
  computeFestivalHash,
  projectFestivalView,
  replayFestivalEvents,
  overlayMatchEvents,
} from '../src/core/festival_kernel.mjs';

test('FEST-1 double-booking mutual exclusion, irreversible reschedule, and idempotent duplicate guard', () => {
  const s0 = createFestivalState({ seed: 101 });

  // Player accepts A (bard duet at dusk)
  const r1 = applyFestivalAction(s0, {
    opId: 'op-1', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.state.commitments.dusk.inviteId, 'inv_dusk_bard');

  // Directly accepting B (florist delivery at same dusk slot) MUST be rejected
  const r2 = applyFestivalAction(r1.state, {
    opId: 'op-2', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_florist',
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'SLOT_ALREADY_COMMITTED');
  assert.equal(r2.state.commitments.dusk.inviteId, 'inv_dusk_bard');

  // Duplicate opId MUST be idempotent (no double booking or duplicate fact)
  const dup = applyFestivalAction(r1.state, {
    opId: 'op-1', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'DUPLICATE_OP_ID');

  // Explicit reschedule to B records irreversible BROKEN_PROMISE for A & spawns substitute notice
  const r3 = applyFestivalAction(r1.state, {
    opId: 'op-3', actorId: 'player', type: 'RESCHEDULE_INVITE', inviteId: 'inv_dusk_florist',
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.state.commitments.dusk.inviteId, 'inv_dusk_florist');
  assert.ok(r3.state.facts.some((f) => f.kind === 'BROKEN_PROMISE' && f.inviteId === 'inv_dusk_bard'));
  assert.ok(r3.state.facts.some((f) => f.kind === 'SUBSTITUTE_NEEDED' && f.inviteId === 'inv_dusk_bard'));
  assert.equal(Object.isFrozen(r3.settlement), true, 'B -> S settlement packet must be frozen');
});

test('FEST-2 replay determinism, reskin/5-dim text mapping hash invariance, and privacy isolation', () => {
  const s0 = createFestivalState({ seed: 202 });
  const ops = [
    { opId: 'a1', actorId: 'player', type: 'OBSERVE_RUMOR', inviteId: 'inv_dusk_bard' },
    { opId: 'a2', actorId: 'player', type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' },
    { opId: 'a3', actorId: 'actor_b', type: 'WITNESS_EVENT', targetRef: 'inv_dusk_bard' },
  ];
  let cur = s0;
  for (const op of ops) {
    const r = applyFestivalAction(cur, op);
    assert.equal(r.ok, true);
    cur = r.state;
  }

  const replayed = replayFestivalEvents(createFestivalState({ seed: 202 }), cur.eventLog);
  assert.equal(computeFestivalHash(replayed), computeFestivalHash(cur), 'replay must reproduce exact worldHash');

  const hBase = computeFestivalHash(cur);
  const v1 = projectFestivalView(cur, {
    viewerId: 'player',
    skin: { bg: 'plaza_dusk.png', portrait: 'venti.png' },
    textMapping: { pov: 'first_person', causalLayer: 'full', detailLevel: 'rich', memoryWindow: 3, focusFilter: 'all' },
  });
  const v2 = projectFestivalView(cur, {
    viewerId: 'player',
    skin: { bg: 'uploaded_custom.webp', portrait: 'custom.png' },
    textMapping: { pov: 'observer', causalLayer: 'hidden', detailLevel: 'terse', memoryWindow: 1, focusFilter: 'promise' },
  });
  assert.equal(v1.worldHash, hBase);
  assert.equal(v2.worldHash, hBase);
  assert.notEqual(v1.summaryLine, v2.summaryLine, '5-dim text mapping changes projection text without touching worldHash');
  assert.equal(v2.causalTrace, null, 'causalLayer=hidden hides causalTrace');
  assert.equal(computeFestivalHash(cur), hBase);

  // Privacy isolation: actor_b cannot read player's private invitation inv_dusk_secret_letter
  const bView = projectFestivalView(cur, { viewerId: 'actor_b' });
  assert.equal(bView.visibleInvites.some((i) => i.id === 'inv_dusk_secret_letter'), false, 'private invite hidden from actor_b');
  const pView = projectFestivalView(cur, { viewerId: 'player' });
  assert.equal(pView.visibleInvites.some((i) => i.id === 'inv_dusk_secret_letter'), true, 'player can see own private invite');
});

test('FEST-3 overlay feature index matches festival events without scoring/HP and reports order-tagged residual', () => {
  const s0 = createFestivalState({ seed: 303 });
  const r = overlayMatchEvents(s0, [
    { feature: 'slot', value: 'dusk' },
    { feature: 'tag', value: 'music' },
  ], { mode: 'explain' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.hitIds, ['inv_dusk_bard']);
  assert.equal(r.orderSensitiveWarning, true);
  assert.equal(r.layers.length, 2);
});
