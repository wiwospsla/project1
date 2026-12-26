// src/core/slot_registry.mjs - Zero-cut atomic slot index, plain-Chinese dictionary & reference guard.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Design:
//   1. Every piece of Studio state (actors, scenes, stocks, switches, selfSwitches, memories, traces,
//      exits, event pages, common events, flows) is exposed as a uniform atomic slot with plain Chinese label.
//   2. Full plain-Chinese humanizer for layers/triggers/VM ops/gamelets/errors (zero jargon on surface,
//      original technical IDs preserved in techMeta for power users).
//   3. Reference guard findSlotRefs(state, uid) prevents silent dangling links when deleting/renaming.
//   4. All 9 world_vm command ops have plain-Chinese metadata and structured builders (zero hand-typed keys).

export const LAYER_ZH = Object.freeze({
  L0: '几拍就散',
  L1: '慢慢淡',
  L2: '很慢才变',
  L3: '几乎不变',
});

export const DECAY_MODE_ZH = Object.freeze({
  exp: '先快后慢地回落',
  linear: '每拍匀速回落',
  step: '隔几拍跳一格',
});

export const TRIGGER_ZH = Object.freeze({
  autorun: '一满足就插话',
  parallel: '一直在后台盯着',
  action: '点到它才发生',
  touch: '走过来就触发',
});

export const GAMELET_ZH = Object.freeze({
  progress_clocks: '多钟竞速（含代价交易和闪回）',
  wits_duel: '心理暗出（双方同时暗押）',
  beat_tension: '分寸拉扯（四条感受曲线）',
  tactical_duel: '战术对峙（专注与打断）',
});

export const VM_OP_CATALOG = Object.freeze([
  { op: 'pulse_stock', zh: '拨动数值', desc: '给某项数值加一点或减一点' },
  { op: 'register_custom_stock', zh: '新加一项数值', desc: '临时给角色或地方多加一格新数值' },
  { op: 'set_switch', zh: '拨全局小开关', desc: '打开或关上全世界共用的标记' },
  { op: 'set_self_switch', zh: '拨地方小开关', desc: '打开或关上这个地方自己的 1/2/3/4 号开关' },
  { op: 'add_belief', zh: '记一条他以为的事', desc: '写入角色的已知、怀疑或误解（不泄露盲区）' },
  { op: 'add_trace', zh: '留一条现场痕迹', desc: '在地方上留下会慢慢淡掉的线索或痕迹' },
  { op: 'wake_memories', zh: '勾起旧记忆', desc: '按触发词唤醒这个角色心里的旧印记' },
  { op: 'call_common', zh: '调用常用套路', desc: '复用一段已经存好的动作组合' },
  { op: 'launch_gamelet', zh: '开一局博弈', desc: '立刻把当前场面摆成一桌可玩的博弈' },
  { op: 'play_bgm', zh: '播放/淡出背景音乐', desc: '给舞台换一段背景乐并交叉淡入，空链接表示淡出停止' },
]);

export const SELF_SWITCH_ZH = Object.freeze({ A: '1号', B: '2号', C: '3号', D: '4号' });

export const ERROR_ZH = Object.freeze({
  EMPTY_ACTOR_ID: '角色编号不能为空',
  EMPTY_SCENE_ID: '地方编号不能为空',
  UNKNOWN_ACTOR: '没找到这个角色',
  UNKNOWN_SCENE: '没找到这个地方',
  EMPTY_TRACE_TEXT: '先写一句痕迹是什么',
  EMPTY_MEMORY_EVENT: '先写一句发生了什么事',
  EMPTY_AXIS_KEY: '先给这项新数值起个名字',
  EMPTY_VIBE: '先写一句你想要的感觉',
  INVALID_SCENE_EXIT: '请选两个不同的地方来连路',
  EXIT_NOT_CONNECTED: '这两个地方之间还没连路',
  EXIT_LOCKED: '这条路被小开关锁住了，请先关掉对应的开关',
  INVALID_CAPSULE: '这份角色包格式不对，需要从「打包角色」导出的内容',
  BAD_SELF_SWITCH: '只能选择 1/2/3/4 号小开关',
  UNKNOWN_PAGE: '没找到这条规矩',
  INVALID_CMD: '请选好要做的动作并填上内容',
  UNKNOWN_AU_BRANCH: '没找到这条平行走法',
  HAS_ACTIVE_REFS: '还有别的牵线或规矩在盯着它，请先确认要怎么处理',
  SIGNAL_NOT_FOUND: '这条传话已经送到或已经被拦下了',
  UNKNOWN_SLOT: '没找到这一格积木',
});

