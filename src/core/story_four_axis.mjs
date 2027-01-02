// src/core/story_four_axis.mjs
// R15 Phase 2: Strict 4-axis story separation with independent KV storage,
// real @casl/ability ABAC filtering, and real @dagrejs/dagre graph layout.
// Reuses defaults from story_process.mjs and writes strictly via writeStreamKv.
// Line width <= 140; imports relative or node: only.

import { createHash } from 'node:crypto';
import { createStoryProcessState } from './story_process.mjs';
import { STREAM_WRITE_WHITELIST, writeStreamKv } from './three_stream_runtime.mjs';
import caslPkg from './vendor/casl-ability/dist/cjs/index.cjs';
import * as dagreNs from './vendor/dagrejs-dagre/dist/dagre.esm.js';

const { AbilityBuilder, createMongoAbility, subject } = caslPkg;

const dagre = dagreNs.default || dagreNs;
const { Graph: DagreGraph } = dagre.graphlib;

export const FOUR_AXIS_IDS = Object.freeze([
  'shot_order',
  'world_causality',
  'character_knowledge',
  'audience_view',
]);

export const AXIS_KV_KEYS = Object.freeze({
  shot_order: 'story_axis_shot_order_v1',
  world_causality: 'story_axis_world_causality_v1',
  character_knowledge: 'story_axis_character_knowledge_v1',
  audience_view: 'story_axis_audience_view_v1',
});

export const AXIS_SCHEMAS = Object.freeze({
  shot_order: 'p1.story_axis.shot_order.v1',
  world_causality: 'p1.story_axis.world_causality.v1',
  character_knowledge: 'p1.story_axis.character_knowledge.v1',
  audience_view: 'p1.story_axis.audience_view.v1',
});

const VALID_CMD_ID = /^[A-Za-z0-9_-]{1,96}$/;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const stableJson = (v) => JSON.stringify(v, (_, val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  return Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]));
});
const sha256 = (v) => createHash('sha256').update(stableJson(v)).digest('hex');

export function isValidAxisId(axis) {
  return FOUR_AXIS_IDS.includes(axis);
}

export function getAxisKvKey(axis) {
  return isValidAxisId(axis) ? AXIS_KV_KEYS[axis] : null;
}

function getKvFn(readerOrCtx) {
  if (typeof readerOrCtx === 'function') return readerOrCtx;
  if (typeof readerOrCtx?.getKv === 'function') return (k) => readerOrCtx.getKv(k);
  return () => null;
}

function axisContentHash(axisDoc) {
  if (!axisDoc || typeof axisDoc !== 'object') return sha256(null);
  const { hash: _h, ...rest } = axisDoc;
  return sha256(rest);
}

function stampAxis(axis, payload, { version = 1, receipts = {}, lastCommandId = null } = {}) {
  const base = {
    schema: AXIS_SCHEMAS[axis],
    axis,
    key: AXIS_KV_KEYS[axis],
    version,
    data: clone(payload),
    receipts: clone(receipts),
    lastCommandId,
  };
  return { ...base, hash: axisContentHash(base) };
}

function normalizeVisibility(raw) {
  if (raw?.visibility === 'private' || raw?.visibility === 'public') return raw.visibility;
  if (raw?.visibility === 'author' || raw?.visibility === 'restricted') return 'private';
  return raw?.public === false ? 'private' : 'public';
}

