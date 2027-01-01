// src/core/production_assistant.mjs - Pure core logic for Module 09+10 (Asset Library & Production Assistant).
// Zero-dependency ESM: no IO, no network, no clock defaults inside pure validators.
// Follows ComfyUI prompt_id/history/interrupt semantics: explicit confirm, bounded jobs,
// honest deterministic intent parsing, immutable target snapshots, and stale-adopt refusal.

export const PRODUCTION_MODULE_VERSION = '1.0.0';
export const JOB_STATUSES = Object.freeze(['queued', 'running', 'ready', 'cancelled', 'failed']);
export const TERMINAL_JOB_STATUSES = Object.freeze(['ready', 'cancelled', 'failed']);
export const ASSET_ORIGINS = Object.freeze(['original', 'imported', 'derived', 'generated_candidate']);
export const ASSET_SCOPES = Object.freeze(['project', 'work', 'actor', 'scene', 'shot', 'global']);

export const CANCEL_BILLING_NOTICE =
  '已标记取消；队列任务已停止。若外部服务已开始生成，无法保证停止外部计费。';

const MAX_COUNT = 4;
const DEFAULT_COST_CAP = 0.20;

const AUDIO_REQUEST_RE = /配乐|音乐|bgm|music|音效|声音|配音|语音|audio|voice|sound\s*effect|sfx/i;

export function isAudioIntent(rawText = '') {
  return AUDIO_REQUEST_RE.test(String(rawText || ''));
}

export function normalizePricingContract(pricing = null) {
  if (!pricing || typeof pricing !== 'object') return null;
  const perImage = Number(pricing.perImage);
  const currency = typeof pricing.currency === 'string' && pricing.currency.trim()
    ? pricing.currency.trim().slice(0, 16)
    : '';
  const source = typeof pricing.source === 'string' && pricing.source.trim()
    ? pricing.source.trim().slice(0, 80)
    : 'adapter_contract';
  if (!Number.isFinite(perImage) || perImage < 0 || !currency) return null;
  return {
    known: true,
    perImage,
    currency,
    source,
    capEnforced: pricing.capEnforced === true,
  };
}

const TRANSITIONS = Object.freeze({
  queued: Object.freeze(['running', 'cancelled', 'failed']),
  running: Object.freeze(['ready', 'failed', 'cancelled']),
  ready: Object.freeze([]),
  cancelled: Object.freeze([]),
  failed: Object.freeze([]),
});

export function canTransitionJob(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}

export function normalizeAssetMeta(meta = {}, asset = {}, fallbackProjectId = 'default', fallbackPreset = 'windblume') {
  const m = meta && typeof meta === 'object' ? meta : {};
  const a = asset && typeof asset === 'object' ? asset : {};
  const mime = String(a.mime || m.mime || '');
  const inferredKind = m.kind || (mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : 'other');
  const origin = ASSET_ORIGINS.includes(m.origin)
    ? m.origin
    : (m.candidate || m.jobId ? 'generated_candidate' : 'imported');
  const scope = ASSET_SCOPES.includes(m.scope) ? m.scope : 'project';
  const tags = Array.isArray(m.tags)
    ? [...new Set(m.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 20)
    : [];
  const version = Number.isInteger(m.version) && m.version >= 1 ? m.version : 1;
  return {
    origin,
    version,
    parentAssetId: m.parentAssetId ? String(m.parentAssetId) : null,
    source: typeof m.source === 'string' && m.source.trim()
      ? m.source.trim().slice(0, 200)
      : (origin === 'generated_candidate' ? 'production_assistant' : 'local_import'),
    license: typeof m.license === 'string' && m.license.trim() ? m.license.trim().slice(0, 120) : 'local-private',
    scope,
    kind: String(inferredKind),
    label: typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 120) : (a.filename || m.filename || a.url || ''),
    tags,
    projectId: typeof m.projectId === 'string' && m.projectId.trim() ? m.projectId.trim() : fallbackProjectId,
    preset: typeof m.preset === 'string' && m.preset.trim() ? m.preset.trim() : fallbackPreset,
    candidate: Boolean(m.candidate || origin === 'generated_candidate'),
    jobId: m.jobId ? String(m.jobId) : null,
    protected: Boolean(m.protected || origin === 'original' || m.candidate || m.jobId),
    immutable: true,
    createdAt: Number.isFinite(Number(m.createdAt))
      ? Number(m.createdAt)
      : (Number.isFinite(Number(a.createdAt)) ? Number(a.createdAt) : 0),
    sha256: String(m.sha256 || ''),
    contentKey: String(m.contentKey || ''),
    sizeBytes: Math.max(0, Number(m.sizeBytes ?? a.sizeBytes ?? 0)) || 0,
    imgMeta: m.imgMeta || null,
  };
}

