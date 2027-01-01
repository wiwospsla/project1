// Pure core for Module 11: scoped author preference, explicit feedback,
// quality/violation separation, blind/unblinded records, and deterministic policy comparison.
// Zero IO, zero wall-clock/randomness defaults, zero personality profiling. Max 140 cols.
import { createHash, randomInt } from 'node:crypto';

export const AUTHOR_PREFERENCE_SCHEMA = 'p1.author_preference.v1';
export const AUTHOR_PREFERENCE_VERSION = '1.0.0';
export const PREF_KV_KEY = 'author_preferences_v1';
export const PREF_RECEIPT_DOMAIN = 'author-pref-receipt-v1';
export const BLIND_PAIR_SCHEMA = 'p1.blind_draft_pair.v1';
export const BLIND_PAIR_RULES_REV = 't24-local-draft-rules-v1';
export const BLIND_PAIR_PROVIDER_REV = 'offline-deterministic-template-v1';
const MAX_BLIND_PAIRS = 40;

export const PREF_SCOPES = Object.freeze(['request', 'work', 'actor', 'project', 'legacy_preset']);
export const PREF_PRECEDENCE = Object.freeze(['request', 'work', 'actor', 'project', 'legacy_preset', 'default']);

export const DEFAULT_DIMENSIONS = Object.freeze([
  { id: 'style', label: '叙事呈现', kind: 'enum', options: ['auto', 'subtle', 'direct', 'echo'], description: '默认回合呈现偏向' },
  { id: 'pacing', label: '节奏密度', kind: 'free', options: ['慢节奏', '均衡', '紧凑'], description: '场景推进与留白密度' },
  { id: 'dialogue_density', label: '对白比例', kind: 'free', options: ['留白较多', '均衡', '对白密集'], description: '动作描写与对话的占比' },
  { id: 'detail_focus', label: '细节侧重', kind: 'free', options: ['环境意象', '人物动作', '关系张力', '旧物线索'], description: '镜头优先捕捉的层面' },
]);

export const EXPLANATION_TAGS = Object.freeze([
  { id: 'character_fit', label: '角色契合' },
  { id: 'genre', label: '题材需要' },
  { id: 'current_intent', label: '当前意图' },
  { id: 'author_choice', label: '作者偏好' },
  { id: 'unknown', label: '未指明（不推断性格）' },
]);

export const RATING_OUTCOMES = Object.freeze(['accept', 'adopt', 'modify', 'reject', 'undo', 'note']);

export const QUALITY_CATEGORIES = Object.freeze([
  'mechanical_violation',
  'causal_violation',
  'knowledge_violation',
  'subjective_feedback',
  'blind_evidence',
  'unblinded_evidence',
]);

const VALID_EXPLANATIONS = new Set(EXPLANATION_TAGS.map((t) => t.id));
const VALID_RATINGS = new Set(RATING_OUTCOMES);
const VALID_STYLES = new Set(['auto', 'subtle', 'direct', 'echo']);
const MAX_HISTORY = 120;
const MAX_DIMS = 64;
const MAX_FEEDBACK = 160;
const MAX_REVOCATIONS = 80;
const MAX_KEY_LEN = 96;
const MAX_VAL_LEN = 120;
const MAX_NOTE_LEN = 240;

const cleanText = (v, max = MAX_NOTE_LEN) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const safeKey = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > MAX_KEY_LEN) return '';
  if (!/^[a-zA-Z0-9_.:/\-\u4e00-\u9fa5]+$/.test(s)) return '';
  if (['__proto__', 'constructor', 'prototype'].includes(s)) return '';
  return s;
};

export function canonicalJson(value) {
  return JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined) out[k] = v[k];
    }
    return out;
  });
}

export function sha256Hex(value) {
  const raw = typeof value === 'string' ? value : canonicalJson(value);
  return createHash('sha256').update(raw).digest('hex');
}

export function scopeStorageId(scopeType, scopeRef = '') {
  const type = String(scopeType || '').trim();
  if (!['project', 'actor', 'work', 'request', 'legacy_preset'].includes(type)) return '';
  if (type === 'project') return `project:${safeKey(scopeRef || 'default')}`;
  const ref = safeKey(scopeRef);
  if (!ref) return '';
  return `${type}:${ref}`;
}

export function normalizeExplanations(raw) {
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() ? [raw.trim()] : []);
  const out = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : cleanText(item?.id, 40);
    if (VALID_EXPLANATIONS.has(id) && !out.includes(id)) out.push(id);
  }
  return out.length ? out : ['unknown'];
}

export function createEmptyPreferenceStore() {
  return {
    schema: AUTHOR_PREFERENCE_SCHEMA,
    version: AUTHOR_PREFERENCE_VERSION,
    rev: 0,
    dimensions: DEFAULT_DIMENSIONS.map((d) => ({ ...d, options: [...d.options], builtin: true })),
    scopes: {},
    feedback: [],
    revocations: [],
    evalRecords: [],
    blindPairs: [],
    notice: '仅记录作者显式开启的偏好与反馈；不会自动跨工程/跨角色训练或推断作者性格。',
  };
}

export function ensurePreferenceStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createEmptyPreferenceStore();
  const base = createEmptyPreferenceStore();
  const dims = Array.isArray(raw.dimensions) && raw.dimensions.length
    ? raw.dimensions.slice(0, MAX_DIMS).filter((d) => safeKey(d?.id)).map((d) => ({
      id: safeKey(d.id),
      label: cleanText(d.label, 48) || safeKey(d.id),
      kind: d.kind === 'enum' ? 'enum' : 'free',
      options: Array.isArray(d.options) ? d.options.slice(0, 16).map((o) => cleanText(o, 40)).filter(Boolean) : [],
      description: cleanText(d.description, 120),
      builtin: Boolean(d.builtin),
    }))
    : base.dimensions;
  for (const def of DEFAULT_DIMENSIONS) {
    if (!dims.some((d) => d.id === def.id)) dims.unshift({ ...def, options: [...def.options], builtin: true });
  }
  const scopes = {};
  if (raw.scopes && typeof raw.scopes === 'object' && !Array.isArray(raw.scopes)) {
      for (const [key, entry] of Object.entries(raw.scopes)) {
        if (!entry || typeof entry !== 'object' || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
        if (!['project', 'actor', 'work'].includes(entry.scopeType)) continue;
        const scopeRef = safeKey(entry.scopeRef);
        const id = scopeStorageId(entry.scopeType, scopeRef);
        if (!id || id !== key) continue;
        const values = {};
        if (entry.values && typeof entry.values === 'object' && !Array.isArray(entry.values)) {
          for (const [dk, dv] of Object.entries(entry.values)) {
            const cleanDk = safeKey(dk);
            if (!cleanDk || dv == null) continue;
            const val = cleanText(typeof dv === 'string' ? dv : dv.value, MAX_VAL_LEN);
            if (!val) continue;
            values[cleanDk] = {
              value: val,
              source: cleanText(typeof dv === 'object' ? dv.source : 'explicit', 32) || 'explicit',
              explanations: normalizeExplanations(typeof dv === 'object' ? dv.explanations : undefined),
              note: cleanText(typeof dv === 'object' ? dv.note : '', MAX_NOTE_LEN),
              seq: Number(typeof dv === 'object' ? dv.seq : 0) || 0,
              turn: Number.isFinite(Number(typeof dv === 'object' ? dv.turn : 0)) ? Number(typeof dv === 'object' ? dv.turn : 0) : 0,
              active: typeof dv === 'object' ? dv.active !== false : true,
              ...(typeof dv === 'object' && dv.feedbackId ? { feedbackId: cleanText(dv.feedbackId, 64) } : {}),
            };
          }
        }
      scopes[id] = {
        scopeId: id,
        scopeType: entry.scopeType,
        scopeRef,
        label: cleanText(entry.label, 80) || id,
        enabled: entry.enabled === true,
        rev: Number(entry.rev) || 0,
        values,
        history: Array.isArray(entry.history) ? entry.history.slice(-MAX_HISTORY) : [],
      };
    }
  }
  return {
    schema: AUTHOR_PREFERENCE_SCHEMA,
    version: AUTHOR_PREFERENCE_VERSION,
    rev: Number(raw.rev) || 0,
    dimensions: dims,
    scopes,
    feedback: Array.isArray(raw.feedback) ? raw.feedback.slice(-MAX_FEEDBACK) : [],
    revocations: Array.isArray(raw.revocations) ? raw.revocations.slice(-MAX_REVOCATIONS) : [],
    evalRecords: Array.isArray(raw.evalRecords) ? raw.evalRecords.slice(-MAX_FEEDBACK) : [],
    blindPairs: Array.isArray(raw.blindPairs) ? raw.blindPairs.slice(-MAX_BLIND_PAIRS) : [],
    notice: base.notice,
  };
}