function buildDefaultAxisData(preset = 'windblume') {
  const sp = createStoryProcessState(preset);
  const fabula = Array.isArray(sp.fabula) ? sp.fabula : [];
  const facts = fabula.map((f, i) => ({
    id: String(f.id || `f${i + 1}`),
    tick: Number.isFinite(Number(f.tick)) ? Math.round(Number(f.tick)) : i,
    text: String(f.fact || f.id || ''),
    visibility: normalizeVisibility(f),
  }));
  const factIds = new Set(facts.map((f) => f.id));
  const shots = facts.map((f, i) => ({
    id: `shot_${f.id}`,
    factId: f.id,
    order: i,
    camera: i === 0 ? 'wide_establish' : (i === facts.length - 1 ? 'close_reveal' : 'medium_tension'),
    label: f.text.slice(0, 32),
  }));
  const links = [];
  if (factIds.has('f1') && factIds.has('f2')) {
    links.push({ id: 'cl_f1_f2', from: 'f1', to: 'f2', kind: 'enables', visibility: 'private' });
  }
  if (factIds.has('f1') && factIds.has('f3')) {
    links.push({ id: 'cl_f1_f3', from: 'f1', to: 'f3', kind: 'foreshadows', visibility: 'private' });
  }
  if (factIds.has('f2') && factIds.has('f3')) {
    links.push({ id: 'cl_f2_f3', from: 'f2', to: 'f3', kind: 'causes', visibility: 'public' });
  }
  const charIds = Object.keys(sp.characters || {});
  const beliefsByActor = {};
  for (const cid of charIds) {
    const ch = sp.characters[cid];
    beliefsByActor[cid] = {
      name: ch?.name || cid,
      knownFactIds: cid === 'venti' ? ['f1', 'f2', 'f3'] : (cid === 'jean' ? ['f1', 'f2'] : ['f2']),
      blindSpot: ch?.blindSpot || '',
      beliefs: Array.isArray(ch?.belief) ? [...ch.belief] : [],
    };
  }
  const privateFacts = facts.filter((f) => f.visibility === 'private').map((f) => f.id);
  return {
    shot_order: {
      syuzhetMode: sp.syuzhetMode || 'dramatic_irony',
      order: shots.map((s) => s.id),
      shots,
    },
    world_causality: {
      facts,
      links,
    },
    character_knowledge: {
      actors: beliefsByActor,
      disclosures: [
        { id: 'disc_1', factId: 'f1', from: 'venti', to: 'jean', disclosed: false, visibility: 'private' },
        { id: 'disc_2', factId: 'f3', from: 'venti', to: 'diluc', disclosed: false, visibility: 'private' },
        { id: 'disc_3', factId: 'f2', from: 'jean', to: 'flora', disclosed: true, visibility: 'public' },
      ],
    },
    audience_view: {
      defaultViewer: 'player',
      availableViewers: ['author', 'gm', 'player', ...charIds],
      spoilerPolicy: 'hide_private_until_disclosed',
      privateFactIds: privateFacts,
      notes: 'Computed dynamically per viewer via @casl/ability; never merges raw axis payloads.',
    },
  };
}

export function createDefaultAxisDoc(axis, preset = 'windblume') {
  if (!isValidAxisId(axis)) throw new Error(`INVALID_AXIS:${axis}`);
  const defaults = buildDefaultAxisData(preset);
  return stampAxis(axis, defaults[axis], { version: 0, receipts: {}, lastCommandId: null });
}

export function resolveSingleAxis(reader, axis, preset = 'windblume') {
  if (!isValidAxisId(axis)) throw new Error(`INVALID_AXIS:${axis}`);
  const getKv = getKvFn(reader);
  const key = AXIS_KV_KEYS[axis];
  const saved = getKv(key);
  if (!saved || typeof saved !== 'object' || saved.axis !== axis || !saved.data) {
    return createDefaultAxisDoc(axis, preset);
  }
  const normalized = {
    schema: AXIS_SCHEMAS[axis],
    axis,
    key,
    version: Number.isInteger(saved.version) ? saved.version : 0,
    data: clone(saved.data),
    receipts: saved.receipts && typeof saved.receipts === 'object' ? clone(saved.receipts) : {},
    lastCommandId: typeof saved.lastCommandId === 'string' ? saved.lastCommandId : null,
  };
  return { ...normalized, hash: axisContentHash(normalized) };
}

export function resolveFourAxisState(reader, preset = 'windblume') {
  const axes = {};
  for (const axis of FOUR_AXIS_IDS) {
    axes[axis] = resolveSingleAxis(reader, axis, preset);
  }
  return axes;
}

