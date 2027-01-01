// src/core/gamelet_engine.mjs - Non-binary Encounter Gamelet Protocol for ANY dramatic beat.
// Pure zero-dependency Node ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Strictly forbids binary win/lose or single affection+/- collapse! Every action emits:
//   - position (controlled | risky | desperate) x effect (limited | standard | great)
//   - multi-dimensional cost/gain vector (clocks, trust/resentment, exposure, fatigue, dignity, residual)
// Implements 3 core non-binary tabletop archetypes directly attachable to ActorCard & SceneCard:
//   1. progress_clocks : Parallel competing clocks + Devil's Bargain (gain w/ guaranteed side-effect) + Flashback
//   2. wits_duel       : Simultaneous hidden-choice matrix (press/guard/feint/reframe) -> compromise/concession
//   3. beat_tension    : Expression mode (direct/oblique/silence/humor/approach) x tact -> 4 orthogonal curves

import { injectPulse } from './timescale_engine.mjs';
import { createDuelState, stepDuelTurn, PLAYER_ACTIONS } from './duel_layer_b.mjs';

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(v) * 100) / 100));

export const GAMELET_TYPES = Object.freeze(['progress_clocks', 'wits_duel', 'beat_tension', 'tactical_duel']);

// Recommend the best non-binary gamelet from live scene/actor context (zero binary gate).
export function launchGamelet({ type, title, partnerId = null, activityContext = null } = {}, actorId = null, sceneId = null) {
  const factories = { progress_clocks: createClocksGamelet, wits_duel: createWitsDuelGamelet,
    beat_tension: createBeatTensionGamelet, tactical_duel: createTacticalDuelGamelet };
  const create = Object.hasOwn(factories, type) ? factories[type] : createClocksGamelet;
  const base = { ...create({ title }), actorId, sceneId };
  if (partnerId !== null && partnerId !== undefined && partnerId !== '') base.partnerId = partnerId;
  if (activityContext && typeof activityContext === 'object') {
    base.activityContext = { ...activityContext };
  }
  return base;
}

// Automatic launches keep the live encounter; explicit starts park it for later resumption.
export function scheduleGamelets(state, requests, actorId, sceneId, manual = false) {
  const pendingGamelets = [...(state.pendingGamelets || [])];
  let activeGamelet = state.activeGamelet;
  let nextGameletSeq = state.nextGameletSeq || 1;
  const identify = g => g.instanceId ? g : { ...g, instanceId: `enc_${nextGameletSeq++}` };
  for (const request of requests) {
    if (activeGamelet && !activeGamelet.settled) activeGamelet = identify(activeGamelet);
    const incoming = identify(launchGamelet(request, actorId, sceneId));
    if (manual && activeGamelet && !activeGamelet.settled) pendingGamelets.push(identify(activeGamelet));
    if (manual || (!pendingGamelets.length && (!activeGamelet || activeGamelet.settled))) activeGamelet = incoming;
    else pendingGamelets.push(incoming);
  }
  return { activeGamelet, pendingGamelets, nextGameletSeq };
}

export function resumeGamelet(state, instanceId) {
  const queue = [...(state.pendingGamelets || [])];
  const index = queue.findIndex(g => g.instanceId === instanceId && !g.settled);
  if (!instanceId || index < 0) return { ok: false, code: 'UNKNOWN_ENCOUNTER' };
  const [activeGamelet] = queue.splice(index, 1);
  if (state.activeGamelet && !state.activeGamelet.settled) queue.push(state.activeGamelet);
  return { ok: true, state: { ...state, activeGamelet, pendingGamelets: queue } };
}

export function recommendGamelet({ actors = [], scene = null, intentText = '' } = {}) {
  const txt = String(intentText || '');
  if (/潜入|倒计时|追查|排查|赶在|来不及|漏洞|扩散/.test(txt)) {
    return { type: 'progress_clocks', reason: '检测到竞速/多重压力窗口，推荐「多钟竞速」' };
  }
  if (/质问|辩论|谈判|摊牌|对峙|反驳|筹码|交易|公堂/.test(txt)) {
    return { type: 'wits_duel', reason: '检测到立场对抗与暗招博弈，推荐「心理暗出矩阵」' };
  }
  const hasAmbiv = actors.some((a) => Object.values(a.relations || {}).some((r) => (r.trust || 0) >= 45 && (r.resentment || 0) >= 10));
  if (hasAmbiv || /试探|安慰|道歉|重逢|旧事|沉默|拉扯/.test(txt)) {
    return { type: 'beat_tension', reason: '存在并存拉扯或情绪试探，推荐「互动张力四曲线」' };
  }
  const alert = scene?.dynamics?.stocks?.[`${scene?.id}.alertLevel`]?.value ?? 0;
  if (alert >= 50) return { type: 'progress_clocks', reason: '场景警戒偏高，推荐「多钟竞速」' };
  return { type: 'beat_tension', reason: '默认启用非二分「互动张力四曲线」' };
}