export function humanizeError(code, extra = '') {
  const base = ERROR_ZH[String(code || '')] || `没能完成操作（${String(code || '未知原因')}）`;
  return extra ? `${base}：${extra}` : base;
}

export function humanizeVmOp(cmd = {}) {
  if (!cmd || !cmd.op) return '空动作';
  if (cmd.op === 'pulse_stock') {
    const sign = (Number(cmd.delta) || 0) >= 0 ? '+' : '';
    return `拨动「${cmd.label || cmd.key || '数值'}」${sign}${cmd.delta ?? 0}`;
  }
  if (cmd.op === 'register_custom_stock') return `新加数值「${cmd.stock?.label || cmd.stock?.id || '新数值'}」`;
  if (cmd.op === 'set_switch') return `把全局开关「${cmd.key}」拨成${cmd.value === false ? '关' : '开'}`;
  if (cmd.op === 'set_self_switch') {
    const num = SELF_SWITCH_ZH[cmd.letter] || cmd.letter;
    return `把地方${num}开关拨成${cmd.value === false ? '关' : '开'}`;
  }
  if (cmd.op === 'add_belief') {
    const bk = cmd.bucket === 'suspects' ? '怀疑' : (cmd.bucket === 'misreads' ? '误解' : '已知');
    return `记一条${bk}「${cmd.text || ''}」`;
  }
  if (cmd.op === 'add_trace') return `留痕迹「${cmd.text || ''}」`;
  if (cmd.op === 'wake_memories') return `勾起回忆（${cmd.text || '按当前场景'}）`;
  if (cmd.op === 'call_common') return `调用套路「${cmd.id || ''}」`;
  if (cmd.op === 'launch_gamelet') return `开博弈「${GAMELET_ZH[cmd.gameletType] || cmd.gameletType || '分寸拉扯'}」`;
  if (cmd.op === 'play_bgm') {
    return typeof cmd.url === 'string' && cmd.url.trim()
      ? `换背景乐「${cmd.label || cmd.url}」`
      : `淡出停乐${cmd.label ? `「${cmd.label}」` : ''}`;
  }
  return String(cmd.op);
}

