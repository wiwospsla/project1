import { ok, err, hasOwn, isPlainObject } from '../core/adt.mjs';
import { step } from '../core/kernel.mjs';

export const OPCODES = Object.freeze(['MUTATE_RESOURCE', 'RECORD_FACT', 'FOLD_ORIGIN', 'ADVANCE_TICK', 'ADD_HYPEREDGE']);
export const OBJECTS = Object.freeze(['PERSON', 'WORLDVIEW', 'TREND', 'INSTITUTION']);
export const DISCIPLINES = Object.freeze(['PHILOSOPHY', 'LOGIC', 'THINKING']);

// 4 objects x 3 disciplines = 12 cells: each cell names the kernel opcode its reverse-inferred operator compiles to.
export const REGISTRY = Object.freeze({
  PERSON: { PHILOSOPHY: 'MUTATE_RESOURCE', LOGIC: 'RECORD_FACT', THINKING: 'ADVANCE_TICK' },
  WORLDVIEW: { PHILOSOPHY: 'RECORD_FACT', LOGIC: 'RECORD_FACT', THINKING: 'RECORD_FACT' },
  TREND: { PHILOSOPHY: 'MUTATE_RESOURCE', LOGIC: 'ADVANCE_TICK', THINKING: 'ADVANCE_TICK' },
  INSTITUTION: { PHILOSOPHY: 'ADD_HYPEREDGE', LOGIC: 'FOLD_ORIGIN', THINKING: 'MUTATE_RESOURCE' },
});

const isId = (v) => typeof v === 'string' && v !== '';
const sign = (n) => (n > 0 ? 1 : n < 0 ? -1 : 0);
const permille = (a, b) => (b === 0 ? 0 : Math.floor((a * 1000) / b));
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const compileOperator = (op) => {
  const e = { type: op.opcode, eventId: op.eventId };
  if (op.opcode === 'MUTATE_RESOURCE') return { ...e, originId: op.originId, key: op.key, delta: op.delta };
  if (op.opcode === 'RECORD_FACT') return { ...e, fact: op.fact };
  if (op.opcode === 'FOLD_ORIGIN') return { ...e, originId: op.originId };
  if (op.opcode === 'ADVANCE_TICK') return { ...e, delta: hasOwn(op, 'delta') ? op.delta : 1 };
  return { ...e, edge: op.edge };
};

export const unfoldOperator = (worldState, op) => {
  if (!isPlainObject(op) || !OPCODES.includes(op.opcode)) return err('OPCODE_NOT_WHITELISTED', isPlainObject(op) ? op.opcode : null);
  if (!isId(op.eventId)) return err('EVENT_ID_REQUIRED', null);
  const compiledEvent = compileOperator(op);
  const [nextState, effects] = step(worldState, compiledEvent);
  const first = effects[0];
  if (first && first.type === 'REJECTED') return err(first.code, first.eventId);
  if (first && first.type === 'SKIPPED') return err('DUPLICATE_EVENT', first.eventId);
  return ok({ nextState, effects, compiledEvent });
};

const cand = (objectKind, discipline, name, label, supports, counters, total, extra = {}) => ({
  id: `${objectKind}:${discipline}:${name}`,
  objectKind,
  discipline,
  name,
  label,
  opcode: REGISTRY[objectKind][discipline],
  supportCount: supports.length,
  counterCount: counters.length,
  evidenceIds: supports.map((o) => o.id),
  counterIds: counters.map((o) => o.id),
  ratio: permille(supports.length, total),
  ...extra,
});

const expectedSign = (supports) => {
  const sum = supports.reduce((a, o) => a + sign(o.resourceDelta || 0), 0);
  return sign(sum);
};

const philosophy = (k, obs) => {
  const w = {
    cost: obs.filter((o) => o.resourceDelta < 0).length,
    relation: obs.filter((o) => o.relationDelta !== 0).length,
    principle: obs.filter((o) => o.principle !== 'NONE').length,
  };
  const mk = (name, label, sup, cnt) => cand(k, 'PHILOSOPHY', name, label, sup, cnt, obs.length, { weights: w });
  return [
    mk('DEONTOLOGY', '义务论', obs.filter((o) => o.principle === 'OBEY'), obs.filter((o) => o.principle === 'BREAK')),
    mk('CONSEQUENTIALISM', '后果功利', obs.filter((o) => o.resourceDelta < 0 && o.relationDelta > 0),
      obs.filter((o) => o.resourceDelta < 0 && o.relationDelta <= 0)),
    mk('RELATIONAL_ETHICS', '关系伦理', obs.filter((o) => o.relationDelta > 0), obs.filter((o) => o.relationDelta < 0)),
    mk('WU_WEI', '顺势无为', obs.filter((o) => o.decision === 'DELAY' && o.resourceDelta === 0),
      obs.filter((o) => o.decision === 'ACT' && o.resourceDelta !== 0)),
  ];
};

