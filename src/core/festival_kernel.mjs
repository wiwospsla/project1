import crypto from 'node:crypto';

export const DEFAULT_TEXT_MAPPING = Object.freeze({
  pov: 'observer',
  causalLayer: 'summary',
  detailLevel: 'normal',
  memoryWindow: 3,
  focusFilter: 'all'
});

export const DEFAULT_INVITES = Object.freeze([
  {
    id: 'inv_dusk_bard',
    slot: 'dusk',
    title: '风花诗会合奏',
    host: 'venti',
    ownerId: 'public',
    visibility: 'public',
    rumor: '温迪打算在黄昏的广场弹一首新风之歌。',
    truth: '他其实在等一位愿意接下副歌的搭档。',
    tags: ['music', 'poem', 'public']
  },
  {
    id: 'inv_dusk_florist',
    slot: 'dusk',
    title: '暮色花束递送',
    host: 'flora',
    ownerId: 'public',
    visibility: 'public',
    rumor: '花店需要有人在黄昏前把风之花送到高台。',
    truth: '花束真正要送给准备远行的朋友。',
    tags: ['flower', 'errand', 'public']
  },
  {
    id: 'inv_dusk_secret_letter',
    slot: 'dusk',
    title: '匿名信笺托付',
    host: 'kaeya',
    ownerId: 'player',
    visibility: 'private',
    rumor: '有人悄悄把一封未署名的信塞进你的袋子。',
    truth: '信中写着黄昏钟响前的旧约。',
    tags: ['letter', 'secret', 'promise']
  },
  {
    id: 'inv_morning_poem',
    slot: 'morning',
    title: '晨光诗签征集',
    host: 'albedo',
    ownerId: 'public',
    visibility: 'public',
    rumor: '广场上的诗签架刚换上新木牌。',
    truth: '被多位在场者目击的诗签会被收入纪念册。',
    tags: ['poem', 'witness', 'public']
  }
]);

function canonicalStringify(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const pairs = keys.map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k]));
    return '{' + pairs.join(',') + '}';
  }
  return 'null';
}

