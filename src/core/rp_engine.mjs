// src/core/rp_engine.mjs - Externalized World-State LLM Roleplay Mainline Engine for P1 RP.
// Core thesis: LLMs are great at prose/character voice, weak at long-horizon memory, causality, and consistency.
// So we externalize ALL necessary state (switches, variables, daily rhythm, trust, promises, event history)
// into an immutable world snapshot, compile a compact structured prompt, let ANY OpenAI-compatible LLM write
// rich live RP scenes + branching choices, and parse state patches fail-closed back into the world.
// Zero external dependencies; never uses eval(); gracefully runs a deterministic local narrator if no key is set.
import { createDailyRhythmState, snapshotDailyRhythm, applyDailyEvent } from './slice_of_life.mjs';

const MAX_HISTORY = 40;

export function createRpWorldState({
  scene = 'windblume_plaza',
  act = 1,
  slot = 'dusk',
  playerName = '旅者',
  companion = '温迪',
  switches = { met_venti: true, festival_open: true },
  variables = { trust: 50, tension: 20, coins: 120 },
  promises = [],
  memories = ['风花节黄昏，广场上挂起第一串灯笼。'],
  history = [],
  daily = null,
} = {}) {
  return Object.freeze({
    scene, act, slot, playerName, companion,
    switches: Object.freeze({ ...switches }),
    variables: Object.freeze({ ...variables }),
    promises: Object.freeze([...promises]),
    memories: Object.freeze([...memories]),
    history: Object.freeze([...history]),
    daily: daily || createDailyRhythmState({ t0: 0 }),
    turn: history.length,
  });
}

// Compile the externalized world state into a crisp, low-noise prompt for ANY LLM.
export function buildRpPrompt(state, playerAction = '') {
  const rhythm = snapshotDailyRhythm(state.daily, state.turn);
  const sys = [
    '你是《风花之刻》大规模 RP 模拟器的主线叙事引擎。',
    '所有世界状态均已由外部引擎精确锁定，你必须严格遵守，不得擅自篡改或遗忘：',
    `- 当前场景: ${state.scene} | 第 ${state.act} 幕 | 时段: ${state.slot} | 第 ${state.turn + 1} 回合`,
    `- 角色: 玩家=${state.playerName}, 当前同行=${state.companion}`,
    `- 关键变量: ${JSON.stringify(state.variables)}`,
    `- 开关状态: ${JSON.stringify(state.switches)}`,
    `- 日常呼吸(Q10000): 活力=${rhythm.vitality}, 松弛=${rhythm.ease}, 熟稔=${rhythm.warmth}, 传闻=${rhythm.buzz}`,
    `- 未兑现承诺: ${state.promises.length ? state.promises.join('；') : '无'}`,
    `- 长期记忆锚点: ${state.memories.slice(-6).join(' / ')}`,
    '请严格输出合法 JSON（不要 Markdown 代码块），字段如下：',
    '{ "speaker": "角色名", "narration": "150~260字活剧情",',
    '  "choices": [{"label":"选项文字(带代价)","action":"简短动作ID","delta":{"trust":5,"tension":0}}],',
    '  "memoryAdd": "新记忆", "nextScene": "新场景ID", "promiseAdd": "新承诺", "slotNext": "morning|afternoon|dusk|night" }',
    '要求：给出 3 个性格鲜明、代价清晰的分支选项（类似互动小说/韩漫多线抉择），同时玩家也可以忽略选项直接自由输入任何行动。',
  ].join('\n');
  const recent = state.history.slice(-6).map((h) => ({
    role: h.role === 'player' ? 'user' : 'assistant',
    content: h.content,
  }));
  const userContent = playerAction && String(playerAction).trim()
    ? `【玩家行动】${String(playerAction).trim()}`
    : '【开场】请直接开始这一幕的蒙德风花节大规模 RP 主线第一场景，带出第一个有张力的抉择。';
  return [
    { role: 'system', content: sys },
    ...recent,
    { role: 'user', content: userContent },
  ];
}

