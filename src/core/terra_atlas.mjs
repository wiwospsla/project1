// Pure zero-IO Terra-style temporal atlas resolver (schema: p1.terra_atlas_view.v1).
// Projects existing authoritative subject, life, world, story, and director records into
// a read-only time-place-actor context layer with explicit provenance and visibility.

export const TERRA_ATLAS_SCHEMA = 'p1.terra_atlas_view.v1';
export const TERRA_ATLAS_DETAIL_SCHEMA = 'p1.terra_atlas_detail.v1';
export const TERRA_ATLAS_MODULE_VERSION = '1.1.0';

const DEFAULT_SCOPE_MAX_LEN = 64;
const DEFAULT_LIMIT = 80;
const MAX_LIMIT = 200;

const cleanStr = (v, max = DEFAULT_SCOPE_MAX_LEN) => {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
};

const parseTickBound = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

const parseBool = (v) => v === true || v === '1' || v === 'true';

const normalizeObserver = (raw) => {
  const s = cleanStr(raw, 48).toLowerCase();
  if (!s) return 'author';
  return s;
};

const isAuthorObserver = (observer) => observer === 'author';
const isPublicObserver = (observer) => observer === 'player' || observer === 'public';

const splitCsv = (v) => {
  if (Array.isArray(v)) return v.map((x) => cleanStr(String(x), 48)).filter(Boolean);
  if (typeof v !== 'string' || !v.trim()) return [];
  return v.split(',').map((x) => cleanStr(x, 48)).filter(Boolean);
};

export function normalizeAtlasQuery(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const projectId = cleanStr(input.projectId, 64);
  const preset = cleanStr(input.preset, 48);
  const branch = cleanStr(input.branch, 48);
  const epoch = cleanStr(input.epoch, 64);
  const observer = normalizeObserver(input.observer);
  const observerActorId = cleanStr(input.observerActorId, 48);
  const sceneId = cleanStr(input.sceneId, 64);
  const actorId = cleanStr(input.actorId, 48);
  const eventId = cleanStr(input.eventId, 64);
  const factId = cleanStr(input.factId, 64);
  const visibility = cleanStr(input.visibility, 24).toLowerCase();
  const timeFrom = parseTickBound(input.timeFrom);
  const timeTo = parseTickBound(input.timeTo);
  const includeUnknownTime = input.includeUnknownTime === undefined
    ? true
    : parseBool(input.includeUnknownTime);
  const timeSource = cleanStr(input.timeSource, 24).toLowerCase() || 'any';
  const tags = splitCsv(input.tags);
  const search = cleanStr(input.q ?? input.search, 80).toLowerCase();
  const causalKind = cleanStr(input.causalKind, 32).toLowerCase();
  const rawLimit = Number(input.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(MAX_LIMIT, Math.trunc(rawLimit))
    : DEFAULT_LIMIT;
  const swappedRange = timeFrom !== null && timeTo !== null && timeFrom > timeTo;
  const normalizedFrom = swappedRange ? timeTo : timeFrom;
  const normalizedTo = swappedRange ? timeFrom : timeTo;
  return Object.freeze({
    projectId,
    preset,
    branch,
    epoch,
    observer,
    observerActorId,
    sceneId,
    actorId,
    eventId,
    factId,
    visibility: ['public', 'private', 'restricted', 'author'].includes(visibility) ? visibility : '',
    timeFrom: normalizedFrom,
    timeTo: normalizedTo,
    timeRangeSwapped: swappedRange,
    includeUnknownTime,
    timeSource: ['any', 'world', 'life', 'story', 'gamelet'].includes(timeSource) ? timeSource : 'any',
    tags: Object.freeze(tags),
    search,
    causalKind,
    limit,
  });
}

const makeRef = (kind, id, extra = {}) => Object.freeze({
  kind,
  id: String(id || ''),
  ...extra,
});

const safeTick = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' && v !== undefined
  ? Math.trunc(Number(v))
  : null);

const canViewPrivate = (item, observer, observerActorId) => {
  if (isAuthorObserver(observer)) return true;
  if (item.visibility === 'public') return true;
  if (isPublicObserver(observer)) return false;
  const knowers = Array.isArray(item.knowers) ? item.knowers : [];
  if (knowers.length === 0) return false;
  if (knowers.includes(observer)) return true;
  if (observerActorId && knowers.includes(observerActorId)) return true;
  return false;
};

const matchesTickRange = (tick, query) => {
  if (tick === null) return query.includeUnknownTime;
  if (query.timeFrom !== null && tick < query.timeFrom) return false;
  if (query.timeTo !== null && tick > query.timeTo) return false;
  return true;
};

const matchesSearch = (query, fields) => {
  if (!query.search) return true;
  return fields.some((f) => String(f || '').toLowerCase().includes(query.search));
};

const buildSceneReturnUrl = (sceneId, query, selected = {}) => {
  const params = new URLSearchParams();
  params.set('studioCat', 'terra_atlas');
  if (query.observer) params.set('atlasObserver', query.observer);
  if (query.timeFrom !== null) params.set('atlasFrom', String(query.timeFrom));
  if (query.timeTo !== null) params.set('atlasTo', String(query.timeTo));
  if (sceneId) params.set('atlasScene', sceneId);
  if (selected.actorId || query.actorId) params.set('atlasActor', selected.actorId || query.actorId);
  if (selected.eventId || query.eventId) params.set('atlasEvent', selected.eventId || query.eventId);
  if (selected.factId || query.factId) params.set('atlasFact', selected.factId || query.factId);
  if (selected.kind) params.set('selectedKind', selected.kind);
  if (selected.id) params.set('selectedId', selected.id);
  if (selected.actorId || query.actorId) params.set('actorId', selected.actorId || query.actorId);
  if (sceneId) params.set('sceneId', sceneId);
  if (selected.eventKey) params.set('eventKey', selected.eventKey);
  return `/?${params.toString()}`;
};

export function buildAtlasHref(target, params = {}) {
  const returnTo = params.returnTo || '/?studioCat=terra_atlas';
  if (target === 'story') {
    const q = new URLSearchParams();
    q.set('studioCat', 'story_process');
    if (params.factId) q.set('factId', params.factId);
    if (params.actorId) q.set('actorId', params.actorId);
    if (params.sceneId) q.set('sceneId', params.sceneId);
    if (params.eventId) q.set('eventKey', params.eventId);
    q.set('returnTo', returnTo);
    return `/?${q.toString()}`;
  }
  if (target === 'director') {
    const q = new URLSearchParams();
    if (params.workId) q.set('workId', params.workId);
    if (params.actorId) q.set('actorId', params.actorId);
    if (params.sceneId) q.set('sceneId', params.sceneId);
    q.set('returnTo', returnTo);
    return `/director?${q.toString()}`;
  }
  if (target === 'actor') {
    const q = new URLSearchParams();
    q.set('studioCat', 'actors');
    if (params.actorId) {
      q.set('selectedKind', 'actor');
      q.set('selectedId', params.actorId);
      q.set('actorId', params.actorId);
    }
    q.set('returnTo', returnTo);
    return `/?${q.toString()}`;
  }
  if (target === 'scene') {
    const q = new URLSearchParams();
    q.set('studioCat', 'scenes');
    if (params.sceneId) {
      q.set('selectedKind', 'scene');
      q.set('selectedId', params.sceneId);
      q.set('sceneId', params.sceneId);
    }
    q.set('returnTo', returnTo);
    return `/?${q.toString()}`;
  }
  return returnTo;
}