function sha256Hex(value) {
  const str = canonicalStringify(value);
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function cloneInvite(invite) {
  return Object.freeze({
    id: invite.id,
    slot: invite.slot,
    title: invite.title,
    host: invite.host,
    ownerId: invite.ownerId,
    visibility: invite.visibility,
    rumor: invite.rumor,
    truth: invite.truth,
    tags: Object.freeze([...invite.tags])
  });
}

function findInviteById(invites, inviteId) {
  return invites.find((inv) => inv.id === inviteId);
}

export function createFestivalState({ seed = 1, invites = DEFAULT_INVITES, config = {} } = {}) {
  const witnessThreshold = Number.isInteger(config.witnessThreshold) && config.witnessThreshold >= 1
    ? config.witnessThreshold
    : 2;
  
  const clonedInvites = Object.freeze(invites.map(cloneInvite));
  
  return Object.freeze({
    seed: seed >>> 0,
    act: 1,
    slots: Object.freeze(['morning', 'afternoon', 'dusk']),
    config: Object.freeze({ witnessThreshold }),
    invites: clonedInvites,
    commitments: Object.freeze({}),
    facts: Object.freeze([]),
    rumorsObserved: Object.freeze([]),
    witnesses: Object.freeze({}),
    poemSubmissions: Object.freeze([]),
    actors: Object.freeze({}),
    seenOpIds: Object.freeze([]),
    eventLog: Object.freeze([])
  });
}

export function computeFestivalHash(state) {
  const data = {
    seed: state.seed,
    act: state.act,
    config: state.config,
    commitments: state.commitments,
    facts: state.facts,
    rumorsObserved: state.rumorsObserved,
    witnesses: state.witnesses,
    poemSubmissions: state.poemSubmissions,
    actors: state.actors || {},
    eventLog: state.eventLog
  };
  return sha256Hex(data);
}

export function applyFestivalAction(state, rawOp = {}, opts = {}) {
  const recordEvent = opts.recordEvent !== false;
  
  if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
    return { ok: false, code: 'INVALID_OP_STRUCTURE', state };
  }
  
  if (!rawOp.opId || typeof rawOp.opId !== 'string' || rawOp.opId.trim() === '') {
    return { ok: false, code: 'MISSING_OP_ID', state };
  }
  
  if (!rawOp.actorId || typeof rawOp.actorId !== 'string' || rawOp.actorId.trim() === '') {
    return { ok: false, code: 'MISSING_ACTOR_ID', state };
  }
  
  if (!rawOp.type || typeof rawOp.type !== 'string' || rawOp.type.trim() === '') {
    return { ok: false, code: 'MISSING_ACTION_TYPE', state };
  }
  
  if (state.seenOpIds.includes(rawOp.opId)) {
    return { ok: false, code: 'DUPLICATE_OP_ID', state };
  }
  
  let nextState = state;
  const addedFacts = [];
  
  if (rawOp.type === 'OBSERVE_RUMOR') {
    if (!rawOp.inviteId || typeof rawOp.inviteId !== 'string') {
      return { ok: false, code: 'MISSING_INVITE_ID', state };
    }
    
    const invite = findInviteById(state.invites, rawOp.inviteId);
    if (!invite) {
      return { ok: false, code: 'INVITE_NOT_FOUND', state };
    }
    
    if (invite.visibility === 'private' && invite.ownerId !== rawOp.actorId) {
      return { ok: false, code: 'PRIVATE_INVITE_FORBIDDEN', state };
    }
    
    const wasObserved = state.rumorsObserved.includes(invite.id);
    
    const rumorsObserved = wasObserved ? state.rumorsObserved : Object.freeze([
      ...state.rumorsObserved,
      invite.id
    ]);
    
    const fact = Object.freeze({
      kind: 'RUMOR_OBSERVED',
      actorId: rawOp.actorId,
      inviteId: invite.id,
      opId: rawOp.opId
    });
    
    addedFacts.push(fact);
    
    nextState = Object.freeze({
      ...state,
      rumorsObserved,
      facts: Object.freeze([...state.facts, fact])
    });
    
  } else if (rawOp.type === 'ACCEPT_INVITE') {
    if (!rawOp.inviteId || typeof rawOp.inviteId !== 'string') {
      return { ok: false, code: 'MISSING_INVITE_ID', state };
    }
    
    const invite = findInviteById(state.invites, rawOp.inviteId);
    if (!invite) {
      return { ok: false, code: 'INVITE_NOT_FOUND', state };
    }
    
    if (invite.visibility === 'private' && invite.ownerId !== rawOp.actorId) {
      return { ok: false, code: 'PRIVATE_INVITE_FORBIDDEN', state };
    }
    
    if (state.commitments[invite.slot]) {
      return { ok: false, code: 'SLOT_ALREADY_COMMITTED', state };
    }
    
    const commitments = Object.freeze({
      ...state.commitments,
      [invite.slot]: Object.freeze({
        inviteId: invite.id,
        actorId: rawOp.actorId,
        opId: rawOp.opId
      })
    });
    
    const fact = Object.freeze({
      kind: 'PROMISE_ACCEPTED',
      actorId: rawOp.actorId,
      inviteId: invite.id,
      slot: invite.slot,
      opId: rawOp.opId
    });
    
    addedFacts.push(fact);
    
    nextState = Object.freeze({
      ...state,
      commitments,
      facts: Object.freeze([...state.facts, fact])
    });
    
  } else if (rawOp.type === 'RESCHEDULE_INVITE') {
    if (!rawOp.inviteId || typeof rawOp.inviteId !== 'string') {
      return { ok: false, code: 'MISSING_INVITE_ID', state };
    }
    
    const invite = findInviteById(state.invites, rawOp.inviteId);
    if (!invite) {
      return { ok: false, code: 'INVITE_NOT_FOUND', state };
    }
    
    if (invite.visibility === 'private' && invite.ownerId !== rawOp.actorId) {
      return { ok: false, code: 'PRIVATE_INVITE_FORBIDDEN', state };
    }
    
    const prev = state.commitments[invite.slot];
    
    if (prev && prev.inviteId !== invite.id) {
      const brokenFact = Object.freeze({
        kind: 'BROKEN_PROMISE',
        actorId: rawOp.actorId,
        inviteId: prev.inviteId,
        replacedBy: invite.id,
        slot: invite.slot,
        opId: rawOp.opId
      });
      
      const substituteFact = Object.freeze({
        kind: 'SUBSTITUTE_NEEDED',
        actorId: rawOp.actorId,
        inviteId: prev.inviteId,
        slot: invite.slot,
        opId: rawOp.opId
      });
      
      addedFacts.push(brokenFact);
      addedFacts.push(substituteFact);
      
      const commitments = Object.freeze({
        ...state.commitments,
        [invite.slot]: Object.freeze({
          inviteId: invite.id,
          actorId: rawOp.actorId,
          opId: rawOp.opId
        })
      });
      
      nextState = Object.freeze({
        ...state,
        commitments,
        facts: Object.freeze([...state.facts, brokenFact, substituteFact])
      });
    } else {
      const commitments = Object.freeze({
        ...state.commitments,
        [invite.slot]: Object.freeze({
          inviteId: invite.id,
          actorId: rawOp.actorId,
          opId: rawOp.opId
        })
      });
      
      nextState = Object.freeze({
        ...state,
        commitments
      });
    }
    
  } else if (rawOp.type === 'WITNESS_EVENT') {
    if (!rawOp.targetRef || typeof rawOp.targetRef !== 'string') {
      return { ok: false, code: 'MISSING_TARGET_REF', state };
    }
    
    const witnessList = state.witnesses[rawOp.targetRef] || [];
    const alreadyWitnessed = witnessList.includes(rawOp.actorId);
    
    const witnesses = alreadyWitnessed
      ? state.witnesses
      : Object.freeze({
          ...state.witnesses,
          [rawOp.targetRef]: Object.freeze([...witnessList, rawOp.actorId])
        });
    
    const fact = Object.freeze({
      kind: 'EVENT_WITNESSED',
      actorId: rawOp.actorId,
      targetRef: rawOp.targetRef,
      opId: rawOp.opId
    });
    
    addedFacts.push(fact);
    
    let facts = [...state.facts, fact];
    
    const newWitnessList = witnesses[rawOp.targetRef] || [];
    const hasWitnessFrozen = state.facts.some(
      (f) => f.kind === 'WITNESS_FROZEN' && f.targetRef === rawOp.targetRef
    );
    
    if (newWitnessList.length >= state.config.witnessThreshold && !hasWitnessFrozen) {
      const frozenFact = Object.freeze({
        kind: 'WITNESS_FROZEN',
        targetRef: rawOp.targetRef,
        witnessCount: newWitnessList.length,
        status: 'ACCEPTED_BY_WIND',
        opId: rawOp.opId
      });
      
      addedFacts.push(frozenFact);
      facts.push(frozenFact);
    }
    
    nextState = Object.freeze({
      ...state,
      witnesses,
      facts: Object.freeze(facts)
    });
    
  } else if (rawOp.type === 'SUBMIT_POEM') {
    if (!rawOp.text || typeof rawOp.text !== 'string' || rawOp.text.trim() === '') {
      return { ok: false, code: 'MISSING_POEM_TEXT', state };
    }
    
    const poemId = 'poem_' + (state.poemSubmissions.length + 1);
    const tags = [...new Set((rawOp.tags ?? []).filter((t) => t && typeof t === 'string'))];
    
    const poem = Object.freeze({
      id: poemId,
      actorId: rawOp.actorId,
      text: rawOp.text.trim(),
      tags: Object.freeze(tags)
    });
    
    const poemSubmissions = Object.freeze([...state.poemSubmissions, poem]);
    
    const fact = Object.freeze({
      kind: 'POEM_SUBMITTED',
      actorId: rawOp.actorId,
      poemId,
      tags: Object.freeze(tags),
      opId: rawOp.opId
    });
    
    addedFacts.push(fact);
    
    nextState = Object.freeze({
      ...state,
      poemSubmissions,
      facts: Object.freeze([...state.facts, fact])
    });
    
  } else if (rawOp.type === 'ADVANCE_ACT') {
    const nextAct = Math.min(state.act + 1, 3);
    
    const fact = Object.freeze({
      kind: 'ACT_ADVANCED',
      actorId: rawOp.actorId,
      act: nextAct,
      opId: rawOp.opId
    });
    
    addedFacts.push(fact);
    
    nextState = Object.freeze({
      ...state,
      act: nextAct,
      facts: Object.freeze([...state.facts, fact])
    });
    
  } else {
    return { ok: false, code: 'UNKNOWN_ACTION_TYPE', state };
  }
  
  const seenOpIds = Object.freeze([...state.seenOpIds, rawOp.opId]);
  
  const opToLog = {
    opId: rawOp.opId,
    actorId: rawOp.actorId,
    type: rawOp.type,
  };
  if (rawOp.inviteId !== undefined) opToLog.inviteId = rawOp.inviteId;
  if (rawOp.targetRef !== undefined) opToLog.targetRef = rawOp.targetRef;
  if (rawOp.text !== undefined) opToLog.text = rawOp.text;
  if (rawOp.tags !== undefined) opToLog.tags = Object.freeze([...rawOp.tags]);
  Object.freeze(opToLog);
  
  const eventLog = recordEvent
    ? Object.freeze([...state.eventLog, opToLog])
    : state.eventLog;
  
  nextState = Object.freeze({
    ...nextState,
    seenOpIds,
    eventLog
  });
  
  const worldHash = computeFestivalHash(nextState);
  
  const settlement = Object.freeze({
    opId: rawOp.opId,
    type: rawOp.type,
    actorId: rawOp.actorId,
    act: nextState.act,
    addedFacts: Object.freeze(addedFacts.map((f) => Object.freeze({ ...f }))),
    worldHash
  });
  
  return { ok: true, state: nextState, settlement };
}