export function filterAssetCatalog(entries = [], query = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const q = String(query.q || '').trim().toLowerCase();
  const kind = String(query.kind || '').trim().toLowerCase();
  const origin = String(query.origin || '').trim().toLowerCase();
  const scope = String(query.scope || '').trim().toLowerCase();
  const license = String(query.license || '').trim().toLowerCase();
  const status = String(query.status || '').trim().toLowerCase();
  const projectId = String(query.projectId || '').trim();

  return list.filter((entry) => {
    if (!entry) return false;
    const meta = entry.meta || {};
    if (projectId && projectId !== 'all' && meta.projectId && meta.projectId !== projectId) return false;
    if (kind && kind !== 'all') {
      const ek = String(meta.kind || '').toLowerCase();
      const mime = String(entry.mime || '').toLowerCase();
      if (ek !== kind && !mime.startsWith(`${kind}/`)) return false;
    }
    if (origin && origin !== 'all' && String(meta.origin || '').toLowerCase() !== origin) return false;
    if (scope && scope !== 'all' && String(meta.scope || '').toLowerCase() !== scope) return false;
    if (license && license !== 'all' && !String(meta.license || '').toLowerCase().includes(license)) return false;
    if (status === 'referenced' && !(entry.refCount > 0)) return false;
    if (status === 'orphan' && (entry.refCount > 0 || entry.protected)) return false;
    if (status === 'candidate' && !meta.candidate) return false;
    if (status === 'protected' && !entry.protected) return false;
    if (q) {
      const hay = [
        entry.assetId,
        entry.filename,
        entry.url,
        meta.label,
        meta.source,
        meta.license,
        meta.origin,
        meta.scope,
        meta.kind,
        ...(meta.tags || []),
        ...(entry.refs || []),
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// Deterministic, honest intent parser: explains what it understood and what remains unknown.
export function parseProductionIntent(rawText = '', context = {}) {
  const text = String(rawText || '').trim();
  const understood = [];
  const unknowns = [];
  const constraints = [];

  // Asset kind inference
  let assetKind = context.defaultKind && ['actor', 'scene', 'prop'].includes(context.defaultKind)
    ? context.defaultKind
    : 'unknown';
  if (/人物|角色|立绘|头像|半身|全身|服装|雨衣|actor|portrait|character/i.test(text)) {
    assetKind = 'actor';
    understood.push('目标类型：人物/立绘（actor）');
  } else if (/场景|背景|广场|街道|夜景|雨夜|白天|黄昏|室内|scene|background/i.test(text)) {
    assetKind = 'scene';
    understood.push('目标类型：场景/背景（scene）');
  } else if (/道具|物件|信物|钟表|书信|武器|prop|item/i.test(text)) {
    assetKind = 'prop';
    understood.push('目标类型：道具（prop）');
  } else if (assetKind !== 'unknown') {
    understood.push(`目标类型：沿用当前上下文（${assetKind}）`);
  } else {
    unknowns.push('未识别明确素材类型（人物/场景/道具），请在确认前选择。');
  }

  // Count inference (clamped 1..MAX_COUNT)
  let count = 1;
  const countMatch = text.match(/(\d+)\s*(?:张|幅|份|个|候选)/);
  if (countMatch) {
    const parsed = Number(countMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      count = Math.min(MAX_COUNT, parsed);
      if (parsed > MAX_COUNT) {
        constraints.push(`单次最多生成 ${MAX_COUNT} 张候选（已从 ${parsed} 截断）。`);
      }
      understood.push(`计划数量：${count} 张候选`);
    }
  } else {
    understood.push('计划数量：1 张候选（默认）');
  }

  // Explicit constraints
  if (/透明|抠图|无背景|alpha|transparent/i.test(text)) constraints.push('尽量保留干净可抠图背景（透明需求）');
  if (/不改原图|保留原|不变|original|keep/i.test(text)) constraints.push('严禁覆盖原图，仅产出独立候选');
  if (/夜景|夜晚|黑夜|night/i.test(text)) constraints.push('光照倾向：夜景');
  if (/黄昏|傍晚|dusk|sunset/i.test(text)) constraints.push('光照倾向：黄昏');
  if (/雨|雨衣|雨夜|rain/i.test(text)) constraints.push('天气/氛围：雨天');
  if (/横屏|横构图|16:9|landscape/i.test(text)) constraints.push('构图：横屏（1536x864）');
  if (/竖屏|竖构图|立绘比例|portrait/i.test(text)) constraints.push('构图：竖屏（1024x1408）');
  if (/水彩|油画|赛博|像素|二次元|国风|watercolor|pixel|anime/i.test(text)) {
    const st = text.match(/水彩|油画|赛博|像素|二次元|国风|watercolor|pixel|anime/i);
    if (st) constraints.push(`风格线索：${st[0]}`);
  }
  const audioRequested = isAudioIntent(text);
  if (audioRequested) {
    unknowns.push('当前生产助手不支持音乐/音频生成或抓取，请导入本地音频文件。禁止静默生成无关图片。');
  }

  // References: only explicitly allowed references from current context
  const allowedReferences = [];
  for (const ref of Array.isArray(context.allowedReferences) ? context.allowedReferences : []) {
    if (!ref || typeof ref !== 'object') continue;
    if (ref.visibility === 'secret' || ref.restricted === true) continue;
    if (ref.url && String(ref.url).startsWith('/assets/')) {
      allowedReferences.push({
        assetId: ref.assetId || null,
        url: String(ref.url),
        label: String(ref.label || ref.assetId || ref.url),
        origin: String(ref.origin || 'imported'),
      });
    }
  }
  if (/参考|照着|根据/.test(text) && !allowedReferences.length) {
    unknowns.push('你提到了参考，但当前上下文没有已授权的参考素材。');
  }

  const size = assetKind === 'actor' ? '1024x1408' : '1536x864';
  const providerMode = context.providerMode || 'offline';
  const capRaw = context.costCap;
  const hasCap = capRaw !== undefined && capRaw !== null && capRaw !== '' && Number.isFinite(Number(capRaw)) && Number(capRaw) >= 0;
  const cap = hasCap ? Number(capRaw) : DEFAULT_COST_CAP;
  const trustedPricing = providerMode === 'external' ? normalizePricingContract(context.pricing) : null;

  let costEstimate;
  if (providerMode === 'local_mock') {
    costEstimate = {
      providerMode,
      priceKnown: true,
      perImage: 0,
      total: 0,
      currency: 'LOCAL_MOCK',
      pricingSource: 'local_mock',
      cap,
      capEnforced: true,
      overCap: false,
      requiresUnknownPriceAck: false,
      note: '本地模拟适配器：费用为 0（无真实外部计费）',
    };
  } else if (providerMode === 'offline') {
    costEstimate = {
      providerMode,
      priceKnown: true,
      perImage: 0,
      total: 0,
      currency: 'NONE',
      pricingSource: 'offline',
      cap,
      capEnforced: true,
      overCap: false,
      requiresUnknownPriceAck: false,
      note: '未配置外部生图适配器：仅支持本地导入与资产管理（无外部调用/费用）',
    };
  } else if (trustedPricing) {
    const totalCost = Math.round(trustedPricing.perImage * count * 10000) / 10000;
    const overCap = hasCap && totalCost > cap;
    if (overCap) {
      unknowns.push(`预计费用 ${totalCost} ${trustedPricing.currency} 超过上限 ${cap} ${trustedPricing.currency}，请降低数量或提高上限后再确认。`);
    }
    if (!trustedPricing.capEnforced) {
      unknowns.push('外部适配器未承诺硬性费用上限强制拦截，请自行核对外部账单。');
    }
    costEstimate = {
      providerMode,
      priceKnown: true,
      perImage: trustedPricing.perImage,
      total: totalCost,
      currency: trustedPricing.currency,
      pricingSource: trustedPricing.source,
      cap,
      capEnforced: trustedPricing.capEnforced,
      overCap,
      requiresUnknownPriceAck: false,
      note: trustedPricing.capEnforced
        ? `依据适配器报价契约（${trustedPricing.source}）估算；取消请求无法保证停止已开始的外部计费`
        : `依据适配器报价契约（${trustedPricing.source}）估算；外部上限非硬性账单保证，取消无法保证停止计费`,
    };
  } else {
    unknowns.push('外部适配器未提供可信单价契约，费用未知（unknown）；本地预算上限仅作提醒，无法承诺外部账单强制拦截。');
    costEstimate = {
      providerMode,
      priceKnown: false,
      perImage: null,
      total: null,
      currency: 'UNKNOWN',
      pricingSource: 'unknown',
      cap,
      capEnforced: false,
      overCap: false,
      requiresUnknownPriceAck: true,
      note: '价格未知（适配器未提供可信报价）：提交前须显式确认未知价格与用户自负上限免责声明；本系统不承诺强制拦截外部账单',
    };
  }

  if (!text) {
    unknowns.push('输入意图为空，请描述你要制作的画面/素材。');
  }

  const hasUnmatched = text.length > 0 && understood.length <= 1 && constraints.length === 0;
  if (hasUnmatched) {
    unknowns.push('确定性解析仅提取类型、数量与常见关键词；其余描述将原样传递给适配器，不承诺完整语义理解。');
  }

  return {
    parserMode: 'deterministic',
    parserNotice: '确定性关键词解析器（非完整语义理解）：已列出已识别字段与未识别项。',
    rawIntent: text,
    assetKind,
    audioRequested,
    count,
    size,
    constraints,
    allowedReferences,
    costEstimate,
    understood,
    unknowns,
    requiresConfirmation: true,
    canExecute: Boolean(text && !audioRequested && providerMode !== 'offline' && assetKind !== 'unknown' && !costEstimate.overCap),
  };
}

export function buildTargetSnapshot({
  projectId = 'default',
  preset = 'windblume',
  epoch = 'initial',
  targetType = 'shot',
  workId = null,
  workRev = null,
  shotId = null,
  shotGeneration = null,
  shotIndex = null,
  shotLocked = false,
  shotLabel = '',
  clipId = null,
  field = 'sceneId',
  actorId = null,
  actorRev = null,
  sceneId = null,
  label = '',
} = {}) {
  return {
    projectId: String(projectId || 'default'),
    preset: String(preset || 'windblume'),
    epoch: String(epoch || 'initial'),
    targetType: String(targetType || 'shot'),
    workId: workId ? String(workId) : null,
    workRev: Number.isInteger(workRev) ? workRev : null,
    shotId: shotId ? String(shotId) : null,
    shotGeneration: shotGeneration !== null && shotGeneration !== undefined ? String(shotGeneration) : null,
    shotIndex: Number.isInteger(shotIndex) ? shotIndex : null,
    shotLocked: Boolean(shotLocked),
    shotLabel: String(shotLabel || ''),
    clipId: clipId ? String(clipId) : null,
    field: field === 'actorId' ? 'actorId' : 'sceneId',
    actorId: actorId ? String(actorId) : null,
    actorRev: Number.isInteger(actorRev) ? actorRev : null,
    sceneId: sceneId ? String(sceneId) : null,
    label: String(label || ''),
  };
}

// Evaluate whether a job's captured target snapshot still matches current live owner state.
// Never throws. Moving or renaming a shot keeps it bound by stable shotId (NOT stale by index/label).
export function evaluateTargetValidity(snapshot, current = {}) {
  const reasons = [];
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, status: 'deleted', reasons: ['缺少目标快照，无法安全采用。'] };
  }
  if (snapshot.projectId !== (current.projectId || 'default')) {
    reasons.push(`工程已切换（原：${snapshot.projectId}，现：${current.projectId || 'default'}）`);
    return { ok: false, status: 'scope_mismatch', reasons };
  }
  if (snapshot.preset !== (current.preset || 'windblume')) {
    reasons.push(`剧本已切换（原：${snapshot.preset}，现：${current.preset || 'windblume'}）`);
    return { ok: false, status: 'scope_mismatch', reasons };
  }
  if (snapshot.epoch && current.epoch && snapshot.epoch !== current.epoch) {
    reasons.push(`运行代次已变更（原：${snapshot.epoch}，现：${current.epoch}）`);
    return { ok: false, status: 'scope_mismatch', reasons };
  }

  if (snapshot.targetType === 'actor') {
    if (!current.exists) {
      return { ok: false, status: 'deleted', reasons: ['目标角色已不存在，候选保留在素材库。'] };
    }
    if (snapshot.actorRev !== null && Number.isInteger(current.actorRev) && snapshot.actorRev !== current.actorRev) {
      return {
        ok: false,
        status: 'stale',
        reasons: [`目标角色版本已更新（原 rev ${snapshot.actorRev}，现 rev ${current.actorRev}），拒绝静默覆盖。`],
      };
    }
    return { ok: true, status: 'valid', reasons: [] };
  }

  if (snapshot.targetType === 'library') {
    return { ok: true, status: 'valid', reasons: [] };
  }

  // Work / shot / clip target
  if (!current.workExists) {
    return { ok: false, status: 'deleted', reasons: ['目标作品已不存在，候选保留在素材库。'] };
  }
  if (snapshot.shotId && !current.shotExists) {
    return { ok: false, status: 'deleted', reasons: [`目标镜头 ${snapshot.shotId} 已被删除，候选保留在素材库。`] };
  }
  if (snapshot.clipId && !current.clipExists) {
    return { ok: false, status: 'deleted', reasons: [`目标片段 ${snapshot.clipId} 已被删除，候选保留在素材库。`] };
  }
  if (snapshot.shotGeneration && current.shotGeneration && snapshot.shotGeneration !== current.shotGeneration) {
    return {
      ok: false,
      status: 'recreated',
      reasons: ['目标镜头已被重建（generation 不一致），拒绝静默覆盖。'],
    };
  }
  if (current.locked) {
    return {
      ok: false,
      status: 'locked',
      reasons: ['目标镜头或片段已锁定，请先解锁后再采用。'],
    };
  }
  if (snapshot.workRev !== null && Number.isInteger(current.workRev) && snapshot.workRev !== current.workRev) {
    return {
      ok: false,
      status: 'stale',
      reasons: [`目标作品版本已变更（原 rev ${snapshot.workRev}，现 rev ${current.workRev}），拒绝静默覆盖。`],
    };
  }
  return { ok: true, status: 'valid', reasons: [] };
}

// Recover durable jobs after server restart without auto-retrying paid work.
export function recoverJobsOnBoot(jobsMap = {}, now = 0) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : 0;
  const src = jobsMap && typeof jobsMap === 'object' ? jobsMap : {};
  const next = {};
  let recoveredCount = 0;
  for (const [id, job] of Object.entries(src)) {
    if (!job || typeof job !== 'object') continue;
    if (job.status === 'running') {
      next[id] = {
        ...job,
        status: 'failed',
        errorCode: 'SERVER_RESTARTED',
        errorMessage: '服务已重启，进行中的任务已中止（未自动重试，已有候选保留）。',
        recoveredAt: ts,
        updatedAt: ts,
      };
      recoveredCount += 1;
    } else if (job.status === 'queued') {
      next[id] = {
        ...job,
        status: 'failed',
        errorCode: 'SERVER_RESTARTED_QUEUED',
        errorMessage: '服务已重启，排队任务已暂停（未自动重试，可手动点击重试）。',
        recoveredAt: ts,
        updatedAt: ts,
      };
      recoveredCount += 1;
    } else {
      next[id] = job;
    }
  }
  return { jobs: next, recoveredCount };
}

// Collect all /assets/ URLs referenced by durable production jobs (candidates + input refs).
export function collectJobAssetRefs(jobsMap = {}) {
  const refs = new Map();
  const add = (url, reason) => {
    const u = String(url || '').trim().replace(/[?#].*$/, '');
    if (!u.startsWith('/assets/')) return;
    if (!refs.has(u)) refs.set(u, new Set());
    refs.get(u).add(reason);
  };
  for (const job of Object.values(jobsMap && typeof jobsMap === 'object' ? jobsMap : {})) {
    if (!job || typeof job !== 'object') continue;
    const jid = job.jobId || 'unknown';
    for (const c of Array.isArray(job.candidates) ? job.candidates : []) {
      if (c?.url) add(c.url, `job:${jid}:candidate`);
    }
    for (const r of Array.isArray(job.allowedReferences) ? job.allowedReferences : []) {
      if (r?.url) add(r.url, `job:${jid}:ref`);
    }
  }
  return refs;
}
