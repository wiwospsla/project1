// src/core/rp_engine.mjs - Externalized World-State Open-World LLM RP Simulator for P1 RP.
// Core thesis (RPG Maker Plus + SillyTavern Lorebook + LLM Game Master):
//   LLMs excel at prose, voice & improvisation; they fail at long-horizon state, causality & inventory.
//   So we externalize EVERYTHING structural (locations, NPCs, relationships, inventory, quests, switches,
//   daily rhythm, promises, memories, keyword-triggered Lorebook) into pure immutable snapshots.
//   Players NEVER get locked into fixed choices — free-text actions ALWAYS parse & mutate the world!
// Zero external dependencies, pure (no clock / randomness / IO), line width <= 140.
import { createDailyRhythmState, snapshotDailyRhythm, applyDailyEvent } from './slice_of_life.mjs';
import { DSMP_LOCATIONS } from './presets.mjs';
import { detectRpPreset, parsePresetFreeActionSignals } from './rp_action_parser.mjs';

const MAX_HISTORY = 60;
const VALID_SLOTS = ['morning', 'afternoon', 'dusk', 'night'];

export const DEFAULT_LOCATIONS = Object.freeze([
  Object.freeze({ id: 'windblume_plaza', name: '风花广场', desc: '喷泉边挂满风车菊与彩带，吟游诗人常驻。' }),
  Object.freeze({ id: 'floral_whisper', name: '花语花店', desc: '玻璃橱窗里透出暖黄灯光，空气中漂着露水花香。' }),
  Object.freeze({ id: 'angels_share', name: '天使的馈赠', desc: '橡木酒馆里琴声与低语交织，适合打听传闻。' }),
  Object.freeze({ id: 'favonius_plaza', name: '西风大教堂台阶', desc: '高处能俯瞰全城灯火，晚风吹来远处的钟声。' }),
  Object.freeze({ id: 'cider_lake_dock', name: '果酒湖栈桥', desc: '水面映着灯笼倒影，最适合许下秘密约定。' }),
]);

export const DEFAULT_NPCS = Object.freeze({
  venti: Object.freeze({ name: '温迪', role: '吟游诗人', location: 'windblume_plaza', trust: 55, affinity: 50, mood: '轻快' }),
  amber: Object.freeze({ name: '安柏', role: '侦察骑士', location: 'windblume_plaza', trust: 60, affinity: 52, mood: '热心' }),
  flora: Object.freeze({ name: '芙萝拉', role: '花店店主', location: 'floral_whisper', trust: 50, affinity: 48, mood: '忙碌' }),
  jean: Object.freeze({ name: '琴', role: '代理团长', location: 'favonius_plaza', trust: 52, affinity: 45, mood: '沉稳' }),
  diluc: Object.freeze({ name: '迪卢克', role: '酒馆老板', location: 'angels_share', trust: 42, affinity: 38, mood: '冷静' }),
});

export const DEFAULT_LOREBOOK = Object.freeze([
  Object.freeze({
    id: 'lore_poem', keys: ['诗签', '诗', '署名', '信'],
    content: '无名诗签背面刻着蒙德旧风车记号，据说只有去年风花节守约的人才能认出。',
  }),
  Object.freeze({
    id: 'lore_windblume', keys: ['风之花', '风车菊', '花店', '花束'],
    content: '风之花因人而异；芙萝拉把今夜最后一束留给了替她守住承诺的旅者。',
  }),
  Object.freeze({
    id: 'lore_tavern', keys: ['酒馆', '天使', '传闻', '消息', '迪卢克'],
    content: '天使的馈赠二楼常有骑士团换班时的私下谈话，能套出隐藏事件线索。',
  }),
  Object.freeze({
    id: 'lore_promise', keys: ['约定', '承诺', '爽约', '守约', '旧约'],
    content: '在蒙德，失约会留痕于流言与关系值；但及时坦诚并给出补偿可挽回信任。',
  }),
  Object.freeze({
    id: 'lore_lake', keys: ['湖', '栈桥', '灯火', '夜晚', '倒影'],
    content: '果酒湖栈桥在入夜后灯影安静，是化解误会与开启暗线结局的关键地点。',
  }),
]);