export function replayFestivalEvents(initialState, eventLog = []) {
  let current = initialState;
  
  for (const ev of eventLog) {
    const result = applyFestivalAction(current, ev, { recordEvent: true });
    if (!result.ok) {
      throw new Error('REPLAY_FAILED:' + result.code);
    }
    current = result.state;
  }
  
  return current;
}

export function overlayMatchEvents(state, conditions = [], opts = {}) {
  const mode = opts.mode || 'lookup';
  const groupByFeature = opts.groupByFeature || null;
  const includePoems = opts.includePoems === true;
  
  const items = [
    ...state.invites,
    ...(includePoems ? state.poemSubmissions : [])
  ];
  
  const deduped = [];
  const seen = new Set();
  
  for (const cond of conditions) {
    if (!cond || typeof cond !== 'object') continue;
    
    const feature = cond.feature || cond.f;
    const value = cond.value || cond.v;
    
    if (!feature || value === undefined) continue;
    
    const key = feature + '=' + String(value);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push({ feature, value });
    }
  }
  
  let hitIds = items.map((item) => item.id);
  const layers = [];
  
  for (const { feature, value } of deduped) {
    const beforeCount = hitIds.length;
    
    const nextHits = [];
    for (const id of hitIds) {
      const item = items.find((it) => it.id === id);
      if (!item) continue;
      
      let matches = false;
      if (feature === 'tag') {
        matches = item.tags && item.tags.includes(value);
      } else {
        matches = item[feature] === value;
      }
      
      if (matches) nextHits.push(id);
    }
    
    hitIds = nextHits;
    const removedIds = [];
    for (const id of hitIds) {
      if (!nextHits.includes(id)) removedIds.push(id);
    }
    
    const layer = {
      key: feature + '=' + String(value),
      keptCount: hitIds.length,
      removedCount: beforeCount - hitIds.length,
      removedIds: Array.from(removedIds)
    };
    
    layers.push(layer);
  }
  
  if (mode === 'lookup') {
    return Object.freeze({ ok: true, mode, hitIds: Object.freeze([...hitIds]) });
  }
  
  const hitsDistribution = groupByFeature
    ? (() => {
        const dist = {};
        for (const id of hitIds) {
          const item = items.find((it) => it.id === id);
          if (!item) continue;
          const val = item[groupByFeature];
          dist[val] = (dist[val] || 0) + 1;
        }
        return dist;
      })()
    : null;
  
  const removedDistribution = groupByFeature && mode === 'analyze'
    ? (() => {
        const dist = {};
        for (const layer of layers) {
          for (const removedId of layer.removedIds) {
            const item = items.find((it) => it.id === removedId);
            if (!item) continue;
            const val = item[groupByFeature];
            dist[val] = (dist[val] || 0) + 1;
          }
        }
        return dist;
      })()
    : null;
  
  const result = {
    ok: true,
    mode,
    hitIds: Object.freeze([...hitIds]),
    orderApplied: Object.freeze(deduped.map((c) => c.feature + '=' + String(c.value))),
    orderSensitiveWarning: true,
    layers: Object.freeze(layers.map((l) => Object.freeze({ ...l })))
  };
  
  if (mode === 'analyze' && groupByFeature) {
    result.hitsDistribution = hitsDistribution;
    result.removedDistribution = removedDistribution;
  }
  
  return Object.freeze(result);
}

