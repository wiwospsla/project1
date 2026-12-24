// src/core/vibe_compiler.mjs - Bidirectional Vibe <-> Mechanism compiler (zero external deps).
// Translates any freeform creative feeling / AU prompt into previewable, non-binary Stock/Flow/Gate
// patches on top of timescale_engine & entity_cards — AND translates numeric state back into plain vibe.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import { recommendGamelet } from './gamelet_engine.mjs';

const VIBE_PATTERNS = Object.freeze([
  {
    id: 'repressed_attachment',
    re: /克制|嘴硬|暗恋|冷硬|护短|怕欠|压抑|温柔.*控制|控制欲|占有|怕被抛弃/,
    label: '克制拉扯 / 表面与底里反差',
    actorOverrides: { autonomy: 78, loyalty: 82, selfProtect: 74, safety: 42, alertness: 52 },
    pulses: [
      { key: 'arousal', delta: 14, reason: '克制下的暗流张力' },
      { key: 'exposure', delta: -6, reason: '刻意压住真实情绪' },
    ],
    relationSeed: { trust: 62, resentment: 14, debt: 8, familiarity: 55 },
    suggestedFlows: [
      { channel: 'silence', weight: 0.72, delay: 1, fidelity: 0.65, note: '沉默被对方读成疏远，放大信息差' },
    ],
    suggestedCustomAxis: { id: 'restraint', label: '克制蓄压', layer: 'L1', baseline: 35, value: 55, tau: 16 },
    defenseHint: '用冷静/玩笑/转移话题包装真实的在意，越靠近越收紧分寸',
    gameletHint: 'beat_tension',
  },
  {
    id: 'epistemic_mystery',
    re: /撒谎|隐瞒|背叛|密信|谣言|调查|伪造|栽赃|悬疑|信息差|不知|误会|罗生门/,
    label: '信息差悬疑 / 误读与核验',
    actorOverrides: { pact: 80, alertness: 62, exposure: 35, safety: 46 },
    pulses: [
      { key: 'alertness', delta: 20, reason: '怀疑信号触发戒备' },
      { key: 'exposure', delta: 10, reason: '线索外泄风险上升' },
    ],
    sceneOverrides: { rumor: 58, surveillance: 64, alertLevel: 50 },
    suggestedFlows: [
      { channel: 'rumor', weight: 0.68, delay: 2, fidelity: 0.60, note: '传闻经转述失真，延迟 2 拍引爆误判' },
    ],
    suggestedCustomAxis: { id: 'suspicion_pool', label: '疑心余波', layer: 'L1', baseline: 15, value: 45, tau: 18 },
    defenseHint: '不轻信口头保证，暗中核对细节与不在场证据',
    gameletHint: 'progress_clocks',
  },
  {
    id: 'institutional_pressure',
    re: /制度|议会|公堂|戒严|权谋|阵营|规则|逼迫|站队|背锅|封口|舆论|大局/,
    label: '制度压迫 / 正式规则 ⊥ 潜规则',
    actorOverrides: { autonomy: 85, order: 42, resolve: 78, dignity: 74 },
    pulses: [
      { key: 'arousal', delta: 18, reason: '外部制度施压逼表态' },
      { key: 'dignity', delta: -8, reason: '程序与道德债权挤压自主空间' },
    ],
    sceneOverrides: { surveillance: 72, alertLevel: 60, reputation: 40 },
    suggestedFlows: [
      { channel: 'institution', weight: 0.75, delay: 1, fidelity: 0.85, note: '公开规则压迫个体，催生沉默退出或反制' },
    ],
    suggestedCustomAxis: { id: 'legitimacy', label: '合法性筹码', layer: 'L3', baseline: 55, value: 45, tau: 90 },
    defenseHint: '拒绝接受模糊恩情与口头大局，要求明码标价的边界与代价',
    gameletHint: 'wits_duel',
  },
  {
    id: 'daily_healing',
    re: /日常|雨夜|茶|炉火|陪坐|休息|照顾|修|治愈|慢热|并肩|散步/,
    label: '日常蓄温 / 慢热修复与留白',
    actorOverrides: { safety: 68, belonging: 62, fatigue: 25, arousal: 18 },
    pulses: [
      { key: 'fatigue', delta: -12, reason: '短暂安宁缓解连续消耗' },
      { key: 'safety', delta: 10, reason: '低威胁环境允许卸下部分防备' },
    ],
    sceneOverrides: { noise: 15, heat: 20, light: 48 },
    suggestedFlows: [
      { channel: 'direct', weight: 0.40, delay: 1, fidelity: 0.90, note: '细小照顾慢速渗透，降低戒备但保留旧伤记忆' },
    ],
    suggestedCustomAxis: { id: 'warmth_residue', label: '旧日余温', layer: 'L1', baseline: 20, value: 38, tau: 22 },
    defenseHint: '虽然语气温和，但触碰旧事关键词仍会瞬间抬高戒备',
    gameletHint: 'beat_tension',
  },
]);