// Flatten entire Studio state into uniform atomic slots (zero omissions, plain Chinese labels).
export function listAllSlots(state = {}) {
  const slots = [];
  const actors = state.actors || {};
  const scenes = state.scenes || {};
  const switches = state.switches || {};
  const pages = state.pages || [];
  const commons = state.commonEvents || {};

  for (const a of Object.values(actors)) {
    slots.push({
      uid: `actor:${a.id}`,
      kind: 'actor',
      ownerId: a.id,
      zhLabel: a.name,
      summary: a.defense || '还没写防御习惯',
      techMeta: { id: a.id, archetype: a.archetype || '' },
    });
    for (const [fullId, st] of Object.entries(a.dynamics?.stocks || {})) {
      const key = fullId.split('.')[1] || fullId;
      slots.push({
        uid: `stock:actor:${a.id}:${key}`,
        kind: 'stock',
        scope: 'actor',
        ownerId: a.id,
        ownerName: a.name,
        key,
        zhLabel: st.label || key,
        value: Math.round((Number(st.value) || 0) * 10) / 10,
        baseline: st.baseline,
        min: st.min,
        max: st.max,
        tau: st.tau,
        decayMode: st.decayMode,
        layer: st.layer,
        layerZh: LAYER_ZH[st.layer] || '慢慢淡',
        decayZh: DECAY_MODE_ZH[st.decayMode] || '先快后慢地回落',
        custom: Boolean(st.custom),
        summary: `${a.name} › ${st.label || key}（${Math.round((Number(st.value) || 0) * 10) / 10}）`,
        techMeta: { fullId, layer: st.layer, tau: st.tau, decayMode: st.decayMode },
      });
    }
    for (const fl of a.dynamics?.flows || []) {
      slots.push({
        uid: `flow:actor:${a.id}:${fl.id}`,
        kind: 'flow',
        scope: 'actor',
        ownerId: a.id,
        ownerName: a.name,
        zhLabel: fl.process || `${fl.from} → ${fl.to}`,
        summary: `隔 ${fl.delay || 0} 拍传到 · 保真 ${Math.round((fl.fidelity ?? 1) * 100)}%`,
        techMeta: { ...fl },
      });
    }
    for (const m of a.memories || []) {
      slots.push({
        uid: `memory:${a.id}:${m.id}`,
        kind: 'memory',
        ownerId: a.id,
        ownerName: a.name,
        zhLabel: m.event,
        summary: m.scar ? `印记：${m.scar}` : `触发词：${(m.keywords || []).join('、') || '无'}`,
        keywords: m.keywords || [],
        intensity: m.intensity,
        halfLife: m.halfLife,
        techMeta: { id: m.id, tick: m.tick, linkedSceneId: m.linkedSceneId },
      });
    }
  }

  for (const sc of Object.values(scenes)) {
    slots.push({
      uid: `scene:${sc.id}`,
      kind: 'scene',
      ownerId: sc.id,
      zhLabel: sc.name,
      summary: `痕迹 ${(sc.traces || []).length} 条 · 通路 ${(sc.exits || []).length} 条`,
      techMeta: { id: sc.id, visibility: sc.visibility },
    });
    for (const [fullId, st] of Object.entries(sc.dynamics?.stocks || {})) {
      const key = fullId.split('.')[1] || fullId;
      slots.push({
        uid: `stock:scene:${sc.id}:${key}`,
        kind: 'stock',
        scope: 'scene',
        ownerId: sc.id,
        ownerName: sc.name,
        key,
        zhLabel: st.label || key,
        value: Math.round((Number(st.value) || 0) * 10) / 10,
        baseline: st.baseline,
        min: st.min,
        max: st.max,
        tau: st.tau,
        decayMode: st.decayMode,
        layer: st.layer,
        layerZh: LAYER_ZH[st.layer] || '慢慢淡',
        decayZh: DECAY_MODE_ZH[st.decayMode] || '先快后慢地回落',
        custom: Boolean(st.custom),
        summary: `${sc.name} › ${st.label || key}（${Math.round((Number(st.value) || 0) * 10) / 10}）`,
        techMeta: { fullId, layer: st.layer, tau: st.tau, decayMode: st.decayMode },
      });
    }
    for (const fl of sc.dynamics?.flows || []) {
      slots.push({
        uid: `flow:scene:${sc.id}:${fl.id}`,
        kind: 'flow',
        scope: 'scene',
        ownerId: sc.id,
        ownerName: sc.name,
        zhLabel: fl.process || `${fl.from} → ${fl.to}`,
        summary: `隔 ${fl.delay || 0} 拍传到 · 保真 ${Math.round((fl.fidelity ?? 1) * 100)}%`,
        techMeta: { ...fl },
      });
    }
    for (const lt of ['A', 'B', 'C', 'D']) {
      slots.push({
        uid: `self_switch:${sc.id}:${lt}`,
        kind: 'switch',
        scope: 'scene',
        ownerId: sc.id,
        ownerName: sc.name,
        letter: lt,
        zhLabel: `${sc.name} · ${SELF_SWITCH_ZH[lt]}开关`,
        value: Boolean(sc.selfSwitches?.[lt]),
        summary: sc.selfSwitches?.[lt] ? '开着' : '关着',
        techMeta: { sceneId: sc.id, letter: lt },
      });
    }
    for (const tr of sc.traces || []) {
      slots.push({
        uid: `trace:${sc.id}:${tr.id}`,
        kind: 'trace',
        ownerId: sc.id,
        ownerName: sc.name,
        zhLabel: tr.text,
        summary: `新鲜度 ${Math.round(tr.freshness)}（高于 ${tr.discoverThreshold} 能被察觉）`,
        techMeta: { ...tr },
      });
    }
    for (const ex of sc.exits || []) {
      slots.push({
        uid: `exit:${sc.id}:${ex.toSceneId}`,
        kind: 'exit',
        ownerId: sc.id,
        ownerName: sc.name,
        zhLabel: `${sc.name} ↔ ${ex.label || ex.toSceneId}`,
        summary: `要走 ${ex.costTicks || 1} 拍${ex.lockSwitch ? ` · 门锁：${ex.lockSwitch}` : ''}`,
        techMeta: { ...ex },
      });
    }
  }

  for (const [k, v] of Object.entries(switches)) {
    slots.push({
      uid: `switch:global:${k}`,
      kind: 'switch',
      scope: 'global',
      ownerId: 'world',
      key: k,
      zhLabel: k,
      value: Boolean(v),
      summary: v ? '开着' : '关着',
      techMeta: { key: k },
    });
  }

  for (const pg of pages) {
    slots.push({
      uid: `page:${pg.id}`,
      kind: 'rule',
      ownerId: 'world',
      zhLabel: pg.label || pg.id,
      summary: `${TRIGGER_ZH[pg.trigger] || pg.trigger} · ${(pg.commands || []).length} 个动作`,
      techMeta: { id: pg.id, priority: pg.priority, trigger: pg.trigger },
    });
  }

  for (const ce of Object.values(commons)) {
    slots.push({
      uid: `common:${ce.id}`,
      kind: 'common',
      ownerId: 'world',
      zhLabel: ce.label || ce.id,
      summary: `${(ce.commands || []).length} 个可复用动作`,
      techMeta: { id: ce.id },
    });
  }

  return slots;
}

