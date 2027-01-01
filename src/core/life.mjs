import { createActorCard, createSceneCard, interactWithActor, SOLO_INTERACTION_CATALOG } from './entity_cards.mjs';
import { injectPulse, stepTimescale } from './timescale_engine.mjs';
import {advanceSignals} from './scene_signals.mjs';
import { lifeScope } from './life_scope.mjs';
import { matchIdentity, actorBinding } from './actor_identity.mjs';
import { resolveDuty, reviewDuty } from './world_norms.mjs';
import { projectGameletEvent } from './gamelet_event_projection.mjs';
import { resolveOcSubject, OC_MIND_MODULE_VERSION } from './oc_mind_engine.mjs';
import { collectActorBubbles, buildTodayView } from './life_bubbles.mjs';

function dutyActor(card,context) {
  if (!context?.rp || (context.rp.preset || 'windblume')!=='windblume') return null;
  const people=Object.keys(context.rp.relationships || {}).map(id=>({id}));
  const person=matchIdentity(card,context.cards,people,{requireId:true});
  if(!person)return null;
  const matches=context.cards.filter(c=>matchIdentity(c,context.cards,people,{requireId:true})?.id===person.id);
  return matches.length===1 ? `act_${person.id}` : null;
}
function patrolSource(card,context) {
  return resolveDuty(context.sim,dutyActor(card,context),'巡防');
}
function sameDuty(current,prior){
  return current && prior && ['actorId','edge','institution','action'].every(k=>current[k]===prior[k]);
}
import { runCubeRuntimeTick } from './cube_runtime.mjs';
import { tickSceneBackground } from './entity_cards.mjs';
import { companionIdentity, companionView, DEFAULT_LOCATIONS } from './rp_engine.mjs';
import { DSMP_LOCATIONS } from './presets.mjs';

const jobs = {
  rest: ['休息', -17, -5, 0], train: ['练习', 12, 3, 2], work: ['工作', 8, 1, 1], observe: ['留意周围', 2, -2, 0],
};
const routines = [
  [/吟游|诗人/, ['train','work','observe','rest'], '试着把街头的见闻编进歌里', '在喷泉旁练习换弦'],
  [/花店/, ['work','observe','work','rest'], '剪去枯叶，给明天的订单扎花束', '练习新的花束配色'],
  [/侦察|守望/, ['observe','train','work','rest'], '核对巡逻路线，标下异常的足迹', '练习辨认远处的动静'],
  [/团长|骑士/, ['work','train','observe','rest'], '核对巡夜报告，安排下一班岗哨', '练习剑术'],
  [/酒馆/, ['rest','work','observe','work'], '清点酒窖存货，整理柜台', '调试新饮品'],
  [/战士/, ['train','rest','work','observe'], '检查装备的磨损', '练习格挡'],
];
const stock = (card, k) => card?.dynamics.stocks[`${card.id}.${k}`]?.value ?? 0;
const change = (dyn, id, key, delta) => injectPulse(dyn, {stockId:`${id}.${key}`,delta,reason:'daily_life'}).state;
const resolveBranch = (actor, meta = {}, context = {}) => {
  const candidate = meta.branch || actor?.life?.branch || context.state?.preset || context.rp?.preset || 'main';
  return String(candidate).slice(0, 64);
};
const resolveWitness = (actor, meta = {}, context = {}) => {
  if (meta.witness) return String(meta.witness).slice(0, 64);
  if (context.cards && context.rp?.relationships) {
    const people = Object.keys(context.rp.relationships).map((pid) => ({ id: pid }));
    if (people.length) {
      const matched = matchIdentity(actor, context.cards, people);
      if (matched?.id) return String(matched.id).slice(0, 64);
    }
  }
  return String(actor?.life?.witness || actor?.linkedOcId || 'self').slice(0, 64);
};
const normalizeVisibility = (value, fallback = 'public') => {
  if (value === 'private' || value === 'secret' || value === 'witness') return value;
  if (value === 'public' || value === 'visible' || value === 'known') return 'public';
  return fallback;
};
const isEntryPublic = (e) => {
  if (!e || e.hidden || e.private || e.secret || e.isHidden || e.visible === false) return false;
  return !e.visibility || ['public', 'visible', 'known'].includes(e.visibility);
};
export const canViewEntry = (e, viewer = 'self') => {
  if (!e) return false;
  if (viewer === 'author' || viewer === 'self') return true;
  if (e.witness === viewer) return true;
  return isEntryPublic(e);
};

const mark = (actor, tick, text, patch = {}, meta = {}) => {
  const prevLog = Array.isArray(actor.life?.log) ? actor.life.log : [];
  const prevTimeline = Array.isArray(actor.life?.timeline) ? actor.life.timeline : [];
  const prevArchive = Array.isArray(actor.life?.timelineArchive) ? actor.life.timelineArchive : [];
  // Retain all previously stored timeline entries without dropping history.
  const baseTimeline = mergeTimelineEntries(
    { ...actor, life: { ...actor.life, log: prevLog, timeline: prevTimeline, timelineArchive: prevArchive } },
    meta.preset || actor.life?.branch || 'main',
  );
  const lifeTick = meta.lifeTick ?? tick;
  const worldTick = meta.worldTick ?? tick;
  const seq = (Number.isSafeInteger(actor.life?.timelineSeq) ? actor.life.timelineSeq : baseTimeline.length) + 1;
  const eventId = meta.id || `life_${actor.id}_${lifeTick}_${seq}`;
  const branch = resolveBranch(actor, meta);
  const witness = resolveWitness(actor, meta);
  const visibility = normalizeVisibility(meta.visibility, meta.private ? 'private' : 'public');
  const entry = {
    id: eventId,
    tick,
    lifeTick,
    worldTick,
    text,
    kind: meta.kind || 'life',
    sceneId: meta.sceneId || null,
    sceneName: meta.sceneName || null,
    branch,
    witness,
    visibility,
    ...(visibility !== 'public' ? { private: true } : {}),
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    taskId: meta.taskId || null,
    ...(meta.sourceRef ? { sourceRef: meta.sourceRef } : {}),
  };
  const nextTimeline = [...baseTimeline, entry];
  const logEntry = {
    tick,
    lifeTick,
    worldTick,
    text,
    id: eventId,
    kind: entry.kind,
    branch: entry.branch,
    witness: entry.witness,
    visibility: entry.visibility,
    ...(entry.private ? { private: true } : {}),
    ...(entry.sourceRef ? { sourceRef: entry.sourceRef } : {}),
  };
  return {
    ...actor,
    life: {
      ...actor.life,
      ...patch,
      timelineSeq: seq,
      log: [...prevLog, logEntry].slice(-24),
      timeline: nextTimeline,
    },
  };
};

function normalizeTimelineEntry(card, e, idx, sourceTag, preset = 'windblume') {
  const defaultBranch = card?.life?.branch || preset || 'main';
  const defaultWitness = card?.life?.witness || card?.linkedOcId || 'self';
  const explicitPrivate = Boolean(e?.private || e?.secret || e?.hidden || e?.isHidden || e?.visible === false);
  const visibility = normalizeVisibility(e?.visibility, explicitPrivate ? 'private' : 'public');
  return {
    id: e?.id || `${sourceTag}_${card?.id || 'actor'}_${e?.lifeTick ?? e?.tick ?? 0}_${idx}`,
    tick: e?.tick ?? 0,
    lifeTick: e?.lifeTick ?? e?.tick ?? 0,
    worldTick: e?.worldTick ?? e?.tick ?? 0,
    text: String(e?.text || ''),
    kind: e?.kind || 'life',
    sceneId: e?.sceneId || null,
    sceneName: e?.sceneName || null,
    branch: e?.branch || defaultBranch,
    witness: e?.witness || defaultWitness,
    visibility,
    ...(visibility !== 'public' ? { private: true } : {}),
    tags: Array.isArray(e?.tags) ? e.tags : [],
    taskId: e?.taskId || null,
    ...(e?.sourceRef ? { sourceRef: e.sourceRef } : {}),
  };
}

export function mergeTimelineEntries(card, preset = 'windblume') {
  const archive = Array.isArray(card?.life?.timelineArchive) ? card.life.timelineArchive : [];
  const explicit = Array.isArray(card?.life?.timeline) ? card.life.timeline : [];
  const legacyLog = Array.isArray(card?.life?.log) ? card.life.log : [];
  const merged = [];
  const seenIds = new Set();
  const seenFingerprints = new Set();

  const appendUnique = (raw, idx, sourceTag) => {
    if (!raw || typeof raw !== 'object') return;
    const entry = normalizeTimelineEntry(card, raw, idx, sourceTag, preset);
    const idKey = raw.id ? `id:${raw.id}` : '';
    const fpKey = `fp:${entry.lifeTick}|${entry.worldTick}|${entry.kind}|${entry.text.trim()}`;
    if ((idKey && seenIds.has(idKey)) || seenFingerprints.has(fpKey)) return;
    if (idKey) seenIds.add(idKey);
    seenFingerprints.add(fpKey);
    merged.push(entry);
  };

  archive.forEach((e, i) => appendUnique(e, i, 'arc'));
  explicit.forEach((e, i) => appendUnique(e, i, 'tl'));
  // Merge legacy log entries that are missing from archive/timeline without duplication.
  legacyLog.forEach((e, i) => appendUnique(e, i, 'log'));

  return merged;
}