// Fail-closed parser: extracts structured RP turn JSON or degrades cleanly with raw text.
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
        label: c.label.trim().slice(0, 80),
        action: String(c.action || c.label).trim().slice(0, 80),
        delta: c.delta && typeof c.delta === 'object' ? c.delta : {},
      }))
      : [];
    return {
      ok: true,
      speaker: String(obj.speaker || '叙述者').trim().slice(0, 40),
      narration: obj.narration.trim().slice(0, 1200),
      choices,
      memoryAdd: typeof obj.memoryAdd === 'string' ? obj.memoryAdd.trim().slice(0, 120) : '',
      nextScene: typeof obj.nextScene === 'string' ? obj.nextScene.trim().slice(0, 48) : '',
      promiseAdd: typeof obj.promiseAdd === 'string' ? obj.promiseAdd.trim().slice(0, 80) : '',
      slotNext: ['morning', 'afternoon', 'dusk', 'night'].includes(obj.slotNext) ? obj.slotNext : '',
    };
  } catch {
    return {
      ok: true,
      speaker: '叙述者',
      narration: txt.slice(0, 1200),
      choices: [
        { label: '追问细节（代价：耗费一点时间）', action: '追问刚才提到的细节', delta: { trust: 2, tension: 3 } },
        { label: '换个话题观察四周（代价：错过当前线索）', action: '微笑着观察广场四周人群与花摊', delta: { tension: -5 } },
        { label: '许下新的风花约定（代价：背负承诺）', action: '郑重许下今晚在喷泉边再会的约定', delta: { trust: 8 } },
      ],
      memoryAdd: '', nextScene: '', promiseAdd: '', slotNext: '',
    };
  }
}

// Deterministic fallback narrator when no LLM key/endpoint is available (never pretends to be LLM!).
export function synthesizeLocalFallbackTurn(state, playerAction = '') {
  const actText = String(playerAction || '').trim();
  const isFirst = state.turn === 0 && !actText;
  const narration = isFirst
    ? `风花节的暮色刚漫过城墙，${state.companion}靠在喷泉石栏上朝你眨眼：`
      + '“有人托我转交一封无名诗签，花店也急着找你送最后一束风之花——先听哪边？”（离线演示；配 Key 后实时生成无限剧情）'
    : `你选择了「${actText}」。琴声微微一顿，${state.companion}记下了这一刻。信任值与张力已在外部状态落账。`;
  return {
    ok: true,
    mode: 'offline_fallback',
    speaker: state.companion,
    narration,
    choices: [
      { label: '拆开无名诗签追查线索（代价：花店可能晚到）', action: '拆开无名诗签追查背后的署名', delta: { trust: 4, tension: 6 } },
      { label: '先帮花店送完最后一束风之花（代价：暂缓诗签）', action: '先去帮花店送完最后一束风之花', delta: { trust: 6, tension: -4 } },
      { label: '提议两人同行分头照应（代价：欠下人情）', action: '邀请同行一起在黄昏里分头照应两件事', delta: { trust: 8, tension: 2 } },
    ],
    memoryAdd: actText ? `第${state.turn + 1}回合行动：${actText.slice(0, 40)}` : '黄昏开场：收到无名诗签与花店托付的双线选择',
    nextScene: '', promiseAdd: '', slotNext: state.slot === 'dusk' ? 'night' : 'dusk',
  };
}

// Apply a validated RP turn + optional choice delta back into the immutable externalized world state.
export function applyRpTurn(state, { playerAction = '', delta = {}, turnResult, mode = 'offline_fallback' } = {}) {
  const vars = { ...state.variables };
  for (const [k, v] of Object.entries(delta || {})) {
    if (!Number.isFinite(Number(v))) continue;
    const prev = Number(vars[k] ?? 0);
    const next = prev + Math.trunc(Number(v));
    vars[k] = k === 'trust' || k === 'tension' ? Math.max(0, Math.min(100, next)) : next;
  }
  const memories = [...state.memories];
  if (turnResult?.memoryAdd && !memories.includes(turnResult.memoryAdd)) memories.push(turnResult.memoryAdd);
  const promises = [...state.promises];
  if (turnResult?.promiseAdd && !promises.includes(turnResult.promiseAdd)) promises.push(turnResult.promiseAdd);
  const history = [...state.history];
  const turnNo = state.turn + 1;
  if (playerAction && String(playerAction).trim()) {
    history.push({ role: 'player', content: String(playerAction).trim(), turn: turnNo });
  }
  history.push({
    role: 'narrator', speaker: turnResult.speaker, content: turnResult.narration,
    mode, choices: turnResult.choices || [], turn: turnNo,
  });
  let daily = state.daily;
  if (Number(delta?.trust || 0) > 0) {
    daily = applyDailyEvent(daily, { attr: 'warmth', delta: Math.trunc(delta.trust) * 40, t: state.turn + 1 });
  }
  if (Number(delta?.tension || 0) > 0) {
    daily = applyDailyEvent(daily, { attr: 'buzz', delta: Math.trunc(delta.tension) * 50, t: state.turn + 1 });
  }
  return Object.freeze({
    ...state,
    scene: turnResult.nextScene || state.scene,
    slot: turnResult.slotNext || state.slot,
    variables: Object.freeze(vars),
    memories: Object.freeze(memories.slice(-30)),
    promises: Object.freeze(promises.slice(-16)),
    history: Object.freeze(history.slice(-MAX_HISTORY)),
    daily,
    turn: state.turn + 1,
  });
}
