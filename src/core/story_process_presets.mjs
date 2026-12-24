// src/core/story_process_presets.mjs - Domain Story Blueprints (Windblume & DSMP S2) + McKee/Truby/Egri mechanics.
// Pure zero-dependency ESM (no clock / randomness / IO, line width <= 140).

const freeze = (v) => Object.freeze(v);

export function createDsmpStoryProcessState() {
  return freeze({
    preset: 'dsmp_s2',
    syuzhetMode: 'dramatic_irony',
    structureMode: 'conflict',
    premise: '以契约与代价对抗虚伪秩序（+），越是隐瞒动机或依赖私力报复（-），雪屋与盟友越容易在试探中崩解。',
    sceneGap: freeze({
      expected: 'Technoblade 以为闭门雪屋、少谈旧事就能保住安宁与同盟。',
      actual: '无名密信与外部巡逻逼到门槛，沉默反而触发旧友猜测与新阵营试探。',
      escalation: '被迫在「继续隐匿独自扛」与「摊开底牌重立契约」之间加码抉择。',
    }),
    webOfOpposition: freeze([
      freeze({
        from: 'techno', to: 'dream',
        tension: '反强权自治 vs 控局秩序',
        pressurePoint: 'Dream 试图把旧恩情兑换成无限服从，直戳 Techno 最厌恶的被操控痛点。',
      }),
      freeze({
        from: 'techno', to: 'tommy',
        tension: '重契约护短 vs 情绪冲动求认同',
        pressurePoint: 'Tommy 把“是否站在自己这边”当唯一标尺，逼 Techno 在情义与原则间表态。',
      }),
      freeze({
        from: 'philza', to: 'ranboo',
        tension: '守护底线 vs 记不清的立场裂缝',
        pressurePoint: 'Ranboo 畏惧选边伤害任何人，反而在关键时刻成为信息外泄的盲区。',
      }),
    ]),
    fabula: freeze([
      freeze({ id: 'df1', tick: 0, fact: '北境雪屋外出现无署名密信，字迹模仿旧盟友求援。', public: false }),
      freeze({ id: 'df2', tick: 1, fact: '旧城废墟与雪岭瞭望台同时发现异常火光，但各方掌握的消息残缺不一。', public: true }),
      freeze({ id: 'df3', tick: 2, fact: 'Dream 留下的“恩情账本”暗藏随时讨债的道德筹码。', public: false }),
    ]),
    foreshadows: freeze([
      freeze({
        id: 'gun_letter', plant: '无署名密信边缘的蜡封缺口', target: '试探雪屋防御的真正幕后方',
        status: 'planted', payoffTick: null, evidence: '',
      }),
      freeze({
        id: 'gun_cloak', plant: '马棚旧铠甲与沾雪红斗篷', target: '隐退誓言被外部危机逼破的瞬间',
        status: 'planted', payoffTick: null, evidence: '',
      }),
    ]),
    gameMatrix: freeze({
      tensionFloor: 20,
      tensionCeiling: 92,
      irreversibleTags: freeze(['撕毁旧约', '当众立敌', '欠下死债', '披露辛迪加底牌']),
      moves: freeze([
        freeze({ id: 'mv_pact', label: '摊开底牌重立对等契约', cost: '暴露部分防线', reward: '换得真实同盟信任', lever: 'voice' }),
        freeze({ id: 'mv_delay', label: '冷处理密信暗中核查', cost: '局势张力持续累积', reward: '保住先手不被套话', lever: 'loyalty' }),
        freeze({ id: 'mv_strike', label: '先发制人拆穿幕后试探', cost: '彻底激化冲突不可逆', reward: '打断敌人控制节奏', lever: 'exit' }),
      ]),
    }),
    characters: freeze({
      techno: freeze({
        id: 'techno', name: 'Technoblade',
        philosophy: '个体自治 × 对等契约（绝不接受强权恩赐）',
        weakness: '过度防备与冷幽默伪装，不愿主动承认自己其实在乎盟友安危',
        moralNeed: '学会在不放弃原则的前提下，向可信同伴托付真实代价',
        belief: freeze(['恩情背后常藏控制条件', '靠自己硬扛比信任空口承诺更稳']),
        desire: '守住雪屋平静与真正对等的朋友',
        intention: '查清密信源头同时把损失压在可控范围内',
        blindSpot: '低估了自己沉默冷漠对 Philza 与同伴造成的疏离感',
        lever: 'exit',
      }),
      philza: freeze({
        id: 'philza', name: 'Philza',
        philosophy: '克制守护 × 经验止损',
        weakness: '习惯事后托底，有时错过了在爆发前直说担心的时机',
        moralNeed: '不只做稳重后盾，也在原则分歧时正面指出风险',
        belief: freeze(['外部势力正在借旧账逼 Techno 出山', '冷静排查胜过贸然出击']),
        desire: '护住北境家人，避免旧灾重演',
        intention: '暗中核对旧城火光与信使路线',
        blindSpot: '低估了 Tommy 与 Ranboo 在情绪高压下的突发举动',
        lever: 'loyalty',
      }),
      tommy: freeze({
        id: 'tommy', name: 'Tommy',
        philosophy: '直觉义气 × 害怕被孤立',
        weakness: '把试探当背叛，容易用大声争吵掩盖缺乏安全感',
        moralNeed: '分清“讲原则的同伴”与“真正在操控自己的敌人”',
        belief: freeze(['谁不立刻帮自己谁就是敌人', '先闹大动静才能被人听见']),
        desire: '证明自己不是可被随意抛弃的棋子',
        intention: '逼雪屋给出明确立场站队',
        blindSpot: '看不出自己急着表态反而帮了真正挑拨的人',
        lever: 'voice',
      }),
      ranboo: freeze({
        id: 'ranboo', name: 'Ranboo',
        philosophy: '反二元对立 × 自我记录保全',
        weakness: '害怕伤害任何一方而反复摇摆，记忆缺口带来强烈自责',
        moralNeed: '建立不靠讨好各方也能守住底线的个人立场',
        belief: freeze(['选边站队往往让大家都痛苦', '纸笔记录比模糊记忆更可靠']),
        desire: '在夹缝中保住朋友不被撕碎',
        intention: '用记录核对真相，避免无意间泄密',
        blindSpot: '不知道自己越想左右兼顾越容易被多方利用',
        lever: 'voice',
      }),
    }),
    institutions: freeze([
      freeze({
        id: 'inst_favor_debt',
        name: '恩情债 vs 对等契约',
        tension: 'Dream 用模糊的“救命之恩”制造无限债权；Techno 只认明码标价的对等偿还。',
        failureMode: '一旦接受不清不楚的帮衬，后续自主权会被整块抵押。',
      }),
      freeze({
        id: 'inst_syndicate_trust',
        name: '松散同盟的信任脆弱性',
        tension: '没有正式律令，全靠成员自觉守密与互信；一旦缺口出现容易连锁猜忌。',
        failureMode: '信息不对称会把防御性沉默误读为背叛。',
      }),
    ]),
    authorOverrides: freeze([]),
    storyGrid: freeze({
      genre: '群像政治悬疑（自治契约 × 信任撕裂）',
      controllingIdea: '唯有摊开真实代价、以对等契约替代模糊恩情与沉默硬扛（+），同盟才能挺过试探；猜忌与操控（-）终将摧毁庇护所。',
      valueAxis: freeze({ start: '防备隐匿 / 暗中试探（-）', end: '代价透明 / 对等互信（+）' }),
      foolscap: freeze({
        incitingIncident: '无署名密信抵门，旧城与雪岭同时传出异常信号。',
        progressiveComplications: '各方因认知盲区互相误判，沉默防卫反推高了张力。',
        crisis: '在「独自硬扛保持防备（保短期安全、失盟友）」与「向可信同伴摊牌重立契约（冒泄密风险、换真同盟）」间二选一。',
        climax: 'Technoblade 做出不可逆的站位与偿还抉择，打破恩情勒索。',
        resolution: '北境雪屋的关系格局依据是否真正走向对等互信落定新平衡。',
      }),
    }),
  });
}
