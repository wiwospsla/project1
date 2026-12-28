// Settle a completed studio tick. Conditions see one snapshot. Changes feed the next schedule and event checks.
import { injectPulse } from './timescale_engine.mjs';

// Copy selected rows into cube.influences. Templates never install themselves.
export const INFLUENCE_TEMPLATES = [
  { id: 'curfew', label: '夜间宵禁', enabled: true, slots: ['night'], effects: [
    { target: 'scene', key: 'alertLevel', delta: 42 }, { target: 'actor', key: 'alertness', delta: 8 },
    { target: 'plan', value: 'rest' },
  ] },
  { id: 'shortage', label: '供给紧张', enabled: true, when: { sceneStock: { key: 'supplies', max: 30 } }, effects: [
    { target: 'actor', key: 'safety', delta: -5 }, { target: 'scene', key: 'rumor', delta: 4 },
  ] },
  { id:'patrol', label:'巡防扩大耳目覆盖', enabled:true, when:{activity:'巡防'}, effects:[
    {target:'scene',key:'surveillance',delta:5},
  ] },
  { id: 'watch', label: '巡查带动戒备', enabled: true, when: { activity: '留意周围' }, effects: [
    { target: 'scene', key: 'surveillance', delta: 5 },
  ] },
  { id: 'ration', label: '短缺触发配给', enabled: true, when: { sceneStock: { key: 'supplies', max: 20 } }, effects: [
    { target: 'switch', key: 'rationing', value: true },
  ] },
  { id: 'ration-work', label: '配给期间补货', enabled: true, when: { switchKey: 'rationing' }, effects: [
    { target: 'plan', value: 'work' },
  ] },
];

const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim().length > 0;
const tickNumber = value => Number.isSafeInteger(value) && value >= 0;
const shape = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
const allows = (ids, id) => ids === undefined || ids.includes(id);
const validStock = s => shape(s, ['key', 'min', 'max']) && text(s.key) && (s.min !== undefined || s.max !== undefined)
  && (s.min === undefined || Number.isFinite(s.min)) && (s.max === undefined || Number.isFinite(s.max))
  && (s.min === undefined || s.max === undefined || s.min <= s.max);

function validEffect(e) {
  switch (e?.target) {
    case 'scene': case 'actor': case 'subject':
      return shape(e, ['target', 'key', 'delta']) && text(e.key) && Number.isFinite(e.delta) && e.delta !== 0;
    case 'switch': return shape(e, ['target', 'key', 'value']) && text(e.key) && typeof e.value === 'boolean';
    case 'plan': return shape(e, ['target', 'value']) && ['work', 'train', 'observe', 'rest'].includes(e.value);
    case 'judgment': return shape(e, ['target', 'key', 'stance']) && text(e.key) && ['support', 'counter'].includes(e.stance);
    default: return false;
  }
}

// Omitted scopes are unrestricted. Empty arrays select nobody. Reject typos instead of widening a scope.
export function normalizeInfluence(raw) {
  const scopes = ['actorIds', 'sceneIds', 'slots'];
  if (!shape(raw, ['id', 'label', 'enabled', ...scopes, 'preset', 'fromTick', 'toTick', 'when', 'effects']) || !text(raw.id)) return null;
  const { enabled = true, label = raw.id, when = {}, effects } = raw;
  if (!text(label) || typeof enabled !== 'boolean' || (raw.preset !== undefined && !text(raw.preset))) return null;
  if (scopes.some(k => raw[k] !== undefined && !(Array.isArray(raw[k]) && raw[k].every(text)))) return null;
  if (['fromTick', 'toTick'].some(k => raw[k] !== undefined && !tickNumber(raw[k])) || raw.fromTick > raw.toTick) return null;
  const keys = ['switchKey', 'activity', 'eventId', 'memoryId', 'subjectId'];
  if (!shape(when, [...keys, 'actorStock', 'sceneStock']) || keys.some(k => when[k] !== undefined && !text(when[k]))) return null;
  const attributed = when.eventId || when.memoryId;
  if ((when.subjectId && !attributed) || (when.memoryId && when.eventId)) return null;
  if (['actorStock', 'sceneStock'].some(k => when[k] !== undefined && !validStock(when[k]))) return null;
  if (!list(effects).length || !Array.from(effects).every(validEffect)) return null;
  if (effects.some(e => e.target === 'subject') && !attributed) return null;
  if (effects.some(e => e.target === 'judgment') && !attributed && !when.activity) return null;
  return structuredClone({ ...raw, label, enabled, when });
}

