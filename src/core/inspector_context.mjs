// Pure read-only unified context inspector resolver.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Never mutates input state, never writes KV, never leaks another subject's data.

import { resolveModeContext, MODE_LAYERS } from './mode_composition.mjs';
import { resolveAssetCoordinates, USAGE_CATALOG } from './asset_classifier.mjs';
import { timeSlots } from './subject_index.mjs';

export const INSPECTOR_SOURCES = Object.freeze(['starmap', 'subject', 'asset', 'track', 'asset_import_entry']);
export const INSPECTOR_SOURCE_SET = new Set(INSPECTOR_SOURCES);
export const INSPECTOR_SCHEMA = 'p1.inspector_context.v1';

export const INSPECTOR_SECTION_DEFS = Object.freeze([
  { id: 'params', label: '参数' },
  { id: 'assets', label: '素材' },
  { id: 'memory', label: '记忆' },
  { id: 'relation', label: '关系' },
  { id: 'timeline', label: '时间线' },
  { id: 'stage', label: '演出' },
]);

export const INSPECTOR_ERROR_CODES = Object.freeze({
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_INPUT: 'INVALID_INSPECTOR_INPUT',
  SUBJECT_NOT_FOUND: 'SUBJECT_NOT_FOUND',
});

const TIME_SLOT_SET = new Set(timeSlots);
const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toStr = (v) => (typeof v === 'string' ? v.trim() : '');
const copyJson = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

function copyReturnContext(ctx) {
  const returnTo = typeof ctx.returnTo === 'string' ? ctx.returnTo : null;
  const focus = ctx.focus === undefined ? null : copyJson(ctx.focus);
  const playhead = ctx.playhead === undefined ? null : copyJson(ctx.playhead);
  return { returnTo, focus, playhead };
}

function emptyResult(source, ret, reason) {
  return {
    ok: true,
    schema: INSPECTOR_SCHEMA,
    open: false,
    empty: true,
    source,
    subject: null,
    sections: [],
    missing: [],
    reason,
    returnTo: ret.returnTo,
    focus: ret.focus,
    playhead: ret.playhead,
  };
}

function findSubject(state, subjectId, subjectKind) {
  if (!subjectId || !isPlain(state)) return null;
  const actors = isPlain(state.actors) ? state.actors : {};
  const scenes = isPlain(state.scenes) ? state.scenes : {};
  const wantKind = toStr(subjectKind);
  if (wantKind === 'actor') {
    const a = Object.hasOwn(actors, subjectId) ? actors[subjectId] : null;
    return isPlain(a) ? { kind: 'actor', id: subjectId, card: a } : null;
  }
  if (wantKind === 'scene') {
    const s = Object.hasOwn(scenes, subjectId) ? scenes[subjectId] : null;
    return isPlain(s) ? { kind: 'scene', id: subjectId, card: s } : null;
  }
  if (wantKind) return null;
  if (Object.hasOwn(actors, subjectId) && isPlain(actors[subjectId])) {
    return { kind: 'actor', id: subjectId, card: actors[subjectId] };
  }
  if (Object.hasOwn(scenes, subjectId) && isPlain(scenes[subjectId])) {
    return { kind: 'scene', id: subjectId, card: scenes[subjectId] };
  }
  return null;
}

function buildParamsItems(subject) {
  const { kind, id, card } = subject;
  const items = [];
  if (card.archetype) items.push({ key: 'archetype', label: '定位', value: String(card.archetype), subjectId: id });
  if (card.defense) items.push({ key: 'defense', label: '防卫', value: String(card.defense), subjectId: id });
  if (card.visibility) items.push({ key: 'visibility', label: '可见性', value: String(card.visibility), subjectId: id });
  const stocks = isPlain(card.dynamics?.stocks) ? card.dynamics.stocks : {};
  const prefix = `${id}.`;
  for (const [k, s] of Object.entries(stocks).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (k.includes('.') && !k.startsWith(prefix)) continue;
    const shortKey = k.startsWith(prefix) ? k.slice(prefix.length) : k;
    const val = isPlain(s) ? (s.value ?? null) : s;
    const label = isPlain(s) && s.label ? String(s.label) : shortKey;
    items.push({ key: shortKey, label, value: copyJson(val), subjectId: id });
  }
  if (isPlain(card.switches)) {
    for (const [k, v] of Object.entries(card.switches).sort((a, b) => a[0].localeCompare(b[0]))) {
      items.push({ key: `switch:${k}`, label: k, value: Boolean(v), subjectId: id });
    }
  }
  if (kind === 'scene' && Array.isArray(card.occupants)) {
    items.push({ key: 'occupants', label: '在场', value: copyJson(card.occupants), subjectId: id });
  }
  return items;
}

