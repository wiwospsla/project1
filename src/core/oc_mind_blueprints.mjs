// src/core/oc_mind_blueprints.mjs - Deep initial OC/Group/Event propagator graphs for P1 RP.
// Zero external dependencies, <= 140 cols, no raw newline split, immutable snapshots.

export function createDefaultOcGraph(preset = 'dsmp_s2') {
  if (preset === 'windblume') return createWindblumeOcGraph();
  return createDsmpOcGraph();
}

function createDsmpOcGraph() {
  return {
    preset: 'dsmp_s2',
    tick: 0,
    nodes: [
      {
        id: 'techno', kind: 'oc', label: 'Technoblade', role: '隐退战士 / 自治契约派',
        x: 220, y: 230,
        metrics: { pressure: 36, cohesion: 68, exposure: 28, resolve: 88 },
        values: { autonomy: 94, pact: 90, order: 24, loyalty: 74, selfProtect: 66 },
        defense: '冷幽默降温 + 切断无效解释，被逼到红线则先发制人',
        biography: [
          { t: -12, event: '反王权战役后隐退北境雪屋', scar: '不信任何“为了大局”的口头恩赐' },
          { t: -5, event: '旧盟友以救命之恩反复索求服从', scar: '对模糊债权极度警惕，只认明码对等偿还' },
        ],
        beliefs: {
          knows: ['雪屋门外出现无署名密信', 'Dream 的恩情账本不是免费善意'],
          suspects: ['密信可能是试探雪屋防御的诱饵'],
          blindSpot: '低估了自己长期沉默对 Philza 与同伴造成的疏离感',
        },
        weakness: '过度防备，难以主动承认自己在乎同伴安危',
        moralNeed: '不放弃原则的前提下，向可信同伴托付真实代价',
      },
      {
        id: 'philza', kind: 'oc', label: 'Philza', role: '北境守望 / 止损导师',
        x: 490, y: 120,
        metrics: { pressure: 30, cohesion: 76, exposure: 22, resolve: 82 },
        values: { autonomy: 72, pact: 80, order: 58, loyalty: 92, selfProtect: 44 },
        defense: '克制托底 + 事后排查，很少在爆发前正面拦阻',
        biography: [
          { t: -18, event: '数次见证少年阵营在情绪高压下失控崩裂', scar: '偏好冷静止损，厌恶无准备的硬碰硬' },
        ],
        beliefs: {
          knows: ['雪岭瞭望台近期出现异常火光', '外部势力正借旧账试探 Techno'],
          suspects: ['有人在刻意挑拨雪屋与年轻派互不信任'],
          blindSpot: '低估了 Tommy 与 Ranboo 在恐慌下的冲动速度',
        },
        weakness: '总想等局面明朗再开口，错过爆发前坦诚沟通的窗口',
        moralNeed: '在原则分歧时正面指出风险，而不只是事后收尾',
      },
      {
        id: 'tommy', kind: 'oc', label: 'Tommy', role: '前线少年 / 直觉义气派',
        x: 490, y: 350,
        metrics: { pressure: 62, cohesion: 42, exposure: 64, resolve: 65 },
        values: { autonomy: 64, pact: 52, order: 30, loyalty: 86, selfProtect: 38 },
        defense: '提高嗓门、先下结论逼对方表态，掩盖被抛弃的恐惧',
        biography: [
          { t: -9, event: '流放与反复背叛让他把犹豫读成站队敌对', scar: '必须立刻听到明确承诺才觉得安全' },
        ],
        beliefs: {
          knows: ['旧城废墟传出即将清算的谣言'],
          suspects: ['Techno 的沉默意味着打算抛下自己'],
          blindSpot: '看不出急着逼表态反而帮了幕后挑拨者',
        },
        weakness: '把防卫性试探等同于背叛',
        moralNeed: '学会区分“讲原则的同伴”与“真正操控自己的敌人”',
      },
      {
        id: 'ranboo', kind: 'oc', label: 'Ranboo', role: '夹缝记录者 / 自我保全派',
        x: 760, y: 240,
        metrics: { pressure: 54, cohesion: 50, exposure: 48, resolve: 52 },
        values: { autonomy: 48, pact: 72, order: 60, loyalty: 80, selfProtect: 74 },
        defense: '写备忘录、两边安抚拖延，避免做出伤人选边',
        biography: [
          { t: -6, event: '记忆断层导致误信他人转述的自己行为', scar: '强烈自责，依赖纸笔证据求稳' },
        ],
        beliefs: {
          knows: ['纸笔日志里出现一段对不上时间的缺页'],
          suspects: ['自己可能无意中泄露过雪屋线索'],
          blindSpot: '越想讨好双方避免伤害，越容易被两边同时利用',
        },
        weakness: '害怕伤人而反复摇摆',
        moralNeed: '建立不靠讨好各方也能守住底线的个人立场',
      },
      {
        id: 'grp_syndicate', kind: 'group', label: '北境雪屋同盟', role: '群体 · 非正式自治网',
        x: 220, y: 410,
        metrics: { pressure: 38, cohesion: 64, exposure: 34, resolve: 74 },
        values: { autonomy: 92, pact: 86, order: 20, loyalty: 78, selfProtect: 60 },
        defense: '一旦察觉信息不对称，立即收紧对外口风转为沉默戒备',
        biography: [{ t: -10, event: '无成文律法，全靠成员自觉守密与互信运转', scar: '高度脆弱于连锁猜忌' }],
        beliefs: { knows: ['成员各有隐瞒'], suspects: ['外部正在买通情报口'], blindSpot: '把防御沉默误读为内部背叛' },
        weakness: '缺少公开复核机制', moralNeed: '用透明小代价代替猜忌',
      },
      {
        id: 'grp_council', kind: 'group', label: '新议会与旧账方', role: '群体 · 正式制度压力',
        x: 780, y: 410,
        metrics: { pressure: 58, cohesion: 52, exposure: 55, resolve: 70 },
        values: { autonomy: 25, pact: 48, order: 88, loyalty: 54, selfProtect: 72 },
        defense: '借程序与道德债权施压，将反抗者贴上危险标签',
        biography: [{ t: -8, event: '战后重建急需稳定表象与合法性', scar: '宁愿压住声音也不愿暴露自身裂缝' }],
        beliefs: { knows: ['雪屋有武装余威'], suspects: ['北境正在重组反制'], blindSpot: '低估强制施压制造的反噬' },
        weakness: '过度依赖控制与报表', moralNeed: '正视真实摩擦而非封口',
      },
      {
        id: 'evt_letter', kind: 'event', label: '无署名密信抵门', role: '事件 · 触发源',
        x: 220, y: 90,
        metrics: { pressure: 70, cohesion: 40, exposure: 58, resolve: 75 },
        values: { autonomy: 50, pact: 50, order: 50, loyalty: 50, selfProtect: 50 },
        defense: '—',
        biography: [{ t: 0, event: '蜡封有微小缺口，字迹刻意模仿旧盟友求援', scar: '同时引爆信任试探与旧账联想' }],
        beliefs: { knows: ['信件已落到雪屋门槛'], suspects: [], blindSpot: '发信真实意图尚待核验' },
        weakness: '信息残缺', moralNeed: '需要经多方核对而非情绪反应',
      },
    ],
    edges: [
      { id: 'e1', from: 'evt_letter', to: 'techno', kind: 'suspicion', channel: '密信', delay: 0, weight: 0.72,
        process: '看到仿旧友字迹与缺口蜡封 → 立刻激活“恩情债权警惕”' },
      { id: 'e2', from: 'techno', to: 'philza', kind: 'trust', channel: '当面', delay: 1, weight: 0.65,
        process: '低声交换可疑细节 → 共同压住冲动但未挑明情绪担心' },
      { id: 'e3', from: 'techno', to: 'tommy', kind: 'conceal', channel: '沉默', delay: 1, weight: 0.78,
        process: '冷幽默敷衍不交底牌 → 被 Tommy 读成“打算抛下我”' },
      { id: 'e4', from: 'tommy', to: 'grp_syndicate', kind: 'conflict', channel: '传闻', delay: 1, weight: 0.68,
        process: '公开质疑雪屋立场 → 放大松散同盟内部猜忌' },
      { id: 'e5', from: 'ranboo', to: 'grp_council', kind: 'debt', channel: '制度', delay: 2, weight: 0.56,
        process: '试图两边安抚保全和平 → 意外给议会方留下可乘之隙' },
      { id: 'e6', from: 'grp_council', to: 'evt_letter', kind: 'constrain', channel: '制度', delay: 1, weight: 0.60,
        process: '旧账舆论持续升温 → 逼迫幕后试探进一步加码' },
      { id: 'e7', from: 'philza', to: 'ranboo', kind: 'trust', channel: '密信', delay: 1, weight: 0.52,
        process: '核对异常日志时间线 → 缓解自责但也增加暴露焦虑' },
      { id: 'e8', from: 'grp_syndicate', to: 'techno', kind: 'constrain', channel: '默契', delay: 1, weight: 0.62,
        process: '同盟成员观望风向 → 迫使 Techno 在隐退与担责间摊牌' },
    ],
  };
}