// Scan recent turns + current player action to activate only relevant Lorebook entries (SillyTavern World Info style).
export function retrieveActiveLore(lorebook = [], texts = [], { maxEntries = 3, actorId = '' } = {}) {
  const inputs = (Array.isArray(texts) ? texts : [texts]).map(x => String(x || '').trim().toLowerCase());
  if (!inputs.some(Boolean)) return [];
  const groups = new Map();
  const hits = new Map();
  for (const entry of Array.isArray(lorebook) ? lorebook : []) {
    const scope = entry?.visibility ?? 'public';
    if (scope !== 'public' && !(scope === 'actor' && actorId && entry.actorId === actorId)) continue;
    const keys = Array.isArray(entry?.keys) ? entry.keys : [];
    const group = entry.factId || Symbol();
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ id: entry.id, content: entry.content, keys,
      origin: entry.origin || 'background', source: entry.source || '' });
    const priority = inputs.findIndex(text => keys.some(k => k && text.includes(String(k).toLowerCase())));
    if (priority >= 0 && priority < (hits.get(group) ?? Infinity)) hits.set(group, priority);
  }
  return [...hits].sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, maxEntries))
    .map(([group]) => resolveLoreGroup(groups.get(group)));
}

function resolveLoreGroup(entries) {
  const rank = e => e.origin === 'branch' ? 3 : e.origin === 'canon' && e.source.trim() ? 2 : e.origin === 'hypothesis' ? 0 : 1;
  const best = entries.reduce((n, e) => Math.max(n, rank(e)), 0);
  const selected = entries.filter(e => rank(e) === best).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const answers = [...new Set(selected.map(e => String(e.content || '').trim()))].sort();
  if (answers.length === 1) return selected[0];
  return { ...selected[0], conflict: true, source: '', alternatives: selected.map(e => e.id),
    content: `说法不一，尚待核实。${answers.slice(0, 3).join(' / ')}${answers.length > 3 ? ' …' : ''}` };
}

export function createRpWorldState({
  scene = 'windblume_plaza',
  act = 1,
  slot = 'dusk',
  playerName = '旅者',
  companion = '温迪',
  switches = { met_venti: true, festival_open: true, found_poem_clue: false },
  variables = { trust: 50, tension: 20, coins: 120 },
  inventory = ['风花节徽章', '未拆封的无名诗签'],
  quests = Object.freeze([
    Object.freeze({ id: 'q_poem', title: '追查无名诗签来历', status: 'active' }),
    Object.freeze({ id: 'q_flower', title: '协助花店送出最后一束风之花', status: 'active' }),
  ]),
  relationships = null,
  lorebook = null,
  promises = [],
  memories = ['风花节黄昏，广场上挂起第一串灯笼。'],
  history = [],
  witnessNotes = [],
  turn = null,
  daily = null,
} = {}) {
  const rels = relationships || Object.fromEntries(
    Object.entries(DEFAULT_NPCS).map(([k, v]) => [k, { ...v }]),
  );
  return Object.freeze({
    scene, act, slot, playerName, companion,
    switches: Object.freeze({ ...switches }),
    variables: Object.freeze({ ...variables }),
    inventory: Object.freeze([...inventory]),
    quests: Object.freeze(quests.map((q) => Object.freeze({ ...q }))),
    relationships: Object.freeze(rels),
    lorebook: Object.freeze((lorebook || DEFAULT_LOREBOOK).map((l) => Object.freeze({ ...l }))),
    promises: Object.freeze([...promises]),
    memories: Object.freeze([...memories]),
    history: Object.freeze([...history]),
    witnessNotes: Object.freeze([...witnessNotes]),
    daily: daily || createDailyRhythmState({ t0: 0 }),
    turn: Number.isSafeInteger(turn) && turn >= 0 ? turn : history.reduce((n, h) =>
      h.role === 'narrator' ? Math.max(n + 1, Number.isSafeInteger(h.turn) ? h.turn : 0) : n, 0),
  });
}