const logic = (k, obs) => {
  const mk = (name, label, sup, cnt) => cand(k, 'LOGIC', name, label, sup, cnt, obs.length);
  const seen = new Set();
  const retr = [];
  const asserted = new Set();
  const retractedTopics = new Set();
  for (const o of obs) {
    if (!o.belief) continue;
    if (o.belief.stance === 'ASSERT') {
      seen.add(o.belief.topic);
      asserted.add(o.id);
    } else if (seen.has(o.belief.topic)) {
      retr.push(o);
      retractedTopics.add(o.belief.topic);
    }
  }
  const nonMonoCounter = obs.filter((o) => o.belief && asserted.has(o.id) && !retractedTopics.has(o.belief.topic));
  const signs = {};
  for (const o of obs) {
    const s = sign(o.relationDelta);
    for (const sub of o.subjects) signs[sub] = { ...(signs[sub] || {}), [s]: true };
  }
  const mixed = (sub) => signs[sub][1] === true && signs[sub][-1] === true;
  const para = obs.filter((o) => o.relationDelta !== 0 && o.subjects.some(mixed));
  const paraCounter = obs.filter((o) => o.relationDelta !== 0 && !o.subjects.some(mixed));
  const ids = new Map(obs.map((o, i) => [o.id, i]));
  const chained = obs.filter((o) => o.requires !== null && ids.has(o.requires) && ids.get(o.requires) < ids.get(o.id));
  const broken = obs.filter((o) => o.requires !== null && !chained.includes(o));
  return [
    mk('NON_MONOTONIC', '非单调(信念后撤)', retr, nonMonoCounter),
    mk('PARACONSISTENT', '次协调(矛盾共存)', para, paraCounter),
    mk('DEDUCTIVE', '演绎(前置→结果链)', chained, broken),
  ];
};

const thinking = (k, obs) => {
  const mk = (name, label, sup, cnt) => cand(k, 'THINKING', name, label, sup, cnt, obs.length);
  return [
    mk('DELAYED_DECISION', '延迟决策', obs.filter((o) => o.decision === 'DELAY'), obs.filter((o) => o.decision === 'ACT')),
    mk('EVIDENCE_BASED', '证据引用', obs.filter((o) => o.factId !== null), obs.filter((o) => o.factId === null)),
    mk('CROSS_SUBJECT', '跨主体关联', obs.filter((o) => o.subjects.length >= 2), obs.filter((o) => o.subjects.length < 2)),
  ];
};

const ALGO = { PHILOSOPHY: philosophy, LOGIC: logic, THINKING: thinking };

const normalizeObs = (o, i) => ({
  id: isId(o.id) ? o.id : 'obs-' + i,
  decision: o.decision === 'DELAY' ? 'DELAY' : 'ACT',
  resourceDelta: Number.isSafeInteger(o.resourceDelta) ? o.resourceDelta : 0,
  relationDelta: Number.isSafeInteger(o.relationDelta) ? o.relationDelta : 0,
  principle: o.principle === 'OBEY' || o.principle === 'BREAK' ? o.principle : 'NONE',
  belief: isPlainObject(o.belief) && isId(o.belief.topic) ? { topic: o.belief.topic, stance: o.belief.stance } : null,
  factId: isId(o.factId) ? o.factId : null,
  subjects: Array.isArray(o.subjects) ? o.subjects.filter(isId) : [],
  requires: isId(o.requires) ? o.requires : null,
  level: Number.isSafeInteger(o.level) ? o.level : null,
  triggered: typeof o.triggered === 'boolean' ? o.triggered : null,
});

const thresholdOf = (obs) => {
  const lv = obs.filter((o) => o.triggered === true && o.level !== null).map((o) => o.level);
  return lv.length === 0 ? null : Math.min(...lv);
};

export const inferOperators = (objectKind, observationLog) => {
  if (!OBJECTS.includes(objectKind)) return err('BAD_OBJECT_KIND', objectKind);
  if (!Array.isArray(observationLog)) return err('BAD_OBSERVATION_LOG', null);
  const rows = observationLog.filter(isPlainObject).filter((o) => !isId(o.objectKind) || o.objectKind === objectKind);
  const obs = rows.map(normalizeObs);
  const threshold = thresholdOf(obs);
  const byDiscipline = {};
  for (const d of DISCIPLINES) {
    const alive = ALGO[d](objectKind, obs).filter((c) => c.supportCount > 0);
    alive.sort((a, b) => b.supportCount - a.supportCount || a.counterCount - b.counterCount || byId(a, b));
    const sup = (c) => obs.filter((o) => c.evidenceIds.includes(o.id));
    byDiscipline[d] = alive.map((c) => ({
      ...c,
      expectedDeltaSign: expectedSign(sup(c)),
      threshold,
      rivals: alive.filter((r) => r.id !== c.id).map((r) => r.id),
    }));
  }
  const candidates = DISCIPLINES.flatMap((d) => byDiscipline[d]);
  return ok({ objectKind, byDiscipline, candidates });
};

// Held-out events: { id, opcode?, resourceDelta, level?, triggered? }. Any contradiction falsifies the candidate.
export const falsifyHypothesis = (candidateOp, heldOutEvents) => {
  const mismatches = [];
  const c = isPlainObject(candidateOp) ? candidateOp : {};
  for (const e of Array.isArray(heldOutEvents) ? heldOutEvents : []) {
    if (!isPlainObject(e)) continue;
    if (isId(c.opcode) && isId(e.opcode) && e.opcode !== c.opcode) continue;
    const got = sign(Number.isSafeInteger(e.resourceDelta) ? e.resourceDelta : 0);
    if ((c.expectedDeltaSign === 1 || c.expectedDeltaSign === -1) && got !== 0 && got !== c.expectedDeltaSign) {
      mismatches.push({ eventId: e.id, reason: 'DELTA_SIGN', expected: c.expectedDeltaSign, actual: got });
    }
    if (Number.isSafeInteger(c.threshold) && Number.isSafeInteger(e.level) && typeof e.triggered === 'boolean') {
      const predicted = e.level >= c.threshold;
      if (predicted !== e.triggered) {
        mismatches.push({ eventId: e.id, reason: 'THRESHOLD', expected: predicted, actual: e.triggered, level: e.level });
      }
    }
  }
  return { falsified: mismatches.length > 0, mismatches };
};
