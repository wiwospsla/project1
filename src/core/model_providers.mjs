// Pure pluggable model provider adapter layer for LLM and embedding routing.
// Zero IO, zero clock, zero randomness, zero network, <= 140 cols per line.
// No real keys or tokens are ever stored, returned, or serialized into receipts.

import { createHash } from 'node:crypto';
import { EMBED_DIM, embedText } from './vector_embed.mjs';

export const MODEL_PROVIDER_SCHEMA = 'p1.model_provider.v1';
export const MODEL_PROVIDER_PLAN_SCHEMA = 'p1.model_provider_plan.v1';
export const MODEL_PROVIDER_RECEIPT_SCHEMA = 'p1.backbone_receipt.v1';
export const PROVIDER_KINDS = Object.freeze(['llm', 'embedding']);
export const DEFAULT_COST_CAP = Object.freeze({ maxUnitsPerCall: 8000, unit: 'tokens' });

export const FALLBACK_CHAIN = Object.freeze({
  llm: Object.freeze(['remote_env', 'local']),
  embedding: Object.freeze(['local_transformers', 'local_hash']),
});

const SECRET_RE = /(?:sk-[A-Za-z0-9_-]{6,}|Bearer\s+\S+)/gi;

function isPlain(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseSemverParts(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(version ?? '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function sha16(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

export function redactProviderSecrets(text, extraSecret = '') {
  let out = String(text ?? '');
  if (extraSecret) out = out.split(String(extraSecret)).join('[redacted]');
  return out.replace(SECRET_RE, (m) => (m.toLowerCase().startsWith('bearer ') ? 'Bearer [redacted]' : 'sk-***')).slice(0, 300);
}

function normalizeCostCap(raw) {
  const src = isPlain(raw) ? raw : {};
  const maxUnitsPerCall = Number.isFinite(Number(src.maxUnitsPerCall)) && Number(src.maxUnitsPerCall) > 0
    ? Math.floor(Number(src.maxUnitsPerCall))
    : DEFAULT_COST_CAP.maxUnitsPerCall;
  const unit = typeof src.unit === 'string' && src.unit.trim() ? src.unit.trim() : DEFAULT_COST_CAP.unit;
  return { maxUnitsPerCall, unit };
}

function estimateInputUnits(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) return Math.ceil(input);
  let text = '';
  if (typeof input === 'string') {
    text = input;
  } else if (Array.isArray(input)) {
    text = input.map((m) => (typeof m === 'string' ? m : String(m?.content ?? ''))).join(' ');
  } else if (isPlain(input)) {
    if (Array.isArray(input.messages)) {
      text = input.messages.map((m) => (typeof m === 'string' ? m : String(m?.content ?? ''))).join(' ');
    } else if (typeof input.prompt === 'string') {
      text = input.prompt;
    } else if (typeof input.text === 'string') {
      text = input.text;
    } else {
      text = JSON.stringify(input);
    }
  }
  const clean = text.trim();
  if (!clean) return 1;
  // Conservative char-to-token estimate that stays deterministic offline.
  let cjk = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1;
  }
  const ascii = Math.max(0, clean.length - cjk);
  return Math.max(1, Math.ceil(cjk * 1.1 + ascii / 3.5));
}

function defaultProbeTransformers() {
  return { available: false, reason: 'transformers_runtime_not_installed' };
}

function buildRemoteLlmEntry(env, overrides) {
  const baseUrl = String(overrides.llmBaseUrl ?? env?.P1_LLM_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const rawKey = String(overrides.llmApiKey ?? env?.P1_LLM_API_KEY ?? '').trim();
  const hasKey = rawKey.length > 0;
  const hasBaseUrl = /^https?:\/\//i.test(baseUrl);
  const model = String(overrides.llmModel ?? env?.P1_LLM_MODEL ?? '').trim();
  const disabled = overrides.disableRemoteLlm === true || overrides.offline === true;
  const available = !disabled && hasBaseUrl && hasKey;
  let reason = 'ready';
  if (disabled) reason = 'remote_llm_disabled';
  else if (!hasBaseUrl && !hasKey) reason = 'missing_base_url_and_api_key';
  else if (!hasBaseUrl) reason = 'missing_base_url';
  else if (!hasKey) reason = 'missing_api_key';
  return {
    id: 'remote_env',
    kind: 'llm',
    version: String(overrides.remoteLlmVersion || '1.0.0'),
    capabilities: Object.freeze(['chat.complete', 'structured.json']),
    requires: Object.freeze(['apiKey', 'network']),
    hasKey,
    hasBaseUrl,
    baseUrl: hasBaseUrl ? baseUrl : '',
    model,
    available,
    reason,
    local: false,
  };
}

function buildLocalLlmEntry(overrides) {
  return {
    id: 'local',
    kind: 'llm',
    version: String(overrides.localLlmVersion || '1.0.0'),
    capabilities: Object.freeze(['chat.complete', 'structured.json', 'deterministic.fallback']),
    requires: Object.freeze([]),
    hasKey: false,
    hasBaseUrl: false,
    model: 'p1-local-deterministic',
    available: overrides.disableLocalLlm !== true,
    reason: overrides.disableLocalLlm === true ? 'local_llm_disabled' : 'ready',
    local: true,
  };
}

function buildTransformersEntry(overrides) {
  const probe = typeof overrides.probeTransformers === 'function'
    ? overrides.probeTransformers
    : defaultProbeTransformers;
  let probed;
  try {
    probed = probe();
  } catch (err) {
    probed = { available: false, reason: redactProviderSecrets(err?.message || 'probe_failed') };
  }
  const available = Boolean(probed && probed.available === true);
  const reason = available ? 'ready' : String(probed?.reason || 'transformers_unavailable');
  return {
    id: 'local_transformers',
    kind: 'embedding',
    version: String(probed?.version || overrides.transformersVersion || '1.0.0'),
    capabilities: Object.freeze(['text.embed', 'semantic.local']),
    requires: Object.freeze(['localRuntime']),
    available,
    reason,
    dim: Number.isSafeInteger(probed?.dim) && probed.dim > 0 ? probed.dim : EMBED_DIM,
    local: true,
  };
}

function buildLocalHashEntry() {
  return {
    id: 'local_hash',
    kind: 'embedding',
    version: '1.0.0',
    capabilities: Object.freeze(['text.embed', 'deterministic.fallback']),
    requires: Object.freeze([]),
    available: true,
    reason: 'ready',
    dim: EMBED_DIM,
    local: true,
  };
}

function sanitizeBaseUrl(raw) {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) return '';
  // Strip any userinfo, query string, or fragment so tokens cannot leak via URL.
  return s.replace(/^(https?:\/\/)[^/@]+@/i, '$1').split(/[?#]/)[0].replace(/\/+$/, '');
}

function sanitizeProviderView(p) {
  if (!p) return null;
  const baseUrl = sanitizeBaseUrl(p.baseUrl);
  return {
    id: p.id,
    kind: p.kind,
    version: p.version,
    capabilities: Array.isArray(p.capabilities) ? [...p.capabilities] : [],
    requires: Array.isArray(p.requires) ? [...p.requires] : [],
    hasKey: Boolean(p.hasKey),
    hasBaseUrl: Boolean(p.hasBaseUrl),
    ...(baseUrl ? { baseUrl } : {}),
    model: p.model || '',
    available: Boolean(p.available),
    reason: String(p.reason || ''),
    local: Boolean(p.local),
    dim: p.dim,
  };
}

function defaultSettledStore() {
  return Object.create(null);
}

const DEFAULT_LEDGER = new WeakMap();

function getLedger(registry) {
  if (isPlain(registry?.settled)) return registry.settled;
  if (isPlain(registry)) {
    let store = DEFAULT_LEDGER.get(registry);
    if (!store) {
      store = defaultSettledStore();
      DEFAULT_LEDGER.set(registry, store);
    }
    return store;
  }
  return defaultSettledStore();
}

/**
 * Read-only construction of the model provider registry.
 * Reads env keys ONLY to compute hasKey/hasBaseUrl; never stores or returns secret values.
 */
export function resolveModelProviders(env = {}, overrides = {}) {
  const safeEnv = isPlain(env) ? env : {};
  const safeOverrides = isPlain(overrides) ? overrides : {};
  const llmProviders = [
    buildRemoteLlmEntry(safeEnv, safeOverrides),
    buildLocalLlmEntry(safeOverrides),
  ];
  const embeddingProviders = [
    buildTransformersEntry(safeOverrides),
    buildLocalHashEntry(),
  ];
  const extraProviders = Array.isArray(safeOverrides.extraProviders)
    ? safeOverrides.extraProviders.filter((p) => isPlain(p) && p.id && PROVIDER_KINDS.includes(p.kind)).map((p) => ({
      id: String(p.id),
      kind: p.kind,
      version: String(p.version || '1.0.0'),
      capabilities: Array.isArray(p.capabilities) ? [...p.capabilities] : [],
      requires: Array.isArray(p.requires) ? [...p.requires] : [],
      hasKey: Boolean(p.hasKey),
      hasBaseUrl: Boolean(p.hasBaseUrl),
      model: String(p.model || ''),
      available: Boolean(p.available),
      reason: String(p.reason || (p.available ? 'ready' : 'unavailable')),
      local: Boolean(p.local),
      dim: Number.isSafeInteger(p.dim) && p.dim > 0 ? p.dim : undefined,
    }))
    : [];
  const all = [...llmProviders, ...embeddingProviders, ...extraProviders];
  const providers = {};
  for (const item of all) {
    providers[item.id] = sanitizeProviderView(item);
  }
  const fallbackChain = {
    llm: Array.isArray(safeOverrides.fallbackChain?.llm)
      ? safeOverrides.fallbackChain.llm.map(String)
      : [...FALLBACK_CHAIN.llm],
    embedding: Array.isArray(safeOverrides.fallbackChain?.embedding)
      ? safeOverrides.fallbackChain.embedding.map(String)
      : [...FALLBACK_CHAIN.embedding],
  };
  return {
    schema: MODEL_PROVIDER_SCHEMA,
    providers,
    fallbackChain,
    costCap: normalizeCostCap(safeOverrides.costCap),
  };
}

function versionMatches(version, required) {
  const parsed = parseSemverParts(version);
  if (!parsed) return { ok: false, reason: 'invalid_version' };
  const reqMajor = required && Number.isInteger(required.major) ? required.major : null;
  if (reqMajor !== null && parsed.major !== reqMajor) {
    return { ok: false, reason: `incompatible_major:${version}!=${reqMajor}.x` };
  }
  const reqMinor = required && Number.isInteger(required.minor) ? required.minor : null;
  if (reqMinor !== null && parsed.minor < reqMinor) {
    return { ok: false, reason: `incompatible_minor:${version}<${reqMajor ?? parsed.major}.${reqMinor}.0` };
  }
  return { ok: true, reason: 'ok' };
}

/**
 * Version-negotiated provider selection following plugin_host.negotiateSlot style.
 * Walks fallbackChain when preferred or primary provider is unavailable or incompatible.
 */
export function negotiateProvider(registry, { kind, required = { major: 1 }, prefer = '' } = {}) {
  if (!PROVIDER_KINDS.includes(kind)) {
    return {
      ok: false,
      provider: null,
      candidates: [],
      degraded: true,
      reason: 'unknown_provider_kind',
    };
  }
  const map = isPlain(registry?.providers) ? registry.providers : {};
  const chain = Array.isArray(registry?.fallbackChain?.[kind])
    ? registry.fallbackChain[kind]
    : (FALLBACK_CHAIN[kind] || []);
  const orderedIds = [];
  const pushUnique = (id) => {
    if (id && !orderedIds.includes(id)) orderedIds.push(id);
  };
  if (prefer) pushUnique(String(prefer));
  for (const id of chain) pushUnique(id);
  for (const p of Object.values(map)) {
    if (p && p.kind === kind) pushUnique(p.id);
  }

  const candidates = [];
  const rejections = [];
  let selected = null;
  let versionFallback = null;

  for (const id of orderedIds) {
    const p = map[id];
    if (!p || p.kind !== kind) {
      candidates.push({ id, available: false, compatible: false, reason: 'not_registered' });
      rejections.push(`${id}:not_registered`);
      continue;
    }
    const ver = versionMatches(p.version, required);
    const entry = {
      id: p.id,
      version: p.version,
      available: Boolean(p.available),
      compatible: ver.ok,
      reason: !p.available ? (p.reason || 'unavailable') : (ver.ok ? 'ready' : ver.reason),
    };
    candidates.push(entry);
    if (!p.available) {
      rejections.push(`${p.id}:${p.reason || 'unavailable'}`);
      continue;
    }
    if (ver.ok && !selected) {
      selected = p;
      continue;
    }
    if (!ver.ok) {
      rejections.push(`${p.id}:${ver.reason}`);
      if (!versionFallback) versionFallback = p;
    }
  }

  const primaryId = prefer ? String(prefer) : (chain[0] || orderedIds[0] || '');
  if (selected) {
    const degraded = Boolean(primaryId && selected.id !== primaryId);
    const reason = degraded ? (rejections.join('; ') || `fallback_to_${selected.id}`) : '';
    return {
      ok: true,
      provider: sanitizeProviderView(selected),
      candidates,
      degraded,
      reason,
    };
  }

  if (versionFallback) {
    return {
      ok: true,
      provider: sanitizeProviderView(versionFallback),
      candidates,
      degraded: true,
      reason: rejections.join('; ') || `version_fallback_to_${versionFallback.id}`,
    };
  }

  return {
    ok: false,
    provider: null,
    candidates,
    degraded: true,
    reason: rejections.join('; ') || 'no_available_provider',
  };
}

/**
 * Pure read-only plan step: computes estimated units, checks cost cap, selects provider.
 * Refuses over-cap calls with COST_LIMIT_EXCEEDED without running any provider.
 */
export function planModelCall(registry, {
  kind = 'llm',
  input = '',
  costCap = undefined,
  required = { major: 1 },
  prefer = '',
  planId = '',
} = {}) {
  const cap = normalizeCostCap(costCap ?? registry?.costCap);
  const estimatedUnits = estimateInputUnits(input);
  const neg = negotiateProvider(registry, { kind, required, prefer });
  if (!neg.ok || !neg.provider) {
    return {
      ok: false,
      code: 'NO_PROVIDER',
      schema: MODEL_PROVIDER_PLAN_SCHEMA,
      kind,
      estimatedUnits,
      cap: cap.maxUnitsPerCall,
      unit: cap.unit,
      providerId: '',
      providerVersion: '',
      degraded: true,
      reason: neg.reason || 'no_available_provider',
    };
  }
  if (estimatedUnits > cap.maxUnitsPerCall) {
    return {
      ok: false,
      code: 'COST_LIMIT_EXCEEDED',
      schema: MODEL_PROVIDER_PLAN_SCHEMA,
      kind,
      estimatedUnits,
      cap: cap.maxUnitsPerCall,
      unit: cap.unit,
      providerId: neg.provider.id,
      providerVersion: neg.provider.version,
      degraded: neg.degraded,
      reason: `estimated ${estimatedUnits} ${cap.unit} exceeds cap ${cap.maxUnitsPerCall}`,
    };
  }
  const computedPlanId = planId || `mp_${sha16(JSON.stringify({
    kind, providerId: neg.provider.id, providerVersion: neg.provider.version, estimatedUnits, cap: cap.maxUnitsPerCall,
  }))}`;
  return {
    ok: true,
    schema: MODEL_PROVIDER_PLAN_SCHEMA,
    planId: computedPlanId,
    kind,
    estimatedUnits,
    cap: cap.maxUnitsPerCall,
    unit: cap.unit,
    providerId: neg.provider.id,
    providerVersion: neg.provider.version,
    degraded: neg.degraded,
    reason: neg.reason || '',
  };
}

function buildReceipt({
  commandId,
  planId,
  provider,
  degraded,
  reason,
  units,
  cap,
  unit,
  replayed = false,
  model = '',
}) {
  const resolvedModel = String(model || provider?.model || '').trim() || 'default';
  return {
    schema: MODEL_PROVIDER_RECEIPT_SCHEMA,
    action: 'model_call',
    commandId: String(commandId || ''),
    planId: String(planId || ''),
    provider: {
      id: String(provider?.id || ''),
      version: String(provider?.version || ''),
      kind: String(provider?.kind || ''),
      model: resolvedModel,
    },
    degraded: Boolean(degraded),
    reason: redactProviderSecrets(reason || ''),
    units: Number(units) || 0,
    cap: Number(cap) || DEFAULT_COST_CAP.maxUnitsPerCall,
    unit: String(unit || DEFAULT_COST_CAP.unit),
    replayed: Boolean(replayed),
    committed: true,
  };
}

/**
 * Idempotent apply step: refuses invalid/over-cap plans and deduplicates by commandId.
 */
export function applyModelCall(registry, plan, payload = {}, opts = {}) {
  if (!isPlain(plan) || plan.ok !== true) {
    return {
      ok: false,
      code: plan?.code || 'INVALID_PLAN',
      replayed: false,
      result: null,
      receipt: null,
    };
  }
  const commandId = String(opts?.commandId || payload?.commandId || plan.planId || '').trim();
  const ledger = getLedger(registry);
  if (commandId && ledger[commandId]) {
    const saved = ledger[commandId];
    return {
      ok: true,
      replayed: true,
      result: saved.result,
      receipt: { ...saved.receipt, replayed: true },
    };
  }
  const provider = registry?.providers?.[plan.providerId] || {
    id: plan.providerId,
    version: plan.providerVersion || '1.0.0',
    kind: plan.kind || 'llm',
    model: '',
  };
  const usedUnits = Number.isFinite(Number(payload?.units)) ? Number(payload.units) : plan.estimatedUnits;
  const degraded = payload?.degraded !== undefined ? Boolean(payload.degraded) : Boolean(plan.degraded);
  const reason = payload?.reason !== undefined ? String(payload.reason) : String(plan.reason || '');
  const result = payload?.result !== undefined ? payload.result : null;
  const model = String(payload?.model || opts?.model || provider?.model || opts?.env?.P1_LLM_MODEL || '').trim();
  const receipt = buildReceipt({
    commandId,
    planId: plan.planId,
    provider,
    degraded,
    reason,
    units: usedUnits,
    cap: plan.cap,
    unit: plan.unit,
    replayed: false,
    model,
  });
  if (commandId) {
    ledger[commandId] = { result, receipt };
  }
  return {
    ok: true,
    replayed: false,
    result,
    receipt,
  };
}

/**
 * Select an embedding provider and compute a vector, falling back to local_hash when unavailable.
 */
export function embedWithProvider(registry, text, opts = {}) {
  const safeText = String(text ?? '');
  const neg = negotiateProvider(registry, {
    kind: 'embedding',
    required: opts.required || { major: 1 },
    prefer: opts.prefer || '',
  });
  const chosen = neg.provider;
  const injectedEmbed = typeof opts.localEmbedder?.embed === 'function'
    ? (val, o) => opts.localEmbedder.embed(val, o)
    : null;
  const transformersImpl = typeof opts.transformersEmbed === 'function'
    ? opts.transformersEmbed
    : injectedEmbed;

  if (chosen && chosen.id === 'local_transformers' && transformersImpl) {
    try {
      const vec = transformersImpl(safeText, opts);
      if (Array.isArray(vec) && vec.length > 0) {
        return {
          ok: true,
          vector: vec,
          providerId: chosen.id,
          providerVersion: chosen.version,
          degraded: neg.degraded,
          reason: neg.reason || '',
        };
      }
      if (vec && typeof vec.then === 'function') {
        return {
          ok: true,
          vector: embedText(safeText),
          providerId: 'local_hash',
          providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
          degraded: true,
          reason: 'transformers_embed_async_requires_embedWithProviderAsync',
        };
      }
    } catch (err) {
      const errReason = redactProviderSecrets(err?.message || 'transformers_embed_failed');
      return {
        ok: true,
        vector: embedText(safeText),
        providerId: 'local_hash',
        providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
        degraded: true,
        reason: errReason,
      };
    }
  }

  const fallbackReason = chosen && chosen.id === 'local_transformers' && !transformersImpl
    ? 'transformers_embed_fn_missing'
    : (neg.reason || '');
  const fallbackDegraded = chosen?.id !== 'local_hash' ? true : neg.degraded;
  return {
    ok: true,
    vector: embedText(safeText),
    providerId: 'local_hash',
    providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
    degraded: Boolean(fallbackDegraded),
    reason: redactProviderSecrets(fallbackReason),
  };
}

/**
 * Async variant of embedWithProvider that supports Promise-returning local ONNX embedders.
 * Automatically degrades to deterministic local_hash on missing impl, rejection, or invalid vector.
 */
export async function embedWithProviderAsync(registry, text, opts = {}) {
  const safeText = String(text ?? '');
  const neg = negotiateProvider(registry, {
    kind: 'embedding',
    required: opts.required || { major: 1 },
    prefer: opts.prefer || '',
  });
  const chosen = neg.provider;
  const injectedEmbed = typeof opts.localEmbedder?.embed === 'function'
    ? (val, o) => opts.localEmbedder.embed(val, o)
    : null;
  const transformersImpl = typeof opts.transformersEmbed === 'function'
    ? opts.transformersEmbed
    : injectedEmbed;

  if (chosen && chosen.id === 'local_transformers' && transformersImpl) {
    try {
      const vec = await transformersImpl(safeText, opts);
      if (Array.isArray(vec) && vec.length > 0) {
        return {
          ok: true,
          vector: vec,
          providerId: chosen.id,
          providerVersion: chosen.version,
          degraded: neg.degraded,
          reason: neg.reason || '',
        };
      }
      return {
        ok: true,
        vector: embedText(safeText),
        providerId: 'local_hash',
        providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
        degraded: true,
        reason: 'transformers_embed_empty_vector',
      };
    } catch (err) {
      const errReason = redactProviderSecrets(err?.message || 'transformers_embed_failed');
      return {
        ok: true,
        vector: embedText(safeText),
        providerId: 'local_hash',
        providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
        degraded: true,
        reason: errReason,
      };
    }
  }

  const fallbackReason = chosen && chosen.id === 'local_transformers' && !transformersImpl
    ? 'transformers_embed_fn_missing'
    : (neg.reason || '');
  const fallbackDegraded = chosen?.id !== 'local_hash' ? true : neg.degraded;
  return {
    ok: true,
    vector: embedText(safeText),
    providerId: 'local_hash',
    providerVersion: registry?.providers?.local_hash?.version || '1.0.0',
    degraded: Boolean(fallbackDegraded),
    reason: redactProviderSecrets(fallbackReason),
  };
}

function synthesizeDeterministicLocalCompletion(input, schema) {
  const digest = sha16(JSON.stringify({ input, schema: schema || null }));
  const text = typeof input === 'string'
    ? input
    : Array.isArray(input)
      ? input.map((m) => String(m?.content ?? m ?? '')).join(' ')
      : String(input?.prompt ?? input?.text ?? JSON.stringify(input ?? ''));
  const snippet = text.trim().replace(/\s+/g, ' ').slice(0, 80);
  const content = `[local:${digest}] ${snippet || 'deterministic local response'}`;
  return {
    content,
    digest,
    provider: 'local',
    deterministic: true,
  };
}

/**
 * Execute an LLM completion via the negotiated provider.
 * Enforces cost cap via planModelCall before invoking any remote dependency.
 * Automatically degrades to deterministic local generation on missing key, network error, or timeout.
 */
export async function completeWithProvider(registry, req = {}, deps = {}) {
  const prompt = req.prompt ?? '';
  const messages = Array.isArray(req.messages) && req.messages.length
    ? req.messages
    : (prompt ? [{ role: 'user', content: String(prompt) }] : []);
  const inputForPlan = messages.length ? messages : prompt;
  const plan = planModelCall(registry, {
    kind: 'llm',
    input: inputForPlan,
    costCap: req.costCap,
    required: req.required || { major: 1 },
    prefer: req.prefer || '',
    planId: req.planId || '',
  });
  if (!plan.ok) {
    return {
      ok: false,
      code: plan.code,
      plan,
      replayed: false,
      providerId: plan.providerId || '',
      degraded: true,
      reason: redactProviderSecrets(plan.reason || plan.code),
      result: null,
      receipt: null,
    };
  }

  const commandId = String(req.commandId || plan.planId);
  const ledger = getLedger(registry);
  if (commandId && ledger[commandId]) {
    const saved = ledger[commandId];
    return {
      ok: true,
      replayed: true,
      plan,
      providerId: saved.receipt.provider.id,
      degraded: saved.receipt.degraded,
      reason: saved.receipt.reason,
      result: saved.result,
      receipt: { ...saved.receipt, replayed: true },
    };
  }

  const callRemote = typeof deps.callStructuredLlm === 'function' ? deps.callStructuredLlm : null;
  const rawApiKey = String(deps.apiKey ?? '');
  const baseUrl = String(deps.baseUrl ?? registry?.providers?.remote_env?.baseUrl ?? '').trim();
  const model = String(req.model || deps.model || registry?.providers?.remote_env?.model || '').trim();

  if (plan.providerId === 'remote_env' && callRemote) {
    try {
      const llmRes = await callRemote({
        baseUrl,
        apiKey: rawApiKey,
        model,
        messages,
        maxTokens: req.maxTokens ?? 900,
        temperature: req.temperature ?? 0.8,
        timeoutMs: req.timeoutMs ?? 4500,
        extraHeaders: isPlain(deps.extraHeaders) ? deps.extraHeaders : {},
      });
      if (llmRes && llmRes.ok === true) {
        const applied = applyModelCall(registry, plan, {
          result: {
            content: String(llmRes.content ?? ''),
            status: llmRes.status ?? 200,
            latencyMs: llmRes.latencyMs ?? 0,
            provider: 'remote_env',
            deterministic: false,
          },
          model,
          degraded: plan.degraded,
          reason: plan.reason,
          units: Number.isFinite(Number(llmRes.units)) ? Number(llmRes.units) : plan.estimatedUnits,
        }, { commandId });
        return {
          ok: true,
          replayed: applied.replayed,
          plan,
          providerId: applied.receipt.provider.id,
          degraded: applied.receipt.degraded,
          reason: applied.receipt.reason,
          result: applied.result,
          receipt: applied.receipt,
          raw: {
            status: llmRes.status ?? 200,
            latencyMs: llmRes.latencyMs ?? 0,
            errorCode: '',
            errorMessage: '',
          },
        };
      }
      const errMsg = redactProviderSecrets(llmRes?.errorMessage || llmRes?.errorCode || 'remote_llm_failed', rawApiKey);
      const localProvider = registry?.providers?.local || { id: 'local', version: '1.0.0', kind: 'llm' };
      const localPlan = { ...plan, providerId: localProvider.id, providerVersion: localProvider.version, degraded: true, reason: errMsg };
      const localOut = synthesizeDeterministicLocalCompletion(inputForPlan, req.schema);
      const applied = applyModelCall(registry, localPlan, {
        result: localOut,
        degraded: true,
        reason: errMsg,
        units: plan.estimatedUnits,
      }, { commandId });
      return {
        ok: true,
        replayed: applied.replayed,
        plan: localPlan,
        providerId: 'local',
        degraded: true,
        reason: applied.receipt.reason,
        result: applied.result,
        receipt: applied.receipt,
        raw: {
          status: llmRes?.status ?? 0,
          latencyMs: llmRes?.latencyMs ?? 0,
          errorCode: redactProviderSecrets(llmRes?.errorCode || 'REMOTE_ERROR', rawApiKey),
          errorMessage: errMsg,
        },
      };
    } catch (err) {
      const errMsg = redactProviderSecrets(err?.message || err?.name || 'remote_llm_threw', rawApiKey);
      const localProvider = registry?.providers?.local || { id: 'local', version: '1.0.0', kind: 'llm' };
      const localPlan = { ...plan, providerId: localProvider.id, providerVersion: localProvider.version, degraded: true, reason: errMsg };
      const localOut = synthesizeDeterministicLocalCompletion(inputForPlan, req.schema);
      const applied = applyModelCall(registry, localPlan, {
        result: localOut,
        degraded: true,
        reason: errMsg,
        units: plan.estimatedUnits,
      }, { commandId });
      return {
        ok: true,
        replayed: applied.replayed,
        plan: localPlan,
        providerId: 'local',
        degraded: true,
        reason: applied.receipt.reason,
        result: applied.result,
        receipt: applied.receipt,
        raw: {
          status: 0,
          latencyMs: 0,
          errorCode: redactProviderSecrets(err?.name || 'NETWORK_ERROR', rawApiKey),
          errorMessage: errMsg,
        },
      };
    }
  }

  const localReason = plan.providerId === 'remote_env' && !callRemote
    ? 'remote_llm_client_missing'
    : (plan.reason || 'local_fallback');
  const localProvider = registry?.providers?.local || { id: 'local', version: '1.0.0', kind: 'llm' };
  const localPlan = {
    ...plan,
    providerId: localProvider.id,
    providerVersion: localProvider.version,
    degraded: true,
    reason: localReason,
  };
  const localOut = synthesizeDeterministicLocalCompletion(inputForPlan, req.schema);
  const applied = applyModelCall(registry, localPlan, {
    result: localOut,
    degraded: true,
    reason: localReason,
    units: plan.estimatedUnits,
  }, { commandId });
  return {
    ok: true,
    replayed: applied.replayed,
    plan: localPlan,
    providerId: applied.receipt.provider.id,
    degraded: applied.receipt.degraded,
    reason: applied.receipt.reason,
    result: applied.result,
    receipt: applied.receipt,
  };
}
