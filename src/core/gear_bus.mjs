// src/core/gear_bus.mjs - RPG Maker MZ-aligned single-turn Gear Bus for P1 RP.
// Pure zero-dep Node ESM (no clock, no random, no IO, <=140 cols, no raw newline split).
// Connects existing P1 engines into ONE deterministic, low-compute-first pipeline:
//   1. RPG Maker State Hub: switches / variables / selfSwitches (keyed "mapId:eventId:A|B|C|D").
//   2. Event Page Priority Matcher (highest-index page whose conditions all pass wins).
//   3. Trigger Modes: 'action' | 'touch' | 'autorun' | 'parallel'.
//   4. Cross-Engine Tick: emergence_engine -> event_director -> world_sim_plus -> rpgmaker_plus -> story_process.
//   5. Produces a compact steering block + traceable gearTrace (what turned, what changed, what fired).

import { injectPotential, stepEmergenceToTick } from './emergence_engine.mjs';
import { collectSignalFromBubble, offerNextStorylet } from './event_director.mjs';
import { injectTextIntoSim, stepWorldSim } from './world_sim_plus.mjs';
import { createEventWorld } from './rpgmaker_events.mjs';
import { runSemanticScene } from './rpgmaker_plus.mjs';
import { compileStorySteeringBlock } from './story_process.mjs';
import { computeFestivalHash, projectFestivalView } from './festival_kernel.mjs';
import { computeDuelHash } from './duel_layer_b.mjs';

const VALID_SELF_KEYS = new Set(['A', 'B', 'C', 'D']);

export function makeSelfSwitchKey(mapId, eventId, letter = 'A') {
  const ch = String(letter || 'A').toUpperCase();
  return `${String(mapId || 'global')}:${String(eventId || 'evt')}:${VALID_SELF_KEYS.has(ch) ? ch : 'A'}`;
}

export function createGearState(raw = {}) {
  return Object.freeze({
    switches: Object.freeze({ ...(raw.switches || {}) }),
    variables: Object.freeze({ ...(raw.variables || {}) }),
    selfSwitches: Object.freeze({ ...(raw.selfSwitches || {}) }),
    pages: Object.freeze(Array.isArray(raw.pages) ? raw.pages.slice() : defaultEventPages()),
    lastTrace: raw.lastTrace || null,
  });
}

// Default RPG Maker MZ-style event pages demonstrating page priority (higher index wins),
// self-switch isolation, autorun tension guard, and parallel ambient tracking.
export function defaultEventPages() {
  return [
    {
      id: 'page_ambient_calm',
      mapId: '*',
      eventId: 'scene_director',
      priority: 0,
      trigger: 'parallel',
      conditions: {},
      script: '@add world_turns+=1',
      label: '常规并行时钟',
    },
    {
      id: 'page_trust_warm_echo',
      mapId: '*',
      eventId: 'scene_director',
      priority: 20,
      trigger: 'autorun',
      conditions: { minVar: { trust: 70 }, notSelfSwitch: 'A' },
      script: '@set ally_warm_opened=true\n@self A=true\n@mood 信任加深',
      label: '高信任触发隐藏回应页',
    },
    {
      id: 'page_tension_crisis',
      mapId: '*',
      eventId: 'scene_director',
      priority: 40,
      trigger: 'autorun',
      conditions: { minVar: { tension: 65 }, notSelfSwitch: 'B' },
      script: '@set crisis_alert=true\n@self B=true\n@mood 警惕戒备',
      label: '高张力自动抢占危机页',
    },
  ];
}