function buildAssetItems(state, subjectId) {
  const res = resolveAssetCoordinates(state, { subjectId, includeReview: true });
  if (!res.ok) return [];
  return res.matched
    .filter((entry) => entry && entry.subject?.id === subjectId)
    .map((entry) => ({
      assetId: entry.assetId,
      subjectId,
      layer: entry.layer,
      usage: entry.usage,
      usageLabel: USAGE_CATALOG[entry.usage] || entry.usage,
      time: {
        slot: TIME_SLOT_SET.has(entry.time?.slot) ? entry.time.slot : 'default',
        from: entry.time?.from ?? null,
        to: entry.time?.to ?? null,
      },
      url: entry.url || '',
      filename: entry.filename || '',
      needsReview: Boolean(entry.needsReview),
    }));
}

function buildMemoryItems(subject, modeLayers) {
  const { id, card } = subject;
  const items = [];
  if (Array.isArray(card.memories)) {
    for (let i = 0; i < card.memories.length; i += 1) {
      const m = card.memories[i];
      items.push({
        kind: 'memory',
        index: i,
        subjectId: id,
        value: copyJson(m),
      });
    }
  }
  if (Array.isArray(card.traces)) {
    for (let i = 0; i < card.traces.length; i += 1) {
      items.push({
        kind: 'trace',
        index: i,
        subjectId: id,
        value: copyJson(card.traces[i]),
      });
    }
  }
  for (const ml of modeLayers) {
    if (ml.layer === 'memory') {
      items.push({ kind: 'mode_layer', subjectId: id, layer: ml.layer, ref: ml.ref, usage: ml.usage, time: copyJson(ml.time) });
    }
  }
  return items;
}

function buildRelationItems(subject, modeLayers) {
  const { id, card } = subject;
  const items = [];
  if (isPlain(card.relations)) {
    for (const [targetId, rel] of Object.entries(card.relations).sort((a, b) => a[0].localeCompare(b[0]))) {
      items.push({ kind: 'relation', subjectId: id, targetId, value: copyJson(rel) });
    }
  }
  if (Array.isArray(card.exits)) {
    for (const ex of card.exits) {
      items.push({ kind: 'exit', subjectId: id, value: copyJson(ex) });
    }
  }
  for (const ml of modeLayers) {
    if (ml.layer === 'relation') {
      items.push({ kind: 'mode_layer', subjectId: id, layer: ml.layer, ref: ml.ref, usage: ml.usage, time: copyJson(ml.time) });
    }
  }
  return items;
}

function collectStrictSubjectModeLayers(state, subjectId) {
  const out = [];
  const modes = isPlain(state?.modes) ? state.modes : {};
  const resolved = resolveModeContext({ modes }, { subjectId });
  if (!resolved.ok) return out;
  const allowedPath = new Set(resolved.path || []);
  for (const modeId of allowedPath) {
    const mode = modes[modeId];
    if (!isPlain(mode) || mode.enabled === false || !Array.isArray(mode.layers)) continue;
    for (const layer of mode.layers) {
      if (!isPlain(layer)) continue;
      // Strict isolation: only layers explicitly tagged with this exact subjectId.
      if (layer.subjectId !== subjectId) continue;
      if (!MODE_LAYERS.includes(layer.layer)) continue;
      out.push({
        modeId,
        layer: layer.layer,
        subjectId,
        ref: typeof layer.ref === 'string' ? layer.ref : '',
        usage: typeof layer.usage === 'string' ? layer.usage : 'default',
        time: isPlain(layer.time) ? {
          ...(typeof layer.time.slot === 'string' && TIME_SLOT_SET.has(layer.time.slot) ? { slot: layer.time.slot } : {}),
          from: layer.time.from ?? null,
          to: layer.time.to ?? null,
        } : { from: null, to: null },
      });
    }
  }
  return out;
}