function emptyScopeRecord(scopeType, scopeRef, label = '') {
  const scopeId = scopeStorageId(scopeType, scopeRef);
  return {
    scopeId,
    scopeType,
    scopeRef,
    label: cleanText(label, 80) || scopeId,
    enabled: false,
    rev: 0,
    values: {},
    history: [],
  };
}

export function buildLegacyFallbackPolicy(legacyProfile, preset = 'windblume') {
  if (!legacyProfile || typeof legacyProfile !== 'object') return null;
  const enabled = legacyProfile.enabled === true;
  const preferred = VALID_STYLES.has(legacyProfile.preferred) ? legacyProfile.preferred : 'auto';
  if (!enabled || preferred === 'auto') {
    return {
      scopeType: 'legacy_preset',
      scopeRef: preset,
      scopeId: `legacy_preset:${preset}`,
      enabled: false,
      isLegacyFallback: true,
      honestLabel: '旧版剧本级预设（仅兜底回退，未启用或为自动）',
      preferred,
      rev: Number(legacyProfile.rev) || 0,
      historyCount: Array.isArray(legacyProfile.history) ? legacyProfile.history.length : 0,
    };
  }
  return {
    scopeType: 'legacy_preset',
    scopeRef: preset,
    scopeId: `legacy_preset:${preset}`,
    enabled: true,
    isLegacyFallback: true,
    honestLabel: '旧版剧本级预设回退（未自动迁移为全局偏好，建议显式开启工程/角色/作品作用域）',
    preferred,
    rev: Number(legacyProfile.rev) || 0,
    historyCount: Array.isArray(legacyProfile.history) ? legacyProfile.history.length : 0,
  };
}

export function resolveEffectivePreferencePolicy(storeRaw, {
  projectId = 'default',
  actorId = '',
  workId = '',
  sceneRef = '',
  preset = 'windblume',
  legacyProfile = null,
  requestOverride = null,
  useLegacyFallback = true,
} = {}) {
  const store = ensurePreferenceStore(storeRaw);
  const layers = [];
  const addLayer = (scopeType, scopeRef, entry, extra = {}) => {
    layers.push({
      scopeType,
      scopeRef: String(scopeRef || ''),
      scopeId: entry?.scopeId || scopeStorageId(scopeType, scopeRef),
      label: entry?.label || `${scopeType}:${scopeRef || 'none'}`,
      enabled: entry?.enabled === true,
      rev: Number(entry?.rev) || 0,
      isLegacyFallback: Boolean(extra.isLegacyFallback),
      ephemeral: Boolean(extra.ephemeral),
      values: entry?.values || {},
      available: extra.available !== false,
      note: extra.note || '',
    });
  };

  const legacy = useLegacyFallback ? buildLegacyFallbackPolicy(legacyProfile, preset) : null;
  if (legacy && legacy.enabled && legacy.preferred !== 'auto') {
    addLayer('legacy_preset', preset, {
      scopeId: legacy.scopeId,
      label: legacy.honestLabel,
      enabled: true,
      rev: legacy.rev,
      values: {
        style: {
          value: legacy.preferred,
          source: 'legacy_fallback',
          explanations: ['author_choice'],
          note: legacy.honestLabel,
          active: true,
        },
      },
    }, { isLegacyFallback: true, note: legacy.honestLabel });
  } else {
    addLayer('legacy_preset', preset, {
      scopeId: `legacy_preset:${preset}`,
      label: '旧版剧本级预设（仅兜底，当前未生效）',
      enabled: false,
      rev: Number(legacyProfile?.rev) || 0,
      values: {},
    }, { isLegacyFallback: true, available: Boolean(legacyProfile), note: '未开启自动迁移；显式作用域优先。' });
  }

  const projKey = scopeStorageId('project', projectId);
  addLayer('project', projectId, store.scopes[projKey] || emptyScopeRecord('project', projectId, `工程 ${projectId}`));

  if (actorId) {
    const actorKey = scopeStorageId('actor', actorId);
    addLayer('actor', actorId, store.scopes[actorKey] || emptyScopeRecord('actor', actorId, `角色 ${actorId}`));
  }
  if (workId) {
    const workKey = scopeStorageId('work', workId);
    addLayer('work', workId, store.scopes[workKey] || emptyScopeRecord('work', workId, `作品 ${workId}`));
  }

  const reqValues = {};
  if (requestOverride && typeof requestOverride === 'object') {
    if (typeof requestOverride.style === 'string' && VALID_STYLES.has(requestOverride.style)) {
      reqValues.style = {
        value: requestOverride.style,
        source: 'single_request',
        explanations: normalizeExplanations(requestOverride.explanations || ['current_intent']),
        note: requestOverride.style === 'auto'
          ? '本次请求显式指定自动（覆盖持久/旧版偏好），不持久化'
          : '仅本次请求/场景生效，不持久化',
        active: true,
      };
    }
    if (requestOverride.dimensions && typeof requestOverride.dimensions === 'object') {
      for (const [k, v] of Object.entries(requestOverride.dimensions)) {
        const dk = safeKey(k);
        const val = cleanText(v, MAX_VAL_LEN);
        if (!dk || !val) continue;
        reqValues[dk] = {
          value: val,
          source: 'single_request',
          explanations: normalizeExplanations(requestOverride.explanations || ['current_intent']),
          note: '仅本次请求/场景生效，不持久化',
          active: true,
        };
      }
    }
  }
  const hasReq = Object.keys(reqValues).length > 0;
  if (hasReq || sceneRef) {
    addLayer('request', sceneRef || 'current_turn', {
      scopeId: `request:${sceneRef || 'current_turn'}`,
      label: sceneRef ? `单次请求/场景 ${sceneRef}` : '单次请求临时覆写',
      enabled: hasReq,
      rev: 0,
      values: reqValues,
    }, { ephemeral: true, note: hasReq ? '仅本次请求生效，不会写入持久偏好。' : '未设置单次临时覆写。' });
  }

  const effective = {};
  const provenance = {};
  const shadowed = [];
  for (const layer of layers) {
    if (!layer.enabled) continue;
    for (const [dim, entry] of Object.entries(layer.values)) {
      if (!entry || entry.active === false || !entry.value) continue;
      if (effective[dim]) {
        shadowed.push({
          dimension: dim,
          overriddenScope: provenance[dim].scopeType,
          overriddenValue: effective[dim],
          winnerScope: layer.scopeType,
          winnerValue: entry.value,
          reason: `${layer.scopeType} 优先级高于 ${provenance[dim].scopeType}`,
        });
      }
      effective[dim] = entry.value;
      provenance[dim] = {
        scopeType: layer.scopeType,
        scopeRef: layer.scopeRef,
        scopeId: layer.scopeId,
        label: layer.label,
        source: entry.source || 'explicit',
        explanations: normalizeExplanations(entry.explanations),
        note: entry.note || '',
        isLegacyFallback: layer.isLegacyFallback,
        ephemeral: layer.ephemeral,
      };
    }
  }

  const activeStyle = VALID_STYLES.has(effective.style) ? effective.style : 'auto';
  const styleSource = provenance.style || null;
  const activeScope = styleSource
    ? styleSource
    : (Object.values(provenance)[0] || { scopeType: 'default', scopeRef: '', scopeId: 'default', label: '默认（未启用显式偏好）' });
  const whyLines = [];
  if (Object.keys(provenance).length === 0) {
    whyLines.push('当前没有任何已启用的作用域偏好，系统保持自动/默认行为，不做隐式画像。');
  } else {
    for (const [dim, p] of Object.entries(provenance)) {
      const expText = p.explanations
        .map((id) => EXPLANATION_TAGS.find((t) => t.id === id)?.label || id)
        .join(' / ');
      const suffix = p.isLegacyFallback ? '（旧版预设兜底）' : (p.ephemeral ? '（单次临时，不持久）' : '');
      whyLines.push(`${dim}=${effective[dim]} ← 来自 ${p.label}${suffix}；解释：${expText}`);
    }
    for (const s of shadowed) {
      whyLines.push(`覆盖说明：${s.dimension} 的 ${s.winnerScope}(${s.winnerValue}) 覆盖了 ${s.overriddenScope}(${s.overriddenValue})。`);
    }
  }

  return {
    schema: AUTHOR_PREFERENCE_SCHEMA,
    precedenceOrder: PREF_PRECEDENCE,
    target: { projectId, actorId: actorId || null, workId: workId || null, sceneRef: sceneRef || null, preset },
    status: Object.keys(provenance).length ? 'active' : 'off_no_active_preference',
    effective,
    preferredStyle: activeStyle,
    provenance,
    shadowed,
    activeScope,
    layers,
    legacyFallback: legacy,
    whyEffective: whyLines,
    personalityInference: false,
    privacyNotice: '作者近期风格偏好不等同于角色立场/哲学，也不会写入角色核心事实或历史作品。',
  };
}

