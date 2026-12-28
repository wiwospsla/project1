// src/core/rp_action_parser.mjs - Preset-aware offline free-action recognition for P1 RP.
// Distinguishes explicit intents from negations, hypotheticals, hearsay, and homonyms across Windblume & DSMP presets.
// Zero external dependencies, pure (no clock / randomness / IO), line width <= 140.
import { DSMP_LOCATIONS } from './presets.mjs';

const HYPOTHETICAL_RE = new RegExp(
  '(?:如果|假如|要是|倘若|万一|假设|设想|比方说|打比方|要不要|是否|是不是|能不能|可不可以|'
  + '或许|也许|可能|大概|没准|本来想|原本想|差点|险些|梦里|梦见|幻想|想象|听说|据说|有人说|'
  + '会怎样|怎么样|好不好|行不行)|(?:吗|呢|？|\\?)$',
);

const CLAUSE_NEG_PREFIX_RE = /^(?:我|他|她|咱|我们)?(?:才)?(?:不|没|没有|别|不要|勿|拒绝|取消|放弃|不必|不用|无意|懒得|绝不|才不)/;

const LOCAL_NEG_RE = /(?:不|没|没有|别|不要|勿|未|尚未|还没|拒绝|取消|放弃|不必|不用|无意|懒得|绝不|才不)$/;

const MOVE_VERB_RE = new RegExp(
  '(?:去|前往|前去|来到|走进|走去|走向|走上|走回|回到|返回|回|赶往|奔向|踏入|踏上|登上|爬上|到达|抵达|'
  + '移步|转去|转入|步入|行至|迈向|出发去|动身去|溜进|进入|跑去|飞奔向|冲向|到|往|推开)'
  + '(?:一趟|趟|一下|下|那边的|那座|那家|那个|这边的)?$',
);

const SPEAK_VERB_RE = new RegExp(
  '(?:找|问|对|向|跟|和|与|告诉|拜托|请教|约|见|叫|提醒|联系|试探|质问|感谢|安慰|拉住|靠近|看向|'
  + '递给|交给|回复|回应|聊聊|谈谈|询问|请求|邀请|招呼|打听|协同|陪|跟随|跟着|去找|去问|去见|来找|顺便找)'
  + '(?:一下|一趟|下)?\\s*$',
);

const HEARSAY_NPC_PREFIX_RE = /(?:听说|据说|传闻|想起|记得|梦到|梦见|关于|提到|提起|讨论|议论)[\s\u4e00-\u9fa5]{0,4}$/;

const WINDBLUME_LOC_RULES = [
  { id: 'floral_whisper', aliases: ['花语花店', '花店'] },
  { id: 'angels_share', aliases: ['天使的馈赠', '酒馆'] },
  { id: 'favonius_plaza', aliases: ['西风大教堂台阶', '西风大教堂', '大教堂', '教堂'] },
  { id: 'cider_lake_dock', aliases: ['果酒湖栈桥', '果酒湖', '栈桥', '湖边', '水边'] },
  { id: 'windblume_plaza', aliases: ['风花广场', '广场', '喷泉'] },
];

const DSMP_LOC_RULES = [
  { id: 'snow_cabin', aliases: ['北境雪屋', '雪屋', '小木屋'] },
  { id: 'syndicate_hall', aliases: ['辛迪加议事厅', '议事厅', '圆桌大厅'] },
  { id: 'new_lmanberg_ruins', aliases: ['旧城废墟', '新曼伯格废墟', '废墟', '旧城'] },
  { id: 'community_house', aliases: ['公共屋十字路口', '公共屋', '十字路口'] },
  { id: 'watchtower_ridge', aliases: ['雪岭瞭望台', '瞭望台', '雪岭'] },
];

const JEAN_HOMONYM_RE = /(?:弹琴|钢琴|竖琴|古琴|风琴|提琴|口琴|琴声|琴音|琴弦|琴键|琴谱|抚琴|奏琴|听琴|拉琴|琴艺)/g;
const DREAM_HOMONYM_RE = /(?:(?:^|[^a-zA-Z])(?:a|my|the|pipe|in\s+a|had\s+a)\s+dream(?![a-zA-Z])|daydream)/gi;

const WINDBLUME_NPC_RULES = [
  { id: 'venti', aliases: ['温迪'] },
  { id: 'amber', aliases: ['安柏'] },
  { id: 'flora', aliases: ['芙萝拉', '花店老板'] },
  { id: 'jean', aliases: ['西风代理团长', '代理团长', '琴团长', '琴'], sanitize: (s) => s.replace(JEAN_HOMONYM_RE, '  ') },
  { id: 'diluc', aliases: ['迪卢克老爷', '迪卢克', '酒馆老板'] },
];