export function projectFestivalView(state, opts = {}) {
  const viewerId = opts.viewerId || 'player';
  const skin = opts.skin && typeof opts.skin === 'object' ? opts.skin : {};
  const textMapping = opts.textMapping && typeof opts.textMapping === 'object' ? opts.textMapping : {};
  
  const tm = Object.freeze({
    pov: textMapping.pov || DEFAULT_TEXT_MAPPING.pov,
    causalLayer: textMapping.causalLayer || DEFAULT_TEXT_MAPPING.causalLayer,
    detailLevel: textMapping.detailLevel || DEFAULT_TEXT_MAPPING.detailLevel,
    memoryWindow: Math.max(1, Math.min(10, textMapping.memoryWindow || DEFAULT_TEXT_MAPPING.memoryWindow)),
    focusFilter: textMapping.focusFilter || DEFAULT_TEXT_MAPPING.focusFilter
  });
  
  const visibleInvites = Object.freeze(state.invites.filter(
    (inv) => inv.visibility !== 'private' || inv.ownerId === viewerId
  ).map(cloneInvite));
  
  const visibleFacts = Object.freeze(state.facts.filter((fact) => {
    if (fact.inviteId) {
      const inv = findInviteById(state.invites, fact.inviteId);
      if (inv && inv.visibility === 'private' && inv.ownerId !== viewerId) {
        return false;
      }
    }
    return true;
  }).map((f) => Object.freeze({ ...f })));
  
  const memoryLines = Object.freeze(visibleFacts.slice(-tm.memoryWindow).map((f) => {
    if (f.kind === 'RUMOR_OBSERVED') {
      return '谣言被听闻了。';
    } else if (f.kind === 'PROMISE_ACCEPTED') {
      return '承诺被接下了。';
    } else if (f.kind === 'BROKEN_PROMISE') {
      return '旧诺被打破了。';
    } else if (f.kind === 'EVENT_WITNESSED') {
      return '事迹被见证了。';
    } else if (f.kind === 'POEM_SUBMITTED') {
      return '诗句被献上了。';
    } else if (f.kind === 'ACT_ADVANCED') {
      return '时序向前了。';
    }
    return '时间流逝了。';
  }));
  
  let summaryLine = '';
  if (tm.focusFilter === 'promise') {
    summaryLine = tm.pov === 'first_person'
      ? '我承担过的诺言还在风中回响。'
      : tm.pov === 'tactical'
        ? '承诺网络呈碎片化分布。'
        : '多个承诺在进行中。';
  } else if (tm.focusFilter === 'witness') {
    summaryLine = tm.pov === 'first_person'
      ? '我见证的事迹被风记下了。'
      : tm.pov === 'tactical'
        ? '见证群体已达到关键规模。'
        : '多个事迹已被见证。';
  } else if (tm.focusFilter === 'rumor') {
    summaryLine = tm.pov === 'first_person'
      ? '我听过的谣言在广场流传。'
      : tm.pov === 'tactical'
        ? '信息扩散已跨越群体边界。'
        : '多个谣言在流传。';
  } else {
    if (tm.detailLevel === 'terse') {
      summaryLine = '风花节进行中。';
    } else if (tm.detailLevel === 'normal') {
      summaryLine = tm.pov === 'first_person'
        ? '我在这个黄昏的节庆中选择了立场。'
        : tm.pov === 'tactical'
          ? '多个行动轨迹在交织。'
          : '风花节正在展开。';
    } else {
      summaryLine = tm.pov === 'first_person'
        ? '我的每个选择都在改变这场节庆的形状。'
        : tm.pov === 'tactical'
          ? '承诺、见证与破裂的网络正在重塑。'
          : '风花节以不可逆的方式向前推进。';
    }
  }
  
  let causalTrace = null;
  if (tm.causalLayer === 'summary') {
    if (visibleFacts.length > 0) {
      const lastFact = visibleFacts[visibleFacts.length - 1];
      if (lastFact.kind === 'BROKEN_PROMISE') {
        causalTrace = '前诺已改，新承托始。';
      } else if (lastFact.kind === 'WITNESS_FROZEN') {
        causalTrace = '风认可了此事。';
      } else {
        causalTrace = '时序在流动。';
      }
    } else {
      causalTrace = '一切尚未开始。';
    }
  } else if (tm.causalLayer === 'full') {
    const chain = [];
    for (const fact of visibleFacts.slice(-3)) {
      if (fact.kind === 'PROMISE_ACCEPTED') {
        chain.push('承诺');
      } else if (fact.kind === 'BROKEN_PROMISE') {
        chain.push('破裂');
      } else if (fact.kind === 'EVENT_WITNESSED') {
        chain.push('见证');
      }
    }
    causalTrace = chain.join(' → ') || null;
  }
  
  const visibleCommitments = Object.freeze(state.commitments);
  
  return Object.freeze({
    viewerId,
    act: state.act,
    worldHash: computeFestivalHash(state),
    skin: Object.freeze({
      bg: skin.bg || 'default_plaza',
      portrait: skin.portrait || 'default_venti',
      avatar: skin.avatar || 'default_player'
    }),
    textMapping: tm,
    visibleInvites,
    visibleCommitments,
    visibleFacts,
    memoryLines,
    summaryLine,
    causalTrace
  });
}
const PHILOSOPHY_RULES = [
  { pattern: /自由|表达|灵感|诗|风|创新|突破|freedom|express/i, dim: 'autonomy', delta: 20, rule: 'autonomy_expression' },
  { pattern: /改约|不拘泥|灵活|尝试|变通|reschedule|flexible/i, dim: 'autonomy', delta: 15, rule: 'autonomy_reschedule' },
  { pattern: /守信|承诺|秩序|约定|绝不.*爽约|规范|duty|promise|order/i, dim: 'order', delta: 25, rule: 'order_promise' },
  { pattern: /谨慎|稳妥|观察|核实|求证|慢行|caution|verify/i, dim: 'caution', delta: 20, rule: 'caution_verify' },
  { pattern: /他者|见证|奉献|利他|帮助|陪伴|放弃私利|altruism|witness/i, dim: 'altruism', delta: 20, rule: 'altruism_witness' }
];

