export function createDirectorState() {
  return Object.freeze({
    pendingOffers: {},
    recentSignalIds: [],
    activeOfferId: '',
    history: []
  });
}

export function collectSignalFromBubble(state, signal = {}, { ringCap = 64 } = {}) {
  const { eventId } = signal;
  if (typeof eventId !== 'string' || !eventId.trim()) {
    throw new Error('INVALID_EVENT_ID');
  }

  const offer = {
    eventId,
    stream: signal.stream || 'event',
    tick: signal.tick ?? 0,
    priority: signal.priority ?? 1,
    deadlineTick: signal.deadlineTick ?? 999999,
    label: signal.label || eventId,
    requires: signal.requires || {},
    effects: signal.effects || {},
    status: 'queued',
    offeredAtStateVersion: 0
  };

  const recentSignalIds = [...state.recentSignalIds, eventId];
  const cap = Math.max(0, Math.floor(ringCap));
  if (recentSignalIds.length > cap) {
    recentSignalIds.splice(0, recentSignalIds.length - cap);
  }

  return Object.freeze({
    ...state,
    pendingOffers: { ...state.pendingOffers, [eventId]: offer },
    recentSignalIds
  });
}

function satisfiesRequires(requires = {}, qualities = {}) {
  for (const [key, expected] of Object.entries(requires)) {
    if (qualities[key] !== expected) return false;
  }
  return true;
}

export function offerNextStorylet(state, { tick = 0, qualities = {}, stateVersion = 1 } = {}) {
  const candidates = [];

  for (const offer of Object.values(state.pendingOffers)) {
    if (offer.status !== 'queued' || !satisfiesRequires(offer.requires, qualities)) continue;

    const waitTicks = Math.max(0, tick - offer.tick);
    const deadlineUrgency = offer.deadlineTick - tick <= 2 ? 100 : 0;
    const score = offer.priority + waitTicks * 2 + deadlineUrgency;
    candidates.push({ offer, score });
  }

  if (candidates.length === 0) {
    return { ok: false, code: 'NO_ELIGIBLE_STORYLET', state };
  }

  candidates.sort((a, b) => {
    const order = b.score - a.score || a.offer.tick - b.offer.tick;
    if (order) return order;
    if (a.offer.eventId === b.offer.eventId) return 0;
    return a.offer.eventId < b.offer.eventId ? -1 : 1;
  });

  const updatedWinner = {
    ...candidates[0].offer,
    status: 'offered',
    offeredAtStateVersion: stateVersion
  };

  const nextState = Object.freeze({
    ...state,
    pendingOffers: { ...state.pendingOffers, [updatedWinner.eventId]: updatedWinner },
    activeOfferId: updatedWinner.eventId
  });

  return { ok: true, offer: updatedWinner, state: nextState };
}

export function resolveOffer(state, { eventId, choice = 'accept', qualities = {}, stateVersion = 1 } = {}) {
  if (typeof eventId !== 'string' || !Object.hasOwn(state.pendingOffers, eventId)) {
    return { ok: false, code: 'OFFER_NOT_FOUND', state };
  }

  const offer = state.pendingOffers[eventId];
  const pendingOffers = { ...state.pendingOffers };

  if (choice === 'decline' || choice === 'defer') {
    let history = state.history;

    if (choice === 'defer') {
      pendingOffers[eventId] = { ...offer, status: 'queued' };
    } else {
      delete pendingOffers[eventId];
      history = [...history, { eventId, choice, tick: offer.tick }];
    }

    const nextState = Object.freeze({
      ...state,
      pendingOffers,
      activeOfferId: state.activeOfferId === eventId ? '' : state.activeOfferId,
      history
    });

    return { ok: true, choice, state: nextState };
  }

  if (choice !== 'accept') {
    return { ok: false, code: 'INVALID_OFFER_CHOICE', state };
  }

  const stale = offer.offeredAtStateVersion > 0 && stateVersion !== offer.offeredAtStateVersion;
  const eligible = satisfiesRequires(offer.requires, qualities);

  if (stale && !eligible) {
    return { ok: false, code: 'STALE_OFFER_REVALIDATION_FAILED', state };
  }

  if (!eligible) {
    return { ok: false, code: 'STALE_OFFER_REVALIDATION_FAILED', state };
  }

  delete pendingOffers[eventId];
  const record = { eventId, choice: 'accept', tick: offer.tick, effects: offer.effects };

  const nextState = Object.freeze({
    ...state,
    pendingOffers,
    activeOfferId: '',
    history: [...state.history, record]
  });

  return { ok: true, choice: 'accept', effects: offer.effects, state: nextState };
}

export function evaluateStagHuntRound(playerAction, partnerAction) {
  const validActions = ['cooperate', 'solo'];
  if (!validActions.includes(playerAction) || !validActions.includes(partnerAction)) {
    throw new Error('INVALID_STAG_HUNT_ACTION');
  }

  if (playerAction === 'cooperate' && partnerAction === 'cooperate') {
    return { playerPayoff: 4, partnerPayoff: 4 };
  }

  return {
    playerPayoff: playerAction === 'solo' ? 2 : 0,
    partnerPayoff: partnerAction === 'solo' ? 2 : 0
  };
}

export function updateTrustBelief(prevBelief = 0.5, outcome = 'neutral') {
  const delta = outcome === 'promise_kept' ? 0.15 : outcome === 'promise_broken' ? -0.25 : 0;
  const belief = Math.max(0, Math.min(1, prevBelief + delta));
  return Math.round(belief * 10000) / 10000;
}

export function extractCandidateProposition(rawText = '') {
  const text = String(rawText).trim();
  let polarity = 'neutral';

  if (/没答应|不答应|拒绝|不能|不会|算了|取消|not |never |refuse/i.test(text)) {
    polarity = 'negated';
  } else if (/答应|合作|愿意|共同|一起|agree|cooperate/i.test(text)) {
    polarity = 'affirmative';
  }

  return {
    rawText: text,
    polarity,
    candidateType: 'cooperation_promise',
    confirmed: false,
    requiresEventConfirmation: true
  };
}

export function evaluatePropositionChain({ facts = {} } = {}) {
  const missing = ['promised', 'present', 'materialsReady'].filter(key => !facts[key]);

  return {
    canBuildFloat: missing.length === 0,
    missing,
    derivation: missing.length === 0 ? '承诺 ∧ 到场 ∧ 材料齐备 ⇒ 可共同施工' : '缺前提：' + missing.join('、')
  };
}