function createWindblumeOcGraph() {
  return {
    preset: 'windblume',
    tick: 0,
    nodes: [
      {
        id: 'jean', kind: 'oc', label: '琴', role: '骑士团代理团长 · 义务派',
        x: 240, y: 210,
        metrics: { pressure: 52, cohesion: 68, exposure: 44, resolve: 84 },
        values: { autonomy: 38, pact: 86, order: 94, loyalty: 88, selfProtect: 32 },
        defense: '靠程序和加倍加班扛责，回避公开表达个人愧疚',
        biography: [{ t: -12, event: '去年因夜巡危机错失旧约', scar: '用完美表象掩护失约内疚' }],
        beliefs: {
          knows: ['商贸行会不满临时戒严'],
          suspects: ['无名诗签只是普通情书'],
          blindSpot: '低估了酒馆与花市非正式互助网的真实信用',
        },
        weakness: '不敢在规则外承担脆弱', moralNeed: '用透明代价换取真实信任',
      },
      {
        id: 'diluc', kind: 'oc', label: '迪卢克', role: '酒馆主理 · 价值重估派',
        x: 520, y: 120,
        metrics: { pressure: 46, cohesion: 54, exposure: 40, resolve: 86 },
        values: { autonomy: 88, pact: 74, order: 42, loyalty: 66, selfProtect: 56 },
        defense: '冷硬退出施压，独自包揽暗线调查',
        biography: [{ t: -14, event: '对骑士团掩盖真相彻底失望', scar: '不信公文，只信酒馆二楼一手情报' }],
        beliefs: {
          knows: ['二楼有换班骑士抱怨戒严'],
          suspects: ['琴被旧约绑架不敢公开'],
          blindSpot: '强势施压会推高普通市民焦虑',
        },
        weakness: '过度不信任体制合作', moralNeed: '学会辨别可共同承担代价的盟友',
      },
      {
        id: 'venti', kind: 'oc', label: '温迪', role: '吟游诗人 · 复调旁观派',
        x: 520, y: 340,
        metrics: { pressure: 24, cohesion: 72, exposure: 30, resolve: 78 },
        values: { autonomy: 96, pact: 62, order: 18, loyalty: 70, selfProtect: 50 },
        defense: '用玩笑和民谣留白把摊牌权推回凡人手里',
        biography: [{ t: -20, event: '见证过太多次强制统一叙事的悲剧', scar: '坚信真相必须由当事人自己选' }],
        beliefs: {
          knows: ['旧约背后两方各有苦衷'],
          suspects: ['今晚风停前会迎来摊牌'],
          blindSpot: '放任谣言扩散可能超出预期边界',
        },
        weakness: '回避直接承担节点后果', moralNeed: '在关键处站出来兜底',
      },
      {
        id: 'grp_guild', kind: 'group', label: '商贸行会与街坊', role: '群体 · 民间信用网',
        x: 780, y: 240,
        metrics: { pressure: 56, cohesion: 64, exposure: 48, resolve: 62 },
        values: { autonomy: 76, pact: 80, order: 44, loyalty: 70, selfProtect: 80 },
        defense: '无发声渠道时转向沉默退出与地下互助',
        biography: [{ t: -6, event: '节庆摊位临时加税引发反弹', scar: '最怕一刀切戒严' }],
        beliefs: { knows: ['公文说为了安全'], suspects: ['上层在掩盖内部裂缝'], blindSpot: '不了解真正风险规模' },
        weakness: '缺乏集体协商机制', moralNeed: '获得可信发声窗口',
      },
    ],
    edges: [
      { id: 'w1', from: 'jean', to: 'grp_guild', kind: 'constrain', channel: '制度', delay: 1, weight: 0.72,
        process: '颁布临时戒严与摊位限制 → 行会怨气与退出倾向同步上升' },
      { id: 'w2', from: 'diluc', to: 'jean', kind: 'conflict', channel: '传闻', delay: 1, weight: 0.68,
        process: '公开质疑官僚遮掩 → 直击琴的公信软肋' },
      { id: 'w3', from: 'venti', to: 'diluc', kind: 'trust', channel: '当面', delay: 1, weight: 0.48,
        process: '半首未完成民谣点拨线索 → 留出第三方回旋余地' },
      { id: 'w4', from: 'venti', to: 'grp_guild', kind: 'conceal', channel: '传闻', delay: 1, weight: 0.55,
        process: '不点破姓名的风花谣言 → 加速猜疑也逼出发声' },
    ],
  };
}