// Parse free-text player actions directly into world signals (open-world feel even offline!).
export function parseFreeActionSignals(action = '', stateOrOpts = null) {
  return parsePresetFreeActionSignals(action, stateOrOpts);
}

function resolveLocationMeta(state, sceneId) {
  const pool = detectRpPreset(state) === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
  return pool.find((l) => l.id === sceneId) || DEFAULT_LOCATIONS.find((l) => l.id === sceneId)
    || DSMP_LOCATIONS.find((l) => l.id === sceneId) || { id: sceneId, name: sceneId, desc: '' };
}

// Compile externalized state + keyword-triggered Lorebook + live God's-Eye world sim context.
export function companionIdentity(state) {
  const matches = Object.entries(state.relationships || {}).filter(([, n]) => n.name === state.companion);
  return matches.length === 1 ? matches[0][0] : '';
}

export function resolveTurnAudience(state, action) {
  const { speakTo } = parseFreeActionSignals(action, state);
  const target = speakTo && state.relationships?.[speakTo];
  return target?.name ? { ...state, companion: target.name } : state;
}

export function companionView(state) {
  const id = companionIdentity(state);
  const entries = new Map();
  const groups = new Map();
  for (const l of state.lorebook || []) {
    if (l.visibility && l.visibility !== 'public' && !(l.visibility === 'actor' && l.actorId === id)) continue;
    const key = l.factId || Symbol();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...l, source: l.source || '', origin: l.origin || 'background' });
  }
  for (const rows of groups.values()) {
    const current = resolveLoreGroup(rows);
    for (const row of rows) entries.set(row.id, current);
  }
  function status(row) {
    if (!row.loreRefs?.length && row.loreIds?.length) {
      return row.loreIds.every(key => entries.has(key)) ? 'old' : 'hidden';
    }
    let changed = false;
    for (const ref of row.loreRefs || []) {
      const entry = entries.get(ref.id);
      if (!entry) return 'hidden';
      if (entry.content !== ref.content || entry.origin !== ref.origin) changed = true;
    }
    return changed ? 'old' : 'current';
  }
  const notes = (state.witnessNotes || []).filter(entry => id && entry.witness === id && status(entry) === 'current');
  const history = state.history.filter(h => id && h.witness === id).flatMap(h => {
    const label = status(h);
    if (label === 'hidden') return [];
    return label === 'old' ? [{ ...h, obsolete: true, content: '【历史说法已失效，需重新核实】' }] : [h];
  });
  const known = (field, items) => (items || []).filter(text => notes.some(n => n[field] === text));
  return { ...state, switches: {}, relationships: id ? { [id]: state.relationships[id] } : {},
    history, witnessNotes: notes,
    memories: known('memory', state.memories), promises: known('promise', state.promises) };
}

function loreLabel(entry) {
  if (entry.origin === 'hypothesis') return '未证实推测，可能有误';
  if (entry.origin === 'branch') return '本分支设定';
  if (entry.origin === 'canon' && entry.source?.trim()) return '作者标注的原作记载';
  return '未标注背景';
}

function promptLore(state, playerAction) {
  const recent = state.history.filter(h => !h.obsolete).slice(-3).map(h => h.content);
  return retrieveActiveLore(state.lorebook, [playerAction, ...recent], { maxEntries: 3, actorId: companionIdentity(state) });
}