export function meetsPageConditions(page, state, { mapId = '*', eventId = '' } = {}) {
  if (!page || typeof page !== 'object') return false;
  if (page.mapId && page.mapId !== '*' && page.mapId !== mapId) return false;
  if (eventId && page.eventId && page.eventId !== '*' && page.eventId !== eventId) return false;
  const c = page.conditions || {};
  const sw = state.switches || {};
  const vars = state.variables || {};
  const self = state.selfSwitches || {};
  if (c.switchTrue && !sw[c.switchTrue]) return false;
  if (c.switchFalse && sw[c.switchFalse]) return false;
  if (Array.isArray(c.switchesTrue) && c.switchesTrue.some((k) => !sw[k])) return false;
  if (c.minVar && typeof c.minVar === 'object') {
    for (const [k, minVal] of Object.entries(c.minVar)) {
      if ((Number(vars[k]) || 0) < Number(minVal)) return false;
    }
  }
  if (c.selfSwitch && !self[makeSelfSwitchKey(mapId, page.eventId || eventId, c.selfSwitch)]) return false;
  if (c.notSelfSwitch && self[makeSelfSwitchKey(mapId, page.eventId || eventId, c.notSelfSwitch)]) return false;
  return true;
}

// RPG Maker MZ findProperPageIndex equivalent: highest priority (tie-break: later array index) wins.
export function findActiveEventPage(pages = [], state = {}, ctx = {}) {
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < pages.length; i += 1) {
    const pg = pages[i];
    if (!meetsPageConditions(pg, state, ctx)) continue;
    const score = (Number(pg.priority) || 0) * 1000 + i;
    if (score >= bestScore) {
      bestScore = score;
      best = pg;
    }
  }
  return best;
}

// Extract "@self A=true|false" lines before passing the rest to rpgmaker_plus DSL compiler.
function runPageScriptWithSelfSwitches(page, gearState, mapId) {
  const rawLines = String(page.script || '').split(/\r?\n/);
  const selfUpdates = [];
  const dslLines = [];
  for (const line of rawLines) {
    const m = line.trim().match(/^@self\s+([A-Da-d])\s*=\s*(true|false)$/);
    if (m) {
      const key = makeSelfSwitchKey(mapId, page.eventId || 'evt', m[1]);
      selfUpdates.push({ key, value: m[2] === 'true' });
    } else if (line.trim()) {
      dslLines.push(line);
    }
  }
  const world = createEventWorld({ switches: gearState.switches, variables: gearState.variables });
  const run = dslLines.length > 0
    ? runSemanticScene(dslLines.join('\n'), { world, autoBreathBeat: true })
    : { ok: true, world, lines: [], trace: [], steps: 0, breathInserted: false, openPromises: [] };
  const nextSelf = { ...gearState.selfSwitches };
  for (const u of selfUpdates) nextSelf[u.key] = u.value;
  return {
    ok: run.ok,
    switches: run.world?.switches || gearState.switches,
    variables: run.world?.variables || gearState.variables,
    selfSwitches: nextSelf,
    selfUpdates,
    steps: run.steps || 0,
    breathInserted: Boolean(run.breathInserted),
    openPromises: run.openPromises || [],
  };
}

// Sync trust/tension/turn numbers from rpState into the shared RPG Maker variables table.
export function syncRpIntoGear(gearState, rpState) {
  const rels = Object.values(rpState?.relationships || {});
  const compName = rpState?.companion || '';
  const activeNpc = rels.find((n) => n?.name === compName) || rels[0] || null;
  const rpVars = rpState?.variables || {};
  const trustVal = Number.isFinite(Number(activeNpc?.trust))
    ? Number(activeNpc.trust)
    : (Number.isFinite(Number(rpVars.trust)) ? Number(rpVars.trust) : (Number(gearState.variables?.trust) || 0));
  const tensionVal = Number.isFinite(Number(rpVars.tension))
    ? Number(rpVars.tension)
    : (Number.isFinite(Number(rpState?.tension)) ? Number(rpState.tension) : (Number(gearState.variables?.tension) || 0));
  const vars = {
    ...(gearState.variables || {}),
    turn: Number(rpState?.turn) || 0,
    tension: tensionVal,
    trust: trustVal,
  };
  return {
    ...gearState,
    variables: vars,
  };
}