// 1. Blades-in-the-Dark style Progress Clocks (multiple competing clocks + Devil's Bargain + Flashback).
export function createClocksGamelet({
  id = 'g_clocks',
  title = '多重局势时钟',
  position = 'risky',
  effect = 'standard',
  clocks = [
    { id: 'goal', label: '查明真相/推进目标', filled: 0, size: 6, role: 'advance' },
    { id: 'suspicion', label: '对方起疑', filled: 0, size: 4, role: 'pressure' },
    { id: 'exposure', label: '底牌暴露', filled: 0, size: 4, role: 'cost' },
  ],
} = {}) {
  return {
    id,
    type: 'progress_clocks',
    title,
    position,
    effect,
    clocks: clocks.map((c) => ({ ...c, filled: Math.max(0, Math.min(c.size, Number(c.filled) || 0)) })),
    bargainsTaken: [],
    flashbacksUsed: [],
    settled: false,
    log: [],
  };
}

export function stepClocksGamelet(g, {
  move = 'push',
  targetClockId = 'goal',
  pressureClockId = 'suspicion',
  bargainNote = '',
  flashbackNote = '',
} = {}) {
  if (!g || g.type !== 'progress_clocks') return { ok: false, code: 'INVALID_GAMELET' };
  const clocks = g.clocks.map((c) => ({ ...c }));
  const target = clocks.find((c) => c.id === targetClockId) || clocks[0];
  const pressure = clocks.find((c) => c.id === pressureClockId && c.id !== target?.id) || null;
  const exposure = clocks.find((c) => c.role === 'cost' && c.id !== target?.id) || null;
  const bargains = [...g.bargainsTaken];
  const flashbacks = [...g.flashbacksUsed];
  const costVector = { arousal: 0, exposure: 0, fatigue: 0, debt: 0, resentment: 0, safety: 0 };
  let note = '';

  if (move === 'push') {
    const gain = g.effect === 'great' ? 3 : (g.effect === 'limited' ? 1 : 2);
    const threat = g.position === 'desperate' ? 2 : (g.position === 'controlled' ? 0 : 1);
    if (target) target.filled = Math.min(target.size, target.filled + gain);
    if (pressure && threat > 0) pressure.filled = Math.min(pressure.size, pressure.filled + threat);
    costVector.arousal = 8 + threat * 6;
    costVector.fatigue = 6;
    note = `推进「${target?.label}」+${gain}${pressure && threat ? `，伴随「${pressure.label}」+${threat}` : ''}`;
  } else if (move === 'devils_bargain') {
    // Guaranteed extra progress paired with guaranteed real side-effect (never free!).
    if (target) target.filled = Math.min(target.size, target.filled + 2);
    if (exposure) exposure.filled = Math.min(exposure.size, exposure.filled + 2);
    costVector.exposure = 14;
    costVector.debt = 8;
    costVector.arousal = 10;
    const text = String(bargainNote || '主动交出一份局部筹码以换取进度').slice(0, 100);
    bargains.push(text);
    note = `恶魔交易：进度+2，代价「${text}」（暴露+14 / 债+8）`;
  } else if (move === 'flashback') {
    // Retroactive preparation reduces pressure clock at fatigue/debt cost.
    if (pressure) pressure.filled = Math.max(0, pressure.filled - 1);
    if (target) target.filled = Math.min(target.size, target.filled + 1);
    costVector.fatigue = 12;
    costVector.debt = 6;
    const text = String(flashbackNote || '追溯此前留下的后手').slice(0, 100);
    flashbacks.push(text);
    note = `闪回补手：「${text}」（疲惫+12 / 债+6，压回对手时钟 1 格）`;
  } else if (move === 'hold_position') {
    // Improve position from desperate->risky->controlled while losing time to pressure clock.
    const nextPos = g.position === 'desperate' ? 'risky' : 'controlled';
    if (pressure) pressure.filled = Math.min(pressure.size, pressure.filled + 1);
    costVector.arousal = -6;
    costVector.safety = 6;
    note = `稳住处境（${g.position} -> ${nextPos}），对方时钟顺走 +1`;
    g = { ...g, position: nextPos };
  } else {
    return { ok: false, code: 'UNKNOWN_CLOCK_MOVE' };
  }

  const filledClocks = clocks.filter((c) => c.filled >= c.size).map((c) => c.id);
  return {
    ok: true,
    costVector,
    filledClocks,
    gamelet: {
      ...g,
      clocks,
      bargainsTaken: bargains,
      flashbacksUsed: flashbacks,
      settled: filledClocks.length > 0,
      log: [...g.log, note].slice(-16),
    },
    summary: note,
  };
}