export function parseActorPhilosophyInput(rawText = '') {
  if (typeof rawText !== 'string' || !rawText.trim()) return { ok: false, code: 'EMPTY_PHILOSOPHY_INPUT' };
  const matched = [];
  const profile = { autonomy: 50, order: 50, altruism: 50, caution: 50 };
  for (const r of PHILOSOPHY_RULES) {
    if (r.pattern.test(rawText)) {
      matched.push({ dim: r.dim, delta: r.delta, rule: r.rule });
      profile[r.dim] = Math.min(100, Math.max(0, profile[r.dim] + r.delta));
    }
  }
  if (matched.length === 0) return { ok: false, code: 'UNKNOWN_PHILOSOPHY_INPUT', rawText: rawText.trim(), matchedRules: [] };
  return { ok: true, rawText: rawText.trim(), matchedRules: matched, profile: { philosophy: profile, thresholds: { 
    rescheduleMinAutonomy: 65, verifyMinCaution: 60 } } };
}

export function configureFestivalActor(state, { actorId, philosophyText = '', philosophy = null } = {}) {
  if (!actorId || typeof actorId !== 'string') return { ok: false, code: 'INVALID_ACTOR_ID', state };
  let parsed = null;
  if (philosophyText && typeof philosophyText === 'string' && philosophyText.trim()) {
    parsed = parseActorPhilosophyInput(philosophyText);
    if (!parsed.ok) return { ok: false, code: parsed.code, state };
  }
  const base = parsed?.profile?.philosophy || { autonomy: 50, order: 50, altruism: 50, caution: 50 };
  const merged = { ...base };
  if (philosophy && typeof philosophy === 'object') {
    ['autonomy', 'order', 'altruism', 'caution'].forEach(d => {
      if (typeof philosophy[d] === 'number') merged[d] = Math.min(100, Math.max(0, philosophy[d]));
    });
  }
  const nextState = { ...state, actors: { ...state.actors, [actorId]: { actorId, philosophy: merged } } };
  return { ok: true, state: nextState, actor: nextState.actors[actorId], matchedRules: parsed?.matchedRules || [] };
}