const DSMP_NPC_RULES = [
  { id: 'techno', patterns: [/(?<![a-zA-Z])techno(?:blade)?(?![a-zA-Z])/i] },
  { id: 'philza', patterns: [/(?<![a-zA-Z])phil(?:za)?(?![a-zA-Z])/i] },
  { id: 'tommy', patterns: [/(?<![a-zA-Z])tommy(?:innit)?(?![a-zA-Z])/i] },
  { id: 'ranboo', patterns: [/(?<![a-zA-Z])ranboo(?![a-zA-Z])/i] },
  {
    id: 'dream',
    patterns: [/(?<![a-zA-Z])dream(?![a-zA-Z])/i],
    sanitize: (s) => s.replace(DREAM_HOMONYM_RE, ' '),
    requireExplicitCaseOrVerb: true,
  },
];

export function detectRpPreset(stateOrOpts = null) {
  if (!stateOrOpts || typeof stateOrOpts !== 'object') return 'windblume';
  if (stateOrOpts.preset === 'dsmp_s2') return 'dsmp_s2';
  if (stateOrOpts.preset === 'windblume') return 'windblume';
  if (DSMP_LOCATIONS.some((l) => l.id === stateOrOpts.scene)) return 'dsmp_s2';
  if (stateOrOpts.relationships && Object.prototype.hasOwnProperty.call(stateOrOpts.relationships, 'techno')) {
    return 'dsmp_s2';
  }
  return 'windblume';
}

function splitClauses(raw) {
  // Keep question and conditional scope across commas. A new sentence can commit a separate action.
  const sentences = String(raw || '').split(/(?<=[。！？；\n.!?;])/);
  const parts = sentences.flatMap(sentence => {
    const s = sentence.trim();
    if (/[?？]$/.test(s) || /^(?:如果|假如|要是|倘若|万一|假设)/.test(s)) return [];
    return s.replace(/[。！；.!;]+$/, '').split(/[，,、]+/);
  });
  const out = [];
  for (const part of parts) {
    const sub = part.trim();
    if (!sub) continue;
    const segments = sub.split(/(?=但是|不过|而是|改去|不如去|不如找|反而|还是去|还是找)/);
    for (const seg of segments) {
      const cleaned = seg.replace(/^(?:但是|不过|而是|但)\s*/, '').trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function isClauseNonCommittal(clause) {
  if (!clause) return true;
  if (HYPOTHETICAL_RE.test(clause)) return true;
  if (CLAUSE_NEG_PREFIX_RE.test(clause)) {
    // Allow positive action later in the same clause only if split already occurred; otherwise reject clause.
    return true;
  }
  return false;
}

function hasLocalNegation(text, idx) {
  const prefix = text.slice(Math.max(0, idx - 8), idx);
  return LOCAL_NEG_RE.test(prefix);
}

function matchExplicitMove(clause, locRules) {
  for (const rule of locRules) {
    for (const alias of rule.aliases) {
      let start = 0;
      while (start < clause.length) {
        const idx = clause.indexOf(alias, start);
        if (idx === -1) break;
        const before = clause.slice(0, idx);
        const isStandalone = clause === alias;
        if (isStandalone) return rule.id;
        if (MOVE_VERB_RE.test(before) && !hasLocalNegation(before, before.length)) {
          // Check negation right before the movement verb itself.
          const verbMatch = before.match(MOVE_VERB_RE);
          const verbIdx = verbMatch ? before.length - verbMatch[0].length : idx;
          if (!hasLocalNegation(before, verbIdx)) return rule.id;
        }
        start = idx + alias.length;
      }
    }
  }
  return null;
}

function findNpcMatchInClause(clause, rule) {
  const work = rule.sanitize ? rule.sanitize(clause) : clause;
  if (rule.aliases) {
    for (const alias of rule.aliases) {
      const idx = work.indexOf(alias);
      if (idx !== -1) return { idx, len: alias.length, work, matched: alias };
    }
    return null;
  }
  for (const re of rule.patterns || []) {
    const m = re.exec(work);
    if (m) return { idx: m.index, len: m[0].length, work, matched: m[0] };
  }
  return null;
}

function matchExplicitSpeak(clause, npcRules) {
  for (const rule of npcRules) {
    const hit = findNpcMatchInClause(clause, rule);
    if (!hit) continue;
    const { idx, len, work, matched } = hit;
    const before = work.slice(0, idx);
    const after = work.slice(idx + len);
    if (HEARSAY_NPC_PREFIX_RE.test(before)) continue;
    if (hasLocalNegation(work, idx)) continue;
    const verbMatch = before.match(SPEAK_VERB_RE);
    if (verbMatch) {
      const verbIdx = before.length - verbMatch[0].length;
      if (!hasLocalNegation(before, verbIdx)) return rule.id;
    }
    if (rule.requireExplicitCaseOrVerb) {
      const isCapitalized = matched[0] === 'D';
      const hasSubjectVerb = /^(?:说|问|聊|谈|笑|答|道|点头|摇头|递|接|：|:)/.test(after.trim());
      if (!isCapitalized && !hasSubjectVerb) continue;
    }
    const isDirectAddress = idx === 0 && (/^(?:说|问|聊|谈|：|:|$)/.test(after.trim()) || after.length === 0);
    const isSubjectVerb = /^(?:说|问|聊|谈|笑|答|道|递|接|走过来)/.test(after.trim());
    if (isDirectAddress || isSubjectVerb) return rule.id;
  }
  return null;
}

function matchItemGain(clause, preset) {
  const rules = preset === 'dsmp_s2'
    ? [
      { item: '圆桌密信抄本', re: /(捡|收下|获得|拿走|接过|抄录|拿到)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:圆桌密信|密信|信件)/ },
      { item: '附魔金苹果', re: /(捡|收下|获得|拿走|接过|拿到|带上)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:附魔金苹果|金苹果)/ },
      { item: '北境烤土豆', re: /(捡|收下|获得|拿走|接过|拿到|挖出|烤好|带上)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:烤土豆|土豆)/ },
    ]
    : [
      { item: '风车菊花束', re: /(摘|捡|收下|获得|买|拿走|接过|捧起|购买|购入)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:风车菊|花束|一束花|鲜花|这束花|那束花)/ },
      { item: '蒲公英苹果酿', re: /(摘|捡|收下|获得|买|拿走|接过|点|购买|购入)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:蒲公英苹果酿|苹果酿|果酒|美酒|一杯酒|一瓶酒)/ },
      { item: '折好的诗签线索', re: /(捡|收下|获得|拿走|接过|拾起|拿到)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:无名诗签|诗签|信笺)/ },
      { item: '旧风车铜徽', re: /(捡|收下|获得|买|拿走|接过|拾起|拿到)[\u4e00-\u9fa5a-zA-Z0-9\s]{0,6}?(?:钥匙|徽章|铜徽|凭证|信物)/ },
    ];
  for (const r of rules) {
    const m = r.re.exec(clause);
    if (m && !hasLocalNegation(clause, m.index)) return r.item;
  }
  return null;
}

