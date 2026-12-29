// src/core/studio_authoring_ops.mjs - Live authoring actions for Studio V3 (traces, pages, custom axes, signals).
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).
// Kept separate from unified_studio_store.mjs so each module stays compact and focused.

import {canTell} from './belief_disclosure.mjs';
import { registerStock, interceptInFlight } from './timescale_engine.mjs';
import { exportCoreCapsule, importCoreCapsuleToAu, tickSceneBackground, triggerActorMemories } from './entity_cards.mjs';

export function applyAuthoringOp(cur, op, body = {}, { actorId, sceneId }) {
  if (op === 'place_actor') {
    if (!Object.hasOwn(cur.actors, actorId) || !Object.hasOwn(cur.scenes, sceneId)) return { ok: false, code: 'UNKNOWN_PLACEMENT' };
    const scenes = Object.fromEntries(Object.entries(cur.scenes).map(([id, sc]) => {
      const occupants = sc.occupants.filter(x => x !== actorId);
      if (id === sceneId) occupants.push(actorId);
      return [id, { ...sc, occupants }];
    }));
    return { ok: true, state: { ...cur, scenes, lastResult: { kind: 'actor_placed', actorId, sceneId } } };
  }
  if (op === 'actor_contact') {
    const from = cur.actors[actorId];
    const to = cur.actors[body.recipientId];
    const scene = cur.scenes[sceneId];
    if (!from?.beliefs || !to?.beliefs || from === to) return { ok: false, code: 'INVALID_CONTACT' };
    if (!scene?.occupants?.includes(from.id) || !scene.occupants.includes(to.id)) return { ok: false, code: 'NOT_TOGETHER' };
    const text = String(body.message || '').trim();
    if(text && !canTell(from,text,to.id))return {ok:false,code:'DISCLOSURE_DENIED'};
    const relay = (from.heard || []).filter(r => r.text === text);
    const direct = from.beliefs.knows.includes(text);
    if (text && !direct && (!relay.length || !from.beliefs.suspects.includes(text))) {
      return { ok: false, code: 'SOURCE_UNINFORMED' };
    }
    const roots = new Set(relay.map(r => r.originId || r.sourceId));
    if (direct) {
      for (const entry of from.beliefs.origins || []) {
        if (entry.text === text && entry.evidence) roots.add(`doc:${entry.evidence}`);
      }
      if (!roots.size) roots.add(from.id);
    }
    const meet = (a, b) => {
      const old = a.relations[b.id] || { trust: 50, resentment: 0, debt: 0, familiarity: 0 };
      const rel = { ...old, familiarity: Math.min(100, (old.familiarity || 0) + 1) };
      return { ...a, relations: { ...a.relations, [b.id]: rel } };
    };
    let recipient = meet(to, from);
    const fresh = text && !to.beliefs.knows.includes(text) && !to.beliefs.suspects.includes(text);
    const knownRoots = new Set((to.heard || []).filter(r => r.text === text).map(r => r.originId || r.sourceId));
    const reports = [...roots].filter(id => id && id !== to.id && !knownRoots.has(id))
      .map(originId => ({ originId, sourceId: from.id, text, sceneId, tick: cur.tick }));
    if (text && reports.length && !to.beliefs.knows.includes(text)) {
      recipient.heard = [...(to.heard || []), ...reports];
      if (fresh) {
        const beliefs = { ...to.beliefs, suspects: [...to.beliefs.suspects, text] };
        if(!canTell(from,text) && !beliefs.disclosure?.some(r=>r.text===text)){
          beliefs.disclosure=[...(beliefs.disclosure||[]),{text,scope:'private',recipientId:null}];
        }
        recipient = triggerActorMemories({ ...recipient, beliefs }, text).actor;
      }
    }
    return { ok: true, state: { ...cur, actors: { ...cur.actors, [from.id]: meet(from, to), [to.id]: recipient },
      lastResult: { kind: 'actor_contact', from: from.id, to: to.id, sceneId, newReport: Boolean(fresh) } } };
  }
  if (op === 'add_trace') {
    const sc = cur.scenes[sceneId];
    if (!sc) return { ok: false, code: 'UNKNOWN_SCENE' };
    const text = String(body.text || '').trim().slice(0, 120);
    if (!text) return { ok: false, code: 'EMPTY_TRACE_TEXT' };
    const kind = String(body.kind || 'residue').trim().slice(0, 24) || 'residue';
    const kwRaw = String(body.keywords || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const trace = {
      id: `tr_${sc.traces.length + 1}_${cur.tick || 0}`,
      kind,
      text,
      keywords: kwRaw,
      freshness: Math.max(10, Math.min(100, Number(body.freshness) || 100)),
      decayPerTick: Math.max(0.5, Math.min(30, Number(body.decayPerTick) || 4)),
      discoverThreshold: Math.max(0, Math.min(90, Number(body.discoverThreshold) || 25)),
      createdAtTick: cur.tick || 0,
      linkedActorId: body.linkedActorId || actorId || null,
    };
    const nextScene = { ...sc, traces: [...sc.traces, trace].slice(-24) };
    return {
      ok: true,
      state: {
        ...cur,
        scenes: { ...cur.scenes, [sceneId]: nextScene },
        lastResult: { kind: 'trace_added', sceneId, traceId: trace.id },
      },
    };
  }
  if (op === 'remove_trace') {
    const sc = cur.scenes[sceneId];
    if (!sc) return { ok: false, code: 'UNKNOWN_SCENE' };
    const traceId = String(body.traceId || '').trim();
    const nextTraces = sc.traces.filter((t) => t.id !== traceId);
    return {
      ok: true,
      state: {
        ...cur,
        scenes: { ...cur.scenes, [sceneId]: { ...sc, traces: nextTraces } },
        lastResult: { kind: 'trace_removed', traceId },
      },
    };
  }
  if (op === 'upsert_page') {
    const id = String(body.id || `pg_${(cur.pages || []).length + 1}`).replace(/[^a-z0-9_]/gi, '_');
    const label = String(body.label || id).trim().slice(0, 48) || id;
    const priority = Math.max(0, Math.min(999, Math.trunc(Number(body.priority) || 20)));
    const trigger = ['action', 'touch', 'autorun', 'parallel'].includes(body.trigger) ? body.trigger : 'autorun';
    const condKey = String(body.condKey || '').trim();
    const condScope = body.condScope === 'scene' ? 'scene' : 'actor';
    const condVal = Number(body.condVal);
    const condOp = ['>=', '>', '<=', '<', '=='].includes(body.condOp) ? body.condOp : '>=';
    const normalizeCondition = (raw) => {
      if (!raw || typeof raw !== 'object') return {};
      if (Array.isArray(raw.all)) return { all: raw.all.map(normalizeCondition).filter((x) => Object.keys(x).length > 0) };
      if (Array.isArray(raw.any)) return { any: raw.any.map(normalizeCondition).filter((x) => Object.keys(x).length > 0) };
      if (raw.not && typeof raw.not === 'object') return { not: normalizeCondition(raw.not) };
      return raw;
    };
    const buildSingleCond = (c) => {
      if (!c || typeof c !== 'object') return null;
      const ck = String(c.key || '').trim();
      const cv = Number(c.value);
      if (!ck || !Number.isFinite(cv)) return null;
      const cs = c.scope === 'scene' ? 'scene' : 'actor';
      const co = ['>=', '>', '<=', '<', '=='].includes(c.op) ? c.op : '>=';
      return { stockCmp: { scope: cs, targetId: cs === 'scene' ? sceneId : actorId, key: ck, op: co, value: cv } };
    };
    let condition = {};
    if (body.condition && typeof body.condition === 'object' && Object.keys(body.condition).length > 0) {
      condition = normalizeCondition(body.condition);
    } else if (Array.isArray(body.condItems) && body.condItems.length > 0) {
      const built = body.condItems.map(buildSingleCond).filter(Boolean);
      const comb = ['all', 'any', 'not'].includes(body.condMode) ? body.condMode : 'all';
      if (built.length === 1 && comb !== 'not') condition = built[0];
      else if (built.length > 0 && comb === 'not') condition = { not: built[0] };
      else if (built.length > 0) condition = { [comb]: built };
    } else if (condKey && Number.isFinite(condVal)) {
      const targetId = condScope === 'scene' ? sceneId : actorId;
      const single = { stockCmp: { scope: condScope, targetId, key: condKey, op: condOp, value: condVal } };
      condition = body.condMode === 'not' ? { not: single } : single;
    }
    const buildCmd = (c) => {
      if (!c || typeof c !== 'object') return null;
      const opName = String(c.op || '').trim();
      if (opName === 'launch_gamelet') {
        return { op: 'launch_gamelet', gameletType: c.gameletType || 'beat_tension', title: c.title || label };
      }
      if (opName === 'pulse_stock') {
        const sc = c.scope === 'scene' ? 'scene' : condScope;
        return {
          op: 'pulse_stock', scope: sc, targetId: c.targetId || (sc === 'scene' ? sceneId : actorId),
          key: c.key || 'arousal', delta: Number(c.delta) || 10, reason: c.reason || label,
        };
      }
      if (opName === 'set_switch' && c.key) return { op: 'set_switch', key: String(c.key), value: c.value !== false };
      if (opName === 'add_trace' && c.text) {
        return { op: 'add_trace', sceneId: c.sceneId || sceneId, text: String(c.text), kind: c.kind || 'event_mark' };
      }
      return opName ? c : null;
    };
    const cmdType = String(body.cmdOp || 'none').trim();
    const commands = Array.isArray(body.commands)
      ? body.commands.map(buildCmd).filter(Boolean)
      : (cmdType === 'launch_gamelet'
        ? [{ op: 'launch_gamelet', gameletType: body.gameletType || 'beat_tension', title: label }]
        : (cmdType === 'pulse_stock'
          ? [{
            op: 'pulse_stock', scope: condScope, targetId: condScope === 'scene' ? sceneId : actorId,
            key: body.cmdKey || 'arousal', delta: Number(body.cmdDelta) || 10, reason: label,
          }]
          : (cmdType === 'set_switch' && body.cmdKey
            ? [{ op: 'set_switch', key: String(body.cmdKey), value: body.cmdValue !== false }]
            : (cmdType === 'add_trace' && body.cmdText
              ? [{ op: 'add_trace', sceneId, text: String(body.cmdText), kind: 'event_mark' }]
              : []))));
    const nextPage = { id, label, priority, trigger, condition, commands };
    const rest = (cur.pages || []).filter((p) => p.id !== id);
    return {
      ok: true,
      state: {
        ...cur,
        pages: [...rest, nextPage],
        lastResult: { kind: 'page_saved', pageId: id, cmdCount: commands.length },
      },
    };
  }
  if (op === 'append_page_cmd') {
    const id = String(body.id || '').trim();
    const pages = cur.pages || [];
    const target = pages.find((p) => p.id === id);
    if (!target) return { ok: false, code: 'UNKNOWN_PAGE' };
    const cmdType = String(body.cmdOp || '').trim();
    const cmd = cmdType === 'launch_gamelet'
      ? { op: 'launch_gamelet', gameletType: body.gameletType || 'beat_tension', title: target.label }
      : (cmdType === 'pulse_stock'
        ? {
          op: 'pulse_stock', scope: body.cmdScope === 'scene' ? 'scene' : 'actor',
          targetId: body.cmdScope === 'scene' ? sceneId : actorId,
          key: body.cmdKey || 'arousal', delta: Number(body.cmdDelta) || 10, reason: target.label,
        }
        : (cmdType === 'set_switch' && body.cmdKey
          ? { op: 'set_switch', key: String(body.cmdKey), value: body.cmdValue !== false }
          : (cmdType === 'add_trace' && body.cmdText
            ? { op: 'add_trace', sceneId, text: String(body.cmdText), kind: 'event_mark' }
            : null)));
    if (!cmd) return { ok: false, code: 'INVALID_CMD' };
    const updated = { ...target, commands: [...(target.commands || []), cmd] };
    return {
      ok: true,
      state: {
        ...cur,
        pages: pages.map((p) => (p.id === id ? updated : p)),
        lastResult: { kind: 'page_cmd_appended', pageId: id, cmdCount: updated.commands.length },
      },
    };
  }
  if (op === 'remove_page_cmd') {
    const id = String(body.id || '').trim();
    const idx = Math.trunc(Number(body.index));
    const pages = cur.pages || [];
    const target = pages.find((p) => p.id === id);
    if (!target) return { ok: false, code: 'UNKNOWN_PAGE' };
    const nextCmds = (target.commands || []).filter((_, i) => i !== idx);
    const updated = { ...target, commands: nextCmds };
    return {
      ok: true,
      state: {
        ...cur,
        pages: pages.map((p) => (p.id === id ? updated : p)),
        lastResult: { kind: 'page_cmd_removed', pageId: id, cmdCount: nextCmds.length },
      },
    };
  }
  if (op === 'delete_page') {
    const id = String(body.id || '').trim();
    return {
      ok: true,
      state: {
        ...cur,
        pages: (cur.pages || []).filter((p) => p.id !== id),
        lastResult: { kind: 'page_deleted', pageId: id },
      },
    };
  }
  if (op === 'add_custom_axis') {
    const isScene = body.scope === 'scene';
    const dict = isScene ? cur.scenes : cur.actors;
    const tid = isScene ? sceneId : actorId;
    const ent = dict[tid];
    if (!ent) return { ok: false, code: isScene ? 'UNKNOWN_SCENE' : 'UNKNOWN_ACTOR' };
    const key = String(body.key || '').trim().replace(/[^a-z0-9_]/gi, '_');
    if (!key) return { ok: false, code: 'EMPTY_AXIS_KEY' };
    const layer = ['L0', 'L1', 'L2', 'L3'].includes(body.layer) ? body.layer : 'L1';
    const val = Number.isFinite(Number(body.value)) ? Number(body.value) : 50;
    const res = registerStock(ent.dynamics, {
      id: `${tid}.${key}`,
      label: String(body.label || key).slice(0, 32),
      layer,
      owner: tid,
      min: Number.isFinite(Number(body.min)) ? Number(body.min) : 0,
      max: Number.isFinite(Number(body.max)) ? Number(body.max) : 100,
      baseline: Number.isFinite(Number(body.baseline)) ? Number(body.baseline) : val,
      value: val,
      tau: Math.max(1, Number(body.tau) || (layer === 'L0' ? 3 : (layer === 'L3' ? 80 : 18))),
      decayMode: body.decayMode,
      stepDecay: body.stepDecay,
    });
    if (!res.ok) return res;
    const nextDict = { ...dict, [tid]: { ...ent, dynamics: res.state } };
    return {
      ok: true,
      state: {
        ...cur,
        actors: isScene ? cur.actors : nextDict,
        scenes: isScene ? nextDict : cur.scenes,
        lastResult: { kind: 'custom_axis_added', stockId: res.id },
      },
    };
  }
  if (op === 'add_memory') {
    const a = cur.actors[actorId];
    if (!a) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const event = String(body.event || '').trim().slice(0, 120);
    if (!event) return { ok: false, code: 'EMPTY_MEMORY_EVENT' };
    const mem = {
      id: `mem_${a.memories.length + 1}_${cur.tick || 0}`,
      tick: cur.tick || 0,
      keywords: String(body.keywords || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean),
      event,
      scar: String(body.scar || '').trim().slice(0, 100),
      intensity: Math.max(10, Math.min(100, Number(body.intensity) || 65)),
      halfLife: Math.max(4, Number(body.halfLife) || 30),
      arousalShift: Number(body.arousalShift) || 14,
      linkedSceneId: body.linkedSceneId || sceneId || null,
      linkedActorId: body.linkedActorId || null,
    };
    const nextA = { ...a, memories: [...a.memories, mem] };
    return {
      ok: true,
      state: {
        ...cur,
        actors: { ...cur.actors, [actorId]: nextA },
        lastResult: { kind: 'memory_added', actorId, memoryId: mem.id },
      },
    };
  }
  if (op === 'intercept_signal') {
    const isScene = body.scope === 'scene';
    const dict = isScene ? cur.scenes : cur.actors;
    const tid = isScene ? sceneId : actorId;
    const ent = dict[tid];
    if (!ent) return { ok: false, code: 'MISSING_ENTITY' };
    const act = ['drop', 'accelerate', 'dampen'].includes(body.action) ? body.action : 'drop';
    const res = interceptInFlight(ent.dynamics, String(body.signalId || ''), {
      action: act,
      fidelityScale: Number.isFinite(Number(body.fidelityScale)) ? Number(body.fidelityScale) : 0.5,
    });
    if (!res.ok) return res;
    const nextDict = { ...dict, [tid]: { ...ent, dynamics: res.state } };
    return {
      ok: true,
      state: {
        ...cur,
        actors: isScene ? cur.actors : nextDict,
        scenes: isScene ? nextDict : cur.scenes,
        lastResult: { kind: 'signal_intercepted', action: act, signalId: body.signalId },
      },
    };
  }
  if (op === 'export_capsule') {
    const a = cur.actors[actorId];
    if (!a) return { ok: false, code: 'UNKNOWN_ACTOR' };
    const capsule = exportCoreCapsule(a);
    return {
      ok: true,
      capsule,
      state: {
        ...cur,
        lastResult: { kind: 'capsule_exported', actorId: a.id, schema: capsule.schema },
      },
    };
  }
  if (op === 'import_capsule') {
    const cap = body.capsule;
    if (!cap || cap.schema !== 'p1.oc_core_capsule.v1') {
      return { ok: false, code: 'INVALID_CAPSULE' };
    }
    const baseId = String(body.newId || `${cap.id}_au_${Object.keys(cur.actors).length + 1}`)
      .replace(/[^a-z0-9_]/gi, '_');
    const auActor = importCoreCapsuleToAu(cap, {
      newId: baseId,
      newBeliefs: { knows: [], suspects: [], misreads: [], blindSpot: '' },
    });
    return {
      ok: true,
      actorId: baseId,
      state: {
        ...cur,
        actors: { ...cur.actors, [baseId]: auActor },
        activeActorId: baseId,
        lastResult: { kind: 'capsule_imported', actorId: baseId, fromId: cap.id },
      },
    };
  }
  if (op === 'save_au_branch') {
    const label = String(body.label || '').trim().slice(0, 48) || `分叉_${(cur.auBranches || []).length + 1}`;
    const branches = cur.auBranches || [];
    const forecasts = branches.filter(b => b.kind === 'world_model');
    let seq = cur.nextBranchSeq || 1;
    while (branches.some(b => b.id === `au_${seq}_${cur.tick || 0}`)) seq++;
    const id = String(body.id || `au_${seq}_${cur.tick || 0}`).replace(/[^a-z0-9_]/gi, '_');
    if (forecasts.some(b => b.id === id)) return { ok: false, code: 'WRONG_BRANCH_KIND' };
    const branchSnapshot = {
      id, kind: 'studio',
      ...(cur.rpBranch ? { rpBranch: cur.rpBranch } : {}),
      cube: JSON.parse(JSON.stringify(cur.cube || null)),
      commonEvents: JSON.parse(JSON.stringify(cur.commonEvents || {})),
      stageAudio: cur.stageAudio ? { ...cur.stageAudio } : null,
      label,
      tick: cur.tick || 0,
      savedAtTick: cur.tick || 0,
      activeActorId: cur.activeActorId,
      activeSceneId: cur.activeSceneId,
      actors: JSON.parse(JSON.stringify(cur.actors || {})),
      scenes: JSON.parse(JSON.stringify(cur.scenes || {})),
      switches: { ...(cur.switches || {}) },
      pages: JSON.parse(JSON.stringify(cur.pages || [])),
      activeGamelet: cur.activeGamelet ? JSON.parse(JSON.stringify(cur.activeGamelet)) : null,
      pendingGamelets: JSON.parse(JSON.stringify(cur.pendingGamelets || [])),
      vibeHistory: (cur.vibeHistory || []).slice(-12),
    };
    const rest = branches.filter(b => b.kind !== 'world_model' && b.id !== id);
    const nextBranches = [...[...rest, branchSnapshot].slice(-8), ...forecasts];
    return {
      ok: true,
      branchId: id,
      state: {
        ...cur,
        auBranches: nextBranches, nextBranchSeq: seq + 1,
        lastResult: { kind: 'au_branch_saved', branchId: id, label },
      },
    };
  }
  if (op === 'load_au_branch') {
    const id = String(body.id || '').trim();
    const target = (cur.auBranches || []).find((b) => b.id === id);
    if (!target) return { ok: false, code: 'UNKNOWN_AU_BRANCH' };
    if (target.kind === 'world_model') return { ok: false, code: 'WRONG_BRANCH_KIND' };
    if (!target.actors || !target.scenes) return { ok: false, code: 'INCOMPLETE_AU_BRANCH' };
    return {
      ok: true,
      branchId: id,
      state: {
        ...cur,
        tick: target.tick || 0,
        rpBranch: target.rpBranch || cur.rpBranch,
        cube: target.cube ? JSON.parse(JSON.stringify(target.cube)) : cur.cube,
        commonEvents: target.commonEvents ? JSON.parse(JSON.stringify(target.commonEvents)) : cur.commonEvents,
        stageAudio: Object.hasOwn(target, 'stageAudio') ? target.stageAudio && { ...target.stageAudio } : cur.stageAudio,
        activeActorId: target.activeActorId,
        activeSceneId: target.activeSceneId,
        actors: JSON.parse(JSON.stringify(target.actors || {})),
        scenes: JSON.parse(JSON.stringify(target.scenes || {})),
        switches: { ...(target.switches || {}) },
        pages: JSON.parse(JSON.stringify(target.pages || [])),
        activeGamelet: target.activeGamelet ? JSON.parse(JSON.stringify(target.activeGamelet)) : null,
        pendingGamelets: JSON.parse(JSON.stringify(target.pendingGamelets || [])),
        vibeHistory: [...(target.vibeHistory || [])],
        lastResult: { kind: 'au_branch_loaded', branchId: id, label: target.label },
      },
    };
  }
  if (op === 'delete_au_branch') {
    const id = String(body.id || '').trim();
    if (cur.auBranches?.some(b => b.id === id && b.kind === 'world_model')) return { ok: false, code: 'WRONG_BRANCH_KIND' };
    return {
      ok: true,
      state: {
        ...cur,
        auBranches: (cur.auBranches || []).filter((b) => b.id !== id),
        lastResult: { kind: 'au_branch_deleted', branchId: id },
      },
    };
  }
  if (op === 'upsert_scene_exit') {
    const fromId = String(body.fromSceneId || sceneId || '').trim();
    const toId = String(body.toSceneId || '').trim();
    const fromSc = cur.scenes[fromId];
    const toSc = cur.scenes[toId];
    if (!fromSc || !toSc || fromId === toId) {
      return { ok: false, code: 'INVALID_SCENE_EXIT' };
    }
    const costTicks = Math.max(1, Math.min(20, Math.trunc(Number(body.costTicks) || 1)));
    const lockSwitch = String(body.lockSwitch || '').trim().slice(0, 48);
    const label = String(body.label || toSc.name).trim().slice(0, 32);
    const exitObj = { toSceneId: toId, label, costTicks, lockSwitch };
    const nextFromExits = [...(fromSc.exits || []).filter((e) => e.toSceneId !== toId), exitObj];
    let nextScenes = { ...cur.scenes, [fromId]: { ...fromSc, exits: nextFromExits } };
    if (body.bidirectional !== false) {
      const revObj = { toSceneId: fromId, label: fromSc.name, costTicks, lockSwitch };
      const nextToExits = [...(toSc.exits || []).filter((e) => e.toSceneId !== fromId), revObj];
      nextScenes[toId] = { ...toSc, exits: nextToExits };
    }
    return {
      ok: true,
      state: {
        ...cur,
        scenes: nextScenes,
        lastResult: { kind: 'scene_exit_saved', fromId, toId, costTicks, lockSwitch },
      },
    };
  }
  if (op === 'remove_scene_exit') {
    const fromId = String(body.fromSceneId || sceneId || '').trim();
    const toId = String(body.toSceneId || '').trim();
    const fromSc = cur.scenes[fromId];
    if (!fromSc) return { ok: false, code: 'UNKNOWN_SCENE' };
    const nextFrom = { ...fromSc, exits: (fromSc.exits || []).filter((e) => e.toSceneId !== toId) };
    const nextScenes = { ...cur.scenes, [fromId]: nextFrom };
    const toSc = cur.scenes[toId];
    if (toSc && body.bidirectional !== false) {
      nextScenes[toId] = { ...toSc, exits: (toSc.exits || []).filter((e) => e.toSceneId !== fromId) };
    }
    return {
      ok: true,
      state: {
        ...cur,
        scenes: nextScenes,
        lastResult: { kind: 'scene_exit_removed', fromId, toId },
      },
    };
  }
  if (op === 'toggle_self_switch') {
    const sc = cur.scenes[sceneId];
    const letter = String(body.letter || '').trim().toUpperCase();
    if (!sc || !['A', 'B', 'C', 'D'].includes(letter)) return { ok: false, code: 'BAD_SELF_SWITCH' };
    const nextVal = body.value === undefined ? !sc.selfSwitches?.[letter] : Boolean(body.value);
    const nextSc = { ...sc, selfSwitches: { ...sc.selfSwitches, [letter]: nextVal } };
    return {
      ok: true,
      state: {
        ...cur,
        scenes: { ...cur.scenes, [sceneId]: nextSc },
        lastResult: { kind: 'self_switch_toggled', sceneId, letter, value: nextVal },
      },
    };
  }
  if (op === 'travel_exit') {
    const fromId = String(body.fromSceneId || sceneId || '').trim();
    const toId = String(body.toSceneId || '').trim();
    const fromSc = cur.scenes[fromId];
    const toSc = cur.scenes[toId];
    if (!fromSc || !toSc) return { ok: false, code: 'UNKNOWN_SCENE' };
    const exit = (fromSc.exits || []).find((e) => e.toSceneId === toId);
    if (!exit) return { ok: false, code: 'EXIT_NOT_CONNECTED' };
    const lockKey = String(exit.lockSwitch || '').trim();
    const isLocked = Boolean(lockKey && (cur.switches?.[lockKey] || fromSc.selfSwitches?.[lockKey]));
    if (isLocked) {
      return { ok: false, code: 'EXIT_LOCKED', lockSwitch: lockKey };
    }
    const ticks = Math.max(1, Math.min(20, Math.trunc(Number(exit.costTicks) || 1)));
    const nextScenes = {};
    for (const [k, sc] of Object.entries(cur.scenes || {})) {
      const ticked = tickSceneBackground(sc, ticks);
      let occ = (ticked.occupants || []).filter((id) => id !== actorId);
      if (k === toId && actorId) occ = [...occ, actorId];
      nextScenes[k] = { ...ticked, occupants: occ };
    }
    let nextActors = { ...cur.actors };
    const activeActor = cur.actors[actorId];
    let triggered = [];
    if (activeActor) {
      const trig = triggerActorMemories(activeActor, '', nextScenes[toId]);
      nextActors[actorId] = trig.actor;
      triggered = trig.hits || [];
    }
    return {
      ok: true,
      state: {
        ...cur,
        tick: (cur.tick || 0) + ticks,
        activeSceneId: toId,
        scenes: nextScenes,
        actors: nextActors,
        lastResult: {
          kind: 'scene_traveled',
          fromId,
          toId,
          costTicks: ticks,
          triggeredCount: triggered.length,
        },
      },
    };
  }
  return null;
}
