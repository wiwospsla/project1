// src/core/presets.mjs - Dual World Presets for P1: Windblume Festival & DSMP Season 2 (Technoblade Arc).
// Grounded in real DSMP lore (Anarchist Refuge / Syndicate / Snow Cabin / Philza / Tommy / Dream)
// and structured into 3 distinct task-progression phases (sleep/exile -> fracture/crisis -> legacy/freedom).
// Zero external dependencies, pure immutable data (no clock / randomness / IO, line width <= 140).

export const DSMP_LOCATIONS = Object.freeze([
  Object.freeze({ id: 'snow_cabin', name: '北境雪屋', desc: '暴风雪与壁炉光交替，马棚外藏着旧铠甲与土豆田。' }),
  Object.freeze({ id: 'syndicate_hall', name: '辛迪加议事厅', desc: '圆桌刻着“自由而非王冠”，火把照亮暗流与盟约。' }),
  Object.freeze({ id: 'new_lmanberg_ruins', name: '旧城废墟', desc: '断壁与霜雾记录着每一次背叛、誓言与清算的代价。' }),
  Object.freeze({ id: 'community_house', name: '公共屋十字路口', desc: '各派试探与传闻交汇处，一句话就能改变站队。' }),
  Object.freeze({ id: 'watchtower_ridge', name: '雪岭瞭望台', desc: '俯瞰整片北境与王城烟柱，适合静观大势落子。' }),
]);

export const DSMP_NPCS = Object.freeze({
  techno: Object.freeze({ name: 'Technoblade', role: '退休战士/无政府主义者', location: 'snow_cabin', trust: 65, affinity: 60, mood: '冷静克制' }),
  philza: Object.freeze({ name: 'Philza', role: '守炉盟友/老友', location: 'snow_cabin', trust: 78, affinity: 75, mood: '沉稳' }),
  tommy: Object.freeze({ name: 'Tommy', role: '流亡少年/旧日同行', location: 'community_house', trust: 42, affinity: 48, mood: '急躁' }),
  ranboo: Object.freeze({ name: 'Ranboo', role: '摇摆信使/双面记忆', location: 'syndicate_hall', trust: 55, affinity: 52, mood: '不安' }),
  dream: Object.freeze({ name: 'Dream', role: '暗处操盘手', location: 'new_lmanberg_ruins', trust: 25, affinity: 20, mood: '冷峻' }),
});

export const DSMP_PHASES = Object.freeze([
  Object.freeze({
    id: 'phase_exile', label: '阶段 1 · 雪屋隐退与筹备',
    goal: '在退休日常与外部试探之间守住底线，决定是否重拾武器与旧盟约。',
  }),
  Object.freeze({
    id: 'phase_conflict', label: '阶段 2 · 辛迪加与旧城冲突',
    goal: '多方试图借你重建新政权或清算旧账；如何在坚持原则同时护住盟友？',
  }),
  Object.freeze({
    id: 'phase_legacy', label: '阶段 3 · 清算、自由与遗产',
    goal: '终局落子：粉碎王权枷锁、留下足以延续的自由契约与告别。',
  }),
]);

export const DSMP_LOREBOOK = Object.freeze([
  Object.freeze({
    id: 'dsmp_syndicate', keys: ['辛迪加', 'syndicate', '圆桌', '王冠', '自由'],
    content: '辛迪加不是新政府，而是防止任何人垄断权力的互助同盟——成员各有代号与退路。',
  }),
  Object.freeze({
    id: 'dsmp_voices', keys: ['声音', '低语', '血', '冷笑', '喧嚣'],
    content: 'Techno 的“内心回声”冷峻又带黑色幽默：他从不轻易妥协原则，却极度护短自己认定的伙伴。',
  }),
  Object.freeze({
    id: 'dsmp_debt', keys: ['恩情', '人情', '欠', '誓言', '背叛'],
    content: '在 Technoblade 的准则里，受恩必偿、背叛必记账；这不是情绪冲动，而是对等契约。',
  }),
  Object.freeze({
    id: 'dsmp_snow', keys: ['雪屋', '土豆', '壁炉', '马棚', '退役'],
    content: '雪屋代表他亲手赢来的平静日常；每当外部把剑抵到门口，退隐就不再是逃避而是蓄势。',
  }),
]);