// Pure plan builder for updating exactly ONE axis (never touches other axes).
export function planAxisUpdate(stateOrAxisDoc, { axis, patch } = {}) {
  if (!isValidAxisId(axis)) return { ok: false, code: 'INVALID_AXIS', axis };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'INVALID_PATCH', axis };
  }
  const current = stateOrAxisDoc?.axis === axis
    ? stateOrAxisDoc
    : (stateOrAxisDoc?.[axis]?.axis === axis ? stateOrAxisDoc[axis] : createDefaultAxisDoc(axis));
  const nextData = applyAxisPatchData(axis, current.data, patch);
  if (!nextData.ok) return nextData;
  const body = {
    schema: 'p1.story_axis_plan.v1',
    axis,
    key: AXIS_KV_KEYS[axis],
    baseVersion: current.version,
    baseHash: current.hash,
    nextData: nextData.data,
  };
  const planId = sha256(body);
  return {
    ok: true,
    planId,
    axis,
    key: AXIS_KV_KEYS[axis],
    changed: sha256(current.data) !== sha256(nextData.data),
    plan: { ...body, planId },
  };
}

function applyAxisPatchData(axis, prevData, patch) {
  const data = clone(prevData);
  if (axis === 'shot_order') {
    if (patch.syuzhetMode) data.syuzhetMode = String(patch.syuzhetMode);
    if (Array.isArray(patch.shots)) {
      data.shots = patch.shots.map((s, i) => ({
        id: String(s.id || `shot_${i + 1}`),
        factId: String(s.factId || ''),
        order: Number.isFinite(Number(s.order)) ? Math.round(Number(s.order)) : i,
        camera: String(s.camera || 'medium'),
        label: String(s.label || s.id || ''),
      }));
      data.order = data.shots.map((s) => s.id);
    }
    if (Array.isArray(patch.order)) {
      data.order = patch.order.map((id) => String(id));
      const idxMap = new Map(data.order.map((id, i) => [id, i]));
      if (Array.isArray(data.shots)) {
        data.shots = [...data.shots]
          .map((s) => (idxMap.has(s.id) ? { ...s, order: idxMap.get(s.id) } : s))
          .sort((a, b) => a.order - b.order);
      }
    }
    return { ok: true, data };
  }
  if (axis === 'world_causality') {
    if (Array.isArray(patch.facts)) data.facts = clone(patch.facts);
    if (patch.addFact && patch.addFact.id) {
      const f = clone(patch.addFact);
      f.visibility = normalizeVisibility(f);
      data.facts = [...(data.facts || []).filter((x) => x.id !== f.id), f];
    }
    if (patch.removeFactId) {
      data.facts = (data.facts || []).filter((x) => x.id !== patch.removeFactId);
      data.links = (data.links || []).filter((l) => l.from !== patch.removeFactId && l.to !== patch.removeFactId);
    }
    if (Array.isArray(patch.links)) data.links = clone(patch.links);
    if (patch.addLink && patch.addLink.from && patch.addLink.to) {
      const l = {
        id: String(patch.addLink.id || `cl_${patch.addLink.from}_${patch.addLink.to}`),
        from: String(patch.addLink.from),
        to: String(patch.addLink.to),
        kind: String(patch.addLink.kind || 'causes'),
        visibility: normalizeVisibility(patch.addLink),
      };
      data.links = [...(data.links || []).filter((x) => x.id !== l.id), l];
    }
    if (patch.removeLinkId) {
      data.links = (data.links || []).filter((x) => x.id !== patch.removeLinkId);
    }
    return { ok: true, data };
  }
  if (axis === 'character_knowledge') {
    if (patch.actors && typeof patch.actors === 'object') data.actors = clone(patch.actors);
    if (patch.setActorKnowledge?.actorId) {
      const aid = String(patch.setActorKnowledge.actorId);
      const cur = data.actors?.[aid] || { name: aid, knownFactIds: [], blindSpot: '', beliefs: [] };
      data.actors = {
        ...(data.actors || {}),
        [aid]: {
          ...cur,
          ...(Array.isArray(patch.setActorKnowledge.knownFactIds)
            ? { knownFactIds: [...new Set(patch.setActorKnowledge.knownFactIds.map(String))] }
            : {}),
          ...(patch.setActorKnowledge.blindSpot !== undefined ? { blindSpot: String(patch.setActorKnowledge.blindSpot) } : {}),
          ...(Array.isArray(patch.setActorKnowledge.beliefs) ? { beliefs: patch.setActorKnowledge.beliefs.map(String) } : {}),
        },
      };
    }
    if (Array.isArray(patch.disclosures)) data.disclosures = clone(patch.disclosures);
    if (patch.addDisclosure?.id) {
      const d = clone(patch.addDisclosure);
      data.disclosures = [...(data.disclosures || []).filter((x) => x.id !== d.id), d];
    }
    return { ok: true, data };
  }
  if (axis === 'audience_view') {
    if (patch.defaultViewer) data.defaultViewer = String(patch.defaultViewer);
    if (patch.spoilerPolicy) data.spoilerPolicy = String(patch.spoilerPolicy);
    if (Array.isArray(patch.availableViewers)) data.availableViewers = [...new Set(patch.availableViewers.map(String))];
    if (typeof patch.notes === 'string') data.notes = patch.notes;
    return { ok: true, data };
  }
  return { ok: false, code: 'UNSUPPORTED_AXIS', axis };
}