function buildModeSectionItems(subjectId, modeLayers, targetLayer) {
  return modeLayers
    .filter((ml) => ml.layer === targetLayer)
    .map((ml) => ({
      kind: 'mode_layer',
      modeId: ml.modeId,
      layer: ml.layer,
      subjectId,
      ref: ml.ref,
      usage: ml.usage,
      usageLabel: USAGE_CATALOG[ml.usage] || ml.usage,
      time: copyJson(ml.time),
    }));
}

function findImportEntry(state, entryId) {
  if (!entryId || !isPlain(state?.assetCoordinates)) return null;
  const rec = Object.hasOwn(state.assetCoordinates, entryId) ? state.assetCoordinates[entryId] : null;
  if (!isPlain(rec)) return null;
  return rec;
}

function resolveImportEntryInspector(rec, entryId, source, ret) {
  const pending = isPlain(rec.pendingClaim) && rec.pendingClaim.status === '待认领';
  const title = toStr(rec.title) || toStr(rec.filename) || entryId;
  const subjectName = rec.subject?.name || (pending ? `${rec.pendingClaim.name}（待认领）` : '未绑定主体');
  const sections = [
    {
      id: 'params',
      label: '参数',
      items: [
        { key: 'entryId', label: '条目ID', value: entryId, subjectId: rec.subject?.id || entryId },
        { key: 'layer', label: '层级', value: rec.layer || 'asset', subjectId: rec.subject?.id || entryId },
        { key: 'usage', label: '用途', value: USAGE_CATALOG[rec.usage] || rec.usage || 'default', subjectId: rec.subject?.id || entryId },
        { key: 'pendingClaim', label: '认领状态', value: pending ? '待认领' : '已关联', subjectId: rec.subject?.id || entryId },
      ],
    },
    {
      id: 'assets',
      label: '素材',
      items: [{
        assetId: entryId,
        subjectId: rec.subject?.id || '',
        layer: rec.layer || 'asset',
        usage: rec.usage || 'default',
        usageLabel: USAGE_CATALOG[rec.usage] || rec.usage || 'default',
        time: isPlain(rec.time) ? copyJson(rec.time) : { slot: 'default', from: null, to: null },
        url: rec.url || '',
        filename: rec.filename || '',
        needsReview: Boolean(rec.needsReview),
      }],
    },
  ];
  const missing = ['memory', 'relation', 'timeline', 'stage'];
  for (const id of missing) {
    const def = INSPECTOR_SECTION_DEFS.find((d) => d.id === id);
    sections.push({ id, label: def ? def.label : id, items: [] });
  }
  return {
    ok: true,
    schema: INSPECTOR_SCHEMA,
    open: true,
    empty: false,
    source,
    subject: {
      kind: pending ? 'pending_claim' : (rec.subject?.kind || 'asset_import_entry'),
      id: rec.subject?.id || entryId,
      name: pending ? subjectName : title,
    },
    entry: {
      entryId,
      title,
      url: rec.url || '',
      filename: rec.filename || '',
      layer: rec.layer || 'asset',
      usage: rec.usage || 'default',
      pending_claim: pending,
      pendingClaim: pending ? copyJson(rec.pendingClaim) : null,
      sourceRef: rec.url || rec.filename || entryId,
    },
    sections,
    missing,
    reason: null,
    returnTo: ret.returnTo,
    focus: ret.focus,
    playhead: ret.playhead,
  };
}

