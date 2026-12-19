import { ok, err, skip, getOwn, isPlainObject } from '../core/adt.mjs';
import { createProposal } from '../streams/protocol.mjs';

// Six-layer deterministic parse of a short natural-language text, minimal parameter derivation, and A/G/S life triggers.
// Pure functions only: no IO, no clock, no randomness.
export const REWARD_5D = Object.freeze(['material', 'relation', 'info', 'capability', 'institution']);
const MAX_LEN = 2000;
const HAN = '[\\u4e00-\\u9fff]';
const COND = '[^，,。；;！？!?]';
const TAIL = '[^。；;！？!?]*';
const LIFE_ACTIONS = ['留饭', '留灯', '留门', '点灯', '送粮'];
const LEXICON = ['林妹妹', '妹妹', '哥哥', '姐姐', '弟弟', '妻子', '丈夫', '母亲', '父亲', '儿子', '女儿', '阿岚', '议会', '市长', '难民'];
const RELIEF_ACTIONS = ['私拨', '公开审计', '审计', '拨款', '协商', '核查', '上报'];
const RELIEF_RE = /救济|物资|核查|审计|拨款|协商|库存|议会|难民|私拨/;
const DIRECT_RE = /亲口|亲自|本人|当面/;
const NOT_RETURN_RE = /不回来|不回|不会回|回不来|不再回/;
const SLOTS = ['motivation', 'returnTick', 'resourceLeft'];
const CLARIFY = Object.freeze([
  '这段话说的是日常等待、留饭、人际守候，还是救济、物资、核查、协商？',
  '请指出涉及的人物（谁在等谁、谁在与谁协商）以及具体要做的动作。',
]);

const findAll = (raw, term) => {
  const out = [];
  let i = raw.indexOf(term);
  while (i >= 0) {
    out.push({ start: i, end: i + term.length });
    i = raw.indexOf(term, i + term.length);
  }
  return out;
};

const spanOf = (m, group) => {
  const start = m.index + m[0].indexOf(m[group]);
  return { start, end: start + m[group].length };
};

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

const domainOf = (raw) => {
  const hasAct = LIFE_ACTIONS.some((a) => raw.includes(a));
  const relief = RELIEF_RE.test(raw);
  if (hasAct || (/等|守候/.test(raw) && !relief)) return 'LIFE_WAIT';
  return relief ? 'RELIEF' : null;
};

const MAIN_RE = new RegExp(`(^|[，,。；;\\s])(${HAN}{1,4}?)每[天日](替|给|为)(${HAN}{1,4}?)(${LIFE_ACTIONS.join('|')})`);
const UNLESS_RE = new RegExp(`除非(${COND}+)`);
const ONLY_RE = new RegExp(`只要(${COND}+?)[，,]?就`);
const NEG_RE = /没有|没|尚未|未曾|未/g;

const addRef = (list, role, text, span) => {
  if (!list.some((r) => overlaps(r.span, span))) list.push({ role, text, span });
};

const collectReferents = (raw, main) => {
  const refs = [];
  if (main !== null) {
    const subjStart = main.index + main[1].length;
    addRef(refs, 'subject', main[2], { start: subjStart, end: subjStart + main[2].length });
    const otherStart = subjStart + main[2].length + 3;
    addRef(refs, 'other', main[4], { start: otherStart, end: otherStart + main[4].length });
  }
  const names = [...LEXICON].sort((a, b) => b.length - a.length);
  for (const n of names) for (const span of findAll(raw, n)) addRef(refs, 'mention', n, span);
  return refs.sort((a, b) => a.span.start - b.span.start);
};

