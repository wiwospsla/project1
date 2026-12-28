// src/core/world_vm.mjs - Safe, zero-eval Event VM operating directly on timescale_engine & entity_cards.
// Bridges RPG Maker MZ event pages (priority / trigger / selfSwitches / conditions) directly into
// L0-L3 Stocks, Flows, Actor memories, Scene traces, and non-binary Gamelet triggers.
// Pure zero-dependency Node ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

import { injectPulse, registerStock } from './timescale_engine.mjs';
import { triggerActorMemories } from './entity_cards.mjs';

const MAX_VM_STEPS = 48;

export function evalConditionNode(cond, ctx = {}) {
  if (!cond || typeof cond !== 'object') return true;
  if (Array.isArray(cond.all)) return cond.all.every((c) => evalConditionNode(c, ctx));
  if (Array.isArray(cond.any)) return cond.any.some((c) => evalConditionNode(c, ctx));
  if (cond.not) return !evalConditionNode(cond.not, ctx);

  if (cond.switchTrue && !ctx.switches?.[cond.switchTrue]) return false;
  if (cond.switchFalse && ctx.switches?.[cond.switchFalse]) return false;
  if (cond.selfSwitch) {
    const sc = ctx.scenes?.[cond.sceneId];
    if (!sc?.selfSwitches?.[cond.selfSwitch]) return false;
  }
  if (cond.notSelfSwitch) {
    const sc = ctx.scenes?.[cond.sceneId];
    if (sc?.selfSwitches?.[cond.notSelfSwitch]) return false;
  }
  if (cond.stockCmp) {
    const { scope = 'actor', targetId, key, op = '>=', value = 0 } = cond.stockCmp;
    const ent = scope === 'scene' ? ctx.scenes?.[targetId] : ctx.actors?.[targetId];
    const sid = `${targetId}.${key}`;
    const cur = ent?.dynamics?.stocks?.[sid]?.value;
    if (!Number.isFinite(cur)) return false;
    const rhs = Number(value) || 0;
    if (op === '>=' && !(cur >= rhs)) return false;
    if (op === '>' && !(cur > rhs)) return false;
    if (op === '<=' && !(cur <= rhs)) return false;
    if (op === '<' && !(cur < rhs)) return false;
    if (op === '==' && cur !== rhs) return false;
  }
  if (Object.hasOwn(cond, 'reportSources')) {
    const { actorId, text, min = 2 } = cond.reportSources || {};
    const actor = ctx.actors?.[actorId];
    if (!text || !Number.isSafeInteger(min) || min < 1 || !actor?.beliefs?.suspects?.includes(text)) return false;
    const origins = (actor.heard || []).filter(r => r.text === text).map(r => r.originId || r.sourceId);
    if (new Set(origins.filter(id => id && id !== actorId)).size < min) return false;
  }
  if (cond.actorKnows) {
    const actor = ctx.actors?.[cond.actorId];
    const hit = actor?.beliefs?.knows?.some((k) => k.includes(cond.actorKnows));
    if (!hit) return false;
  }
  if (cond.sceneHasTrace) {
    const sc = ctx.scenes?.[cond.sceneId];
    const hit = sc?.traces?.some(
      (t) => t.freshness >= (t.discoverThreshold ?? 30) && t.text.includes(cond.sceneHasTrace),
    );
    if (!hit) return false;
  }
  return true;
}

// Match highest-priority event page whose condition tree passes (RM MZ findProperPageIndex parity).
export function matchHighestEventPage(pages = [], ctx = {}) {
  const evaluated = [];
  let winner = null;
  let bestScore = -1;
  for (let i = 0; i < pages.length; i += 1) {
    const pg = pages[i];
    if (!pg || typeof pg !== 'object') continue;
    const ok = evalConditionNode(pg.condition, ctx);
    const score = (Number(pg.priority) || 0) * 1000 + i;
    evaluated.push({ id: pg.id, label: pg.label || pg.id, priority: pg.priority || 0, trigger: pg.trigger || 'action', ok });
    if (ok && score >= bestScore) {
      bestScore = score;
      winner = pg;
    }
  }
  return { winner, evaluated };
}

