import crypto from 'node:crypto';

export const ENEMY_INTENTS = Object.freeze({ STRIKE: 'STRIKE', CHARGE: 'CHARGE' });

export const PLAYER_ACTIONS = Object.freeze({ STRIKE: 'STRIKE', GUARD: 'GUARD', INTERRUPT: 'INTERRUPT' });

export const DEFAULT_DUEL_RULES = Object.freeze({
  playerMaxHp: 20,
  enemyMaxHp: 20,
  maxFocus: 3,
  maxTurns: 8,
  strikeDamage: 4,
  guardFocusGain: 1,
  guardStrikeMitigation: 3,
  guardChargeMitigation: 4,
  enemyStrikeDamage: 3,
  enemyChargeDamage: 7,
  interruptFocusCost: 2,
  interruptDamage: 5,
  interruptBacklashPenalty: 1,
  wagerBoostPerFocus: 1,
  chargeEvery: 2,
  statusCap: 3,
  statusDecayPerTurn: 1,
  riskPoolOverdrawPenalty: 2
});

export const DEFAULT_TEXT_MAPPING = Object.freeze({
  pov: 'observer',
  causalLayer: 'summary',
  detailLevel: 'normal',
  memoryWindow: 3,
  focusFilter: 'all'
});

function clamp(value, max) {
  return Math.max(0, Math.min(max, Number(value) || 0));
}

function freezeState(state) {
  Object.freeze(state.rules);
  Object.freeze(state.player);
  Object.freeze(state.enemy);
  Object.freeze(state.history);
  return Object.freeze(state);
}

export function createDuelState(opts = {}) {
  const {
    seed = 1,
    playerHp,
    enemyHp,
    playerFocus = 1,
    enemyIntent,
    rules = {},
    turn = 0,
    statuses = {},
    wagerPool = 0
  } = opts;

  const r = { ...DEFAULT_DUEL_RULES, ...(rules && typeof rules === 'object' ? rules : {}) };
  const intent = Object.values(ENEMY_INTENTS).includes(enemyIntent) ? enemyIntent : ENEMY_INTENTS.STRIKE;

  return freezeState({
    turn,
    seed: seed >>> 0,
    rngCursor: seed >>> 0,
    outcome: null,
    rules: r,
    player: {
      hp: clamp(playerHp ?? r.playerMaxHp, r.playerMaxHp),
      maxHp: r.playerMaxHp,
      focus: clamp(playerFocus, r.maxFocus),
      maxFocus: r.maxFocus,
      exposed: clamp(statuses?.playerExposed ?? 0, r.statusCap),
      guardStack: 0
    },
    enemy: {
      hp: clamp(enemyHp ?? r.enemyMaxHp, r.enemyMaxHp),
      maxHp: r.enemyMaxHp,
      intent,
      vulnerable: clamp(statuses?.enemyVulnerable ?? 0, r.statusCap)
    },
    wagerPool: Math.max(0, Number(wagerPool) || 0),
    history: []
  });
}