function matchQuestDone(clause, preset) {
  const rules = preset === 'dsmp_s2'
    ? [
      { id: 'q_dsmp_1', re: /(核查|核对|查清|拆开|检验)[\u4e00-\u9fa5]{0,8}?(?:密信|马蹄印|蜡封)/ },
      { id: 'q_dsmp_2', re: /(召开|开启|召集|决定召开)[\u4e00-\u9fa5]{0,6}?(?:圆桌|辛迪加会议|紧急圆桌)/ },
    ]
    : [
      { id: 'q_flower', re: /(送完|交出|送达|完成)[\u4e00-\u9fa5]{0,4}?(?:花束|风之花|送花|花)/ },
      { id: 'q_poem', re: /(破译|揭开|找到署名|拆开)[\u4e00-\u9fa5]{0,6}?(?:诗签|署名|印记)/ },
    ];
  for (const r of rules) {
    const m = r.re.exec(clause);
    if (m && !hasLocalNegation(clause, m.index)) return r.id;
  }
  return null;
}

function matchPromiseAdd(clause) {
  const re = /(答应|承诺|约定|一言为定|立约|晚上见|明早见|明天见)/;
  const m = re.exec(clause);
  if (!m || hasLocalNegation(clause, m.index)) return null;
  return clause.slice(0, 36);
}

export function parsePresetFreeActionSignals(action = '', stateOrOpts = null) {
  const raw = String(action || '').trim();
  const empty = { kind: 'open', moveTo: null, speakTo: null, itemGain: null, itemUse: null, questDone: null, promiseAdd: null };
  if (!raw) return empty;
  const preset = detectRpPreset(stateOrOpts);
  const locRules = preset === 'dsmp_s2' ? DSMP_LOC_RULES : WINDBLUME_LOC_RULES;
  const npcRules = preset === 'dsmp_s2' ? DSMP_NPC_RULES : WINDBLUME_NPC_RULES;
  let moveTo = null;
  let speakTo = null;
  let itemGain = null;
  let questDone = null;
  let promiseAdd = null;
  for (const clause of splitClauses(raw)) {
    if (isClauseNonCommittal(clause)) continue;
    moveTo = matchExplicitMove(clause, locRules) || moveTo;
    speakTo = matchExplicitSpeak(clause, npcRules) || speakTo;
    itemGain = matchItemGain(clause, preset) || itemGain;
    questDone = matchQuestDone(clause, preset) || questDone;
    promiseAdd = matchPromiseAdd(clause) || promiseAdd;
  }
  const kind = moveTo ? 'move' : (questDone ? 'quest' : (itemGain ? 'item' : 'free_rp'));
  return { kind, moveTo, speakTo, itemGain, itemUse: null, questDone, promiseAdd };
}