export function queryLifeTimeline(actorOrEntries, options = {}) {
  const entries = Array.isArray(actorOrEntries)
    ? actorOrEntries
    : mergeTimelineEntries(actorOrEntries || {}, options.preset);
  const q = String(options.query || options.q || '').trim().toLowerCase();
  const branch = options.branch ? String(options.branch) : '';
  const witness = options.witness ? String(options.witness) : '';
  const kind = options.kind ? String(options.kind) : '';
  const viewer = options.viewer ? String(options.viewer) : 'self';
  const rawLimit = Number(options.limit);
  const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 50;
  const rawOffset = Number(options.offset);
  const rawPage = Number(options.page);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0
    ? rawOffset
    : (Number.isSafeInteger(rawPage) && rawPage > 0 ? (rawPage - 1) * limit : 0);

  const visibleEntries = entries.filter((e) => {
    if (!e || !e.text) return false;
    if (!canViewEntry(e, viewer)) return false;
    if (branch && e.branch !== branch) return false;
    if (witness && e.witness !== witness) return false;
    if (kind && e.kind !== kind) return false;
    if (!q) return true;
    return `${e.text} ${e.kind || ''} ${e.sceneName || ''} ${e.branch || ''} ${e.witness || ''} ${(e.tags || []).join(' ')}`
      .toLowerCase().includes(q);
  });

  const ordered = options.order === 'asc' ? visibleEntries.slice() : visibleEntries.slice().reverse();
  const total = ordered.length;
  const items = ordered.slice(offset, offset + limit);
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const nextOffset = offset + items.length < total ? offset + items.length : null;
  return { items, total, offset, limit, page, totalPages, hasMore: nextOffset !== null, nextOffset };
}

export function searchLifeTimeline(actorOrEntries, query = '', options = {}) {
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 100;
  return queryLifeTimeline(actorOrEntries, { ...options, query, limit }).items;
}

export const DAY_SLOTS = ['morning', 'afternoon', 'dusk', 'night'];
export const DAY_SLOT_LABELS = Object.freeze({
  morning: '清晨',
  afternoon: '午后',
  dusk: '黄昏',
  night: '夜晚',
  any: '随时',
});
export const TASK_STATUSES = ['ready', 'due', 'deferred', 'completed', 'cancelled'];

/**
 * Deterministic due-now slot semantics derived purely from lifeTick (no wall-clock dependency):
 * step 0 and step 1 -> 'morning', step 2 -> 'afternoon', step 3 -> 'dusk', step 4 -> 'night', repeating every 4 steps.
 */
export function slotForLifeTick(lifeTick) {
  const step = Math.max(0, Number.isFinite(lifeTick) ? Math.floor(lifeTick) : 0);
  return DAY_SLOTS[(step > 0 ? step - 1 : 0) % DAY_SLOTS.length];
}

export function evaluateTaskLifecycle(task, lifeTick) {
  const currentSlot = slotForLifeTick(lifeTick);
  if (!task || task.status === 'completed' || task.done) {
    return { status: 'completed', dueNow: false, eligible: false, currentSlot };
  }
  if (task.status === 'cancelled') {
    return { status: 'cancelled', dueNow: false, eligible: false, currentSlot };
  }
  const hasDeferTick = Number.isFinite(task.deferredUntilTick);
  if (task.status === 'deferred') {
    if (!hasDeferTick || lifeTick < task.deferredUntilTick) {
      return { status: 'deferred', dueNow: false, eligible: false, currentSlot };
    }
    return { status: 'due', dueNow: true, eligible: true, currentSlot };
  }
  const dueNow = task.slot === 'any' || task.slot === currentSlot;
  return { status: dueNow ? 'due' : 'ready', dueNow, eligible: dueNow, currentSlot };
}

function normalizeTaskStatus(t) {
  const raw = typeof t?.status === 'string' ? t.status : '';
  if (raw === 'completed' || raw === 'done') return 'completed';
  if (raw === 'cancelled') return 'cancelled';
  if (raw === 'deferred') return 'deferred';
  if (raw === 'ready' || raw === 'due') return raw;
  return t?.done ? 'completed' : 'ready';
}

function normalizeScheduleTasks(card) {
  const raw = Array.isArray(card.life?.scheduleTasks) ? card.life.scheduleTasks : [];
  return raw
    .filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string')
    .map((t) => {
      const status = normalizeTaskStatus(t);
      const done = status === 'completed';
      const createdAtTick = Number.isFinite(t.createdAtTick) ? t.createdAtTick : 0;
      return {
        id: t.id,
        slot: ['morning', 'afternoon', 'dusk', 'night', 'any'].includes(t.slot) ? t.slot : 'any',
        title: t.title.slice(0, 80),
        action: Object.hasOwn(jobs, t.action) ? t.action : 'work',
        note: String(t.note || '').slice(0, 160),
        status,
        done,
        branch: String(t.branch || 'main'),
        createdAtTick,
        updatedAtTick: Number.isFinite(t.updatedAtTick) ? t.updatedAtTick : createdAtTick,
        completedAtTick: done ? (Number.isFinite(t.completedAtTick) ? t.completedAtTick : null) : null,
        cancelledAtTick: status === 'cancelled' ? (Number.isFinite(t.cancelledAtTick) ? t.cancelledAtTick : null) : null,
        deferredUntilTick: status === 'deferred' && Number.isFinite(t.deferredUntilTick) ? Math.floor(t.deferredUntilTick) : null,
        executedAtTick: Number.isFinite(t.executedAtTick) ? t.executedAtTick : null,
      };
    });
}

export function lifeBubbleFor(card, scene, waitingText = '') {
  const inv = card.life?.invitation;
  if (inv?.status === 'open') {
    return {
      tone: 'invite',
      speaker: card.name,
      text: inv.interactionId === 'train_skill'
        ? '刚才那一段，我还想和你再练一次。现在有空吗？'
        : '上回一起坐着很舒服。要不要再陪我一会儿？',
    };
  }
  const latest = (card.life?.timeline || card.life?.log || []).at(-1);
  if (latest?.text) {
    return {
      tone: latest.kind === 'invite' ? 'invite' : latest.kind === 'task' ? 'task' : 'activity',
      speaker: card.name,
      text: latest.text,
    };
  }
  if (waitingText) return { tone: 'wait', speaker: card.name, text: waitingText };
  return {
    tone: 'idle',
    speaker: card.name,
    text: scene ? `在${scene.name}安静地待着。` : '还没入场，随时可以开始独立生活。',
  };
}
export function lifeWorld(st, rp) {
  const preset = rp.preset || 'windblume';
  const locations = preset === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
  const people = Object.entries(rp.relationships || {}).map(([id,n]) => ({...n,id}));
  const actors = { ...st.actors }, scenes = { ...st.scenes };
  const existing = Object.values(actors);
  for (const a of existing) if (a.lifePreset && a.lifePreset !== preset) delete actors[a.id];
  for (const sc of Object.values(scenes)) if (sc.lifePreset && sc.lifePreset !== preset) delete scenes[sc.id];
  const cards = Object.values(actors);
  for (const n of people) {
    if (cards.some(a => matchIdentity(a,cards,people)?.id === n.id)) continue;
    const loc = locations.find(l => l.id === n.location);
    const at = scenes[n.location] || Object.values(scenes).find(s => loc && s.name === loc.name);
    const sc = at || { ...createSceneCard({id:n.location, name:loc?.name || n.location}), lifePreset:preset };
    if (actors[n.id]) continue;
    actors[n.id] = { ...createActorCard({id:n.id,name:n.name,archetype:n.role}), lifePreset:preset };
    scenes[sc.id] = { ...sc, occupants: [...new Set([...sc.occupants, n.id])] };
  }
  return { ...st, actors, scenes, preset };
}

export function waitingFor(s) {
  if (s.activeGamelet && !s.activeGamelet.settled) return `等待你的选择 · ${s.activeGamelet.title}`;
  if (s.pendingGamelets?.length) return '有尚未处理的博弈';
  return '';
}

function requestView(request, scene, scenes) {
  if (request?.status !== 'pending') return request || null;
  const destination = scenes[request.sceneId];
  const delay = !destination ? '原地点已不存在，可以取消委托。'
    : scene?.id !== request.sceneId ? `已离开${destination.name}，返回后继续打听。` : '';
  return { ...request, delay };
}

function lifePriority(card, scene) {
  const request = card.life?.request;
  return {
    tired:stock(card,'fatigue') >= 65,
    investigate:!!scene && request?.status === 'pending' && request.sceneId === scene.id,
  };
}

export const GAMELET_FOLLOWUP_RECENCY_TICKS = 12;

function resolveActorWitnessForGamelet(card, context = {}) {
  const bound = actorBinding(card);
  if (bound) return String(bound).slice(0, 64);
  if (context.cards && context.rp?.relationships) {
    const people = Object.keys(context.rp.relationships).map((pid) => ({ id: pid }));
    if (people.length) {
      const matched = matchIdentity(card, context.cards, people);
      if (matched?.id) return String(matched.id).slice(0, 64);
    }
  }
  return String(card?.life?.witness || card?.linkedOcId || card?.id || '').slice(0, 64);
}

function gameletFollowupKey(ev) {
  if (!ev || !ev.id || !Number.isSafeInteger(ev.version) || ev.version < 1) return '';
  return `${ev.id}@v${ev.version}`;
}

function consumedGameletRefs(card) {
  const refs = new Set();
  if (!card) return refs;
  const fromDecision = card.life?.decision?.sourceRef;
  if (typeof fromDecision === 'string' && fromDecision) refs.add(fromDecision);
  const timeline = mergeTimelineEntries(card, card.life?.branch || 'main');
  for (const e of timeline) {
    if (typeof e?.sourceRef === 'string' && e.sourceRef) refs.add(e.sourceRef);
    if (Array.isArray(e?.tags)) {
      for (const tag of e.tags) {
        if (typeof tag === 'string' && tag.startsWith('gamelet_ref:')) refs.add(tag.slice('gamelet_ref:'.length));
      }
    }
  }
  return refs;
}

function mapGameletToFollowupJob(card, ev) {
  const tired = stock(card, 'fatigue') >= 65;
  if (tired) {
    return {
      job: 'rest',
      label: '休息',
      activity: '休整平复 · 回顾方才的对局',
      reasonTag: '疲劳偏高，先休整再跟进',
    };
  }
  const type = String(ev.gameletType || '').toLowerCase();
  if (type === 'wits_duel' || type === 'beat_tension' || type === 'activity.observe' || ev.activityKind === 'observe') {
    return {
      job: 'observe',
      label: '留意周围',
      activity: `复盘观察 · ${ev.title || '刚才的公开对局'}`,
      reasonTag: '跟进刚才的公开对局',
    };
  }
  return {
    job: 'train',
    label: '练习',
    activity: `巩固练习 · ${ev.title || '刚才的公开对局'}`,
    reasonTag: '跟进刚才的公开对局',
  };
}