function sortedKeys(_key, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

export function computeDuelHash(state) {
  const { turn, rngCursor, outcome, player, enemy, wagerPool, rules } = state;
  const canonical = JSON.stringify({ turn, rngCursor, outcome, player, enemy, wagerPool, rules }, sortedKeys);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function nextIntent(turn, seed, rules) {
  return (turn + seed) % Math.max(2, rules.chargeEvery) === 0 ? ENEMY_INTENTS.CHARGE : ENEMY_INTENTS.STRIKE;
}

function resolveOutcome(player, enemy, interrupted, turn, rules) {
  if (enemy.hp <= 0 && interrupted) return 'WIN';
  if (player.hp <= 0 && enemy.hp <= 0) return 'DRAW';
  if (enemy.hp <= 0) return 'WIN';
  if (player.hp <= 0) return 'LOSE';
  if (turn >= rules.maxTurns) return player.hp >= enemy.hp ? 'WIN' : 'LOSE';
  return null;
}

export function stepDuelTurn(state, command = {}) {
  if (state.outcome !== null) {
    return { ok: false, code: 'DUEL_ALREADY_ENDED', state };
  }

  const action = command?.action;
  if (!Object.values(PLAYER_ACTIONS).includes(action)) {
    return { ok: false, code: 'INVALID_ACTION', state };
  }

  const r = state.rules;
  const player = { ...state.player };
  const enemy = { ...state.enemy };
  const wager = Math.max(0, Math.floor(Number(command.wager ?? 0) || 0));
  const overdraw = Math.max(0, wager - player.focus);
  const wagerUsed = Math.min(wager, player.focus);
  const backlash = overdraw * r.riskPoolOverdrawPenalty;

  player.exposed = Math.max(0, player.exposed - r.statusDecayPerTurn);
  enemy.vulnerable = Math.max(0, enemy.vulnerable - r.statusDecayPerTurn);

  const charging = enemy.intent === ENEMY_INTENTS.CHARGE;
  const incomingBase = charging ? r.enemyChargeDamage : r.enemyStrikeDamage;
  let damageToEnemy = 0;
  let damageToPlayer = 0;
  let interrupted = false;
  let counterTriggered = false;
  let reasonCode;

  if (action === PLAYER_ACTIONS.STRIKE) {
    player.focus -= wagerUsed;
    damageToEnemy = r.strikeDamage + wagerUsed * r.wagerBoostPerFocus + enemy.vulnerable;
    damageToPlayer = incomingBase + player.exposed;
    reasonCode = 'EXCHANGE_STRIKE';
  } else if (action === PLAYER_ACTIONS.GUARD) {
    player.focus = Math.min(r.maxFocus, player.focus + r.guardFocusGain);
    player.guardStack = Math.min(r.statusCap, player.guardStack + 1);
    const mitigation = charging ? r.guardChargeMitigation : r.guardStrikeMitigation;
    damageToPlayer = Math.max(0, incomingBase - mitigation);
    reasonCode = 'GUARD_MITIGATED';
  } else if (charging && player.focus >= r.interruptFocusCost) {
    player.focus -= r.interruptFocusCost;
    interrupted = true;
    counterTriggered = true;
    damageToEnemy = r.interruptDamage + wagerUsed * r.wagerBoostPerFocus;
    damageToPlayer = 0;
    enemy.vulnerable = Math.min(r.statusCap, enemy.vulnerable + 1);
    reasonCode = 'COUNTER_CANCEL_CHARGE';
  } else {
    player.focus = Math.max(0, player.focus - Math.min(player.focus, r.interruptFocusCost));
    damageToPlayer = incomingBase + r.interruptBacklashPenalty + player.exposed;
    player.exposed = Math.min(r.statusCap, player.exposed + 1);
    reasonCode = 'FAILED_INTERRUPT_BACKLASH';
  }

  if (overdraw > 0) {
    damageToPlayer += backlash;
    reasonCode = 'OVERDRAW_BACKLASH';
  }

  if (action === PLAYER_ACTIONS.STRIKE && enemy.hp - damageToEnemy <= 0) {
    damageToPlayer = 0;
    reasonCode = 'KILL_BEFORE_COUNTER';
  }

  player.hp = clamp(player.hp - damageToPlayer, player.maxHp);
  enemy.hp = clamp(enemy.hp - damageToEnemy, enemy.maxHp);

  const turn = state.turn + 1;
  const rngCursor = (state.rngCursor + 1) >>> 0;
  const outcome = resolveOutcome(player, enemy, interrupted, turn, r);
  const nextEnemyIntent = outcome ? enemy.intent : nextIntent(turn, state.seed, r);

  const nextState = {
    ...state,
    turn,
    rngCursor,
    outcome,
    rules: { ...r },
    player,
    enemy: { ...enemy, intent: nextEnemyIntent },
    history: state.history.slice(-19)
  };

  // Every settlement field is primitive, so freezing the packet makes it deeply immutable.
  const settlement = Object.freeze({
    turn,
    action,
    enemyIntentResolved: enemy.intent,
    nextEnemyIntent,
    wagerUsed,
    backlash,
    interrupted,
    counterTriggered,
    damageToEnemy,
    damageToPlayer,
    playerHpAfter: player.hp,
    enemyHpAfter: enemy.hp,
    playerFocusAfter: player.focus,
    enemyVulnerableAfter: enemy.vulnerable,
    playerExposedAfter: player.exposed,
    outcome,
    reasonCode,
    stateHash: computeDuelHash(nextState)
  });

  nextState.history.push(settlement);
  return { ok: true, state: freezeState(nextState), settlement };
}

function normalizeTextMapping(textMapping) {
  const tm = { ...DEFAULT_TEXT_MAPPING, ...(textMapping && typeof textMapping === 'object' ? textMapping : {}) };

  if (!['observer', 'first_person', 'tactical'].includes(tm.pov)) tm.pov = DEFAULT_TEXT_MAPPING.pov;
  if (!['hidden', 'summary', 'full'].includes(tm.causalLayer)) tm.causalLayer = DEFAULT_TEXT_MAPPING.causalLayer;
  if (!['terse', 'normal', 'rich'].includes(tm.detailLevel)) tm.detailLevel = DEFAULT_TEXT_MAPPING.detailLevel;
  if (!['all', 'damage', 'resource', 'intent'].includes(tm.focusFilter)) tm.focusFilter = DEFAULT_TEXT_MAPPING.focusFilter;

  const window = Number(tm.memoryWindow);
  tm.memoryWindow = Number.isFinite(window) ? Math.max(1, Math.min(10, Math.floor(window))) : DEFAULT_TEXT_MAPPING.memoryWindow;
  return tm;
}

function describeSettlement(s, tm) {
  const firstPerson = tm.pov === 'first_person';
  const tactical = tm.pov === 'tactical';
  const terse = tm.detailLevel === 'terse';
  const rich = tm.detailLevel === 'rich';
  const subject = firstPerson ? 'I' : 'The player';
  const possessive = firstPerson ? 'My' : 'Player';
  const parts = [];

  if (tm.focusFilter === 'all' || tm.focusFilter === 'damage') {
    if (terse || tactical) {
      parts.push(`Damage dealt ${s.damageToEnemy}, taken ${s.damageToPlayer}.`);
    } else {
      const deal = firstPerson ? 'deal' : 'deals';
      const take = firstPerson ? 'take' : 'takes';
      parts.push(`${subject} ${deal} ${s.damageToEnemy} damage and ${take} ${s.damageToPlayer}.`);
    }
    if (rich) {
      parts.push(`${possessive} HP ${s.playerHpAfter}, enemy HP ${s.enemyHpAfter}.`);
      parts.push(`Exposure ${s.playerExposedAfter}, enemy vulnerability ${s.enemyVulnerableAfter}.`);
    }
  }

  if (tm.focusFilter === 'all' || tm.focusFilter === 'resource') {
    parts.push(`${possessive} focus ${s.playerFocusAfter}.`);
    if (!terse) parts.push(`Wager used ${s.wagerUsed}.`);
    if (rich || s.backlash > 0) parts.push(`Backlash ${s.backlash}.`);
  }

  if (tm.focusFilter === 'all' || tm.focusFilter === 'intent') {
    if (!terse) parts.push(`Enemy intent ${s.enemyIntentResolved}.`);
    if (s.interrupted) parts.push('Charge interrupted.');
    if (rich && s.counterTriggered) parts.push('Counter triggered.');
    if (s.outcome === null) parts.push(`Next intent ${s.nextEnemyIntent}.`);
    else parts.push(`Outcome ${s.outcome}.`);
  }

  return parts.join(' ');
}

function describeCauses(s, tm) {
  if (tm.causalLayer === 'hidden') return null;
  if (tm.causalLayer === 'summary') return s.reasonCode;

  const trace = [`Turn ${s.turn}`, s.action, s.reasonCode];
  if (tm.focusFilter === 'all' || tm.focusFilter === 'intent') {
    trace.push(`intent=${s.enemyIntentResolved}`, `interrupted=${s.interrupted}`, `counter=${s.counterTriggered}`);
  }
  if (tm.focusFilter === 'all' || tm.focusFilter === 'resource') {
    trace.push(`wager=${s.wagerUsed}`, `backlash=${s.backlash}`, `focus=${s.playerFocusAfter}`);
  }
  if (tm.focusFilter === 'all' || tm.focusFilter === 'damage') {
    trace.push(`damageToEnemy=${s.damageToEnemy}`, `damageToPlayer=${s.damageToPlayer}`);
    trace.push(`enemyHp=${s.enemyHpAfter}`, `playerHp=${s.playerHpAfter}`);
  }
  if (s.outcome !== null) trace.push(`outcome=${s.outcome}`);
  return trace.join(' → ');
}

export function projectDuelTheater(settlement, opts = {}) {
  const { skin = {}, mode = 'theater', textMapping = {} } = opts;
  const tm = normalizeTextMapping(textMapping);
  const s = settlement;

  // Dialogue is untrusted. Only settlement fields supply the projected combat narrative.
  const viewpoint = tm.pov === 'first_person' ? 'My move' : tm.pov === 'tactical' ? 'Action' : 'Player move';
  const headline = `Turn ${s.turn} | ${viewpoint}: ${s.action} | Memory: ${tm.memoryWindow} turns`;
  const line = describeSettlement(s, tm);
  const causalTrace = describeCauses(s, tm);

  return {
    mode,
    stateHash: s.stateHash,
    skin: {
      bg: skin?.bg ?? 'default_tavern',
      portrait: skin?.portrait ?? 'default_rival',
      avatar: skin?.avatar ?? 'default_player'
    },
    textMapping: tm,
    headline,
    line,
    causalTrace,
    outcome: s.outcome,
    visibleIntent: s.nextEnemyIntent
  };
}

export function applyDuelOptions(state, opts = {}) {
  const updates = opts?.rules ?? opts;
  const rules = { ...state.rules };

  if (updates && typeof updates === 'object') {
    for (const key of Object.keys(DEFAULT_DUEL_RULES)) {
      if (!Object.hasOwn(updates, key)) continue;
      const value = updates[key];
      if (Number.isFinite(value)) rules[key] = value;
    }
  }

  const player = {
    ...state.player,
    maxHp: rules.playerMaxHp,
    hp: clamp(state.player.hp, rules.playerMaxHp),
    maxFocus: rules.maxFocus,
    focus: clamp(state.player.focus, rules.maxFocus),
    exposed: clamp(state.player.exposed, rules.statusCap),
    guardStack: clamp(state.player.guardStack, rules.statusCap)
  };

  const enemy = {
    ...state.enemy,
    maxHp: rules.enemyMaxHp,
    hp: clamp(state.enemy.hp, rules.enemyMaxHp),
    vulnerable: clamp(state.enemy.vulnerable, rules.statusCap)
  };

  return freezeState({
    ...state,
    rules,
    player,
    enemy,
    history: [...state.history]
  });
}