// Compile any freeform feeling/AU prompt into an inspectable, non-binary mechanism patch.
export function compileVibeToPatch(vibeText = '', { actorId = 'oc_1', sceneId = 'sc_1' } = {}) {
  const txt = String(vibeText || '').trim();
  if (!txt) return { ok: false, code: 'EMPTY_VIBE' };

  const matched = VIBE_PATTERNS.filter((p) => p.re.test(txt));
  const picked = matched.length > 0 ? matched : [VIBE_PATTERNS[0]];

  const actorOverrides = {};
  const sceneOverrides = {};
  const pulses = [];
  const suggestedFlows = [];
  const customAxes = [];
  const hints = [];
  let relationSeed = null;

  for (const pat of picked) {
    Object.assign(actorOverrides, pat.actorOverrides || {});
    Object.assign(sceneOverrides, pat.sceneOverrides || {});
    for (const pl of pat.pulses || []) pulses.push({ ...pl, stockId: `${actorId}.${pl.key}` });
    for (const fl of pat.suggestedFlows || []) suggestedFlows.push({ ...fl });
    if (pat.suggestedCustomAxis) customAxes.push({ ...pat.suggestedCustomAxis });
    if (pat.defenseHint) hints.push(pat.defenseHint);
    if (pat.relationSeed && !relationSeed) relationSeed = { ...pat.relationSeed };
  }

  const gameletRec = matched.length > 0 && matched[0].gameletHint
    ? { type: matched[0].gameletHint, reason: `匹配氛围「${matched[0].label}」，推荐对应非二分桌面` }
    : recommendGamelet({ intentText: txt });
  return {
    ok: true,
    schema: 'p1.vibe_patch.v1',
    input: txt,
    actorId,
    sceneId,
    matchedProfiles: picked.map((p) => ({ id: p.id, label: p.label })),
    actorOverrides,
    sceneOverrides,
    pulses,
    relationSeed: relationSeed || { trust: 50, resentment: 8, debt: 0, familiarity: 20 },
    suggestedFlows,
    customAxes,
    defenseHint: hints[0] || '',
    recommendedGamelet: gameletRec,
    isFallbackGuess: matched.length === 0,
    note: matched.length === 0
      ? '未命中特定关键词，已给出默认“克制拉扯”可调补丁；你可以直接改数值后再应用。'
      : `已识别 ${matched.length} 类复合氛围，合并成单一非二分机制补丁（可微调后再落盘）。`,
  };
}

// Reverse mapping: translate current numeric L0-L3 stocks back into a concise plain-language vibe readout.
export function describeVibeFromState({ actor = null, scene = null } = {}) {
  const tags = [];
  if (actor?.dynamics?.stocks) {
    const st = actor.dynamics.stocks;
    const ar = st[`${actor.id}.arousal`]?.value ?? 20;
    const sf = st[`${actor.id}.safety`]?.value ?? 60;
    const ex = st[`${actor.id}.exposure`]?.value ?? 20;
    const ft = st[`${actor.id}.fatigue`]?.value ?? 10;
    if (ar >= 65) tags.push('绷到防御临界（随时冷处理或反击）');
    else if (ar >= 45) tags.push('表面克制但暗流已起');
    else tags.push('呼吸平稳、暂未亮出底刺');
    if (sf <= 40) tags.push('安全感缺口大（易把沉默读成敌意）');
    if (ex >= 55) tags.push('底牌暴露风险偏高');
    if (ft >= 45) tags.push('连续消耗导致疲惫，容错下降');
    const ambiv = Object.values(actor.relations || {}).find((r) => (r.trust || 0) >= 50 && (r.resentment || 0) >= 12);
    if (ambiv) tags.push(`并存拉扯：信任 ${ambiv.trust} ⊥ 怨恨 ${ambiv.resentment}`);
  }
  if (scene?.dynamics?.stocks) {
    const st = scene.dynamics.stocks;
    const rm = st[`${scene.id}.rumor`]?.value ?? 15;
    const al = st[`${scene.id}.alertLevel`]?.value ?? 20;
    if (rm >= 50) tags.push(`场域传闻沸腾(${Math.round(rm)})`);
    if (al >= 55) tags.push(`耳目戒备偏高(${Math.round(al)})`);
  }
  return {
    ok: true,
    tags,
    summary: tags.length > 0 ? tags.join(' ｜ ') : '风平浪静，适合日常铺垫或埋伏笔',
  };
}