export function applyPreferenceCommand(storeRaw, cmd = {}, meta = {}) {
  const store = ensurePreferenceStore(storeRaw);
  const op = String(cmd?.op || '').trim();
  const next = structuredClone(store);
  const turn = Number.isFinite(Number(meta.turn)) ? Number(meta.turn) : 0;

  if (op === 'add_dimension') {
    const id = safeKey(cmd.dimensionId || cmd.id);
    const label = cleanText(cmd.label, 48);
    if (!id || !label) return { ok: false, code: 'INVALID_DIMENSION', status: 400 };
    if (next.dimensions.some((d) => d.id === id)) return { ok: false, code: 'DIMENSION_EXISTS', status: 409 };
    if (next.dimensions.length >= MAX_DIMS) return { ok: false, code: 'DIMENSION_LIMIT', status: 400 };
    const options = Array.isArray(cmd.options)
      ? cmd.options.slice(0, 16).map((o) => cleanText(o, 40)).filter(Boolean)
      : [];
    next.dimensions.push({
      id,
      label,
      kind: 'free',
      options,
      description: cleanText(cmd.description, 120),
      builtin: false,
    });
    next.rev += 1;
    return { ok: true, store: next, summary: `已添加自定义维度「${label}」（${id}）` };
  }

  if (op === 'record_eval') {
    const kind = String(cmd.kind || '').trim();
    if (!['blind_evidence', 'unblinded_evidence', 'subjective_feedback'].includes(kind)) {
      return { ok: false, code: 'INVALID_EVAL_KIND', status: 400 };
    }
    const label = cleanText(cmd.label, 80);
    const note = cleanText(cmd.note, MAX_NOTE_LEN);
    if (!label && !note) return { ok: false, code: 'EMPTY_EVAL_RECORD', status: 400 };
    const entry = {
      id: `ev_${next.rev + 1}_${next.evalRecords.length + 1}`,
      kind,
      blind: kind === 'blind_evidence' && cmd.blind === true,
      historical: false,
      label: label || kind,
      score: Number.isFinite(Number(cmd.score)) ? Number(cmd.score) : null,
      verdict: cleanText(cmd.verdict, 40),
      note,
      scopeType: ['project', 'actor', 'work'].includes(cmd.scopeType) ? cmd.scopeType : 'project',
      scopeRef: safeKey(cmd.scopeRef || meta.projectId || 'default'),
      explanations: normalizeExplanations(cmd.explanations),
    };
    next.evalRecords = [...next.evalRecords, entry].slice(-MAX_FEEDBACK);
    next.rev += 1;
    return { ok: true, store: next, record: entry, summary: `已记录${entry.blind ? '盲测' : '非盲/主观'}证据「${entry.label}」` };
  }

  const scopeType = String(cmd.scopeType || '').trim();
  const scopeRef = safeKey(cmd.scopeRef || (scopeType === 'project' ? (meta.projectId || 'default') : ''));
  const scopeId = scopeStorageId(scopeType, scopeRef);
  if (!['project', 'actor', 'work'].includes(scopeType) || !scopeId) {
    return { ok: false, code: 'INVALID_SCOPE', status: 400 };
  }
  const cur = next.scopes[scopeId] || emptyScopeRecord(scopeType, scopeRef, cmd.label || `${scopeType}:${scopeRef}`);
  const expectedScopeRev = cmd.expectedScopeRev;
  if (expectedScopeRev !== undefined && Number(expectedScopeRev) !== cur.rev) {
    return { ok: false, code: 'STALE_SCOPE_PREFERENCE', status: 409, currentScopeRev: cur.rev };
  }

  if (op === 'toggle_scope') {
    if (typeof cmd.enabled !== 'boolean') return { ok: false, code: 'INVALID_TOGGLE', status: 400 };
    cur.enabled = cmd.enabled;
    cur.label = cleanText(cmd.label, 80) || cur.label;
    cur.rev += 1;
    cur.history = [...cur.history, {
      seq: cur.rev, op: 'toggle_scope', enabled: cmd.enabled, turn,
      explanations: normalizeExplanations(cmd.explanations || ['author_choice']),
      note: cleanText(cmd.note, MAX_NOTE_LEN),
    }].slice(-MAX_HISTORY);
    if (!cmd.enabled) {
      next.revocations = [...next.revocations, { scopeId, scopeType, scopeRef, op: 'disable', seq: cur.rev, turn }].slice(-MAX_REVOCATIONS);
    }
    next.scopes[scopeId] = cur;
    next.rev += 1;
    return { ok: true, store: next, scope: cur, summary: `${cur.label} 已${cmd.enabled ? '开启' : '停用'}` };
  }

  if (op === 'set_preference') {
    const dim = safeKey(cmd.dimension || 'style');
    const value = cleanText(cmd.value, MAX_VAL_LEN);
    if (!dim || !value) return { ok: false, code: 'INVALID_PREFERENCE', status: 400 };
    if (dim === 'style' && !VALID_STYLES.has(value)) return { ok: false, code: 'INVALID_STYLE_VALUE', status: 400 };
    if (!next.dimensions.some((d) => d.id === dim)) {
      if (next.dimensions.length >= MAX_DIMS) return { ok: false, code: 'DIMENSION_LIMIT', status: 400 };
      next.dimensions.push({
        id: dim, label: cleanText(cmd.dimensionLabel, 48) || dim, kind: 'free', options: [], description: '作者按需新增维度', builtin: false,
      });
    }
    const explanations = normalizeExplanations(cmd.explanations);
    const note = cleanText(cmd.note, MAX_NOTE_LEN);
    const previous = cur.values[dim] ? { ...cur.values[dim] } : null;
    cur.enabled = cmd.enabled === undefined ? true : cmd.enabled === true;
    cur.label = cleanText(cmd.label, 80) || cur.label;
    cur.rev += 1;
    const entry = { value, source: 'explicit', explanations, note, seq: cur.rev, turn, active: true };
    cur.values[dim] = entry;
    cur.history = [...cur.history, {
      seq: cur.rev, op: 'set_preference', dimension: dim, value, previous, explanations, note, turn,
    }].slice(-MAX_HISTORY);
    next.scopes[scopeId] = cur;
    next.rev += 1;
    return { ok: true, store: next, scope: cur, summary: `已设置 ${cur.label} 的 ${dim}=${value}` };
  }

  if (op === 'feedback') {
    const rating = String(cmd.rating || '').trim();
    if (!VALID_RATINGS.has(rating)) return { ok: false, code: 'INVALID_RATING', status: 400 };
    const dim = safeKey(cmd.dimension || 'style');
    const value = cleanText(cmd.value, MAX_VAL_LEN);
    const explanations = normalizeExplanations(cmd.explanations);
    const note = cleanText(cmd.note, MAX_NOTE_LEN);
    const targetRef = cleanText(cmd.targetRef, 96);
    const record = {
      id: `fb_${next.rev + 1}_${next.feedback.length + 1}`,
      scopeId, scopeType, scopeRef, rating, dimension: dim, value, explanations, note, targetRef,
      revoked: false, turn,
      factSnapshotHash: cleanText(cmd.factSnapshotHash, 80),
      evidenceType: 'subjective_feedback',
    };
    next.feedback = [...next.feedback, record].slice(-MAX_FEEDBACK);
    if (cmd.applyAsPreference === true && value && ['accept', 'adopt', 'modify'].includes(rating)) {
      if (dim === 'style' && !VALID_STYLES.has(value)) return { ok: false, code: 'INVALID_STYLE_VALUE', status: 400 };
      const previous = cur.values[dim] ? { ...cur.values[dim] } : null;
      cur.enabled = true;
      cur.rev += 1;
      cur.values[dim] = {
        value,
        source: `feedback:${rating}`,
        explanations,
        note,
        seq: cur.rev,
        turn,
        active: true,
        feedbackId: record.id,
      };
      cur.history = [...cur.history, {
        seq: cur.rev, op: 'feedback_apply', rating, dimension: dim, value, previous, explanations, note, turn, feedbackId: record.id,
      }].slice(-MAX_HISTORY);
      next.scopes[scopeId] = cur;
    }
    next.rev += 1;
    return { ok: true, store: next, scope: cur, feedback: record, summary: `已记录显式反馈（${rating}）` };
  }

  if (op === 'undo') {
    const last = cur.history.pop();
    if (!last) return { ok: false, code: 'NOTHING_TO_UNDO', status: 400 };
    cur.rev += 1;
    if (last.op === 'toggle_scope') {
      cur.enabled = !last.enabled;
    } else if (last.dimension) {
      if (last.previous) cur.values[last.dimension] = last.previous;
      else delete cur.values[last.dimension];
    }
    if (last.feedbackId) {
      next.feedback = next.feedback.map((f) => f.id === last.feedbackId ? { ...f, revoked: true, revokeReason: 'undo' } : f);
    }
    next.revocations = [
      ...next.revocations,
      { scopeId, scopeType, scopeRef, op: 'undo', undoneOp: last.op, seq: cur.rev, turn },
    ].slice(-MAX_REVOCATIONS);
    next.scopes[scopeId] = cur;
    next.rev += 1;
    return { ok: true, store: next, scope: cur, undone: last, summary: `已撤销 ${cur.label} 最近一次偏好变更` };
  }

  if (op === 'revoke_feedback') {
    const feedbackId = cleanText(cmd.feedbackId, 64);
    const idx = next.feedback.findIndex((f) => f.id === feedbackId);
    if (idx === -1) return { ok: false, code: 'FEEDBACK_NOT_FOUND', status: 404 };
    const fb = next.feedback[idx];
    if (fb.revoked) return { ok: false, code: 'ALREADY_REVOKED', status: 409 };
    next.feedback[idx] = { ...fb, revoked: true, revokeReason: 'author_revoke' };
    const targetScope = next.scopes[fb.scopeId];
    if (targetScope) {
      const revokedIds = new Set(
        next.feedback.filter((f) => f.scopeId === fb.scopeId && f.revoked).map((f) => f.id),
      );
      const activeHist = targetScope.history.filter((h) => !(h.op === 'feedback_apply' && h.feedbackId && revokedIds.has(h.feedbackId)));
      const hasMatchingHistory = targetScope.history.some((h) => h.op === 'feedback_apply' && h.feedbackId === feedbackId);
      const currentDim = targetScope.values[fb.dimension];
      const currentMatchesExact = currentDim?.feedbackId === feedbackId;
      const currentMatchesLegacy = !currentDim?.feedbackId
        && currentDim?.source === `feedback:${fb.rating}`
        && currentDim?.value === fb.value
        && !targetScope.history.some((h) => (
          h.op === 'feedback_apply'
          && h.dimension === fb.dimension
          && h.feedbackId
          && h.feedbackId !== feedbackId
          && !revokedIds.has(h.feedbackId)
        ));
      if (hasMatchingHistory || currentMatchesExact || currentMatchesLegacy) {
        const lastForDim = [...activeHist]
          .reverse()
          .find((h) => h.dimension === fb.dimension && (h.op === 'set_preference' || h.op === 'feedback_apply'));
        if (currentMatchesExact || currentMatchesLegacy) {
          if (lastForDim) {
            targetScope.values[fb.dimension] = {
              value: lastForDim.value,
              source: lastForDim.op === 'feedback_apply' ? `feedback:${lastForDim.rating}` : 'explicit',
              explanations: normalizeExplanations(lastForDim.explanations),
              note: cleanText(lastForDim.note, MAX_NOTE_LEN),
              seq: lastForDim.seq,
              turn: lastForDim.turn,
              active: true,
              ...(lastForDim.feedbackId ? { feedbackId: lastForDim.feedbackId } : {}),
            };
          } else {
            const removedEntry = [...targetScope.history].reverse().find((h) => h.op === 'feedback_apply' && h.feedbackId === feedbackId);
            if (removedEntry?.previous && (!removedEntry.previous.feedbackId || !revokedIds.has(removedEntry.previous.feedbackId))) {
              targetScope.values[fb.dimension] = { ...removedEntry.previous };
            } else {
              delete targetScope.values[fb.dimension];
            }
          }
          targetScope.rev += 1;
        } else if (hasMatchingHistory) {
          // Revoked an older feedback entry that is no longer the head value:
          // do NOT touch the newer active value, only keep the history chain honest.
          targetScope.history = activeHist;
          targetScope.rev += 1;
        }
        if (currentMatchesExact || currentMatchesLegacy) {
          targetScope.history = activeHist;
        }
      }
    }
    next.revocations = [...next.revocations, { scopeId: fb.scopeId, op: 'revoke_feedback', feedbackId, turn }].slice(-MAX_REVOCATIONS);
    next.rev += 1;
    return { ok: true, store: next, scope: targetScope || null, summary: `已撤回反馈 ${feedbackId}` };
  }

  if (op === 'clear_scope') {
    cur.values = {};
    cur.history = [];
    cur.enabled = false;
    cur.rev += 1;
    next.scopes[scopeId] = cur;
    next.revocations = [
      ...next.revocations,
      { scopeId, scopeType, scopeRef, op: 'clear_scope', seq: cur.rev, turn },
    ].slice(-MAX_REVOCATIONS);
    next.rev += 1;
    return { ok: true, store: next, scope: cur, summary: `已清空并停用 ${cur.label} 的偏好记录` };
  }

  return { ok: false, code: 'INVALID_OP', status: 400 };
}