export function selectEligibleGameletFollowup(state, card, options = {}) {
  if (!state || !card?.dynamics) return null;
  const preset = options.preset || state.preset || options.rp?.preset || 'windblume';
  if (state.preset && state.preset !== preset) return null;
  if (card.lifePreset && card.lifePreset !== preset) return null;
  const branch = resolveBranch(card, { branch: options.branch }, { state, rp: options.rp });
  const expectedWitness = options.witness
    ? String(options.witness).slice(0, 64)
    : resolveActorWitnessForGamelet(card, { cards: Object.values(state.actors || {}), rp: options.rp });
  if (!expectedWitness) return null;
  const curWorldTick = state.worldTick ?? state.tick ?? 0;
  const scene = Object.values(state.scenes || {}).find((sc) => Array.isArray(sc?.occupants) && sc.occupants.includes(card.id)) || null;
  const sceneId = scene?.id || null;
  const rawResults = Array.isArray(card.life?.gameletResult)
    ? card.life.gameletResult
    : (card.life?.gameletResult ? [card.life.gameletResult] : []);
  if (!rawResults.length) return null;
  const authoritative = Array.isArray(state.gameletEvents) ? state.gameletEvents : [];
  if (!authoritative.length) return null;
  const consumed = consumedGameletRefs(card);
  const candidates = [];
  for (const ev of rawResults) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.actorId !== card.id) continue;
    if (ev.witness !== expectedWitness) continue;
    if (ev.preset !== preset) continue;
    if (ev.branch && ev.branch !== branch) continue;
    if (!ev.branch && branch !== preset) continue;
    if (ev.visibility !== 'public') continue;
    if (!ev.id || !ev.instanceId || !Number.isSafeInteger(ev.version) || ev.version < 1) continue;
    if (!Number.isSafeInteger(ev.tick) || ev.tick < 0 || ev.tick > curWorldTick) continue;
    if (curWorldTick - ev.tick > GAMELET_FOLLOWUP_RECENCY_TICKS) continue;
    if (sceneId && ev.sceneId && ev.sceneId !== sceneId) continue;
    if (!ev.sceneId || !ev.traceId) continue;
    const authMatch = authoritative.find((ae) =>
      ae && ae.id === ev.id && ae.version === ev.version && ae.actorId === ev.actorId
      && ae.witness === ev.witness && ae.instanceId === ev.instanceId
      && ae.sceneId === ev.sceneId && ae.traceId === ev.traceId
      && ae.preset === ev.preset && ae.tick === ev.tick && ae.visibility === 'public'
      && (!ev.branch || !ae.branch || ae.branch === ev.branch),
    );
    if (!authMatch) continue;
    const ref = gameletFollowupKey(authMatch);
    if (!ref || consumed.has(ref)) continue;
    const projected = projectGameletEvent(state, authMatch);
    if (!projected || projected.visibility !== 'public' || projected.sceneVisibility !== 'public') continue;
    if (!projected.traceExists || !projected.canSave) continue;
    if (!projected.publicText) continue;
    candidates.push({ ev: authMatch, projected, sourceRef: ref });
  }
  if (!candidates.length) return null;
  candidates.sort((x, y) => {
    if (y.ev.tick !== x.ev.tick) return y.ev.tick - x.ev.tick;
    if (y.ev.version !== x.ev.version) return y.ev.version - x.ev.version;
    return String(y.ev.id).localeCompare(String(x.ev.id));
  });
  const chosen = candidates[0];
  const mapped = mapGameletToFollowupJob(card, chosen.ev);
  return {
    sourceRef: chosen.sourceRef,
    eventId: chosen.ev.id,
    version: chosen.ev.version,
    instanceId: chosen.ev.instanceId,
    sceneId: chosen.ev.sceneId,
    sceneName: chosen.projected.sceneName || chosen.ev.sceneId,
    traceId: chosen.ev.traceId,
    preset: chosen.ev.preset,
    branch,
    witness: chosen.ev.witness,
    tick: chosen.ev.tick,
    gameletType: chosen.ev.gameletType || '',
    title: chosen.ev.title || '',
    publicText: chosen.projected.publicText,
    job: mapped.job,
    activity: mapped.activity,
    reasonTag: mapped.reasonTag,
  };
}

export function resolveLifePersonality(state, card, options = {}) {
  const ocGraph = options.ocGraph || null;
  const preset = options.preset || state?.preset || options.rp?.preset || 'windblume';
  const defaultProvider = { enabled: true, version: OC_MIND_MODULE_VERSION, providerId: 'studio.personality' };
  const providerState = options.ocProviderState || defaultProvider;
  const base = {
    status: 'unavailable',
    code: 'NO_OC_GRAPH',
    nodeId: null,
    ocGraphRev: null,
    sourceRef: null,
    providerId: providerState?.providerId || 'studio.personality',
    version: providerState?.version || OC_MIND_MODULE_VERSION,
    preset,
    reasonTag: '',
    publicSummary: '',
    values: null,
    traits: null,
    needs: null,
    job: null,
    score: 0,
    scores: null,
    drivers: [],
  };
  if (providerState?.enabled === false) {
    return { ...base, status: 'provider_disabled', code: 'PROVIDER_DISABLED' };
  }
  if (!ocGraph || !Array.isArray(ocGraph.nodes)) {
    return base;
  }
  const graphPreset = ocGraph.preset || 'windblume';
  if (graphPreset !== preset) {
    return { ...base, status: 'preset_mismatch', code: 'PRESET_MISMATCH', preset: graphPreset };
  }
  // Stable ID binding only — no name matching.
  const boundId = actorBinding(card);
  if (!boundId || typeof boundId !== 'string') {
    return { ...base, status: 'unbound', code: 'NO_UNIQUE_BINDING' };
  }
  const cards = Object.values(state?.actors || {});
  const matches = cards.filter((c) => actorBinding(c) === boundId);
  if (matches.length !== 1 || matches[0].id !== card.id) {
    return { ...base, status: 'unbound', code: 'NO_UNIQUE_BINDING' };
  }
  const ocNodes = ocGraph.nodes.filter((n) => n && n.kind === 'oc' && n.id === boundId);
  if (ocNodes.length !== 1) {
    return { ...base, status: 'unbound', code: 'NO_UNIQUE_BINDING' };
  }
  // Strictly non-author observer so resolveOcSubject strips blindSpot/suspects.
  const resolved = resolveOcSubject(ocGraph, {
    nodeId: boundId,
    observer: 'life_planner',
    purpose: 'life_plan',
    providerState,
  });
  if (!resolved?.ok) {
    const status = resolved?.code === 'PROVIDER_DISABLED'
      ? 'provider_disabled'
      : resolved?.code === 'PROVIDER_VERSION_MISMATCH'
        ? 'provider_mismatch'
        : 'unavailable';
    return {
      ...base,
      status,
      code: resolved?.code || 'RESOLVE_FAILED',
      ocGraphRev: resolved?.ocRev || null,
      providerId: resolved?.providerId || base.providerId,
      version: resolved?.version || base.version,
    };
  }
  // Only public structured personality fields (values / traits / needs); never beliefs.suspects or blindSpot.
  const v = resolved.values || {};
  const tr = resolved.traits || {};
  const nd = resolved.needs || {};
  const num = (obj, k, def = 50) => {
    const x = Number(obj?.[k]);
    return Number.isFinite(x) ? Math.max(0, Math.min(100, x)) : def;
  };
  const values = {
    autonomy: num(v, 'autonomy'),
    pact: num(v, 'pact'),
    order: num(v, 'order'),
    loyalty: num(v, 'loyalty'),
    selfProtect: num(v, 'selfProtect'),
    truthSeek: num(v, 'truthSeek'),
  };
  const traits = {
    openness: num(tr, 'openness'),
    conscientious: num(tr, 'conscientious'),
    extraversion: num(tr, 'extraversion'),
    agreeable: num(tr, 'agreeable'),
    neuroticism: num(tr, 'neuroticism'),
  };
  const needs = {
    safety: num(nd, 'safety', 60),
    belonging: num(nd, 'belonging', 55),
    control: num(nd, 'control', 60),
    dignity: num(nd, 'dignity', 70),
  };
  const fatigue = stock(card, 'fatigue');
  // Deterministic value-score selection over jobs using public values/traits/needs only.
  const safetyDeficit = Math.max(0, 65 - needs.safety);
  const controlDeficit = Math.max(0, 65 - needs.control);
  const scores = {
    rest: Math.round(
      (values.selfProtect - 50) * 1.1
      + (traits.neuroticism - 50) * 0.6
      + safetyDeficit * 1.2
      + (fatigue >= 45 ? (fatigue - 35) * 0.8 : 0),
    ),
    work: Math.round(
      (values.order - 50) * 1.1
      + (values.pact - 50) * 0.7
      + (traits.conscientious - 50) * 0.9,
    ),
    train: Math.round(
      (values.autonomy - 50) * 0.9
      + (values.loyalty - 50) * 0.4
      + controlDeficit * 0.9
      + (traits.extraversion - 50) * 0.5,
    ),
    observe: Math.round(
      (values.truthSeek - 50) * 1.2
      + (traits.openness - 50) * 0.8
      + (traits.neuroticism - 50) * 0.35
      + Math.max(0, 55 - needs.safety) * 0.4,
    ),
  };
  const jobOrder = ['observe', 'work', 'train', 'rest'];
  let bestJob = jobOrder[0];
  for (const k of jobOrder) {
    if (scores[k] > scores[bestJob]) bestJob = k;
  }
  const bestScore = scores[bestJob];
  const activeThreshold = 15;
  const active = bestScore >= activeThreshold;
  const labelMap = {
    autonomy: '自治', pact: '契约', order: '秩序', loyalty: '情义', selfProtect: '自保', truthSeek: '求真',
    openness: '开放', conscientious: '尽责', extraversion: '外倾', agreeable: '宜人', neuroticism: '敏感',
    safety: '安全感缺口', control: '掌控感缺口',
  };
  const driverList = [];
  if (bestJob === 'observe') {
    driverList.push(['truthSeek', values.truthSeek - 50], ['openness', traits.openness - 50]);
  } else if (bestJob === 'work') {
    driverList.push(['order', values.order - 50], ['pact', values.pact - 50], ['conscientious', traits.conscientious - 50]);
  } else if (bestJob === 'train') {
    driverList.push(['autonomy', values.autonomy - 50], ['control', controlDeficit], ['extraversion', traits.extraversion - 50]);
  } else {
    driverList.push(['selfProtect', values.selfProtect - 50], ['safety', safetyDeficit], ['neuroticism', traits.neuroticism - 50]);
  }
  driverList.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
  const topDrivers = driverList
    .filter(([, delta]) => delta > 0)
    .slice(0, 2)
    .map(([k]) => labelMap[k] || k);
  const ocGraphRev = resolved.ocRev;
  const sourceRef = `oc:${boundId}@${ocGraphRev}`;
  const reasonTag = active
    ? (topDrivers.length ? `受公开人格倾向影响（${topDrivers.join('、')}）` : '受公开人格倾向影响')
    : '公开人格倾向均衡，沿用日常节奏';
  return {
    status: active ? 'applied' : 'neutral',
    code: 'OK',
    nodeId: boundId,
    ocGraphRev,
    sourceRef,
    providerId: resolved.providerId,
    version: resolved.version,
    preset: resolved.preset,
    reasonTag,
    publicSummary: topDrivers.length ? `${jobs[bestJob][0]} · ${topDrivers.join('、')}` : jobs[bestJob][0],
    values,
    traits,
    needs,
    job: active ? bestJob : null,
    score: bestScore,
    scores,
    drivers: topDrivers,
  };
}

