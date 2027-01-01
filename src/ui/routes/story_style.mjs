import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  PREF_KV_KEY,
  PREF_RECEIPT_DOMAIN,
  DEFAULT_DIMENSIONS,
  EXPLANATION_TAGS,
  RATING_OUTCOMES,
  BLIND_PAIR_STATUS_LABELS,
  BLIND_PAIR_OUTCOME_LABELS,
  BLIND_PAIR_STYLE_LABELS,
  QUALITY_CATEGORY_LABELS,
  RATING_OUTCOME_LABELS,
  humanizeSceneLabel,
  ensurePreferenceStore,
  resolveEffectivePreferencePolicy,
  applyPreferenceCommand,
  rankStoryCandidates,
  buildPolicyComparison,
  compileQualityPanelReport,
  computeFactsSnapshotHash,
  generateSameFactsDraftPair,
  sanitizeBlindPairView,
  registerBlindPairInStore,
  applyBlindPairRating,
  revokeBlindPairEval,
} from '../../core/author_preference.mjs';
import { actorBinding } from '../../core/actor_identity.mjs';
import { checkTurn, persistReceipt, runEpoch } from './turn_receipts.mjs';
import { planScene } from '../../core/story_compass.mjs';
import { makeBoard } from '../../core/direction.mjs';
import { handleBoard } from './board_routes.mjs';
import { companionIdentity, companionView, DEFAULT_LOCATIONS } from '../../core/rp_engine.mjs';
import { DSMP_LOCATIONS } from '../../core/presets.mjs';
import { auditStoryProcess, inspectCausalOrder, projectStoryForObserver, createStoryProcessState } from '../../core/story_process.mjs';
import { evaluateModuleGate } from '../../core/module_runtime.mjs';

const styles = ['subtle','direct','echo'];
const scopeOf = rp => rp?.preset || 'windblume';

function activeProjectId(ctx) {
  const id = ctx.getKv('rp_projects_index')?.activeId;
  return typeof id === 'string' && id ? id : 'default';
}

function getStudioActors(ctx) {
  const studio = ctx.getKv('unified_studio_state') || {};
  return Object.values(studio.actors || {}).filter((a) => a && typeof a === 'object' && a.id);
}

function getPresetLocations(rp) {
  return scopeOf(rp) === 'dsmp_s2' ? DSMP_LOCATIONS : DEFAULT_LOCATIONS;
}

function getEffectiveRp(ctx) {
  return ctx.getKv('rp_mainline_state') || {
    preset: 'windblume', scene: 'windblume_plaza', companion: '温迪', turn: 0, history: [], relationships: {},
  };
}

export function resolveCanonicalActorId(ctx, rp, rawActorId = '') {
  const input = typeof rawActorId === 'string' ? rawActorId.trim() : '';
  if (!input) return { ok: true, actorId: '', matchedFrom: '' };
  const actors = getStudioActors(ctx);
  const rels = rp?.relationships || {};

  // 1. Direct studio actor card id -> canonical actorBinding (e.g. oc_wendy -> venti).
  const byCardId = actors.filter((a) => a.id === input);
  if (byCardId.length === 1) {
    const card = byCardId[0];
    const bound = actorBinding(card);
    if (!bound) return { ok: false, code: 'AMBIGUOUS_ACTOR_ID', status: 409, reason: `角色卡 ${input} 未绑定唯一稳定标识。` };
    // Detect alias collision: two distinct cards claiming the same canonical binding.
    const collisions = actors.filter((a) => actorBinding(a) === bound);
    if (collisions.length > 1) {
      return { ok: false, code: 'AMBIGUOUS_ACTOR_ID', status: 409, reason: `存在多个角色卡绑定到同一标识 ${bound}。` };
    }
    return { ok: true, actorId: bound, matchedFrom: input };
  }

  // 2. Canonical binding or relationship id (e.g. venti, jean, diluc).
  const byBinding = actors.filter((a) => actorBinding(a) === input);
  if (byBinding.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_ACTOR_ID', status: 409, reason: `标识 ${input} 对应多个角色卡，请指定唯一角色。` };
  }
  if (byBinding.length === 1 || Object.hasOwn(rels, input)) {
    return { ok: true, actorId: input, matchedFrom: input };
  }

  // 2b. Starter card alias fallback even when studio actor cards have not been seeded yet.
  const starterBound = actorBinding({ id: input });
  if (starterBound && starterBound !== input) {
    const starterCollisions = actors.filter((a) => actorBinding(a) === starterBound);
    if (starterCollisions.length > 1) {
      return { ok: false, code: 'AMBIGUOUS_ACTOR_ID', status: 409, reason: `存在多个角色卡绑定到同一标识 ${starterBound}。` };
    }
    return { ok: true, actorId: starterBound, matchedFrom: input };
  }

  // 3. Name match only when strictly unambiguous across both studio actors and relationships.
  const norm = input.toLowerCase();
  const cardByName = actors.filter((a) => String(a.name || '').trim().toLowerCase() === norm);
  const relByName = Object.entries(rels).filter(([, n]) => String(n?.name || '').trim().toLowerCase() === norm);
  const candidateBindings = new Set();
  for (const c of cardByName) {
    const b = actorBinding(c);
    if (b) candidateBindings.add(b);
  }
  for (const [id] of relByName) candidateBindings.add(id);
  if (cardByName.length > 1 || relByName.length > 1 || candidateBindings.size > 1) {
    return { ok: false, code: 'AMBIGUOUS_ACTOR_ID', status: 409, reason: `存在同名角色「${input}」，请使用稳定角色 ID。` };
  }
  if (candidateBindings.size === 1) {
    const [bound] = candidateBindings;
    return { ok: true, actorId: bound, matchedFrom: input };
  }

  // Preserve explicit unknown actorId for read-only lookups? Reject only when strictly ambiguous or unknown on scoped write.
  return { ok: true, actorId: input, matchedFrom: input, unknown: true };
}

