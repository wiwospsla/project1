import { ok, err, skip, sha256, isPlainObject, isNat, hasOwn } from '../core/adt.mjs';
import { createInitialState, step } from '../core/kernel.mjs';
import { unfoldOperator } from '../ir/operator_ir.mjs';

export const ACTION_IDS = Object.freeze(['SECRET_AID', 'COMPROMISE', 'PUBLIC_AUDIT', 'REFUSE', 'DELAY', 'NEGOTIATE']);
export const ENDINGS = Object.freeze([
  'ENDING_COLLAPSE_EXPOSED',
  'ENDING_UNDERGROUND_SOLIDARITY',
  'ENDING_INSTITUTION_SURVIVED',
  'ENDING_FRAGILE_BALANCE',
]);
export const TOTAL_DECISIONS = 12;
export const MINUTES_PER_TICK = 5;
const AUDIT_TICK = 4;
const KIND_OF = {
  SECRET_AID: 'ACTION',
  COMPROMISE: 'ACTION',
  PUBLIC_AUDIT: 'ACTION',
  REFUSE: 'REFUSE',
  DELAY: 'DELAY',
  NEGOTIATE: 'NEGOTIATE',
};

const reg = (id, kind, resources, extra = {}) => ({ type: 'REGISTER_ORIGIN', spec: { id, kind, resources, ...extra } });
const MEMBERS = ['aran', 'lin', 'chen', 'mayor', 'council', 'relief_inst', 'face_norm'];

export const RELIEF_BOOT_EVENTS = Object.freeze(
  [
    reg('aran', 'CHARACTER', { food: 8, trust: 5000 }),
    reg('lin', 'CHARACTER', { food: 2, trust: 5000 }),
    reg('chen', 'CHARACTER', { trust: 5000 }),
    reg('mayor', 'CHARACTER', { trust: 4500 }),
    reg('council', 'INSTITUTION', { trust: 5000 }, {
      obligations: [{ id: 'verify-books', dueTick: AUDIT_TICK, targetId: 'aran', payload: { note: 'verify-books' } }],
    }),
    reg('relief_inst', 'INSTITUTION', { budget: 6000, fairness: 5000 }),
    reg('face_norm', 'FACTION', { faceScore: 5000, oweCount: 0 }),
    { type: 'FOLD_ORIGIN', originId: 'council' },
    { type: 'ADD_HYPEREDGE', edge: { id: 'relief-web', members: MEMBERS, kind: 'ACCOUNTABILITY' } },
  ].map((e, i) => Object.freeze({ ...e, eventId: 'boot-' + (i + 1) })),
);

const clamp = (n) => Math.max(0, Math.min(10000, n));
const isId = (v) => typeof v === 'string' && v !== '';

export const scenarioHash = (s) => sha256(s);
export const logicMinutes = (s) => s.worldState.worldTick * MINUTES_PER_TICK;

export const createReliefScenario = () => {
  let world = createInitialState();
  for (const ev of RELIEF_BOOT_EVENTS) world = step(world, ev)[0];
  return {
    worldState: world,
    stock: 8,
    linTrust: 5000,
    councilTrust: 5000,
    debt: 0,
    resentment: 0,
    legitimized: false,
    grantFrozen: false,
    auditTriggered: false,
    jointBurst: 0,
    decisions: 0,
    processedCommandIds: {},
    observations: [],
    lastSecretObsId: null,
    ending: null,
  };
};

const KEYWORDS = [
  ['SECRET_AID', ['私拨', '秘密', '偷偷', '悄悄', 'secret']],
  ['COMPROMISE', ['妥协', '市长', '让步', 'compromise', 'mayor']],
  ['PUBLIC_AUDIT', ['公开', '审计', '上报', 'public', 'audit']],
  ['NEGOTIATE', ['协商', '谈判', '商量', 'negotiate']],
  ['REFUSE', ['拒绝', '不行', '不给', 'refuse']],
  ['DELAY', ['拖延', '等等', '再等', '推迟', 'delay', 'wait']],
];

export const parseFreeText = (text) => {
  if (typeof text !== 'string') return null;
  const t = text.toLowerCase();
  for (const [id, words] of KEYWORDS) if (words.some((w) => t.includes(w))) return id;
  return null;
};

const mayorReachable = (s) => s.resentment < 8000;

const resolveAction = (cmd) => {
  if (cmd.kind === 'FREE_TEXT') return ACTION_IDS.includes(cmd.actionId) ? cmd.actionId : parseFreeText(cmd.text);
  if (!hasOwn(KIND_OF, cmd.actionId) || KIND_OF[cmd.actionId] !== cmd.kind) return null;
  return cmd.actionId;
};

const validCmd = (c) =>
  isPlainObject(c) && isId(c.commandId) && isId(c.actorId) && isId(c.kind) && isNat(c.baseSeq) &&
  ['ACTION', 'REFUSE', 'DELAY', 'NEGOTIATE', 'FREE_TEXT'].includes(c.kind) &&
  (c.kind !== 'FREE_TEXT' || (isId(c.text) && c.text.trim() !== ''));