export function planSoloStepDecision(state, card, options = {}) {
  if (!state || !card?.dynamics) return null;
  const curWorldTick = state.worldTick ?? state.tick ?? 0;
  const lifeTick = (state.lifeTick ?? state.tick ?? 0) + 1;
  const currentSlot = slotForLifeTick(lifeTick);
  const branch = resolveBranch(card, { branch: options.branch }, { state, rp: options.rp });
  const witness = resolveWitness(card, { witness: options.witness }, { state, rp: options.rp, cards: Object.values(state.actors || {}) });
  const tasks = normalizeScheduleTasks(card);
  const nextTaskIdx = tasks.findIndex((t) => t.branch === branch && evaluateTaskLifecycle(t, lifeTick).eligible);
  const nextTask = nextTaskIdx >= 0 ? tasks[nextTaskIdx] : null;
  const routine = routines.find(([pattern]) => pattern.test(card.archetype || ''));
  const schedule = routine?.[1] || ['work', 'train', 'observe', 'rest'];
  const chosenPlan = card.life?.plan && card.life.plan !== 'auto' ? card.life.plan : null;
  const tired = stock(card, 'fatigue') >= 65;
  const followup = (!nextTask && !chosenPlan)
    ? selectEligibleGameletFollowup(state, card, { branch, preset: options.preset, rp: options.rp })
    : null;
  const personality = resolveLifePersonality(state, card, {
    ocGraph: options.ocGraph,
    ocProviderState: options.ocProviderState,
    preset: options.preset || state.preset || options.rp?.preset,
    rp: options.rp,
  });
  const personalityActive = !nextTask && !chosenPlan && !followup && !tired && personality.status === 'applied' && Boolean(personality.job);
  const job = nextTask
    ? nextTask.action
    : chosenPlan
      ? chosenPlan
      : followup
        ? followup.job
        : tired
          ? 'rest'
          : personalityActive
            ? personality.job
            : schedule[(lifeTick - 1) % schedule.length];
  const [label, fatigueDelta, tensionDelta, gain] = jobs[job];
  const selected = nextTask
    ? 'task'
    : chosenPlan
      ? 'plan'
      : followup
        ? 'gamelet'
        : tired
          ? 'rest'
          : personalityActive
            ? 'personality'
            : 'routine';
  const activity = nextTask
    ? nextTask.title
    : followup
      ? followup.activity
      : tired
        ? '休息'
        : (job === 'work' ? routine?.[2] || '整理手边的事务' : job === 'train' && routine ? `${label} · ${routine[3]}` : label);
  const nextSlotLabel = DAY_SLOT_LABELS[currentSlot] || currentSlot;
  const reason = nextTask
    ? `按日程任务 · ${DAY_SLOT_LABELS[nextTask.slot] || nextTask.slot}（已完成）`
    : chosenPlan
      ? '照你的安排'
      : followup
        ? `受刚才公开对局影响（${followup.reasonTag}）：${followup.title || '对局结算'}`
        : tired
          ? '体力不足，先缓一缓'
          : personalityActive
            ? `${personality.reasonTag} · ${nextSlotLabel}`
            : personality.status === 'provider_disabled'
              ? `独立生活节奏 · ${nextSlotLabel}（人格提供者已停用）`
              : personality.status === 'provider_mismatch'
                ? `独立生活节奏 · ${nextSlotLabel}（人格提供者版本不兼容）`
                : `独立生活节奏 · ${nextSlotLabel}`;
  const sourceRef = followup?.sourceRef || (personalityActive ? personality.sourceRef : null);
  return {
    selected,
    job,
    label,
    fatigueDelta,
    tensionDelta,
    gain,
    activity,
    reason,
    lifeTick,
    worldTick: curWorldTick,
    currentSlot,
    branch,
    witness,
    taskId: nextTask?.id || null,
    taskIdx: nextTaskIdx,
    task: nextTask,
    sourceRef,
    ocGraphRev: personality.ocGraphRev || null,
    personality: {
      status: personality.status,
      code: personality.code,
      nodeId: personality.nodeId,
      ocGraphRev: personality.ocGraphRev,
      sourceRef: personality.sourceRef,
      providerId: personality.providerId,
      version: personality.version,
      reasonTag: personality.reasonTag,
      drivers: personality.drivers,
      score: personality.score,
      scores: personality.scores,
    },
    followup: followup ? {
      sourceRef: followup.sourceRef,
      eventId: followup.eventId,
      version: followup.version,
      instanceId: followup.instanceId,
      sceneId: followup.sceneId,
      sceneName: followup.sceneName,
      traceId: followup.traceId,
      tick: followup.tick,
      gameletType: followup.gameletType,
      title: followup.title,
      reasonTag: followup.reasonTag,
    } : null,
  };
}

export function trainingStatus(state, card, scene, scope=lifeScope(state)) {
  const { tired, investigate } = lifePriority(card,scene);
  const waiting = scope.open.includes(scene?.id)?'':waitingFor(state);
  const delay = waiting || (!scene ? '等待入场' : tired ? '先休息，恢复体力后再练' : investigate ? '先完成当前地点的委托'
    : card.life?.dutyPlan ? '巡防安排处理后再练' : '');
  const planned = card.life?.plan === 'train';
  return { planned, ready:!delay, delay, detail:`${planned ? '已安排' : '可安排'} · ${delay || '下一刻训练'}` };
}

function attendanceDelay(state,actor,scene){
  if(!scene || scene.id!==actor.life.invitation.sceneId)return '等对方回到约定地点';
  if(waitingFor(state))return '等待当前活动结束';
  return lifePriority(actor,scene).tired?'等对方恢复体力':'';
}

export function planSharedInvitation(state, actor, scene, options = {}) {
  const shared = actor?.life?.sharedActivity;
  if (!shared || !scene || shared.sceneId !== scene.id) return { eligible: false, offer: false, disposition: 'none', reason: '' };
  if (options.local) return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  const branch = options.branch ?? resolveBranch(actor, {}, { state, rp: options.rp });
  const preset = options.preset ?? state.preset ?? options.rp?.preset ?? 'windblume';
  const witness = options.witness ?? resolveWitness(actor, {}, { state, rp: options.rp, cards: options.cards });
  if (shared.branch && shared.branch !== branch) return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  if (shared.preset && shared.preset !== preset) return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  if (shared.witness && shared.witness !== witness) return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  if (shared.actorId && shared.actorId !== actor.id) return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  const invStatus = actor.life?.invitation?.status;
  if (invStatus === 'open' || invStatus === 'booked') return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  if (
    options.tired || options.alert || options.revisit || options.pending ||
    options.requestPending || (options.plan && options.plan !== 'auto')
  ) {
    return { eligible: false, offer: false, disposition: 'blocked', reason: '' };
  }
  const rel = actor.relations?.player || {};
  const trust = Number.isFinite(rel.trust) ? rel.trust : null;
  const resentment = Number.isFinite(rel.resentment) ? rel.resentment : null;
  const label = shared.label || SOLO_INTERACTION_CATALOG[shared.interactionId]?.label || '';
  if (resentment !== null && resentment >= 60 && (trust === null || trust < 40)) {
    return {
      eligible: true,
      offer: false,
      disposition: 'hold_back',
      label,
      interactionId: shared.interactionId,
      branch,
      preset,
      witness,
      reason: `上次一起${label}后仍有心结，暂不主动邀约`,
    };
  }
  if (trust !== null && trust < 25) {
    return {
      eligible: true,
      offer: false,
      disposition: 'hold_back',
      label,
      interactionId: shared.interactionId,
      branch,
      preset,
      witness,
      reason: `彼此尚不够信任，先各自相处`,
    };
  }
  const isWarm = trust !== null && trust >= 65 && (resentment === null || resentment < 25);
  return {
    eligible: true,
    offer: true,
    disposition: isWarm ? 'offer_warm' : 'offer',
    label,
    interactionId: shared.interactionId,
    branch,
    preset,
    witness,
    reason: isWarm ? `想起上次一起${label}很安心，愿意再邀你一次` : `可能邀请你再一起${label}`,
  };
}