// Run ONE low-compute deterministic Gear Bus turn across all P1 engines BEFORE calling the LLM.
export function runGearBusTurn({
  rpState,
  simState,
  emergenceState,
  directorState,
  storyProcessState,
  festivalState = null,
  duelState = null,
  gearState,
  playerAction = '',
  actorId = '',
} = {}) {
  const trace = [];
  const sceneId = String(rpState?.scene || 'windblume_plaza');
  const actionTxt = String(playerAction || '').trim();
  const baseGear = syncRpIntoGear(createGearState(gearState), rpState);

  // 1) World Sim Plus: inject player action text & advance 1 cheap deterministic tick.
  let nextSim = simState;
  let simAdvanced = false;
  let simFlashpoints = [];
  if (simState && Array.isArray(simState.nodes)) {
    const injRes = actionTxt ? injectTextIntoSim(simState, actionTxt) : { sim: simState };
    const simBase = injRes?.sim && Array.isArray(injRes.sim.nodes) ? injRes.sim : simState;
    const stepRes = stepWorldSim(simBase, 1);
    if (stepRes?.ok && stepRes.sim) {
      nextSim = stepRes.sim;
      simFlashpoints = Array.isArray(stepRes.flashpoints) ? stepRes.flashpoints : [];
      simAdvanced = true;
    }
    trace.push({
      gear: 'world_sim_plus',
      ok: simAdvanced,
      tick: nextSim?.tick ?? null,
      nodeCount: (nextSim?.nodes || []).length,
      flashpoints: simFlashpoints.length,
    });
  }

  // 2) Emergence Engine: inject turn momentum into first matching hot node & step 1 tick.
  let nextEmergence = emergenceState;
  let emittedCount = 0;
  if (emergenceState && emergenceState.hotNodes) {
    const hotIds = Object.keys(emergenceState.hotNodes);
    const targetId = hotIds.find((id) => id.includes(sceneId) || (actionTxt && actionTxt.includes(id))) || hotIds[0] || '';
    const isIntense = /逼|夺|吵|质问|决裂|拔剑|冲|抓|拦|揭穿/.test(actionTxt);
    const injected = targetId
      ? injectPotential(emergenceState, { id: targetId, deltaP: isIntense ? 35 : 15 })
      : emergenceState;
    nextEmergence = stepEmergenceToTick(injected, (injected.tick || 0) + 1);
    emittedCount = (nextEmergence.bubbles || []).length;
    trace.push({ gear: 'emergence_engine', ok: true, targetId, tick: nextEmergence.tick, bubbles: emittedCount });
  }

  // 3) Event Director: pull latest emergence bubble signal & cheaply offer next storylet hook.
  let nextDirector = directorState;
  let offeredStorylet = null;
  if (directorState && nextEmergence && Array.isArray(nextEmergence.bubbles)) {
    let dirCur = directorState;
    const latest = nextEmergence.bubbles.slice(-2);
    for (const b of latest) {
      const eventId = String(b?.eventId || b?.id || b?.nodeId || `bubble_${nextEmergence.tick}`).trim();
      if (!eventId) continue;
      dirCur = collectSignalFromBubble(dirCur, {
        eventId,
        stream: b.stream || 'scene',
        tick: Number(b.tick ?? nextEmergence.tick ?? 0),
        priority: Math.max(1, Math.round(Number(b.strength || b.p || 20) / 10)),
        label: String(b.label || b.nodeId || eventId),
      });
    }
    const offered = offerNextStorylet(dirCur, {
      tick: nextEmergence.tick || 0,
      qualities: {},
      stateVersion: (rpState?.turn || 0) + 1,
    });
    nextDirector = offered?.state || dirCur;
    offeredStorylet = offered?.offer || null;
    trace.push({ gear: 'event_director', ok: true, offered: offeredStorylet?.eventId || offeredStorylet?.id || null });
  }

  // 4) RPG Maker MZ Event Page Matcher + rpgmaker_plus DSL Execution (persists switches/vars/selfSwitches).
  const activePage = findActiveEventPage(baseGear.pages, baseGear, { mapId: sceneId, eventId: 'scene_director' });
  let nextGear = baseGear;
  if (activePage) {
    const exec = runPageScriptWithSelfSwitches(activePage, baseGear, sceneId);
    nextGear = createGearState({
      switches: exec.switches,
      variables: exec.variables,
      selfSwitches: exec.selfSwitches,
      pages: baseGear.pages,
    });
    trace.push({
      gear: 'rpgmaker_plus',
      ok: exec.ok,
      pageId: activePage.id,
      trigger: activePage.trigger,
      label: activePage.label,
      selfUpdates: exec.selfUpdates,
      steps: exec.steps,
    });
  }

  // 5) Festival Ledger & Duel Layer B read-only deterministic projections (low-compute grounding).
  let festivalDigest = null;
  if (festivalState && typeof festivalState === 'object') {
    const fView = projectFestivalView(festivalState, { viewerId: actorId || 'player' });
    const factCount = Array.isArray(festivalState.facts) ? festivalState.facts.length : 0;
    const duskCommitted = Boolean(festivalState.commitments?.dusk);
    festivalDigest = {
      act: festivalState.act || 1,
      factCount,
      duskCommitted,
      visibleInviteCount: Array.isArray(fView?.invites) ? fView.invites.length : 0,
      worldHash: computeFestivalHash(festivalState).slice(0, 12),
    };
    trace.push({ gear: 'festival_kernel', ok: true, act: festivalDigest.act, facts: factCount, duskCommitted });
  }
  let duelDigest = null;
  if (duelState && typeof duelState === 'object' && duelState.player && duelState.enemy) {
    duelDigest = {
      turn: duelState.turn ?? 0,
      playerHp: duelState.player.hp ?? 0,
      enemyHp: duelState.enemy.hp ?? 0,
      focus: duelState.player.focus ?? 0,
      ended: Boolean(duelState.ended),
      stateHash: computeDuelHash(duelState).slice(0, 12),
    };
    trace.push({
      gear: 'duel_layer_b',
      ok: true,
      playerHp: duelDigest.playerHp,
      enemyHp: duelDigest.enemyHp,
      ended: duelDigest.ended,
    });
  }

  // 6) Story Process: compile steering block UNIFORMLY for ALL presets (no DSMP exclusion!).
  const storySteering = storyProcessState
    ? compileStorySteeringBlock(storyProcessState, { activeActorId: actorId || '' })
    : '';
  if (storySteering) {
    trace.push({ gear: 'story_process', ok: true, steeringChars: storySteering.length });
  }

  const activeFlags = Object.keys(nextGear.switches).filter((k) => nextGear.switches[k] === true);
  const compactBlock = [
    '【RPG 齿轮总线 · 低算力先算结果（仅含本回合活跃事实）】',
    `位置=${sceneId} | 回合=${nextGear.variables.turn ?? 0} | 信任=${nextGear.variables.trust ?? 0}`
      + ` | 张力=${nextGear.variables.tension ?? 0}`,
    activePage ? `命中事件页=${activePage.label || activePage.id}（${activePage.trigger}）` : '命中事件页=无',
    activeFlags.length > 0 ? `激活开关=${activeFlags.slice(0, 8).join(',')}` : '激活开关=无',
    offeredStorylet ? `导演候选钩子=${offeredStorylet.title || offeredStorylet.id}` : '导演候选钩子=无',
    festivalDigest
      ? `承诺账本(festival)=幕${festivalDigest.act}/事实${festivalDigest.factCount}/黄昏已约=${festivalDigest.duskCommitted}`
      : '',
    duelDigest
      ? `博弈账本(duel)=HP${duelDigest.playerHp}:${duelDigest.enemyHp}/专注${duelDigest.focus}/终局=${duelDigest.ended}`
      : '',
    storySteering || '',
  ].filter(Boolean).join('\n');

  const lastTrace = {
    turn: nextGear.variables.turn ?? 0,
    sceneId,
    gearsTurned: trace.length,
    simAdvanced,
    emittedCount,
    activePageId: activePage?.id || null,
    offeredStoryletId: offeredStorylet?.id || null,
    festivalDigest,
    duelDigest,
    steps: trace,
  };
  nextGear = createGearState({ ...nextGear, lastTrace });

  return {
    ok: true,
    gearState: nextGear,
    simState: nextSim,
    emergenceState: nextEmergence,
    directorState: nextDirector,
    festivalDigest,
    duelDigest,
    activePage,
    offeredStorylet,
    storySteering,
    compactSteeringBlock: compactBlock,
    gearTrace: lastTrace,
  };
}
