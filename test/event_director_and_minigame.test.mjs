// RED test for P1 Event Director (QBN/Storylet/RPG-Maker Event Page/Drama Manager)
// + Stag Hunt cooperative float-building minigame + verifiable proposition logic chain (Z6-Z9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDirectorState,
  collectSignalFromBubble,
  offerNextStorylet,
  resolveOffer,
  evaluateStagHuntRound,
  updateTrustBelief,
  evaluatePropositionChain,
  extractCandidateProposition,
} from '../src/core/event_director.mjs';

test('DIR-Z6 aging/deadline prevents high-priority events from starving low-priority rescue event', () => {
  let d = createDirectorState();
  d = collectSignalFromBubble(d, {
    eventId: 'rescue_lantern', stream: 'task', tick: 0, priority: 1, deadlineTick: 6,
    label: '帮失约摊位找人替班', requires: {}, effects: { type: 'WITNESS_EVENT', targetRef: 'inv_dusk_florist' },
  });
  d = collectSignalFromBubble(d, {
    eventId: 'buzz_a', stream: 'event', tick: 1, priority: 10, deadlineTick: 50,
    label: '广场喧闹 A', requires: {}, effects: { type: 'OBSERVE_RUMOR', inviteId: 'inv_dusk_bard' },
  });
  d = collectSignalFromBubble(d, {
    eventId: 'buzz_b', stream: 'event', tick: 2, priority: 10, deadlineTick: 50,
    label: '广场喧闹 B', requires: {}, effects: { type: 'OBSERVE_RUMOR', inviteId: 'inv_morning_poem' },
  });
  const offered = offerNextStorylet(d, { tick: 5, qualities: {}, stateVersion: 1 });
  assert.equal(offered.ok, true);
  assert.equal(offered.offer.eventId, 'rescue_lantern', 'starved rescue event near deadline must win arbitration');
});

test('DIR-Z7 pending offer survives independently even after emergence bubble ring overflows', () => {
  let d = createDirectorState();
  d = collectSignalFromBubble(d, {
    eventId: 'persist_invite_99', stream: 'story', tick: 1, priority: 5, deadlineTick: 99,
    label: '风花信笺', requires: {}, effects: { type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' },
  });
  // Simulate 300 newer bubbles overflowing display ring — pending offer stays intact by eventId!
  for (let i = 0; i < 300; i++) {
    d = collectSignalFromBubble(d, {
      eventId: 'micro_' + i, stream: 'event', tick: 2 + i, priority: 1, deadlineTick: 5,
      label: '微澜', requires: {}, effects: { type: 'WITNESS_EVENT', targetRef: 'inv_morning_poem' },
    }, { ringCap: 16 });
  }
  assert.ok(d.pendingOffers.persist_invite_99, 'pending offer must survive display ring wrap-around');
  assert.equal(d.recentSignalIds.length <= 16, true, 'display signal ring remains bounded');
});

test('DIR-Z8 stale offer rejected when stateVersion or precondition changes after reschedule', () => {
  let d = createDirectorState();
  d = collectSignalFromBubble(d, {
    eventId: 'dusk_offer', stream: 'story', tick: 1, priority: 5, deadlineTick: 20,
    label: '黄昏合奏', requires: { duskCommitted: false },
    effects: { type: 'ACCEPT_INVITE', inviteId: 'inv_dusk_bard' },
  });
  const off = offerNextStorylet(d, { tick: 2, qualities: { duskCommitted: false }, stateVersion: 1 });
  assert.equal(off.ok, true);
  // World mutated before player resolves offer (e.g. player accepted florist elsewhere -> v2, duskCommitted:true)
  const stale = resolveOffer(off.state, {
    eventId: 'dusk_offer', choice: 'accept', qualities: { duskCommitted: true }, stateVersion: 2,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_OFFER_REVALIDATION_FAILED');
});

test('DIR-STAG-Z9 Stag Hunt float cooperative minigame + negation-safe proposition chain', () => {
  // 4-cell payoff matrix exhaustive check
  assert.deepEqual(evaluateStagHuntRound('cooperate', 'cooperate'), { playerPayoff: 4, partnerPayoff: 4 });
  assert.deepEqual(evaluateStagHuntRound('cooperate', 'solo'), { playerPayoff: 0, partnerPayoff: 2 });
  assert.deepEqual(evaluateStagHuntRound('solo', 'cooperate'), { playerPayoff: 2, partnerPayoff: 0 });
  assert.deepEqual(evaluateStagHuntRound('solo', 'solo'), { playerPayoff: 2, partnerPayoff: 2 });

  // Belief update: fulfilled raises partner cooperation belief above 0.5 -> rational cooperate; broken drops below 0.5
  const hi = updateTrustBelief(0.5, 'promise_kept');
  const lo = updateTrustBelief(0.5, 'promise_broken');
  assert.ok(hi > 0.5 && lo < 0.5);

  // Z9: Negation sentence MUST NOT create a promise commitment fact!
  const neg = extractCandidateProposition('我没答应合作，今天不能搭花车');
  assert.equal(neg.confirmed, false, 'text alone never auto-confirms a fact');
  assert.equal(neg.polarity, 'negated', 'negation must be detected explicitly');

  // Proposition chain: promise AND present AND materials -> can_build; retracting promise withdraws conclusion!
  const valid = evaluatePropositionChain({
    facts: { promised: true, present: true, materialsReady: true },
  });
  assert.equal(valid.canBuildFloat, true);
  assert.equal(valid.missing.length, 0);

  const retracted = evaluatePropositionChain({
    facts: { promised: false, present: true, materialsReady: true },
  });
  assert.equal(retracted.canBuildFloat, false);
  assert.deepEqual(retracted.missing, ['promised']);
});