// 2. Burning Wheel Duel-of-Wits inspired simultaneous matrix (no binary win/lose — disposition + compromise!).
const WITS_MOVES = new Set(['press', 'guard', 'feint', 'reframe']);
const WITS_MATRIX = Object.freeze({
  press: { press: [-2, -2], guard: [-1, 0], feint: [-3, -1], reframe: [-1, -2] },
  guard: { press: [0, -1], guard: [0, 0], feint: [-2, -1], reframe: [0, -1] },
  feint: { press: [-1, -3], guard: [-1, -2], feint: [-2, -2], reframe: [-2, -1] },
  reframe: { press: [-2, -1], guard: [-1, 0], feint: [-1, -2], reframe: [-1, -1] },
});

export function createWitsDuelGamelet({
  id = 'g_wits',
  title = '心理暗出对决',
  playerDisp = 6,
  rivalDisp = 6,
  playerGoal = '迫使对方交出实情',
  rivalGoal = '守住防线并反套底牌',
} = {}) {
  return {
    id,
    type: 'wits_duel',
    title,
    round: 0,
    playerDisp,
    rivalDisp,
    playerMax: playerDisp,
    rivalMax: rivalDisp,
    playerGoal,
    rivalGoal,
    compromiseTier: 'ongoing',
    settled: false,
    log: [],
  };
}

const witsNames = { press: '追问', guard: '防守', feint: '试探', reframe: '转移话题' };

function previewClockMove(g, args, actor) {
  const {gamelet:after,costVector}=stepClocksGamelet(g,args);
  const clocks=after.clocks.map(({label,filled,size},i)=>({label,from:g.clocks[i].filled,to:filled,size}))
    .filter(c=>c.from!==c.to || c.to===c.size);
  const costs=[];
  if(actor && actor.id===g.actorId){
    const next=applyGameletVectorToActor(actor,costVector,{reason:g.type}).actor;
    for(const [key,delta] of Object.entries(costVector)){
      if(!delta)continue;
      const value=a=>key==='debt' ? a.relations.player?.debt??0 : a.dynamics.stocks[`${a.id}.${key}`]?.value;
      const from=value(actor),to=value(next);
      if(Number.isFinite(from)&&Number.isFinite(to))costs.push({key,from,to});
    }
  }
  return {clocks,costs,position:after.position,settled:after.settled};
}

export function availableGameletMoves(g, actor=null) {
  if (!g || g.settled) return [];
  const options = (field, labels) => Object.entries(labels).map(([key, label]) => ({ label, args: { [field]: key } }));
  if (g.type === 'wits_duel') return options('playerMove', witsNames);
  if (g.type === 'beat_tension') return options('mode', Object.fromEntries(Object.entries(BEAT_MODES)
    .map(([id, mode]) => [id, mode.note.split('：')[0]])));
  if (g.type === 'tactical_duel') return options('action', { STRIKE: '进攻', GUARD: '防御', INTERRUPT: '打断' });
  const moves=options('move', { push: '推进', devils_bargain: '交换筹码', flashback: '启用后手', hold_position: '稳住局面' });
  if(g.type!=='progress_clocks')return moves;
  return moves.map(m=>({...m,preview:previewClockMove(g,m.args,actor)}));
}