export function stepFestivalAutonomousTick(state, { actorId = 'venti' } = {}) {
  const actor = state.actors?.[actorId] || { actorId, philosophy: { autonomy: 50, order: 50, altruism: 50, caution: 50 } };
  const p = actor.philosophy;
  let op = null;
  const opId = 'auto_' + actorId + '_' + (state.eventLog.length + 1);
  if (p.autonomy >= 65 && p.autonomy >= p.order) {
    const duskCommit = state.commitments?.dusk;
    if (duskCommit && duskCommit.tags && !duskCommit.tags.includes('poem')) {
      op = { type: 'RESCHEDULE_INVITE', opId, actorId, inviteId: duskCommit.inviteId, reason: 'autonomy_override' };
    } else {
      op = { type: 'SUBMIT_POEM', opId, actorId, text: actorId + ' 依自由灵感即时写下一首风花诗签', tags: ['poem', 'wind', 'expression'] };
    }
  } else if (p.order >= 65) {
    const duskCommit = state.commitments?.dusk;
    if (!duskCommit) {
      op = { type: 'ACCEPT_INVITE', opId, actorId, inviteId: 'inv_dusk_bard', slot: 'dusk' };
    } else {
      op = { type: 'WITNESS_EVENT', opId, actorId, targetRef: duskCommit.inviteId };
    }
  } else if (p.caution >= 60) {
    op = { type: 'OBSERVE_RUMOR', opId, actorId, inviteId: 'inv_morning_poem' };
  } else {
    op = { type: 'WITNESS_EVENT', opId, actorId, targetRef: 'inv_morning_poem' };
  }
  const res = applyFestivalAction(state, op);
  return { ...res, autonomousDecision: { actorId, actionType: op.type, opId, philosophy: p } };
}
export function exportEventSnapshotChunk(state, { inviteId } = {}) {
  const inv = state.invites.find((i) => i.id === inviteId);
  if (!inv) return { ok: false, code: 'INVITE_NOT_FOUND' };

  const payload = {
    invite: cloneInvite(inv),
    facts: state.facts
      .filter((f) => f.inviteId === inviteId || f.targetRef === inviteId)
      .map((f) => ({ ...f })),
    mappableSlots: ['invite', 'rumor', 'truth', 'tags'],
  };

  const sha256 = sha256Hex(payload);
  return { ok: true, chunk: { schema: 'p1.event_chunk.v1', inviteId, sha256, payload } };
}