function condMentions(cond, pred) {
  if (!cond || typeof cond !== 'object') return false;
  if (Array.isArray(cond.all)) return cond.all.some((c) => condMentions(c, pred));
  if (Array.isArray(cond.any)) return cond.any.some((c) => condMentions(c, pred));
  if (cond.not) return condMentions(cond.not, pred);
  return pred(cond);
}

// Reference guard: list every rule, flow, gate, or exit currently pointing at a given slot UID.
export function findSlotRefs(state = {}, uid = '') {
  const parts = String(uid || '').split(':');
  const refs = [];
  const kind = parts[0];

  if (kind === 'stock' && parts.length >= 4) {
    const [, scope, ownerId, key] = parts;
    const fullId = `${ownerId}.${key}`;
    for (const pg of state.pages || []) {
      const hitCond = condMentions(pg.condition, (c) => (
        c.stockCmp && c.stockCmp.scope === scope && c.stockCmp.targetId === ownerId && c.stockCmp.key === key
      ));
      const hitCmd = (pg.commands || []).some((cm) => cm.op === 'pulse_stock' && cm.key === key && cm.targetId === ownerId);
      if (hitCond || hitCmd) {
        refs.push({ kind: 'rule', uid: `page:${pg.id}`, label: pg.label || pg.id, via: hitCond ? '条件' : '动作' });
      }
    }
    const ent = scope === 'scene' ? state.scenes?.[ownerId] : state.actors?.[ownerId];
    for (const fl of ent?.dynamics?.flows || []) {
      if (fl.from === fullId || fl.to === fullId || fl.modifierStock === fullId) {
        refs.push({ kind: 'flow', uid: `flow:${scope}:${ownerId}:${fl.id}`, label: fl.process || fl.id, via: '牵线' });
      }
    }
    for (const g of ent?.dynamics?.gates || []) {
      if (g.stockId === fullId) {
        refs.push({ kind: 'gate', uid: `gate:${scope}:${ownerId}:${g.id}`, label: g.label || g.id, via: '爆发线' });
      }
    }
  } else if (kind === 'switch' && parts[1] === 'global') {
    const key = parts.slice(2).join(':');
    for (const pg of state.pages || []) {
      const hitCond = condMentions(pg.condition, (c) => c.switchTrue === key || c.switchFalse === key);
      const hitCmd = (pg.commands || []).some((cm) => cm.op === 'set_switch' && cm.key === key);
      if (hitCond || hitCmd) {
        refs.push({ kind: 'rule', uid: `page:${pg.id}`, label: pg.label || pg.id, via: hitCond ? '条件' : '动作' });
      }
    }
    for (const sc of Object.values(state.scenes || {})) {
      for (const ex of sc.exits || []) {
        if (ex.lockSwitch === key) {
          refs.push({ kind: 'exit', uid: `exit:${sc.id}:${ex.toSceneId}`, label: `${sc.name} ↔ ${ex.label || ex.toSceneId}`, via: '门锁' });
        }
      }
    }
  } else if (kind === 'self_switch' && parts.length >= 3) {
    const [, sceneId, letter] = parts;
    for (const pg of state.pages || []) {
      const hitCond = condMentions(pg.condition, (c) => (
        (c.selfSwitch === letter || c.notSelfSwitch === letter) && c.sceneId === sceneId
      ));
      const hitCmd = (pg.commands || []).some((cm) => cm.op === 'set_self_switch' && cm.sceneId === sceneId && cm.letter === letter);
      if (hitCond || hitCmd) {
        refs.push({ kind: 'rule', uid: `page:${pg.id}`, label: pg.label || pg.id, via: hitCond ? '条件' : '动作' });
      }
    }
    for (const ex of state.scenes?.[sceneId]?.exits || []) {
      if (ex.lockSwitch === letter) {
        refs.push({ kind: 'exit', uid: `exit:${sceneId}:${ex.toSceneId}`, label: ex.label || ex.toSceneId, via: '门锁' });
      }
    }
  } else if (kind === 'common' && parts.length >= 2) {
    const cid = parts.slice(1).join(':');
    for (const pg of state.pages || []) {
      if ((pg.commands || []).some((cm) => cm.op === 'call_common' && cm.id === cid)) {
        refs.push({ kind: 'rule', uid: `page:${pg.id}`, label: pg.label || pg.id, via: '调用' });
      }
    }
  }
  return refs;
}