function matchesStock(card, condition) {
  if (!condition) return true;
  const value = card.dynamics?.stocks?.[`${card.id}.${condition.key}`]?.value;
  return Number.isFinite(value) && value >= (condition.min ?? -Infinity) && value <= (condition.max ?? Infinity);
}

function residents(state) {
  const locations = new Map();
  for (const scene of Object.values(state.scenes || {})) {
    for (const id of new Set(list(scene?.occupants))) locations.set(id, locations.has(id) ? null : scene.id);
  }
  return locations;
}

// Events must be attributed by the caller. No name matching, inference from prose or fallback to the active card.
function evidence(state, ctx, actor, when) {
  if (when.activity && (actor.life?.lastTick !== ctx.tick || actor.life.activity !== when.activity)) return null;
  if (when.memoryId) {
    const memories = list(actor.memories).filter(m => m?.id === when.memoryId && m.tick === ctx.tick
      && m.linkedSceneId === ctx.sceneId && (!when.subjectId || m.linkedActorId === when.subjectId)
      && (m.slot === undefined || m.slot === ctx.slot) && (m.preset === undefined || m.preset === ctx.preset));
    if (memories.length !== 1 || !text(memories[0].event)) return null;
    const subjectId = memories[0].linkedActorId ?? '';
    return typeof subjectId === 'string' ? { memoryId: when.memoryId, subjectId } : null;
  }
  if (!when.eventId) return { activity: when.activity || '' };
  const matches = list(state.cube.influenceEvents).filter(e => e?.id === when.eventId && e.tick === ctx.tick
    && e.sceneId === ctx.sceneId && e.actorId === actor.id && (e.slot === undefined || e.slot === ctx.slot)
    && (e.preset === undefined || e.preset === ctx.preset) && (!when.subjectId || e.subjectId === when.subjectId));
  if (matches.length !== 1) return null;
  const subjectId = matches[0].subjectId ?? '';
  return typeof subjectId === 'string' ? { eventId: when.eventId, subjectId } : null;
}

// Judgments are private candidates keyed by witness, subject, place, world and time slot. Never write to beliefs.knows.
function judge(cube, ctx, effect) {
  const { preset, actorId, subjectId, sceneId, slot, tick, ruleId, eventId, activity } = ctx;
  const id = JSON.stringify([preset, actorId, subjectId || '', sceneId, slot, effect.key]);
  const prior = cube.influenceJudgments?.[id];
  if (!prior && effect.stance === 'counter') return null;
  const status = effect.stance === 'counter' ? 'challenged' : prior?.status || 'candidate';
  const fact = { tick, ruleId, eventId, memoryId: ctx.memoryId, activity, stance: effect.stance };
  const judgment = { preset, actorId, subjectId: subjectId || '', sceneId, slot, key: effect.key, status,
    evidence: [...list(prior?.evidence), fact] };
  cube.influenceJudgments = { ...cube.influenceJudgments, [id]: judgment };
  return { before: prior?.status || null, after: status, stance: effect.stance, judgmentId: id };
}