export function lifeSnapshot(s, rp, sim, options = {}) {
  const worldDisabled = Boolean(options.worldDisabled || rp?.worldDisabled);
  const storyDisabled = Boolean(options.storyDisabled || rp?.storyDisabled);
  const preset = rp?.preset || s.preset || 'windblume';
  const people = Object.entries(rp?.relationships || {}).map(([id,n]) => ({...n,id}));
  const cards = Object.values(s.actors);
  const scope=lifeScope(s);
  let companionId = '';
  const worldTick = s.worldTick ?? s.tick ?? 0;
  const lifeTick = s.lifeTick ?? s.tick ?? 0;
  const currentSlot = slotForLifeTick(lifeTick);
  const actors = cards.map(a => {
    const n = matchIdentity(a, cards, people);
    if (n && n.id === companionIdentity(rp || {})) companionId = a.id;
    const scene = Object.values(s.scenes).find(sc => sc.occupants.includes(a.id));
    const timeline = mergeTimelineEntries(a, preset);
    const scheduleTasks = normalizeScheduleTasks(a).map((t) => {
      const lc = evaluateTaskLifecycle(t, lifeTick);
      return { ...t, effectiveStatus: lc.status, dueNow: lc.dueNow, eligible: lc.eligible, currentSlot: lc.currentSlot };
    });
    const activeTasks = scheduleTasks.filter((t) => t.effectiveStatus !== 'completed' && t.effectiveStatus !== 'cancelled');
    const historyTasks = scheduleTasks.filter((t) => t.effectiveStatus === 'completed' || t.effectiveStatus === 'cancelled');
    const branch = resolveBranch(a, {}, { state: s, rp });
    const witnessScopes = [...new Set(['self', ...(n ? [n.id] : []), ...timeline.map(e => e.witness).filter(Boolean)])];
    const branches = [...new Set([preset, branch, ...timeline.map(e => e.branch).filter(Boolean)])];
    const timelinePage = queryLifeTimeline(timeline, {
      query: options.timelineQuery ?? '',
      branch: options.timelineBranch ?? '',
      witness: options.timelineWitness ?? '',
      viewer: options.viewer || 'self',
      offset: options.timelineOffset ?? 0,
      limit: options.timelineLimit ?? 50,
    });
    const bubble = lifeBubbleFor(a, scene, waitingFor(s));
    const memories = (!storyDisabled && n && rp) ? companionView({...rp, companion:n.name}).history
      .filter(h => h.witness === n.id && h.role === 'narrator' && !h.obsolete)
      .slice(-6).map(h => ({turn:h.turn, text:h.content, witness:n.id, branch:preset})) : [];
    const linkedOcId = n?.id || a.linkedOcId || null;
    const identityScope = {
      actorId: a.id,
      linkedOcId,
      independent: Boolean(a.independent || !n),
      branch,
      witness: resolveWitness(a, {}, { state: s, rp, cards }),
      preset,
    };
    const nextStepPreview = planSoloStepDecision(s, a, {
      branch,
      preset,
      rp,
      ocGraph: options.ocGraph || null,
      ocProviderState: options.ocProviderState,
    });
    const invitationPreview = planSharedInvitation(s, a, scene, {
      branch,
      preset,
      witness: identityScope.witness,
      rp,
      cards,
    });
    const actorSnap = { id:a.id, name:a.name, role:a.archetype || n?.role || '', location:scene?.name || '尚未入场',
      sceneId:scene?.id || null,
      activity:a.life?.activity || '自由活动', reason:a.life?.reason || '还没有安排', plan:a.life?.plan || 'auto',
      practice:a.life?.practice || 0, lifeLog:a.life?.log || [], timeline, timelineTotal:timeline.length,
      timelinePage,
      scheduleTasks, activeTasks, historyTasks, currentSlot, bubble, branch, witnessScopes, branches, identityScope,
      nextStepPreview: nextStepPreview ? {
        selected: nextStepPreview.selected,
        job: nextStepPreview.job,
        label: nextStepPreview.label,
        activity: nextStepPreview.activity,
        reason: nextStepPreview.reason,
        lifeTick: nextStepPreview.lifeTick,
        worldTick: nextStepPreview.worldTick,
        currentSlot: nextStepPreview.currentSlot,
        branch: nextStepPreview.branch,
        taskId: nextStepPreview.taskId,
        sourceRef: nextStepPreview.sourceRef,
        ocGraphRev: nextStepPreview.ocGraphRev,
        personality: nextStepPreview.personality,
        followup: nextStepPreview.followup,
      } : null,
      invitationPreview: invitationPreview.eligible ? {
        offer: invitationPreview.offer,
        disposition: invitationPreview.disposition,
        ...(invitationPreview.disposition === 'hold_back'
          ? { visibility: 'private' }
          : { reason: invitationPreview.reason }),
        label: invitationPreview.label,
        interactionId: invitationPreview.interactionId,
      } : null,
      fatigue:stock(a,'fatigue'), safety:stock(a,'safety'),
      arousal:stock(a,'arousal'), relations:{ player:a.relations.player }, linkedOcId, skills:a.skills,
      training:trainingStatus(s,a,scene,scope), request:requestView(a.life?.request,scene,s.scenes),
      localScene:scope.open.includes(scene?.id)?scene.id:null, localSteps:a.life?.localSteps || 0,
      localReason:waitingFor(s) ? scope.reasons[scene?.id] || (scene?'可单独推进':'尚未入场') : '',
      notice:a.life?.notice || null,
      invitation:a.life?.invitation && (
        (!a.life.invitation.branch || a.life.invitation.branch === branch)
        && (!a.life.invitation.preset || a.life.invitation.preset === preset)
        && (!a.life.invitation.witness || a.life.invitation.witness === 'self' || a.life.invitation.witness === identityScope.witness)
      ) ? a.life.invitation : null,
      decision:a.life?.decision || null,
      inviteDelay:a.life?.invitation?.status==='booked'
        && (!a.life.invitation.branch || a.life.invitation.branch === branch)
        && (!a.life.invitation.preset || a.life.invitation.preset === preset)
        && (!a.life.invitation.witness || a.life.invitation.witness === 'self' || a.life.invitation.witness === identityScope.witness)
        ? attendanceDelay(s,a,scene) : '',
      duty:worldDisabled ? null : patrolSource(a,{cards,rp,sim}), dutyPlan:a.life?.dutyPlan || null, dutyResult:a.life?.dutyResult || null,
      memories,
      standalone: Boolean(a.independent || !n || !scene),
      providers: {
        world: worldDisabled ? 'disabled' : 'active',
        story: storyDisabled ? 'disabled' : 'active',
        life: 'active',
      },
      optionalLinks: {
        gallery: `/oc-gallery?actorId=${encodeURIComponent(a.id)}`,
        stage: worldDisabled
          ? null
          : `/?studioCat=actors&selectedKind=actor&selectedId=${encodeURIComponent(a.id)}&actorId=${encodeURIComponent(a.id)}`,
        story: storyDisabled
          ? null
          : `/director?actorId=${encodeURIComponent(a.id)}`
            + `&returnTo=${encodeURIComponent('/oc-gallery?actorId=' + encodeURIComponent(a.id))}`,
      },
    };
    actorSnap.bubbles = collectActorBubbles(actorSnap, { waiting: waitingFor(s) });
    return actorSnap;
  });
  const waiting = waitingFor(s);
  const today = buildTodayView(actors, {
    lifeTick,
    slot: currentSlot,
    slotForLifeTick,
    slotLabels: DAY_SLOT_LABELS,
    waiting,
  });
  return { ok:true, actors, companionId, tick:s.tick, worldTick, lifeTick, currentSlot, turn:rp?.turn??0, waiting,
    today,
    preset, personal:true, canCancel:true,
    providers: {
      world: worldDisabled ? 'disabled' : 'active',
      story: storyDisabled ? 'disabled' : 'active',
      life: 'active',
    },
    fallbackMode: worldDisabled || storyDisabled ? 'standalone_life' : 'connected',
  };
}