// Update a single stock slot's parameters (plain-Chinese label, value, baseline, min/max, tau, decayMode).
export function updateStockSlot(state, { scope = 'actor', ownerId, key, patch = {} } = {}) {
  const isScene = scope === 'scene';
  const dict = isScene ? state.scenes : state.actors;
  const ent = dict?.[ownerId];
  if (!ent) return { ok: false, code: isScene ? 'UNKNOWN_SCENE' : 'UNKNOWN_ACTOR' };
  const fullId = `${ownerId}.${key}`;
  const curStock = ent.dynamics?.stocks?.[fullId];
  if (!curStock) return { ok: false, code: 'UNKNOWN_SLOT' };

  const min = Number.isFinite(Number(patch.min)) ? Number(patch.min) : curStock.min;
  const max = Number.isFinite(Number(patch.max)) ? Math.max(min + 1, Number(patch.max)) : curStock.max;
  const baselineRaw = Number.isFinite(Number(patch.baseline)) ? Number(patch.baseline) : curStock.baseline;
  const baseline = Math.max(min, Math.min(max, baselineRaw));
  const valueRaw = Number.isFinite(Number(patch.value)) ? Number(patch.value) : curStock.value;
  const value = Math.max(min, Math.min(max, valueRaw));
  const layer = ['L0', 'L1', 'L2', 'L3'].includes(patch.layer) ? patch.layer : curStock.layer;
  const tau = Number.isFinite(Number(patch.tau)) ? Math.max(0.5, Number(patch.tau)) : curStock.tau;
  const decayMode = ['exp', 'linear', 'step'].includes(patch.decayMode) ? patch.decayMode : curStock.decayMode;
  const label = patch.label !== undefined ? String(patch.label).trim().slice(0, 32) || curStock.label : curStock.label;

  const updatedStock = { ...curStock, label, min, max, baseline, value, layer, tau, decayMode };
  const nextDyn = {
    ...ent.dynamics,
    stocks: { ...ent.dynamics.stocks, [fullId]: updatedStock },
  };
  const nextDict = { ...dict, [ownerId]: { ...ent, dynamics: nextDyn } };
  return {
    ok: true,
    stock: updatedStock,
    state: {
      ...state,
      actors: isScene ? state.actors : nextDict,
      scenes: isScene ? nextDict : state.scenes,
      lastResult: { kind: 'slot_updated', scope, ownerId, key, label },
    },
  };
}