// Opponent chooses from prior public exchanges only. Explicit moves remain available for author previews.
function rivalPolicy(g, actor) {
  const moves = [...WITS_MOVES];
  const byMove = fn => Object.fromEntries(moves.map(move => [move, fn(move)]));
  const count = p => 1 + (g.observedMoves?.[p] || 0);
  const total = moves.reduce((n, p) => n + count(p), 0);
  const belief = byMove(p => count(p) / total);
  // Reawakened memories change arousal/alertness through entity_cards, not a second keyword interpreter.
  const stock = key => actor?.dynamics?.stocks?.[`${actor.id}.${key}`];
  const shift = key => ((stock(key)?.value ?? 0) - (stock(key)?.baseline ?? 0)) / 100;
  // At the neutral setting (50), retain the existing valuation of losses.
  const riskWeight = 2 ** ((clamp(actor?.riskPreference ?? 50) - 50) / 50);
  const caution = Math.max(0.25, 1 + shift('arousal') + shift('alertness') - shift('safety')) * riskWeight;
  const utility = (p, move) => {
    const [player, rival] = WITS_MATRIX[p][move];
    return Math.min(1, -player / Math.max(1, g.playerDisp)) - caution * Math.min(1, -rival / Math.max(1, g.rivalDisp));
  };
  const score = byMove(move => moves.reduce((v, p) => v + belief[p] * utility(p, move), 0)
    + Math.max(0, g.rivalRegret?.[move] || 0) / (1 + g.round));
  const selected = moves.sort((a, b) => score[b] - score[a])[0];
  return { selected, belief, caution, utility };
}

// Hold the first rival choice fixed. Each branch independently updates the participant and public history.
export function stepWitsDuel(g, input = {}, actor = null) {
  const result = resolveExchange(g, input, actor);
  if (!result.ok) return result;
  const exchange = result.gamelet.lastExchange;
  for (const row of exchange.comparison) {
    const first = row.move === input.playerMove ? result
      : resolveExchange(g, { playerMove: row.move, rivalMove: exchange.rivalMove }, actor);
    if (first.gamelet.settled) {
      row.followUps = [];
      continue;
    }
    const participant = actor ? applyGameletVectorToActor(actor, first.costVector, { reason: g.type }).actor : null;
    row.followUps = [...WITS_MOVES].map(playerMove => {
      const next = resolveExchange(first.gamelet, { playerMove }, participant).gamelet;
      const reply = next.lastExchange.rivalMove;
      return { playerMove, label: witsNames[playerMove], reply, replyLabel: witsNames[reply],
        playerDisp: next.playerDisp, rivalDisp: next.rivalDisp, settled: next.settled };
    });
  }
  return result;
}