export function buildRpPrompt(state, playerAction = '', simContext = null) {
  const rhythm = snapshotDailyRhythm(state.daily, state.turn);
  const loc = resolveLocationMeta(state, state.scene);
  const activeLore = promptLore(state, playerAction);
  const npcLine = Object.values(state.relationships || {})
    .map((n) => `${n.name}(${n.role},信任${n.trust},位置${n.location})`).join('；');
  const questLine = (state.quests || []).map((q) => `[${q.status}]${q.title}`).join('；') || '无';
  const simLines = [];
  if (simContext && Array.isArray(simContext.nodes)) {
    const hot = [...simContext.nodes].sort((a, b) => b.pressure - a.pressure).slice(0, 3);
    if (hot.length) simLines.push(`- 宏观沙盘高压燃点(第${simContext.tick ?? 0}拍): ${hot.map((n) => `${n.label}(${n.pressure})`).join('；')}`);
    const norms = simContext.nodes.flatMap((n) => n.deontic || []).slice(0, 4);
    if (norms.length) simLines.push(`- 生效制度与俗规(道义约束): ${norms.join('；')}`);
  }
  const sys = [
    '你是《风花之刻》开放世界 RP 模拟器的主线叙事与世界裁判（RPG Maker Plus + 自由跑团 + 上帝沙盘三流同源）。',
    '核心原则：玩家拥有完全自由度（可无视一切建议选项直接做任何行动），所有结构状态由外部引擎锁定。',
    `- 场景: ${loc.name}(${loc.id}) — ${loc.desc} | 第 ${state.act} 幕 | 时段: ${state.slot} | 回合: ${state.turn + 1}`,
    `- 主角: ${state.playerName} | 当前同行: ${state.companion}`,
    `- 关键数值: ${JSON.stringify(state.variables)} | 开关: ${JSON.stringify(state.switches)}`,
    `- 背包物品: ${(state.inventory || []).join('、') || '空'}`,
    `- 进行中任务: ${questLine}`,
    `- 角色关系网: ${npcLine}`,
    `- 日常呼吸(Q10000): 活力=${rhythm.vitality}, 松弛=${rhythm.ease}, 熟稔=${rhythm.warmth}, 传闻=${rhythm.buzz}`,
    `- 未兑现承诺: ${(state.promises || []).join('；') || '无'}`,
    `- 长期记忆锚点: ${(state.memories || []).slice(-6).join(' / ')}`,
    ...simLines,
    ...activeLore.map(l => `- 命中世界书(Lorebook) [${loreLabel(l)}] ${l.content}`),
    ...(activeLore.some(l => l.origin === 'hypothesis') ? ['推测只能作为未核实的线索，禁止用作确定事实。'] : []),
    '请严格输出合法 JSON（不要 Markdown 代码块），字段如下：',
    '{ "speaker": "当前说话角色", "narration": "180~320字有画面感、回应玩家自由行动的活剧情",',
    '  "choices": [{"label":"可选建议(带代价)","action":"动作","delta":{"trust":5,"tension":0}}],',
    '  "memoryAdd": "新记忆", "nextScene": "场景ID(可选)", "companion": "新同行(可选)",',
    '  "itemAdd": "获得物品(可选)", "itemRemove": "消耗物品(可选)", "questComplete": "任务ID(可选)",',
    '  "switchSet": {"key":true}, "relDelta": {"venti":5}, "promiseAdd": "新承诺(可选)",',
    '  "slotNext": "morning|afternoon|dusk|night" }',
    '记住：choices 只是贴心灵感提示，必须明确顺承玩家的自由输入并允许开放世界后果。',
  ].join('\n');
  const recent = state.history.slice(-8).map((h) => ({
    role: h.role === 'player' ? 'user' : 'assistant',
    content: h.content,
  }));
  const userContent = playerAction && String(playerAction).trim()
    ? `【玩家自由行动】${String(playerAction).trim()}`
    : '【开场】请直接开始这一幕的蒙德风花节开放世界主线，呈现活生生的场景与人物。';
  return [{ role: 'system', content: sys }, ...recent, { role: 'user', content: userContent }];
}