export function createDsmpRpState() {
  return Object.freeze({
    preset: 'dsmp_s2',
    phaseIndex: 0,
    phaseLabel: DSMP_PHASES[0].label,
    scene: 'snow_cabin',
    act: 2,
    slot: 'night',
    playerName: '同行者',
    companion: 'Technoblade',
    switches: Object.freeze({ retired_mode: true, syndicate_open: true, war_declared: false }),
    variables: Object.freeze({ trust: 65, tension: 32, coins: 40 }),
    inventory: Object.freeze(['猪灵旧披风', '附魔金苹果', '未拆封的圆桌密信']),
    quests: Object.freeze([
      Object.freeze({ id: 'q_dsmp_1', title: '核查雪屋外的未知马蹄印与密信', status: 'active' }),
      Object.freeze({ id: 'q_dsmp_2', title: '决定是否召开辛迪加紧急圆桌', status: 'active' }),
    ]),
    relationships: Object.freeze(Object.fromEntries(
      Object.entries(DSMP_NPCS).map(([k, v]) => [k, { ...v }]),
    )),
    lorebook: DSMP_LOREBOOK,
    promises: Object.freeze(['守住北境雪屋不被新王城染指']),
    memories: Object.freeze(['第二季序幕：暴风雪夜，雪屋门廊上多了一封没有署名的圆桌密信。']),
    history: Object.freeze([
      Object.freeze({ role: 'narrator', speaker: 'Technoblade', mode: 'preset_opening', scene: 'snow_cabin', turn: 1,
        content: '壁炉柴火噼啪作响，Technoblade 披着沾雪的红斗篷把门栓扣上，头也不回地递来一盏热茶：\n'
          + '“我明明已经退休种土豆了，可门口又来了带着王冠印记的信使。”他轻笑一声，眼神却冷了下来：\n'
          + '“说说看——你是来陪我喝茶守炉的，还是打算叫我重新把剑拔出来？”',
        choices: [
          { label: '先拆密信看清是谁在试探底线', action: '拆开圆桌密信查清来人与意图', delta: { trust: 5, tension: 8 } },
          { label: '先去叫 Philza 来一起权衡利弊', action: '敲响雪屋隔壁提醒 Philza 一同参谋', delta: { trust: 8, tension: -2 } },
          { label: '直接走向雪岭瞭望台观察来兵', action: '踏入风雪登上雪岭瞭望台俯瞰动向', delta: { tension: 12 } },
        ],
      }),
    ]),
    turn: 1,
  });
}

export function createDsmpSimNodes() {
  return {
    title: 'DSMP 第二季 · 辛迪加与王权博弈沙盘',
    nodes: [
      { id: 'inst_syndicate', kind: 'institution', label: '辛迪加互助同盟', pressure: 38, leverage: 82,
        summary: '反对任何单一王权垄断，坚持个体自治与互助退路。', deontic: ['forbid:称王统治', 'obliged:护卫盟友'] },
      { id: 'inst_new_council', kind: 'institution', label: '新秩序议会', pressure: 56, leverage: 74,
        summary: '打着重建与安宁旗号收权，实则在暗中监控旧日反抗者。', deontic: ['obliged:登记武装', 'forbid:私藏密信'] },
      { id: 'act_techno', kind: 'actor', label: 'Technoblade', pressure: 44, leverage: 92,
        summary: '渴望平静退休却绝不允许他人践踏原则与盟友。', tags: ['自由', '契约'] },
      { id: 'act_philza', kind: 'actor', label: 'Philza', pressure: 32, leverage: 70,
        summary: '看清全局的老友，负责稳住退路与底线判断。', tags: ['守炉', '参谋'] },
      { id: 'act_dream', kind: 'actor', label: 'Dream', pressure: 62, leverage: 78,
        summary: '把所有人当棋子，不断用旧账与恐惧撬动局势。', tags: ['操盘', '旧账'] },
      { id: 'ev_letter', kind: 'event', label: '雪屋匿名密信', pressure: 60, leverage: 65,
        summary: '信中透露议会正在清点北境武器，随时可能突袭雪屋。', tags: ['密信', '危机'] },
    ],
    edges: [
      { id: 'de1', from: 'inst_new_council', to: 'ev_letter', kind: 'initiates', weight: 12, label: '暗中试探清点' },
      { id: 'de2', from: 'ev_letter', to: 'act_techno', kind: 'tensions', weight: 14, label: '逼迫重拾武器' },
      { id: 'de3', from: 'act_philza', to: 'act_techno', kind: 'supports', weight: 10, label: '守住雪屋后路' },
      { id: 'de4', from: 'act_dream', to: 'inst_new_council', kind: 'tensions', weight: 11, label: '借刀制造分裂' },
      { id: 'de5', from: 'inst_syndicate', to: 'inst_new_council', kind: 'tensions', weight: 13, label: '反王权对峙' },
    ],
  };
}