// Guarded delete: refuses if other slots reference it unless forceCascade=true is explicitly confirmed.
export function safeRemoveStockSlot(state, { scope = 'actor', ownerId, key, forceCascade = false } = {}) {
  const uid = `stock:${scope}:${ownerId}:${key}`;
  const refs = findSlotRefs(state, uid);
  if (refs.length > 0 && !forceCascade) {
    return { ok: false, code: 'HAS_ACTIVE_REFS', refs };
  }
  const isScene = scope === 'scene';
  const dict = isScene ? state.scenes : state.actors;
  const ent = dict?.[ownerId];
  if (!ent) return { ok: false, code: isScene ? 'UNKNOWN_SCENE' : 'UNKNOWN_ACTOR' };
  const fullId = `${ownerId}.${key}`;
  if (!ent.dynamics?.stocks?.[fullId]) return { ok: false, code: 'UNKNOWN_SLOT' };

  const nextStocks = { ...ent.dynamics.stocks };
  delete nextStocks[fullId];
  const nextFlows = (ent.dynamics.flows || []).filter((f) => f.from !== fullId && f.to !== fullId && f.modifierStock !== fullId);
  const nextGates = (ent.dynamics.gates || []).filter((g) => g.stockId !== fullId);
  const nextDyn = { ...ent.dynamics, stocks: nextStocks, flows: nextFlows, gates: nextGates };
  const nextDict = { ...dict, [ownerId]: { ...ent, dynamics: nextDyn } };
  const stripCond = (c) => {
    if (!c || typeof c !== 'object') return c;
    if (Array.isArray(c.all)) return { all: c.all.map(stripCond).filter(Boolean) };
    if (Array.isArray(c.any)) return { any: c.any.map(stripCond).filter(Boolean) };
    if (c.not) return c.not.stockCmp?.targetId === ownerId && c.not.stockCmp?.key === key ? {} : c;
    if (c.stockCmp?.scope === scope && c.stockCmp?.targetId === ownerId && c.stockCmp?.key === key) return null;
    return c;
  };
  const nextPages = forceCascade
    ? (state.pages || []).map((pg) => ({
      ...pg,
      condition: stripCond(pg.condition) || {},
      commands: (pg.commands || []).filter((cm) => !(cm.op === 'pulse_stock' && cm.key === key && cm.targetId === ownerId)),
    }))
    : (state.pages || []);
  return {
    ok: true,
    removedRefs: refs,
    state: {
      ...state,
      actors: isScene ? state.actors : nextDict,
      scenes: isScene ? nextDict : state.scenes,
      pages: nextPages,
      lastResult: { kind: 'slot_removed', uid, cascadedCount: refs.length },
    },
  };
}