export function computeFactsSnapshotHash(factsInput = {}) {
  const canonical = {
    fabula: Array.isArray(factsInput.fabula)
      ? factsInput.fabula.map((f) => ({
        id: f.id, tick: f.tick, fact: f.fact, visibility: f.visibility, knowers: [...(f.knowers || [])].sort(),
      }))
      : [],
    causalLinks: Array.isArray(factsInput.causalLinks)
      ? factsInput.causalLinks.map((l) => ({ id: l.id, from: l.from, to: l.to, kind: l.kind, visibility: l.visibility }))
      : [],
    scene: factsInput.scene || '',
    companion: factsInput.companion || '',
    visibleAction: factsInput.visibleAction || '',
  };
  return sha256Hex(canonical);
}

export function rankStoryCandidates({
  candidates = [],
  policy = null,
  factsSnapshot = {},
} = {}) {
  const factsHash = computeFactsSnapshotHash(factsSnapshot);
  const eff = policy?.effective || {};
  const preferredStyle = VALID_STYLES.has(eff.style) ? eff.style : 'auto';
  const pacing = String(eff.pacing || '');
  const dialogueDensity = String(eff.dialogue_density || '');
  const detailFocus = String(eff.detail_focus || '');

  const ranked = candidates.map((cand, index) => {
    let score = Number.isFinite(Number(cand.baseScore)) ? Number(cand.baseScore) : (100 - index * 5);
    const reasons = [];
    if (preferredStyle !== 'auto' && cand.style === preferredStyle) {
      score += 30;
      reasons.push(`匹配作者生效呈现偏向 style=${preferredStyle}（来源 ${policy?.provenance?.style?.scopeType || 'policy'}）`);
    } else if (preferredStyle !== 'auto' && cand.style && cand.style !== preferredStyle) {
      reasons.push(`保留备选风格 ${cand.style}（与当前偏好 ${preferredStyle} 不同，方便对比）`);
    }
    if (pacing && cand.tags?.includes(pacing)) {
      score += 8;
      reasons.push(`匹配节奏偏好 ${pacing}`);
    }
    if (dialogueDensity && cand.tags?.includes(dialogueDensity)) {
      score += 8;
      reasons.push(`匹配对白密度 ${dialogueDensity}`);
    }
    if (detailFocus && cand.tags?.includes(detailFocus)) {
      score += 8;
      reasons.push(`匹配细节侧重 ${detailFocus}`);
    }
    if (!reasons.length) {
      reasons.push('无生效偏好加权，按事实与边界默认排序');
    }
    return {
      ...cand,
      factsHash,
      score,
      reasons,
      hiddenFactsExposed: false,
    };
  });
  ranked.sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)));
  return {
    factsHash,
    policyStyle: preferredStyle,
    policyScope: policy?.activeScope?.scopeType || 'default',
    ranked,
  };
}