const layoutAbstractScenes = (scenes) => {
  const count = scenes.length;
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(count || 1))));
  const rows = Math.max(1, Math.ceil((count || 1) / cols));
  return scenes.map((sc, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = Math.round(((col + 0.5) / cols) * 860 + 70);
    const y = Math.round(((row + 0.5) / rows) * 340 + 70);
    return Object.freeze({ ...sc, layout: Object.freeze({ x, y, mode: 'abstract_grid' }) });
  });
};

const collectWorldTags = (worldSim) => {
  const byActor = new Map();
  const factions = [];
  if (!worldSim || !Array.isArray(worldSim.nodes)) return { byActor, factions };
  for (const node of worldSim.nodes) {
    if (!node || typeof node !== 'object') continue;
    const tags = Array.isArray(node.tags) ? node.tags.map(String) : [];
    const deontic = Array.isArray(node.deontic) ? node.deontic.map(String) : [];
    if (node.kind === 'institution') {
      factions.push(Object.freeze({
        id: String(node.id || ''),
        label: String(node.label || node.id || ''),
        pressure: safeTick(node.pressure),
        leverage: safeTick(node.leverage),
        deontic: Object.freeze(deontic),
        provenance: 'world_sim_plus_state.nodes',
      }));
    } else if (node.kind === 'actor') {
      const labelBase = String(node.label || '').split('（')[0].trim();
      byActor.set(String(node.id || ''), tags);
      if (labelBase) byActor.set(labelBase, tags);
    }
  }
  return { byActor, factions };
};

