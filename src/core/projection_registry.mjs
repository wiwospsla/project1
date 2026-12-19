import { createHash } from 'node:crypto';
import {
  createEventWorld, registerEntity, tickWorld, applyPlayerIntervention, worldStateHash,
} from './event_kernel.mjs';
import { runLogicPipeline, hashLogicConfig } from './logic_port.mjs';
import {
  projectGovernorPlane, traceConcept, previewIntervention, applyParamIntervention, applyConceptLensSet,
} from './governor_projection.mjs';

export const PROJECTION_TYPES = Object.freeze(['text_cli', 'rpg_theater', 'governor_cockpit']);

export const DEFAULT_ZONES = Object.freeze([
  { id: 'angel_share', label: '天使的馈赠酒馆', x: 30, y: 30, w: 260, h: 150 },
  { id: 'knights_hq', label: '西风骑士团总部', x: 330, y: 30, w: 260, h: 150 },
  { id: 'plaza', label: '蒙德大广场', x: 30, y: 210, w: 260, h: 150 },
  { id: 'library', label: '骑士团图书馆', x: 330, y: 210, w: 260, h: 150 },
]);

const cloneParams = params => JSON.parse(JSON.stringify(params));

export function computeSessionHash(session) {
  const { world, paramsByEntity } = session;
  const configs = Object.keys(paramsByEntity).sort().map(id => `${id}:${hashLogicConfig(paramsByEntity[id])}`);
  return createHash('sha256').update(`${worldStateHash(world)}|${configs.join('|')}`).digest('hex');
}

export function createProjectionSession({ worldpackFactory, options = {}, zones = DEFAULT_ZONES } = {}) {
  const pack = worldpackFactory(options);
  let world = createEventWorld({ worldId: pack.worldId, rules: pack.rules });
  for (const entity of pack.entities) {
    const reg = registerEntity(world, entity);
    if (reg && reg.ok && reg.world) world = reg.world;
  }
  const paramsByEntity = cloneParams(pack.logicParams);
  const plane = projectGovernorPlane({ world, paramsByEntity });
  return {
    worldpackFactory, options, zones, world, paramsByEntity, plane,
    lastTickResult: null, prevPlane: null, eventSeq: 0, paramVersion: 0,
    maxTicks: Number.isFinite(options.maxTicks) ? options.maxTicks : 5,
    eventLog: [], history: [],
  };
}

function saveSnapshot(session) {
  const { world, paramsByEntity, paramVersion, eventSeq, lastTickResult, prevPlane, plane, eventLog } = session;
  session.history.push({
    world, paramsByEntity: cloneParams(paramsByEntity), paramVersion, eventSeq,
    lastTickResult, prevPlane, plane, eventLog: eventLog.slice(),
  });
}

function success(session, extra = {}) {
  return { ok: true, worldHash: computeSessionHash(session), eventSeq: session.eventSeq, ...extra };
}

function logEvent(session, mappingType, command) {
  session.eventLog.push({
    eventSeq: session.eventSeq, tick: session.world.tick, mappingType, type: command.type,
    command: { ...command }, paramVersion: session.paramVersion,
  });
}

function decide({ entity, world, params }) {
  return runLogicPipeline({
    state: entity.state, context: { zone: entity.zone, worldTick: world.tick }, params,
  });
}

export function dispatchCommand(session, mappingType, command) {
  if (!PROJECTION_TYPES.includes(mappingType)) return { ok: false, code: 'UNKNOWN_PROJECTION_TYPE' };
  if (!command || typeof command.type !== 'string') return { ok: false, code: 'INVALID_COMMAND' };

  const { world, paramsByEntity } = session;
  const { targetEntityId, paramPath, newValue, conceptId } = command;

  switch (command.type) {
    case 'TICK': {
      saveSnapshot(session);
      const res = tickWorld(world, { decide, paramsByEntity });
      session.world = res.world;
      session.lastTickResult = res;
      session.prevPlane = session.plane;
      session.plane = projectGovernorPlane({
        world: session.world, paramsByEntity, lastTickResult: res, prevPlane: session.prevPlane,
      });
      session.eventSeq += 1;
      logEvent(session, mappingType, command);
      return success(session, { tick: session.world.tick, tickResult: res });
    }
    case 'INTERVENE': {
      saveSnapshot(session);
      const res = applyPlayerIntervention(world, {
        kind: command.kind, targetEntityId, resourceKey: command.resourceKey, delta: command.delta,
      });
      if (!res.ok) {
        session.history.pop();
        return res;
      }
      session.world = res.world;
      session.eventSeq += 1;
      session.plane = projectGovernorPlane({ world: session.world, paramsByEntity });
      logEvent(session, mappingType, command);
      return success(session);
    }
    case 'PATCH_PARAM':
    case 'ADJUST_CONCEPT': {
      saveSnapshot(session);
      const adjust = command.type === 'ADJUST_CONCEPT';
      const res = adjust
        ? applyConceptLensSet({
          world, paramsByEntity, conceptId,
          targetDelta: command.targetDelta ?? (command.direction === 'up' ? (command.step ?? 1) : -(command.step ?? 1)),
        })
        : applyParamIntervention({ paramsByEntity, targetEntityId, paramPath, newValue });
      if (!res.ok) {
        session.history.pop();
        return res;
      }
      session.paramsByEntity = res.paramsByEntity;
      session.paramVersion += 1;
      session.plane = adjust ? res.nextPlane : projectGovernorPlane({
        world, paramsByEntity: session.paramsByEntity, lastTickResult: session.lastTickResult, prevPlane: session.prevPlane,
      });
      logEvent(session, mappingType, command);
      const extra = { paramVersion: session.paramVersion };
      if (adjust) extra.writtenPaths = res.writtenPaths;
      return success(session, extra);
    }
    case 'PREVIEW_PARAM': {
      const res = previewIntervention({ world, paramsByEntity, targetEntityId, paramPath, newValue });
      return { ok: res.ok, preview: res, worldHash: computeSessionHash(session) };
    }
    case 'TRACE_CONCEPT':
      return traceConcept(session.plane, conceptId);
    case 'UNDO':
      if (session.history.length === 0) return { ok: false, code: 'NOTHING_TO_UNDO' };
      Object.assign(session, session.history.pop());
      return success(session, { paramVersion: session.paramVersion });
    case 'RESTART':
      Object.assign(session, createProjectionSession({
        worldpackFactory: session.worldpackFactory, options: session.options, zones: session.zones,
      }));
      return success(session, { paramVersion: 0 });
    default:
      return { ok: false, code: 'UNKNOWN_COMMAND' };
  }
}