export function buildPolicyComparison({
  candidates = [],
  factsSnapshot = {},
  policyA,
  policyB,
  labelA = '策略 A',
  labelB = '策略 B',
} = {}) {
  const factsHashA = computeFactsSnapshotHash(factsSnapshot);
  const factsHashB = computeFactsSnapshotHash(factsSnapshot);
  const rankA = rankStoryCandidates({ candidates, policy: policyA, factsSnapshot });
  const rankB = rankStoryCandidates({ candidates, policy: policyB, factsSnapshot });
  const topA = rankA.ranked[0] || null;
  const topB = rankB.ranked[0] || null;
  return {
    offlineDeterministic: true,
    sameFactsHash: factsHashA === factsHashB,
    factsSnapshotHash: factsHashA,
    hiddenFactsExposed: false,
    labelA,
    labelB,
    policyA: {
      style: rankA.policyStyle,
      scope: rankA.policyScope,
      whyEffective: policyA?.whyEffective || [],
      topCandidateId: topA?.id || null,
      topCandidateLabel: topA?.label || '',
      ranked: rankA.ranked,
    },
    policyB: {
      style: rankB.policyStyle,
      scope: rankB.policyScope,
      whyEffective: policyB?.whyEffective || [],
      topCandidateId: topB?.id || null,
      topCandidateLabel: topB?.label || '',
      ranked: rankB.ranked,
    },
    diffSummary: topA?.id === topB?.id
      ? `相同事实下两种策略首位候选相同（${topA?.label || '无'}），但原因/说明已按各自策略分开标注。`
      : `相同事实（哈希 ${factsHashA.slice(0, 12)}）下首位候选变化：${labelA}→「${topA?.label || '无'}」；${labelB}→「${topB?.label || '无'}」。`,
    qualityClaimNotice: '此为离线确定性策略对比，不代表叙事文学质量已提升；文学质量提升须由盲测研究验证。',
  };
}

const STORY_WARNING_LABELS = Object.freeze({
  DANGLING_FORESHADOWS: '存在尚未回收的伏笔线索，建议核对后续回收安排。',
  NO_HIDDEN_FACT_FOR_IRONY: '戏剧反讽模式下缺乏非公开真相，无法形成信息差张力。',
  OMNISCIENT_RISK: '部分角色缺少认知盲区设置，存在全知视角风险。',
  STORY_GRID_INCOMPLETE: '场景结构五诫存在缺项，请补全核心戏剧要素。',
  MISSING_MCKEE_GAP: '缺乏期望与现实的裂隙，场景易流于无阻力对话。',
  CAUSAL_TIME_REVERSED: '因果起因时间晚于结果时间，请核对因果方向或事实拍号（呈现顺序仍可独立倒叙）。',
});

function formatStoryWarningMessage(w, fabulaMap = null) {
  if (typeof w === 'string') {
    const trimmed = w.trim();
    if (STORY_WARNING_LABELS[trimmed]) return STORY_WARNING_LABELS[trimmed];
    let out = trimmed
      .replace(/（CAUSAL_TIME_REVERSED）/g, '')
      .replace(/\(CAUSAL_TIME_REVERSED\)/g, '')
      .replace(/\bDANGLING_FORESHADOWS\b/g, STORY_WARNING_LABELS.DANGLING_FORESHADOWS)
      .replace(/\bCAUSAL_TIME_REVERSED\b/g, STORY_WARNING_LABELS.CAUSAL_TIME_REVERSED)
      .replace(/\bNO_HIDDEN_FACT_FOR_IRONY\b/g, STORY_WARNING_LABELS.NO_HIDDEN_FACT_FOR_IRONY)
      .replace(/\bOMNISCIENT_RISK\b/g, STORY_WARNING_LABELS.OMNISCIENT_RISK)
      .replace(/\bSTORY_GRID_INCOMPLETE\b/g, STORY_WARNING_LABELS.STORY_GRID_INCOMPLETE)
      .replace(/\bMISSING_MCKEE_GAP\b/g, STORY_WARNING_LABELS.MISSING_MCKEE_GAP)
      .replace(/\bf_act_[a-zA-Z0-9_]+\b/g, (id) => fabulaMap?.get(id) || '当前行动事件');
    out = out.replace(/\bf\d+\b/g, (id) => fabulaMap?.get(id) || '当前事实事件');
    return out;
  }
  if (!w || typeof w !== 'object') return '发现一条结构提醒，请核对当前场景设置。';
  const raw = w.message || w.msg || w.summary || w.reason || '';
  if (raw) return formatStoryWarningMessage(String(raw), fabulaMap);
  const code = String(w.code || '').trim();
  if (code && STORY_WARNING_LABELS[code]) return STORY_WARNING_LABELS[code];
  return '发现一条结构提醒，请核对当前场景设置。';
}

export function compileQualityPanelReport({
  storyAudit = null,
  causalReport = null,
  knowledgeViolations = [],
  storeRaw = null,
  historicalBlindSummary = null,
  fabula = null,
} = {}) {
  const store = ensurePreferenceStore(storeRaw);
  const fabulaMap = new Map();
  if (Array.isArray(fabula)) {
    for (const f of fabula) {
      if (!f || !f.id) continue;
      // Only map human-readable prose for public facts; never leak non-public/hidden fact text into quality report prose.
      if (f.public === false || f.visibility === 'author' || f.visibility === 'secret') {
        const idx = fabula.indexOf(f);
        fabulaMap.set(String(f.id), `非公开事实#${idx + 1}`);
        continue;
      }
      const label = cleanText(f.fact || f.text || f.title || f.label || f.summary || '', 48);
      if (label) fabulaMap.set(String(f.id), `「${label}」`);
    }
  }
  const extractTechnicalIds = (raw) => {
    const s = typeof raw === 'string'
      ? raw
      : String(raw?.message || raw?.msg || raw?.summary || raw?.reason || '');
    const ids = s.match(/\b(?:f\d+|f_act_[a-zA-Z0-9_]+|f_life_[a-zA-Z0-9_]+)\b/g) || [];
    return [...new Set(ids)];
  };
  const mechanicalViolations = [];
  if (storyAudit && typeof storyAudit === 'object') {
    for (const w of storyAudit.warnings || []) {
      const code = typeof w === 'object' && w ? cleanText(w.code, 64) : '';
      const rawText = typeof w === 'string' ? w : String(w?.message || w?.msg || w?.summary || w?.reason || '');
      const technicalIds = extractTechnicalIds(w);
      const msg = formatStoryWarningMessage(w, fabulaMap);
      mechanicalViolations.push({
        category: 'mechanical_violation',
        ...(code ? { code } : {}),
        ...(technicalIds.length ? { technicalIds, technicalDetail: rawText } : {}),
        message: msg,
      });
    }
    if (storyAudit.mechanics && storyAudit.mechanics.ok === false) {
      mechanicalViolations.push({ category: 'mechanical_violation', message: `场景力学未通过：${storyAudit.mechanics.summary || '缺少反转或阻力'}` });
    }
    for (const name of storyAudit.missingBlindSpots || []) {
      mechanicalViolations.push({ category: 'mechanical_violation', message: `角色缺少认知盲区设置：${name}` });
    }
  }
  const causalViolations = [];
  if (causalReport?.hasCycle) {
    const rawNodes = (causalReport.cycleNodes || []).map(String);
    const humanNodes = rawNodes.map((id) => fabulaMap.get(id) || id);
    causalViolations.push({
      category: 'causal_violation',
      technicalIds: rawNodes,
      message: `因果图存在环路：${humanNodes.join('、')}`,
    });
  }
  const knowViolations = (Array.isArray(knowledgeViolations) ? knowledgeViolations : [])
    .map((v) => ({ category: 'knowledge_violation', message: typeof v === 'string' ? v : String(v?.message || v?.code || '') }))
    .filter((v) => v.message);

  const subjectiveFeedback = store.feedback.slice(-20).map((f) => ({
    ...f,
    category: 'subjective_feedback',
  }));
  const blindEvidence = store.evalRecords.filter((e) => e.kind === 'blind_evidence' && e.blind);
  const unblindedEvidence = store.evalRecords.filter((e) => e.kind !== 'blind_evidence' || !e.blind);

  return {
    schema: 'p1.quality_report.v1',
    separatesObjectiveFromSubjective: true,
    mechanicalViolations,
    causalViolations,
    knowledgeViolations: knowViolations,
    subjectiveFeedback,
    blindEvidence,
    unblindedEvidence,
    historicalBlindRecord: historicalBlindSummary || {
      sourcePath: 'docs/review-10258726/blind.json',
      status: 'unavailable',
      readOnly: true,
      note: '未读取到历史盲测档案。',
    },
    honestyBanner: '严禁把作者主观偏好/非盲演示当作文学质量提升结论；机械/因果/知识越界与主观反馈分开展示，历史负向记录只读保留。',
  };
}