function validateWorkScope(ctx, projectId, preset, workId = '') {
  const id = typeof workId === 'string' ? workId.trim() : '';
  if (!id) return { ok: true, workId: '' };
  const workIndex = ctx.getKv('director_work_index') || {};
  const entry = workIndex[id];
  if (!entry) return { ok: false, code: 'WORK_NOT_FOUND', status: 404 };
  if (entry.projectId !== projectId || entry.preset !== preset) {
    return { ok: false, code: 'FOREIGN_WORK_SCOPE', status: 403 };
  }
  return { ok: true, workId: id, entry };
}

function validateSceneScope(ctx, rp, sceneRef = '') {
  const ref = typeof sceneRef === 'string' ? sceneRef.trim() : '';
  if (!ref) return { ok: true, sceneRef: '' };
  const presetLocs = getPresetLocations(rp);
  if (presetLocs.some((l) => l.id === ref)) return { ok: true, sceneRef: ref };
  const studio = ctx.getKv('unified_studio_state') || {};
  const scenes = studio.scenes || {};
  if (Array.isArray(scenes) ? scenes.some((s) => s?.id === ref) : Object.hasOwn(scenes, ref)) {
    return { ok: true, sceneRef: ref };
  }
  return { ok: false, code: 'INVALID_SCENE_REF', status: 400 };
}

function validatePreferenceCommandPayload(body, projectId, epoch) {
  const commandId = body?.commandId ?? body?.requestId;
  if (typeof commandId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(commandId)) {
    return { ok: false, status: 400, code: 'INVALID_COMMAND_ID' };
  }
  if (typeof body?.projectId !== 'string' || !body.projectId.trim()) {
    return { ok: false, status: 400, code: 'MISSING_PROJECT_ID' };
  }
  if (body.projectId !== projectId) {
    return { ok: false, status: 409, code: 'STALE_PROJECT' };
  }
  if (typeof body?.epoch !== 'string' || !body.epoch.trim()) {
    return { ok: false, status: 400, code: 'MISSING_EPOCH' };
  }
  if (body.epoch !== epoch) {
    return { ok: false, status: 409, code: 'STALE_RUN' };
  }
  return { ok: true, commandId, projectId: body.projectId, epoch: body.epoch };
}

function readHistoricalBlindSummary() {
  try {
    const abs = resolve(process.cwd(), 'docs/review-10258726/blind.json');
    const raw = JSON.parse(readFileSync(abs, 'utf8'));
    const cards = Array.isArray(raw?.cards) ? raw.cards : [];
    const filled = cards.filter((c) => typeof c?.text === 'string' && c.text.trim().length > 0).length;
    const blank = cards.length - filled;
    let keyCost = null;
    try {
      const key = JSON.parse(readFileSync(resolve(process.cwd(), 'docs/review-10258726/key.json'), 'utf8'));
      keyCost = key?.cost || null;
    } catch {
      keyCost = null;
    }
    return {
      sourcePath: 'docs/review-10258726/blind.json',
      status: 'read_only_historical',
      readOnly: true,
      cardCount: cards.length,
      filledCount: filled,
      blankCount: blank,
      failedRequests: keyCost?.failed ?? null,
      note: `历史盲测原始档案只读保留：共 ${cards.length} 张卡（已填正文 ${filled} / 空白 ${blank}`
        + `${keyCost?.failed != null ? `，失败请求 ${keyCost.failed}` : ''}）。不得据此宣称当前文学质量已提升。`,
    };
  } catch {
    return {
      sourcePath: 'docs/review-10258726/blind.json',
      status: 'unavailable',
      readOnly: true,
      note: '当前未读到历史盲测原始档案，不作质量提升结论。',
    };
  }
}

export function storyStyle(ctx, rp, opts = {}) {
  const scope = scopeOf(rp);
  const projectId = opts.projectId || activeProjectId(ctx);
  const saved = ctx.getKv(`story_style:${scope}`) || {};
  const counts = {subtle:0,direct:0,echo:0};
  const history = saved.history || [];
  for (const item of history) if (styles.includes(item.style)) counts[item.style]++;
  const latest = history.at(-1)?.style;
  const legacyEnabled = saved.enabled === true;
  const legacyPreferred = legacyEnabled ? latest || 'auto' : 'auto';
  const legacyProfile = {
    scope, enabled: legacyEnabled, history, counts, preferred: legacyPreferred, rev: saved.rev || 0,
    isLegacyFallback: true,
    honestLabel: '旧版剧本级预设（仅兜底回退，未自动跨工程/跨角色迁移）',
  };
  const prefStore = ensurePreferenceStore(ctx.getKv(PREF_KV_KEY, null));
  const rawActorId = typeof opts.actorId === 'string' ? opts.actorId.trim() : '';
  const actorRes = rawActorId ? resolveCanonicalActorId(ctx, rp, rawActorId) : { ok: true, actorId: '' };
  const actorId = actorRes.ok ? actorRes.actorId : '';
  const workId = typeof opts.workId === 'string' ? opts.workId.trim() : '';
  const sceneRef = typeof opts.sceneRef === 'string' ? opts.sceneRef.trim() : '';
  const resolvedPolicy = resolveEffectivePreferencePolicy(prefStore, {
    projectId,
    actorId,
    workId,
    sceneRef,
    preset: scope,
    legacyProfile,
    requestOverride: opts.requestOverride || null,
    useLegacyFallback: opts.useLegacyFallback !== false,
  });
  const hasExplicit = resolvedPolicy.status === 'active' && !resolvedPolicy.activeScope?.isLegacyFallback;
  const effectiveEnabled = hasExplicit || legacyEnabled;
  const hasExplicitStyleOverride = resolvedPolicy.provenance?.style && !resolvedPolicy.provenance.style.isLegacyFallback;
  const effectivePreferred = hasExplicitStyleOverride
    ? resolvedPolicy.preferredStyle
    : (resolvedPolicy.preferredStyle !== 'auto' ? resolvedPolicy.preferredStyle : legacyPreferred);
  return {
    ok: true,
    scope,
    projectId,
    enabled: effectiveEnabled,
    history,
    counts,
    preferred: effectivePreferred,
    rev: saved.rev || 0,
    legacyPreset: legacyProfile,
    preferenceStoreRev: prefStore.rev,
    policy: resolvedPolicy,
  };
}