// Idempotent write strictly routed through writeStreamKv(ctx, 'story', axisKey, nextDoc).
export function applyAxisUpdate(ctx, planOrWrapper, opts = {}) {
  const plan = planOrWrapper?.plan || planOrWrapper;
  if (!plan?.planId || !isValidAxisId(plan.axis)) {
    return { ok: false, code: 'INVALID_PLAN' };
  }
  const axis = plan.axis;
  const key = AXIS_KV_KEYS[axis];
  const commandId = String(opts.commandId || planOrWrapper?.commandId || plan.commandId || `axis_${plan.planId.slice(0, 16)}`);
  if (!VALID_CMD_ID.test(commandId)) {
    return { ok: false, code: 'INVALID_COMMAND_ID', commandId };
  }
  const cur = resolveSingleAxis(ctx, axis);
  const prior = cur.receipts[commandId];
  if (prior) {
    if (prior.planId === plan.planId) {
      return { ok: true, replayed: true, axis, key, receipt: clone(prior), doc: cur };
    }
    return { ok: false, code: 'COMMAND_CONFLICT', commandId, axis, key };
  }
  if (typeof plan.baseVersion === 'number' && plan.baseVersion !== cur.version) {
    return { ok: false, code: 'VERSION_CONFLICT', axis, key, expected: plan.baseVersion, actual: cur.version };
  }
  const nextVersion = cur.version + 1;
  const preliminary = stampAxis(axis, plan.nextData, {
    version: nextVersion,
    receipts: cur.receipts,
    lastCommandId: commandId,
  });
  const receipt = {
    schema: 'p1.story_axis_receipt.v1',
    commandId,
    planId: plan.planId,
    axis,
    key,
    version: nextVersion,
    prevHash: cur.hash,
    nextHash: preliminary.hash,
    stream: 'story',
    committed: true,
  };
  const nextDoc = stampAxis(axis, plan.nextData, {
    version: nextVersion,
    receipts: { ...cur.receipts, [commandId]: receipt },
    lastCommandId: commandId,
  });
  const writeRes = writeStreamKv(ctx, 'story', key, nextDoc);
  if (!writeRes.ok) return writeRes;
  return { ok: true, replayed: false, axis, key, receipt, doc: nextDoc };
}

// ---------- ABAC Viewer Filtering via real @casl/ability@7.1.4 ----------