export function buildPreferencePromptBlock(policy, { characterPhilosophy = '' } = {}) {
  if (!policy || !policy.effective || Object.keys(policy.effective).length === 0) return '';
  const items = [];
  for (const [dim, val] of Object.entries(policy.effective)) {
    const p = policy.provenance?.[dim];
    const scopeLabel = p?.isLegacyFallback ? '旧版预设兜底' : (p?.ephemeral ? '单次临时' : (p?.scopeType || 'explicit'));
    const exps = (p?.explanations || []).join(',');
    items.push(`${dim}=${val} [${scopeLabel}; reason=${exps}]`);
  }
  const sep = characterPhilosophy
    ? '【隔离声明】以下仅为作者当前作用域的表达偏好，绝不等同于或覆盖角色立场/哲学：'
    : '【作者作用域偏好】';
  return `${sep} ${items.join('；')}。边界规则、未公开事实与角色自主权永远高于表达偏好。`;
}

// ============================================================================
// T24: Deterministic same-public-facts readable draft pairs & blinded review.
// Pure, zero IO, zero hidden-fact leakage, zero automatic preference writes.
// ============================================================================

const BLIND_ALLOWED_OUTCOMES = new Set(['prefer_left', 'prefer_right', 'tie', 'unsure']);

const SCENE_LABELS = Object.freeze({
  windblume_plaza: '风花广场',
  angels_share: '天使的馈赠',
  cathedral_steps: '西风大教堂石阶',
  good_hunter: '猎鹿人餐馆',
  floral_whisper: '花语小径',
  snow_cabin: '雪地小屋',
  lmanberg_ruins: '旧广场遗迹',
  prime_path: '主干道',
});

export const BLIND_PAIR_STYLE_LABELS = Object.freeze({
  subtle: '含蓄动作',
  direct: '明确对话',
  echo: '旧细节回响',
});

export const BLIND_PAIR_STATUS_LABELS = Object.freeze({
  blind_open: '盲评进行中',
  rated: '已提交盲评',
  adopted: '已采用为新作品',
  revoked: '已撤回',
});

export const BLIND_PAIR_OUTCOME_LABELS = Object.freeze({
  prefer_left: '倾向草稿甲',
  prefer_right: '倾向草稿乙',
  tie: '差不多',
  unsure: '无法判断',
});

export const QUALITY_CATEGORY_LABELS = Object.freeze({
  mechanical_violation: '机械/结构违规',
  causal_violation: '因果环路违规',
  knowledge_violation: '知识越界违规',
  subjective_feedback: '主观反馈（非盲）',
  blind_evidence: '盲测证据',
  unblinded_evidence: '非盲/对照记录',
});

export const RATING_OUTCOME_LABELS = Object.freeze({
  accept: '接受',
  adopt: '采纳',
  modify: '修改后采用',
  reject: '不采用',
  undo: '撤销',
  note: '仅备注',
});

export function humanizeSceneLabel(scene = '') {
  const raw = cleanText(scene || '', 64);
  if (!raw) return '当前场景';
  if (Object.hasOwn(SCENE_LABELS, raw)) return SCENE_LABELS[raw];
  return /[\u4e00-\u9fa5]/.test(raw) ? raw : '当前场景';
}

function normalizePublicFactLines(factsSnapshot = {}) {
  const list = Array.isArray(factsSnapshot.fabula) ? factsSnapshot.fabula : [];
  const safe = list
    .filter((f) => f && f.visibility === 'public' && typeof f.fact === 'string' && f.fact.trim())
    .slice(0, 4)
    .map((f) => ({
      id: cleanText(f.id || 'fact', 48),
      tick: Number.isFinite(Number(f.tick)) ? Number(f.tick) : 0,
      fact: cleanText(f.fact.replace(/\s+/g, ' '), 120),
    }));
  return safe;
}

function renderBoundedDraftText({
  style = 'subtle',
  scene = '',
  companion = '',
  visibleAction = '',
  factLines = [],
} = {}) {
  const place = humanizeSceneLabel(scene || '当前场景');
  const partner = cleanText(companion || '同行者', 32) || '同行者';
  const action = cleanText(visibleAction || '停下脚步观察周围', 90) || '停下脚步观察周围';
  const firstFact = factLines[0]?.fact || '眼下能确认的只有彼此此刻留在场中的公开线索。';
  const secondFact = factLines[1]?.fact || '';
  const extraCount = Math.max(0, factLines.length - 2);
  const extraNote = extraCount > 0 ? `除此之外，另有 ${extraCount} 条已公开记录暂时留在账面边缘。` : '';

  if (style === 'direct') {
    const lines = [
      `地点在「${place}」。你刚做出「${action}」，${partner}没有绕弯，立刻把话挑明。`,
      `“先说清楚眼前已经公开的事：${firstFact}”`,
      secondFact ? `“还有一条也摆在明面上：${secondFact}”` : '“目前公开能核对的就这些，未证实的部分我们先不下定论。”',
      extraNote ? `${partner}指了指记录：“${extraNote}”` : '',
      `“接下来怎么处理，由你决定。”${partner}直视着你，留出明确的选择空间。`,
    ].filter(Boolean);
    return lines.join('\n');
  }

  if (style === 'echo') {
    const lines = [
      `「${place}」的风略微停了一拍。你「${action}」的动静还没散去，旧物与先前的线索便重新映在眼前。`,
      `先前公开留下的那一笔仍在这里——「${firstFact}」`,
      secondFact ? `与之呼应的另一条公开记录也未被抹去：「${secondFact}」` : '除此以外，再没有多余的旧话可以随意补写。',
      extraNote,
      `${partner}垂眼看了片刻，把那段已经公开的痕迹原样留着，没有替你添上一笔新的解释。`,
    ].filter(Boolean);
    return lines.join('\n');
  }

  // Default: subtle
  const lines = [
    `「${place}」一时安静下来。随着你「${action}」，${partner}只在原地停了半拍，目光掠过场面。`,
    `眼前能看见的公开事实并未改动：${firstFact}`,
    secondFact ? `隔着一点距离，另一处公开细节同样清晰——${secondFact}` : '其余尚无定论的动静，谁也没有替彼此说破。',
    extraNote,
    `${partner}微微侧开身子，把下一步的空档留给了你，没有催促，也没有替你拿主意。`,
  ].filter(Boolean);
  return lines.join('\n');
}

