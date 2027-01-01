// src/core/story_process.mjs - Externalized Storytelling Process Engine for P1 RP.
// Brings the *craft of storytelling* out of the LLM black box onto an inspectable, steerable table:
//   1. Story Logic (Narrative Craft): Fabula (chronological facts) vs Syuzhet (reader order/POV),
//      Foreshadowing -> Payoff ledger (Chekhov's Gun), tension arc & dramatic irony detection.
//   2. Game Logic (Systemic MDA): explicit preconditions, payoff/cost matrix & irreversible consequences.
//   3. Character Logic (BDI + ToM): Belief (incl. blind spots/lies) / Desire / Intention per actor.
//   4. Philosophy & State-Realism Grounding: Kant (duty vs inclination), Nietzsche (values/ressentiment),
//      Weber (bureaucracy vs charisma), North (formal vs informal rules), Scott (legibility vs local reality),
//      Hirschman (Exit / Voice / Loyalty), Ostrom (commons governance), Olson (collective action friction).
// Pure zero-dependency ESM (no clock / randomness / IO, line width <= 140).

import { createHash } from 'node:crypto';
import {
  createBackboneRegistry,
  resolveBackbone,
  planBackbone,
  applyBackbone,
} from './backbone_contract.mjs';
import { createDsmpStoryProcessState } from './story_process_presets.mjs';
import { projectGameletEvents } from './gamelet_event_projection.mjs';
import { actorBinding } from './actor_identity.mjs';
import { mergeTimelineEntries } from './life.mjs';
export { createDsmpStoryProcessState };

export const STORY_PROCESS_MODULE_VERSION = '1.0.0';
export const STORY_PROVIDER_ID = 'studio.story';
const STORY_VALID_CAUSAL_KINDS = new Set(['causes', 'enables', 'contradicts', 'foreshadows', 'reveals', 'blocks']);
const STORY_VALID_FACTOR_KINDS = new Set(['structure', 'role', 'event', 'conflict', 'motif', 'arc']);
const STORY_VALID_VISIBILITY = new Set(['public', 'author', 'restricted']);
const STORY_MAX_FACTS = 64;
const STORY_MAX_LINKS = 128;
const STORY_MAX_FACTORS = 64;
const STORY_MAX_HISTORY = 24;

const CLEAN_VIEWS = new Set(['chronological', 'mystery', 'dramatic_irony', 'rashomon']);
const VALID_STRUCTURE_MODES = new Set(['conflict', 'kishotenketsu']);
const VALID_LEVERS = new Set(['exit', 'voice', 'loyalty']);
const MAX_ITEMS = 32;