// Fail-closed parser: extracts structured RP turn JSON or preserves raw prose honestly.
export function parseRpTurnOutput(rawText = '') {
  const txt = String(rawText ?? '').trim();
  if (!txt) return { ok: false, code: 'EMPTY_LLM_OUTPUT' };
  const stripped = txt.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const obj = JSON.parse(stripped);
    if (!obj || typeof obj.narration !== 'string' || !obj.narration.trim()) {
      return { ok: false, code: 'INVALID_RP_JSON' };
    }
    const choices = Array.isArray(obj.choices)
      ? obj.choices.slice(0, 4).filter((c) => c && typeof c.label === 'string' && c.label.trim()).map((c) => ({
        label: c.label.trim().slice(0, 90),
        action: String(c.action || c.label).trim().slice(0, 90),
        delta: c.delta && typeof c.delta === 'object' ? c.delta : {},
      }))
      : [];
    return {
      ok: true,
      speaker: String(obj.speaker || '叙述者').trim().slice(0, 40),
      narration: obj.narration.trim().slice(0, 1600),
      choices,
      memoryAdd: typeof obj.memoryAdd === 'string' ? obj.memoryAdd.trim().slice(0, 140) : '',
      nextScene: typeof obj.nextScene === 'string' ? obj.nextScene.trim().slice(0, 48) : '',
      companion: typeof obj.companion === 'string' ? obj.companion.trim().slice(0, 24) : '',
      itemAdd: typeof obj.itemAdd === 'string' ? obj.itemAdd.trim().slice(0, 48) : '',
      itemRemove: typeof obj.itemRemove === 'string' ? obj.itemRemove.trim().slice(0, 48) : '',
      questComplete: typeof obj.questComplete === 'string' ? obj.questComplete.trim().slice(0, 48) : '',
      switchSet: obj.switchSet && typeof obj.switchSet === 'object' ? obj.switchSet : {},
      relDelta: obj.relDelta && typeof obj.relDelta === 'object' ? obj.relDelta : {},
      promiseAdd: typeof obj.promiseAdd === 'string' ? obj.promiseAdd.trim().slice(0, 80) : '',
      slotNext: VALID_SLOTS.includes(obj.slotNext) ? obj.slotNext : '',
    };
  } catch {
    return {
      ok: true,
      speaker: '叙述者',
      narration: txt.slice(0, 1600),
      choices: [
        { label: '追问刚才的细节', action: '追问刚才提到的细节', delta: { trust: 2, tension: 3 } },
        { label: '走向花语花店打听', action: '转身前往花语花店打听最新消息', delta: { tension: -2 } },
        { label: '去天使的馈赠听传闻', action: '推开天使的馈赠酒馆木门听传闻', delta: { tension: 4 } },
      ],
      memoryAdd: '', nextScene: '', companion: '', itemAdd: '', itemRemove: '',
      questComplete: '', switchSet: {}, relDelta: {}, promiseAdd: '', slotNext: '',
    };
  }
}