export function generateSameFactsDraftPair({
  factsSnapshot = {},
  styleA = '',
  styleB = '',
  action = '',
  projectId = 'default',
  actorId = '',
  workId = '',
  workBaseRev = 0,
  sceneRef = '',
  sceneLabel = '',
  rulesRev = BLIND_PAIR_RULES_REV,
  providerRev = BLIND_PAIR_PROVIDER_REV,
  swapOverride = undefined,
} = {}) {
  const ALLOWED_BLIND_STYLES = ['subtle', 'direct', 'echo'];
  let safeStyleA = VALID_STYLES.has(styleA) && styleA !== 'auto' ? styleA : '';
  let safeStyleB = VALID_STYLES.has(styleB) && styleB !== 'auto' ? styleB : '';
  if (!safeStyleA && !safeStyleB) {
    // Select two distinct styles securely without leaking default ordering.
    const i = randomInt(0, ALLOWED_BLIND_STYLES.length);
    const j = (i + 1 + randomInt(0, ALLOWED_BLIND_STYLES.length - 1)) % ALLOWED_BLIND_STYLES.length;
    safeStyleA = ALLOWED_BLIND_STYLES[i];
    safeStyleB = ALLOWED_BLIND_STYLES[j];
  } else {
    if (!safeStyleA) safeStyleA = safeStyleB === 'subtle' ? 'direct' : 'subtle';
    if (!safeStyleB || safeStyleB === safeStyleA) safeStyleB = safeStyleA === 'subtle' ? 'direct' : 'subtle';
  }

  const normalizedFacts = {
    fabula: Array.isArray(factsSnapshot.fabula) ? factsSnapshot.fabula : [],
    causalLinks: Array.isArray(factsSnapshot.causalLinks) ? factsSnapshot.causalLinks : [],
    scene: cleanText(sceneRef || factsSnapshot.scene || '', 64),
    companion: cleanText(factsSnapshot.companion || '', 48),
    visibleAction: cleanText(action || factsSnapshot.visibleAction || '继续观察眼前的情况', 120),
  };
  const resolvedSceneLabel = cleanText(sceneLabel || factsSnapshot.sceneLabel || '', 48)
    || humanizeSceneLabel(normalizedFacts.scene);
  const factsHash = computeFactsSnapshotHash(normalizedFacts);
  const factLines = normalizePublicFactLines(normalizedFacts);
  const baseTask = {
    kind: 'same_public_facts_draft_pair',
    scene: resolvedSceneLabel,
    sceneRef: normalizedFacts.scene || '',
    companion: normalizedFacts.companion || '同行者',
    visibleAction: normalizedFacts.visibleAction,
    publicFactIds: factLines.map((f) => f.id),
    publicFactCount: factLines.length,
    boundedTaskNote: '两份草稿使用完全相同的公开事实快照与同一行动指令，仅改变表达方式；不写入世界状态、不改变RP记录。',
  };

  const makeDraft = (style) => {
    const text = renderBoundedDraftText({
      style,
      scene: resolvedSceneLabel,
      companion: normalizedFacts.companion,
      visibleAction: normalizedFacts.visibleAction,
      factLines,
    });
    const contentHash = sha256Hex({ style, factsHash, rulesRev, providerRev, text });
    const candidateId = `draft_${contentHash.slice(0, 12)}`;
    return {
      candidateId,
      style,
      label: BLIND_PAIR_STYLE_LABELS[style] || '含蓄动作',
      reason: style === 'direct'
        ? '用直白对话陈述同一组公开事实并保留选择。'
        : (style === 'echo' ? '回响同一组已公开线索，不杜撰新秘密。' : '用停顿与可见动作承接同一组公开事实。'),
      text,
      contentHash,
      factsHash,
      charCount: text.length,
      rulesRev,
      providerRev,
      hiddenFactsExposed: false,
    };
  };

  const draftA = makeDraft(safeStyleA);
  const draftB = makeDraft(safeStyleB);

  // Secure CSPRNG swap avoids deterministic position hints while keeping optional swapOverride for unit tests.
  const swap = typeof swapOverride === 'boolean' ? swapOverride : (randomInt(0, 2) === 1);
  const left = swap ? draftB : draftA;
  const right = swap ? draftA : draftB;

  const pairId = `pair_${sha256Hex({
    factsHash,
    leftHash: left.contentHash,
    rightHash: right.contentHash,
    projectId: cleanText(projectId, 64),
    actorId: cleanText(actorId, 64),
    workId: cleanText(workId, 64),
    workBaseRev: Number.isSafeInteger(Number(workBaseRev)) ? Number(workBaseRev) : 0,
    rulesRev,
    providerRev,
  }).slice(0, 16)}`;

  return {
    schema: BLIND_PAIR_SCHEMA,
    pairId,
    status: 'blind_open',
    projectId: cleanText(projectId, 64) || 'default',
    actorId: cleanText(actorId, 64) || '',
    workId: cleanText(workId, 64) || '',
    workBaseRev: Number.isSafeInteger(Number(workBaseRev)) ? Number(workBaseRev) : 0,
    sceneRef: normalizedFacts.scene,
    sceneLabel: resolvedSceneLabel,
    factsHash,
    rulesRev,
    providerRev,
    baseTask,
    publicFactsUsed: factLines,
    distinctText: draftA.text !== draftB.text && draftA.contentHash !== draftB.contentHash,
    sameFactsHash: draftA.factsHash === draftB.factsHash && draftA.factsHash === factsHash,
    offlineDeterministic: true,
    persistedToWorld: false,
    autoPreferenceWrite: false,
    qualityClaimNotice: '同事实草稿对比仅用于结构与盲评流程验证，不代表文学质量已提升。',
    slots: {
      left: {
        slot: 'left', displayLabel: '草稿甲', candidateId: left.candidateId,
        contentHash: left.contentHash, factsHash: left.factsHash, text: left.text, charCount: left.charCount,
      },
      right: {
        slot: 'right', displayLabel: '草稿乙', candidateId: right.candidateId,
        contentHash: right.contentHash, factsHash: right.factsHash, text: right.text, charCount: right.charCount,
      },
    },
    sealedMapping: {
      left: { candidateId: left.candidateId, style: left.style, label: left.label, reason: left.reason, contentHash: left.contentHash },
      right: {
        candidateId: right.candidateId, style: right.style, label: right.label,
        reason: right.reason, contentHash: right.contentHash,
      },
      orderMethod: typeof swapOverride === 'boolean' ? 'test_override' : 'csprng',
      swapped: swap,
    },
    review: null,
  };
}

export function sanitizeBlindPairView(pair) {
  if (!pair || typeof pair !== 'object') return null;
  const unblinded = pair.status === 'rated' || pair.status === 'adopted';
  const revoked = pair.status === 'revoked';
  const isRevealed = unblinded && !revoked;
  const sceneLabel = cleanText(pair.sceneLabel || pair.baseTask?.scene || '', 48)
    || humanizeSceneLabel(pair.sceneRef || pair.baseTask?.sceneRef || '');
  const baseTask = pair.baseTask && typeof pair.baseTask === 'object'
    ? { ...pair.baseTask, scene: sceneLabel }
    : { kind: 'same_public_facts_draft_pair', scene: sceneLabel };
  const redactCandidateId = (slotKey, rawId) => {
    if (isRevealed) return rawId;
    const h = String(pair.slots?.[slotKey]?.contentHash || '').slice(0, 12);
    return h ? `draft_${h}` : 'draft_blind';
  };
  const base = {
    schema: pair.schema || BLIND_PAIR_SCHEMA,
    pairId: pair.pairId,
    status: pair.status,
    statusLabel: BLIND_PAIR_STATUS_LABELS[pair.status] || '盲评记录',
    projectId: pair.projectId,
    actorId: pair.actorId || '',
    workId: pair.workId || '',
    workBaseRev: Number(pair.workBaseRev) || 0,
    sceneRef: pair.sceneRef || '',
    sceneLabel,
    factsHash: pair.factsHash,
    rulesRev: pair.rulesRev || BLIND_PAIR_RULES_REV,
    providerRev: pair.providerRev || BLIND_PAIR_PROVIDER_REV,
    baseTask,
    publicFactsUsed: pair.publicFactsUsed || [],
    distinctText: Boolean(pair.distinctText),
    sameFactsHash: Boolean(pair.sameFactsHash),
    offlineDeterministic: true,
    persistedToWorld: false,
    autoPreferenceWrite: false,
    unblinded: isRevealed,
    revoked,
    qualityClaimNotice: pair.qualityClaimNotice || '同事实草稿对比仅用于结构与盲评流程验证，不代表文学质量已提升。',
    slots: {
      left: {
        slot: 'left',
        displayLabel: '草稿甲',
        candidateId: redactCandidateId('left', pair.slots?.left?.candidateId),
        contentHash: pair.slots?.left?.contentHash,
        factsHash: pair.slots?.left?.factsHash,
        text: pair.slots?.left?.text,
        charCount: pair.slots?.left?.charCount || 0,
        ...(isRevealed && pair.sealedMapping?.left ? {
          revealedStyle: pair.sealedMapping.left.style,
          revealedLabel: pair.sealedMapping.left.label,
          revealedReason: pair.sealedMapping.left.reason,
        } : {}),
      },
      right: {
        slot: 'right',
        displayLabel: '草稿乙',
        candidateId: redactCandidateId('right', pair.slots?.right?.candidateId),
        contentHash: pair.slots?.right?.contentHash,
        factsHash: pair.slots?.right?.factsHash,
        text: pair.slots?.right?.text,
        charCount: pair.slots?.right?.charCount || 0,
        ...(isRevealed && pair.sealedMapping?.right ? {
          revealedStyle: pair.sealedMapping.right.style,
          revealedLabel: pair.sealedMapping.right.label,
          revealedReason: pair.sealedMapping.right.reason,
        } : {}),
      },
    },
    review: pair.review ? {
      ...pair.review,
      outcomeLabel: BLIND_PAIR_OUTCOME_LABELS[pair.review.outcome] || '已评定',
      winnerSlotLabel: pair.review.winnerSlot === 'left'
        ? '草稿甲'
        : (pair.review.winnerSlot === 'right' ? '草稿乙' : '无'),
    } : null,
    adoptedWork: pair.adoptedWork ? { ...pair.adoptedWork } : null,
  };
  if (isRevealed && pair.sealedMapping) {
    base.revealedMapping = {
      left: { ...pair.sealedMapping.left },
      right: { ...pair.sealedMapping.right },
      swapped: Boolean(pair.sealedMapping.swapped),
    };
  }
  return base;
}