export function buildViewerAbility(viewer = 'player', { knownFactIds = [], role = '' } = {}) {
  const normViewer = String(viewer || 'player').trim().toLowerCase() || 'player';
  const effectiveRole = role
    ? String(role).trim().toLowerCase()
    : (normViewer === 'author' || normViewer === 'gm'
      ? normViewer
      : (normViewer === 'player' || normViewer === 'public' ? 'player' : 'character'));
  const { can, cannot, build } = new AbilityBuilder(createMongoAbility);
  if (effectiveRole === 'author' || effectiveRole === 'gm') {
    can('read', 'Fact');
    can('read', 'CausalLink');
    can('read', 'Disclosure');
    can('read', 'ActorKnowledge');
  } else if (effectiveRole === 'player') {
    can('read', 'Fact', { visibility: 'public' });
    can('read', 'CausalLink', { visibility: 'public' });
    can('read', 'Disclosure', { disclosed: true, visibility: 'public' });
    cannot('read', 'Fact', { visibility: 'private' });
    cannot('read', 'CausalLink', { visibility: 'private' });
    cannot('read', 'Disclosure', { disclosed: false });
    can('read', 'ActorKnowledge', { visibility: 'public' });
  } else {
    can('read', 'Fact', { visibility: 'public' });
    if (Array.isArray(knownFactIds) && knownFactIds.length > 0) {
      can('read', 'Fact', { id: { $in: knownFactIds } });
    }
    can('read', 'CausalLink', { visibility: 'public' });
    can('read', 'Disclosure', { disclosed: true });
    can('read', 'Disclosure', { to: normViewer, disclosed: true });
    cannot('read', 'Disclosure', { disclosed: false });
    can('read', 'ActorKnowledge', { actorId: normViewer });
    can('read', 'ActorKnowledge', { visibility: 'public' });
  }
  const ability = build();
  return { viewer: normViewer, role: effectiveRole, engine: '@casl/ability@7.1.4', ability };
}

export function filterFactsWithAbility(facts, ability) {
  const allowed = [];
  const deniedIds = [];
  for (const fact of facts || []) {
    const rec = subject('Fact', {
      id: fact.id,
      visibility: normalizeVisibility(fact),
      tick: fact.tick,
      text: fact.text,
    });
    if (ability.can('read', rec)) allowed.push(clone(fact));
    else deniedIds.push(fact.id);
  }
  return { allowed, deniedIds };
}

export function filterLinksWithAbility(links, allowedFactIds, ability) {
  const allowedSet = new Set(allowedFactIds);
  const allowed = [];
  const deniedIds = [];
  for (const link of links || []) {
    const rec = subject('CausalLink', {
      id: link.id,
      from: link.from,
      to: link.to,
      visibility: normalizeVisibility(link),
    });
    if (allowedSet.has(link.from) && allowedSet.has(link.to) && ability.can('read', rec)) {
      allowed.push(clone(link));
    } else {
      deniedIds.push(link.id);
    }
  }
  return { allowed, deniedIds };
}

export function filterDisclosuresWithAbility(disclosures, ability) {
  const allowed = [];
  const deniedIds = [];
  for (const d of disclosures || []) {
    const rec = subject('Disclosure', {
      id: d.id,
      factId: d.factId,
      from: d.from,
      to: d.to,
      disclosed: d.disclosed === true,
      visibility: normalizeVisibility(d),
    });
    if (ability.can('read', rec)) allowed.push(clone(d));
    else deniedIds.push(d.id);
  }
  return { allowed, deniedIds };
}

// ---------- Graph Layout via real @dagrejs/dagre@3.1.5 ----------

export function computeDagreLayout({ nodes = [], edges = [], rankdir = 'LR', nodesep = 40, ranksep = 60 } = {}) {
  const g = new DagreGraph({ directed: true });
  g.setGraph({ rankdir, nodesep, ranksep });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) {
    g.setNode(String(n.id), {
      label: String(n.label || n.id),
      width: Number.isFinite(Number(n.width)) ? Number(n.width) : 140,
      height: Number.isFinite(Number(n.height)) ? Number(n.height) : 48,
      meta: n.meta || null,
    });
  }
  const nodeIds = new Set(nodes.map((n) => String(n.id)));
  for (const e of edges) {
    const from = String(e.from);
    const to = String(e.to);
    if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) continue;
    g.setEdge(from, to, { label: String(e.label || e.kind || '') });
  }
  dagre.layout(g);
  const layoutNodes = g.nodes().map((id) => {
    const nd = g.node(id);
    return {
      id,
      label: nd.label,
      x: Math.round(nd.x * 100) / 100,
      y: Math.round(nd.y * 100) / 100,
      width: nd.width,
      height: nd.height,
      rank: Number.isFinite(nd.rank) ? nd.rank : null,
    };
  });
  const layoutEdges = g.edges().map((e) => {
    const ed = g.edge(e);
    return {
      from: e.v,
      to: e.w,
      label: ed?.label || '',
      points: Array.isArray(ed?.points)
        ? ed.points.map((p) => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 }))
        : [],
    };
  });
  const graphMeta = g.graph() || {};
  return {
    engine: '@dagrejs/dagre@3.1.5',
    dagreVersion: dagre.version || '3.1.5',
    rankdir,
    width: Math.round((graphMeta.width || 0) * 100) / 100,
    height: Math.round((graphMeta.height || 0) * 100) / 100,
    nodes: layoutNodes,
    edges: layoutEdges,
  };
}