// Rich deterministic open-world offline narrator when no LLM key is set (NEVER pretends to be live LLM).
export function synthesizeLocalFallbackTurn(state, playerAction = '') {
  const actText = String(playerAction || '').trim();
  const sig = parseFreeActionSignals(actText, state);
  const nextScene = sig.moveTo || state.scene;
  const isDsmp = detectRpPreset(state) === 'dsmp_s2';
  const loc = resolveLocationMeta(state, nextScene);
  const npcEntry = sig.speakTo ? state.relationships?.[sig.speakTo] : null;
  const speaker = npcEntry ? npcEntry.name : state.companion;
  const loreHits = retrieveActiveLore(state.lorebook, [actText, loc.name], { maxEntries: 2 });
  const hit = loreHits[0];
  const loreNote = !hit ? '' : hit.origin === 'hypothesis'
    ? `\n有个说法还没得到证实——${hit.content}` : `\n[${loreLabel(hit)}] ${hit.content}`;
  const isFirst = state.turn === 0 && !actText;
  const moveNote = sig.moveTo && sig.moveTo !== state.scene ? `你来到「${loc.name}」，${loc.desc}` : '';
  const itemNote = sig.itemGain ? `你的背包新增了「${sig.itemGain}」。` : '';
  const questNote = sig.questDone ? '对应任务已在任务日志标记完成！' : '';
  const ambientNote = isDsmp
    ? '北境雪风掠过门缝，各自保留的底牌与传闻悄然移动。'
    : '周围的风花节人群与传闻随之流动。';
  const openLine = isDsmp
    ? `寒风扫过雪屋檐角，${speaker}没有急着拆开那封无署名密信，只冷眼打量门外的新脚印：`
      + '“可以直接输入任何行动（拆信核验、找 Philza 对账、去议事厅探风声、沉默留白、起博弈台）。”'
    : `风花节暮色漫过蒙德城墙，${speaker}靠在喷泉石栏上朝你眨眼：`
      + '“有人托我转交一封无名诗签，芙萝拉也在花店等你送最后一束风之花——'
      + '你可以直接输入任何想做的事（去酒馆/教堂/湖边、藏起诗签、套话、许诺、切角色），绝不限于下方建议！”';
  const narration = isFirst
    ? openLine
    : `${moveNote || `你执行了自由行动：「${actText}」。`}${speaker}抬眼接住了你的话头，`
      + `${ambientNote}${itemNote}${questNote}${loreNote}\n`
      + '（当前为离线规则引擎；接入 LLM Key 或走 NewType v3 代理后自动升为实时无限开放世界剧情）';
  const choices = isDsmp
    ? [
      { label: '与 Philza 私下核对蜡封', action: '找 Philza 私下核对密信蜡封与笔迹', delta: { trust: 5, tension: -2 } },
      { label: '去议事厅探听外部风声', action: '前往辛迪加议事厅听取多方传闻', delta: { tension: 6 } },
      { label: '暂扣密信观察谁先沉不住气', action: '暂扣密信保持沉默，观察在场人反应', delta: { tension: 5 } },
    ]
    : [
      { label: '去天使的馈赠打听传闻', action: '前往天使的馈赠听大家议论风花节', delta: { tension: 4 } },
      { label: '拆开无名诗签追查署名', action: '拆开无名诗签细看背面印记', delta: { trust: 4, tension: 6 } },
      { label: '去果酒湖栈桥许下约定', action: '前往果酒湖栈桥答应今晚再来', delta: { trust: 7, tension: -3 } },
    ];
  const relDelta = {};
  if (sig.speakTo) relDelta[sig.speakTo] = 4;
  return {
    ok: true,
    mode: 'offline_fallback',
    usedLore: !isFirst && hit ? [hit] : [],
    speaker,
    narration,
    choices,
    memoryAdd: actText ? `第${state.turn + 1}回合(${loc.name})：${actText.slice(0, 42)}` : '黄昏开场：拿到无名诗签线索',
    nextScene: sig.moveTo || '',
    companion: npcEntry ? npcEntry.name : '',
    itemAdd: sig.itemGain || '',
    itemRemove: '',
    questComplete: sig.questDone || '',
    switchSet: sig.questDone === 'q_poem' ? { found_poem_clue: true } : {},
    relDelta,
    promiseAdd: sig.promiseAdd || '',
    slotNext: VALID_SLOTS[(VALID_SLOTS.indexOf(state.slot) + 1) % VALID_SLOTS.length],
  };
}