export function registerBlindPairInStore(storeRaw, pair) {
  const store = ensurePreferenceStore(storeRaw);
  const next = structuredClone(store);
  const idx = next.blindPairs.findIndex((p) => p && p.pairId === pair.pairId);
  if (idx >= 0) {
    next.blindPairs[idx] = pair;
    return { ok: true, store: next, pair, existed: true };
  }
  next.blindPairs = [...next.blindPairs, pair].slice(-MAX_BLIND_PAIRS);
  next.rev += 1;
  return { ok: true, store: next, pair, existed: false };
}

export function applyBlindPairRating(storeRaw, cmd = {}, {
  currentFactsHash = '',
  currentWorkRev = 0,
  projectId = 'default',
  turn = 0,
} = {}) {
  const store = ensurePreferenceStore(storeRaw);
  const next = structuredClone(store);
  const pairId = cleanText(cmd.pairId, 64);
  const idx = next.blindPairs.findIndex((p) => p && p.pairId === pairId);
  if (idx === -1) return { ok: false, status: 404, code: 'PAIR_NOT_FOUND' };
  const pair = next.blindPairs[idx];
  if (pair.projectId !== projectId) return { ok: false, status: 403, code: 'FOREIGN_PROJECT_SCOPE' };
  if (pair.status === 'revoked') return { ok: false, status: 409, code: 'PAIR_REVOKED' };
  if (pair.status === 'rated' || pair.status === 'adopted') return { ok: false, status: 409, code: 'PAIR_ALREADY_RATED' };

  if (currentFactsHash && pair.factsHash !== currentFactsHash) {
    return { ok: false, status: 409, code: 'STALE_FACTS_SNAPSHOT', expectedFactsHash: pair.factsHash, currentFactsHash };
  }
  if (cmd.expectedFactsHash && cmd.expectedFactsHash !== pair.factsHash) {
    return { ok: false, status: 409, code: 'STALE_FACTS_SNAPSHOT', expectedFactsHash: pair.factsHash };
  }
  if (pair.workId && Number(currentWorkRev) !== Number(pair.workBaseRev)) {
    return { ok: false, status: 409, code: 'STALE_WORK_VERSION', expectedWorkBaseRev: pair.workBaseRev, currentWorkRev };
  }
  if (cmd.expectedWorkBaseRev !== undefined && Number(cmd.expectedWorkBaseRev) !== Number(pair.workBaseRev)) {
    return { ok: false, status: 409, code: 'STALE_WORK_VERSION', expectedWorkBaseRev: pair.workBaseRev };
  }

  const outcome = String(cmd.outcome || '').trim();
  if (!BLIND_ALLOWED_OUTCOMES.has(outcome)) {
    return { ok: false, status: 400, code: 'INVALID_BLIND_OUTCOME' };
  }
  const note = cleanText(cmd.note, MAX_NOTE_LEN);
  const explanations = normalizeExplanations(cmd.explanations);
  const winnerSlot = outcome === 'prefer_left' ? 'left' : (outcome === 'prefer_right' ? 'right' : null);
  const winnerMeta = winnerSlot ? pair.sealedMapping?.[winnerSlot] : null;
  const evalId = `ev_${next.rev + 1}_${next.evalRecords.length + 1}`;

  const evalEntry = {
    id: evalId,
    kind: 'blind_evidence',
    blind: true,
    historical: false,
    pairId: pair.pairId,
    outcome,
    winnerSlot,
    winnerCandidateId: winnerMeta?.candidateId || null,
    winnerStyle: winnerMeta?.style || null,
    candidateIds: [pair.slots.left.candidateId, pair.slots.right.candidateId],
    contentHashes: {
      left: pair.slots.left.contentHash,
      right: pair.slots.right.contentHash,
    },
    factsHash: pair.factsHash,
    rulesRev: pair.rulesRev,
    providerRev: pair.providerRev,
    scopeType: pair.workId ? 'work' : (pair.actorId ? 'actor' : 'project'),
    scopeRef: pair.workId || pair.actorId || pair.projectId,
    projectId: pair.projectId,
    actorId: pair.actorId || null,
    workId: pair.workId || null,
    workBaseRev: Number(pair.workBaseRev) || 0,
    unblindedAtTurn: turn,
    mappingSnapshot: structuredClone(pair.sealedMapping),
    label: `盲评记录：${BLIND_PAIR_OUTCOME_LABELS[outcome] || '已评定'}`,
    verdict: outcome,
    verdictLabel: BLIND_PAIR_OUTCOME_LABELS[outcome] || '已评定',
    score: outcome === 'tie' ? 0 : (outcome === 'unsure' ? null : 1),
    note,
    explanations,
    revoked: false,
    autoPreferenceWrite: false,
  };

  pair.status = 'rated';
  pair.review = {
    evalId,
    outcome,
    winnerSlot,
    winnerCandidateId: evalEntry.winnerCandidateId,
    winnerStyle: evalEntry.winnerStyle,
    note,
    explanations,
    turn,
    factsHash: pair.factsHash,
    workBaseRev: Number(pair.workBaseRev) || 0,
    revoked: false,
  };
  next.blindPairs[idx] = pair;
  next.evalRecords = [...next.evalRecords, evalEntry].slice(-MAX_FEEDBACK);
  next.rev += 1;

  return {
    ok: true,
    store: next,
    pair,
    evalRecord: evalEntry,
    summary: `已提交盲评（${BLIND_PAIR_OUTCOME_LABELS[outcome] || '已评定'}），已解盲显示对应方式；未自动写入偏好。`,
  };
}

export function revokeBlindPairEval(storeRaw, cmd = {}, { projectId = 'default', turn = 0 } = {}) {
  const store = ensurePreferenceStore(storeRaw);
  const next = structuredClone(store);
  const pairId = cleanText(cmd.pairId, 64);
  const idx = next.blindPairs.findIndex((p) => p && p.pairId === pairId);
  if (idx === -1) return { ok: false, status: 404, code: 'PAIR_NOT_FOUND' };
  const pair = next.blindPairs[idx];
  if (pair.projectId !== projectId) return { ok: false, status: 403, code: 'FOREIGN_PROJECT_SCOPE' };
  if (pair.status === 'revoked') return { ok: false, status: 409, code: 'ALREADY_REVOKED' };

  const evalId = pair.review?.evalId || null;
  pair.status = 'revoked';
  if (pair.review) pair.review = { ...pair.review, revoked: true, revokeReason: 'author_revoke' };
  next.blindPairs[idx] = pair;
  if (evalId) {
    next.evalRecords = next.evalRecords.map((ev) => (
      ev && ev.id === evalId ? { ...ev, revoked: true, revokeReason: 'author_revoke' } : ev
    ));
  }
  next.revocations = [
    ...next.revocations,
    {
      scopeId: pair.workId ? `work:${pair.workId}` : (pair.actorId ? `actor:${pair.actorId}` : `project:${projectId}`),
      op: 'revoke_blind_eval', pairId, evalId, turn,
    },
  ].slice(-MAX_REVOCATIONS);
  next.rev += 1;
  return {
    ok: true,
    store: next,
    pair,
    revokedEvalId: evalId,
    summary: `已撤回本次盲评记录（未修改任何偏好或旧作）。`,
  };
}