function resolveExchange(g, { playerMove, rivalMove }, actor) {
  if (!g || g.type !== 'wits_duel') return { ok: false, code: 'INVALID_GAMELET' };
  if (g.settled) return { ok: false, code: 'GAMELET_SETTLED' };
  const policy = rivalPolicy(g, actor);
  rivalMove ??= policy.selected;
  if (!WITS_MOVES.has(playerMove) || !WITS_MOVES.has(rivalMove)) {
    return { ok: false, code: 'INVALID_WITS_MOVE' };
  }
  const alternatives = [...WITS_MOVES].map(move => {
    const [p, r] = WITS_MATRIX[move][rivalMove];
    const playerLoss = Math.min(g.playerDisp, -p);
    const rivalLoss = Math.min(g.rivalDisp, -r);
    return { move, label: witsNames[move], playerLoss, rivalLoss, margin: rivalLoss - playerLoss,
      exposure: move === 'press' || move === 'feint' ? 6 : -2 };
  });
  const chosen = alternatives.find(row => row.move === playerMove);
  const comparison = alternatives.map(row => ({ ...row, marginGain: row.margin - chosen.margin }));
  const [pDmg, rDmg] = WITS_MATRIX[playerMove][rivalMove];
  const nextP = Math.max(0, g.playerDisp + pDmg);
  const nextR = Math.max(0, g.rivalDisp + rDmg);
  const settled = nextP === 0 || nextR === 0;
  // Non-binary settlement: even the side reaching higher disposition pays real compromise cost!
  let compromiseTier = 'ongoing';
  if (settled) {
    const pLost = g.playerMax - nextP;
    const rLost = g.rivalMax - nextR;
    if (nextP === 0 && nextR === 0) compromiseTier = 'mutual_exhaustion';
    else if (Math.abs(pLost - rLost) <= 1) compromiseTier = 'heavy_compromise';
    else compromiseTier = pLost < rLost ? 'concession_secured_with_cost' : 'partial_retreat_kept_edge';
  }
  const note = `第${g.round + 1}拍，你${witsNames[playerMove]}，对方${witsNames[rivalMove]}`
    + `，己方立场 ${g.playerDisp}→${nextP}，对方 ${g.rivalDisp}→${nextR}`;
  const costVector = {
    arousal: Math.abs(pDmg) * 5 + Math.abs(rDmg) * 3,
    dignity: pDmg < 0 ? pDmg * 3 : 0,
    exposure: playerMove === 'press' || playerMove === 'feint' ? 6 : -2,
    resentment: rivalMove === 'press' || playerMove === 'feint' ? 6 : 0,
    fatigue: 5,
  };
  return {
    ok: true,
    costVector,
    compromiseTier,
    gamelet: {
      ...g,
      round: g.round + 1,
      observedMoves: { ...g.observedMoves, [playerMove]: (g.observedMoves?.[playerMove] || 0) + 1 },
      rivalRegret: Object.fromEntries([...WITS_MOVES].map(move => [move, (g.rivalRegret?.[move] || 0)
        + policy.utility(playerMove, move) - policy.utility(playerMove, rivalMove)])),
      lastExchange: { playerMove, rivalMove, comparison, prior: policy.belief, caution: policy.caution },
      playerDisp: nextP,
      rivalDisp: nextR,
      compromiseTier,
      settled,
      log: [...g.log, note].slice(-16),
    },
    summary: settled ? `${note}（收束态=${compromiseTier}）` : note,
  };
}

// 3. Beat Tension 4-curve social exchange (no good/bad options — distinct emotional & epistemic trade-offs).
const BEAT_MODES = Object.freeze({
  direct: { arousal: 12, safety: -6, dignity: 4, alertness: 8, exposure: 10, note: '直说摊牌：降模糊、升摩擦' },
  oblique: { arousal: 4, safety: 2, dignity: 2, alertness: 6, exposure: -4, note: '绕弯留白：保回旋、留信息差' },
  silence: { arousal: 8, safety: -4, dignity: 0, alertness: 12, exposure: -8, note: '沉默不语：自保降温、对方易多想' },
  humor: { arousal: -8, safety: 6, dignity: 2, alertness: -4, exposure: -2, note: '幽默缓冲：缓解紧绷、易被误读逃避' },
  approach: { arousal: 10, safety: -2, dignity: -2, alertness: 10, exposure: 6, note: '逼近边界：加速真相、可能触防御' },
});

export function createBeatTensionGamelet({
  id = 'g_beat',
  title = '互动张力四曲线',
  safety = 60,
  alertness = 35,
  dignity = 70,
  suppression = 25,
} = {}) {
  return {
    id,
    type: 'beat_tension',
    title,
    curves: { safety, alertness, dignity, suppression },
    round: 0,
    log: [],
  };
}

export function stepBeatTension(g, { mode = 'oblique', tact = 1 } = {}) {
  if (!g || g.type !== 'beat_tension') return { ok: false, code: 'INVALID_GAMELET' };
  const spec = BEAT_MODES[mode];
  if (!spec) return { ok: false, code: 'UNKNOWN_BEAT_MODE' };
  const mult = Math.max(0.5, Math.min(2.0, Number(tact) || 1));
  const c = {
    safety: clamp(g.curves.safety + spec.safety * mult),
    alertness: clamp(g.curves.alertness + spec.alertness * mult),
    dignity: clamp(g.curves.dignity + spec.dignity * mult),
    suppression: clamp(g.curves.suppression + (mode === 'silence' || mode === 'oblique' ? 9 : -5) * mult),
  };
  const costVector = {
    arousal: Math.round(spec.arousal * mult),
    safety: Math.round(spec.safety * mult),
    dignity: Math.round(spec.dignity * mult),
    alertness: Math.round(spec.alertness * mult),
    exposure: Math.round(spec.exposure * mult),
  };
  return {
    ok: true,
    costVector,
    gamelet: {
      ...g,
      round: g.round + 1,
      curves: c,
      log: [...g.log, `${spec.note}（分寸×${mult}）`].slice(-16),
    },
    summary: spec.note,
  };
}

