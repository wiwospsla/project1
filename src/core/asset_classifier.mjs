// Pure deterministic asset fact extraction and structured coordinate classification.
// Zero IO, zero clock, zero randomness, <= 140 cols per line.
// Coordinates live inside existing unified_studio_state.assetCoordinates (no separate KV key).

import { MODE_LAYERS, MODE_LAYER_SET } from './mode_composition.mjs';
import { timeSlots } from './subject_index.mjs';

export const ASSET_CLASSIFIER_PROVIDER_ID = 'asset_classifier';
export const ASSET_CLASSIFIER_SCHEMA = 'p1.asset_coordinate.v1';
export const USAGE_CATALOG = Object.freeze({
  default: '默认',
  portrait: '立绘',
  backdrop: '背景',
  bgm: '配乐',
  sfx: '音效',
  memory: '记忆',
  timeline: '时间轴',
  stage: '舞台',
});
const USAGE_KEYS = new Set(Object.keys(USAGE_CATALOG));
const TIME_SLOT_SET = new Set(timeSlots);

export const ASSET_COORDINATE_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_ASSET_CLASSIFICATION_INPUT',
  INVALID_ASSET_ID: 'INVALID_ASSET_ID',
  INVALID_LAYER: 'INVALID_LAYER',
  INVALID_USAGE: 'INVALID_USAGE',
  INVALID_TIME: 'INVALID_TIME',
  SUBJECT_NOT_FOUND: 'SUBJECT_NOT_FOUND',
  INVALID_COMMAND: 'INVALID_COMMAND',
  COMMAND_CONFLICT: 'COMMAND_CONFLICT',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/;
const clone = (value) => (value === undefined ? undefined : structuredClone(value));
const isPlain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clamp01 = (n) => Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));

function stableStringify(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
  });
}

function hashText(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function validId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const s = String(item ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

// Tokenize mixed Chinese/English filenames across delimiters and script/number boundaries.
export function tokenizeFilename(filename) {
  const raw = String(filename ?? '').trim();
  if (!raw) return [];
  const base = raw.replace(/^.*[/\\]/, '');
  const parts = base.split(/[\s_.\-/\\]+/);
  const tokens = [];
  for (const part of parts) {
    if (!part) continue;
    const chunks = part.match(/[\u4e00-\u9fff]+|[A-Za-z]+|[0-9]+/g) || [];
    for (const chunk of chunks) {
      const tok = chunk.toLowerCase();
      if (tok) tokens.push(tok);
    }
  }
  return uniqueStrings(tokens);
}

function detectAssetKind(mime) {
  const m = String(mime ?? '').trim().toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || m === 'application/json' || m === 'application/markdown') return 'text';
  return 'other';
}

const TIME_SLOT_KEYWORDS = Object.freeze([
  { slot: 'morning', keys: ['morning', 'dawn', 'sunrise', '清晨', '早晨', '黎明', '晨'] },
  { slot: 'afternoon', keys: ['afternoon', 'noon', 'midday', '午后', '下午', '正午', '中午'] },
  { slot: 'dusk', keys: ['dusk', 'sunset', 'evening', 'twilight', '黄昏', '傍晚', '日落', '暮'] },
  { slot: 'night', keys: ['night', 'midnight', '夜晚', '深夜', '夜', '月夜', '晚'] },
]);

function inferTimeSlot(terms, fullText) {
  for (const spec of TIME_SLOT_KEYWORDS) {
    for (const kw of spec.keys) {
      if (terms.includes(kw) || fullText.includes(kw)) return spec.slot;
    }
  }
  return 'default';
}

function validateTimeBound(value) {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value };
  return { ok: false };
}

function parseTimeValue(raw, { allowUndefined = true, inferSlot = 'default' } = {}) {
  if (raw === undefined) {
    return allowUndefined
      ? { ok: true, value: { slot: inferSlot, from: null, to: null }, explicit: false }
      : { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME, reason: 'time_missing' };
  }
  if (raw === null) {
    return { ok: true, value: { slot: inferSlot, from: null, to: null }, explicit: false };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { ok: true, value: { slot: inferSlot, from: raw, to: null }, explicit: true };
  }
  if (!isPlain(raw)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME, reason: 'time_must_be_object_or_number' };
  }
  const slot = raw.slot === undefined || raw.slot === null ? 'default' : raw.slot;
  if (typeof slot !== 'string' || !TIME_SLOT_SET.has(slot)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME, slot: String(slot), reason: 'unknown_time_slot' };
  }
  const fromRes = validateTimeBound(raw.from);
  const toRes = validateTimeBound(raw.to);
  if (!fromRes.ok || !toRes.ok) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME, reason: 'time_bounds_must_be_number_or_null' };
  }
  return { ok: true, value: { slot, from: fromRes.value, to: toRes.value }, explicit: true };
}