export const getAvailableCommands = (s) => {
  if (s.ending !== null) return [];
  const ids = ACTION_IDS.filter((a) => (a === 'SECRET_AID' ? s.stock >= 1 : a === 'COMPROMISE' ? mayorReachable(s) : true));
  return ids.map((a) => makeCommand(s, a));
};

export const makeCommand = (s, actionId, text = '') => ({
  commandId: `c${s.decisions}-${actionId}`,
  actorId: 'aran',
  kind: KIND_OF[actionId],
  actionId,
  text,
  baseSeq: s.worldState.seq,
});

export const makeFreeTextCommand = (s, text) => ({
  commandId: `c${s.decisions}-ft-${sha256(text).slice(0, 8)}`,
  actorId: 'aran',
  kind: 'FREE_TEXT',
  actionId: '',
  text,
  baseSeq: s.worldState.seq,
});

const resOf = (w, id) => w.origins[id].resources;

const mut = (w, originId, key, want) => {
  const have = resOf(w, originId)[key];
  const delta = want < 0 ? -Math.min(have, -want) : want;
  return delta === 0 ? [] : [{ type: 'MUTATE_RESOURCE', originId, key, delta }];
};

// Pure rules table: precondition -> atomic score effects, kernel mutations and the people who learn the fact.
const plan = (s, action) => {
  const w = s.worldState;
  const sc = { stock: s.stock, linTrust: s.linTrust, councilTrust: s.councilTrust, debt: s.debt, resentment: s.resentment };
  const flags = { legitimized: s.legitimized, grantFrozen: s.grantFrozen };
  let mutations = [];
  let who = ['aran'];
  let rel = 0;
  if (action === 'SECRET_AID') {
    sc.stock -= 1;
    sc.linTrust += 1000;
    mutations = mut(w, 'aran', 'food', -1);
    if (!s.legitimized) {
      sc.debt += 1500;
      mutations = [...mutations, ...mut(w, 'face_norm', 'oweCount', 1)];
    }
    who = ['aran', 'lin', 'chen'];
  } else if (action === 'COMPROMISE') {
    sc.linTrust += 500;
    sc.resentment += 1500;
    flags.grantFrozen = true;
    mutations = mut(w, 'relief_inst', 'budget', -2000);
    who = ['aran', 'lin', 'mayor'];
  } else if (action === 'PUBLIC_AUDIT') {
    sc.councilTrust += 1000;
    sc.resentment += 1000;
    who = ['aran', 'council', 'chen', 'lin'];
  } else if (action === 'REFUSE') {
    sc.resentment += 500;
    mutations = mut(w, 'face_norm', 'faceScore', -500);
    who = ['aran', 'lin'];
  } else if (action === 'DELAY') {
    sc.debt += 500;
    who = ['aran', 'chen'];
  } else if (s.linTrust >= 6000) {
    flags.legitimized = true;
    sc.debt -= 1500;
    who = ['aran', 'lin', 'chen'];
  } else {
    sc.linTrust += 500;
    who = ['aran', 'lin'];
  }
  for (const k of Object.keys(sc)) sc[k] = clamp(sc[k]);
  rel = sc.linTrust - s.linTrust + (sc.councilTrust - s.councilTrust) - (sc.resentment - s.resentment);
  return { sc, flags, mutations, who, rel };
};

const SUBJECTS = {
  SECRET_AID: ['lin', 'chen'],
  COMPROMISE: ['mayor', 'lin'],
  PUBLIC_AUDIT: ['council', 'chen'],
  REFUSE: ['lin'],
  DELAY: ['chen'],
  NEGOTIATE: ['lin', 'mayor'],
};
const BELIEF = {
  SECRET_AID: { topic: 'care_first', stance: 'ASSERT' },
  COMPROMISE: { topic: 'care_first', stance: 'RETRACT' },
  PUBLIC_AUDIT: { topic: 'rules_first', stance: 'ASSERT' },
  REFUSE: { topic: 'rules_first', stance: 'ASSERT' },
};

const runEvents = (world, events) => {
  let w = world;
  const effects = [];
  for (const ev of events) {
    const [next, fx] = step(w, ev);
    if (next.seq === w.seq) return err('KERNEL_REJECTED', fx[0] && (fx[0].code || fx[0].reason));
    w = next;
    effects.push(...fx);
  }
  return ok({ world: w, effects });
};

const factEvent = (id, subject, predicate, value, who, eventId) => ({
  type: 'RECORD_FACT',
  eventId,
  fact: { factId: id, subject, predicate, value, status: 'explicit', visibleTo: who.map((originId) => ({ originId, delay: 0 })) },
});

const auditCheck = (s) => {
  const triggered = s.auditTriggered || (!s.legitimized && s.debt >= 3000);
  const burst = triggered && s.grantFrozen && s.resentment >= 5000 ? 1 : s.jointBurst;
  return { ...s, auditTriggered: triggered, jointBurst: burst };
};