export function resolveAtlasSnapshot(sources = {}, rawQuery = {}, observerOverride = null) {
  const query = normalizeAtlasQuery(
    observerOverride ? { ...rawQuery, observer: observerOverride } : rawQuery,
  );
  const src = sources && typeof sources === 'object' ? sources : {};
  const projectId = cleanStr(src.projectId, 64) || 'default';
  const preset = cleanStr(src.preset, 48) || 'windblume';
  const branch = cleanStr(src.branch, 48) || preset;
  const epoch = cleanStr(src.epoch, 64) || 'studio';
  const studioRev = safeTick(src.studioRev) ?? 0;
  const worldTick = safeTick(src.worldTick ?? src.worldSim?.tick);
  const rpTurn = safeTick(src.rp?.turn);
  const lifeTick = safeTick(src.lifeTick ?? src.lifeState?.tick ?? src.studio?.lifeTick);
  const storyRev = cleanStr(src.storyRev ?? src.storyProcess?.rev, 48);
  const worldSimRev = safeTick(src.worldSim?.tick);

  // Scope checks (read-only rejection without fabricating cross-project views).
  if (query.projectId && query.projectId !== projectId) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'PROJECT_SCOPE_MISMATCH',
      message: `请求的工程 "${query.projectId}" 与当前活动工程 "${projectId}" 不一致。`,
      scope: Object.freeze({ projectId, preset, branch, epoch, studioRev }),
    });
  }
  if (query.preset && query.preset !== preset) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'PRESET_SCOPE_MISMATCH',
      message: `请求的剧本 "${query.preset}" 与当前活动剧本 "${preset}" 不一致。`,
      scope: Object.freeze({ projectId, preset, branch, epoch, studioRev }),
    });
  }
  if (query.epoch && epoch && query.epoch !== epoch) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'EPOCH_SCOPE_MISMATCH',
      message: `请求的代次 "${query.epoch}" 与当前代次 "${epoch}" 不一致。`,
      scope: Object.freeze({ projectId, preset, branch, epoch, studioRev }),
    });
  }
  if (query.branch && query.branch !== branch) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'BRANCH_SCOPE_MISMATCH',
      message: `请求的分支 "${query.branch}" 与当前分支 "${branch}" 不一致。`,
      scope: Object.freeze({ projectId, preset, branch, epoch, studioRev }),
    });
  }

  const subjectIndex = src.subjectIndex && typeof src.subjectIndex === 'object'
    ? src.subjectIndex
    : { subjects: [], current: {}, uses: {} };
  const rawSubjects = Array.isArray(subjectIndex.subjects) ? subjectIndex.subjects : [];
  const sceneCards = src.studio?.scenes && typeof src.studio.scenes === 'object' ? src.studio.scenes : {};
  const actorCards = src.studio?.actors && typeof src.studio.actors === 'object' ? src.studio.actors : {};
  const works = Array.isArray(src.works) ? src.works : [];
  const worldSim = src.worldSim && typeof src.worldSim === 'object' ? src.worldSim : null;
  const storyProcess = src.storyProcess && typeof src.storyProcess === 'object' ? src.storyProcess : null;
  const gameletEvents = Array.isArray(src.gameletEvents)
    ? src.gameletEvents
    : Array.isArray(src.studio?.gameletEvents) ? src.studio.gameletEvents : [];
  const { byActor: worldActorTags, factions } = collectWorldTags(worldSim);

  const missingStates = [];
  const ambiguousStates = [];
  let hiddenCount = 0;

  // Detect duplicate actor/scene names for explicit ambiguity reporting.
  const nameBuckets = new Map();
  for (const s of rawSubjects) {
    if (!s || (s.kind !== 'actor' && s.kind !== 'scene')) continue;
    const key = `${s.kind}:${String(s.name || '').trim()}`;
    if (!s.name) continue;
    if (!nameBuckets.has(key)) nameBuckets.set(key, []);
    nameBuckets.get(key).push(s.id);
  }
  for (const [k, ids] of nameBuckets.entries()) {
    if (ids.length > 1) {
      const [kind, name] = k.split(':');
      ambiguousStates.push(Object.freeze({ kind, name, ids: Object.freeze(ids), reason: 'DUPLICATE_NAME' }));
    }
  }

  // Build scene nodes from subjectIndex + scene cards (no geography fabricated).
  const sceneMap = new Map();
  const sceneList = [];
  for (const s of rawSubjects) {
    if (s.kind !== 'scene') continue;
    const card = sceneCards[s.cardId || s.id] || null;
    const occupantIds = Array.isArray(card?.occupants)
      ? card.occupants.map(String)
      : (s.links || []).filter((l) => l.kind === 'actor' && String(l.label || '').startsWith('在场人物')).map((l) => l.id);
    const exits = Array.isArray(card?.exits)
      ? card.exits.map((ex) => Object.freeze({
        toSceneId: String(ex.toSceneId || ''),
        label: String(ex.label || '通往'),
      }))
      : (s.links || []).filter((l) => l.kind === 'scene' && String(l.label || '').startsWith('通往'))
        .map((l) => Object.freeze({ toSceneId: l.id, label: '通往' }));
    const sceneReturnTo = buildSceneReturnUrl(s.id, query, { kind: 'scene', id: s.id });
    const entry = {
      id: String(s.id),
      cardId: String(s.cardId || s.id),
      name: String(s.name || s.id),
      summary: String(s.summary || ''),
      ref: makeRef('scene', s.id, { cardId: String(s.cardId || s.id), preset }),
      provenance: Object.freeze({
        source: s.needsCard ? 'preset_locations_fallback' : 'unified_studio_state.scenes',
        version: studioRev,
        needsCard: Boolean(s.needsCard),
      }),
      visibility: 'public',
      coordinates: null,
      coordinateStatus: 'unavailable_abstract_layout',
      occupantIds: Object.freeze([...new Set(occupantIds)]),
      exits: Object.freeze(exits),
      isCurrent: subjectIndex.current?.scene === s.id,
      links: Object.freeze({
        sceneHref: buildAtlasHref('scene', { sceneId: s.id, returnTo: sceneReturnTo }),
      }),
    };
    sceneMap.set(entry.id, entry);
    if (entry.cardId !== entry.id) sceneMap.set(entry.cardId, entry);
    sceneList.push(entry);
  }
  sceneList.sort((a, b) => a.id.localeCompare(b.id));
  const layoutedScenes = layoutAbstractScenes(sceneList);
  const sceneLayoutById = new Map(layoutedScenes.map((s) => [s.id, s]));

  // Build actors with explicit location, activity, tags, and life timeline provenance.
  const actors = [];
  for (const s of rawSubjects) {
    if (s.kind !== 'actor') continue;
    const card = actorCards[s.id] || null;
    const linkedScene = (s.links || []).find((l) => l.kind === 'scene' && String(l.label || '').startsWith('所在地点'));
    const sceneId = linkedScene?.id || '';
    const relations = Object.entries(card?.relations || {}).map(([targetId, val]) => Object.freeze({
      targetId,
      label: typeof val === 'string' ? val : String(val?.label || val?.kind || '关联'),
    }));
    const rawTags = worldActorTags.get(s.id) || worldActorTags.get(s.name) || [];
    const actorReturnTo = buildSceneReturnUrl(sceneId || query.sceneId, query, {
      kind: 'actor', id: s.id, actorId: s.id,
    });
    const entry = Object.freeze({
      id: String(s.id),
      name: String(s.name || s.id),
      summary: String(card?.life?.activity || s.summary || '尚未安排活动'),
      ref: makeRef('actor', s.id, { preset }),
      sceneId,
      sceneName: sceneMap.get(sceneId)?.name || '',
      lifeTick: safeTick(card?.life?.tick ?? lifeTick),
      tags: Object.freeze(rawTags),
      relations: Object.freeze(relations),
      isCurrent: subjectIndex.current?.actorId === s.id,
      visibility: 'public',
      provenance: Object.freeze({
        source: s.needsCard ? 'life_world_projection' : 'unified_studio_state.actors',
        version: studioRev,
        needsCard: Boolean(s.needsCard),
      }),
      links: Object.freeze({
        actorHref: buildAtlasHref('actor', { actorId: s.id, returnTo: actorReturnTo }),
        galleryHref: '/oc-gallery',
      }),
    });
    actors.push(entry);
  }
  actors.sort((a, b) => a.id.localeCompare(b.id));

  // Build unified event timeline from authoritative sources without cloning or inventing timestamps.
  const events = [];
  const pushEvent = (ev) => {
    const allowed = canViewPrivate(ev, query.observer, query.observerActorId);
    if (!allowed) {
      hiddenCount += 1;
      return;
    }
    events.push(Object.freeze(ev));
  };

  // 1) Facet bundles (studio cube events)
  for (const s of rawSubjects) {
    if (s.kind !== 'event') continue;
    const bundle = src.studio?.cube?.facetBundles?.[s.id] || null;
    const tick = safeTick(bundle?.triggerFacet?.tick ?? bundle?.tick);
    const vis = bundle?.visibility === 'private' || bundle?.visibility === 'author'
      ? bundle.visibility
      : 'public';
    const knowers = Array.isArray(bundle?.knowers) ? bundle.knowers.map(String) : [];
    const linkedScenes = (s.links || []).filter((l) => l.kind === 'scene').map((l) => l.id);
    const linkedActors = (s.links || []).filter((l) => l.kind === 'actor').map((l) => l.id);
    const returnTo = buildSceneReturnUrl(linkedScenes[0] || query.sceneId, query, {
      kind: 'event', id: s.id, eventId: s.id, actorId: linkedActors[0] || query.actorId,
    });
    pushEvent({
      id: `bundle:${s.id}`,
      rawId: String(s.id),
      sourceKind: 'bundle',
      label: String(s.name || s.id),
      summary: String(s.summary || ''),
      tick,
      timeSource: tick === null ? 'unknown' : 'world',
      timeStatus: tick === null ? 'unknown' : 'known',
      sceneIds: Object.freeze([...new Set(linkedScenes)]),
      actorIds: Object.freeze([...new Set(linkedActors)]),
      visibility: vis,
      knowers: Object.freeze(knowers),
      tags: Object.freeze(bundle?.form ? [String(bundle.form)] : []),
      ref: makeRef('event', s.id, { sourceKind: 'facet_bundle', preset }),
      provenance: Object.freeze({
        source: 'unified_studio_state.cube.facetBundles',
        version: studioRev,
      }),
      links: Object.freeze({
        storyHref: buildAtlasHref('story', {
          eventId: s.id, actorId: linkedActors[0] || '', sceneId: linkedScenes[0] || '', returnTo,
        }),
      }),
    });
  }

  // 2) Story process fabula facts (respecting visibility & knowers strictly).
  const storyFactsRaw = Array.isArray(storyProcess?.fabula) ? storyProcess.fabula : [];
  const storyLinksRaw = Array.isArray(storyProcess?.causalLinks) ? storyProcess.causalLinks : [];
  const factVisibilityMap = new Map();
  if (!storyProcess) {
    missingStates.push(Object.freeze({ kind: 'story_process', reason: 'PROVIDER_ABSENT' }));
  }
  for (const f of storyFactsRaw) {
    if (!f || !f.id) continue;
    const isPub = f.public === true && f.visibility !== 'author' && f.visibility !== 'restricted';
    const vis = f.visibility === 'author' || f.visibility === 'restricted'
      ? f.visibility
      : (isPub ? 'public' : 'private');
    const knowers = Array.isArray(f.knowers) ? f.knowers.map(String) : [];
    const tick = safeTick(f.tick);
    const linkedActors = Array.isArray(f.actorIds) ? f.actorIds.map(String) : knowers;
    const linkedScenes = Array.isArray(f.sceneIds) ? f.sceneIds.map(String) : (f.sceneId ? [String(f.sceneId)] : []);
    const returnTo = buildSceneReturnUrl(linkedScenes[0] || query.sceneId, query, {
      kind: 'fact', id: String(f.id), factId: String(f.id), actorId: linkedActors[0] || query.actorId,
    });
    const allowed = canViewPrivate({ visibility: vis, knowers }, query.observer, query.observerActorId);
    factVisibilityMap.set(String(f.id), allowed);
    pushEvent({
      id: `story_fact:${f.id}`,
      rawId: String(f.id),
      sourceKind: 'story_fact',
      label: String(f.label || f.id),
      summary: String(f.fact || ''),
      tick,
      timeSource: tick === null ? 'unknown' : 'story',
      timeStatus: tick === null ? 'unknown' : 'known',
      sceneIds: Object.freeze([...new Set(linkedScenes)]),
      actorIds: Object.freeze([...new Set(linkedActors)]),
      visibility: vis,
      knowers: Object.freeze(knowers),
      tags: Object.freeze(Array.isArray(f.tags) ? f.tags.map(String) : []),
      ref: makeRef('story_fact', f.id, { preset, storyRev }),
      provenance: Object.freeze({
        source: 'story_process_state.fabula',
        version: storyProcess?.rev ?? 1,
        storyRev: storyRev || '1',
      }),
      links: Object.freeze({
        storyHref: buildAtlasHref('story', {
          factId: String(f.id), actorId: linkedActors[0] || '', sceneId: linkedScenes[0] || '', returnTo,
        }),
      }),
    });
  }

  // 3) Settled gamelet events (authoritative trace records; redact private bodies).
  for (const ev of gameletEvents) {
    if (!ev || !ev.id) continue;
    const vis = ev.visibility === 'public' ? 'public' : 'private';
    const knowers = Array.isArray(ev.knowers)
      ? ev.knowers.map(String)
      : (ev.actorId ? [String(ev.actorId)] : []);
    const tick = safeTick(ev.tick);
    const sceneIds = ev.sceneId ? [String(ev.sceneId)] : [];
    const actorIds = ev.actorId ? [String(ev.actorId)] : [];
    const eventKey = `${ev.id}@${ev.version || 1}`;
    const returnTo = buildSceneReturnUrl(ev.sceneId || query.sceneId, query, {
      kind: 'gamelet_event', id: String(ev.id), eventId: String(ev.id),
      actorId: ev.actorId || query.actorId, eventKey,
    });
    const canDirector = vis === 'public' && ev.canSave === true;
    const summary = vis === 'public'
      ? String(ev.publicText || '')
      : (isAuthorObserver(query.observer) ? String(ev.summary || '') : '');
    pushEvent({
      id: `gamelet:${ev.id}`,
      rawId: String(ev.id),
      sourceKind: 'gamelet',
      label: String(ev.title || ev.id),
      summary,
      tick,
      timeSource: tick === null ? 'unknown' : 'gamelet',
      timeStatus: tick === null ? 'unknown' : 'known',
      sceneIds: Object.freeze(sceneIds),
      actorIds: Object.freeze(actorIds),
      visibility: vis,
      knowers: Object.freeze(knowers),
      tags: Object.freeze(['gamelet']),
      ref: makeRef('gamelet_event', ev.id, { version: ev.version || 1, preset }),
      provenance: Object.freeze({
        source: 'unified_studio_state.gameletEvents',
        version: ev.version || 1,
      }),
      links: Object.freeze({
        storyHref: buildAtlasHref('story', {
          eventId: eventKey, actorId: ev.actorId || '', sceneId: ev.sceneId || '', returnTo,
        }),
        directorHref: canDirector ? buildAtlasHref('director', {
          actorId: ev.actorId || '', sceneId: ev.sceneId || '', returnTo,
        }) : '',
      }),
    });
  }

  // 4) World sim event nodes (only when worldSim is present).
  if (!worldSim) {
    missingStates.push(Object.freeze({ kind: 'world_sim', reason: 'PROVIDER_ABSENT' }));
  } else if (Array.isArray(worldSim.nodes)) {
    for (const node of worldSim.nodes) {
      if (!node || node.kind !== 'event') continue;
      const tick = safeTick(node.tick ?? worldSim.tick);
      const returnTo = buildSceneReturnUrl(query.sceneId, query, {
        kind: 'world_event', id: String(node.id), eventId: String(node.id),
      });
      pushEvent({
        id: `world:${node.id}`,
        rawId: String(node.id),
        sourceKind: 'world_event',
        label: String(node.label || node.id),
        summary: String(node.summary || ''),
        tick,
        timeSource: tick === null ? 'unknown' : 'world',
        timeStatus: tick === null ? 'unknown' : 'known',
        sceneIds: Object.freeze([]),
        actorIds: Object.freeze([]),
        visibility: 'public',
        knowers: Object.freeze([]),
        tags: Object.freeze(Array.isArray(node.tags) ? node.tags.map(String) : []),
        ref: makeRef('world_event', node.id, { preset, worldSimRev }),
        provenance: Object.freeze({
          source: 'world_sim_plus_state.nodes',
          version: worldSimRev ?? 0,
        }),
        links: Object.freeze({
          storyHref: buildAtlasHref('story', { eventId: String(node.id), returnTo }),
        }),
      });
    }
  }

  // 5) Director works (independent copies, preserving returnTo context).
  const directorWorks = [];
  for (const w of works) {
    if (!w || !w.workId) continue;
    const returnTo = buildSceneReturnUrl(query.sceneId, query, {
      kind: 'work', id: String(w.workId),
    });
    directorWorks.push(Object.freeze({
      workId: String(w.workId),
      title: String(w.title || w.workId),
      preset: String(w.preset || preset),
      sourceEventId: String(w.sourceEventId || ''),
      sourceVersion: safeTick(w.sourceVersion),
      updatedAt: w.updatedAt || null,
      provenance: Object.freeze({
        source: 'board_works_catalog',
        version: safeTick(w.rev) ?? 1,
      }),
      links: Object.freeze({
        directorHref: buildAtlasHref('director', { workId: String(w.workId), returnTo }),
      }),
    }));
  }
  directorWorks.sort((a, b) => a.workId.localeCompare(b.workId));

  // Filter causal links by observer visibility and optional causalKind.
  const causalLinks = [];
  for (const l of storyLinksRaw) {
    if (!l || !l.from || !l.to) continue;
    if (!factVisibilityMap.get(String(l.from)) || !factVisibilityMap.get(String(l.to))) continue;
    const vis = l.visibility === 'public' ? 'public' : 'private';
    if (!isAuthorObserver(query.observer) && vis !== 'public') continue;
    if (query.causalKind && String(l.kind || '').toLowerCase() !== query.causalKind) continue;
    causalLinks.push(Object.freeze({
      id: String(l.id || `${l.from}_${l.to}`),
      from: `story_fact:${l.from}`,
      to: `story_fact:${l.to}`,
      fromRaw: String(l.from),
      toRaw: String(l.to),
      kind: String(l.kind || 'causes'),
      note: String(l.note || ''),
      visibility: vis,
      provenance: 'story_process_state.causalLinks',
    }));
  }

  // Apply user query filters deterministically across events.
  const filteredEvents = events.filter((ev) => {
    if (query.timeSource !== 'any' && ev.timeSource !== query.timeSource) return false;
    if (!matchesTickRange(ev.tick, query)) return false;
    if (query.sceneId && !ev.sceneIds.includes(query.sceneId)) return false;
    if (query.actorId && !ev.actorIds.includes(query.actorId)) return false;
    if (query.eventId && ev.id !== query.eventId && ev.rawId !== query.eventId) return false;
    if (query.factId && ev.rawId !== query.factId && ev.id !== `story_fact:${query.factId}`) return false;
    if (query.visibility && ev.visibility !== query.visibility) return false;
    if (query.tags.length > 0 && !query.tags.every((t) => ev.tags.includes(t))) return false;
    if (!matchesSearch(query, [ev.label, ev.summary, ev.rawId, ...ev.tags])) return false;
    return true;
  });

  filteredEvents.sort((a, b) => {
    if (a.tick === null && b.tick !== null) return 1;
    if (a.tick !== null && b.tick === null) return -1;
    if (a.tick !== null && b.tick !== null && a.tick !== b.tick) return a.tick - b.tick;
    return a.id.localeCompare(b.id);
  });

  const limitedEvents = filteredEvents.slice(0, query.limit);

  // Filter scenes/actors for query focus while preserving full counts for discovery chips.
  const filteredScenes = layoutedScenes.filter((sc) => {
    if (query.sceneId && sc.id !== query.sceneId && sc.cardId !== query.sceneId) return false;
    if (query.actorId && !sc.occupantIds.includes(query.actorId)
      && !filteredEvents.some((ev) => ev.sceneIds.includes(sc.id))) return false;
    if (!matchesSearch(query, [sc.name, sc.summary, sc.id])) return false;
    return true;
  });

  const filteredActors = actors.filter((act) => {
    if (query.actorId && act.id !== query.actorId) return false;
    if (query.sceneId && act.sceneId !== query.sceneId
      && !filteredEvents.some((ev) => ev.actorIds.includes(act.id))) return false;
    if (query.tags.length > 0 && !query.tags.every((t) => act.tags.includes(t))) return false;
    if (!matchesSearch(query, [act.name, act.summary, act.id, ...act.tags])) return false;
    return true;
  });

  // Compute observed tick bounds strictly from authoritative non-null ticks (no invention).
  const knownTicks = events.map((e) => e.tick).filter((t) => t !== null);
  if (worldTick !== null) knownTicks.push(worldTick);
  if (lifeTick !== null) knownTicks.push(lifeTick);
  const unknownTimeCount = events.filter((e) => e.tick === null).length;
  const tickRange = knownTicks.length > 0
    ? Object.freeze({ min: Math.min(...knownTicks), max: Math.max(...knownTicks), unknownCount: unknownTimeCount })
    : Object.freeze({ min: null, max: null, unknownCount: unknownTimeCount });

  // Group events by scene for column/list atlas view.
  const groupsByScene = new Map();
  for (const sc of filteredScenes) groupsByScene.set(sc.id, []);
  const unassigned = [];
  for (const ev of limitedEvents) {
    if (ev.sceneIds.length === 0) {
      unassigned.push(ev.id);
      continue;
    }
    let placed = false;
    for (const sid of ev.sceneIds) {
      if (groupsByScene.has(sid)) {
        groupsByScene.get(sid).push(ev.id);
        placed = true;
      }
    }
    if (!placed) unassigned.push(ev.id);
  }
  const sceneGroups = filteredScenes.map((sc) => Object.freeze({
    sceneId: sc.id,
    sceneName: sc.name,
    eventIds: Object.freeze(groupsByScene.get(sc.id) || []),
    occupantIds: sc.occupantIds,
  }));

  // Scene edges from existing card exits (no fake links invented).
  const sceneEdges = [];
  const seenEdge = new Set();
  for (const sc of layoutedScenes) {
    for (const ex of sc.exits) {
      const target = sceneLayoutById.get(ex.toSceneId);
      if (!target) continue;
      const edgeKey = `${sc.id}->${target.id}`;
      if (seenEdge.has(edgeKey)) continue;
      seenEdge.add(edgeKey);
      sceneEdges.push(Object.freeze({
        id: edgeKey,
        from: sc.id,
        to: target.id,
        label: ex.label,
        provenance: 'scene_card.exits',
      }));
    }
  }

  // Available tags & observers for filter chips (only from existing records).
  const tagSet = new Set();
  for (const ev of events) for (const t of ev.tags) tagSet.add(t);
  for (const a of actors) for (const t of a.tags) tagSet.add(t);

  const knownWitnessSet = new Set();
  for (const ev of events) for (const k of ev.knowers) knownWitnessSet.add(k);

  if (layoutedScenes.length === 0) {
    missingStates.push(Object.freeze({ kind: 'scenes', reason: 'NO_SCENES_INDEXED' }));
  }
  if (actors.length === 0) {
    missingStates.push(Object.freeze({ kind: 'actors', reason: 'NO_ACTORS_INDEXED' }));
  }

  const returnToSelf = buildSceneReturnUrl(query.sceneId, query, {
    actorId: query.actorId,
    eventId: query.eventId,
    factId: query.factId,
  });

  return Object.freeze({
    ok: true,
    schema: TERRA_ATLAS_SCHEMA,
    moduleVersion: TERRA_ATLAS_MODULE_VERSION,
    scope: Object.freeze({
      projectId,
      preset,
      branch,
      epoch,
      studioRev,
      worldSimRev,
      storyRev: storyRev || null,
      worldTick,
      lifeTick,
      rpTurn,
      observer: query.observer,
      observerActorId: query.observerActorId || null,
    }),
    query,
    disclosures: Object.freeze({
      hasGeographicCoordinates: false,
      layoutMode: 'abstract_scene_grid',
      globalTimeMerged: false,
      hasAuthoritativeFactions: factions.length > 0,
      hasDepthHierarchy: false,
      note: '当前沙盘基于既有场景卡片与关系构建抽象网格，不包含真实地理坐标；世界拍/生活拍/故事拍各自保留来源，不做全局时间合并。',
    }),
    tickRange,
    visibility: Object.freeze({
      observer: query.observer,
      hiddenEventCount: hiddenCount,
      isAuthorView: isAuthorObserver(query.observer),
    }),
    missing: Object.freeze(missingStates),
    ambiguous: Object.freeze(ambiguousStates),
    scenes: Object.freeze(filteredScenes),
    allScenes: Object.freeze(layoutedScenes.map((s) => Object.freeze({ id: s.id, name: s.name, layout: s.layout }))),
    sceneEdges: Object.freeze(sceneEdges),
    actors: Object.freeze(filteredActors),
    allActors: Object.freeze(actors.map((a) => Object.freeze({ id: a.id, name: a.name, sceneId: a.sceneId }))),
    events: Object.freeze(limitedEvents),
    totalMatchingEvents: filteredEvents.length,
    causalLinks: Object.freeze(causalLinks),
    sceneGroups: Object.freeze(sceneGroups),
    unassignedEventIds: Object.freeze(unassigned),
    factions: Object.freeze(factions),
    works: Object.freeze(directorWorks),
    facets: Object.freeze({
      tags: Object.freeze([...tagSet].sort()),
      knowers: Object.freeze([...knownWitnessSet].sort()),
      timeSources: Object.freeze(['any', 'world', 'life', 'story', 'gamelet']),
    }),
    navigation: Object.freeze({
      returnTo: returnToSelf,
      storyHref: buildAtlasHref('story', {
        actorId: query.actorId, sceneId: query.sceneId, factId: query.factId, eventId: query.eventId, returnTo: returnToSelf,
      }),
      directorHref: buildAtlasHref('director', {
        actorId: query.actorId, sceneId: query.sceneId, returnTo: returnToSelf,
      }),
    }),
  });
}