// Project ONLY the requested single axis with ABAC filtering & Dagre layout.
export function projectAxisView(reader, axis, { viewer = 'player' } = {}) {
  if (!isValidAxisId(axis)) return { ok: false, code: 'INVALID_AXIS', axis };
  const normViewer = String(viewer || 'player').trim().toLowerCase() || 'player';
  const doc = resolveSingleAxis(reader, axis);
  const knowledgeDoc = axis === 'character_knowledge' ? doc : resolveSingleAxis(reader, 'character_knowledge');
  const actorKnown = knowledgeDoc.data?.actors?.[normViewer]?.knownFactIds || [];
  const { role, engine: abacEngine, ability } = buildViewerAbility(normViewer, { knownFactIds: actorKnown });

  const meta = {
    axis,
    key: doc.key,
    schema: doc.schema,
    version: doc.version,
    hash: doc.hash,
    viewer: normViewer,
    role,
    abacEngine,
    whitelisted: STREAM_WRITE_WHITELIST.story.includes(doc.key),
  };

  if (axis === 'shot_order') {
    const shots = Array.isArray(doc.data.shots) ? doc.data.shots : [];
    const byId = new Map(shots.map((s) => [s.id, s]));
    const orderedIds = Array.isArray(doc.data.order) && doc.data.order.length ? doc.data.order : shots.map((s) => s.id);
    const orderedShots = orderedIds.map((id, i) => {
      const s = byId.get(id);
      return s ? { ...s, order: i } : null;
    }).filter(Boolean);
    const nodes = orderedShots.map((s) => ({ id: s.id, label: s.label || s.id, width: 150, height: 48 }));
    const edges = [];
    for (let i = 0; i < orderedShots.length - 1; i += 1) {
      edges.push({ from: orderedShots[i].id, to: orderedShots[i + 1].id, label: 'next' });
    }
    return {
      ok: true,
      ...meta,
      shot_order: {
        syuzhetMode: doc.data.syuzhetMode,
        order: orderedShots.map((s) => s.id),
        shots: orderedShots,
      },
      layout: computeDagreLayout({ nodes, edges, rankdir: 'LR' }),
    };
  }

  if (axis === 'world_causality') {
    const factRes = filterFactsWithAbility(doc.data.facts || [], ability);
    const linkRes = filterLinksWithAbility(doc.data.links || [], factRes.allowed.map((f) => f.id), ability);
    const nodes = factRes.allowed.map((f) => ({ id: f.id, label: f.text.slice(0, 26) || f.id, width: 160, height: 52 }));
    const edges = linkRes.allowed.map((l) => ({ from: l.from, to: l.to, label: l.kind }));
    return {
      ok: true,
      ...meta,
      world_causality: {
        facts: factRes.allowed,
        links: linkRes.allowed,
        hiddenFactCount: factRes.deniedIds.length,
        hiddenLinkCount: linkRes.deniedIds.length,
      },
      layout: computeDagreLayout({ nodes, edges, rankdir: 'TB' }),
    };
  }

  if (axis === 'character_knowledge') {
    const actorsOut = {};
    const nodes = [];
    const edges = [];
    const rawActors = doc.data.actors || {};
    for (const [aid, info] of Object.entries(rawActors)) {
      const rec = subject('ActorKnowledge', {
        actorId: aid,
        visibility: role === 'author' || role === 'gm' || aid === normViewer ? 'public' : 'private',
      });
      if (!ability.can('read', rec)) continue;
      actorsOut[aid] = {
        name: info.name || aid,
        knownFactIds: clone(info.knownFactIds || []),
        blindSpot: info.blindSpot || '',
        beliefs: clone(info.beliefs || []),
      };
      nodes.push({ id: `actor_${aid}`, label: info.name || aid, width: 120, height: 44 });
      for (const fid of info.knownFactIds || []) {
        if (!nodes.some((n) => n.id === `fact_${fid}`)) {
          nodes.push({ id: `fact_${fid}`, label: fid, width: 96, height: 40 });
        }
        edges.push({ from: `actor_${aid}`, to: `fact_${fid}`, label: 'knows' });
      }
    }
    const discRes = filterDisclosuresWithAbility(doc.data.disclosures || [], ability);
    return {
      ok: true,
      ...meta,
      character_knowledge: {
        actors: actorsOut,
        disclosures: discRes.allowed,
        hiddenDisclosureCount: discRes.deniedIds.length,
      },
      layout: computeDagreLayout({ nodes, edges, rankdir: 'LR' }),
    };
  }

  // audience_view: strictly filtered ABAC visibility projection for the requested viewer
  const causalityDoc = resolveSingleAxis(reader, 'world_causality');
  const factRes = filterFactsWithAbility(causalityDoc.data.facts || [], ability);
  const discRes = filterDisclosuresWithAbility(knowledgeDoc.data.disclosures || [], ability);
  const visibleFactIds = factRes.allowed.map((f) => f.id);
  const nodes = factRes.allowed.map((f) => ({ id: f.id, label: f.text.slice(0, 26) || f.id, width: 150, height: 48 }));
  const edges = discRes.allowed
    .filter((d) => visibleFactIds.includes(d.factId))
    .map((d) => ({ from: d.from, to: d.to, label: d.factId }));
  for (const d of discRes.allowed) {
    if (!nodes.some((n) => n.id === d.from)) nodes.push({ id: d.from, label: d.from, width: 100, height: 40 });
    if (!nodes.some((n) => n.id === d.to)) nodes.push({ id: d.to, label: d.to, width: 100, height: 40 });
  }
  return {
    ok: true,
    ...meta,
    audience_view: {
      viewer: normViewer,
      role,
      spoilerPolicy: doc.data.spoilerPolicy || 'hide_private_until_disclosed',
      availableViewers: clone(doc.data.availableViewers || ['author', 'gm', 'player']),
      visibleFactIds,
      visibleFacts: factRes.allowed,
      hiddenFactCount: factRes.deniedIds.length,
      visibleDisclosures: discRes.allowed,
      hiddenDisclosureCount: discRes.deniedIds.length,
      abacSample: {
        canReadPublicFact: ability.can('read', subject('Fact', { id: '__pub__', visibility: 'public' })),
        canReadPrivateFact: ability.can('read', subject('Fact', { id: '__priv__', visibility: 'private' })),
        canReadUndisclosed: ability.can('read', subject('Disclosure', { disclosed: false, visibility: 'private' })),
      },
    },
    layout: computeDagreLayout({ nodes, edges, rankdir: 'LR' }),
  };
}

export function getFourAxisMeta(reader) {
  const axes = {};
  for (const axis of FOUR_AXIS_IDS) {
    const doc = resolveSingleAxis(reader, axis);
    axes[axis] = {
      axis,
      key: doc.key,
      schema: doc.schema,
      version: doc.version,
      hash: doc.hash,
      lastCommandId: doc.lastCommandId,
      whitelisted: STREAM_WRITE_WHITELIST.story.includes(doc.key),
    };
  }
  return {
    ok: true,
    stream: 'story',
    storyWhitelist: [...STREAM_WRITE_WHITELIST.story],
    engines: {
      abac: '@casl/ability@7.1.4',
      layout: '@dagrejs/dagre@3.1.5',
    },
    axes,
  };
}