export function chooseStyle(input, profile) {
  const styleProv = profile?.policy?.provenance?.style;
  if (styleProv?.scopeType === 'request' && [...styles, 'auto'].includes(profile.policy.preferredStyle)) {
    return profile.policy.preferredStyle;
  }
  if (styles.includes(input)) return input;
  if (styleProv && [...styles, 'auto'].includes(profile.policy.preferredStyle)) {
    return profile.policy.preferredStyle;
  }
  return profile?.preferred || 'auto';
}

export function resolveTurnPreferencePolicy(ctx, rp, {
  actorId = '',
  workId = '',
  sceneRef = '',
  requestStyle = undefined,
  requestPreferenceOverride = null,
  requestDimensions = null,
  requestExplanations = null,
} = {}) {
  const scope = scopeOf(rp);
  const projectId = activeProjectId(ctx);
  const saved = ctx.getKv(`story_style:${scope}`) || {};
  const counts = { subtle: 0, direct: 0, echo: 0 };
  const history = saved.history || [];
  for (const item of history) if (styles.includes(item.style)) counts[item.style]++;
  const legacyEnabled = saved.enabled === true;
  const legacyProfile = {
    scope,
    enabled: legacyEnabled,
    history,
    counts,
    preferred: legacyEnabled ? (history.at(-1)?.style || 'auto') : 'auto',
    rev: saved.rev || 0,
  };
  const prefStore = ensurePreferenceStore(ctx.getKv(PREF_KV_KEY, null));
  const modernOverride = requestPreferenceOverride && typeof requestPreferenceOverride === 'object'
    ? requestPreferenceOverride
    : null;
  const modernStyle = typeof modernOverride?.style === 'string' && [...styles, 'auto'].includes(modernOverride.style)
    ? modernOverride.style
    : undefined;
  const legacyExplicitStyle = typeof requestStyle === 'string' && styles.includes(requestStyle)
    ? requestStyle
    : undefined;
  const effectiveRequestStyle = modernStyle !== undefined ? modernStyle : legacyExplicitStyle;
  const modernDims = modernOverride?.dimensions && typeof modernOverride.dimensions === 'object'
    ? modernOverride.dimensions
    : null;
  const legacyDims = requestDimensions && typeof requestDimensions === 'object' ? requestDimensions : null;
  const effectiveDims = modernDims || legacyDims;
  const effectiveExplanations = modernOverride?.explanations || requestExplanations || ['current_intent'];
  const requestOverride = (effectiveRequestStyle !== undefined || effectiveDims)
    ? {
      style: effectiveRequestStyle,
      dimensions: effectiveDims || undefined,
      explanations: effectiveExplanations,
    }
    : null;
  const actorRes = actorId
    ? resolveCanonicalActorId(ctx, rp, actorId)
    : { ok: true, actorId: rp ? companionIdentity(rp) : '' };
  const resolvedActorId = actorRes.ok ? actorRes.actorId : '';
  return resolveEffectivePreferencePolicy(prefStore, {
    projectId,
    actorId: resolvedActorId,
    workId,
    sceneRef: sceneRef || rp?.scene || '',
    preset: scope,
    legacyProfile,
    requestOverride,
    useLegacyFallback: true,
  });
}

function buildPreviewCandidates(rp, action = '继续观察眼前的情况') {
  const view = companionView(rp);
  const basePlan = planScene({ view, action, style: 'auto' });
  const tagsByStyle = {
    subtle: ['慢节奏', '留白较多', '环境意象', '人物动作'],
    direct: ['均衡', '对白密集', '关系张力'],
    echo: ['慢节奏', '旧物线索', '环境意象'],
  };
  const candidates = (basePlan.choices || []).map((c, idx) => ({
    id: `cand_${c.id}`,
    style: c.id,
    label: c.label,
    summary: c.reason,
    baseScore: c.id === basePlan.selected ? 100 : (92 - idx * 2),
    tags: tagsByStyle[c.id] || [],
  }));
  return { view, basePlan, candidates };
}

function readPublicFactsSnapshot(ctx, rp, action = '') {
  const preset = scopeOf(rp);
  const sp = ctx.getKv('story_process_state') || createStoryProcessState(preset);
  const pubView = projectStoryForObserver(sp, { observer: 'player' });
  return {
    sp,
    pubView,
    snapshot: {
      fabula: pubView.fabula || [],
      causalLinks: pubView.causalLinks || [],
      scene: rp?.scene || '',
      companion: rp?.companion || '',
      visibleAction: String(action || '').slice(0, 120),
    },
  };
}

function searchParams(request) {
  try { return new URL(String(request?.url || ''), 'http://127.0.0.1').searchParams; }
  catch { return new URLSearchParams(); }
}

export async function handleStyle({method,request,response,ctx}) {
  const params = searchParams(request);
  const body = method === 'POST' ? await ctx.readBody(request) : null;
  const rp = ctx.getKv('rp_mainline_state');
  const send = (code,data) => ctx.sendJson(response,code,data);
  if (method === 'GET') {
    const actorId = params.get('actorId') || '';
    const workId = params.get('workId') || '';
    const sceneRef = params.get('sceneRef') || '';
    const current = storyStyle(ctx, rp, { actorId, workId, sceneRef });
    return send(200, current);
  }
  if (!body) return send(405,{ok:false,code:'METHOD_NOT_ALLOWED'});
  const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['story_style_save']);
  if (!prefGate.ok) return send(prefGate.status, prefGate);
  const current = storyStyle(ctx, rp);
  if (body.expectedRev !== current.rev || body.scope !== current.scope) return send(409,{ok:false,code:'STALE_STYLE'});
  const next = {enabled:current.enabled,history:current.history.slice(),rev:current.rev+1};
  if (body.op === 'toggle' && typeof body.enabled === 'boolean') next.enabled = body.enabled;
  else if (body.op === 'prefer' && [...styles,'auto'].includes(body.style)) {
    next.enabled = true;
    next.history = [...next.history,{style:body.style,turn:rp?.turn || 0}].slice(-32);
  } else if (body.op === 'undo') next.history.pop();
  else if (body.op === 'clear') { next.history = []; next.enabled = false; }
  else return send(400,{ok:false,code:'INVALID_STYLE'});
  ctx.setKv(`story_style:${current.scope}`,next);
  return send(200,storyStyle(ctx,rp));
}