export function detachEventFromState(state, { inviteId } = {}) {
  if (!state.invites.some((i) => i.id === inviteId)) {
    return { ok: false, code: 'INVITE_NOT_FOUND', state };
  }

  return {
    ok: true,
    inviteId,
    state: Object.freeze({
      ...state,
      invites: Object.freeze(state.invites.filter((i) => i.id !== inviteId)),
    }),
  };
}

export function importEventSnapshotChunk(state, chunk) {
  if (chunk?.schema !== 'p1.event_chunk.v1' || !chunk?.payload?.invite?.id || typeof chunk?.sha256 !== 'string') {
    return { ok: false, code: 'INVALID_CHUNK', state };
  }

  if (sha256Hex(chunk.payload) !== chunk.sha256) {
    return { ok: false, code: 'CHUNK_HASH_MISMATCH', state };
  }

  const inviteId = chunk.payload.invite.id;
  const invite = cloneInvite(chunk.payload.invite);
  const nextInvites = [...state.invites];
  const index = nextInvites.findIndex((i) => i.id === inviteId);

  if (index === -1) {
    nextInvites.push(invite);
  } else {
    nextInvites[index] = invite;
  }

  return {
    ok: true,
    inviteId,
    state: Object.freeze({
      ...state,
      invites: Object.freeze(nextInvites),
    }),
  };
}

export function mergeEventSnapshots(chunks = [], { bundleTitle = '未命名事件包' } = {}) {
  const validChunks = chunks.filter((c) => c?.schema === 'p1.event_chunk.v1');

  for (const c of validChunks) {
    if (sha256Hex(c.payload) !== c.sha256) {
      return { ok: false, code: 'CHUNK_HASH_MISMATCH' };
    }
  }

  const bundlePayload = {
    bundleTitle,
    items: validChunks.map((c) => structuredClone(c)),
  };

  return {
    ok: true,
    bundle: {
      schema: 'p1.event_bundle.v1',
      title: bundleTitle,
      sha256: sha256Hex(bundlePayload),
      items: bundlePayload.items,
    },
  };
}