// Normalize detail selection kind into one of: 'event' | 'actor' | 'scene'.
// Accepts specific event sourceKinds (bundle, story_fact, gamelet, world_event) cleanly.
function normalizeDetailKind(rawKind) {
  const k = cleanStr(rawKind, 32).toLowerCase();
  if (k === 'actor' || k === 'scene' || k === 'event') return k;
  if (['bundle', 'story_fact', 'fact', 'gamelet', 'gamelet_event', 'world_event'].includes(k)) return 'event';
  return '';
}

function buildDetailUnknowns(item, kind) {
  const unknowns = [];
  if (kind === 'event') {
    if (item.tick === null || item.timeStatus === 'unknown') {
      unknowns.push(Object.freeze({ field: 'tick', reason: 'OCCURRENCE_TICK_UNKNOWN', label: '发生时刻未记录' }));
    }
    if (!item.sceneIds || item.sceneIds.length === 0) {
      unknowns.push(Object.freeze({ field: 'sceneIds', reason: 'SCENE_UNRECORDED', label: '发生地点未记录' }));
    }
    if (!item.actorIds || item.actorIds.length === 0) {
      unknowns.push(Object.freeze({ field: 'actorIds', reason: 'ACTORS_UNRECORDED', label: '关联人物未记录' }));
    }
    if (!item.knowers || item.knowers.length === 0) {
      unknowns.push(Object.freeze({ field: 'knowers', reason: 'WITNESSES_UNRECORDED', label: '知情见证者未记录（不推断补全）' }));
    }
  } else if (kind === 'actor') {
    if (!item.sceneId) {
      unknowns.push(Object.freeze({ field: 'sceneId', reason: 'LOCATION_UNKNOWN', label: '当前所在地点未知' }));
    }
    if (item.lifeTick === null) {
      unknowns.push(Object.freeze({ field: 'lifeTick', reason: 'LIFE_TICK_UNKNOWN', label: '生活拍未记录' }));
    }
    if (!item.relations || item.relations.length === 0) {
      unknowns.push(Object.freeze({ field: 'relations', reason: 'RELATIONS_UNRECORDED', label: '暂无显式人物关系' }));
    }
  } else if (kind === 'scene') {
    unknowns.push(Object.freeze({ field: 'coordinates', reason: 'NO_GEOGRAPHIC_COORDINATES', label: '无真实地理坐标（仅抽象网格）' }));
    if (!item.occupantIds || item.occupantIds.length === 0) {
      unknowns.push(Object.freeze({ field: 'occupantIds', reason: 'NO_OCCUPANTS_RECORDED', label: '当前无在场人物记录' }));
    }
  }
  return Object.freeze(unknowns);
}