export async function handlePreferences({ method, pathname, request, response, ctx }) {
  if (!pathname.startsWith('/api/preferences')) return false;
  const params = searchParams(request);
  const send = (code, data) => { ctx.sendJson(response, code, data); return true; };
  const rp = getEffectiveRp(ctx);
  const preset = scopeOf(rp);
  const projectId = activeProjectId(ctx);
  const prefStore = ensurePreferenceStore(ctx.getKv(PREF_KV_KEY, null));
  const legacySaved = ctx.getKv(`story_style:${preset}`) || {};
  const legacyProfile = {
    scope: preset,
    enabled: legacySaved.enabled === true,
    history: legacySaved.history || [],
    preferred: legacySaved.enabled === true ? (legacySaved.history?.at(-1)?.style || 'auto') : 'auto',
    rev: legacySaved.rev || 0,
  };

  if (method === 'GET' && pathname === '/api/preferences') {
    const rawActorId = params.get('actorId') || '';
    const workId = params.get('workId') || '';
    const sceneRef = params.get('sceneRef') || '';
    const actorRes = resolveCanonicalActorId(ctx, rp, rawActorId);
    if (!actorRes.ok) return send(actorRes.status || 409, { ok: false, code: actorRes.code, reason: actorRes.reason });
    const workRes = validateWorkScope(ctx, projectId, preset, workId);
    if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
    const sceneRes = validateSceneScope(ctx, rp, sceneRef);
    if (!sceneRes.ok) return send(sceneRes.status, { ok: false, code: sceneRes.code });
    const policy = resolveEffectivePreferencePolicy(prefStore, {
      projectId, actorId: actorRes.actorId, workId: workRes.workId, sceneRef: sceneRes.sceneRef, preset, legacyProfile,
    });
    const studio = ctx.getKv('unified_studio_state') || {};
    const actors = Object.values(studio.actors || {}).map((a) => ({ id: a.id, name: a.name, canonicalId: actorBinding(a) }));
    const workIndex = ctx.getKv('director_work_index') || {};
    const works = Object.values(workIndex)
      .filter((w) => w && w.projectId === projectId && w.preset === preset)
      .map((w) => ({ workId: w.workId, title: w.title, rev: w.rev }));
    const { pubView, snapshot } = readPublicFactsSnapshot(ctx, rp, '');
    const factsSnapshotHash = computeFactsSnapshotHash(snapshot);
    return send(200, {
      ok: true,
      projectId,
      preset,
      epoch: runEpoch(ctx),
      storeRev: prefStore.rev,
      dimensions: prefStore.dimensions,
      explanationTags: EXPLANATION_TAGS,
      ratingOutcomes: RATING_OUTCOMES,
      labelMaps: {
        status: BLIND_PAIR_STATUS_LABELS,
        outcome: BLIND_PAIR_OUTCOME_LABELS,
        style: BLIND_PAIR_STYLE_LABELS,
        qualityCategory: QUALITY_CATEGORY_LABELS,
        rating: RATING_OUTCOME_LABELS,
      },
      scopes: prefStore.scopes,
      feedback: prefStore.feedback.slice(-40),
      revocations: prefStore.revocations.slice(-30),
      evalRecords: prefStore.evalRecords.slice(-40),
      blindPairs: prefStore.blindPairs.slice(-20).map((p) => sanitizeBlindPairView(p)),
      policy,
      factsSnapshotHash,
      publicFactCount: (pubView.fabula || []).length,
      actors,
      works,
      providerStatus: 'offline_deterministic_ready',
      noData: Object.keys(prefStore.scopes).length === 0 && prefStore.feedback.length === 0,
      notice: prefStore.notice,
      defaultDimensions: DEFAULT_DIMENSIONS,
    });
  }

  if (method === 'GET' && pathname === '/api/preferences/quality') {
    const { sp, pubView } = readPublicFactsSnapshot(ctx, rp, '');
    const storyAudit = auditStoryProcess(sp);
    const causalReport = inspectCausalOrder(sp);
    const report = compileQualityPanelReport({
      storyAudit,
      causalReport,
      knowledgeViolations: pubView.hiddenFactCount > 0 ? [] : [],
      storeRaw: prefStore,
      historicalBlindSummary: readHistoricalBlindSummary(),
      fabula: sp?.fabula || [],
    });
    return send(200, { ok: true, projectId, preset, ...report });
  }

  if (method === 'POST' && pathname === '/api/preferences/preview') {
    const body = await ctx.readBody(request);
    const rawActorId = typeof body?.actorId === 'string' ? body.actorId.trim() : '';
    const workId = typeof body?.workId === 'string' ? body.workId.trim() : '';
    const sceneRef = typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : '';
    const actorRes = resolveCanonicalActorId(ctx, rp, rawActorId);
    if (!actorRes.ok) return send(actorRes.status || 409, { ok: false, code: actorRes.code, reason: actorRes.reason });
    const workRes = validateWorkScope(ctx, projectId, preset, workId);
    if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
    const sceneRes = validateSceneScope(ctx, rp, sceneRef);
    if (!sceneRes.ok) return send(sceneRes.status, { ok: false, code: sceneRes.code });
    const action = typeof body?.action === 'string' && body.action.trim() ? body.action.trim() : '继续观察眼前的情况';
    const requestOverride = body?.requestOverride && typeof body.requestOverride === 'object' ? body.requestOverride : null;
    const policy = resolveEffectivePreferencePolicy(prefStore, {
      projectId, actorId: actorRes.actorId, workId: workRes.workId, sceneRef: sceneRes.sceneRef, preset, legacyProfile, requestOverride,
    });
    const { candidates } = buildPreviewCandidates(rp, action);
    const { snapshot } = readPublicFactsSnapshot(ctx, rp, action);
    const ranking = rankStoryCandidates({ candidates, policy, factsSnapshot: snapshot });
    return send(200, {
      ok: true,
      projectId,
      preset,
      policy,
      factsSnapshotHash: ranking.factsHash,
      ranked: ranking.ranked,
      persisted: false,
      offlineDeterministic: true,
      hiddenFactsExposed: false,
    });
  }

  if (method === 'POST' && pathname === '/api/preferences/compare') {
    const body = await ctx.readBody(request);
    const rawActorId = typeof body?.actorId === 'string' ? body.actorId.trim() : '';
    const workId = typeof body?.workId === 'string' ? body.workId.trim() : '';
    const sceneRef = typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : '';
    const actorRes = resolveCanonicalActorId(ctx, rp, rawActorId);
    if (!actorRes.ok) return send(actorRes.status || 409, { ok: false, code: actorRes.code, reason: actorRes.reason });
    const workRes = validateWorkScope(ctx, projectId, preset, workId);
    if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
    const sceneRes = validateSceneScope(ctx, rp, sceneRef);
    if (!sceneRes.ok) return send(sceneRes.status, { ok: false, code: sceneRes.code });
    const action = typeof body?.action === 'string' && body.action.trim() ? body.action.trim() : '继续观察眼前的情况';
    const currentPolicy = resolveEffectivePreferencePolicy(prefStore, {
      projectId, actorId: actorRes.actorId, workId: workRes.workId, sceneRef: sceneRes.sceneRef, preset, legacyProfile,
    });
    const specA = body?.policyA || null;
    const specB = body?.policyB || null;
    const buildSide = (spec, fallbackLabel) => {
      if (!spec || spec.mode === 'current') return { policy: currentPolicy, label: spec?.label || fallbackLabel };
      if (spec.mode === 'off') {
        return {
          policy: resolveEffectivePreferencePolicy(ensurePreferenceStore(null), {
            projectId, preset, useLegacyFallback: false,
          }),
          label: spec.label || '关闭偏好（默认自动）',
        };
      }
      if (spec.mode === 'override') {
        return {
          policy: resolveEffectivePreferencePolicy(prefStore, {
            projectId, actorId: actorRes.actorId, workId: workRes.workId, sceneRef: sceneRes.sceneRef, preset, legacyProfile,
            useLegacyFallback: false,
            requestOverride: {
              style: spec.style,
              dimensions: spec.dimensions || undefined,
              explanations: spec.explanations || ['author_choice'],
            },
          }),
          label: spec.label || `对照策略（${spec.style || 'auto'}）`,
        };
      }
      return { policy: currentPolicy, label: spec.label || fallbackLabel };
    };
    const sideA = buildSide(specA, '当前生效策略');
    const sideB = buildSide(specB, '对照策略');
    const { candidates } = buildPreviewCandidates(rp, action);
    const { snapshot } = readPublicFactsSnapshot(ctx, rp, action);
    const comparison = buildPolicyComparison({
      candidates,
      factsSnapshot: snapshot,
      policyA: sideA.policy,
      policyB: sideB.policy,
      labelA: sideA.label,
      labelB: sideB.label,
    });
    return send(200, { ok: true, projectId, preset, ...comparison });
  }

  // T24: Generate two genuinely distinct deterministic readable drafts from one immutable public facts snapshot.
  // Hides style/source/reasons until author submits a blind rating. Does NOT commit to world/RP or write preferences.
  if (method === 'POST' && pathname === '/api/preferences/pair') {
    const body = await ctx.readBody(request);
    if (body?.persist !== false) {
      const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['blind_pair_create']);
      if (!prefGate.ok) return send(prefGate.status, prefGate);
    }
    const rawActorId = typeof body?.actorId === 'string' ? body.actorId.trim() : '';
    const workId = typeof body?.workId === 'string' ? body.workId.trim() : '';
    const sceneRef = typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : '';
    const actorRes = resolveCanonicalActorId(ctx, rp, rawActorId);
    if (!actorRes.ok) return send(actorRes.status || 409, { ok: false, code: actorRes.code, reason: actorRes.reason });
    const workRes = validateWorkScope(ctx, projectId, preset, workId);
    if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
    const sceneRes = validateSceneScope(ctx, rp, sceneRef);
    if (!sceneRes.ok) return send(sceneRes.status, { ok: false, code: sceneRes.code });
    const action = typeof body?.action === 'string' && body.action.trim() ? body.action.trim() : '继续观察眼前的情况';
    const rawStyleA = typeof body?.styleA === 'string' ? body.styleA.trim() : '';
    const rawStyleB = typeof body?.styleB === 'string' ? body.styleB.trim() : '';
    const styleA = rawStyleA || '';
    const styleB = rawStyleB || '';
    const workBaseRev = workRes.entry ? Number(workRes.entry.rev) : 0;
    const effectiveSceneRef = sceneRes.sceneRef || rp?.scene || '';
    const presetLoc = getPresetLocations(rp).find((l) => l.id === effectiveSceneRef);
    const studioScenes = (ctx.getKv('unified_studio_state') || {}).scenes || {};
    const studioScene = Array.isArray(studioScenes)
      ? studioScenes.find((s) => s?.id === effectiveSceneRef)
      : studioScenes[effectiveSceneRef];
    const resolvedSceneLabel = presetLoc?.name || studioScene?.name || humanizeSceneLabel(effectiveSceneRef);

    const { snapshot } = readPublicFactsSnapshot(ctx, rp, action);
    const pair = generateSameFactsDraftPair({
      factsSnapshot: snapshot,
      styleA,
      styleB,
      action,
      projectId,
      actorId: actorRes.actorId,
      workId: workRes.workId,
      workBaseRev,
      sceneRef: effectiveSceneRef,
      sceneLabel: resolvedSceneLabel,
    });

    const reg = registerBlindPairInStore(prefStore, pair);
    if (body?.persist !== false && !reg.existed) {
      ctx.setKv(PREF_KV_KEY, reg.store);
    }
    return send(200, {
      ok: true,
      projectId,
      preset,
      epoch: runEpoch(ctx),
      storeRev: reg.store.rev,
      pair: sanitizeBlindPairView(pair),
    });
  }

  // T24: Submit blinded pairwise rating -> reveals mapping & appends snapshot-bound blind_evidence record.
  // NEVER automatically mutates any preference scope.
  if (method === 'POST' && pathname === '/api/preferences/pair/rate') {
    const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['blind_pair_rate']);
    if (!prefGate.ok) return send(prefGate.status, prefGate);
    const body = await ctx.readBody(request);
    const epoch = runEpoch(ctx);
    const cmdCheck = validatePreferenceCommandPayload(body, projectId, epoch);
    if (!cmdCheck.ok) return send(cmdCheck.status, { ok: false, code: cmdCheck.code });

    const command = checkTurn(
      ctx,
      projectId,
      { ...body, op: 'rate_blind_pair', commandId: cmdCheck.commandId, projectId, epoch },
      PREF_RECEIPT_DOMAIN,
    );
    if (command?.error) return send(command.error === 'INVALID_COMMAND_ID' ? 400 : 409, { ok: false, code: command.error });
    if (command?.prior) {
      const saved = ctx.getKv(JSON.stringify([PREF_RECEIPT_DOMAIN, projectId, command.prior.commandId]), null);
      return send(200, { ...(saved?.response || {}), ok: true, replayed: true, receipt: command.prior });
    }

    const pairId = typeof body?.pairId === 'string' ? body.pairId.trim() : '';
    const existingPair = prefStore.blindPairs.find((p) => p && p.pairId === pairId);
    if (!existingPair) return send(404, { ok: false, code: 'PAIR_NOT_FOUND' });
    if (existingPair.projectId !== projectId) return send(403, { ok: false, code: 'FOREIGN_PROJECT_SCOPE' });
    if (existingPair.workId) {
      const workRes = validateWorkScope(ctx, projectId, preset, existingPair.workId);
      if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
      var currentWorkRev = Number(workRes.entry?.rev ?? 0);
    } else {
      var currentWorkRev = 0;
    }

    const { snapshot } = readPublicFactsSnapshot(ctx, rp, existingPair.baseTask?.visibleAction || '');
    const currentFactsHash = computeFactsSnapshotHash(snapshot);
    const rated = applyBlindPairRating(prefStore, body, {
      currentFactsHash,
      currentWorkRev,
      projectId,
      turn: rp?.turn || 0,
    });
    if (!rated.ok) return send(rated.status || 400, { ok: false, code: rated.code, currentFactsHash, currentWorkRev });

    const payload = {
      ok: true,
      projectId,
      preset,
      epoch,
      storeRev: rated.store.rev,
      summary: rated.summary,
      pair: sanitizeBlindPairView(rated.pair),
      evalRecord: rated.evalRecord,
      autoPreferenceWrite: false,
    };
    let receipt = null;
    const write = () => {
      ctx.setKv(PREF_KV_KEY, rated.store);
      if (command?.key) receipt = persistReceipt(ctx, command, rated.store.rev, { response: payload });
    };
    if (typeof ctx.transaction === 'function') ctx.transaction(write);
    else write();
    return send(200, receipt ? { ...payload, receipt, replayed: false } : payload);
  }

  // T24: Revoke a blind pair evaluation record without touching any preference scopes or existing works.
  if (method === 'POST' && pathname === '/api/preferences/pair/revoke') {
    const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['blind_pair_revoke']);
    if (!prefGate.ok) return send(prefGate.status, prefGate);
    const body = await ctx.readBody(request);
    const epoch = runEpoch(ctx);
    const cmdCheck = validatePreferenceCommandPayload(body, projectId, epoch);
    if (!cmdCheck.ok) return send(cmdCheck.status, { ok: false, code: cmdCheck.code });

    const command = checkTurn(
      ctx,
      projectId,
      { ...body, op: 'revoke_blind_pair', commandId: cmdCheck.commandId, projectId, epoch },
      PREF_RECEIPT_DOMAIN,
    );
    if (command?.error) return send(command.error === 'INVALID_COMMAND_ID' ? 400 : 409, { ok: false, code: command.error });
    if (command?.prior) {
      const saved = ctx.getKv(JSON.stringify([PREF_RECEIPT_DOMAIN, projectId, command.prior.commandId]), null);
      return send(200, { ...(saved?.response || {}), ok: true, replayed: true, receipt: command.prior });
    }

    const revoked = revokeBlindPairEval(prefStore, body, { projectId, turn: rp?.turn || 0 });
    if (!revoked.ok) return send(revoked.status || 400, { ok: false, code: revoked.code });

    const payload = {
      ok: true,
      projectId,
      preset,
      epoch,
      storeRev: revoked.store.rev,
      summary: revoked.summary,
      pair: sanitizeBlindPairView(revoked.pair),
      revokedEvalId: revoked.revokedEvalId,
    };
    let receipt = null;
    const write = () => {
      ctx.setKv(PREF_KV_KEY, revoked.store);
      if (command?.key) receipt = persistReceipt(ctx, command, revoked.store.rev, { response: payload });
    };
    if (typeof ctx.transaction === 'function') ctx.transaction(write);
    else write();
    return send(200, receipt ? { ...payload, receipt, replayed: false } : payload);
  }

  // T24: Explicit version-bound adoption of a rated blind draft via existing safe director work copy path.
  // Creates a separate NEW independent work (rev 1) and preserves any original work untouched.
  if (method === 'POST' && pathname === '/api/preferences/pair/adopt') {
    const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['blind_pair_adopt']);
    if (!prefGate.ok) return send(prefGate.status, prefGate);
    const body = await ctx.readBody(request);
    const epoch = runEpoch(ctx);
    const cmdCheck = validatePreferenceCommandPayload(body, projectId, epoch);
    if (!cmdCheck.ok) return send(cmdCheck.status, { ok: false, code: cmdCheck.code });

    const pairId = typeof body?.pairId === 'string' ? body.pairId.trim() : '';
    const slot = body?.slot === 'left' || body?.slot === 'right' ? body.slot : '';
    if (!slot) return send(400, { ok: false, code: 'INVALID_SLOT' });
    const existingPair = prefStore.blindPairs.find((p) => p && p.pairId === pairId);
    if (!existingPair) return send(404, { ok: false, code: 'PAIR_NOT_FOUND' });
    if (existingPair.projectId !== projectId) return send(403, { ok: false, code: 'FOREIGN_PROJECT_SCOPE' });
    if (existingPair.status === 'revoked') return send(409, { ok: false, code: 'PAIR_REVOKED' });
    if (existingPair.status !== 'rated' && existingPair.status !== 'adopted') {
      return send(409, { ok: false, code: 'MUST_RATE_BEFORE_ADOPT' });
    }

    if (existingPair.workId) {
      const workRes = validateWorkScope(ctx, projectId, preset, existingPair.workId);
      if (!workRes.ok) return send(workRes.status, { ok: false, code: workRes.code });
      if (Number(workRes.entry?.rev ?? 0) !== Number(existingPair.workBaseRev)) {
        return send(409, {
          ok: false,
          code: 'STALE_WORK_VERSION',
          expectedWorkBaseRev: existingPair.workBaseRev,
          currentWorkRev: Number(workRes.entry?.rev ?? 0),
        });
      }
    }
    const { sp, snapshot } = readPublicFactsSnapshot(ctx, rp, existingPair.baseTask?.visibleAction || '');
    const currentFactsHash = computeFactsSnapshotHash(snapshot);
    if (currentFactsHash !== existingPair.factsHash) {
      return send(409, { ok: false, code: 'STALE_FACTS_SNAPSHOT', expectedFactsHash: existingPair.factsHash, currentFactsHash });
    }

    const picked = existingPair.slots?.[slot];
    const pickedMeta = existingPair.sealedMapping?.[slot];
    if (!picked || !picked.text) return send(400, { ok: false, code: 'MISSING_DRAFT_TEXT' });

    const draftTitle = typeof body?.title === 'string' && body.title.trim()
      ? body.title.trim().slice(0, 100)
      : `盲评采纳草稿（${pickedMeta?.label || picked.displayLabel}）`;
    const board = makeBoard(picked.text, { style: 'film' });
    const copyBody = {
      op: 'copy',
      commandId: `adopt_${cmdCheck.commandId}`,
      projectId,
      preset,
      epoch,
      title: draftTitle,
      text: picked.text,
      board,
      storyDraftRef: {
        storyRev: String(sp?.storyRev || `blind_${existingPair.factsHash.slice(0, 12)}`),
        rev: Number.isSafeInteger(sp?.rev) ? sp.rev : 1,
        syuzhetMode: pickedMeta?.style || 'blind_draft',
        standaloneMode: sp?.standaloneMode === true,
        factIds: (existingPair.publicFactsUsed || []).map((f) => f.id).filter(Boolean),
      },
    };

    let copyStatus = 500;
    let copyJson = null;
    await handleBoard({
      method: 'POST',
      request: { url: '/api/works' },
      response: null,
      independent: true,
      ctx: {
        ...ctx,
        readBody: async () => copyBody,
        sendJson: (_res, code, data) => { copyStatus = code; copyJson = data; },
      },
    });
    if (copyStatus !== 200 || !copyJson?.ok) {
      return send(copyStatus || 500, copyJson || { ok: false, code: 'WORK_COPY_FAILED' });
    }

    // Record adopted work link inside blind pair without overwriting any original work or preferences.
    const nextStore = structuredClone(prefStore);
    const pIdx = nextStore.blindPairs.findIndex((p) => p && p.pairId === pairId);
    if (pIdx >= 0) {
      nextStore.blindPairs[pIdx].status = 'adopted';
      nextStore.blindPairs[pIdx].adoptedWork = {
        workId: copyJson.workId,
        workRev: copyJson.rev,
        title: copyJson.title,
        slot,
        candidateId: picked.candidateId,
        contentHash: picked.contentHash,
        factsHash: existingPair.factsHash,
        preservedOriginalWorkId: existingPair.workId || null,
        preservedOriginalWorkBaseRev: Number(existingPair.workBaseRev) || 0,
      };
      nextStore.rev += 1;
      ctx.setKv(PREF_KV_KEY, nextStore);
    }

    return send(200, {
      ok: true,
      projectId,
      preset,
      storeRev: nextStore.rev,
      summary: `已通过独立副本采用为新作品「${copyJson.title}」（r${copyJson.rev}），原作品与偏好保持不变。`,
      adoptedWork: {
        workId: copyJson.workId,
        rev: copyJson.rev,
        title: copyJson.title,
        preservedOriginalWorkId: existingPair.workId || null,
      },
      replayed: Boolean(copyJson.replayed),
      pair: sanitizeBlindPairView(pIdx >= 0 ? nextStore.blindPairs[pIdx] : existingPair),
    });
  }

  if (method === 'POST' && pathname === '/api/preferences') {
    const prefGate = evaluateModuleGate(ctx.getKv, 'preference', ['preference_save']);
    if (!prefGate.ok) return send(prefGate.status, prefGate);
    const body = await ctx.readBody(request);
    const epoch = runEpoch(ctx);
    const cmdCheck = validatePreferenceCommandPayload(body, projectId, epoch);
    if (!cmdCheck.ok) {
      return send(cmdCheck.status, { ok: false, code: cmdCheck.code });
    }
    const fingerprintPayload = {
      ...body,
      commandId: cmdCheck.commandId,
      projectId: cmdCheck.projectId,
      epoch: cmdCheck.epoch,
    };
    const command = checkTurn(ctx, projectId, fingerprintPayload, PREF_RECEIPT_DOMAIN);
    if (command?.error) {
      return send(command.error === 'INVALID_COMMAND_ID' ? 400 : 409, { ok: false, code: command.error });
    }
    if (command?.prior) {
      const saved = ctx.getKv(JSON.stringify([PREF_RECEIPT_DOMAIN, projectId, command.prior.commandId]), null);
      return send(200, { ...(saved?.response || {}), ok: true, replayed: true, receipt: command.prior });
    }
    if (body?.expectedStoreRev !== undefined && Number(body.expectedStoreRev) !== prefStore.rev) {
      return send(409, { ok: false, code: 'STALE_PREFERENCE_STORE', currentStoreRev: prefStore.rev });
    }

    // Validate scoped references & canonical actor bindings server-side before mutating state.
    const rawTargetScopeType = String(body?.scopeType || '').trim();
    if (rawTargetScopeType === 'project' && body?.scopeRef && body.scopeRef !== projectId) {
      return send(403, { ok: false, code: 'FOREIGN_PROJECT_SCOPE' });
    }
    if (body?.actorId !== undefined && body.actorId !== '') {
      const actorCtxRes = resolveCanonicalActorId(ctx, rp, body.actorId);
      if (!actorCtxRes.ok) return send(actorCtxRes.status || 409, { ok: false, code: actorCtxRes.code, reason: actorCtxRes.reason });
    }
    const rawWorkId = typeof body?.workId === 'string' ? body.workId.trim() : '';
    const workCtxRes = rawWorkId ? validateWorkScope(ctx, projectId, preset, rawWorkId) : { ok: true, workId: '' };
    if (!workCtxRes.ok) return send(workCtxRes.status, { ok: false, code: workCtxRes.code });
    const rawSceneRef = typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : '';
    const sceneCtxRes = rawSceneRef ? validateSceneScope(ctx, rp, rawSceneRef) : { ok: true, sceneRef: '' };
    if (!sceneCtxRes.ok) return send(sceneCtxRes.status, { ok: false, code: sceneCtxRes.code });

    const cmdToApply = { ...body };
    if (body?.op === 'revoke_feedback' && typeof body?.feedbackId === 'string') {
      const targetFb = prefStore.feedback.find((f) => f.id === body.feedbackId.trim());
      if (targetFb?.scopeType === 'project' && targetFb.scopeRef && targetFb.scopeRef !== projectId) {
        return send(403, { ok: false, code: 'FOREIGN_PROJECT_SCOPE' });
      }
      if (targetFb?.scopeType === 'work' && targetFb.scopeRef) {
        const workFbRes = validateWorkScope(ctx, projectId, preset, targetFb.scopeRef);
        if (!workFbRes.ok) return send(workFbRes.status, { ok: false, code: workFbRes.code });
      }
    }
    if (rawTargetScopeType === 'actor') {
      const targetRes = resolveCanonicalActorId(ctx, rp, body?.scopeRef || '');
      if (!targetRes.ok) return send(targetRes.status || 409, { ok: false, code: targetRes.code, reason: targetRes.reason });
      cmdToApply.scopeRef = targetRes.actorId;
    } else if (rawTargetScopeType === 'work') {
      const workTargetRes = validateWorkScope(ctx, projectId, preset, body?.scopeRef || '');
      if (!workTargetRes.ok) return send(workTargetRes.status, { ok: false, code: workTargetRes.code });
      cmdToApply.scopeRef = workTargetRes.workId;
    } else if (rawTargetScopeType === 'project') {
      cmdToApply.scopeRef = projectId;
    } else if (body?.op === 'record_eval' && body?.scopeType === 'work' && body?.scopeRef) {
      const evalWorkRes = validateWorkScope(ctx, projectId, preset, body.scopeRef);
      if (!evalWorkRes.ok) return send(evalWorkRes.status, { ok: false, code: evalWorkRes.code });
    }

    const result = applyPreferenceCommand(prefStore, cmdToApply, { projectId, turn: rp?.turn || 0 });
    if (!result.ok) {
      return send(result.status || 400, { ok: false, code: result.code, currentScopeRev: result.currentScopeRev });
    }
    const targetActorId = body?.scopeType === 'actor'
      ? (cmdToApply.scopeRef || '')
      : (resolveCanonicalActorId(ctx, rp, body?.actorId || '').actorId || '');
    const targetWorkId = body?.scopeType === 'work'
      ? (cmdToApply.scopeRef || '')
      : String(body?.workId || '').trim();
    const policy = resolveEffectivePreferencePolicy(result.store, {
      projectId,
      actorId: targetActorId,
      workId: targetWorkId,
      sceneRef: typeof body?.sceneRef === 'string' ? body.sceneRef.trim() : '',
      preset,
      legacyProfile,
    });
    const payload = {
      ok: true,
      projectId,
      preset,
      epoch,
      storeRev: result.store.rev,
      summary: result.summary,
      scope: result.scope || null,
      feedback: result.feedback || null,
      record: result.record || null,
      undone: result.undone || null,
      dimensions: result.store.dimensions,
      scopes: result.store.scopes,
      feedbackList: result.store.feedback.slice(-40),
      revocations: result.store.revocations.slice(-30),
      evalRecords: result.store.evalRecords.slice(-40),
      policy,
    };
    let receipt = null;
    const write = () => {
      ctx.setKv(PREF_KV_KEY, result.store);
      if (command?.key) receipt = persistReceipt(ctx, command, result.store.rev, { response: payload });
    };
    if (typeof ctx.transaction === 'function') ctx.transaction(write);
    else write();
    return send(200, receipt ? { ...payload, receipt, replayed: false } : payload);
  }

  return send(404, { ok: false, code: 'NOT_FOUND' });
}