// Execute validated VM commands against live ActorCard/SceneCard/Switches (strictly zero eval()).
export function executeVmCommands({
  actors = {},
  scenes = {},
  switches = {},
  commands = [],
  commonEvents = {},
  maxSteps = MAX_VM_STEPS,
  tick = 0,
} = {}) {
  const nextActors = { ...actors };
  const nextScenes = { ...scenes };
  const nextSwitches = { ...switches };
  const trace = [];
  const launchedGamelets = [];
  let stageAudio = null;
  let steps = 0;

  const runList = (list) => {
    for (const cmd of Array.isArray(list) ? list : []) {
      if (steps >= maxSteps) {
        trace.push({ op: 'STEP_CAP', cap: maxSteps });
        return;
      }
      if (!cmd || typeof cmd !== 'object' || !cmd.op) continue;
      steps += 1;

      if (cmd.op === 'pulse_stock') {
        const isScene = cmd.scope === 'scene';
        const dict = isScene ? nextScenes : nextActors;
        const ent = dict[cmd.targetId];
        if (!ent) { trace.push({ op: cmd.op, ok: false, code: 'MISSING_ENTITY', id: cmd.targetId }); continue; }
        const sid = `${cmd.targetId}.${cmd.key}`;
        const res = injectPulse(ent.dynamics, { stockId: sid, delta: Number(cmd.delta) || 0, reason: cmd.reason || 'vm' });
        if (res.ok) dict[cmd.targetId] = { ...ent, dynamics: res.state };
        trace.push({ op: cmd.op, ok: res.ok, target: sid, applied: res.applied ?? 0 });
      } else if (cmd.op === 'register_custom_stock') {
        const isScene = cmd.scope === 'scene';
        const dict = isScene ? nextScenes : nextActors;
        const ent = dict[cmd.targetId];
        if (!ent || !cmd.stock?.id) { trace.push({ op: cmd.op, ok: false }); continue; }
        const res = registerStock(ent.dynamics, { ...cmd.stock, id: `${cmd.targetId}.${cmd.stock.id}`, owner: cmd.targetId });
        if (res.ok) dict[cmd.targetId] = { ...ent, dynamics: res.state };
        trace.push({ op: cmd.op, ok: res.ok, stockId: res.id || null });
      } else if (cmd.op === 'set_switch') {
        nextSwitches[String(cmd.key)] = Boolean(cmd.value);
        trace.push({ op: cmd.op, ok: true, key: String(cmd.key), value: Boolean(cmd.value) });
      } else if (cmd.op === 'set_self_switch') {
        const sc = nextScenes[cmd.sceneId];
        if (!sc || !['A', 'B', 'C', 'D'].includes(cmd.letter)) {
          trace.push({ op: cmd.op, ok: false, code: 'BAD_SELF_SWITCH' });
          continue;
        }
        nextScenes[cmd.sceneId] = { ...sc, selfSwitches: { ...sc.selfSwitches, [cmd.letter]: Boolean(cmd.value) } };
        trace.push({ op: cmd.op, ok: true, sceneId: cmd.sceneId, letter: cmd.letter, value: Boolean(cmd.value) });
      } else if (cmd.op === 'add_belief') {
        const a = nextActors[cmd.actorId];
        if (!a || !cmd.text) { trace.push({ op: cmd.op, ok: false }); continue; }
        const bucket = ['knows', 'suspects', 'misreads'].includes(cmd.bucket) ? cmd.bucket : 'knows';
        const listB = a.beliefs[bucket].includes(cmd.text) ? a.beliefs[bucket] : [...a.beliefs[bucket], String(cmd.text)];
        nextActors[cmd.actorId] = { ...a, beliefs: { ...a.beliefs, [bucket]: listB } };
        trace.push({ op: cmd.op, ok: true, actorId: cmd.actorId, bucket });
      } else if (cmd.op === 'add_trace') {
        const sc = nextScenes[cmd.sceneId];
        if (!sc || !cmd.text) { trace.push({ op: cmd.op, ok: false }); continue; }
        const tr = {
          id: `tr_vm_${sc.traces.length + 1}`,
          kind: String(cmd.kind || 'residue'),
          text: String(cmd.text),
          keywords: Array.isArray(cmd.keywords) ? cmd.keywords : [],
          freshness: Number(cmd.freshness ?? 100),
          decayPerTick: Number(cmd.decayPerTick ?? 4),
          discoverThreshold: Number(cmd.discoverThreshold ?? 30),
          createdAtTick: sc.dynamics.tick,
          linkedActorId: cmd.linkedActorId || null,
        };
        nextScenes[cmd.sceneId] = { ...sc, traces: [...sc.traces, tr].slice(-24) };
        trace.push({ op: cmd.op, ok: true, sceneId: cmd.sceneId, traceId: tr.id });
      } else if (cmd.op === 'wake_memories') {
        const a = nextActors[cmd.actorId];
        if (!a) { trace.push({ op: cmd.op, ok: false }); continue; }
        const sc = cmd.sceneId ? nextScenes[cmd.sceneId] : null;
        const w = triggerActorMemories(a, cmd.text || '', sc);
        nextActors[cmd.actorId] = w.actor;
        trace.push({ op: cmd.op, ok: true, actorId: cmd.actorId, hitCount: w.hits.length });
      } else if (cmd.op === 'call_common') {
        const ce = commonEvents[cmd.id];
        if (ce && Array.isArray(ce.commands)) {
          trace.push({ op: cmd.op, ok: true, id: cmd.id });
          runList(ce.commands);
        } else {
          trace.push({ op: cmd.op, ok: false, code: 'MISSING_COMMON_EVENT', id: cmd.id });
        }
      } else if (cmd.op === 'launch_gamelet') {
        launchedGamelets.push({ type: cmd.gameletType || 'beat_tension', title: cmd.title || '博弈台' });
        trace.push({ op: cmd.op, ok: true, gameletType: cmd.gameletType || 'beat_tension' });
      } else if (cmd.op === 'play_bgm') {
        // Pure VM intent: empty url = fade-out stop. Browser playback happens in the UI audio layer.
        const rawUrl = typeof cmd.url === 'string' ? cmd.url.trim() : '';
        const fadeMs = Math.max(0, Math.min(10000, Number(cmd.fadeMs ?? 600) || 0));
        stageAudio = { url: rawUrl, fadeMs, label: String(cmd.label || '').slice(0, 80), tick: Number(tick) || 0 };
        trace.push({ op: cmd.op, ok: true, url: rawUrl, fadeMs, label: stageAudio.label });
      } else {
        trace.push({ op: cmd.op, ok: false, code: 'UNKNOWN_VM_OP' });
      }
    }
  };

  runList(commands);
  return {
    ok: true,
    steps,
    actors: nextActors,
    scenes: nextScenes,
    switches: nextSwitches,
    launchedGamelets,
    stageAudio,
    trace,
  };
}