// 4. Compatible Tactical Duel adapter wrapping existing src/core/duel_layer_b.mjs into non-binary costVectors.
export function createTacticalDuelGamelet({
  id = 'g_tactical',
  title = '战术与资源对峙',
  seed = 42,
  playerHp = 20,
  enemyHp = 20,
} = {}) {
  const duel = createDuelState({ seed, playerHp, enemyHp });
  return {
    id,
    type: 'tactical_duel',
    title,
    duel,
    round: 0,
    settled: false,
    outcomeTier: 'ongoing',
    log: [],
  };
}

export function stepTacticalDuelGamelet(g, { action = 'GUARD', wager = 0 } = {}) {
  if (!g || g.type !== 'tactical_duel' || !g.duel) return { ok: false, code: 'INVALID_GAMELET' };
  const act = String(action || 'GUARD').toUpperCase();
  if (!Object.values(PLAYER_ACTIONS).includes(act)) return { ok: false, code: 'INVALID_DUEL_ACTION' };
  const res = stepDuelTurn(g.duel, { action: act, wager: Number(wager) || 0 });
  if (!res.ok) return { ok: false, code: res.code, summary: res.code };
  const d = res.state;
  const pLost = Math.max(0, g.duel.player.hp - d.player.hp);
  const eLost = Math.max(0, g.duel.enemy.hp - d.enemy.hp);
  const settled = d.outcome !== null;
  let outcomeTier = 'ongoing';
  if (settled) {
    if (d.outcome === 'DRAW') outcomeTier = 'mutual_attrition';
    else if (d.outcome === 'WIN') outcomeTier = d.player.hp <= d.player.maxHp * 0.5 ? 'costly_breakthrough' : 'clean_hold';
    else outcomeTier = d.enemy.hp <= d.enemy.maxHp * 0.5 ? 'contested_retreat' : 'forced_withdrawal';
  }
  const costVector = {
    arousal: 6 + pLost * 2 + eLost,
    fatigue: act === 'INTERRUPT' ? 10 : (act === 'STRIKE' ? 6 : 4),
    exposure: (d.player.exposed || 0) * 6,
    safety: pLost > 0 ? -pLost * 2 : 2,
    dignity: act === 'GUARD' ? 0 : (eLost > 0 ? 4 : -2),
  };
  const note = `第${d.turn}回合 [${act}]：HP ${d.player.hp}/${d.player.maxHp} ⊥ 敌 ${d.enemy.hp}/${d.enemy.maxHp}`
    + ` · 专注${d.player.focus}${settled ? `（收束=${outcomeTier}）` : ''}`;
  return {
    ok: true,
    costVector,
    outcomeTier,
    gamelet: {
      ...g,
      duel: d,
      round: d.turn,
      settled,
      outcomeTier,
      log: [...g.log, note].slice(-16),
    },
    summary: note,
  };
}

// Write a gamelet's non-binary costVector straight back onto a real ActorCard (never overwrites with win/lose!).
export function applyGameletVectorToActor(actor, costVector = {}, { partnerId = 'player', reason = 'gamelet' } = {}) {
  let dyn = actor.dynamics;
  const applied = {};
  for (const [k, delta] of Object.entries(costVector)) {
    const val = Number(delta);
    if (!val || !Number.isFinite(val)) continue;
    const sid = `${actor.id}.${k}`;
    if (!dyn.stocks[sid]) continue;
    const r = injectPulse(dyn, { stockId: sid, delta: val, reason });
    dyn = r.state;
    applied[k] = r.applied;
  }
  const prevRel = actor.relations[partnerId] || { trust: 50, resentment: 0, debt: 0, familiarity: 10 };
  const nextRel = {
    ...prevRel,
    debt: prevRel.debt + (Number(costVector.debt) || 0),
    resentment: clamp(prevRel.resentment + (Number(costVector.resentment) || 0)),
  };
  return {
    actor: { ...actor, dynamics: dyn, relations: { ...actor.relations, [partnerId]: nextRel } },
    applied,
    relationAfter: nextRel,
  };
}