const collectPredicates = (raw, main, otherText) => {
  const out = [];
  if (main !== null) {
    const start = main.index + main[1].length + main[2].length + 3 + main[4].length;
    out.push({
      kind: 'ACTION', verb: main[5], object: otherText, span: { start, end: start + main[5].length },
      defaultDuration: 'CONTINUOUS', exceptionAction: null,
    });
  }
  const verbs = [...RELIEF_ACTIONS].sort((a, b) => b.length - a.length);
  const taken = out.map((p) => p.span);
  for (const v of verbs) {
    for (const span of findAll(raw, v)) {
      if (taken.some((t) => overlaps(t, span))) continue;
      taken.push(span);
      out.push({ kind: 'ACTION', verb: v, object: null, span, defaultDuration: null, exceptionAction: null });
    }
  }
  return out.sort((a, b) => a.span.start - b.span.start);
};

const parseClause = (clause, otherText) => {
  const named = LEXICON.find((n) => clause.includes(n));
  return {
    teller: named || otherText || null,
    assertion: NOT_RETURN_RE.test(clause) ? 'NOT_RETURNING' : 'GENERIC',
    requiresDirectFirsthand: DIRECT_RE.test(clause),
    clauseText: clause,
  };
};

const buildRule = (polarity, clause, span, otherText) => ({
  polarity,
  effect: 'TERMINATE_DEFAULT',
  trigger: parseClause(clause, otherText),
  span,
});

const clauseSpan = (m, clause) => {
  const start = m.index + m[0].indexOf(clause);
  return { start, end: start + clause.length };
};

// Normal order, inverted order and "只要没…就…" all land on the same UNLESS rule; a non-negated "只要…就…" is ONLY_IF.
const parseLogic = (raw, otherText, hasDefault) => {
  const empty = { defaultBehavior: hasDefault ? 'KEEP_DEFAULT' : null, exceptionRule: null };
  const um = UNLESS_RE.exec(raw);
  if (um !== null) return { ...empty, exceptionRule: buildRule('UNLESS', um[1], clauseSpan(um, um[1]), otherText) };
  const om = ONLY_RE.exec(raw);
  if (om === null) return empty;
  const negated = new RegExp(NEG_RE.source).test(om[1]);
  const clause = om[1].replace(NEG_RE, '');
  return { ...empty, exceptionRule: buildRule(negated ? 'UNLESS' : 'ONLY_IF', clause, clauseSpan(om, om[1]), otherText) };
};

const parseTemporal = (raw) => {
  const dl = /第(\d+)[天日]/.exec(raw);
  const open = /再晚也等|一直|多晚|等到|继续等/.test(raw);
  return {
    period: /每[天日]/.test(raw) ? 'DAILY' : /每周/.test(raw) ? 'WEEKLY' : null,
    window: open ? 'OPEN_WAIT' : null,
    deadlineTick: dl === null ? null : Number(dl[1]),
  };
};

const parseKnown = (raw, temporal) => {
  const known = {};
  const why = /(?:因为|为了)([^，,。；;]+)/.exec(raw);
  if (why !== null) known.motivation = why[1];
  if (temporal.deadlineTick !== null) known.returnTick = temporal.deadlineTick;
  const left = /还剩(\d+)/.exec(raw);
  if (left !== null) known.resourceLeft = Number(left[1]);
  return known;
};

export const clarifySkip = () => ({
  ...skip('OUT_OF_DOMAIN'),
  detail: { clarifyQuestions: [...CLARIFY] },
  clarifyQuestions: [...CLARIFY],
});