const freeze = (v) => Object.freeze(v);
const normText = (s, max = 140) => String(s ?? '').trim().slice(0, max);
const cloneData = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const stableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const storyDigest = (v) => createHash('sha256').update(stableJson(v)).digest('hex').slice(0, 16);
const cleanId = (raw, fallback) => {
  const s = String(raw ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
  return s || fallback;
};

// Default grounded storytelling blueprint matching Mondstadt Windblume's actual world.
export function createStoryProcessState(preset = 'windblume') {
  if (preset === 'dsmp_s2') return createDsmpStoryProcessState();
  return freeze({
    preset: 'windblume',
    syuzhetMode: 'dramatic_irony',
    structureMode: 'conflict',
    premise: '唯有承认制度盲区与旧约代价（+），才能重建持久互信；靠强制掩盖（-）只会招致沉默退出。',
    sceneGap: freeze({
      expected: '琴以为发布临时戒严就能稳住秩序、把旧约压进档案。',
      actual: '行会反弹与民谣暗涌同步升温，官方告示反而暴露了信任裂缝。',
      escalation: '被迫在「强硬维稳」与「透明摊牌」之间升级动作并承担不可逆代价。',
    }),
    webOfOpposition: freeze([
      freeze({
        from: 'jean', to: 'diluc',
        tension: '正式律令秩序 vs 民间自由与实效',
        pressurePoint: '迪卢克质疑官僚遮掩，直击琴最怕失职与丧失公信的软肋。',
      }),
      freeze({
        from: 'venti', to: 'jean',
        tension: '复调真相与发声 vs 统一叙事可控',
        pressurePoint: '温迪不肯交出底牌，逼琴放弃“替所有人做决定”的习惯。',
      }),
      freeze({
        from: 'flora', to: 'diluc',
        tension: '街坊信用互助 vs 强势对抗施压',
        pressurePoint: '芙萝拉提醒硬碰硬会让普通花贩夹在中间承担真实损失。',
      }),
    ]),
    fabula: freeze([
      freeze({ id: 'f1', tick: 0, fact: '去年风花节某位骑士因夜巡冲突未赴旧约，留下无名诗签与铜徽记号。', public: false }),
      freeze({ id: 'f2', tick: 1, fact: '今夜风花节摊位税收争议升级，商贸行会不满临时夜巡戒严动议。', public: true }),
      freeze({ id: 'f3', tick: 2, fact: '温迪把旧约真相编入半首未完成的民谣，故意不点破主角姓名。', public: false }),
    ]),
    foreshadows: freeze([
      freeze({
        id: 'gun_poem', plant: '无名诗签背面的旧风车刻痕', target: '旧约违背者的真实身份与苦衷',
        status: 'planted', payoffTick: null, evidence: '',
      }),
      freeze({
        id: 'gun_flower', plant: '芙萝拉留给守约者的最后一束风之花', target: '街坊信用网在戒严夜的掩护作用',
        status: 'planted', payoffTick: null, evidence: '',
      }),
      freeze({
        id: 'gun_tavern', plant: '天使的馈赠二楼换班骑士私谈', target: '正式律令与酒馆潜规则之间的裂缝',
        status: 'planted', payoffTick: null, evidence: '',
      }),
    ]),
    gameMatrix: freeze({
      tensionFloor: 15,
      tensionCeiling: 85,
      irreversibleTags: freeze(['公开违约', '扣押货物', '当众揭短', '结盟立誓']),
      moves: freeze([
        freeze({ id: 'mv_enforce', label: '依法执行戒严（韦伯官僚理性）', cost: '商贸行会怨气上升', reward: '短期治安稳固', lever: 'loyalty' }),
        freeze({ id: 'mv_bargain', label: '暗中协调税收豁免（诺思潜规则）', cost: '法理公正受损', reward: '缓解爆发并换取情报', lever: 'voice' }),
        freeze({ id: 'mv_expose', label: '公开诗签真相（康德义务vs后果）', cost: '关系破裂不可逆', reward: '彻底清算旧账获得公信', lever: 'exit' }),
      ]),
    }),
    characters: freeze({
      jean: freeze({
        id: 'jean', name: '琴',
        philosophy: '康德式义务伦理（秩序与承诺本身是目的）× 韦伯科层责任',
        weakness: '过度依赖正式程序，不敢在规则之外承担个人情绪与失约愧疚',
        moralNeed: '从“替全城守住完美表象”转向“敢于公开脆弱与真实代价”',
        belief: freeze(['夜巡戒严能防骚乱', '行会抗议只是短期利益摩擦', '误以为无名诗签只是普通情书']),
        desire: '零伤亡守住风花节秩序并维系骑士团公信',
        intention: '压住冲突同时暗中核查旧约记录',
        blindSpot: '低估了底层摊贩与酒馆的非正式互助网络（斯科特「清晰度盲区」）',
        lever: 'loyalty',
      }),
      diluc: freeze({
        id: 'diluc', name: '迪卢克',
        philosophy: '尼采式价值重估（不信空洞体制）× 赫希曼退出威胁',
        weakness: '过度不信任体制与合作，习惯用冷硬施压独自扛责',
        moralNeed: '学会辨别何时需要与愿意认错的体制派结盟，而非只做外部质疑者',
        belief: freeze(['官方戒严往往掩盖无能', '酒馆二楼情报比公文更真实', '怀疑琴被旧约绑架']),
        desire: '逼骑士团正视真正风险，同时护住民间交易自由',
        intention: '用行会施压换取暗线调查空间',
        blindSpot: '忽略了自己强势抵制会让普通市民更焦虑',
        lever: 'exit',
      }),
      venti: freeze({
        id: 'venti', name: '温迪',
        philosophy: '萨特式自由责任 × 巴赫金狂欢复调（消解单一权威叙事）',
        weakness: '习惯以玩笑和留白逃避直接摊牌，容易把风险转嫁给凡人自己消化',
        moralNeed: '在必须承担后果的节点站出来，不再只做轻盈的旁观吟游者',
        belief: freeze(['真相不能靠训令灌输，得让当事人自己选', '旧约背后有两份都有道理的苦衷']),
        desire: '让失约者与被失约者在风停前亲口面对彼此',
        intention: '用民谣留白引爆「发声（Voice）」而非强行裁决',
        blindSpot: '放任谣言扩散可能超出他以为的可控边界',
        lever: 'voice',
      }),
      flora: freeze({
        id: 'flora', name: '芙萝拉',
        philosophy: '奥斯特罗姆自治共治 × 朴素契约信用',
        weakness: '过于相信善意默契，低估了政治清算会波及无辜摊贩',
        moralNeed: '从被动维系花市安稳转向主动发声，替街坊争取制度话语权',
        belief: freeze(['只要街坊互信，不靠戒严也能守夜', '花语比告示更能记住谁守了约']),
        desire: '把最后一束风之花送到真正值得的人手里',
        intention: '暗中替旧约留出补救窗口',
        blindSpot: '不了解上层政治博弈已经准备拿花市开刀',
        lever: 'loyalty',
      }),
    }),
    institutions: freeze([
      freeze({
        id: 'inst_law_vs_custom',
        name: '正式法令 vs 民间潜规则（诺思 / 斯科特）',
        tension: '官方强调报表整齐与宵禁红线；街坊靠熟人信用、花市默契与酒馆缓冲运转。',
        failureMode: '强行一刀切会逼出黑市与沉默退出（Exit），反而让秩序更脆。',
      }),
      freeze({
        id: 'inst_collective_action',
        name: '集体行动与搭便车（奥尔森 / 奥斯特罗姆）',
        tension: '人人盼节庆平安，却无人愿独自承担亏本守夜与得罪权贵的成本。',
        failureMode: '缺乏可信小共同体奖惩时，最后总是老实守约的人吃亏。',
      }),
      freeze({
        id: 'inst_state_legitimacy',
        name: '合法性来源（蒂利 / 韦伯 / 赫希曼）',
        tension: '秩序靠保护换取税收与服从；若民众既无发声渠道（Voice）又失信任，只能退出（Exit）。',
        failureMode: '只靠高压封口会把矛盾从台面压成不可控暗爆。',
      }),
    ]),
    authorOverrides: freeze([]),
    storyGrid: freeze({
      genre: '社会政治/道德悬疑（外部制度压力 × 内部信任危机）',
      controllingIdea: '唯有在冲突中主动承认旧约与制度盲区、以透明代价重建互信（+），方能换取持久秩序；掩盖与强压（-）只会招致沉默退出与失序。',
      valueAxis: freeze({ start: '秩序表象 / 隐瞒旧约（-）', end: '代价透明 / 互信重建（+）' }),
      foolscap: freeze({
        incitingIncident: '去年未赴的旧约以无名诗签重现，同时商贸行会不满临时戒严。',
        progressiveComplications: '官方公文与酒馆潜规则正面摩擦，每个角色都被迫亮出局部盲区与代价。',
        crisis: '在「依法强推戒严（保短期秩序、失信任）」与「当众坦白旧约（短期撕裂、换长久公信）」之间二选一。',
        climax: '主角在风花灯熄前做出不可逆选择并承担相应代价。',
        resolution: '局势依据是否真正回应价值反转而落回新平衡（正/负/反讽）。',
      }),
    }),
  });
}

// Switch reader presentation order (Syuzhet) without altering underlying chronological truth (Fabula).
export function setSyuzhetMode(state, mode = 'dramatic_irony') {
  const m = String(mode ?? '').trim();
  if (!CLEAN_VIEWS.has(m)) return { ok: false, code: 'INVALID_SYUZHET_MODE', state };
  return { ok: true, state: freeze({ ...state, syuzhetMode: m }) };
}

// Switch narrative engine mode between 'conflict' (McKee/Story Grid) and 'kishotenketsu' (起承转合).
export function setStructureMode(state, mode = 'conflict') {
  const m = String(mode ?? '').trim();
  if (!VALID_STRUCTURE_MODES.has(m)) return { ok: false, code: 'INVALID_STRUCTURE_MODE', state };
  return { ok: true, state: freeze({ ...state, structureMode: m }) };
}

// Plant or pay off a foreshadowing thread (Chekhov's Gun ledger).
export function upsertForeshadow(state, input = {}) {
  const id = normText(input.id, 40) || `gun_${state.foreshadows.length + 1}`;
  const existing = state.foreshadows.find((f) => f.id === id);
  const status = input.status === 'paid_off' ? 'paid_off'
    : (input.status === 'dropped' ? 'dropped' : 'planted');
  if (status === 'paid_off' && !normText(input.evidence, 120)) {
    return { ok: false, code: 'MISSING_PAYOFF_EVIDENCE', state };
  }
  const entry = freeze({
    id,
    plant: normText(input.plant ?? existing?.plant, 120) || id,
    target: normText(input.target ?? existing?.target, 120) || '待定回收',
    status,
    payoffTick: status === 'paid_off' ? (Number.isInteger(input.tick) ? input.tick : 0) : null,
    evidence: status === 'paid_off' ? normText(input.evidence, 160) : '',
  });
  const nextList = existing
    ? state.foreshadows.map((f) => (f.id === id ? entry : f))
    : [...state.foreshadows, entry].slice(-MAX_ITEMS);
  return { ok: true, entry, state: freeze({ ...state, foreshadows: freeze(nextList) }) };
}

// Edit a character's BDI (Belief / Desire / Intention) or blindSpot so the author can steer OOC fixes live.
export function updateCharacterBdi(state, input = {}) {
  const cid = normText(input.id, 32).toLowerCase();
  const prev = state.characters?.[cid];
  if (!prev) return { ok: false, code: 'UNKNOWN_CHARACTER', state };
  const toList = (val, fallback) => (Array.isArray(val)
    ? val.map((x) => normText(x, 120)).filter(Boolean).slice(0, 6)
    : (typeof val === 'string' && val.trim()
      ? val.split(/[；;|\n]/).map((x) => normText(x, 120)).filter(Boolean).slice(0, 6)
      : fallback));
  const lever = VALID_LEVERS.has(input.lever) ? input.lever : prev.lever;
  const updated = freeze({
    ...prev,
    philosophy: normText(input.philosophy, 100) || prev.philosophy,
    belief: freeze(toList(input.belief, prev.belief)),
    desire: normText(input.desire, 120) || prev.desire,
    intention: normText(input.intention, 120) || prev.intention,
    blindSpot: normText(input.blindSpot, 140) || prev.blindSpot,
    lever,
  });
  const characters = freeze({ ...state.characters, [cid]: updated });
  return { ok: true, character: updated, state: freeze({ ...state, characters }) };
}

// Add an explicit author steering rule (prevents LLM drift/OOC/cheap tropes on subsequent renders).
export function addAuthorOverride(state, rule = '') {
  const txt = normText(rule, 160);
  if (!txt) return { ok: false, code: 'EMPTY_OVERRIDE', state };
  const list = [...state.authorOverrides.filter((r) => r !== txt), txt].slice(-12);
  return { ok: true, state: freeze({ ...state, authorOverrides: freeze(list) }) };
}

// Shawn Coyne Story Grid: verify a scene carries all 5 Commandments & a real value shift (no flat filler).
export function evaluateStoryGridScene(scene = {}) {
  const keys = [
    ['incitingIncident', '激励事件'],
    ['progressiveComplications', '渐进复杂化（转折）'],
    ['crisis', '两难危机（二选一）'],
    ['climax', '高潮选择'],
    ['resolution', '结局新平衡'],
  ];
  const missing = keys.filter(([k]) => !normText(scene?.[k], 160)).map(([, label]) => label);
  const startVal = normText(scene?.startValue, 40);
  const endVal = normText(scene?.endValue, 40);
  const hasShift = Boolean(startVal && endVal && startVal !== endVal);
  if (!hasShift) missing.push('价值反转（起始≠结束）');
  return freeze({
    ok: missing.length === 0,
    schema: 'p1.story_grid_scene.v1',
    hasValueShift: hasShift,
    valuePolarity: hasShift ? `${startVal} → ${endVal}` : 'FLAT_NO_SHIFT',
    missingCommandments: freeze(missing),
    verdict: missing.length === 0 ? 'SCENE_WORKS' : 'SCENE_FLAT_OR_INCOMPLETE',
  });
}

// Compile unified scene mechanics check: Story Grid 5 Commandments + value shift + McKee Gap + structureMode.
export function evaluateSceneMechanics(stateOrScene = {}, opts = {}) {
  const mode = VALID_STRUCTURE_MODES.has(opts.structureMode || stateOrScene.structureMode)
    ? (opts.structureMode || stateOrScene.structureMode)
    : 'conflict';
  const sg = stateOrScene.storyGrid || {};
  const sceneInput = sg.foolscap
    ? { ...sg.foolscap, startValue: sg.valueAxis?.start, endValue: sg.valueAxis?.end }
    : stateOrScene;
  const sgCheck = evaluateStoryGridScene(sceneInput);
  const gap = opts.sceneGap || stateOrScene.sceneGap || {};
  const hasGap = Boolean(normText(gap.expected, 160) && normText(gap.actual, 160) && gap.expected !== gap.actual);
  const chars = Object.values(stateOrScene.characters || {});
  const hasArcs = chars.length === 0 || chars.every((c) => Boolean(c.weakness && c.moralNeed));
  const oppCount = Array.isArray(stateOrScene.webOfOpposition) ? stateOrScene.webOfOpposition.length : 0;
  const kishoOk = mode !== 'kishotenketsu' || Boolean(sgCheck.hasValueShift || hasGap);
  const ok = mode === 'kishotenketsu' ? kishoOk : (sgCheck.ok && hasGap && hasArcs);
  return freeze({
    ok,
    schema: 'p1.scene_mechanics.v1',
    structureMode: mode,
    storyGrid: sgCheck,
    hasGap,
    hasCharacterArcs: hasArcs,
    oppositionCount: oppCount,
    verdict: ok ? 'MECHANICS_READY' : 'MECHANICS_GAP',
  });
}

// Audit the current storytelling table honestly (catches dangling guns, omniscience leaks, and missing costs).
export function auditStoryProcess(state) {
  const warnings = [];
  const openGuns = state.foreshadows.filter((f) => f.status === 'planted');
  const paidGuns = state.foreshadows.filter((f) => f.status === 'paid_off');
  const secretCount = state.fabula.filter((e) => !e.public).length;
  const actorList = Object.values(state.characters || {});
  const missingBlindSpots = actorList.filter((c) => !c.blindSpot || c.blindSpot.length < 4).map((c) => c.name);
  const mech = evaluateSceneMechanics(state);
  const sgCheck = mech.storyGrid;
  const causalReport = inspectCausalOrder(state);
  if (openGuns.length >= 3) {
    warnings.push({ code: 'DANGLING_FORESHADOWS', msg: `当前有 ${openGuns.length} 条伏笔尚未回收，谨防“挖坑不填”。` });
  }
  if (state.syuzhetMode === 'dramatic_irony' && secretCount === 0) {
    warnings.push({ code: 'NO_HIDDEN_FACT_FOR_IRONY', msg: '戏剧反讽模式下缺乏非公开真相，无法形成信息差张力。' });
  }
  if (missingBlindSpots.length > 0) {
    warnings.push({ code: 'OMNISCIENT_RISK', msg: `角色缺少认知盲区（易变全知工具人）：${missingBlindSpots.join('、')}` });
  }
  if (!sgCheck.ok) {
    warnings.push({ code: 'STORY_GRID_INCOMPLETE', msg: `五诫缺项：${sgCheck.missingCommandments.join('、')}` });
  }
  if (mech.structureMode === 'conflict' && !mech.hasGap) {
    warnings.push({ code: 'MISSING_MCKEE_GAP', msg: '缺乏麦基期望⊥现实裂隙（Gap），场景易流于无阻力对话。' });
  }
  for (const anomaly of causalReport.temporalAnomalies) {
    warnings.push({
      code: 'CAUSAL_TIME_REVERSED',
      linkId: anomaly.linkId,
      from: anomaly.from,
      to: anomaly.to,
      fromTick: anomaly.fromTick,
      toTick: anomaly.toTick,
      msg: `因果时间倒置：${anomaly.from}（拍 ${anomaly.fromTick}）不能作为较早事实 ${anomaly.to}（拍 ${anomaly.toTick}）的因果起点（允许倒叙呈现，但不应倒置真实因果时间）。`,
    });
  }
  return freeze({
    ok: true,
    syuzhetMode: state.syuzhetMode,
    structureMode: mech.structureMode,
    openGunCount: openGuns.length,
    paidGunCount: paidGuns.length,
    hiddenFactCount: secretCount,
    institutionCount: state.institutions.length,
    overrideCount: state.authorOverrides.length,
    storyGridOk: sgCheck.ok,
    storyGridShift: sgCheck.valuePolarity || null,
    hasGap: mech.hasGap,
    hasCharacterArcs: mech.hasCharacterArcs,
    oppositionCount: mech.oppositionCount,
    temporalAnomalyCount: causalReport.temporalAnomalies.length,
    temporalAnomalies: causalReport.temporalAnomalies,
    warnings: freeze(warnings),
  });
}

// Compile the externalized storytelling table into a crisp steering block for ANY LLM prompt.
export function compileStorySteeringBlock(state, { activeActorId = '', styleEffect = null } = {}) {
  const modeLabel = state.structureMode === 'kishotenketsu' ? '起承转合(Kishōtenketsu)' : '冲突升级(McKee/StoryGrid)';
  const lines = [
    `【讲故事过程外置约束 · 叙事编排=${state.syuzhetMode} · 结构=${modeLabel}】`,
    `- 隐藏底牌(Fabula 非公开真相): ${state.fabula.filter((e) => !e.public).map((e) => e.fact).join(' / ') || '无'}`,
    `- 待回收伏笔: ${state.foreshadows.filter((f) => f.status === 'planted').map((f) => `${f.plant}→${f.target}`).join('；') || '无'}`,
  ];
  if (state.premise) {
    lines.push(`- 前提论断(Egri): ${state.premise}`);
  }
  if (state.sceneGap?.expected && state.sceneGap?.actual) {
    lines.push(`- 期望⊥现实裂隙(McKee Gap): 以为「${state.sceneGap.expected}」→ 撞墙「${state.sceneGap.actual}」`);
  }
  const actor = activeActorId ? state.characters?.[activeActorId] : null;
  if (actor) {
    lines.push(`- 角色逻辑(BDI/${actor.name}): 立场=${actor.philosophy} | 信念=${actor.belief.join('；')} | 欲望=${actor.desire}`);
    lines.push(`  意图=${actor.intention} | 认知盲区=${actor.blindSpot}（严禁让角色无故全知）`);
    if (actor.weakness || actor.moralNeed) {
      lines.push(`  弱点/道德需求(Truby): 弱点=${actor.weakness || '待补'} | 道德需求=${actor.moralNeed || '待补'}`);
    }
  }
  if (Array.isArray(state.webOfOpposition) && state.webOfOpposition.length) {
    const opp = activeActorId
      ? state.webOfOpposition.filter((w) => w.from === activeActorId || w.to === activeActorId)
      : state.webOfOpposition.slice(0, 2);
    if (opp.length) {
      lines.push(`- 对抗关系网(Truby): ${opp.map((w) => `${w.from}⊥${w.to}[${w.tension}]`).join('；')}`);
    }
  }
  if (state.institutions.length) {
    lines.push(`- 现实制度摩擦: ${state.institutions.map((i) => i.name).join('；')}`);
  }
  if (state.storyGrid?.controllingIdea) {
    lines.push(`- Story Grid 控制思想: ${state.storyGrid.controllingIdea}`);
    lines.push(`- 本幕价值反转轴: ${state.storyGrid.valueAxis?.start} → ${state.storyGrid.valueAxis?.end}`);
  }
  if (state.authorOverrides.length) {
    lines.push(`- 作者纠偏红线: ${state.authorOverrides.join('；')}`);
  }
  const factors = normalizeStoryFactorsList(state?.storyFactors);
  if (factors.length > 0) {
    const summary = summarizeStoryFactors(factors);
    const dist = Object.entries(summary.byKind)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k}:${n}`)
      .join(',');
    lines.push(`- 结构化故事因子(StoryGrammar): 共 ${summary.count} 条 | 权重均值=${summary.avgStyleWeight} | 分布=${dist}`);
  }
  if (styleEffect && typeof styleEffect === 'object' && Array.isArray(styleEffect.prompt)) {
    for (const line of styleEffect.prompt.slice(0, 16)) {
      if (typeof line === 'string' && line.trim()) {
        lines.push(line);
      }
    }
  }
  return lines.join('\n');
}

// ---------- Module 05-06 Backbone: editable facts, causal links, presentation order, ----------
// ---------- knowledge filtering, candidate preview (no write), confirmed apply & undo. ----------

function normalizeFactEntry(raw, index = 0) {
  const id = cleanId(raw?.id, `f${index + 1}`);
  const isPublic = raw?.public !== false;
  const visibility = STORY_VALID_VISIBILITY.has(raw?.visibility)
    ? raw.visibility
    : (isPublic ? 'public' : 'author');
  const knowers = Array.isArray(raw?.knowers)
    ? [...new Set(raw.knowers.map((k) => cleanId(k, '')).filter(Boolean))].slice(0, 16)
    : [];
  const rawTick = readKnownFiniteTick(raw?.tick);
  const tick = rawTick !== null ? rawTick : index;
  const presentationOrder = Number.isFinite(Number(raw?.presentationOrder))
    ? Math.max(0, Math.round(Number(raw.presentationOrder)))
    : tick;
  const sourceType = normText(raw?.source?.type || raw?.sourceType || (raw?.provenance ? 'upstream' : 'author_hand'), 32);
  const sourceId = normText(raw?.source?.id || raw?.sourceId || raw?.provenance?.eventId || '', 160);
  const sourceLabel = normText(raw?.source?.label || raw?.sourceLabel || '', 80);
  const isLifeSource = sourceType === 'life_event' || Boolean(raw?.source?.eventId) || Boolean(raw?.source?.sourceRev);
  const source = isLifeSource
    ? freeze({
      type: sourceType,
      id: sourceId,
      label: sourceLabel,
      actorId: cleanId(raw?.source?.actorId || raw?.actorId, ''),
      cardId: cleanId(raw?.source?.cardId || raw?.source?.actorId || raw?.actorId, ''),
      linkedOcId: raw?.source?.linkedOcId ? cleanId(raw.source.linkedOcId, '') : null,
      eventId: normText(raw?.source?.eventId || '', 80),
      sourceRev: normText(raw?.source?.sourceRev || '', 32),
      branch: normText(raw?.source?.branch || '', 48),
      tick: readKnownFiniteTick(raw?.source?.tick) ?? tick,
      lifeTick: readKnownFiniteTick(raw?.source?.lifeTick) ?? readKnownFiniteTick(raw?.source?.tick) ?? tick,
      worldTick: readKnownFiniteTick(raw?.source?.worldTick) ?? readKnownFiniteTick(raw?.source?.tick) ?? tick,
      visibility: normText(raw?.source?.visibility || visibility, 24),
    })
    : freeze({ type: sourceType, id: sourceId, label: sourceLabel });
  return freeze({
    id,
    tick,
    presentationOrder,
    fact: normText(raw?.fact ?? raw?.text, 220) || id,
    public: visibility === 'public',
    visibility,
    knowers: freeze(knowers),
    actorId: cleanId(raw?.actorId, ''),
    sceneId: cleanId(raw?.sceneId, ''),
    tags: freeze(Array.isArray(raw?.tags) ? raw.tags.map((t) => normText(t, 24)).filter(Boolean).slice(0, 8) : []),
    source,
    approved: raw?.approved !== false,
  });
}

function normalizeCausalLink(raw, index = 0) {
  const from = cleanId(raw?.from, '');
  const to = cleanId(raw?.to, '');
  if (!from || !to || from === to) return null;
  const kind = STORY_VALID_CAUSAL_KINDS.has(raw?.kind) ? raw.kind : 'causes';
  const visibility = STORY_VALID_VISIBILITY.has(raw?.visibility) ? raw.visibility : 'public';
  return freeze({
    id: cleanId(raw?.id, `cl_${from}_${to}_${kind}_${index}`),
    from,
    to,
    kind,
    note: normText(raw?.note ?? raw?.label, 140),
    visibility,
    evidence: normText(raw?.evidence, 140),
  });
}

function defaultCausalLinksFor(fabula) {
  const ids = new Set(fabula.map((f) => f.id));
  const candidates = [];
  if (ids.has('f1') && ids.has('f2')) {
    candidates.push({ id: 'cl_f1_f2', from: 'f1', to: 'f2', kind: 'enables', note: '旧约隐患推高夜巡戒严争议', visibility: 'author' });
  }
  if (ids.has('f1') && ids.has('f3')) {
    candidates.push({ id: 'cl_f1_f3', from: 'f1', to: 'f3', kind: 'foreshadows', note: '未赴旧约成为半首民谣的隐藏母题', visibility: 'author' });
  }
  if (ids.has('f2') && ids.has('f3')) {
    candidates.push({ id: 'cl_f2_f3', from: 'f2', to: 'f3', kind: 'causes', note: '行会反弹促使温迪以留白民谣催化发声', visibility: 'public' });
  }
  if (candidates.length === 0 && fabula.length >= 2) {
    for (let i = 0; i < Math.min(fabula.length - 1, 2); i++) {
      candidates.push({
        id: `cl_${fabula[i].id}_${fabula[i + 1].id}`,
        from: fabula[i].id,
        to: fabula[i + 1].id,
        kind: 'causes',
        note: '默认因果衔接（可在工作台修改或移除）',
        visibility: 'public',
      });
    }
  }
  return candidates.map((c, i) => normalizeCausalLink(c, i)).filter(Boolean);
}

// Upgrade any legacy or newly created storyProcess state into a normalized editable story graph.
function clampFactorWeight(raw, fallback = 0.5) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return Math.round(n * 1000) / 1000;
}

function normalizeFactorStrings(raw, maxItems = 16) {
  if (!Array.isArray(raw)) return freeze([]);
  const cleaned = [...new Set(raw.map((v) => normText(v, 96)).filter(Boolean))].slice(0, maxItems);
  return freeze(cleaned);
}

function normalizeStoryFactorRecord(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!STORY_VALID_FACTOR_KINDS.has(kind)) return null;
  const id = cleanId(raw.id, `sf_${kind}_${index + 1}`);
  const params = raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
    ? freeze(cloneData(raw.params))
    : freeze({});
  return freeze({
    id,
    kind,
    params,
    preconditions: normalizeFactorStrings(raw.preconditions),
    postconditions: normalizeFactorStrings(raw.postconditions),
    styleWeight: clampFactorWeight(raw.styleWeight, 0.5),
  });
}

function normalizeStoryFactorsList(raw) {
  if (!Array.isArray(raw)) return freeze([]);
  const byId = new Map();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = normalizeStoryFactorRecord(raw[i], i);
    if (!entry) continue;
    byId.set(entry.id, entry);
  }
  return freeze([...byId.values()].slice(0, STORY_MAX_FACTORS));
}

function summarizeStoryFactors(rawFactors = []) {
  const list = Array.isArray(rawFactors) ? rawFactors : [];
  const byKind = {
    structure: 0,
    role: 0,
    event: 0,
    conflict: 0,
    motif: 0,
    arc: 0,
  };
  let weightSum = 0;
  const ids = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(byKind, item.kind)) {
      byKind[item.kind] += 1;
    }
    weightSum += clampFactorWeight(item.styleWeight, 0.5);
    if (item.id) ids.push(item.id);
  }
  const avgStyleWeight = list.length > 0 ? Math.round((weightSum / list.length) * 1000) / 1000 : 0;
  return freeze({
    count: list.length,
    byKind: freeze(byKind),
    avgStyleWeight,
    ids: freeze(ids),
  });
}

// Strictly preserves existing fields and keeps standalone hand-authored mode working without world/model.
export function ensureStoryWorkbenchState(rawState = null, preset = 'windblume') {
  const defaults = createStoryProcessState(preset);
  const base = rawState && typeof rawState === 'object' ? rawState : defaults;
  const rawFabula = Array.isArray(base.fabula) ? base.fabula : [];
  const fabula = freeze(rawFabula.slice(0, STORY_MAX_FACTS).map((f, i) => normalizeFactEntry(f, i)));
  const factIds = new Set(fabula.map((f) => f.id));

  const foreshadows = Array.isArray(base.foreshadows) ? base.foreshadows : defaults.foreshadows;
  const institutions = Array.isArray(base.institutions) ? base.institutions : defaults.institutions;
  const authorOverrides = Array.isArray(base.authorOverrides) ? base.authorOverrides : defaults.authorOverrides;
  const webOfOpposition = Array.isArray(base.webOfOpposition) ? base.webOfOpposition : defaults.webOfOpposition;
  const characters = base.characters && typeof base.characters === 'object' && !Array.isArray(base.characters)
    ? base.characters
    : defaults.characters;
  const storyGrid = base.storyGrid && typeof base.storyGrid === 'object' && !Array.isArray(base.storyGrid)
    ? base.storyGrid
    : defaults.storyGrid;
  const sceneGap = base.sceneGap && typeof base.sceneGap === 'object' && !Array.isArray(base.sceneGap)
    ? base.sceneGap
    : defaults.sceneGap;
  const syuzhetMode = CLEAN_VIEWS.has(base.syuzhetMode) ? base.syuzhetMode : defaults.syuzhetMode;
  const structureMode = VALID_STRUCTURE_MODES.has(base.structureMode) ? base.structureMode : defaults.structureMode;
  const premise = typeof base.premise === 'string' ? base.premise : defaults.premise;

  let causalLinks;
  if (Array.isArray(base.causalLinks)) {
    causalLinks = freeze(
      base.causalLinks
        .slice(0, STORY_MAX_LINKS)
        .map((l, i) => normalizeCausalLink(l, i))
        .filter((l) => l && factIds.has(l.from) && factIds.has(l.to)),
    );
  } else {
    causalLinks = freeze(defaultCausalLinksFor(fabula));
  }

  let presentationOrder;
  if (Array.isArray(base.presentationOrder) && base.presentationOrder.length > 0) {
    const seen = new Set();
    const ordered = [];
    for (const rawId of base.presentationOrder) {
      const id = cleanId(rawId, '');
      if (factIds.has(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    for (const f of fabula) {
      if (!seen.has(f.id)) ordered.push(f.id);
    }
    presentationOrder = freeze(ordered);
  } else {
    // Respect syuzhetMode default presentation while keeping fabula tick order unchanged.
    const sorted = [...fabula];
    if (base.syuzhetMode === 'mystery') sorted.reverse();
    else if (base.syuzhetMode === 'dramatic_irony') {
      sorted.sort((a, b) => Number(a.public) - Number(b.public) || a.tick - b.tick);
    } else {
      sorted.sort((a, b) => a.tick - b.tick);
    }
    presentationOrder = freeze(sorted.map((f) => f.id));
  }

  const standaloneMode = base.standaloneMode === true;
  const rev = Number.isSafeInteger(base.rev) && base.rev >= 1 ? base.rev : 1;
  const history = Array.isArray(base.history) ? freeze(base.history.slice(-STORY_MAX_HISTORY)) : freeze([]);
  const scriptDraft = typeof base.scriptDraft === 'string'
    ? base.scriptDraft.slice(0, 8000)
    : presentationOrder
      .map((id) => fabula.find((f) => f.id === id))
      .filter(Boolean)
      .map((f) => `${f.public ? '' : '（暗线）'}${f.fact}`)
      .join('\n');

  const provenance = base.provenance && typeof base.provenance === 'object'
    ? freeze({ ...base.provenance })
    : freeze({ mode: standaloneMode ? 'standalone_hand_authored' : 'hybrid', linkedWorldNodeId: '', linkedActorId: '' });
  const storyFactors = normalizeStoryFactorsList(base.storyFactors);

  return freeze({
    ...base,
    schema: 'p1.story_process.v2',
    rev,
    standaloneMode,
    syuzhetMode,
    structureMode,
    premise,
    fabula,
    foreshadows,
    institutions,
    authorOverrides,
    webOfOpposition,
    characters,
    storyGrid,
    sceneGap,
    causalLinks,
    presentationOrder,
    scriptDraft,
    provenance,
    storyFactors,
    history,
  });
}

export function storyProcessRevision(state) {
  const s = ensureStoryWorkbenchState(state);
  const { history, ...content } = s;
  return `sp_${s.rev}_${storyDigest(content)}`;
}

// Pure observer knowledge filter: strictly distinguishes author/god view vs restricted character/player view.
export function projectStoryForObserver(state, { observer = 'author', actorId = '' } = {}) {
  const s = ensureStoryWorkbenchState(state);
  const obs = String(observer || 'author').trim().toLowerCase() || 'author';
  const targetActor = cleanId(actorId, '');
  const isAuthor = obs === 'author';
  const isPlayer = obs === 'player' || obs === 'public';

  const canSeeFact = (fact) => {
    if (isAuthor) return true;
    if (fact.visibility === 'public' && fact.public) return true;
    if (isPlayer) return false;
    if (targetActor && fact.knowers.includes(targetActor)) return true;
    if (fact.knowers.includes(obs)) return true;
    return false;
  };

  const visibleFacts = [];
  let hiddenCount = 0;
  for (const fact of s.fabula) {
    if (canSeeFact(fact)) visibleFacts.push(fact);
    else hiddenCount += 1;
  }
  const visibleIds = new Set(visibleFacts.map((f) => f.id));

  const visibleLinks = s.causalLinks.filter((l) => {
    if (!visibleIds.has(l.from) || !visibleIds.has(l.to)) return false;
    if (isAuthor) return true;
    return l.visibility === 'public';
  });
  const hiddenLinkCount = s.causalLinks.length - visibleLinks.length;

  const visibleOrder = s.presentationOrder.filter((id) => visibleIds.has(id));
  const orderedFacts = visibleOrder.map((id) => visibleFacts.find((f) => f.id === id)).filter(Boolean);
  const fabulaChrono = [...visibleFacts].sort((a, b) => a.tick - b.tick || a.id.localeCompare(b.id));

  // Detect any difference between factual chronological order and presentation (syuzhet) order.
  const orderDiff = visibleOrder.some((id, idx) => fabulaChrono[idx]?.id !== id);
  const rawForeshadows = Array.isArray(s.foreshadows) ? s.foreshadows : [];
  const safeForeshadows = isAuthor
    ? rawForeshadows
    : rawForeshadows.filter((g) => g.status === 'paid_off');

  const safeProvenance = isAuthor
    ? s.provenance
    : freeze({
      mode: s.provenance?.mode === 'standalone_hand_authored' ? 'standalone_hand_authored' : 'public_projection',
    });

  return freeze({
    ok: true,
    observer: obs,
    actorId: targetActor,
    rev: s.rev,
    storyRev: storyProcessRevision(s),
    syuzhetMode: s.syuzhetMode,
    structureMode: s.structureMode,
    standaloneMode: s.standaloneMode,
    fabula: freeze(fabulaChrono),
    orderedPresentation: freeze(orderedFacts),
    presentationOrder: freeze(visibleOrder),
    causalLinks: freeze(visibleLinks),
    foreshadows: freeze(safeForeshadows),
    hiddenFactCount: hiddenCount,
    hiddenLinkCount,
    presentationDiffersFromChronology: orderDiff,
    scriptDraft: isAuthor
      ? s.scriptDraft
      : orderedFacts.map((f) => f.fact).join('\n'),
    provenance: safeProvenance,
  });
}

// Normalize a raw fact tick when explicitly known as a finite number.
// Preserves null for missing/non-finite ticks so temporal validation skips unknown times
// without conflating them with synthetic fallback indices assigned during normalization.
function readKnownFiniteTick(rawTick) {
  if (typeof rawTick === 'number' && Number.isFinite(rawTick)) {
    return Math.max(0, Math.round(rawTick));
  }
  if (typeof rawTick === 'string' && rawTick.trim() !== '') {
    const n = Number(rawTick);
    if (Number.isFinite(n)) return Math.max(0, Math.round(n));
  }
  return null;
}

// Compute cycle detection, topological order & temporal anomaly check on causal links
// without conflating legitimate presentation-order reversals (flashbacks/reveals).
export function inspectCausalOrder(state) {
  const s = ensureStoryWorkbenchState(state);
  const rawTickById = new Map();
  const hasKnownTicks = new Map();
  const rawFabula = Array.isArray(state?.fabula) ? state.fabula : [];
  for (let i = 0; i < rawFabula.length; i += 1) {
    const rf = rawFabula[i];
    const id = cleanId(rf?.id, `f${i + 1}`);
    const knownTick = readKnownFiniteTick(rf?.tick);
    if (knownTick !== null) {
      rawTickById.set(id, knownTick);
      hasKnownTicks.set(id, true);
    } else {
      hasKnownTicks.set(id, false);
    }
  }
  const adj = new Map();
  const indeg = new Map();
  for (const f of s.fabula) {
    adj.set(f.id, []);
    indeg.set(f.id, 0);
  }
  for (const l of s.causalLinks) {
    if (!adj.has(l.from) || !adj.has(l.to)) continue;
    adj.get(l.from).push(l.to);
    indeg.set(l.to, (indeg.get(l.to) || 0) + 1);
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const topo = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    topo.push(cur);
    for (const next of adj.get(cur) || []) {
      const nd = (indeg.get(next) || 0) - 1;
      indeg.set(next, nd);
      if (nd === 0) queue.push(next);
    }
  }
  const hasCycle = topo.length !== s.fabula.length;
  const cycleNodes = hasCycle ? s.fabula.filter((f) => !topo.includes(f.id)).map((f) => f.id) : [];
  const presIndex = new Map(s.presentationOrder.map((id, i) => [id, i]));
  const invertedReveals = s.causalLinks
    .filter((l) => (presIndex.get(l.to) ?? 0) < (presIndex.get(l.from) ?? 0))
    .map((l) => ({ linkId: l.id, from: l.from, to: l.to, kind: l.kind, reason: '呈现顺序早于因果起因（倒叙/悬疑/反讽）' }));
  const temporalAnomalies = s.causalLinks
    .filter((l) => {
      if (!hasKnownTicks.get(l.from) || !hasKnownTicks.get(l.to)) return false;
      return rawTickById.get(l.from) > rawTickById.get(l.to);
    })
    .map((l) => {
      const fromTick = rawTickById.get(l.from);
      const toTick = rawTickById.get(l.to);
      return freeze({
        linkId: l.id,
        from: l.from,
        to: l.to,
        kind: l.kind,
        fromTick,
        toTick,
        reason: `因果时间倒置：起点 ${l.from}（拍 ${fromTick}）晚于终点 ${l.to}（拍 ${toTick}）`,
      });
    });
  return freeze({
    hasCycle,
    cycleNodes: freeze(cycleNodes),
    topologicalCausalOrder: freeze(topo),
    presentationOrder: s.presentationOrder,
    invertedReveals: freeze(invertedReveals),
    temporalAnomalies: freeze(temporalAnomalies),
    hasTemporalAnomaly: temporalAnomalies.length > 0,
    causalDistinctFromPresentation: invertedReveals.length > 0
      || s.presentationOrder.some((id, idx) => topo[idx] !== id),
  });
}

function buildStoryBackboneRegistry(providerState = {}) {
  const ver = typeof providerState.version === 'string' && /^\d+\.\d+\.\d+$/.test(providerState.version)
    ? providerState.version
    : STORY_PROCESS_MODULE_VERSION;
  return createBackboneRegistry([{
    id: providerState.providerId || STORY_PROVIDER_ID,
    version: ver,
    enabled: providerState.enabled !== false,
    readOnly: false,
    observers: ['author', 'player', 'public', 'jean', 'diluc', 'venti', 'flora', 'ally', 'rival'],
    reads: ['story.fabula', 'story.causalLinks', 'story.presentationOrder', 'story.scriptDraft', 'story.storyFactors'],
    writes: [
      'story.fabula', 'story.causalLinks', 'story.presentationOrder',
      'story.scriptDraft', 'story.foreshadows', 'story.storyFactors',
    ],
    operations: [
      'upsert_fact', 'delete_fact', 'upsert_causal_link', 'delete_causal_link',
      'set_presentation_order', 'set_syuzhet_mode', 'set_script_draft',
      'set_standalone_mode', 'upsert_foreshadow', 'update_bdi', 'add_override',
      'set_story_factors',
      'undo', 'restore_snapshot',
    ],
  }]);
}

function checkStoryProvider(providerState = {}) {
  const enabled = providerState.enabled !== false;
  const version = providerState.version || STORY_PROCESS_MODULE_VERSION;
  const providerId = providerState.providerId || STORY_PROVIDER_ID;
  if (!enabled) return { ok: false, code: 'PROVIDER_DISABLED', providerId, version };
  const expectedMajor = Number(STORY_PROCESS_MODULE_VERSION.split('.')[0]);
  const actualMajor = Number(String(version).split('.')[0]);
  if (!Number.isInteger(actualMajor) || actualMajor !== expectedMajor) {
    return { ok: false, code: 'PROVIDER_VERSION_MISMATCH', providerId, version, expectedMajor };
  }
  return { ok: true, providerId, version };
}

export function projectActivityEventCandidates(studioState, {
  observer = 'author',
  preset = '',
  storyState = null,
} = {}) {
  if (!studioState || typeof studioState !== 'object') return freeze([]);
  const isAuthor = String(observer || 'author').trim().toLowerCase() === 'author';
  const expectedPreset = String(preset || storyState?.preset || studioState?.preset || '').trim();
  const s = storyState ? ensureStoryWorkbenchState(storyState) : null;
  const adoptedIds = new Set(
    (s?.fabula || [])
      .filter((f) => f?.source?.type === 'activity_event' && f?.source?.id)
      .map((f) => f.source.id),
  );
  const projected = projectGameletEvents(studioState);
  const out = [];
  for (const ev of projected) {
    if (!ev || !ev.id || !Number.isSafeInteger(ev.version) || ev.version < 1) continue;
    if (expectedPreset && ev.preset && ev.preset !== expectedPreset) continue;
    const isPublicEligible = ev.visibility === 'public' && ev.sceneVisibility === 'public' && ev.canSave === true;
    if (!isAuthor && !isPublicEligible) continue;
    const sourceKey = `${ev.id}@${ev.version}`;
    const alreadyAdopted = adoptedIds.has(sourceKey);
    const baseText = ev.publicText || ev.summary || ev.title || ev.id;
    out.push(freeze({
      eventId: ev.id,
      version: ev.version,
      sourceKey,
      kind: ev.kind || 'activity_result',
      title: ev.title || ev.id,
      summary: ev.summary || baseText,
      publicText: ev.publicText || '',
      factText: isPublicEligible ? baseText : (isAuthor ? baseText : ''),
      tick: Number.isFinite(Number(ev.tick)) ? Math.max(0, Math.round(Number(ev.tick))) : 0,
      preset: ev.preset || expectedPreset || 'windblume',
      actorId: ev.actorId || '',
      sceneId: ev.sceneId || '',
      sceneName: ev.sceneName || '',
      sceneVisibility: ev.sceneVisibility || 'unknown',
      visibility: ev.visibility || 'actor-private',
      traceId: ev.traceId || '',
      traceExists: Boolean(ev.traceExists),
      canSave: Boolean(ev.canSave),
      adoptable: Boolean(isAuthor && isPublicEligible && !alreadyAdopted),
      alreadyAdopted,
      blockCode: alreadyAdopted ? 'ALREADY_ADOPTED' : (ev.blockCode || ''),
      blockReason: alreadyAdopted ? '该事件已采纳进故事事实' : (ev.blockReason || ''),
    }));
  }
  return freeze(out);
}

export function buildAdoptActivityEventPatch(candidate, existingState = null) {
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, code: 'ACTIVITY_EVENT_NOT_FOUND' };
  }
  if (!candidate.eventId || !Number.isSafeInteger(candidate.version) || candidate.version < 1) {
    return { ok: false, code: 'INVALID_ACTIVITY_EVENT_REF' };
  }
  if (candidate.visibility !== 'public' || candidate.sceneVisibility !== 'public' || candidate.canSave !== true) {
    return {
      ok: false,
      code: candidate.blockCode || 'ACTIVITY_EVENT_NOT_PUBLIC',
      reason: candidate.blockReason || '仅公开且可保存的活动事件可采纳进故事工作台',
    };
  }
  const sourceId = `${candidate.eventId}@${candidate.version}`;
  if (existingState) {
    const s = ensureStoryWorkbenchState(existingState);
    if (s.fabula.some((f) => f?.source?.type === 'activity_event' && f?.source?.id === sourceId)) {
      return { ok: false, code: 'ALREADY_ADOPTED', sourceId };
    }
  }
  const factText = normText(candidate.publicText || candidate.summary || candidate.title, 220);
  if (!factText) return { ok: false, code: 'EMPTY_FACT_TEXT' };
  const factId = cleanId(`f_act_${storyDigest(sourceId).slice(0, 12)}`, `f_act_${candidate.version}`);
  return {
    ok: true,
    patch: {
      op: 'upsert_fact',
      id: factId,
      tick: Number.isFinite(Number(candidate.tick)) ? Math.max(0, Math.round(Number(candidate.tick))) : 0,
      fact: factText,
      visibility: 'public',
      public: true,
      actorId: candidate.actorId || '',
      sceneId: candidate.sceneId || '',
      source: {
        type: 'activity_event',
        id: sourceId,
        label: normText(candidate.title || candidate.sceneName || '公开活动事件', 80),
      },
    },
  };
}

export function lifeEventSourceRev(entry, actorId = '') {
  return `le_${storyDigest({
    actorId: String(actorId || ''),
    id: String(entry?.id || ''),
    text: String(entry?.text || ''),
    kind: String(entry?.kind || 'life'),
    tick: Number(entry?.tick ?? 0),
    lifeTick: Number(entry?.lifeTick ?? entry?.tick ?? 0),
    worldTick: Number(entry?.worldTick ?? entry?.tick ?? 0),
    branch: String(entry?.branch || ''),
    witness: String(entry?.witness || ''),
    visibility: String(entry?.visibility || 'public'),
    sceneId: String(entry?.sceneId || ''),
    sceneName: String(entry?.sceneName || ''),
    sourceRef: String(entry?.sourceRef || ''),
  }).slice(0, 12)}`;
}

function resolveExplicitLifeActor(studioState, actorId = '') {
  const wanted = String(actorId || '').trim();
  const actors = studioState?.actors;
  if (!wanted || !actors || typeof actors !== 'object') return null;
  if (Object.hasOwn(actors, wanted) && actors[wanted] && typeof actors[wanted] === 'object') {
    return actors[wanted];
  }
  const matches = Object.values(actors).filter((a) => a && typeof a === 'object' && actorBinding(a) === wanted);
  return matches.length === 1 ? matches[0] : null;
}

function isLifeEntryPublic(ev) {
  return Boolean(
    ev
    && !ev.hidden
    && !ev.private
    && !ev.secret
    && !ev.isHidden
    && ev.visible !== false
    && (!ev.visibility || ['public', 'visible', 'known'].includes(ev.visibility)),
  );
}

function resolveLifeCandidateBranch(card, preset = '', explicitBranch = '') {
  return String(explicitBranch || card?.life?.branch || preset || '').trim();
}

function hasAdoptedLifeEvent(fabula = [], { sourceKey = '', actorId = '', eventId = '' } = {}) {
  const prefix = actorId && eventId ? `${actorId}:${eventId}@` : '';
  return (Array.isArray(fabula) ? fabula : []).some((f) => {
    const src = f?.source;
    if (!src || src.type !== 'life_event') return false;
    if (sourceKey && src.id === sourceKey) return true;
    if (actorId && eventId && src.actorId === actorId && src.eventId === eventId) return true;
    if (prefix && typeof src.id === 'string' && src.id.startsWith(prefix)) return true;
    return false;
  });
}

export function listBindableLifeActors(studioState, { preset = '' } = {}) {
  const actors = studioState?.actors;
  if (!actors || typeof actors !== 'object') return freeze([]);
  const wantedPreset = String(preset || '').trim();
  const rows = Object.values(actors)
    .filter((a) => a && typeof a === 'object' && a.id && (!wantedPreset || !a.lifePreset || a.lifePreset === wantedPreset))
    .map((a) => {
      const id = String(a.id);
      const linkedOcId = Object.hasOwn(a, 'linkedOcId') ? (a.linkedOcId || null) : (actorBinding(a) || null);
      const branch = String(a.life?.branch || wantedPreset || 'windblume');
      const timelineCount = mergeTimelineEntries(a, wantedPreset || a.life?.branch || 'windblume').length;
      return freeze({
        id,
        name: normText(a.name || id, 64),
        linkedOcId,
        branch,
        timelineCount,
      });
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return freeze(rows);
}

export function projectLifeEventCandidates(studioState, {
  observer = 'author',
  actorId = '',
  preset = '',
  storyState = null,
  branch = '',
  limit = 40,
} = {}) {
  if (!studioState || typeof studioState !== 'object') return freeze([]);
  const s = storyState ? ensureStoryWorkbenchState(storyState) : null;
  const targetRef = String(actorId || s?.provenance?.linkedActorId || '').trim();
  const card = resolveExplicitLifeActor(studioState, targetRef);
  if (!card) return freeze([]);
  const cardId = String(card.id || '');
  const boundOcId = Object.hasOwn(card, 'linkedOcId') ? (card.linkedOcId || null) : (actorBinding(card) || null);
  const expectedPreset = String(preset || s?.preset || studioState?.preset || '').trim();
  const expectedBranch = resolveLifeCandidateBranch(card, expectedPreset, branch);
  const isAuthor = String(observer || 'author').trim().toLowerCase() === 'author';
  const adoptedKeys = new Set();
  const adoptedActorEvents = new Set();
  for (const f of s?.fabula || []) {
    const src = f?.source;
    if (!src || src.type !== 'life_event') continue;
    if (src.id) {
      adoptedKeys.add(src.id);
      const atIdx = src.id.indexOf('@');
      if (atIdx > 0) adoptedActorEvents.add(src.id.slice(0, atIdx));
    }
    if (src.actorId && src.eventId) {
      adoptedActorEvents.add(`${src.actorId}:${src.eventId}`);
    }
  }
  const entries = mergeTimelineEntries(card, expectedPreset || card.life?.branch || 'windblume');
  const filtered = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const ev = entries[idx];
    if (!ev || !ev.id) continue;
    if (!isLifeEntryPublic(ev)) continue;
    if (expectedBranch && ev.branch && ev.branch !== expectedBranch) continue;
    const worldTick = Number.isFinite(Number(ev.worldTick ?? ev.tick))
      ? Math.max(0, Math.round(Number(ev.worldTick ?? ev.tick)))
      : 0;
    const lifeTick = Number.isFinite(Number(ev.lifeTick ?? ev.tick))
      ? Math.max(0, Math.round(Number(ev.lifeTick ?? ev.tick)))
      : 0;
    filtered.push({ ev, idx, worldTick, lifeTick });
  }
  filtered.sort((a, b) => (b.worldTick - a.worldTick) || (b.lifeTick - a.lifeTick) || (b.idx - a.idx));
  const cap = Math.min(Math.max(1, Number(limit) || 40), 100);
  const out = filtered.slice(0, cap).map(({ ev, worldTick, lifeTick }) => {
    const eventId = String(ev.id);
    const sourceRev = lifeEventSourceRev(ev, cardId);
    const sourceKey = `${cardId}:${eventId}@${sourceRev}`;
    const alreadyAdopted = adoptedKeys.has(sourceKey) || adoptedActorEvents.has(`${cardId}:${eventId}`);
    return freeze({
      actorId: cardId,
      cardId,
      linkedOcId: boundOcId,
      eventId,
      sourceRev,
      sourceKey,
      kind: ev.kind || 'life',
      title: normText(ev.text, 64),
      summary: normText(ev.text, 160),
      factText: normText(ev.text, 220),
      tick: worldTick,
      lifeTick,
      worldTick,
      branch: String(ev.branch || expectedBranch || ''),
      preset: expectedPreset || card.lifePreset || '',
      sceneId: String(ev.sceneId || ''),
      sceneName: String(ev.sceneName || ''),
      witness: String(ev.witness || ''),
      visibility: 'public',
      adoptable: Boolean(isAuthor && !alreadyAdopted),
      alreadyAdopted,
      blockCode: alreadyAdopted ? 'ALREADY_ADOPTED' : '',
      blockReason: alreadyAdopted ? '该生活事件已采纳进故事事实' : '',
    });
  });
  return freeze(out);
}

export function buildAdoptLifeEventPatch(candidate, existingState = null, { expectedBranch = '' } = {}) {
  if (!candidate || typeof candidate !== 'object' || !candidate.actorId || !candidate.eventId || !candidate.sourceRev) {
    return { ok: false, code: 'INVALID_LIFE_EVENT_REF' };
  }
  if (candidate.visibility !== 'public') {
    return {
      ok: false,
      code: 'LIFE_EVENT_NOT_PUBLIC',
      reason: '仅公开生活事件可采纳进故事事实',
    };
  }
  const reqBranch = String(expectedBranch || '').trim();
  if (reqBranch && candidate.branch && candidate.branch !== reqBranch) {
    return {
      ok: false,
      code: 'LIFE_EVENT_BRANCH_MISMATCH',
      reason: `生活事件分支（${candidate.branch}）与当前目标分支（${reqBranch}）不匹配`,
    };
  }
  const sourceKey = `${candidate.actorId}:${candidate.eventId}@${candidate.sourceRev}`;
  if (existingState) {
    const s = ensureStoryWorkbenchState(existingState);
    if (hasAdoptedLifeEvent(s.fabula, { sourceKey, actorId: candidate.actorId, eventId: candidate.eventId })) {
      return { ok: false, code: 'ALREADY_ADOPTED', sourceId: sourceKey };
    }
  }
  const factText = normText(candidate.factText || candidate.summary || candidate.title, 220);
  if (!factText) return { ok: false, code: 'EMPTY_FACT_TEXT' };
  const tick = Number.isFinite(Number(candidate.worldTick ?? candidate.tick))
    ? Math.max(0, Math.round(Number(candidate.worldTick ?? candidate.tick)))
    : 0;
  const lifeTick = Number.isFinite(Number(candidate.lifeTick ?? candidate.tick))
    ? Math.max(0, Math.round(Number(candidate.lifeTick ?? candidate.tick)))
    : tick;
  const worldTick = Number.isFinite(Number(candidate.worldTick ?? candidate.tick))
    ? Math.max(0, Math.round(Number(candidate.worldTick ?? candidate.tick)))
    : tick;
  const factId = cleanId(`f_life_${storyDigest(`${candidate.actorId}:${candidate.eventId}`).slice(0, 12)}`, 'f_life');
  return {
    ok: true,
    patch: {
      op: 'upsert_fact',
      id: factId,
      tick,
      fact: factText,
      visibility: 'public',
      public: true,
      actorId: candidate.actorId,
      sceneId: candidate.sceneId || '',
      source: {
        type: 'life_event',
        id: sourceKey,
        label: normText(`生活事件 · ${candidate.sceneName || candidate.actorId}`, 80),
        actorId: candidate.actorId,
        cardId: candidate.cardId || candidate.actorId,
        linkedOcId: candidate.linkedOcId || null,
        eventId: candidate.eventId,
        sourceRev: candidate.sourceRev,
        branch: candidate.branch || '',
        tick,
        lifeTick,
        worldTick,
        visibility: 'public',
      },
    },
  };
}

export function verifyLifeEventSourceCurrent(studioState, patchSource, { preset = '', expectedBranch = '' } = {}) {
  if (!patchSource || patchSource.type !== 'life_event' || !patchSource.actorId || !patchSource.eventId || !patchSource.sourceRev) {
    return { ok: false, code: 'INVALID_LIFE_EVENT_REF' };
  }
  const card = resolveExplicitLifeActor(studioState, patchSource.actorId);
  if (!card) return { ok: false, code: 'LIFE_ACTOR_NOT_FOUND' };
  const currentBranch = resolveLifeCandidateBranch(card, preset || studioState?.preset || '', expectedBranch);
  if (currentBranch && patchSource.branch && patchSource.branch !== currentBranch) {
    return {
      ok: false,
      code: 'LIFE_EVENT_BRANCH_MISMATCH',
      currentBranch,
      sourceBranch: patchSource.branch,
    };
  }
  const entries = mergeTimelineEntries(card, preset || card.life?.branch || 'windblume');
  const ev = entries.find((item) => item && String(item.id) === String(patchSource.eventId));
  if (!ev) return { ok: false, code: 'LIFE_EVENT_NOT_FOUND' };
  if (!isLifeEntryPublic(ev)) return { ok: false, code: 'LIFE_EVENT_NOT_PUBLIC' };
  if (currentBranch && ev.branch && ev.branch !== currentBranch) {
    return {
      ok: false,
      code: 'LIFE_EVENT_BRANCH_MISMATCH',
      currentBranch,
      eventBranch: ev.branch,
    };
  }
  const liveRev = lifeEventSourceRev(ev, card.id);
  if (liveRev !== patchSource.sourceRev) {
    return {
      ok: false,
      code: 'LIFE_EVENT_STALE',
      liveRev,
      sourceRev: patchSource.sourceRev,
    };
  }
  return {
    ok: true,
    actorId: String(card.id || ''),
    eventId: String(ev.id),
    sourceRev: liveRev,
    branch: String(ev.branch || currentBranch || ''),
  };
}

export function resolveStoryWorkbench(state, {
  observer = 'author',
  actorId = '',
  purpose = 'inspect',
  providerState = {},
  studioState = null,
  activityCandidates = null,
  lifeCandidates = null,
  branch = '',
} = {}) {
  const s = ensureStoryWorkbenchState(state);
  const prov = checkStoryProvider(providerState);
  if (!prov.ok) return { ...prov, rev: s.rev, storyRev: storyProcessRevision(s) };
  const reg = buildStoryBackboneRegistry(providerState);
  const resolved = resolveBackbone(reg, {
    providerId: prov.providerId,
    observer: ['author', 'player', 'public', 'ally', 'rival', 'jean', 'diluc', 'venti', 'flora'].includes(observer) ? observer : 'player',
    scope: 'story_process',
    ref: { id: s.preset || 'windblume', kind: 'story_graph' },
    purpose,
  });
  if (!resolved.ok) return resolved;
  const rawStateForAudit = state;
  const view = projectStoryForObserver(s, { observer, actorId });
  const isAuthor = observer === 'author';
  const causalReport = inspectCausalOrder(state);
  const candidates = Array.isArray(activityCandidates)
    ? freeze(activityCandidates)
    : projectActivityEventCandidates(studioState, { observer, preset: s.preset, storyState: s });
  const lifeCands = Array.isArray(lifeCandidates)
    ? freeze(lifeCandidates)
    : projectLifeEventCandidates(studioState, { observer, actorId, preset: s.preset, storyState: s, branch });
  const lifeActors = listBindableLifeActors(studioState, { preset: s.preset });
  const storyFactorSummary = summarizeStoryFactors(s.storyFactors);
  return freeze({
    ok: true,
    backbone: resolved,
    provider: prov,
    view,
    storyFactors: freeze(cloneData(s.storyFactors)),
    storyFactorSummary,
    activityCandidates: candidates,
    lifeCandidates: lifeCands,
    lifeActors,
    lifeCandidateMeta: freeze({
      actorId: String(actorId || s.provenance?.linkedActorId || ''),
      branch: String(branch || ''),
      totalVisible: lifeCands.length,
    }),
    causalReport: isAuthor ? causalReport : {
      hasCycle: causalReport.hasCycle,
      hasTemporalAnomaly: causalReport.hasTemporalAnomaly,
      temporalAnomalyCount: causalReport.temporalAnomalies.length,
      causalDistinctFromPresentation: causalReport.causalDistinctFromPresentation,
      invertedRevealCount: causalReport.invertedReveals.length,
    },
    audit: isAuthor ? auditStoryProcess(rawStateForAudit) : { ok: true, syuzhetMode: s.syuzhetMode, structureMode: s.structureMode },
    historyCount: s.history.length,
    canUndo: isAuthor && s.history.length > 0,
    permissions: freeze({
      canEdit: isAuthor,
      canSeeHiddenFacts: isAuthor,
      canUndo: isAuthor && s.history.length > 0,
      standaloneMode: s.standaloneMode,
    }),
    storyRev: view.storyRev,
    rev: s.rev,
  });
}

function makeUndoSnapshot(state, reason = 'edit') {
  return freeze({
    snapId: `snap_${state.rev}_${storyDigest({ r: state.rev, reason, f: state.fabula.length, l: state.causalLinks.length })}`,
    rev: state.rev,
    reason: normText(reason, 64),
    syuzhetMode: state.syuzhetMode,
    structureMode: state.structureMode,
    standaloneMode: state.standaloneMode,
    fabula: cloneData(state.fabula),
    causalLinks: cloneData(state.causalLinks),
    presentationOrder: cloneData(state.presentationOrder),
    scriptDraft: state.scriptDraft,
    foreshadows: cloneData(state.foreshadows),
    authorOverrides: cloneData(state.authorOverrides),
    provenance: cloneData(state.provenance),
    storyFactors: cloneData(state.storyFactors),
  });
}

// Pure dry-run patch applicator (used by both planStoryEdit preview and applyStoryPlan commit).
function applyStoryPatchPure(state, patch = {}) {
  const op = String(patch?.op || '').trim();
  const s = ensureStoryWorkbenchState(state);
  let next = s;
  let summary = '';
  const explanations = [];
  const warnings = [];

  if (op === 'upsert_fact') {
    const rawId = cleanId(patch.id, `f_${s.fabula.length + 1}`);
    const existing = s.fabula.find((f) => f.id === rawId);
    const factText = normText(patch.fact ?? patch.text ?? existing?.fact, 220);
    if (!factText) return { ok: false, code: 'EMPTY_FACT_TEXT' };
    const entry = normalizeFactEntry({
      ...(existing || {}),
      ...patch,
      id: rawId,
      fact: factText,
      tick: patch.tick !== undefined ? patch.tick : (existing?.tick ?? s.fabula.length),
      visibility: patch.visibility
        ?? (patch.public === false ? 'author' : (patch.public === true ? 'public' : existing?.visibility ?? 'public')),
      source: patch.source ?? existing?.source ?? { type: 'author_hand', id: `author:${rawId}`, label: '作者手写' },
    }, s.fabula.length);
    const nextFabula = existing
      ? s.fabula.map((f) => (f.id === rawId ? entry : f))
      : [...s.fabula, entry].slice(-STORY_MAX_FACTS);
    const nextOrder = existing
      ? s.presentationOrder
      : [...s.presentationOrder, rawId];
    next = freeze({ ...s, fabula: freeze(nextFabula), presentationOrder: freeze(nextOrder) });
    summary = existing ? `更新事实「${rawId}」` : `新增事实「${rawId}」`;
    explanations.push(`事实「${rawId}」可见性=${entry.visibility}，时间拍=${entry.tick}，来源=${entry.source.type}`);
    if (!existing) explanations.push('新事实默认追加到呈现顺序末尾，不会破坏现有倒叙/悬疑编排。');
  } else if (op === 'delete_fact') {
    const id = cleanId(patch.id, '');
    if (!s.fabula.some((f) => f.id === id)) return { ok: false, code: 'UNKNOWN_FACT' };
    const removedLinks = s.causalLinks.filter((l) => l.from === id || l.to === id);
    const nextFabula = s.fabula.filter((f) => f.id !== id);
    const nextLinks = s.causalLinks.filter((l) => l.from !== id && l.to !== id);
    const nextOrder = s.presentationOrder.filter((fid) => fid !== id);
    next = freeze({
      ...s,
      fabula: freeze(nextFabula),
      causalLinks: freeze(nextLinks),
      presentationOrder: freeze(nextOrder),
    });
    summary = `删除事实「${id}」（联动移除 ${removedLinks.length} 条因果边）`;
    if (removedLinks.length > 0) warnings.push(`已清理引用「${id}」的 ${removedLinks.length} 条因果边，避免悬空连接。`);
    explanations.push('删除可通过撤销恢复。');
  } else if (op === 'upsert_causal_link') {
    const link = normalizeCausalLink(patch, s.causalLinks.length);
    if (!link) return { ok: false, code: 'INVALID_CAUSAL_LINK' };
    if (!s.fabula.some((f) => f.id === link.from) || !s.fabula.some((f) => f.id === link.to)) {
      return { ok: false, code: 'UNKNOWN_LINK_ENDPOINT' };
    }
    const existing = s.causalLinks.find((l) => l.id === link.id);
    const nextLinks = existing
      ? s.causalLinks.map((l) => (l.id === link.id ? link : l))
      : [...s.causalLinks, link].slice(-STORY_MAX_LINKS);
    next = freeze({ ...s, causalLinks: freeze(nextLinks) });
    summary = `${existing ? '更新' : '添加'}因果连线 ${link.from} —[${link.kind}]→ ${link.to}`;
    explanations.push('因果连线独立于成片/阅读呈现顺序（Syuzhet），不会重排剧本。');
    const report = inspectCausalOrder(next);
    if (report.hasCycle) warnings.push(`检测到因果环路：${report.cycleNodes.join(' → ')}（建议改为 contradicts 或调整方向）。`);
    for (const anomaly of report.temporalAnomalies) {
      if (anomaly.linkId === link.id) {
        warnings.push(
          `因果时间倒置（CAUSAL_TIME_REVERSED）：${anomaly.from}（拍 ${anomaly.fromTick}）` +
          `晚于 ${anomaly.to}（拍 ${anomaly.toTick}），请核对方向或事实拍号（呈现顺序仍可独立倒叙）。`,
        );
      }
    }
  } else if (op === 'delete_causal_link') {
    const id = cleanId(patch.id, '');
    if (!s.causalLinks.some((l) => l.id === id)) return { ok: false, code: 'UNKNOWN_CAUSAL_LINK' };
    next = freeze({ ...s, causalLinks: freeze(s.causalLinks.filter((l) => l.id !== id)) });
    summary = `移除因果连线「${id}」`;
    explanations.push('仅移除因果关系，不改动事实正文与呈现顺序。');
  } else if (op === 'set_presentation_order') {
    const rawOrder = Array.isArray(patch.order) ? patch.order : null;
    if (!rawOrder || rawOrder.length === 0) return { ok: false, code: 'INVALID_PRESENTATION_ORDER' };
    const factIds = new Set(s.fabula.map((f) => f.id));
    const seen = new Set();
    const cleaned = [];
    for (const rid of rawOrder) {
      const id = cleanId(rid, '');
      if (factIds.has(id) && !seen.has(id)) { seen.add(id); cleaned.push(id); }
    }
    for (const f of s.fabula) if (!seen.has(f.id)) cleaned.push(f.id);
    next = freeze({ ...s, presentationOrder: freeze(cleaned) });
    summary = `更新呈现顺序（${cleaned.join(' → ')}）`;
    explanations.push('仅调整读者/成片呈现顺序，不改写 Fabula 时间拍与因果图。');
    const report = inspectCausalOrder(next);
    if (report.invertedReveals.length > 0) {
      explanations.push(`形成 ${report.invertedReveals.length} 处倒叙/提前揭示（呈现早于因果起点）。`);
    }
  } else if (op === 'set_syuzhet_mode') {
    const out = setSyuzhetMode(s, patch.mode);
    if (!out.ok) return out;
    let nextOrder = [...s.fabula];
    if (patch.mode === 'mystery') nextOrder.reverse();
    else if (patch.mode === 'dramatic_irony') {
      nextOrder.sort((a, b) => Number(a.public) - Number(b.public) || a.tick - b.tick);
    } else {
      nextOrder.sort((a, b) => a.tick - b.tick);
    }
    next = freeze({ ...out.state, presentationOrder: freeze(nextOrder.map((f) => f.id)) });
    summary = `切换叙事编排为「${patch.mode}」并同步推荐呈现顺序`;
    explanations.push('底层事实与因果连线保持不变。');
  } else if (op === 'set_script_draft') {
    if (typeof patch.scriptDraft !== 'string') return { ok: false, code: 'INVALID_SCRIPT_DRAFT' };
    next = freeze({ ...s, scriptDraft: patch.scriptDraft.slice(0, 8000) });
    summary = '更新剧本草稿正文';
    explanations.push('草稿可单独保存或送往演出制作（独立作品），不自动覆写原世界数据。');
  } else if (op === 'set_standalone_mode') {
    const enabled = Boolean(patch.enabled);
    next = freeze({
      ...s,
      standaloneMode: enabled,
      provenance: freeze({ ...s.provenance, mode: enabled ? 'standalone_hand_authored' : 'hybrid' }),
    });
    summary = enabled ? '切换为独立手写模式（不依赖世界/模型）' : '切换为联动模式';
    explanations.push(enabled ? '所有编辑与预演纯本地完成，不调用外部模型或世界仿真。' : '允许引用世界/角色证据来源。');
  } else if (op === 'upsert_foreshadow') {
    const out = upsertForeshadow(s, patch);
    if (!out.ok) return out;
    next = out.state;
    summary = `${out.entry.status === 'paid_off' ? '回收' : '记录'}伏笔「${out.entry.id}」`;
    explanations.push('伏笔台账与事实图并行维护。');
  } else if (op === 'update_bdi') {
    const out = updateCharacterBdi(s, patch);
    if (!out.ok) return out;
    next = out.state;
    summary = `更新角色「${out.character.name}」BDI 动机与盲区`;
    explanations.push('仅更新叙事约束表，不擅自改动世界仿真存档。');
  } else if (op === 'add_override') {
    const out = addAuthorOverride(s, patch.rule);
    if (!out.ok) return out;
    next = out.state;
    summary = '新增作者纠偏红线';
    explanations.push('后续编译提示词将强制附带该红线。');
  } else if (op === 'set_story_factors') {
    if (!Array.isArray(patch.factors)) return { ok: false, code: 'INVALID_STORY_FACTORS' };
    const normalized = normalizeStoryFactorsList(patch.factors);
    if (patch.factors.length > 0 && normalized.length === 0) {
      return { ok: false, code: 'INVALID_STORY_FACTORS' };
    }
    let nextFactors = normalized;
    if (patch.mode === 'merge') {
      const merged = new Map(s.storyFactors.map((item) => [item.id, item]));
      for (const item of normalized) merged.set(item.id, item);
      nextFactors = freeze([...merged.values()].slice(0, STORY_MAX_FACTORS));
    }
    next = freeze({ ...s, storyFactors: nextFactors });
    summary = `更新结构化故事因子（共 ${nextFactors.length} 条）`;
    explanations.push('结构化因子已写入权威 story state，并由 resolveStoryWorkbench 读取。');
  } else if (op === 'undo') {
    if (s.history.length === 0) return { ok: false, code: 'NOTHING_TO_UNDO' };
    const snap = s.history[s.history.length - 1];
    next = freeze({
      ...s,
      syuzhetMode: snap.syuzhetMode,
      structureMode: snap.structureMode,
      standaloneMode: snap.standaloneMode,
      fabula: freeze(snap.fabula.map((f, i) => normalizeFactEntry(f, i))),
      causalLinks: freeze(snap.causalLinks.map((l, i) => normalizeCausalLink(l, i)).filter(Boolean)),
      presentationOrder: freeze([...snap.presentationOrder]),
      scriptDraft: snap.scriptDraft,
      foreshadows: freeze(snap.foreshadows),
      authorOverrides: freeze(snap.authorOverrides),
      provenance: freeze(snap.provenance),
      storyFactors: normalizeStoryFactorsList(snap.storyFactors),
      history: freeze(s.history.slice(0, -1)),
    });
    summary = `撤销至 rev ${snap.rev}（${snap.reason}）`;
    explanations.push('已恢复上一确认快照，未丢失当前历史之前的记录。');
  } else if (op === 'restore_snapshot') {
    const targetSnapId = String(patch.snapId || '').trim();
    const snap = s.history.find((h) => h.snapId === targetSnapId);
    if (!snap) return { ok: false, code: 'SNAPSHOT_NOT_FOUND' };
    next = freeze({
      ...s,
      syuzhetMode: snap.syuzhetMode,
      structureMode: snap.structureMode,
      standaloneMode: snap.standaloneMode,
      fabula: freeze(snap.fabula.map((f, i) => normalizeFactEntry(f, i))),
      causalLinks: freeze(snap.causalLinks.map((l, i) => normalizeCausalLink(l, i)).filter(Boolean)),
      presentationOrder: freeze([...snap.presentationOrder]),
      scriptDraft: snap.scriptDraft,
      foreshadows: freeze(snap.foreshadows),
      authorOverrides: freeze(snap.authorOverrides),
      provenance: freeze(snap.provenance),
      storyFactors: normalizeStoryFactorsList(snap.storyFactors),
    });
    summary = `恢复快照 ${snap.snapId}（rev ${snap.rev}）`;
    explanations.push('恢复操作本身也会生成新版本与新快照，便于再次回退。');
  } else {
    return { ok: false, code: 'INVALID_STORY_OP' };
  }

  return { ok: true, state: next, summary, explanations, warnings };
}

// Compute explained diff between current state and candidate preview (strictly zero writes).
export function planStoryEdit(state, patch = {}, {
  expectedStoryRev = null,
  observer = 'author',
  providerState = {},
  seed = 'story-plan-v1',
} = {}) {
  const s = ensureStoryWorkbenchState(state);
  const prov = checkStoryProvider(providerState);
  if (!prov.ok) return { ...prov, currentRev: storyProcessRevision(s) };
  if (observer !== 'author') return { ok: false, code: 'FORBIDDEN_OBSERVER', observer };
  const currentRev = storyProcessRevision(s);
  if (expectedStoryRev && expectedStoryRev !== currentRev) {
    return { ok: false, code: 'STALE_STORY_PROCESS', currentRev, expectedStoryRev };
  }
  const trial = applyStoryPatchPure(s, patch);
  if (!trial.ok) return { ...trial, currentRev };

  const reg = buildStoryBackboneRegistry(providerState);
  const resolved = resolveBackbone(reg, {
    providerId: prov.providerId,
    observer: 'author',
    scope: 'story_process',
    ref: { id: s.preset || 'windblume', kind: 'story_graph' },
    purpose: 'plan',
  });
  const backbonePlan = planBackbone(resolved, { patch, currentRev }, {
    ruleVersion: STORY_PROCESS_MODULE_VERSION,
    at: s.rev,
    seed,
  });
  if (!backbonePlan.ok) return backbonePlan;

  const beforeCausal = inspectCausalOrder(s);
  const afterCausal = inspectCausalOrder(trial.state);
  const beforeHidden = s.fabula.filter((f) => !f.public).length;
  const afterHidden = trial.state.fabula.filter((f) => !f.public).length;
  const candidateRev = storyProcessRevision(freeze({ ...trial.state, rev: s.rev + 1 }));

  return freeze({
    ok: true,
    previewOnly: true,
    planId: backbonePlan.planId,
    plan: backbonePlan.plan,
    currentRev,
    candidateRev,
    baseRev: s.rev,
    summary: trial.summary,
    explanations: freeze(trial.explanations),
    warnings: freeze(trial.warnings),
    diff: freeze({
      factDelta: trial.state.fabula.length - s.fabula.length,
      linkDelta: trial.state.causalLinks.length - s.causalLinks.length,
      hiddenFactDelta: afterHidden - beforeHidden,
      presentationChanged: JSON.stringify(s.presentationOrder) !== JSON.stringify(trial.state.presentationOrder),
      scriptChanged: s.scriptDraft !== trial.state.scriptDraft,
      beforeOrder: s.presentationOrder,
      afterOrder: trial.state.presentationOrder,
      invertedRevealDelta: afterCausal.invertedReveals.length - beforeCausal.invertedReveals.length,
      temporalAnomalyDelta: afterCausal.temporalAnomalies.length - beforeCausal.temporalAnomalies.length,
      hasTemporalAnomalyAfter: afterCausal.hasTemporalAnomaly,
      hasCycleAfter: afterCausal.hasCycle,
    }),
    candidateView: projectStoryForObserver(trial.state, { observer: 'author' }),
    causalReportAfter: afterCausal,
  });
}

// Confirm & apply a previously planned story edit with canonical server plan verification,
// version check and idempotent receipt. Never trusts client-supplied plan fields or hashes.
export function applyStoryPlan(state, {
  plan = null,
  commandId = '',
  expectedStoryRev = null,
  authorization = null,
  priorReceipt = null,
  providerState = {},
} = {}) {
  const s = ensureStoryWorkbenchState(state);
  const prov = checkStoryProvider(providerState);
  if (!prov.ok) return { ...prov, state: s };
  if (authorization?.observer !== 'author') return { ok: false, code: 'AUTHORIZATION_REQUIRED', state: s };
  const currentRev = storyProcessRevision(s);

  const backboneRes = applyBackbone({
    plan,
    commandId,
    targetVersion: expectedStoryRev || plan?.input?.currentRev || currentRev,
    authorization,
    priorReceipt,
  });
  if (!backboneRes.ok) return { ...backboneRes, state: s };
  if (backboneRes.replayed) {
    return freeze({
      ok: true,
      replayed: true,
      state: s,
      receipt: backboneRes.receipt,
      storyRev: currentRev,
      rev: s.rev,
    });
  }

  const expected = expectedStoryRev || plan?.input?.currentRev;
  if (!expected || expected !== currentRev) {
    return { ok: false, code: 'STALE_STORY_PROCESS', currentRev, expectedStoryRev: expected, state: s };
  }
  const patch = plan?.input?.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'INVALID_PLAN_PATCH', state: s };
  }

  // Recompute the canonical server plan from authoritative state, provider, seed, version and scope.
  // Reject any forged planId, tampered input/patch, mismatched ref/scope/provider/versions or seed.
  if (plan?.schema !== 'p1.backbone_plan.v1' || typeof plan?.planId !== 'string' || !plan.planId.trim()) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'invalid_plan_envelope', state: s };
  }
  if (plan.providerId !== prov.providerId) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'provider_mismatch', state: s };
  }
  if (plan.providerVersion !== prov.version || plan.ruleVersion !== STORY_PROCESS_MODULE_VERSION) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'version_mismatch', state: s };
  }
  if (plan.scope !== 'story_process') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'scope_mismatch', state: s };
  }
  if (plan.at !== s.rev) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'base_rev_mismatch', state: s };
  }
  if (typeof plan.seed !== 'string') {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'seed_invalid', state: s };
  }
  const canonical = planStoryEdit(s, patch, {
    expectedStoryRev: expected,
    observer: 'author',
    providerState,
    seed: plan.seed,
  });
  if (!canonical.ok) return { ...canonical, state: s };
  if (canonical.planId !== plan.planId || stableJson(canonical.plan) !== stableJson(plan)) {
    return { ok: false, code: 'PLAN_TAMPERED', reason: 'canonical_plan_mismatch', state: s };
  }

  const canonicalPatch = canonical.plan.input.patch;
  const trial = applyStoryPatchPure(s, canonicalPatch);
  if (!trial.ok) return { ...trial, state: s };

  const isUndo = canonicalPatch.op === 'undo';
  const nextHistory = isUndo
    ? trial.state.history
    : freeze([...s.history, makeUndoSnapshot(s, canonicalPatch.op)].slice(-STORY_MAX_HISTORY));
  const nextState = freeze({
    ...trial.state,
    rev: s.rev + 1,
    history: nextHistory,
  });
  const afterRev = storyProcessRevision(nextState);
  const receipt = freeze({
    ...backboneRes.receipt,
    planId: canonical.planId,
    committed: true,
    op: canonicalPatch.op,
    summary: trial.summary,
    baseRev: currentRev,
    afterRev,
    rev: nextState.rev,
  });
  return freeze({
    ok: true,
    replayed: false,
    state: nextState,
    receipt,
    summary: trial.summary,
    warnings: trial.warnings,
    storyRev: afterRev,
    rev: nextState.rev,
  });
}

// Compile a draft or publicly shareable payload suitable for creating an independent director work.
// Author draft export keeps full author-editable text & provenance metadata.
// Public/actor share export strictly filters by observer permissions and never leaks scriptDraft,
// hidden facts, or private provenance metadata through fallback paths.
export function compileDirectorDraftFromStory(state, {
  title = '',
  observer = 'author',
  factIds = null,
  exportMode = null,
} = {}) {
  const s = ensureStoryWorkbenchState(state);
  const requestedObs = String(observer || 'author').trim().toLowerCase() || 'author';
  const mode = exportMode === 'public_share' || exportMode === 'author_draft'
    ? exportMode
    : (requestedObs === 'author' ? 'author_draft' : 'public_share');
  if (mode === 'author_draft' && requestedObs !== 'author') {
    return { ok: false, code: 'FORBIDDEN_EXPORT_MODE', observer: requestedObs, exportMode: mode };
  }
  const effectiveObserver = mode === 'public_share' && requestedObs === 'author' ? 'public' : requestedObs;
  const view = projectStoryForObserver(s, { observer: effectiveObserver });
  const isAuthorDraft = mode === 'author_draft' && effectiveObserver === 'author';
  const chosenIds = Array.isArray(factIds) && factIds.length > 0 ? new Set(factIds.map((id) => cleanId(id, ''))) : null;
  const facts = view.orderedPresentation.filter((f) => (!chosenIds || chosenIds.has(f.id)));

  // Author draft may fall back to s.scriptDraft when no fact IDs match; public/actor export MUST NEVER fall back to scriptDraft.
  const lines = isAuthorDraft
    ? (facts.length > 0
      ? facts.map((f) => f.fact)
      : String(view.scriptDraft || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
    : facts.map((f) => f.fact);
  const scriptText = lines.join('\n').trim();
  if (!scriptText) return { ok: false, code: isAuthorDraft ? 'EMPTY_STORY_DRAFT' : 'NO_SHAREABLE_PUBLIC_FACTS' };

  const docTitle = normText(title || `${s.preset === 'dsmp_s2' ? 'DSMP' : '风花节'} · ${isAuthorDraft ? '故事草稿' : '公开分享稿'} rev${s.rev}`, 80);
  if (isAuthorDraft) {
    const factSources = freeze(
      facts
        .filter((f) => f?.source?.type && f.source.type !== 'author_hand')
        .map((f) => freeze({
          factId: f.id,
          source: f.source,
          actorId: f.actorId || '',
          tick: f.tick,
          visibility: f.visibility,
        })),
    );
    return freeze({
      ok: true,
      exportMode: 'author_draft',
      title: docTitle,
      text: scriptText,
      sourceMeta: freeze({
        kind: 'story_process_draft',
        exportMode: 'author_draft',
        storyRev: view.storyRev,
        rev: s.rev,
        syuzhetMode: s.syuzhetMode,
        standaloneMode: s.standaloneMode,
        observer: 'author',
        factIds: freeze(facts.map((f) => f.id)),
        factSources,
        causalLinkCount: view.causalLinks.length,
        hiddenFactExcluded: view.hiddenFactCount,
      }),
    });
  }

  // Public/actor shareable export: allowlisted minimal metadata only; no hidden counts, no private source ids/labels.
  const publicFactSources = freeze(
    facts
      .filter((f) => f?.source?.type && f.source.type !== 'author_hand')
      .map((f) => freeze({
        factId: f.id,
        sourceType: f.source.type,
        sourceId: f.source.id,
        sourceLabel: f.source.label,
        ...(f.source.actorId ? { actorId: f.source.actorId } : {}),
        ...(f.source.eventId ? { eventId: f.source.eventId } : {}),
        ...(f.source.sourceRev ? { sourceRev: f.source.sourceRev } : {}),
        ...(f.source.branch ? { branch: f.source.branch } : {}),
        tick: f.tick,
        visibility: 'public',
      })),
  );
  return freeze({
    ok: true,
    exportMode: 'public_share',
    title: docTitle,
    text: scriptText,
    sourceMeta: freeze({
      kind: 'story_process_public_share',
      exportMode: 'public_share',
      syuzhetMode: s.syuzhetMode,
      standaloneMode: s.standaloneMode,
      observer: view.observer,
      factIds: freeze(facts.map((f) => f.id)),
      factSources: publicFactSources,
    }),
  });
}