export const evaluateEnding = (s) => {
  if (!(s.decisions >= TOTAL_DECISIONS || s.stock === 0)) return null;
  if (s.stock === 0 || (s.jointBurst === 1 && s.debt >= 7000)) return ENDINGS[0];
  if (s.linTrust >= 7000 && s.stock >= 2 && s.auditTriggered) return ENDINGS[1];
  if (s.councilTrust >= 6000 && s.resentment >= 5000) return ENDINGS[2];
  return ENDINGS[3];
};

const observe = (s, action, p, fid, budgetDelta, after) => ({
  id: 'obs-' + after.decisions,
  tick: s.worldState.worldTick,
  decision: action === 'DELAY' ? 'DELAY' : 'ACT',
  resourceDelta: action === 'SECRET_AID' ? -1 : budgetDelta,
  relationDelta: p.rel,
  principle: action === 'SECRET_AID' ? (s.legitimized ? 'OBEY' : 'BREAK') : ['PUBLIC_AUDIT', 'REFUSE'].includes(action) ? 'OBEY' : 'NONE',
  belief: hasOwn(BELIEF, action) ? BELIEF[action] : null,
  factId: action === 'DELAY' ? null : fid,
  subjects: SUBJECTS[action],
  requires: action === 'NEGOTIATE' && s.linTrust >= 6000 ? s.lastSecretObsId : null,
  level: s.debt,
  triggered: after.auditTriggered,
});

const unparsed = (s) => ok({ scenarioState: s, events: [], effects: [], unparsed: true, options: getAvailableCommands(s), ending: null });

export const applyReliefCommand = (s, cmd) => {
  if (!validCmd(cmd)) return err('BAD_COMMAND', null);
  if (hasOwn(s.processedCommandIds, cmd.commandId)) return skip('DUPLICATE_COMMAND');
  if (s.ending !== null) return err('GAME_OVER', s.ending);
  if (cmd.baseSeq !== s.worldState.seq) return err('STALE_BASE_SEQ', s.worldState.seq);
  const action = resolveAction(cmd);
  if (action === null) return cmd.kind === 'FREE_TEXT' ? unparsed(s) : err('BAD_ACTION', cmd.actionId);
  if (action === 'SECRET_AID' && s.stock < 1) return err('NO_STOCK', null);
  if (action === 'COMPROMISE' && !mayorReachable(s)) return err('MAYOR_UNREACHABLE', null);
  const p = plan(s, action);
  const decisions = s.decisions + 1;
  const fid = 'f-' + cmd.commandId;
  const eid = (n) => `${cmd.commandId}:${n}`;
  const events = [
    ...p.mutations.map((m, i) => ({ ...m, eventId: eid('m' + i) })),
    factEvent(fid, cmd.actorId, action.toLowerCase(), { decision: decisions, tick: s.worldState.worldTick }, p.who, eid('f')),
  ];
  if (decisions % 2 === 0) events.push({ type: 'ADVANCE_TICK', eventId: eid('t'), delta: 1 });
  let r = runEvents(s.worldState, events);
  if (r.tag !== 'OK') return r;
  let { world } = r.value;
  const effects = [...r.value.effects];
  const all = [...events];
  if (decisions % 2 === 0 && world.worldTick === AUDIT_TICK) {
    const val = { dueTick: AUDIT_TICK };
    const auth = factEvent('auth-' + cmd.commandId, 'council', 'grant_authorization', val, ['council', 'aran'], eid('a'));
    r = runEvents(world, [auth]);
    if (r.tag !== 'OK') return r;
    world = r.value.world;
    effects.push(...r.value.effects);
    all.push(auth);
  }
  const budgetDelta = p.mutations.filter((m) => m.key === 'budget').reduce((a, m) => a + m.delta, 0);
  let next = { ...s, ...p.sc, ...p.flags, worldState: world, decisions };
  if (next.decisions === 10 || world.worldTick === AUDIT_TICK) next = auditCheck(next);
  else if (next.auditTriggered && next.grantFrozen && next.resentment >= 5000) next = { ...next, jointBurst: 1 };
  const obs = observe(s, action, p, fid, budgetDelta, next);
  next = { ...next, observations: [...s.observations, obs], processedCommandIds: { ...s.processedCommandIds, [cmd.commandId]: decisions } };
  next = { ...next, lastSecretObsId: action === 'SECRET_AID' ? obs.id : s.lastSecretObsId };
  next = { ...next, ending: evaluateEnding(next) };
  return ok({ scenarioState: next, events: all, effects, ending: next.ending, action, unparsed: false });
};

// Applies an already-validated whitelisted operator to the world and re-syncs the derived stock score.
export const applyReliefOperator = (s, op) => {
  const r = unfoldOperator(s.worldState, op);
  if (r.tag !== 'OK') return r;
  const food = s.worldState.origins.aran.lod === 'COLD_COMPRESSED' ? s.stock : r.value.nextState.origins.aran.resources.food;
  const next = { ...s, worldState: r.value.nextState, stock: clamp(food) };
  return ok({ scenarioState: { ...next, ending: evaluateEnding(next) }, events: [r.value.compiledEvent], effects: r.value.effects });
};