export function lifeAction(state, body, context={}) {
  const cardsNow = Object.values(state.actors);
  const source=card=>patrolSource(card,{...context,cards:cardsNow});
  const markCtx = { state, rp: context.rp, cards: cardsNow };
  const markWithMeta = (actor, tick, text, patch = {}, meta = {}) => {
    const lifeTick = meta.lifeTick ?? state.lifeTick ?? tick;
    const worldTick = meta.worldTick ?? state.worldTick ?? tick;
    const branch = resolveBranch(actor, meta, markCtx);
    const witness = resolveWitness(actor, meta, markCtx);
    return mark(actor, tick, text, patch, {
      ...meta,
      lifeTick,
      worldTick,
      branch,
      witness,
      preset: state.preset || context.rp?.preset || 'windblume',
    });
  };
  const { op, actorId, action, interactionId } = body;
  const a = state.actors[actorId];
  const local=op==='localStep';
  if(local){
    const scope=lifeScope(state);
    if(!scope.open.includes(body.sceneId) || !state.scenes[body.sceneId].occupants.includes(actorId)){
      return {ok:false,code:'LOCAL_STEP_BLOCKED'};
    }
  }
  if (op !== 'step' && !local) {
    if (!a?.dynamics) return {ok:false,code:'UNKNOWN_ACTOR'};
    if (op === 'scheduleDuty' || op === 'cancelDuty') {
      const pending=a.life?.dutyPlan;
      const duty=source(a);
      if(op==='scheduleDuty' && (pending || !sameDuty(duty,body.source))) return {ok:false,code:'STALE_DUTY'};
      if(op==='cancelDuty' && !pending)return {ok:false,code:'NO_DUTY'};
      const schedule=op==='scheduleDuty';
      const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
      const next=markWithMeta(a,state.tick,schedule?`安排巡防 · ${duty.label}`:'已取消巡防安排',{
        dutyPlan:schedule?duty:null,dutyResult:schedule?null:{...pending,status:'cancelled',tick:state.tick},
      },{
        kind:'duty',
        sceneId:scene?.id||null,
        sceneName:scene?.name||null,
        branch:body.branch,
        witness:body.witness,
        tags:['duty',schedule?'schedule':'cancel'],
      });
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
    }
    if (op === 'cancel') {
      const current = a.life?.request;
      if (current?.status !== 'pending') return {ok:false,code:'NO_PENDING_REQUEST'};
      const request = {...current,status:'cancelled',finished:state.tick,report:'这件事已取消。'};
      const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:markWithMeta(a,state.tick,'已取消打听消息的委托',{request},{
        kind:'request',
        sceneId:scene?.id||current.sceneId||null,
        sceneName:scene?.name||state.scenes[current.sceneId]?.name||null,
        branch:body.branch,
        witness:body.witness,
        tags:['request','cancel'],
      })}}};
    }
    if (op === 'talk' || op === 'request') {
      const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
      const question = String(body.note || '').trim().slice(0,160) || '最近在忙什么？';
      let request = a.life?.request;
      let reply;
      if (op === 'request') {
        if (!scene) return {ok:false,code:'NOT_PLACED'};
        if (request?.status === 'pending') return {ok:false,code:'ALREADY_REQUESTED'};
        request = {status:'pending',sceneId:scene.id,started:state.tick};
        reply = `我会留意${scene.name}的动静，有结果就告诉你。`;
      } else if (/委托|消息|调查|打听/.test(question) && request) {
        reply = request.report || requestView(request,scene,state.scenes).delay || '我还没弄清楚，等有把握再告诉你。';
      } else if (/累|休息|身体/.test(question)) {
        reply = stock(a,'fatigue') >= 45 ? '今天有点累，想找个地方歇一会儿。' : '我还有精神，要不要一起走走？';
      } else reply = `${scene ? `我在${scene.name}。` : ''}${a.life?.activity ? `刚才在${a.life.activity}。` : '正好有空，陪我坐坐吧。'}`;
      const text = op === 'request' ? '请帮我打听当地动静。' : question;
      const next = markWithMeta(a,state.tick,`你：${text}\n${a.name}：${reply}`,{request},{
        kind:op==='request'?'request':'talk',
        sceneId:scene?.id||null,
        sceneName:scene?.name||null,
        branch:body.branch,
        witness:body.witness,
        tags:[op],
      });
      return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
    }
    if (op === 'plan' && (action === 'auto' || Object.hasOwn(jobs,action))) {
      const next = { ...a, life: { ...a.life, plan:action, reason:action === 'auto' ? '自己安排' : `下一拍：${jobs[action][0]}` } };
      return { ok:true,state:{...state,actors:{...state.actors,[a.id]:next}} };
    }
    if (
      op === 'saveTask' || op === 'toggleTask' || op === 'deferTask' ||
      op === 'cancelTask' || op === 'reopenTask' || op === 'deleteTask'
    ) {
      const branch = resolveBranch(a, { branch: body.branch }, markCtx);
      const witness = resolveWitness(a, { witness: body.witness }, markCtx);
      const tasks = normalizeScheduleTasks(a);
      const curLifeTick = state.lifeTick ?? state.tick ?? 0;
      const curWorldTick = state.worldTick ?? state.tick ?? 0;
      if (op === 'saveTask') {
        const title = String(body.title || '').trim().slice(0, 80);
        if (!title) return { ok: false, code: 'EMPTY_TASK_TITLE' };
        const slot = ['morning', 'afternoon', 'dusk', 'night', 'any'].includes(body.slot) ? body.slot : 'any';
        const taskAction = Object.hasOwn(jobs, body.action) ? body.action : 'work';
        const existingIdx = body.taskId ? tasks.findIndex((t) => t.id === body.taskId) : -1;
        let nextTasks;
        let taskId = body.taskId;
        let taskBranch = branch;
        let taskNote;
        let patchLife = {};
        if (existingIdx >= 0) {
          const existingTask = tasks[existingIdx];
          const hasExplicitBranch = body.branch !== undefined && String(body.branch).trim() !== '';
          taskBranch = hasExplicitBranch
            ? resolveBranch(a, { branch: body.branch }, markCtx)
            : existingTask.branch;
          taskNote = body.note !== undefined
            ? String(body.note).trim().slice(0, 160)
            : existingTask.note;
          nextTasks = tasks.slice();
          nextTasks[existingIdx] = {
            ...existingTask,
            slot,
            title,
            action: taskAction,
            note: taskNote,
            branch: taskBranch,
            updatedAtTick: curLifeTick,
          };
          patchLife = hasExplicitBranch
            ? { scheduleTasks: nextTasks, branch: taskBranch }
            : { scheduleTasks: nextTasks };
        } else {
          taskNote = String(body.note || '').trim().slice(0, 160);
          taskId = `task_${curLifeTick}_${tasks.length + 1}`;
          nextTasks = [
            ...tasks,
            {
              id: taskId,
              slot,
              title,
              action: taskAction,
              note: taskNote,
              status: 'ready',
              done: false,
              branch: taskBranch,
              createdAtTick: curLifeTick,
              updatedAtTick: curLifeTick,
              completedAtTick: null,
              cancelledAtTick: null,
              deferredUntilTick: null,
              executedAtTick: null,
            },
          ];
          patchLife = { scheduleTasks: nextTasks, branch: taskBranch };
        }
        const entryText = `${existingIdx >= 0 ? '更新日程' : '新增日程'} · ${title}${taskNote ? `（${taskNote}）` : ''}`;
        const next = markWithMeta(a, curLifeTick, entryText, patchLife, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task', branch: taskBranch, witness, taskId,
          tags: ['schedule', existingIdx >= 0 ? 'update' : 'create', slot],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
      if (op === 'toggleTask') {
        const idx = tasks.findIndex((t) => t.id === body.taskId);
        if (idx < 0) return { ok: false, code: 'UNKNOWN_TASK' };
        const nextTasks = tasks.slice();
        const done = typeof body.done === 'boolean' ? body.done : !nextTasks[idx].done;
        nextTasks[idx] = {
          ...nextTasks[idx],
          status: done ? 'completed' : 'ready',
          done,
          updatedAtTick: curLifeTick,
          completedAtTick: done ? curLifeTick : null,
          cancelledAtTick: null,
          deferredUntilTick: null,
        };
        const entryText = `${done ? '完成日程' : '重新开启日程'} · ${nextTasks[idx].title}`;
        const next = markWithMeta(a, curLifeTick, entryText, { scheduleTasks: nextTasks }, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task',
          branch: nextTasks[idx].branch || branch, witness, taskId: nextTasks[idx].id,
          tags: ['schedule', done ? 'done' : 'reopen'],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
      if (op === 'deferTask') {
        const idx = tasks.findIndex((t) => t.id === body.taskId);
        if (idx < 0) return { ok: false, code: 'UNKNOWN_TASK' };
        const cur = tasks[idx];
        const nextSlot = ['morning', 'afternoon', 'dusk', 'night', 'any'].includes(body.slot) ? body.slot : cur.slot;
        const rawDue = body.deferredUntilTick ?? body.dueTick;
        const deferredUntilTick = rawDue === null || rawDue === undefined || rawDue === ''
          ? null
          : (Number.isFinite(Number(rawDue)) ? Math.max(curLifeTick + 1, Math.floor(Number(rawDue))) : null);
        const taskBranch = body.branch !== undefined && String(body.branch).trim() !== ''
          ? resolveBranch(a, { branch: body.branch }, markCtx)
          : cur.branch;
        const nextTasks = tasks.slice();
        nextTasks[idx] = {
          ...cur,
          slot: nextSlot,
          status: 'deferred',
          done: false,
          branch: taskBranch,
          updatedAtTick: curLifeTick,
          completedAtTick: null,
          cancelledAtTick: null,
          deferredUntilTick,
        };
        const detail = deferredUntilTick !== null ? `至第 ${deferredUntilTick} 步` : `待重开（${nextSlot}）`;
        const next = markWithMeta(a, curLifeTick, `延后日程 · ${cur.title}（${detail}）`, { scheduleTasks: nextTasks }, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task',
          branch: taskBranch || branch, witness, taskId: cur.id,
          tags: ['schedule', 'deferred', nextSlot],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
      if (op === 'cancelTask') {
        const idx = tasks.findIndex((t) => t.id === body.taskId);
        if (idx < 0) return { ok: false, code: 'UNKNOWN_TASK' };
        const cur = tasks[idx];
        const taskBranch = body.branch !== undefined && String(body.branch).trim() !== ''
          ? resolveBranch(a, { branch: body.branch }, markCtx)
          : cur.branch;
        const nextTasks = tasks.slice();
        nextTasks[idx] = {
          ...cur,
          status: 'cancelled',
          done: false,
          branch: taskBranch,
          updatedAtTick: curLifeTick,
          completedAtTick: null,
          cancelledAtTick: curLifeTick,
          deferredUntilTick: null,
        };
        const next = markWithMeta(a, curLifeTick, `取消日程 · ${cur.title}`, { scheduleTasks: nextTasks }, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task',
          branch: taskBranch || branch, witness, taskId: cur.id,
          tags: ['schedule', 'cancelled'],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
      if (op === 'reopenTask') {
        const idx = tasks.findIndex((t) => t.id === body.taskId);
        if (idx < 0) return { ok: false, code: 'UNKNOWN_TASK' };
        const cur = tasks[idx];
        const nextSlot = ['morning', 'afternoon', 'dusk', 'night', 'any'].includes(body.slot) ? body.slot : cur.slot;
        const taskBranch = body.branch !== undefined && String(body.branch).trim() !== ''
          ? resolveBranch(a, { branch: body.branch }, markCtx)
          : cur.branch;
        const nextTasks = tasks.slice();
        nextTasks[idx] = {
          ...cur,
          slot: nextSlot,
          status: 'ready',
          done: false,
          branch: taskBranch,
          updatedAtTick: curLifeTick,
          completedAtTick: null,
          cancelledAtTick: null,
          deferredUntilTick: null,
        };
        const next = markWithMeta(a, curLifeTick, `重新开启日程 · ${cur.title}`, { scheduleTasks: nextTasks }, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task',
          branch: taskBranch || branch, witness, taskId: cur.id,
          tags: ['schedule', 'reopen', nextSlot],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
      if (op === 'deleteTask') {
        const target = tasks.find((t) => t.id === body.taskId);
        if (!target) return { ok: false, code: 'UNKNOWN_TASK' };
        const nextTasks = tasks.filter((t) => t.id !== body.taskId);
        const next = markWithMeta(a, curLifeTick, `移除日程 · ${target.title}`, { scheduleTasks: nextTasks }, {
          lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'task',
          branch: target.branch || branch, witness, taskId: target.id, tags: ['schedule', 'delete'],
        });
        return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
      }
    }
    if (op === 'soloStep') {
      const plan = planSoloStepDecision(state, a, {
        branch: body.branch,
        witness: body.witness,
        rp: context.rp,
        ocGraph: context.ocGraph || null,
        ocProviderState: context.ocProviderState,
      });
      if (!plan) return { ok: false, code: 'UNKNOWN_ACTOR' };
      if (body.expectedOcGraphRev !== undefined && body.expectedOcGraphRev !== (plan.ocGraphRev || null)) {
        return {
          ok: false,
          code: 'STALE_OC_GRAPH',
          expectedOcGraphRev: body.expectedOcGraphRev,
          currentOcGraphRev: plan.ocGraphRev || null,
        };
      }
      const {
        selected, job, fatigueDelta, tensionDelta, gain, activity, reason,
        lifeTick, worldTick: curWorldTick, currentSlot, branch, witness,
        taskIdx: nextTaskIdx, task: nextTask, sourceRef, followup, ocGraphRev, personality,
      } = plan;
      let d = change(a.dynamics, a.id, 'fatigue', fatigueDelta);
      d = change(d, a.id, 'arousal', tensionDelta);
      if (gain) d = change(d, a.id, 'control', gain);
      const practice = (a.life?.practice || 0) + gain;
      const scene = Object.values(state.scenes).find((s) => s.occupants.includes(a.id));
      const entryText = `${scene ? `${scene.name} · ` : '独立日常 · '}${activity}，${reason}`;
      let nextTasks = normalizeScheduleTasks(a);
      if (nextTask && nextTaskIdx >= 0) {
        nextTasks = nextTasks.slice();
        nextTasks[nextTaskIdx] = {
          ...nextTask,
          status: 'completed',
          done: true,
          updatedAtTick: lifeTick,
          completedAtTick: lifeTick,
          executedAtTick: lifeTick,
          deferredUntilTick: null,
          cancelledAtTick: null,
        };
      }
      const patch = {
        activity, reason, practice, plan: 'auto', branch, lastLifeTick: lifeTick,
        ...(nextTask ? { scheduleTasks: nextTasks } : {}),
        decision: {
          selected,
          duty: 'none', request: a.life?.request?.status || 'none',
          lifeTick, worldTick: curWorldTick, currentSlot, standalone: true,
          ...(nextTask ? { taskId: nextTask.id } : {}),
          ...(sourceRef ? { sourceRef } : {}),
          ...(ocGraphRev ? { ocGraphRev } : {}),
          ...(selected === 'personality' && personality ? {
            personalityStatus: personality.status,
            personalityDrivers: personality.drivers,
          } : {}),
          ...(followup ? { followupEventId: followup.eventId, followupVersion: followup.version } : {}),
        },
      };
      const eventBranch = nextTask?.branch || branch;
      const tags = nextTask
        ? ['solo', job, 'task_completed', currentSlot]
        : followup?.sourceRef
          ? ['solo', job, 'gamelet_followup', `gamelet_ref:${followup.sourceRef}`, currentSlot]
          : selected === 'personality'
            ? ['solo', job, 'oc_personality', ...(sourceRef ? [`oc_ref:${sourceRef}`] : []), currentSlot]
            : ['solo', job, currentSlot];
      const next = markWithMeta({ ...a, dynamics: stepTimescale(d, 1).state }, lifeTick, entryText, patch, {
        lifeTick, worldTick: curWorldTick, kind: 'solo_life',
        sceneId: scene?.id || null, sceneName: scene?.name || null,
        branch: eventBranch, witness, taskId: nextTask?.id || null,
        sourceRef: sourceRef || null,
        tags,
      });
      return { ok: true, state: { ...state, lifeTick, worldTick: curWorldTick, actors: { ...state.actors, [a.id]: next } } };
    }
    if (op === 'recordMemory') {
      const text = String(body.text || '').trim().slice(0, 400);
      if (!text) return { ok: false, code: 'EMPTY_MEMORY' };
      const curLifeTick = state.lifeTick ?? state.tick ?? 0;
      const curWorldTick = state.worldTick ?? state.tick ?? 0;
      const branch = resolveBranch(a, { branch: body.branch }, markCtx);
      const witness = resolveWitness(a, { witness: body.witness }, markCtx);
      const visibility = body.visibility === 'private' || body.private === true
        ? 'private'
        : normalizeVisibility(body.visibility, 'public');
      const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 8) : [];
      const scene = Object.values(state.scenes).find((s) => s.occupants.includes(a.id));
      const next = markWithMeta(a, curLifeTick, text, { branch }, {
        lifeTick: curLifeTick, worldTick: curWorldTick, kind: 'memory',
        sceneId: scene?.id || null, sceneName: scene?.name || null,
        branch, witness, visibility, tags,
      });
      return { ok: true, state: { ...state, actors: { ...state.actors, [a.id]: next } } };
    }
    const scene = Object.values(state.scenes).find(s => s.occupants.includes(a.id));
    const inv=a.life?.invitation;
    const now=state.lifeTick??state.tick;
    const worldNow=state.worldTick??state.tick??0;
    const currentBranch = resolveBranch(a, {}, markCtx);
    const reqPreset = state.preset || context.rp?.preset || 'windblume';
    const expectedWitness = resolveWitness(a, {}, markCtx);
    const invPresetOk = inv?.preset ? inv.preset === reqPreset : true;
    const invBranchOk = inv?.branch
      ? (inv.branch === currentBranch && (body.branch === undefined || body.branch === '' || inv.branch === body.branch))
      : true;
    const invWitnessOk = inv?.witness
      ? (inv.witness === 'self'
        ? true
        : (inv.witness === expectedWitness && (body.witness === undefined || body.witness === '' || inv.witness === body.witness)))
      : true;
    const hasBranchMismatch = !invBranchOk;
    const hasWitnessMismatch = !invWitnessOk;
    const hasPresetMismatch = !invPresetOk;
    const later=op==='planTogether';
    if(later){
      const allowed=action==='book'?inv?.status==='open':inv?.status==='booked'&&['postpone','cancel','attend'].includes(action);
      if(!allowed || !inv?.id || inv.id!==body.inviteId)return {ok:false,code:'STALE_INVITATION'};
      if(hasBranchMismatch || hasWitnessMismatch || hasPresetMismatch)return {ok:false,code:'STALE_INVITATION'};
      if(action!=='attend'){
        const nextPlan={...inv,actorId:a.id,partnerId:'player',status:'booked'};
        if (action === 'cancel') {
          Object.assign(nextPlan, {
            status: 'cancelled',
            answered: state.tick,
            answeredLifeTick: now,
            answeredWorldTick: worldNow,
          });
        }
        else if(action==='book')Object.assign(nextPlan,{due:now+1,agreed:now,agreedWorldTick:worldNow});
        else Object.assign(nextPlan,{due:Math.max(now,inv.due)+1,rescheduled:true});
        const detail=action==='cancel'?'取消约定':`${action==='book'?'约好':'改期到'}生活第 ${nextPlan.due} 步`;
        const next=markWithMeta(a,state.tick,`${detail} · ${inv.label}`,{invitation:nextPlan},{
          kind:'invite',
          sceneId:scene?.id||inv.sceneId||null,
          sceneName:scene?.name||state.scenes[inv.sceneId]?.name||null,
          branch:inv.branch||body.branch,
          witness:inv.witness||body.witness,
          tags:['invite',action],
        });
        return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
      }
      if(!Number.isSafeInteger(inv.due)||now<inv.due || inv.actorId!==a.id || inv.partnerId!=='player'){
        return {ok:false,code:'INVITE_UNAVAILABLE'};
      }
    }
    const answering=op==='answerInvite'||later;
    if(answering){
      if(!later && (inv?.status!=='open'||inv.id!==body.inviteId||typeof body.accept!=='boolean')){
        return {ok:false,code:'STALE_INVITATION'};
      }
      if(!later && (hasBranchMismatch || hasWitnessMismatch || hasPresetMismatch)){
        return {ok:false,code:'STALE_INVITATION'};
      }
      if(!later && !body.accept){
        const declinedInvite = {
          ...inv,
          status: 'declined',
          answered: state.tick,
          answeredLifeTick: now,
          answeredWorldTick: worldNow,
        };
        const next=markWithMeta(a,state.tick,`你婉拒了${inv.label}的邀请`,{invitation:declinedInvite},{
          kind:'invite',
          sceneId:scene?.id||inv.sceneId||null,
          sceneName:scene?.name||state.scenes[inv.sceneId]?.name||null,
          branch:inv.branch||body.branch,
          witness:inv.witness||body.witness,
          tags:['invite','declined'],
        });
        return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next}}};
      }
      if(attendanceDelay(state,a,scene))return {ok:false,code:'INVITE_UNAVAILABLE'};
    }
    const activityId=answering?inv.interactionId:interactionId;
    if((!answering && op!=='interact')||!Object.hasOwn(SOLO_INTERACTION_CATALOG,activityId))return {ok:false,code:'INVALID_LIFE_ACTION'};
    const note = answering?'':String(body.note || '').trim().slice(0,160);
    const publish=body.publishNote===true && Boolean(scene && note);
    const result = interactWithActor(a,activityId,{scene,note:publish?note:''});
    const label = SOLO_INTERACTION_CATALOG[activityId].label;
    const practice = (a.life?.practice || 0) + (activityId === 'train_skill' ? 2 : 0);
    const patch={activity:label,practice,reason:'与你一起'};
    if(answering)patch.invitation={...inv,status:'accepted',answered:state.tick,answeredLifeTick:now,answeredWorldTick:worldNow};
    else if(scene && !['open','booked'].includes(inv?.status) && ['tend_quiet','train_skill'].includes(activityId)){
      const witnessId = resolveWitness(a, { witness: body.witness }, markCtx);
      const sharedBranch = resolveBranch(a, { branch: body.branch }, markCtx);
      patch.sharedActivity = {
        sceneId: scene.id,
        interactionId: activityId,
        label,
        tick: state.tick,
        lifeTick: now,
        worldTick: worldNow,
        actorId: a.id,
        preset: reqPreset,
        branch: sharedBranch,
        witness: witnessId,
      };
    }
    const memo=note ? ` · ${publish?'现场可见':'仅记手记'} · ${note}` : '';
    const visibility = note && !publish ? 'private' : 'public';
    const next = markWithMeta(result.actor,state.tick,`${answering?'接受邀请 · ':''}${label}${memo}`,patch,{
      kind:answering?'invite':'interact',
      sceneId:scene?.id||null,
      sceneName:scene?.name||null,
      branch:body.branch,
      witness:body.witness,
      visibility,
      tags:[answering?'invite':'interact',activityId,...(note && !publish?['quiet_note']:[])],
    });
    return {ok:true,state:{...state,actors:{...state.actors,[a.id]:next},
      scenes:result.scene ? {...state.scenes,[scene.id]:result.scene} : state.scenes}};
  }
  if (!local && waitingFor(state)) return {ok:false,code:'AWAIT_PLAYER'};
  const tick = state.tick + Number(!local);
  const worldTick = (state.worldTick ?? state.tick ?? 0) + Number(!local);
  const lifeTick = (state.lifeTick ?? state.tick) + Number(!local);
  const {cube,arrivals}=local?{cube:state.cube,arrivals:new Map()}:advanceSignals(state);
  const actors = {...state.actors};
  const scenes = {...state.scenes};
  for (const sc of Object.values(scenes)) {
    if(local && sc.id!==body.sceneId)continue;
    let dyn = sc.dynamics;
    const messages=arrivals.get(sc.id) || [];
    const alert = messages.length>0 || stock(sc,'alertLevel') >= 60 || stock(sc,'noise') >= 65;
    for (const id of sc.occupants) {
      const card = actors[id];
      if (!card || (!local && card.life?.lastTick === tick)) continue;
      const localSteps=(card.life?.localSteps || 0)+Number(local);
      let request = card.life?.request;
      const { tired, investigate } = lifePriority(card,sc);
      const pending=card.life?.dutyPlan;
      const review=pending && reviewDuty(context.sim,dutyActor(card,{...context,cards:Object.values(state.actors)}),pending);
      const patrol=review==='valid' && pending.action==='巡防' && !tired && !investigate;
      const plan = investigate ? 'observe' : patrol ? 'work' : card.life?.plan || 'auto';
      const routine = routines.find(([pattern]) => pattern.test(card.archetype));
      const schedule = routine?.[1] || ['work','train','observe','rest'];
      const prior=card.life?.notice;
      const revisit=!local && !tired && plan==='auto' && !alert && prior?.responded===false &&
        state.cube?.signalHistory?.some(m=>m.id===prior.signalId && m.kind==='warning' && m.to===sc.id &&
          m.preset===state.preset && m.received===prior.received && m.received<=state.tick && m.from===prior.from);
      const routineJob=schedule[(lifeTick + localSteps - 1) % schedule.length];
      const job = tired ? 'rest' : plan !== 'auto' ? plan : (alert || revisit) ? 'observe' : routineJob;
      const reason = tired ? '体力不足，先缓一缓' : plan !== 'auto' ? '照你的安排'
        : messages.length ? '收到异地预警，查看现场' : alert ? '周围动静引起注意'
          : revisit ? '主动核实先前收到的预警' : '按自己的节奏';
      const [label, fatigue, tension, gain] = jobs[job];
      let d = change(card.dynamics,id,'fatigue',fatigue);
      d = change(d,id,'arousal',tension);
      if (gain) d = change(d,id,'control',gain);
      if (job === 'work' || job === 'train') dyn = change(dyn,sc.id,'noise',job === 'train' ? 5 : 2);
      const practice = (card.life?.practice || 0) + gain;
      const activity = patrol ? '巡防' : job === 'work' ? routine?.[2] || '整理手边的事务'
        : job === 'train' && routine ? `${label} · ${routine[3]}` : label;
      let entry = `${sc.name} · ${activity}，${reason}`;
      if (investigate && !tired) {
        const detail = alert ? '附近很吵，谈话听不清楚' : stock(sc,'rumor') > 40 ? '附近流言很多，还需核实' : '没有发现明显异常';
        request = { ...request, status:'done', finished:tick, report:`我在${sc.name}看过了。${detail}。` };
        entry = `委托回报 · ${request.report}`;
      }
      const dutyPatch={};
      const sharedPlan=planSharedInvitation(state,card,sc,{
        local,tired,alert,revisit,pending,plan,
        requestPending:request?.status==='pending',
        branch:resolveBranch(card,{branch:body.branch},markCtx),
        preset:state.preset||context.rp?.preset||'windblume',
        witness:resolveWitness(card,{witness:body.witness},markCtx),
        rp:context.rp,
        cards:Object.values(state.actors),
      });
      if (sharedPlan.eligible && sharedPlan.offer) {
        const shared=card.life.sharedActivity;
        const inviteId=JSON.stringify([id,sc.id,shared.tick,shared.interactionId,tick]);
        dutyPatch.invitation = {
          ...shared,
          id: inviteId,
          actorId: id,
          partnerId: 'player',
          status: 'open',
          offered: tick,
          offeredLifeTick: lifeTick,
          offeredWorldTick: worldTick,
          branch: sharedPlan.branch,
          preset: sharedPlan.preset,
          witness: sharedPlan.witness,
          disposition: sharedPlan.disposition,
        };
        dutyPatch.sharedActivity=null;
        entry+=` · 邀请你一起${shared.label}`;
      } else if (sharedPlan.eligible && sharedPlan.disposition === 'hold_back') {
        dutyPatch.sharedActivity = null;
        // Private inner hesitation motive MUST NOT leak into the public timeline entry.
        dutyPatch.privateNote = sharedPlan.reason;
      }
      if(revisit)dutyPatch.notice={...prior,responded:true,checkedAt:lifeTick};
      if(messages.length){
        const {source,from,received,id:signalId}=messages.at(-1);
        dutyPatch.notice={source,from,received,lifeReceived:lifeTick,signalId,responded:job==='observe' && plan==='auto'};
        entry+=` · 预警来自${messages.map(m=>m.source).join('、')}`;
      }
      if (pending && (patrol || review==='withdrawn')) {
        dutyPatch.dutyPlan=null;
        dutyPatch.dutyResult={...pending,status:patrol?'done':'withdrawn',tick,sceneId:sc.id};
        entry+=patrol?` · 已完成巡防（${pending.label}）`:' · 巡防依据已失效，取消原安排';
      } else if(pending && review!=='valid') {
        dutyPatch.dutyPlan={...pending,review};
        entry+=' · 巡防依据待核实，保留安排';
      } else if(pending) {
        dutyPatch.dutyPlan={...pending,review:'valid'};
        entry+=tired?' · 巡防等体力恢复':' · 巡防等委托完成';
      }
      // Snapshot the scheduling evidence, without attributing an inner motive to the actor.
      const selected=tired?'rest':investigate?'request':patrol?'duty':plan!=='auto'?'plan':alert||revisit?'alert':'routine';
      const duty=!pending?'none':patrol?'done':review==='withdrawn'?'withdrawn':review==='valid'?'deferred':'review';
      dutyPatch.decision={selected,duty,request:request?.status||'none',lifeTick,localSteps,
        institution:pending?.institution||null,recognition:'unknown'};
      if(local)entry=`本地第 ${localSteps} 步 · ${entry}`;
      const witnessId = resolveWitness(card, { witness: body.witness }, markCtx);
      const branchId = resolveBranch(card, { branch: body.branch }, markCtx);
      actors[id] = markWithMeta({...card,dynamics:stepTimescale(d,1).state},tick,entry,
        {activity,reason,practice,request,lastTick:local?card.life?.lastTick:tick,localSteps,...dutyPatch,
          plan:tired || investigate || patrol ? card.life?.plan || 'auto' : 'auto'},
        {lifeTick, worldTick, kind: local ? 'local_life' : (dutyPatch.invitation ? 'invite' : 'life'),
          sceneId: sc.id, sceneName: sc.name, branch: branchId, witness: witnessId, tags: [job]});
      if(sharedPlan.eligible && sharedPlan.disposition === 'hold_back'){
        actors[id] = markWithMeta(actors[id], tick, `内心顾虑：${sharedPlan.reason}`, {}, {
          lifeTick, worldTick, kind: 'private_note',
          sceneId: sc.id, sceneName: sc.name, branch: branchId, witness: witnessId,
          visibility: 'private',
          tags: ['invite', 'hold_back'],
        });
      }
    }
    scenes[sc.id] = tickSceneBackground({...sc,dynamics:dyn},1);
  }
  if(local)return {ok:true,state:{...state,actors,scenes}};
  const rt = runCubeRuntimeTick({...state,cube,tick,worldTick,lifeTick,actors,scenes,
    activeActorId:'__unbound_actor__',activeSceneId:'__unbound_scene__'});
  return {ok:true,state:{...rt.state,activeActorId:state.activeActorId,activeSceneId:state.activeSceneId}};
}
