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

import { createDsmpStoryProcessState } from './story_process_presets.mjs';
export { createDsmpStoryProcessState };

const CLEAN_VIEWS = new Set(['chronological', 'mystery', 'dramatic_irony', 'rashomon']);
const VALID_STRUCTURE_MODES = new Set(['conflict', 'kishotenketsu']);
const VALID_LEVERS = new Set(['exit', 'voice', 'loyalty']);
const MAX_ITEMS = 32;

const freeze = (v) => Object.freeze(v);
const normText = (s, max = 140) => String(s ?? '').trim().slice(0, max);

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
    warnings: freeze(warnings),
  });
}

// Compile the externalized storytelling table into a crisp steering block for ANY LLM prompt.
export function compileStorySteeringBlock(state, { activeActorId = '' } = {}) {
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
  return lines.join('\n');
}