export const parseTextToLogic = (rawText) => {
  if (typeof rawText !== 'string' || rawText.trim() === '' || rawText.length > MAX_LEN) return err('INVALID_INPUT', null);
  const raw = rawText;
  const domain = domainOf(raw);
  if (domain === null) return clarifySkip();
  const main = MAIN_RE.exec(raw);
  const referents = collectReferents(raw, main);
  const other = referents.find((r) => r.role === 'other') || null;
  const otherText = other === null ? null : other.text;
  const predicates = collectPredicates(raw, main, otherText);
  if (referents.length === 0 && predicates.length === 0) return clarifySkip();
  const logic = parseLogic(raw, otherText, main !== null);
  const rule = logic.exceptionRule;
  const temporal = parseTemporal(raw);
  const knownSlots = parseKnown(raw, temporal);
  const epistemic = {
    requiresDirectFirsthand: rule !== null ? rule.trigger.requiresDirectFirsthand : DIRECT_RE.test(raw),
    thirdPartyPolicy: { status: 'rumor/unverified', terminatesDefault: false },
  };
  const evidence = [
    ...referents.map((r) => ({ layer: 'referents', text: r.text, span: r.span })),
    ...predicates.map((p) => ({ layer: 'predicates', text: p.verb, span: p.span })),
    ...(rule === null ? [] : [{ layer: 'logic', text: rule.trigger.clauseText, span: rule.span }]),
  ].map((e, i) => ({ id: `ev-${e.layer}-${i}`, ...e }));
  return ok({
    raw,
    domain,
    referents,
    predicates,
    logic,
    temporal,
    epistemic,
    unknowns: SLOTS.filter((s) => !Object.prototype.hasOwnProperty.call(knownSlots, s)),
    knownSlots,
    evidence,
  });
};

// Epistemic judgement. A report is { teller, channel: 'FIRSTHAND' | 'TRUSTED' | 'THIRD_PARTY' }.
export const judgeExceptionReport = (parsed, report) => {
  const rule = parsed.logic.exceptionRule;
  const none = { status: 'none', terminatesDefault: false };
  if (rule === null || !isPlainObject(report)) return none;
  const trig = rule.trigger;
  const sameTeller = trig.teller === null || report.teller === trig.teller;
  if (trig.requiresDirectFirsthand) {
    if (report.channel === 'FIRSTHAND' && sameTeller) return { status: 'confirmed', terminatesDefault: true };
    return { status: 'rumor/unverified', terminatesDefault: false };
  }
  if (report.channel === 'FIRSTHAND' || report.channel === 'TRUSTED') return { status: 'credible', terminatesDefault: true };
  return { status: 'rumor/unverified', terminatesDefault: false };
};

// Does the default behaviour keep going? UNLESS stops on a confirmed report; ONLY_IF continues only while one stands.
export const defaultContinues = (parsed, report) => {
  const rule = parsed.logic.exceptionRule;
  if (rule === null) return parsed.logic.defaultBehavior !== null;
  const j = judgeExceptionReport(parsed, report);
  return rule.polarity === 'UNLESS' ? !j.terminatesDefault : j.terminatesDefault;
};

const isUnknownValue = (v) => v === null || v === undefined || v === '' || v === 'unknown' || v === 'UNKNOWN';

// Minimal parameters read by the three-stream triggers. Unknown overlay values never overwrite; contradictions are errors.
export const deriveMinimalParams = (parsed, externalOverlay = {}) => {
  if (!isPlainObject(parsed) || !isPlainObject(externalOverlay)) return err('BAD_OVERLAY', null);
  const subject = parsed.referents.find((r) => r.role === 'subject') || parsed.referents[0] || null;
  const other = parsed.referents.find((r) => r.role === 'other') || null;
  const act = parsed.predicates[0] || null;
  const rule = parsed.logic.exceptionRule;
  const known = { ...parsed.knownSlots };
  const derived = {
    subject: subject === null ? null : subject.text,
    other: other === null ? null : other.text,
    action: act === null ? null : act.verb,
    period: parsed.temporal.period,
  };
  for (const k of Object.keys(derived)) if (derived[k] !== null) known[k] = derived[k];
  const extra = {};
  for (const k of Object.keys(externalOverlay).sort()) {
    const v = externalOverlay[k];
    if (isUnknownValue(v)) continue;
    if (Object.prototype.hasOwnProperty.call(known, k) && known[k] !== v) {
      return err('PARAM_CONFLICT', { slot: k, known: known[k], incoming: v });
    }
    if (Object.prototype.hasOwnProperty.call(known, k)) continue;
    extra[k] = v;
  }
  const merged = { ...known, ...extra };
  const waits = parsed.logic.defaultBehavior !== null && parsed.temporal.window === 'OPEN_WAIT';
  return ok({
    domain: parsed.domain,
    subject: derived.subject,
    other: derived.other,
    action: derived.action,
    key: [derived.subject || 'self', derived.other || 'world', derived.action || 'relief'].join('>'),
    persona: { devotion: waits ? 7000 : 3000, patience: parsed.temporal.window === 'OPEN_WAIT' ? 8000 : 4000 },
    relation: { tie: other === null ? 0 : 6000, institutional: parsed.domain === 'RELIEF' },
    trend: { period: derived.period, openWait: waits, deadlineTick: parsed.temporal.deadlineTick },
    secret: {
      requiresDirectFirsthand: parsed.epistemic.requiresDirectFirsthand,
      polarity: rule === null ? null : rule.polarity,
      teller: rule === null ? null : rule.trigger.teller,
    },
    unknowns: SLOTS.filter((s) => !Object.prototype.hasOwnProperty.call(merged, s)),
    known: merged,
    evidenceIds: parsed.evidence.map((e) => e.id),
  });
};