function normalizeTimeRange(raw) {
  const res = parseTimeValue(raw, { allowUndefined: true, inferSlot: 'default' });
  return res.ok ? res.value : { slot: 'default', from: null, to: null };
}

function validateUsageValue(usage) {
  if (typeof usage !== 'string' || !USAGE_KEYS.has(usage.trim())) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_USAGE, usage: String(usage ?? '') };
  }
  return { ok: true, value: usage.trim() };
}

let customFactProviders = [];

export function setAssetFactProviders(providers) {
  if (!Array.isArray(providers)) {
    customFactProviders = [];
    return;
  }
  customFactProviders = providers.filter((p) => p && typeof p.id === 'string' && typeof p.extract === 'function');
}

export function getAssetFactProviders() {
  return [...customFactProviders];
}

// Step 1: Read deterministic facts from existing asset & meta fields without network or models.
export function readAssetFacts(asset = {}, meta = {}, opts = {}) {
  const a = isPlain(asset) ? asset : {};
  const m = isPlain(meta) ? meta : {};
  const mime = String(a.mime ?? m.mime ?? '').trim().toLowerCase();
  const kind = detectAssetKind(mime);
  const rawSize = a.sizeBytes ?? a.size_bytes ?? m.sizeBytes;
  const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : null;
  const filename = String(a.filename ?? m.filename ?? '').trim();
  const tokens = tokenizeFilename(filename);
  const tags = uniqueStrings(m.tags ?? a.tags ?? []);
  const imgMeta = isPlain(m.imgMeta) ? m.imgMeta : (isPlain(a.imgMeta) ? a.imgMeta : null);
  const width = typeof imgMeta?.width === 'number' && Number.isFinite(imgMeta.width) ? imgMeta.width : null;
  const height = typeof imgMeta?.height === 'number' && Number.isFinite(imgMeta.height) ? imgMeta.height : null;
  const decodedBytes = typeof imgMeta?.decodedBytes === 'number' && Number.isFinite(imgMeta.decodedBytes)
    ? imgMeta.decodedBytes
    : null;
  const facts = {
    mime,
    sizeBytes,
    width,
    height,
    ...(decodedBytes !== null ? { decodedBytes } : {}),
    tokens,
    tags,
  };
  if (kind === 'text') {
    const rawContent = typeof a.content === 'string'
      ? a.content
      : (typeof m.content === 'string' ? m.content : (typeof m.excerpt === 'string' ? m.excerpt : ''));
    facts.excerpt = rawContent.slice(0, 200);
  }

  const reasons = [];
  let degraded = false;
  const produced = ['mime', 'tokens', 'tags'];
  if (sizeBytes !== null) produced.push('sizeBytes');
  else reasons.push('missing_size_bytes');

  if (kind === 'image') {
    if (width !== null && height !== null) {
      produced.push('width', 'height');
      if (decodedBytes !== null) produced.push('decodedBytes');
    } else {
      degraded = true;
      reasons.push('missing_img_meta');
    }
  } else if (kind === 'text') {
    if (facts.excerpt) produced.push('excerpt');
    else {
      degraded = true;
      reasons.push('missing_text_content');
    }
  } else if (kind === 'other') {
    degraded = true;
    reasons.push('unknown_mime_kind');
  }
  if (!mime) {
    degraded = true;
    reasons.push('missing_mime');
  }
  if (!filename) {
    degraded = true;
    reasons.push('missing_filename');
  }

  const providers = [{ id: 'deterministic_meta', produced: uniqueStrings(produced) }];
  const extraProviders = Array.isArray(opts.providers) ? opts.providers : customFactProviders;
  for (const provider of extraProviders) {
    if (!provider || typeof provider.id !== 'string' || typeof provider.extract !== 'function') continue;
    try {
      const out = provider.extract({ asset: a, meta: m, kind, facts: clone(facts) });
      if (!isPlain(out)) continue;
      const added = [];
      if (Array.isArray(out.tags) && out.tags.length > 0) {
        facts.tags = uniqueStrings([...facts.tags, ...out.tags]);
        added.push('tags');
      }
      if (Array.isArray(out.tokens) && out.tokens.length > 0) {
        facts.tokens = uniqueStrings([...facts.tokens, ...out.tokens]);
        added.push('tokens');
      }
      if (typeof out.excerpt === 'string' && kind === 'text' && !facts.excerpt) {
        facts.excerpt = out.excerpt.slice(0, 200);
        added.push('excerpt');
      }
      if (isPlain(out.extra)) {
        for (const [k, v] of Object.entries(out.extra)) {
          if (facts[k] === undefined) {
            facts[k] = clone(v);
            added.push(k);
          }
        }
      }
      providers.push({ id: provider.id, produced: uniqueStrings(out.produced || added) });
      if (out.degraded === true) {
        degraded = true;
        if (Array.isArray(out.reasons)) reasons.push(...out.reasons.map(String));
      }
    } catch (err) {
      degraded = true;
      reasons.push(`provider_failed:${provider.id}:${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: true,
    kind,
    facts,
    providers,
    degraded,
    reasons: uniqueStrings(reasons),
  };
}

const LAYER_KEYWORDS = Object.freeze({
  timeline: ['timeline', 'bgm', 'music', 'audio', 'track', 'cue', '时间轴', '配乐', '音乐', '音效', '背景音'],
  memory: ['memory', 'mem', 'note', 'diary', 'letter', 'lore', 'log', '记忆', '日记', '信件', '笔记', '档案'],
  relation: ['relation', 'rel', 'bond', 'affinity', '关系', '羁绊', '好感'],
  param: ['param', 'config', 'stat', 'stock', '参数', '数值', '配置'],
  stage: ['stage', 'script', 'dialogue', 'cutscene', '舞台', '剧本', '演出', '对白'],
  asset: ['portrait', 'avatar', 'bg', 'backdrop', 'scene', 'sprite', '立绘', '背景', '图景', '素材'],
});

const DEFAULT_USAGE_KEYWORDS = Object.freeze([
  { usage: 'portrait', keys: ['portrait', 'avatar', '立绘', '头像', '半身'] },
  { usage: 'backdrop', keys: ['backdrop', 'bg', 'background', '背景', '图景'] },
  { usage: 'bgm', keys: ['bgm', 'music', 'audio', '配乐', '音乐', '背景音'] },
  { usage: 'sfx', keys: ['sfx', 'sound', '音效'] },
  { usage: 'memory', keys: ['memory', 'mem', 'diary', 'letter', '记忆', '日记', '信件'] },
  { usage: 'timeline', keys: ['timeline', 'cutscene', '时间轴', '演出'] },
  { usage: 'stage', keys: ['stage', 'script', '舞台', '剧本'] },
]);

function pickDefaultLayer(kind, tokens, tags, requestedLayer) {
  if (typeof requestedLayer === 'string' && MODE_LAYER_SET.has(requestedLayer)) {
    return { layer: requestedLayer, reason: `explicit_layer:${requestedLayer}` };
  }
  const haystack = new Set([...tokens, ...tags.map((t) => t.toLowerCase())]);
  for (const [layer, keys] of Object.entries(LAYER_KEYWORDS)) {
    if (!MODE_LAYER_SET.has(layer)) continue;
    for (const kw of keys) {
      if (haystack.has(kw)) {
        if (kind === 'image' && layer === 'asset') return { layer: 'asset', reason: `keyword_layer:${kw}` };
        if (kind !== 'image' || ['timeline', 'memory', 'stage', 'relation', 'param'].includes(layer)) {
          return { layer, reason: `keyword_layer:${kw}` };
        }
      }
    }
  }
  if (kind === 'audio') return { layer: 'timeline', reason: 'mime_default:audio->timeline' };
  if (kind === 'text') return { layer: 'memory', reason: 'mime_default:text->memory' };
  return { layer: MODE_LAYERS[1], reason: `mime_default:${kind}->asset` };
}

function scoreNameMatch(subject, terms, fullText) {
  const name = String(subject?.name ?? '').trim();
  const id = String(subject?.id ?? '').trim();
  const nameLower = name.toLowerCase();
  const idLower = id.toLowerCase();
  let score = 0;
  const matched = [];
  if (nameLower) {
    if (terms.includes(nameLower)) {
      score += 0.9;
      matched.push(`token_exact:${name}`);
    } else if (fullText.includes(nameLower)) {
      score += 0.75;
      matched.push(`text_contains:${name}`);
    } else if (nameLower.length >= 2) {
      const hitTok = terms.find((t) => t.length >= 2 && (t.includes(nameLower) || nameLower.includes(t)));
      if (hitTok) {
        score += 0.45;
        matched.push(`partial:${hitTok}~${name}`);
      }
    }
  }
  if (idLower && idLower.length >= 2 && terms.includes(idLower)) {
    score = Math.max(score, 0.85);
    matched.push(`id_exact:${id}`);
  }
  return { score: clamp01(score), matched };
}

function normalizeUsageSpec(raw) {
  if (typeof raw === 'string') {
    const u = raw.trim();
    return u ? { usage: u, keys: [u.toLowerCase()] } : null;
  }
  if (!isPlain(raw)) return null;
  const u = String(raw.usage ?? raw.id ?? raw.name ?? '').trim();
  if (!u) return null;
  const keys = uniqueStrings([u, ...(Array.isArray(raw.keywords) ? raw.keywords : []), ...(raw.keys || [])])
    .map((k) => k.toLowerCase());
  return { usage: u, keys };
}

function pickUsage(kind, terms, fullText, usages, explicitUsage) {
  if (explicitUsage !== undefined) {
    const check = validateUsageValue(explicitUsage);
    if (!check.ok) return { ok: false, ...check };
    return { ok: true, usage: check.value, score: 1, reason: `usage_explicit:${check.value}` };
  }
  const hasCustom = Array.isArray(usages) && usages.length > 0;
  let specs = DEFAULT_USAGE_KEYWORDS;
  if (hasCustom) {
    specs = [];
    for (const raw of usages) {
      const spec = normalizeUsageSpec(raw);
      if (!spec) continue;
      if (!USAGE_KEYS.has(spec.usage)) {
        return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_USAGE, usage: spec.usage };
      }
      specs.push(spec);
    }
  }
  let best = null;
  for (const spec of specs) {
    for (const kw of spec.keys) {
      if (!kw) continue;
      if (terms.includes(kw)) {
        const cand = { usage: spec.usage, score: 0.9, reason: `usage_token:${kw}` };
        if (!best || cand.score > best.score) best = cand;
      } else if (fullText.includes(kw)) {
        const cand = { usage: spec.usage, score: 0.7, reason: `usage_text:${kw}` };
        if (!best || cand.score > best.score) best = cand;
      }
    }
  }
  if (best) return { ok: true, ...best };
  if (kind === 'audio') return { ok: true, usage: 'bgm', score: 0.25, reason: 'usage_default:audio->bgm' };
  if (kind === 'text') return { ok: true, usage: 'memory', score: 0.25, reason: 'usage_default:text->memory' };
  return { ok: true, usage: 'default', score: 0.1, reason: 'usage_default:fallback' };
}

const NOISE_TOKENS = new Set([
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'wav', 'ogg', 'flac', 'txt', 'md', 'json',
  'v', 'ver', 'version', 'img', 'image', 'audio', 'asset', 'file', 'misc', 'temp', 'tmp',
  'portrait', 'avatar', 'backdrop', 'bg', 'background', 'bgm', 'music', 'sfx', 'sound',
  'memory', 'mem', 'diary', 'letter', 'timeline', 'cutscene', 'stage', 'script', 'sprite',
  'morning', 'afternoon', 'dusk', 'night', 'dawn', 'sunset', 'default', 'note',
  '立绘', '头像', '半身', '背景', '图景', '配乐', '音乐', '音效', '记忆', '日记', '信件',
  '时间轴', '演出', '舞台', '剧本', '素材', '清晨', '午后', '黄昏', '夜晚', '默认',
]);

function guessPendingClaimName(tokens, tags, filename) {
  const candidates = uniqueStrings([...(tokens || []), ...(tags || [])]);
  for (const tok of candidates) {
    const low = tok.toLowerCase();
    if (/^\d+$/.test(low)) continue;
    if (NOISE_TOKENS.has(low)) continue;
    return tok;
  }
  const base = String(filename ?? '').replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '').trim();
  return base || '未命名主体';
}

function makePendingClaim(tokens, tags, filename, reason) {
  return {
    name: guessPendingClaimName(tokens, tags, filename),
    reason,
    status: '待认领',
  };
}

// Step 3: Output structured multi-dimensional coordinate { subject, layer, usage, time }.
export function classifyAssetCoordinate(asset = {}, meta = {}, ctx = {}) {
  const c = isPlain(ctx) ? ctx : {};
  const factRes = c.factsResult && isPlain(c.factsResult)
    ? c.factsResult
    : readAssetFacts(asset, meta, { providers: c.providers });
  const { kind, facts } = factRes;
  const filename = String(asset?.filename ?? meta?.filename ?? '').trim().toLowerCase();
  const terms = uniqueStrings([
    ...(facts.tokens || []),
    ...(facts.tags || []).map((t) => String(t).toLowerCase()),
  ]);
  const fullText = [filename, ...terms, facts.excerpt || ''].join(' ').toLowerCase();

  const usagePick = pickUsage(kind, terms, fullText, c.usages, c.usage);
  if (!usagePick.ok) {
    return { ok: false, code: usagePick.code, usage: usagePick.usage };
  }

  const inferredSlot = inferTimeSlot(terms, fullText);
  const rawTime = c.time !== undefined ? c.time : c.at;
  const timeRes = parseTimeValue(rawTime, { allowUndefined: true, inferSlot: inferredSlot });
  if (!timeRes.ok) {
    return { ok: false, code: timeRes.code, reason: timeRes.reason, ...(timeRes.slot ? { slot: timeRes.slot } : {}) };
  }

  const subjects = Array.isArray(c.subjects) ? c.subjects : [];
  const candidates = [];
  for (const subj of subjects) {
    if (!isPlain(subj) || !subj.id) continue;
    const m = scoreNameMatch(subj, terms, fullText);
    if (m.score > 0) {
      candidates.push({
        kind: String(subj.kind || 'actor'),
        id: String(subj.id),
        name: String(subj.name || subj.id),
        score: m.score,
        matched: m.matched,
      });
    }
  }
  candidates.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));

  const reasons = [];
  let subject = null;
  let subjectScore = 0;
  let needsReview = false;
  let pendingClaim = null;
  if (candidates.length === 0) {
    needsReview = true;
    reasons.push('no_subject_match');
    pendingClaim = makePendingClaim(facts.tokens, facts.tags, asset?.filename ?? meta?.filename, 'no_subject_match');
  } else if (candidates.length > 1 && Math.abs(candidates[0].score - candidates[1].score) < 0.05) {
    needsReview = true;
    reasons.push('ambiguous_subject_match');
    pendingClaim = makePendingClaim(facts.tokens, facts.tags, asset?.filename ?? meta?.filename, 'ambiguous_subject_match');
  } else {
    const top = candidates[0];
    subject = { kind: top.kind, id: top.id, name: top.name };
    subjectScore = top.score;
    reasons.push(...top.matched);
  }

  const layerPick = pickDefaultLayer(kind, terms, facts.tags || [], c.layer);
  reasons.push(layerPick.reason);
  reasons.push(usagePick.reason);

  const time = timeRes.value;
  if (!timeRes.explicit && time.slot === 'default' && time.from === null && time.to === null) {
    reasons.push('time_unspecified');
  } else if (timeRes.explicit) {
    reasons.push('time_from_caller');
  } else {
    reasons.push(`time_slot_keyword:${time.slot}`);
  }
  if (factRes.degraded) {
    reasons.push(...factRes.reasons.map((r) => `fact_degraded:${r}`));
  }

  const confidence = subject
    ? clamp01(subjectScore * 0.7 + usagePick.score * 0.2 + (factRes.degraded ? 0 : 0.1))
    : clamp01(usagePick.score * 0.25);

  return {
    subject,
    pendingClaim,
    layer: MODE_LAYER_SET.has(layerPick.layer) ? layerPick.layer : 'asset',
    usage: usagePick.usage,
    time,
    confidence,
    reasons: uniqueStrings(reasons),
    candidates,
    needsReview,
  };
}

// Convert a classified coordinate into a mode_composition layer entry.
export function coordinateToModeLayer(coordinate, opts = {}) {
  const coord = isPlain(coordinate) ? coordinate : {};
  const layer = MODE_LAYER_SET.has(coord.layer) ? coord.layer : 'asset';
  const subjectId = typeof coord.subject?.id === 'string'
    ? coord.subject.id
    : (typeof coord.subjectId === 'string' ? coord.subjectId : '');
  const ref = typeof opts.ref === 'string'
    ? opts.ref.trim()
    : (typeof coord.ref === 'string' ? coord.ref.trim() : (typeof coord.assetId === 'string' ? coord.assetId : ''));
  const usageRaw = typeof coord.usage === 'string' && coord.usage.trim() ? coord.usage.trim() : 'default';
  const usage = USAGE_KEYS.has(usageRaw) ? usageRaw : 'default';
  return {
    layer,
    subjectId,
    ref,
    usage,
    time: normalizeTimeRange(coord.time),
  };
}

// Build pure planModeComposition ops from persisted unified_studio_state.assetCoordinates.
export function coordinatesToModeOps(state, opts = {}) {
  const coords = isPlain(state?.assetCoordinates) ? state.assetCoordinates : {};
  const includeReview = opts.includeReview === true;
  const modeId = validId(opts.modeId) ? opts.modeId : 'm_assets';
  const label = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : '素材坐标层';
  const layers = [];
  for (const [assetId, entry] of Object.entries(coords)) {
    if (!isPlain(entry)) continue;
    if (!includeReview && entry.needsReview === true) continue;
    const ref = typeof entry.url === 'string' && entry.url ? entry.url : assetId;
    layers.push(coordinateToModeLayer(entry, { ref }));
  }
  return [
    {
      op: 'upsert',
      mode: {
        id: modeId,
        label,
        enabled: true,
        layers,
        children: Array.isArray(opts.children) ? [...opts.children] : [],
      },
    },
  ];
}

function normalizeCoordinateRecord(assetId, raw, fallbackMeta = {}) {
  if (!validId(assetId) || !isPlain(raw)) return null;
  const layer = MODE_LAYER_SET.has(raw.layer) ? raw.layer : 'asset';
  const subject = isPlain(raw.subject) && raw.subject.id
    ? {
      kind: String(raw.subject.kind || 'actor'),
      id: String(raw.subject.id),
      name: String(raw.subject.name || raw.subject.id),
    }
    : null;
  const usageRaw = typeof raw.usage === 'string' && raw.usage.trim() ? raw.usage.trim() : 'default';
  const usage = USAGE_KEYS.has(usageRaw) ? usageRaw : 'default';
  const time = normalizeTimeRange(raw.time);
  const pendingClaim = isPlain(raw.pendingClaim) && raw.pendingClaim.status === '待认领'
    ? {
      name: String(raw.pendingClaim.name || '未命名主体'),
      reason: String(raw.pendingClaim.reason || 'no_subject_match'),
      status: '待认领',
    }
    : null;
  const url = typeof raw.url === 'string' ? raw.url : (typeof fallbackMeta.url === 'string' ? fallbackMeta.url : '');
  const filename = typeof raw.filename === 'string'
    ? raw.filename
    : (typeof fallbackMeta.filename === 'string' ? fallbackMeta.filename : '');
  return {
    schema: ASSET_CLASSIFIER_SCHEMA,
    assetId,
    url,
    filename,
    subject,
    pendingClaim,
    layer,
    usage,
    time,
    confidence: typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) ? clamp01(raw.confidence) : 0,
    reasons: uniqueStrings(raw.reasons),
    candidates: Array.isArray(raw.candidates) ? clone(raw.candidates) : [],
    needsReview: Boolean(raw.needsReview),
    ...(isPlain(raw.facts) ? { facts: clone(raw.facts) } : {}),
  };
}

export function normalizeAssetCoordinatesMap(rawMap) {
  if (!isPlain(rawMap)) return {};
  const out = {};
  for (const [assetId, entry] of Object.entries(rawMap)) {
    const norm = normalizeCoordinateRecord(assetId, entry);
    if (norm) out[assetId] = norm;
  }
  return out;
}

export function buildAssetCoordinatesSummary(state) {
  const map = normalizeAssetCoordinatesMap(isPlain(state) ? state.assetCoordinates : {});
  const entries = Object.values(map);
  const needsReviewCount = entries.filter((e) => e.needsReview).length;
  return {
    count: entries.length,
    needsReviewCount,
    assignedCount: entries.length - needsReviewCount,
  };
}

// Plan asset classification and optional pendingClaim claims without mutating input state.
export function planAssetClassification(state, input = {}) {
  if (!isPlain(input)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_INPUT, reason: 'input_must_be_object' };
  }
  const baseCoords = normalizeAssetCoordinatesMap(isPlain(state) ? state.assetCoordinates : {});
  const nextCoords = clone(baseCoords);
  const items = Array.isArray(input.items)
    ? input.items
    : (Array.isArray(input.assets) ? input.assets : (input.asset ? [{ asset: input.asset, meta: input.meta }] : []));
  const claims = Array.isArray(input.claims) ? input.claims : [];
  if (items.length === 0 && claims.length === 0) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_INPUT, reason: 'no_assets_to_classify' };
  }

  const subjects = Array.isArray(input.subjects) ? input.subjects : [];
  const usages = Array.isArray(input.usages) ? input.usages : undefined;
  const changedIds = [];
  const preview = [];

  for (const item of items) {
    if (!isPlain(item)) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_INPUT, reason: 'item_must_be_object' };
    }
    const asset = isPlain(item.asset) ? item.asset : item;
    const meta = isPlain(item.meta) ? item.meta : (isPlain(input.metaMap) ? (input.metaMap[asset.assetId] || {}) : {});
    const assetId = String(asset.assetId ?? asset.asset_id ?? item.assetId ?? '').trim();
    if (!validId(assetId)) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_ASSET_ID, assetId: assetId || null };
    }
    if (item.layer !== undefined && !MODE_LAYER_SET.has(item.layer)) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_LAYER, layer: String(item.layer) };
    }
    const itemUsage = item.usage !== undefined ? item.usage : input.usage;
    if (itemUsage !== undefined) {
      const usageCheck = validateUsageValue(itemUsage);
      if (!usageCheck.ok) return usageCheck;
    }
    const itemTime = item.time !== undefined
      ? item.time
      : (item.at !== undefined ? item.at : (input.time !== undefined ? input.time : input.at));
    if (itemTime !== undefined) {
      const timeCheck = parseTimeValue(itemTime, { allowUndefined: true });
      if (!timeCheck.ok) {
        return {
          ok: false,
          code: timeCheck.code,
          reason: timeCheck.reason,
          ...(timeCheck.slot ? { slot: timeCheck.slot } : {}),
        };
      }
    }
    const factsRes = readAssetFacts(asset, meta, { providers: input.providers });
    const coord = classifyAssetCoordinate(asset, meta, {
      subjects: Array.isArray(item.subjects) ? item.subjects : subjects,
      usages: Array.isArray(item.usages) ? item.usages : usages,
      usage: itemUsage,
      time: item.time !== undefined ? item.time : input.time,
      at: item.at !== undefined ? item.at : input.at,
      layer: item.layer,
      factsResult: factsRes,
    });
    if (coord.ok === false) return coord;
    const record = normalizeCoordinateRecord(assetId, {
      ...coord,
      url: asset.url ?? meta.url ?? '',
      filename: asset.filename ?? meta.filename ?? '',
      facts: factsRes,
    });
    nextCoords[assetId] = record;
    changedIds.push(assetId);
    preview.push(record);
  }

  const subjectById = new Map();
  for (const subj of subjects) {
    if (isPlain(subj) && validId(String(subj.id || ''))) {
      subjectById.set(String(subj.id), {
        kind: String(subj.kind || 'actor'),
        id: String(subj.id),
        name: String(subj.name || subj.id),
      });
    }
  }
  for (const claim of claims) {
    if (!isPlain(claim)) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_INPUT, reason: 'claim_must_be_object' };
    }
    const assetId = String(claim.assetId ?? claim.asset_id ?? '').trim();
    if (!validId(assetId)) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_ASSET_ID, assetId: assetId || null };
    }
    const subjectId = String(claim.subjectId ?? claim.subject_id ?? '').trim();
    const targetSubject = subjectById.get(subjectId);
    if (!targetSubject) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.SUBJECT_NOT_FOUND, subjectId: subjectId || null };
    }
    const existing = nextCoords[assetId];
    if (!existing) {
      return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_ASSET_ID, assetId, reason: 'asset_coordinate_not_found' };
    }
    const claimed = normalizeCoordinateRecord(assetId, {
      ...existing,
      subject: targetSubject,
      pendingClaim: null,
      needsReview: false,
      reasons: uniqueStrings([...(existing.reasons || []), `claimed_to:${targetSubject.id}`]),
    });
    nextCoords[assetId] = claimed;
    changedIds.push(assetId);
    const prevIdx = preview.findIndex((p) => p.assetId === assetId);
    if (prevIdx >= 0) preview[prevIdx] = claimed;
    else preview.push(claimed);
  }

  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const planBody = {
    schema: 'p1.asset_coordinate_plan.v1',
    nextCoordinates: nextCoords,
    changedIds: uniqueStrings(changedIds),
    baseRev,
  };
  const planId = `acp_${hashText(stableStringify(planBody))}`;
  const inputDigest = hashText(stableStringify({
    changedIds: planBody.changedIds,
    preview: preview.map((p) => ({
      assetId: p.assetId,
      subject: p.subject,
      pendingClaim: p.pendingClaim,
      layer: p.layer,
      usage: p.usage,
      time: p.time,
      needsReview: p.needsReview,
    })),
  }));
  return {
    ok: true,
    planId,
    plan: { ...planBody, planId, inputDigest },
    preview,
    changedIds: planBody.changedIds,
  };
}

// Idempotent apply following p1.backbone_receipt.v1 semantics.
export function applyAssetClassification(state, planEnvelope, opts = {}) {
  const plan = planEnvelope?.plan || planEnvelope;
  const commandId = opts?.commandId;
  if (!plan?.planId || !isPlain(plan.nextCoordinates) || !validId(commandId)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_COMMAND };
  }
  const receipts = isPlain(state?.assetCoordinateReceipts) ? state.assetCoordinateReceipts : {};
  const prior = receipts[commandId];
  if (prior) {
    const samePlan = prior.planId === plan.planId && prior.commandId === commandId;
    const sameDigest = Boolean(prior.inputDigest && plan.inputDigest && prior.inputDigest === plan.inputDigest);
    if (samePlan || sameDigest) {
      return { ok: true, replayed: true, state, receipt: clone(prior) };
    }
    return {
      ok: false,
      code: ASSET_COORDINATE_ERROR_CODES.COMMAND_CONFLICT,
      commandId,
      planId: plan.planId,
    };
  }
  const baseRev = Number.isInteger(state?.studioRev) ? state.studioRev : 0;
  const receipt = {
    schema: 'p1.backbone_receipt.v1',
    commandId,
    planId: plan.planId,
    ...(plan.inputDigest ? { inputDigest: plan.inputDigest } : {}),
    targetVersion: baseRev + 1,
    providerId: ASSET_CLASSIFIER_PROVIDER_ID,
    changedIds: uniqueStrings(plan.changedIds),
    committed: true,
  };
  const nextState = {
    ...state,
    assetCoordinates: normalizeAssetCoordinatesMap(plan.nextCoordinates),
    assetCoordinateReceipts: { ...receipts, [commandId]: receipt },
  };
  return { ok: true, replayed: false, state: nextState, receipt: clone(receipt) };
}

// Resolve persisted coordinates from unified_studio_state.assetCoordinates.
export function resolveAssetCoordinates(state, query = {}) {
  const q = isPlain(query) ? query : {};
  const map = normalizeAssetCoordinatesMap(isPlain(state) ? state.assetCoordinates : {});
  const all = Object.values(map).sort((a, b) => a.assetId.localeCompare(b.assetId));
  const includeReview = q.includeReview !== false && q.includeReview !== 'false';
  const subjectId = typeof q.subjectId === 'string' && q.subjectId.trim() ? q.subjectId.trim() : '';
  const layer = typeof q.layer === 'string' && q.layer.trim() ? q.layer.trim() : '';
  const usage = typeof q.usage === 'string' && q.usage.trim() ? q.usage.trim() : '';
  const slot = typeof q.slot === 'string' && q.slot.trim() ? q.slot.trim() : '';
  if (layer && !MODE_LAYER_SET.has(layer)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_LAYER, layer };
  }
  if (usage && !USAGE_KEYS.has(usage)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_USAGE, usage };
  }
  if (slot && !TIME_SLOT_SET.has(slot)) {
    return { ok: false, code: ASSET_COORDINATE_ERROR_CODES.INVALID_TIME, slot, reason: 'unknown_time_slot' };
  }
  const hasAt = typeof q.at === 'number' && Number.isFinite(q.at);

  const matched = [];
  const needsReview = [];
  for (const entry of all) {
    if (entry.needsReview) needsReview.push(entry);
    if (!includeReview && entry.needsReview) continue;
    if (subjectId && entry.subject?.id !== subjectId) continue;
    if (layer && entry.layer !== layer) continue;
    if (usage && entry.usage !== usage) continue;
    if (slot && entry.time?.slot !== slot) continue;
    if (hasAt) {
      const from = entry.time?.from;
      const to = entry.time?.to;
      if (typeof from === 'number' && q.at < from) continue;
      if (typeof to === 'number' && q.at > to) continue;
    }
    matched.push(entry);
  }
  return {
    ok: true,
    total: all.length,
    matched,
    needsReview,
  };
}