function entityValues(entities) {
  if (Array.isArray(entities)) return entities.slice();
  if (typeof entities.values === 'function') return Array.from(entities.values());
  if (typeof entities.entries === 'function') return Array.from(entities.entries(), ([, entity]) => entity);
  return Object.values(entities);
}

function projectActors(session) {
  const entities = entityValues(session.world.entities);
  entities.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const counts = new Map();
  const indices = new Map();
  for (const { zone } of entities) counts.set(zone, (counts.get(zone) ?? 0) + 1);

  return entities.map(entity => {
    const { id, zone, state = {} } = entity;
    const box = session.zones.find(item => item.id === zone) ?? session.zones[0];
    const index = indices.get(zone) ?? 0;
    indices.set(zone, index + 1);
    const count = counts.get(zone);
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const x = box.x + Math.round(((index % cols) + 1) * box.w / (cols + 1));
    const y = box.y + Math.round((Math.floor(index / cols) + 1) * box.h / (rows + 1));
    return {
      id, zone, x, y,
      priorityScore: state.priorityScore ?? entity.priorityScore ?? 0,
      energy: state.energy ?? entity.energy ?? 0,
      preferredResource: state.preferredResource ?? entity.preferredResource ?? null,
      preferredIntent: state.preferredIntent ?? entity.preferredIntent ?? null,
      relations: state.relations ?? entity.relations ?? {},
      params: session.paramsByEntity[id],
    };
  });
}

function projectContention(session, actors) {
  const collisions = session.lastTickResult?.collisions;
  if (collisions?.length) return collisions.slice();
  if (session.options.disableContention) return [];
  const groups = new Map();
  for (const { id, preferredResource } of actors) {
    if (preferredResource == null) continue;
    if (!groups.has(preferredResource)) groups.set(preferredResource, []);
    groups.get(preferredResource).push(id);
  }
  const bubbles = [];
  for (const [resourceKey, entityIds] of groups) {
    if (entityIds.length >= 2) bubbles.push({ resourceKey, entityIds, count: entityIds.length });
  }
  return bubbles;
}

export function observeProjection(mappingType, session) {
  if (!PROJECTION_TYPES.includes(mappingType)) throw new Error(`UNKNOWN_PROJECTION_TYPE: ${mappingType}`);
  const { world, plane, eventSeq, paramVersion, maxTicks, eventLog } = session;
  const actors = projectActors(session);
  const contentionBubbles = projectContention(session, actors);
  const common = {
    mappingType, worldHash: computeSessionHash(session), eventSeq, paramVersion,
    tick: world.tick, maxTicks, finished: world.tick >= maxTicks,
  };

  if (mappingType === 'text_cli') {
    return { ...common, plane, actors, contentionBubbles, eventLog: eventLog.slice(-10) };
  }
  if (mappingType === 'rpg_theater') {
    return {
      ...common, zones: session.zones, actors, contentionBubbles,
      dialogue: {
        speaker: actors[0]?.id ?? 'system',
        text: contentionBubbles.length > 0
          ? '风花节争用正在升温，可推进一拍、下钻公式或调整参数。'
          : '蒙德当前风平浪静，可推进一拍观察角色演化。',
        choices: ['推进一拍', '调整参数', '展开统御官'],
      },
      propA: plane.propA, propB: plane.propB,
    };
  }
  return {
    ...common, concepts: plane.concepts, propA: plane.propA, propB: plane.propB,
    configHashes: plane.configHashes, actors, eventLog: eventLog.slice(-12),
  };
}