function change(next, ctx, effect) {
  const { target, key, value, delta } = effect;
  if (target === 'judgment') return judge(next.cube, ctx, effect);
  if (target === 'switch') {
    const before = Object.hasOwn(next.switches || {}, key) ? next.switches[key] : false;
    if (before === value) return null;
    next.switches = { ...next.switches, [key]: value };
    return { before, after: value };
  }
  const cards = target === 'scene' ? next.scenes : next.actors;
  const id = target === 'scene' ? ctx.sceneId : target === 'subject' ? ctx.subjectId : ctx.actorId;
  const card = cards[id];
  if (!id || card?.id !== id) return null;
  if (target === 'subject' && card.lifePreset && card.lifePreset !== ctx.preset) return null;
  if (target === 'plan') {
    if ((card.life?.plan || 'auto') !== 'auto' || card.life?.request?.status === 'pending') return null;
    cards[id] = { ...card, life: { ...card.life, plan: value } };
    return { before: 'auto', after: value };
  }
  const stockId = `${id}.${key}`;
  const before = card.dynamics?.stocks?.[stockId]?.value;
  if (!Number.isFinite(before)) return null;
  // injectPulse deeply freezes its result, including shared history entries in a reloaded save.
  const result = injectPulse(structuredClone(card.dynamics), { stockId, delta, reason: `influence:${ctx.ruleId}` });
  const after = result.state.stocks[stockId].value;
  if (before === after) return null;
  cards[id] = { ...card, dynamics: result.state };
  return { before, after, delta: result.applied };
}

function settle(state) {
  const { cube, tick, preset = '', slot = '' } = state;
  const unchanged = { state, changes: [] };
  if (!tickNumber(tick) || !list(cube?.influences).length || cube.influenceEnabled === false) return unchanged;
  if (cube.influenceStamp?.tick === tick && cube.influenceStamp.preset === preset) return unchanged;
  const next = { ...state, actors: { ...state.actors }, scenes: { ...state.scenes }, cube: { ...cube } };
  const changes = [];
  const locations = residents(state);
  const seen = new Set();
  for (const raw of cube.influences) {
    const rule = normalizeInfluence(raw);
    if (!rule || seen.has(rule.id)) continue;
    seen.add(rule.id);
    if (!rule.enabled || (rule.preset && rule.preset !== preset) || !allows(rule.slots, slot)) continue;
    if (tick < rule.fromTick || tick > rule.toTick) continue;
    const { when } = rule;
    if (when.switchKey && state.switches?.[when.switchKey] !== true) continue;
    const requiresActor = rule.actorIds || when.activity || when.actorStock || when.eventId || when.memoryId;
    for (const [sceneId, scene] of Object.entries(state.scenes || {})) {
      if (scene?.id !== sceneId || !allows(rule.sceneIds, sceneId) || !matchesStock(scene, when.sceneStock)) continue;
      if (scene.lifePreset && preset && scene.lifePreset !== preset) continue;
      const ctx = { tick, preset: preset || scene.lifePreset || '', slot, ruleId: rule.id, label: rule.label, sceneId };
      const witnesses = [];
      for (const actorId of new Set(list(scene.occupants))) {
        const actor = state.actors?.[actorId];
        if (locations.get(actorId) !== sceneId || actor?.id !== actorId || !allows(rule.actorIds, actorId)) continue;
        if (actor.lifePreset && ctx.preset && actor.lifePreset !== ctx.preset) continue;
        if (!matchesStock(actor, when.actorStock)) continue;
        const local = { ...ctx, actorId, preset: ctx.preset || actor.lifePreset || '' };
        const source = evidence(state, local, actor, when);
        if (source) witnesses.push({ ...local, ...source });
      }
      // Shared effects fire once per scene, even in a crowd. Actor-dependent rules require a matching witness.
      const shared = requiresActor ? witnesses.slice(0, 1) : [{ ...ctx, actorId: '' }];
      for (const effect of rule.effects) {
        for (const context of ['scene', 'switch'].includes(effect.target) ? shared : witnesses) {
          if (effect.target === 'subject' && locations.get(context.subjectId) !== sceneId) continue;
          const result = change(next, context, effect);
          if (result) changes.push({ ...context, target: effect.target, key: effect.key || 'plan', ...result });
        }
      }
    }
  }
  if (!changes.length) return unchanged;
  next.cube.influenceStamp = { tick, preset };
  next.cube.influenceLog = [...list(cube.influenceLog), ...changes].slice(-256);
  return { state: next, changes };
}

export function applyInfluence(state) { return settle(state).state; }
export function previewInfluence(state) { return settle(state).changes; }