const act = (kind, route, baseCost, cost) => ({ kind, route, baseCost, cost });

// Five-dimension rewards: each dimension adds a real next-hand action and (where it applies) a cost cut or a new permission.
export const rewardSpecs = (dims = REWARD_5D) => {
  const all = {
    material: { addActions: [act('LIFE_SHARE_MEAL', 'LIFE', 1, 1)], costDelta: { SECRET_AID: -1 }, unlocks: [] },
    relation: { addActions: [act('LIFE_VISIT', 'LIFE', 1, 1)], costDelta: { PEACEFUL_APPEAL: -1 }, unlocks: [] },
    info: { addActions: [act('LIFE_VERIFY', 'LIFE', 1, 1)], costDelta: {}, unlocks: ['PRESSURE_LEVERAGE'] },
    capability: { addActions: [act('LIFE_PREPARE', 'LIFE', 2, 2)], costDelta: { WAIT: 0 }, unlocks: [] },
    institution: { addActions: [act('LIFE_FILE_NOTICE', 'LIFE', 1, 1)], costDelta: {}, unlocks: ['PEACEFUL_APPEAL'] },
  };
  return Object.fromEntries(dims.map((d) => [d, all[d]]));
};

const fx = (stream, id, trigger, ctx, spec) => ({
  stream,
  id: `${id}-${ctx.seq}-${ctx.tick}`,
  triggerId: trigger,
  baseSeq: ctx.seq,
  contract: 'CONCURRENT_PROPOSAL',
  readSet: ['world'],
  valueVector: [1000, 1000, -500, -500],
  ...spec,
});

const finish = (params, ctx, raws) => {
  const out = [];
  for (const r of raws) {
    const idem = r.idempotencyKey || `life:${r.triggerId}:${params.key}:${ctx.tick}`;
    const made = createProposal({ ...r, evidenceIds: params.evidenceIds, idempotencyKey: idem });
    if (made.tag === 'OK') out.push(made.value);
  }
  return out;
};

const nat = (c, k) => (c && Number.isSafeInteger(c[k]) ? c[k] : 0);
const ctxOf = (ctx) => ({ seq: nat(ctx, 'seq'), tick: nat(ctx, 'tick'), missedDays: nat(ctx, 'missedDays') });

const eff = (type, params, extra = {}) => [{ type, key: params.key, subject: params.subject, other: params.other, ...extra }];