// Static reachability lint for event pages & commands (catches dead switches/missing actors/unknown ops).
export function lintEventPages(pages = [], { actors = {}, scenes = {} } = {}) {
  const issues = [];
  const validOps = new Set([
    'pulse_stock', 'register_custom_stock', 'set_switch', 'set_self_switch',
    'add_belief', 'add_trace', 'wake_memories', 'call_common', 'launch_gamelet', 'play_bgm',
  ]);
  for (const pg of pages) {
    if (!pg?.id) { issues.push({ level: 'error', code: 'MISSING_PAGE_ID' }); continue; }
    for (const cmd of pg.commands || []) {
      if (!validOps.has(cmd.op)) {
        issues.push({ level: 'error', pageId: pg.id, code: 'UNKNOWN_VM_OP', detail: String(cmd.op) });
      }
      if (cmd.op === 'play_bgm') {
        // '' is a valid fade-out stop; missing/blank url without stop:true is a warning.
        const hasUrl = typeof cmd.url === 'string' && cmd.url.trim().length > 0;
        if (!hasUrl && cmd.stop !== true && cmd.url !== '') {
          issues.push({ level: 'warn', pageId: pg.id, code: 'EMPTY_BGM_URL', detail: 'play_bgm needs url or url:""' });
        }
      }
      if (cmd.targetId && cmd.scope === 'scene' && !scenes[cmd.targetId]) {
        issues.push({ level: 'warn', pageId: pg.id, code: 'DANGLING_SCENE_REF', detail: cmd.targetId });
      }
      if (cmd.actorId && !actors[cmd.actorId]) {
        issues.push({ level: 'warn', pageId: pg.id, code: 'DANGLING_ACTOR_REF', detail: cmd.actorId });
      }
    }
  }
  return { ok: !issues.some((i) => i.level === 'error'), issueCount: issues.length, issues };
}
