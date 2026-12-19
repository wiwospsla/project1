function createProfile(philosophy, affectWeights, thresholds, rules) {
  return Object.freeze({
    philosophy: Object.freeze(philosophy),
    affectWeights: Object.freeze(affectWeights),
    thresholds: Object.freeze(thresholds),
    rules: Object.freeze(rules),
  });
}

export const MONDSTADT_LOGIC_PROFILES = Object.freeze({
  freedom: createProfile(
    { autonomy: 0.95, order: 0.15, altruism: 0.55, caution: 0.25 },
    { urgency: 0.45, intrigue: 0.95, duty: 0.25, harmony: 0.65 },
    { claimMinScore: 35, reactMinScore: 20 },
    { preferExclusiveResource: true, followUpOnBlock: true },
  ),
  order: createProfile(
    { autonomy: 0.25, order: 0.95, altruism: 0.75, caution: 0.65 },
    { urgency: 0.85, intrigue: 0.25, duty: 0.95, harmony: 0.70 },
    { claimMinScore: 50, reactMinScore: 30 },
    { preferExclusiveResource: true, followUpOnBlock: true },
  ),
  altruism: createProfile(
    { autonomy: 0.45, order: 0.55, altruism: 0.95, caution: 0.40 },
    { urgency: 0.65, intrigue: 0.55, duty: 0.75, harmony: 0.95 },
    { claimMinScore: 40, reactMinScore: 15 },
    { preferExclusiveResource: false, followUpOnBlock: true },
  ),
  caution: createProfile(
    { autonomy: 0.60, order: 0.70, altruism: 0.45, caution: 0.95 },
    { urgency: 0.75, intrigue: 0.35, duty: 0.85, harmony: 0.50 },
    { claimMinScore: 60, reactMinScore: 40 },
    { preferExclusiveResource: true, followUpOnBlock: false },
  ),
  balanced: createProfile(
    { autonomy: 0.50, order: 0.50, altruism: 0.50, caution: 0.50 },
    { urgency: 0.50, intrigue: 0.50, duty: 0.50, harmony: 0.50 },
    { claimMinScore: 45, reactMinScore: 25 },
    { preferExclusiveResource: false, followUpOnBlock: false },
  ),
});

const STAGE = 'res:angel_share_stage';
const PERMIT = 'res:festival_permit';

const CHARACTERS = [
  {
    id: 'venti', zone: 'angel_share', priorityScore: 72, energy: 80,
    preferredResource: STAGE, preferredTarget: 'angel_share_stage',
    preferredIntent: 'perform_ballad', profile: 'freedom',
  },
  {
    id: 'jean', zone: 'knights_hq', priorityScore: 88, energy: 75,
    preferredResource: PERMIT, preferredTarget: 'knights_hq',
    preferredIntent: 'issue_order', profile: 'order',
  },
  {
    id: 'diluc', zone: 'angel_share', priorityScore: 84, energy: 85,
    preferredResource: STAGE, preferredTarget: 'angel_share_stage',
    preferredIntent: 'guard_tavern', profile: 'caution',
  },
  {
    id: 'kaeya', zone: 'plaza', priorityScore: 76, energy: 78,
    preferredResource: PERMIT, preferredTarget: 'knights_hq',
    preferredIntent: 'probe_intel', profile: 'freedom',
  },
  {
    id: 'lisa', zone: 'library', priorityScore: 68, energy: 70,
    preferredResource: null, preferredTarget: 'library',
    preferredIntent: 'archive_lore', profile: 'altruism',
  },
];

export function createMondstadtWorldpack({
  shuffleOrder = null,
  anonymize = false,
  disableContention = false,
} = {}) {
  const logicParams = {};

  const list = CHARACTERS.map((character, idx) => {
    const {
      id, zone, priorityScore, energy, preferredResource, preferredTarget, preferredIntent, profile,
    } = character;

    const finalId = anonymize ? `actor_${idx}` : id;
    logicParams[finalId] = MONDSTADT_LOGIC_PROFILES[profile];

    return {
      id: finalId,
      lod: 'HOT_CONE',
      clock: { interval: 1, nextWakeup: 1 },
      invariants: { anchor: finalId },
      state: {
        loc: zone,
        priorityScore,
        energy,
        preferredResource: disableContention ? null : preferredResource,
        preferredTarget,
        preferredIntent,
        affect: {},
      },
    };
  });

  const entities = Array.isArray(shuffleOrder) && shuffleOrder.length === 5
    ? shuffleOrder.map((i) => list[i])
    : list;

  return {
    worldId: 'mondstadt_v1',
    rules: {
      exclusiveResources: [STAGE, PERMIT],
      allowOrganicFollowup: true,
    },
    entities,
    events: [{ id: 'ev_windblume_open', zone: 'plaza', kind: 'FESTIVAL_OPEN' }],
    logicParams,
  };
}