// A1-A3: continuous waiting, witness field, restraint accumulation. Candidates only; resentment is never assumed.
export const buildAuthorLifeProposals = (params, ctxIn = {}) => {
  const ctx = ctxOf(ctxIn);
  const waiting = params.trend.openWait || params.domain === 'LIFE_WAIT';
  const raws = [];
  if (waiting) {
    const stage = ctx.missedDays >= 2 ? 'CONFESS' : ctx.missedDays === 1 ? 'ASK' : 'PROBE';
    raws.push(fx('author', 'A1-wait', 'A1:continuous_wait', ctx, {
      writeSet: ['author:life:wait'], effects: eff('LIFE_WAIT_CANDIDATE', params, { stage }), valueVector: [2500, 2000, -300, -200],
    }));
    raws.push(fx('author', 'A2-witness', 'A2:witness_field', ctx, {
      writeSet: ['author:life:witness'], effects: eff('LIFE_WITNESS_FIELD', params), valueVector: [1500, 2500, -200, -100],
    }));
  }
  if (ctx.missedDays > 0) {
    raws.push(fx('author', 'A3-restraint', 'A3:restraint_build', ctx, {
      writeSet: ['author:life:restraint'], effects: eff('LIFE_RESTRAINT_BUILD', params, { missedDays: ctx.missedDays }),
      valueVector: [1000 + 500 * ctx.missedDays, 1500, -400, -300],
    }));
  }
  return finish(params, ctx, raws);
};

// G1-G4: intent, counter-move, absence window, and the five-dimension reward (single shared idempotency key).
export const buildGameLifeProposals = (params, ctxIn = {}) => {
  const ctx = ctxOf(ctxIn);
  const raws = [
    fx('game', 'G1-intent', 'G1:intent', ctx, {
      writeSet: ['game:life:intent'], effects: eff('LIFE_INTENT', params, { action: params.action }), valueVector: [2000, 1500, -300, -300],
    }),
    fx('game', 'G2-counter', 'G2:counter', ctx, {
      writeSet: ['game:life:counter'], effects: eff('LIFE_COUNTER', params, { other: params.other }), valueVector: [1500, 1000, -500, -500],
    }),
  ];
  if (params.secret.polarity !== null || ctx.missedDays > 0) {
    raws.push(fx('game', 'G3-absence', 'G3:absence_window', ctx, {
      writeSet: ['game:life:absence'], effects: eff('LIFE_ABSENCE_WINDOW', params, { missedDays: ctx.missedDays }),
      valueVector: [1800, 800, -200, -400],
    }));
  }
  raws.push(fx('game', 'G4-reward', 'G4:reward_5d', ctx, {
    writeSet: ['game:life:reward'], effects: eff('REWARD_5D', params, { rewards: rewardSpecs() }),
    valueVector: [3000, 3000, -600, -300], idempotencyKey: `life:G4:${params.key}`,
  }));
  return finish(params, ctx, raws);
};

// S1-S4: autonomous clock, daily trace, habit drift, cold/hot due wake. They advance without any player input.
export const buildSimLifeProposals = (params, ctxIn = {}) => {
  const ctx = ctxOf(ctxIn);
  const raws = [
    fx('simulation', 'S1-clock', 'S1:autonomous_clock', ctx, {
      writeSet: ['sim:life:clock'], effects: eff('LIFE_CLOCK_TICK', params, { tick: ctx.tick }), valueVector: [1000, 500, -100, -100],
    }),
    fx('simulation', 'S2-trace', 'S2:daily_trace', ctx, {
      writeSet: ['sim:life:trace'], effects: eff('LIFE_DAILY_TRACE', params, { tick: ctx.tick }), valueVector: [1200, 600, -100, -100],
    }),
  ];
  if (ctx.missedDays > 0) {
    raws.push(fx('simulation', 'S3-drift', 'S3:habit_drift', ctx, {
      writeSet: ['sim:life:drift'], effects: eff('LIFE_HABIT_DRIFT', params, { missedDays: ctx.missedDays }),
      valueVector: [1400 + 300 * ctx.missedDays, 700, -150, -150],
    }));
  }
  raws.push(fx('simulation', 'S4-wake', 'S4:due_wake', ctx, {
    writeSet: ['sim:life:wake'], effects: eff('LIFE_DUE_WAKE', params, { deadlineTick: params.trend.deadlineTick }),
    valueVector: [900, 900, -100, -100], idempotencyKey: `life:S4:${params.key}`,
  }));
  return finish(params, ctx, raws);
};