export function resolveInspector(context = {}) {
  if (!isPlain(context)) {
    return {
      ok: false,
      code: INSPECTOR_ERROR_CODES.INVALID_INPUT,
      reason: 'context_must_be_object',
    };
  }
  const source = toStr(context.source);
  if (!INSPECTOR_SOURCE_SET.has(source)) {
    return {
      ok: false,
      code: INSPECTOR_ERROR_CODES.INVALID_SOURCE,
      source: source || null,
      allowedSources: [...INSPECTOR_SOURCES],
    };
  }
  const ret = copyReturnContext(context);
  const subjectId = toStr(context.subjectId);
  const subjectKind = toStr(context.subjectKind);
  if (source === 'asset_import_entry' || subjectKind === 'asset_import_entry') {
    const entryRec = findImportEntry(context.state, subjectId);
    if (!entryRec) {
      return emptyResult(source, ret, INSPECTOR_ERROR_CODES.SUBJECT_NOT_FOUND);
    }
    return resolveImportEntryInspector(entryRec, subjectId, source, ret);
  }
  if (!subjectId) {
    return emptyResult(source, ret, INSPECTOR_ERROR_CODES.SUBJECT_NOT_FOUND);
  }
  const found = findSubject(context.state, subjectId, subjectKind);
  if (!found) {
    return emptyResult(source, ret, INSPECTOR_ERROR_CODES.SUBJECT_NOT_FOUND);
  }
  const modeLayers = collectStrictSubjectModeLayers(context.state, found.id);
  const sectionData = {
    params: buildParamsItems(found),
    assets: buildAssetItems(context.state, found.id),
    memory: buildMemoryItems(found, modeLayers),
    relation: buildRelationItems(found, modeLayers),
    timeline: buildModeSectionItems(found.id, modeLayers, 'timeline'),
    stage: buildModeSectionItems(found.id, modeLayers, 'stage'),
  };
  const sections = [];
  const missing = [];
  for (const def of INSPECTOR_SECTION_DEFS) {
    const items = sectionData[def.id] || [];
    if (items.length === 0) missing.push(def.id);
    sections.push({ id: def.id, label: def.label, items });
  }
  return {
    ok: true,
    schema: INSPECTOR_SCHEMA,
    open: true,
    empty: false,
    source,
    subject: {
      kind: found.kind,
      id: found.id,
      name: typeof found.card.name === 'string' && found.card.name.trim() ? found.card.name.trim() : found.id,
    },
    sections,
    missing,
    reason: null,
    returnTo: ret.returnTo,
    focus: ret.focus,
    playhead: ret.playhead,
  };
}

function summarizeItem(item) {
  if (!isPlain(item)) return String(item ?? '');
  if (typeof item.label === 'string' && item.value !== undefined) {
    const v = typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
    return `${item.label}: ${v}`;
  }
  if (item.assetId) {
    const slot = item.time?.slot ? ` · ${item.time.slot}` : '';
    return `${item.filename || item.assetId} (${item.usageLabel || item.usage}${slot})`;
  }
  if (item.kind === 'mode_layer') {
    return `${item.modeId ? `${item.modeId} / ` : ''}${item.ref || item.layer}`;
  }
  if (item.kind === 'relation') {
    const v = typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
    return `${item.targetId}: ${v}`;
  }
  if (item.value !== undefined) {
    return typeof item.value === 'object' ? JSON.stringify(item.value) : String(item.value);
  }
  return JSON.stringify(item);
}

export function buildInspectorViewModel(payload) {
  if (!isPlain(payload) || payload.ok === false || payload.open !== true || !payload.subject?.id) {
    const source = isPlain(payload) && INSPECTOR_SOURCE_SET.has(payload.source) ? payload.source : '';
    const message = payload && payload.ok === false
      ? `检视器不可用：${String(payload.code || payload.reason || 'ERROR')}`
      : '未选择主体，暂不显示任何数据';
    return {
      open: false,
      empty: true,
      source,
      subjectId: '',
      subjectKind: '',
      title: '检视器',
      subtitle: '',
      message,
      sections: [],
      missing: [],
      returnTo: isPlain(payload) && typeof payload.returnTo === 'string' ? payload.returnTo : null,
      focus: isPlain(payload) && payload.focus !== undefined ? copyJson(payload.focus) : null,
      playhead: isPlain(payload) && payload.playhead !== undefined ? copyJson(payload.playhead) : null,
    };
  }
  const sections = (Array.isArray(payload.sections) ? payload.sections : []).map((sec) => {
    const items = Array.isArray(sec?.items) ? sec.items : [];
    return {
      id: String(sec?.id || ''),
      label: String(sec?.label || sec?.id || ''),
      empty: items.length === 0,
      count: items.length,
      rows: items.map((it) => summarizeItem(it)),
    };
  });
  return {
    open: true,
    empty: false,
    source: INSPECTOR_SOURCE_SET.has(payload.source) ? payload.source : '',
    subjectId: String(payload.subject.id),
    subjectKind: String(payload.subject.kind || ''),
    title: String(payload.subject.name || payload.subject.id),
    subtitle: `${payload.subject.kind || 'subject'} · ${payload.subject.id}`,
    message: '',
    sections,
    missing: Array.isArray(payload.missing) ? [...payload.missing] : [],
    returnTo: typeof payload.returnTo === 'string' ? payload.returnTo : null,
    focus: payload.focus === undefined ? null : copyJson(payload.focus),
    playhead: payload.playhead === undefined ? null : copyJson(payload.playhead),
  };
}