export function splitEventSnapshot(bundle) {
  if (bundle?.schema !== 'p1.event_bundle.v1' || !Array.isArray(bundle.items)) {
    return { ok: false, code: 'INVALID_BUNDLE' };
  }

  return { ok: true, chunks: bundle.items.map((c) => structuredClone(c)) };
}
export function computeNarrativeDispatchChain(state, { actorFilter = 'all' } = {}) {
  const invites = state.invites || [];
  const commitments = state.commitments || {};
  const facts = state.facts || [];
  const poems = state.poems || [];
  const events = state.events || [];
  const brokenFacts = facts.filter((f) => f.kind === 'BROKEN_PROMISE');
  const brokenInviteIds = new Set(brokenFacts.map((f) => f.inviteId));

  const switches = {
    has_dusk_promise: Boolean(commitments.dusk),
    has_morning_promise: Boolean(commitments.morning),
    promise_broken: brokenFacts.length > 0,
    substitute_needed: facts.some((f) => f.kind === 'SUBSTITUTE_NEEDED'),
    secret_seen: facts.some((f) => f.inviteId === 'inv_dusk_secret_letter'),
    poem_submitted: poems.length > 0
  };

  const variables = {
    act: state.act || 1,
    fact_count: facts.length,
    broken_count: brokenFacts.length,
    poem_count: poems.length,
    commitment_count: Object.keys(commitments).length
  };

  const layouts = new Map([
    ['inv_dusk_bard', { x: 260, y: 180, actorId: 'venti', flow: 'story' }],
    ['inv_dusk_florist', { x: 540, y: 140, actorId: 'flora', flow: 'event' }],
    ['inv_dusk_secret_letter', { x: 460, y: 340, actorId: 'kaeya', flow: 'story' }],
    ['inv_morning_poem', { x: 760, y: 260, actorId: 'jean', flow: 'task' }]
  ]);

  const inviteActors = new Map(invites.map((inv) => [inv.id, inv.actorId || 'unknown']));
  const invActor = (id) => layouts.get(id)?.actorId || inviteActors.get(id) || 'unknown';

  const constellationNodes = invites.map((inv, index) => {
    const layout = layouts.get(inv.id) || {
      x: 100 + (index % 5) * 200,
      y: 80 + (Math.floor(index / 5) % 4) * 120,
      actorId: invActor(inv.id),
      flow: inv.flow || 'event'
    };

    const { x, y, actorId, flow } = layout;
    const committed = commitments[inv.slot]?.inviteId === inv.id;
    const brokenForInv = brokenInviteIds.has(inv.id);

    return {
      id: inv.id,
      title: inv.title,
      slot: inv.slot,
      actorId,
      flow,
      stage: committed ? 'committed' : (brokenForInv ? 'broken' : 'open'),
      x,
      y,
      effect: brokenForInv ? 'BROKEN_PROMISE' : (committed ? 'PROMISED' : 'RUMOR_READY'),
      conditions: {
        slot: inv.slot,
        visibility: inv.visibility || 'public',
        requiresPromise: false
      },
      triggers: brokenForInv
        ? ['substitute_needed', 'trust_drop']
        : (committed ? ['rehearsal_ready', 'witness_open'] : ['rumor_listen'])
    };
  });

  const nodeIds = new Set(constellationNodes.map((node) => node.id));

  const constellationEdges = [
    {
      source: 'inv_dusk_bard',
      target: 'inv_dusk_florist',
      relation: 'dusk_mutex',
      label: '黄昏互斥'
    },
    {
      source: 'inv_dusk_bard',
      target: 'inv_dusk_secret_letter',
      relation: 'secret_whisper',
      label: '暗流牵引'
    },
    {
      source: 'inv_dusk_florist',
      target: 'inv_morning_poem',
      relation: 'festival_chain',
      label: '花诗衔接'
    },
    {
      source: 'inv_dusk_secret_letter',
      target: 'inv_morning_poem',
      relation: 'echo_lead',
      label: '回响引线'
    }
  ].filter(({ source, target }) => nodeIds.has(source) && nodeIds.has(target));

  const triggeredBubbles = [
    ...brokenFacts.map((f) => ({
      actorId: invActor(f.inviteId),
      effect: 'BROKEN_PROMISE',
      inviteId: f.inviteId,
      bubble: '信任波动 · 需替补介入'
    })),
    ...Object.values(commitments).filter(Boolean).map((c) => ({
      actorId: invActor(c.inviteId),
      effect: 'PROMISED',
      inviteId: c.inviteId,
      bubble: '时段已锁 · 舞台筹备中'
    }))
  ].filter(({ actorId }) => actorFilter === 'all' || actorId === actorFilter);

  let activeExpression = 'neutral';

  if (switches.promise_broken) {
    activeExpression = 'sad';
  } else if (switches.secret_seen) {
    activeExpression = 'surprise';
  } else if (switches.poem_submitted) {
    activeExpression = 'think';
  } else if (switches.has_dusk_promise || switches.has_morning_promise) {
    activeExpression = 'happy';
  }

  // Stage counts represent incoming events, allocated invites, recorded facts, and visible actor bubbles.
  const storyStages = [
    { label: '流感知 (Stream)', count: events.length },
    { label: '分配 (Allocate)', count: constellationNodes.length },
    { label: '作用 (Effect)', count: variables.fact_count },
    { label: '触发泡主体 (Trigger)', count: triggeredBubbles.length }
  ];

  return {
    ok: true,
    switches,
    variables,
    activeExpression,
    constellationNodes,
    constellationEdges,
    triggeredBubbles,
    storyStages
  };
}