// Pure zero-IO deep-context detail resolver layered strictly on resolveAtlasSnapshot().
// Enforces the same scope checks and observer visibility/knowers filtering with zero writes,
// zero duplicate storage, explicit unknowns, and no invented witnesses or causes.
export function resolveAtlasDetail(sources = {}, rawRequest = {}, observerOverride = null) {
  const req = rawRequest && typeof rawRequest === 'object' ? rawRequest : {};
  const kind = normalizeDetailKind(req.kind ?? req.selectedKind);
  const id = cleanStr(req.id ?? req.selectedId, 128);
  const observer = observerOverride ? normalizeObserver(observerOverride) : normalizeObserver(req.observer);
  const observerActorId = cleanStr(req.observerActorId, 48);

  if (!kind || !id) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_DETAIL_SCHEMA,
      baseSchema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'INVALID_DETAIL_SELECTION',
      message: '请提供有效的 detail 类型（event / actor / scene）与对象 ID。',
      status: 400,
    });
  }

  // Query the authoritative base snapshot with observer enforced and high limit so
  // filters do not hide valid causal/timeline context, while keeping scope checks intact.
  const baseQuery = {
    projectId: req.projectId || '',
    preset: req.preset || '',
    branch: req.branch || '',
    epoch: req.epoch || '',
    observer,
    observerActorId,
    includeUnknownTime: true,
    limit: MAX_LIMIT,
  };
  const snap = resolveAtlasSnapshot(sources, baseQuery);
  if (!snap.ok) {
    return Object.freeze({
      ...snap,
      schema: TERRA_ATLAS_DETAIL_SCHEMA,
      baseSchema: TERRA_ATLAS_SCHEMA,
      status: 409,
    });
  }

  // Build returnTo preserving caller filters AND the selected detail target.
  const callerFilters = normalizeAtlasQuery({
    observer,
    observerActorId,
    sceneId: req.sceneId || '',
    actorId: req.actorId || '',
    timeFrom: req.timeFrom,
    timeTo: req.timeTo,
    timeSource: req.timeSource || 'any',
    tags: req.tags || '',
    q: req.q || '',
  });
  const src = sources && typeof sources === 'object' ? sources : {};
  const sceneNameById = new Map(snap.scenes.map((s) => [s.id, s.name]));
  const actorNameById = new Map(snap.actors.map((a) => [a.id, a.name]));
  const eventById = new Map(snap.events.map((e) => [e.id, e]));

  const enrichSceneRefs = (ids) => Object.freeze((ids || []).map((sid) => Object.freeze({
    id: sid,
    name: sceneNameById.get(sid) || '',
    resolved: sceneNameById.has(sid),
  })));
  const enrichActorRefs = (ids) => Object.freeze((ids || []).map((aid) => Object.freeze({
    id: aid,
    name: actorNameById.get(aid) || '',
    resolved: actorNameById.has(aid),
  })));

  const buildScopedReturnTo = (selected = {}) => {
    const p = new URLSearchParams();
    p.set('studioCat', 'terra_atlas');
    p.set('atlasObserver', callerFilters.observer);
    if (callerFilters.timeFrom !== null) p.set('atlasFrom', String(callerFilters.timeFrom));
    if (callerFilters.timeTo !== null) p.set('atlasTo', String(callerFilters.timeTo));
    if (callerFilters.sceneId) p.set('atlasScene', callerFilters.sceneId);
    if (callerFilters.actorId) p.set('atlasActor', callerFilters.actorId);
    if (callerFilters.timeSource && callerFilters.timeSource !== 'any') p.set('atlasSource', callerFilters.timeSource);
    if (callerFilters.tags.length) p.set('atlasTag', callerFilters.tags.join(','));
    if (callerFilters.search) p.set('atlasQ', callerFilters.search);
    if (req.includeUnknownTime === '0' || req.includeUnknownTime === false) p.set('atlasUnknown', '0');
    if (selected.kind) p.set('selectedKind', selected.kind);
    if (selected.id) p.set('selectedId', selected.id);
    if (selected.actorId || callerFilters.actorId) p.set('actorId', selected.actorId || callerFilters.actorId);
    if (selected.sceneId || callerFilters.sceneId) p.set('sceneId', selected.sceneId || callerFilters.sceneId);
    if (selected.eventKey) p.set('eventKey', selected.eventKey);
    return `/?${p.toString()}`;
  };

  if (kind === 'event') {
    const match = snap.events.find((e) => e.id === id || e.rawId === id);
    if (!match) {
      // Distinguish restricted/hidden item vs genuinely missing without leaking private fields.
      const authorSnap = isAuthorObserver(observer)
        ? snap
        : resolveAtlasSnapshot(sources, { ...baseQuery, observer: 'author', observerActorId: '' });
      const existsPrivately = !isAuthorObserver(observer)
        && authorSnap.ok
        && authorSnap.events.some((e) => e.id === id || e.rawId === id);
      if (existsPrivately) {
        return Object.freeze({
          ok: false,
          schema: TERRA_ATLAS_DETAIL_SCHEMA,
          baseSchema: TERRA_ATLAS_SCHEMA,
          moduleVersion: TERRA_ATLAS_MODULE_VERSION,
          code: 'DETAIL_FORBIDDEN',
          message: '当前观察者视角无权查看该私密事件或故事事实详情。',
          status: 403,
          scope: snap.scope,
          requested: Object.freeze({ kind, id, observer }),
        });
      }
      return Object.freeze({
        ok: false,
        schema: TERRA_ATLAS_DETAIL_SCHEMA,
        baseSchema: TERRA_ATLAS_SCHEMA,
        moduleVersion: TERRA_ATLAS_MODULE_VERSION,
        code: 'DETAIL_NOT_FOUND',
        message: '当前作用域内未找到该事件或故事事实。',
        status: 404,
        scope: snap.scope,
        requested: Object.freeze({ kind, id, observer }),
      });
    }

    const incoming = [];
    const outgoing = [];
    if (match.sourceKind === 'story_fact') {
      for (const l of snap.causalLinks) {
        if (l.to === match.id) {
          const fromEv = eventById.get(l.from);
          incoming.push(Object.freeze({
            id: l.id,
            kind: l.kind,
            note: l.note,
            visibility: l.visibility,
            peerId: l.from,
            peerRawId: l.fromRaw,
            peerLabel: fromEv?.label || l.fromRaw,
            peerTick: fromEv ? fromEv.tick : null,
            provenance: l.provenance,
          }));
        }
        if (l.from === match.id) {
          const toEv = eventById.get(l.to);
          outgoing.push(Object.freeze({
            id: l.id,
            kind: l.kind,
            note: l.note,
            visibility: l.visibility,
            peerId: l.to,
            peerRawId: l.toRaw,
            peerLabel: toEv?.label || l.toRaw,
            peerTick: toEv ? toEv.tick : null,
            provenance: l.provenance,
          }));
        }
      }
    }

    const actorTimelines = match.actorIds.map((aid) => {
      const actor = snap.actors.find((a) => a.id === aid);
      const related = snap.events
        .filter((e) => e.actorIds.includes(aid))
        .map((e) => Object.freeze({
          id: e.id,
          rawId: e.rawId,
          sourceKind: e.sourceKind,
          label: e.label,
          tick: e.tick,
          timeSource: e.timeSource,
          timeStatus: e.timeStatus,
          visibility: e.visibility,
          isCurrent: e.id === match.id,
        }));
      return Object.freeze({
        actorId: aid,
        name: actor?.name || aid,
        lifeTick: actor ? actor.lifeTick : null,
        sceneId: actor?.sceneId || '',
        sceneName: actor?.sceneName || '',
        eventCount: related.length,
        timeline: Object.freeze(related),
      });
    });

    const unknowns = buildDetailUnknowns(match, 'event');
    const causalStatus = match.sourceKind === 'story_fact'
      ? (incoming.length || outgoing.length ? 'recorded' : 'none_visible_for_observer')
      : 'not_tracked_for_source_kind';
    const detailReturnTo = buildScopedReturnTo({
      kind: match.sourceKind,
      id: match.rawId,
      actorId: match.actorIds[0] || '',
      sceneId: match.sceneIds[0] || '',
      eventKey: match.sourceKind === 'gamelet' ? `${match.rawId}@${match.provenance?.version || 1}` : match.rawId,
    });

    const storyHref = buildAtlasHref('story', {
      factId: match.sourceKind === 'story_fact' ? match.rawId : '',
      eventId: match.sourceKind !== 'story_fact' ? match.rawId : '',
      actorId: match.actorIds[0] || '',
      sceneId: match.sceneIds[0] || '',
      returnTo: detailReturnTo,
    });
    const actorHref = match.actorIds[0]
      ? buildAtlasHref('actor', { actorId: match.actorIds[0], returnTo: detailReturnTo })
      : '';
    const sceneHref = match.sceneIds[0]
      ? buildAtlasHref('scene', { sceneId: match.sceneIds[0], returnTo: detailReturnTo })
      : '';
    const directorHref = match.links?.directorHref && match.visibility === 'public'
      ? buildAtlasHref('director', {
        actorId: match.actorIds[0] || '',
        sceneId: match.sceneIds[0] || '',
        returnTo: detailReturnTo,
      })
      : '';

    return Object.freeze({
      ok: true,
      schema: TERRA_ATLAS_DETAIL_SCHEMA,
      baseSchema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      readOnly: true,
      scope: snap.scope,
      kind: 'event',
      id: match.id,
      rawId: match.rawId,
      sourceKind: match.sourceKind,
      title: match.label,
      summary: match.summary,
      time: Object.freeze({
        tick: match.tick,
        status: match.timeStatus,
        source: match.timeSource,
        note: match.tick === null ? '发生时刻未在权威源中记录，不做推测填充。' : `${match.timeSource} 第 ${match.tick} 拍`,
      }),
      visibility: Object.freeze({
        level: match.visibility,
        knowers: match.knowers,
        knowersRecorded: match.knowers.length > 0,
        observer,
        isAuthorView: isAuthorObserver(observer),
      }),
      scenes: enrichSceneRefs(match.sceneIds),
      actors: enrichActorRefs(match.actorIds),
      tags: match.tags,
      ref: match.ref,
      provenance: Object.freeze({
        source: match.provenance?.source || 'unknown',
        version: match.provenance?.version ?? null,
        storyRev: match.provenance?.storyRev || snap.scope.storyRev || null,
        studioRev: snap.scope.studioRev,
        worldSimRev: snap.scope.worldSimRev,
      }),
      causal: Object.freeze({
        status: causalStatus,
        incoming: Object.freeze(incoming),
        outgoing: Object.freeze(outgoing),
        note: causalStatus === 'none_visible_for_observer'
          ? '当前视角下未记录可见因果边（不推断补全）。'
          : causalStatus === 'not_tracked_for_source_kind'
            ? '该来源类型不维护故事因果图。'
            : `可见入边 ${incoming.length} 条 · 出边 ${outgoing.length} 条`,
      }),
      actorTimelines: Object.freeze(actorTimelines),
      unknowns,
      links: Object.freeze({
        returnTo: detailReturnTo,
        storyHref,
        actorHref,
        sceneHref,
        directorHref,
      }),
    });
  }

  if (kind === 'actor') {
    const actor = snap.actors.find((a) => a.id === id);
    if (!actor) {
      return Object.freeze({
        ok: false,
        schema: TERRA_ATLAS_DETAIL_SCHEMA,
        baseSchema: TERRA_ATLAS_SCHEMA,
        moduleVersion: TERRA_ATLAS_MODULE_VERSION,
        code: 'DETAIL_NOT_FOUND',
        message: '当前作用域内未找到该人物。',
        status: 404,
        scope: snap.scope,
        requested: Object.freeze({ kind, id, observer }),
      });
    }
    const card = src.studio?.actors?.[actor.id] || null;
    const memories = Array.isArray(card?.memories)
      ? card.memories.slice(-12).map((m, idx) => Object.freeze({
        index: idx,
        tick: safeTick(m?.tick),
        text: String(m?.event || m?.text || ''),
        source: 'unified_studio_state.actors.memories',
      })).filter((m) => m.text)
      : [];
    const timeline = snap.events
      .filter((e) => e.actorIds.includes(actor.id))
      .map((e) => Object.freeze({
        id: e.id,
        rawId: e.rawId,
        sourceKind: e.sourceKind,
        label: e.label,
        tick: e.tick,
        timeSource: e.timeSource,
        timeStatus: e.timeStatus,
        visibility: e.visibility,
        sceneIds: e.sceneIds,
        provenance: e.provenance?.source || 'unknown',
      }));
    const causalLinks = snap.causalLinks.filter((l) => {
      const fromEv = eventById.get(l.from);
      const toEv = eventById.get(l.to);
      return Boolean(fromEv?.actorIds?.includes(actor.id) || toEv?.actorIds?.includes(actor.id));
    }).map((l) => Object.freeze({
      id: l.id,
      from: l.from,
      to: l.to,
      kind: l.kind,
      note: l.note,
      visibility: l.visibility,
      provenance: l.provenance,
    }));
    const detailReturnTo = buildScopedReturnTo({
      kind: 'actor',
      id: actor.id,
      actorId: actor.id,
      sceneId: actor.sceneId || '',
    });
    const unknowns = buildDetailUnknowns(actor, 'actor');
    const allUnknowns = timeline.length === 0
      ? Object.freeze([...unknowns, Object.freeze({ field: 'timeline', reason: 'NO_VISIBLE_EVENTS', label: '当前视角下无关联可见事件' })])
      : unknowns;
    return Object.freeze({
      ok: true,
      schema: TERRA_ATLAS_DETAIL_SCHEMA,
      baseSchema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      readOnly: true,
      scope: snap.scope,
      kind: 'actor',
      id: actor.id,
      rawId: actor.id,
      sourceKind: 'actor',
      title: actor.name,
      summary: actor.summary,
      time: Object.freeze({
        tick: actor.lifeTick,
        status: actor.lifeTick === null ? 'unknown' : 'known',
        source: actor.lifeTick === null ? 'unknown' : 'life',
        note: actor.lifeTick === null ? '生活拍未记录，不做推测填充。' : `life 第 ${actor.lifeTick} 拍`,
      }),
      visibility: Object.freeze({
        level: 'public',
        knowers: Object.freeze([]),
        knowersRecorded: false,
        observer,
        isAuthorView: isAuthorObserver(observer),
      }),
      scenes: enrichSceneRefs(actor.sceneId ? [actor.sceneId] : []),
      actors: Object.freeze([]),
      relations: actor.relations,
      tags: actor.tags,
      ref: actor.ref,
      provenance: Object.freeze({
        source: actor.provenance?.source || 'unknown',
        version: actor.provenance?.version ?? null,
        storyRev: snap.scope.storyRev || null,
        studioRev: snap.scope.studioRev,
        worldSimRev: snap.scope.worldSimRev,
      }),
      memories: Object.freeze(memories),
      causal: Object.freeze({
        status: causalLinks.length ? 'recorded' : 'none_visible_for_observer',
        incoming: Object.freeze([]),
        outgoing: Object.freeze([]),
        related: Object.freeze(causalLinks),
        note: causalLinks.length ? `关联可见因果边 ${causalLinks.length} 条` : '当前视角下无关联可见因果边。',
      }),
      actorTimelines: Object.freeze([Object.freeze({
        actorId: actor.id,
        name: actor.name,
        lifeTick: actor.lifeTick,
        sceneId: actor.sceneId || '',
        sceneName: actor.sceneName || '',
        eventCount: timeline.length,
        timeline: Object.freeze(timeline),
      })]),
      unknowns: allUnknowns,
      links: Object.freeze({
        returnTo: detailReturnTo,
        actorHref: buildAtlasHref('actor', { actorId: actor.id, returnTo: detailReturnTo }),
        storyHref: buildAtlasHref('story', { actorId: actor.id, sceneId: actor.sceneId || '', returnTo: detailReturnTo }),
        sceneHref: actor.sceneId ? buildAtlasHref('scene', { sceneId: actor.sceneId, returnTo: detailReturnTo }) : '',
        directorHref: buildAtlasHref('director', { actorId: actor.id, sceneId: actor.sceneId || '', returnTo: detailReturnTo }),
      }),
    });
  }

  // kind === 'scene'
  const scene = snap.scenes.find((s) => s.id === id || s.cardId === id);
  if (!scene) {
    return Object.freeze({
      ok: false,
      schema: TERRA_ATLAS_DETAIL_SCHEMA,
      baseSchema: TERRA_ATLAS_SCHEMA,
      moduleVersion: TERRA_ATLAS_MODULE_VERSION,
      code: 'DETAIL_NOT_FOUND',
      message: '当前作用域内未找到该地点。',
      status: 404,
      scope: snap.scope,
      requested: Object.freeze({ kind, id, observer }),
    });
  }
  const sceneEvents = snap.events
    .filter((e) => e.sceneIds.includes(scene.id))
    .map((e) => Object.freeze({
      id: e.id,
      rawId: e.rawId,
      sourceKind: e.sourceKind,
      label: e.label,
      tick: e.tick,
      timeSource: e.timeSource,
      timeStatus: e.timeStatus,
      visibility: e.visibility,
      provenance: e.provenance?.source || 'unknown',
    }));
  const detailReturnTo = buildScopedReturnTo({
    kind: 'scene',
    id: scene.id,
    sceneId: scene.id,
  });
  return Object.freeze({
    ok: true,
    schema: TERRA_ATLAS_DETAIL_SCHEMA,
    baseSchema: TERRA_ATLAS_SCHEMA,
    moduleVersion: TERRA_ATLAS_MODULE_VERSION,
    readOnly: true,
    scope: snap.scope,
    kind: 'scene',
    id: scene.id,
    rawId: scene.id,
    sourceKind: 'scene',
    title: scene.name,
    summary: scene.summary,
    time: Object.freeze({
      tick: null,
      status: 'not_applicable',
      source: 'scene',
      note: '场景卡无单一发生时刻；详见下方关联事件。',
    }),
    visibility: Object.freeze({
      level: 'public',
      knowers: Object.freeze([]),
      knowersRecorded: false,
      observer,
      isAuthorView: isAuthorObserver(observer),
    }),
    scenes: Object.freeze([]),
    actors: enrichActorRefs(scene.occupantIds),
    exits: scene.exits,
    ref: scene.ref,
    provenance: Object.freeze({
      source: scene.provenance?.source || 'unknown',
      version: scene.provenance?.version ?? null,
      storyRev: snap.scope.storyRev || null,
      studioRev: snap.scope.studioRev,
      worldSimRev: snap.scope.worldSimRev,
    }),
    events: Object.freeze(sceneEvents),
    causal: Object.freeze({
      status: 'not_tracked_for_source_kind',
      incoming: Object.freeze([]),
      outgoing: Object.freeze([]),
      note: '场景本身不维护因果边，请选择关联故事事实查看因果。',
    }),
    actorTimelines: Object.freeze([]),
    unknowns: buildDetailUnknowns(scene, 'scene'),
    links: Object.freeze({
      returnTo: detailReturnTo,
      sceneHref: buildAtlasHref('scene', { sceneId: scene.id, returnTo: detailReturnTo }),
      storyHref: buildAtlasHref('story', { sceneId: scene.id, returnTo: detailReturnTo }),
      actorHref: scene.occupantIds[0] ? buildAtlasHref('actor', { actorId: scene.occupantIds[0], returnTo: detailReturnTo }) : '',
      directorHref: buildAtlasHref('director', { sceneId: scene.id, returnTo: detailReturnTo }),
    }),
  });
}