// Apply structured turn output + open-world mutations back into immutable state snapshot.
export function applyRpTurn(state, { playerAction = '', delta = {}, turnResult, mode = 'offline_fallback' } = {}) {
  const vars = { ...state.variables };
  for (const [k, v] of Object.entries(delta || {})) {
    if (!Number.isFinite(Number(v))) continue;
    const next = Number(vars[k] ?? 0) + Math.trunc(Number(v));
    vars[k] = k === 'trust' || k === 'tension' ? Math.max(0, Math.min(100, next)) : next;
  }
  const switches = { ...state.switches, ...(turnResult?.switchSet || {}) };
  const inv = [...(state.inventory || [])];
  const inventoryDelta = [];
  if (turnResult?.itemAdd && !inv.includes(turnResult.itemAdd)) {
    inv.push(turnResult.itemAdd);
    inventoryDelta.push({ op: 'add', item: turnResult.itemAdd });
  }
  const finalInv = turnResult?.itemRemove ? inv.filter((i) => i !== turnResult.itemRemove) : inv;
  if (turnResult?.itemRemove && inv.includes(turnResult.itemRemove)) {
    inventoryDelta.push({ op: 'remove', item: turnResult.itemRemove });
  }
  const quests = (state.quests || []).map((q) => (
    turnResult?.questComplete && q.id === turnResult.questComplete ? Object.freeze({ ...q, status: 'done' }) : q
  ));
  const rels = Object.fromEntries(Object.entries(state.relationships || {}).map(([k, v]) => {
    const d = Number(turnResult?.relDelta?.[k] ?? 0);
    const nextTrust = Number.isFinite(d) ? Math.max(0, Math.min(100, Number(v.trust ?? 50) + Math.trunc(d))) : v.trust;
    return [k, { ...v, trust: nextTrust }];
  }));
  const memories = [...(state.memories || [])];
  if (turnResult?.memoryAdd && !memories.includes(turnResult.memoryAdd)) memories.push(turnResult.memoryAdd);
  const promises = [...(state.promises || [])];
  if (turnResult?.promiseAdd && !promises.includes(turnResult.promiseAdd)) promises.push(turnResult.promiseAdd);
  const history = [...(state.history || [])];
  const audience = resolveTurnAudience(state, playerAction);
  const witness = companionIdentity(audience);
  const witnessNotes = [...(state.witnessNotes || [])];
  const loreHits = mode === 'llm_live' ? promptLore(companionView(audience), playerAction) : turnResult?.usedLore || [];
  const loreRefs = loreHits.flatMap(hit => (hit.alternatives || [hit.id]).map(id => ({
    id, origin: hit.origin, content: hit.content,
  })));
  if (witness && (turnResult?.memoryAdd || turnResult?.promiseAdd)) {
    witnessNotes.push({ witness, memory: turnResult.memoryAdd || '', promise: turnResult.promiseAdd || '', loreRefs });
  }
  const turnNo = state.turn + 1;
  if (playerAction && String(playerAction).trim()) {
    history.push({ role: 'player', content: String(playerAction).trim(), turn: turnNo, witness });
  }
  history.push({
    role: 'narrator', speaker: turnResult.speaker, content: turnResult.narration, witness,
    mode, choices: turnResult.choices || [], scene: turnResult.nextScene || state.scene,
    ...(mode==='offline_fallback' && turnResult.testimony ? {testimony:turnResult.testimony} : {}),
    ...(mode==='offline_fallback' && turnResult.statementId ? {statementId:turnResult.statementId} : {}),
    loreIds: loreHits.map((l) => l.id), loreRefs, inventoryDelta, turn: turnNo,
  });
  let daily = state.daily;
  if (Number(delta?.trust || 0) > 0) {
    daily = applyDailyEvent(daily, { attr: 'warmth', delta: Math.trunc(delta.trust) * 40, t: turnNo });
  }
  if (Number(delta?.tension || 0) > 0) {
    daily = applyDailyEvent(daily, { attr: 'buzz', delta: Math.trunc(delta.tension) * 50, t: turnNo });
  }
  return Object.freeze({
    ...state,
    scene: turnResult.nextScene || state.scene,
    companion: turnResult.companion || state.companion,
    slot: turnResult.slotNext || state.slot,
    switches: Object.freeze(switches),
    variables: Object.freeze(vars),
    inventory: Object.freeze(finalInv.slice(-32)),
    quests: Object.freeze(quests),
    relationships: Object.freeze(rels),
    memories: Object.freeze(memories.slice(-40)),
    promises: Object.freeze(promises.slice(-20)),
    history: Object.freeze(history.slice(-MAX_HISTORY)),
    witnessNotes: Object.freeze(witnessNotes.slice(-120)),
    daily,
    turn: turnNo,
  });
}
