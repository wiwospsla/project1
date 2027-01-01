// src/ui/static/production_assistant.js - Shared Module 09+10 UI Drawer.
// Reusable across Director, OC Gallery, and Shared Workbench.
// Exposes window.p1ProductionAssistant.open({ tab, getContext, onAdopted }).

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    n.appendChild(typeof c === 'object' && c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
}

const ORIGIN_ZH = {
  original: '原图',
  imported: '本地导入',
  derived: '派生版本',
  generated_candidate: '生成候选',
};
const STATUS_ZH = {
  queued: '排队中',
  running: '生成中',
  ready: '候选就绪',
  cancelled: '已取消',
  failed: '失败',
};
const KIND_ZH = {
  image: '图片素材',
  actor: '人物/立绘',
  scene: '场景/背景',
  prop: '道具',
  audio: '音频素材',
};
const IMPORT_STATUS_ZH = {
  waiting: '待导入',
  uploading: '导入中',
  imported: '已导入',
  deduplicated: '已复用现有素材',
  failed: '失败',
  cancelled: '已取消（未开始）',
};
const DEFAULT_IMPORT_LIMITS = {
  maxAssetBytes: 2 * 1024 * 1024,
  maxBodyBytes: 4 * 1024 * 1024,
  acceptMimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function defaultLabelFromFilename(name) {
  const raw = String(name || '').trim();
  if (!raw) return '未命名素材';
  return raw.replace(/\.[^.]+$/, '').slice(0, 120) || raw.slice(0, 120);
}

function safeOriginValue(v) {
  return v === 'original' ? 'original' : (v === 'derived' ? 'derived' : 'imported');
}

function estimatePayloadBytes(fileSize) {
  // Base64 expands raw bytes by ~4/3 plus JSON envelope overhead (~4 KB buffer).
  return Math.ceil((Number(fileSize) || 0) * 4 / 3) + 4096;
}

function preflightImportFile(file, limits = DEFAULT_IMPORT_LIMITS) {
  const maxAssetBytes = Number(limits?.maxAssetBytes) || DEFAULT_IMPORT_LIMITS.maxAssetBytes;
  const maxBodyBytes = Number(limits?.maxBodyBytes) || DEFAULT_IMPORT_LIMITS.maxBodyBytes;
  const acceptMimes = Array.isArray(limits?.acceptMimes) && limits.acceptMimes.length
    ? limits.acceptMimes
    : DEFAULT_IMPORT_LIMITS.acceptMimes;
  const mime = String(file?.type || '').trim().toLowerCase();
  const size = Number(file?.size) || 0;

  if (!size) {
    return { ok: false, code: 'EMPTY_ASSET', message: '文件内容为空，无法导入，请重新选择有效图片。' };
  }
  if (mime && !acceptMimes.includes(mime)) {
    return {
      ok: false,
      code: 'INVALID_MIME',
      message: `不支持的文件类型（${mime}）。请选择 PNG、JPEG、WebP 或 GIF 图片。`,
    };
  }
  if (size > maxAssetBytes) {
    return {
      ok: false,
      code: 'ASSET_TOO_LARGE',
      message: `文件体积 ${formatBytes(size)} 超过单文件上限 ${formatBytes(maxAssetBytes)}，请压缩或缩小尺寸后重试。`,
    };
  }
  const estPayload = estimatePayloadBytes(size);
  if (estPayload > maxBodyBytes) {
    return {
      ok: false,
      code: 'BODY_TOO_LARGE',
      message: `编码后预计请求体 ${formatBytes(estPayload)} 超过接口上限 ${formatBytes(maxBodyBytes)}，请适当压缩文件后重试。`,
    };
  }
  return { ok: true };
}

function formatImportError(res) {
  const code = res?.data?.code || '';
  if (res?.data?.message) return String(res.data.message);
  if (res?.status === 413 || code === 'BODY_TOO_LARGE') {
    return '编码后请求体超过服务端上限，请压缩或缩小图片后重试。';
  }
  if (code === 'ASSET_TOO_LARGE') return '文件超过单文件大小上限，请压缩后重试。';
  if (code === 'INVALID_MIME') return '文件格式不受支持（服务端校验未通过），请选择 PNG/JPEG/WebP/GIF 图片。';
  if (code === 'INVALID_DIMENSIONS') return '图片尺寸超出安全解码上限，请缩小分辨率后重试。';
  if (code === 'INVALID_BASE64' || code === 'INVALID_DATA_URL') return '图片编码或文件内容损坏，请重新导出后重试。';
  if (code === 'EMPTY_ASSET') return '文件内容为空，无法导入。';
  return `导入失败（${code || `HTTP ${res?.status || '网络错误'}`}），请稍后重试或检查文件。`;
}

function makeImportQueueId() {
  return makeCommandId('impq');
}

function makeTechDetails(summaryText, rows = []) {
  const clean = rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  if (!clean.length) return null;
  const dl = el('dl', { class: 'pa-tech-list' });
  for (const [k, v] of clean) {
    dl.append(el('div', { class: 'pa-tech-row' },
      el('dt', { text: k }),
      el('dd', { text: String(v) }),
    ));
  }
  return el('details', { class: 'pa-tech-details' },
    el('summary', { text: summaryText }),
    dl,
  );
}

function summarizePrompt(prompt, fallback = '制作任务') {
  const raw = String(prompt || '').trim();
  if (!raw) return fallback;
  return raw.length > 36 ? `${raw.slice(0, 36)}…` : raw;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取本地文件失败'));
    r.readAsDataURL(file);
  });
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    cache: 'no-store',
    ...opts,
    headers: {
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok && data?.ok !== false, status: res.status, data };
}

function makeCommandId(prefix = 'cmd') {
  const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID().replaceAll('-', '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

function formatCostSummary(ce = {}) {
  if (!ce || typeof ce !== 'object') return '费用信息未知';
  if (ce.providerMode === 'local_mock') return '费用：0（本地模拟，无真实计费）';
  if (ce.providerMode === 'offline') return '费用：0（未启用外部适配器）';
  if (ce.priceKnown === false || ce.total === null || ce.total === undefined) {
    return `价格：未知（unknown，本地提醒上限 ${ce.cap ?? '-'}，不承诺强制拦截外部账单）`;
  }
  const enforceLabel = ce.capEnforced ? '适配器承诺上限控制' : '上限非硬性账单保证';
  return `预计费用：${ce.total} ${ce.currency || ''}（单价 ${ce.perImage}，上限 ${ce.cap}，${enforceLabel}）`;
}

function createDrawer() {
  let dialog = null;
  let activeTab = 'library';
  let currentGetContext = () => ({ targetType: 'library' });
  let currentOnAdopted = null;
  let statusInfo = null;
  let lastPlan = null;
  let pendingPlanCommand = null; // stable command context for current plan draft
  let pendingAdoptAttempts = new Map(); // attemptKey -> { commandId, projectId, epoch, payload }
  let pendingRetryCommands = new Map(); // jobId -> { commandId, projectId, epoch }
  let lastNotice = { text: '', kind: '' };
  let libraryItems = [];
  let jobsList = [];
  let pollTimer = null;
  let lastFocus = null;
  let filters = { q: '', kind: 'all', origin: 'all', scope: 'all', status: 'all' };
  let draftIntent = '';
  let draftKind = '';
  let draftCap = '0.20';

  // Local multi-file import queue state (no fabricated resumable upload; sequential per-file POST).
  let importQueue = [];
  let importRunning = false;
  let importCancelRequested = false;
  let importDefaultLabel = '';
  let importDefaultLicense = 'local-private';
  let importDefaultOrigin = 'original';
  let importLiveMessage = '';

  const refs = {};

  function activeImportLimits() {
    return statusInfo?.importLimits || DEFAULT_IMPORT_LIMITS;
  }

  function revokeItemPreview(item) {
    if (item?.previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try { URL.revokeObjectURL(item.previewUrl); } catch { /* ignore */ }
      item.previewUrl = '';
    }
  }

  function announceImport(msg) {
    importLiveMessage = String(msg || '');
    if (refs.importLive) refs.importLive.textContent = importLiveMessage;
  }

  function currentProjectSummary() {
    if (statusInfo?.projectLabel) return statusInfo.projectLabel;
    if (statusInfo?.projectId && statusInfo.projectId !== 'default') return statusInfo.projectId;
    return '默认工程';
  }

  function enqueueImportFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return 0;
    const limits = activeImportLimits();
    const defaultLic = importDefaultLicense.trim() || 'local-private';
    const defaultOri = safeOriginValue(importDefaultOrigin);
    let added = 0;
    let preflightFailed = 0;

    for (const file of files) {
      const check = preflightImportFile(file, limits);
      const customDefaultLabel = importDefaultLabel.trim();
      const label = customDefaultLabel
        ? (files.length === 1 ? customDefaultLabel : `${customDefaultLabel} ${added + 1}`)
        : defaultLabelFromFilename(file.name);
      let previewUrl = '';
      if (check.ok && (!file.type || file.type.startsWith('image/'))
          && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try { previewUrl = URL.createObjectURL(file); } catch { previewUrl = ''; }
      }
      const item = {
        id: makeImportQueueId(),
        file,
        filename: String(file.name || 'import.png'),
        mime: String(file.type || '').trim().toLowerCase() || '未知类型',
        sizeBytes: Number(file.size) || 0,
        previewUrl,
        label,
        license: defaultLic,
        origin: defaultOri,
        status: check.ok ? 'waiting' : 'failed',
        error: check.ok ? '' : check.message,
        errorCode: check.ok ? '' : check.code,
        resultAssetId: '',
        resultLabel: '',
        resultUrl: '',
        deduplicated: false,
        canRetry: check.ok, // invalid mime / empty / oversized cannot succeed unless user replaces file
      };
      importQueue.push(item);
      added += 1;
      if (!check.ok) preflightFailed += 1;
    }
    if (files.length === 1 && importDefaultLabel.trim()) {
      importDefaultLabel = '';
    }
    const msg = preflightFailed
      ? `已加入 ${added} 个文件，其中 ${preflightFailed} 个未通过本地预检，已标出原因；其余文件可继续导入。`
      : `已加入 ${added} 个待导入文件，确认名称/分类后可点击导入。`;
    announceImport(msg);
    setNotice(msg, preflightFailed ? 'warn' : '');
    renderLibrary();
    return added;
  }

  async function importSingleQueueItem(item) {
    if (!item || item.status === 'imported' || item.status === 'deduplicated') return false;
    const limits = activeImportLimits();
    const check = preflightImportFile(item.file, limits);
    if (!check.ok) {
      item.status = 'failed';
      item.error = check.message;
      item.errorCode = check.code;
      item.canRetry = false;
      renderImportQueueSection();
      return false;
    }
    item.status = 'uploading';
    item.error = '';
    item.errorCode = '';
    renderImportQueueSection();
    announceImport(`正在导入 ${item.label || item.filename}…`);

    let dataUrl = '';
    try {
      dataUrl = await readFileAsDataUrl(item.file);
    } catch (err) {
      item.status = 'failed';
      item.error = err?.message || '读取本地文件失败，请确认文件未被移动或占用。';
      item.errorCode = 'READ_ERROR';
      item.canRetry = true;
      renderImportQueueSection();
      return false;
    }

    let r;
    try {
      r = await apiJson('/api/production/library/import', {
        method: 'POST',
        body: JSON.stringify({
          filename: item.filename,
          dataUrl,
          label: item.label.trim() || item.filename,
          license: item.license.trim() || 'local-private',
          origin: safeOriginValue(item.origin),
          scope: 'project',
          source: 'local_import',
        }),
      });
    } catch {
      r = { ok: false, status: 0, data: { code: 'NETWORK_ERROR', message: '网络或本地服务暂不可用，请稍后重试此文件。' } };
    }

    if (!r.ok) {
      item.status = 'failed';
      item.error = formatImportError(r);
      item.errorCode = r.data?.code || `HTTP_${r.status || 0}`;
      item.canRetry = !(r.data?.code === 'INVALID_MIME' || r.data?.code === 'ASSET_TOO_LARGE' || r.data?.code === 'INVALID_DIMENSIONS' || r.data?.code === 'EMPTY_ASSET' || r.status === 413);
      renderImportQueueSection();
      return false;
    }

    item.deduplicated = Boolean(r.data.deduplicated);
    item.status = item.deduplicated ? 'deduplicated' : 'imported';
    item.resultAssetId = r.data.assetId || '';
    item.resultUrl = r.data.url || '';
    item.resultLabel = r.data.meta?.label || item.label || item.filename;
    item.error = '';
    item.errorCode = '';
    item.canRetry = false;
    renderImportQueueSection();
    return true;
  }

  async function runImportQueue(targetItems) {
    if (importRunning) return;
    const queue = (targetItems || []).filter((item) => item && (item.status === 'waiting' || item.status === 'cancelled' || (item.status === 'failed' && item.canRetry)));
    if (!queue.length) {
      setNotice('当前没有可导入的待处理文件。请先选择本地图片。', 'warn');
      announceImport('当前没有可导入的待处理文件。');
      return;
    }
    importRunning = true;
    importCancelRequested = false;
    renderImportQueueSection();

    let importedCount = 0;
    let dedupCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;

    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      if (importCancelRequested) {
        if (item.status === 'waiting' || item.status === 'cancelled') {
          item.status = 'cancelled';
          cancelledCount += 1;
        }
        continue;
      }
      const ok = await importSingleQueueItem(item);
      if (ok) {
        if (item.deduplicated) dedupCount += 1;
        else importedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    importRunning = false;
    const wasCancelled = importCancelRequested;
    importCancelRequested = false;

    const parts = [];
    if (importedCount) parts.push(`成功导入 ${importedCount} 个`);
    if (dedupCount) parts.push(`复用现有素材 ${dedupCount} 个`);
    if (failedCount) parts.push(`本次失败 ${failedCount} 个`);
    const priorFailedCount = importQueue.filter((it) => it.status === 'failed').length;
    if (!failedCount && priorFailedCount > 0) parts.push(`队列另有 ${priorFailedCount} 个失败/未通过预检项`);
    if (cancelledCount) parts.push(`已取消未开始 ${cancelledCount} 个`);
    const suffix = wasCancelled ? '（正在写入的单文件已完成，后续队列已停止）' : '';
    const summary = parts.length ? `${parts.join('，')}${suffix}。未自动绑定到任何角色或作品。` : '队列处理结束。';
    const noticeKind = (failedCount || priorFailedCount) ? 'warn' : (importedCount || dedupCount ? 'ok' : 'warn');
    setNotice(summary, noticeKind);
    announceImport(summary);
    await loadLibrary();
  }

  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function startPoll() {
    stopPoll();
    pollTimer = setInterval(() => {
      if (!dialog?.open) { stopPoll(); return; }
      const hasActive = jobsList.some((j) => j.status === 'queued' || j.status === 'running');
      if (hasActive && activeTab === 'jobs') void loadJobs(true);
    }, 800);
  }

  function setNotice(text, kind = '') {
    lastNotice = { text, kind };
    if (!refs.notice) return;
    refs.notice.textContent = text;
    refs.notice.className = `pa-notice${kind ? ` ${kind}` : ''}`;
    refs.notice.hidden = !text;
  }

  function contextLabel(ctx) {
    if (!ctx) return '素材库（独立）';
    if (ctx.targetType === 'actor') return `角色：${ctx.label || ctx.actorId}（rev ${ctx.actorRev ?? 0}）`;
    if (ctx.workId) {
      const parts = [`作品：${ctx.label || ctx.workId.slice(0, 8)}`, `rev ${ctx.workRev ?? '?'}`];
      if (ctx.shotId) parts.push(`镜头：${ctx.shotLabel || ctx.shotId}${ctx.shotLocked ? '（已锁定）' : ''}`);
      if (ctx.clipId) parts.push(`片段：${ctx.clipId}`);
      return parts.join(' · ');
    }
    return '素材库（独立）';
  }

  function updateContextHeader() {
    if (refs.contextPill) refs.contextPill.textContent = contextLabel(currentGetContext());
  }

  async function loadStatus() {
    const r = await apiJson('/api/production/status');
    if (r.ok) statusInfo = r.data;
    return statusInfo;
  }

  async function loadLibrary() {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (v && v !== 'all') qs.set(k, v);
    }
    const r = await apiJson(`/api/production/library?${qs.toString()}`);
    if (!r.ok) {
      setNotice(`读取素材库失败：${r.data?.code || r.status}`, 'err');
      return;
    }
    libraryItems = r.data.items || [];
    renderLibrary();
  }

  async function loadJobs(silent = false) {
    const r = await apiJson('/api/production/jobs');
    if (!r.ok) {
      if (!silent) setNotice(`读取任务失败：${r.data?.code || r.status}`, 'err');
      return;
    }
    jobsList = r.data.jobs || [];
    renderJobs();
    if (jobsList.some((j) => j.status === 'queued' || j.status === 'running')) startPoll();
  }

  async function ensureScope() {
    if (!statusInfo?.projectId || !statusInfo?.epoch) await loadStatus();
    return {
      projectId: statusInfo?.projectId || 'default',
      epoch: statusInfo?.epoch || 'initial',
    };
  }

  function getOrCreateAdoptCommand(attemptKey, scope) {
    const existing = pendingAdoptAttempts.get(attemptKey);
    if (existing && existing.projectId === scope.projectId && existing.epoch === scope.epoch) {
      return existing;
    }
    const created = { commandId: makeCommandId('adopt'), projectId: scope.projectId, epoch: scope.epoch };
    pendingAdoptAttempts.set(attemptKey, created);
    return created;
  }

  async function previewAndAdopt({ assetId, jobId = null, targetSnapshot = null }) {
    const ctx = currentGetContext();
    const payload = { assetId, ...(jobId ? { jobId } : {}), ...(targetSnapshot ? { targetSnapshot } : { target: ctx }) };
    const prev = await apiJson('/api/production/adopt/preview', { method: 'POST', body: JSON.stringify(payload) });
    if (!prev.ok) {
      setNotice(`采用预检失败：${prev.data?.message || prev.data?.code || prev.status}`, 'err');
      return;
    }
    const scope = await ensureScope();
    const { validity, currentTarget, canAdopt, canFreshAdopt, snapshot } = prev.data;
    if (canAdopt) {
      const attemptKey = `direct:${assetId}:${jobId || ''}:${snapshot?.workId || snapshot?.actorId || ''}:${snapshot?.workRev ?? snapshot?.actorRev ?? ''}`;
      const cmd = getOrCreateAdoptCommand(attemptKey, scope);
      const applied = await apiJson('/api/production/adopt/apply', {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          commandId: cmd.commandId,
          projectId: cmd.projectId,
          epoch: cmd.epoch,
          targetSnapshot: snapshot,
          field: ctx?.field || snapshot?.field || 'sceneId',
        }),
      });
      if (!applied.ok) {
        if (applied.status >= 400 && applied.status < 500) pendingAdoptAttempts.delete(attemptKey);
        setNotice(`采用被拒绝：${applied.data?.message || applied.data?.code || applied.status}`, 'warn');
        return;
      }
      pendingAdoptAttempts.delete(attemptKey);
      const replayTag = applied.data.replayed ? '（幂等重放，未重复写入）' : '';
      setNotice(`已采用素材并写入回执（新版本 rev ${applied.data.rev ?? '?'}）${replayTag}。原图与旧作品已保护。`, 'ok');
      if (typeof currentOnAdopted === 'function') await currentOnAdopted(applied.data);
      updateContextHeader();
      await loadLibrary();
      await loadJobs(true);
      return;
    }

    // Show honest refusal UI with optional fresh explicit adopt ONLY when stale (never locked/deleted/recreated/scope).
    const reason = (validity?.reasons || ['目标已变化，拒绝静默覆盖。']).join('；');
    setNotice(`拒绝静默采用（${validity?.status || 'invalid'}）：${reason}。候选已保留在素材库。`, 'warn');
    if (canFreshAdopt && refs.freshAdoptBox) {
      const freshRev = currentTarget?.workRev ?? currentTarget?.actorRev;
      const freshAttemptKey = `fresh:${assetId}:${jobId || ''}:${snapshot?.workId || snapshot?.actorId || ''}:${freshRev ?? ''}`;
      refs.freshAdoptBox.hidden = false;
      refs.freshAdoptBox.replaceChildren(
        el('strong', { text: '目标版本已更新（Stale）' }),
        el('div', { class: 'pa-meta', text: `${reason}。若你已核对最新目标版本（rev ${freshRev ?? '?'}），可显式重新确认采用：` }),
        el('div', { class: 'pa-row' },
          el('button', {
            type: 'button',
            class: 'pa-btn primary',
            id: 'pa-fresh-adopt-confirm',
            text: `按当前版本 rev ${freshRev ?? '?'} 显式采用`,
            onclick: async () => {
              const latestScope = await ensureScope();
              const cmd = getOrCreateAdoptCommand(freshAttemptKey, latestScope);
              const res = await apiJson('/api/production/adopt/apply', {
                method: 'POST',
                body: JSON.stringify({
                  ...payload,
                  commandId: cmd.commandId,
                  projectId: cmd.projectId,
                  epoch: cmd.epoch,
                  targetSnapshot: snapshot,
                  freshConfirm: true,
                  expectedRev: freshRev,
                  field: ctx?.field || snapshot?.field || 'sceneId',
                }),
              });
              if (!res.ok) {
                if (res.status >= 400 && res.status < 500) pendingAdoptAttempts.delete(freshAttemptKey);
                setNotice(`重新确认采用失败：${res.data?.message || res.data?.code || res.status}`, 'err');
                return;
              }
              pendingAdoptAttempts.delete(freshAttemptKey);
              refs.freshAdoptBox.hidden = true;
              const replayTag = res.data.replayed ? '（幂等重放）' : '';
              setNotice(`已按最新目标版本显式采用（新 rev ${res.data.rev ?? '?'}）${replayTag}，并保留回执与候选。`, 'ok');
              if (typeof currentOnAdopted === 'function') await currentOnAdopted(res.data);
              updateContextHeader();
              await loadLibrary();
              await loadJobs(true);
            },
          }),
          el('button', {
            type: 'button',
            class: 'pa-btn',
            text: '暂不采用，保留候选',
            onclick: () => { refs.freshAdoptBox.hidden = true; },
          }),
        ),
      );
    } else if (refs.freshAdoptBox) {
      refs.freshAdoptBox.hidden = true;
    }
  }

  function renderImportQueueSection() {
    const host = refs.importQueueHost;
    if (!host) return;
    host.replaceChildren();

    const limits = activeImportLimits();
    const totalCount = importQueue.length;
    const totalBytes = importQueue.reduce((sum, it) => sum + (Number(it.sizeBytes) || 0), 0);
    const waitingItems = importQueue.filter((it) => it.status === 'waiting' || it.status === 'cancelled');
    const failedRetryable = importQueue.filter((it) => it.status === 'failed' && it.canRetry);
    const doneItems = importQueue.filter((it) => it.status === 'imported' || it.status === 'deduplicated');
    const failedItems = importQueue.filter((it) => it.status === 'failed');

    if (totalCount > 0) {
      const pct = Math.round(((doneItems.length + failedItems.length) / totalCount) * 100);
      host.append(el('div', { class: 'pa-queue-summary', id: 'pa-import-summary' },
        el('span', {
          text: `队列共 ${totalCount} 个文件（${formatBytes(totalBytes)}）· 待处理 ${waitingItems.length} · 已完成 ${doneItems.length} · 失败 ${failedItems.length}`,
        }),
        el('span', { class: 'pa-meta', text: '按顺序逐个导入，避免请求体超限；不自动绑定目标' }),
        el('div', { class: 'pa-queue-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': '导入进度' },
          el('div', { class: 'pa-queue-progress-bar', style: `width:${pct}%` }),
        ),
      ));

      const list = el('div', { class: 'pa-queue-list', id: 'pa-import-queue' });
      for (const item of importQueue) {
        const badgeCls = item.status === 'imported' || item.status === 'deduplicated'
          ? ' ok'
          : (item.status === 'failed' ? ' err' : (item.status === 'uploading' || item.status === 'cancelled' ? ' warn' : ''));
        const editable = !importRunning && item.status !== 'uploading' && item.status !== 'imported' && item.status !== 'deduplicated';

        const thumb = item.previewUrl
          ? el('img', { class: 'pa-queue-thumb', src: item.previewUrl, alt: `${item.label || item.filename} 预览` })
          : el('div', { class: 'pa-queue-thumb-fallback', text: item.status === 'failed' && !item.canRetry ? '未通过预检' : '无预览' });

        const itemLabelIn = el('input', {
          class: 'pa-input',
          value: item.label,
          placeholder: '素材名称',
          'aria-label': `${item.filename} 的素材名称`,
          disabled: !editable,
          oninput: (ev) => { item.label = ev.target.value; },
        });
        const itemOriginIn = el('select', {
          class: 'pa-select',
          'aria-label': `${item.filename} 的来源分类`,
          disabled: !editable,
          onchange: (ev) => { item.origin = safeOriginValue(ev.target.value); },
        },
          el('option', { value: 'original', text: '原图（受保护）' }),
          el('option', { value: 'imported', text: '本地导入' }),
          el('option', { value: 'derived', text: '派生版本' }),
        );
        itemOriginIn.value = safeOriginValue(item.origin);
        const itemLicenseIn = el('input', {
          class: 'pa-input',
          value: item.license,
          placeholder: '许可/版权标记',
          'aria-label': `${item.filename} 的许可标记`,
          disabled: !editable,
          oninput: (ev) => { item.license = ev.target.value; },
        });

        const itemActions = el('div', { class: 'pa-row' });
        if (item.status === 'waiting' || item.status === 'cancelled') {
          itemActions.append(el('button', {
            type: 'button',
            class: 'pa-btn primary',
            disabled: importRunning,
            text: '仅导入此文件',
            onclick: () => void runImportQueue([item]),
          }));
        }
        if (item.status === 'failed' && item.canRetry) {
          itemActions.append(el('button', {
            type: 'button',
            class: 'pa-btn primary',
            'data-retry-item': item.id,
            disabled: importRunning,
            text: '重试此文件',
            onclick: () => void runImportQueue([item]),
          }));
        }
        if (!importRunning && item.status !== 'uploading') {
          itemActions.append(el('button', {
            type: 'button',
            class: 'pa-btn',
            text: '移出队列',
            onclick: () => {
              revokeItemPreview(item);
              importQueue = importQueue.filter((q) => q.id !== item.id);
              renderImportQueueSection();
              announceImport(`已从队列移出 ${item.filename}。`);
            },
          }));
        }

        const statusDetail = item.status === 'deduplicated'
          ? el('div', { class: 'pa-queue-ok', text: `内容与现有素材相同，已复用「${item.resultLabel || item.label || item.filename}」，未重复写入文件。` })
          : item.status === 'imported'
            ? el('div', { class: 'pa-queue-ok', text: `已导入到本地素材库（不可变，未自动绑定到角色/作品）。` })
            : item.status === 'failed'
              ? el('div', { class: 'pa-queue-error', text: `原因：${item.error || '校验或上传失败'}` })
              : item.status === 'cancelled'
                ? el('div', { class: 'pa-disabled-hint', text: '该文件尚未开始导入，可重新点击导入或移出队列。' })
                : null;

        list.append(el('div', {
          class: `pa-queue-item is-${item.status}`,
          'data-queue-item-id': item.id,
          'data-queue-status': item.status,
          'data-queue-filename': item.filename,
        },
          thumb,
          el('div', { class: 'pa-queue-main' },
            el('div', { class: 'pa-row' },
              el('strong', { class: 'pa-card-title', text: item.label || item.filename }),
              el('span', { class: `pa-badge${badgeCls}`, text: IMPORT_STATUS_ZH[item.status] || item.status }),
            ),
            el('div', { class: 'pa-meta', text: `${item.filename} · ${formatBytes(item.sizeBytes)} · ${item.mime}` }),
            editable ? el('div', { class: 'pa-queue-meta-fields' },
              el('label', { class: 'pa-field', text: '名称' }, itemLabelIn),
              el('label', { class: 'pa-field', text: '来源分类' }, itemOriginIn),
              el('label', { class: 'pa-field', text: '许可标记' }, itemLicenseIn),
            ) : null,
            statusDetail,
            item.resultAssetId ? makeTechDetails('技术信息（素材 ID / 错误码 / 校验）', [
              ['素材 ID', item.resultAssetId],
              ['文件 URL', item.resultUrl],
              ['状态', item.deduplicated ? '复用去重' : '新写入'],
            ]) : (item.errorCode ? makeTechDetails('技术信息（错误码）', [
              ['错误码', item.errorCode],
              ['单文件上限', formatBytes(limits.maxAssetBytes)],
              ['请求体上限', formatBytes(limits.maxBodyBytes)],
            ]) : null),
            itemActions,
          ),
        ));
      }
      host.append(list);
    }

    const actions = el('div', { class: 'pa-row' });
    const submitReasonId = 'pa-import-submit-reason';
    const canStartAll = !importRunning && waitingItems.length > 0;
    const startBtn = el('button', {
      type: 'button',
      class: 'pa-btn primary',
      id: 'pa-import-submit',
      disabled: !canStartAll,
      'aria-describedby': submitReasonId,
      text: importRunning
        ? '正在逐个导入…'
        : (waitingItems.length > 1 ? `开始导入 ${waitingItems.length} 个待处理文件` : (waitingItems.length === 1 ? '导入待处理文件（不可变）' : '导入到本地素材库（不可变）')),
      onclick: () => void runImportQueue(waitingItems),
    });
    actions.append(startBtn);

    if (failedRetryable.length > 0) {
      actions.append(el('button', {
        type: 'button',
        class: 'pa-btn',
        id: 'pa-import-retry-failed',
        disabled: importRunning,
        text: `仅重试失败项（${failedRetryable.length}）`,
        onclick: () => void runImportQueue(failedRetryable),
      }));
    }

    if (importRunning) {
      actions.append(el('button', {
        type: 'button',
        class: 'pa-btn danger',
        id: 'pa-import-cancel-remaining',
        disabled: importCancelRequested,
        text: importCancelRequested ? '正在等待当前文件完成…' : '取消剩余未开始项',
        onclick: () => {
          importCancelRequested = true;
          announceImport('已请求取消后续未开始的文件；正在写入的单文件会完成后停止。');
          renderImportQueueSection();
        },
      }));
    }

    if (doneItems.length > 0 && !importRunning) {
      actions.append(el('button', {
        type: 'button',
        class: 'pa-btn',
        id: 'pa-import-clear-done',
        text: '清除已完成记录',
        onclick: () => {
          for (const it of doneItems) revokeItemPreview(it);
          importQueue = importQueue.filter((it) => it.status !== 'imported' && it.status !== 'deduplicated');
          renderImportQueueSection();
        },
      }));
    }

    if (totalCount > 0 && !importRunning) {
      actions.append(el('button', {
        type: 'button',
        class: 'pa-btn',
        id: 'pa-import-clear-all',
        text: '清空队列',
        onclick: () => {
          for (const it of importQueue) revokeItemPreview(it);
          importQueue = [];
          renderImportQueueSection();
          announceImport('已清空导入队列。');
        },
      }));
    }

    host.append(actions);
    const reasonText = importRunning
      ? '正在按顺序导入当前文件；取消仅会停止尚未开始的文件，不中断正在写入的服务端操作。'
      : (waitingItems.length > 0
        ? `即将按顺序导入 ${waitingItems.length} 个文件到当前工程素材库（不自动绑定到角色或作品）。`
        : (failedItems.length > 0
          ? '请修正未通过预检的文件或点击“仅重试失败项”。已成功的素材不会被重复导入。'
          : '先选择或拖入一张或多张本地图片；所有文件仅保存在本机，不调用外部服务。'));
    host.append(el('div', { class: 'pa-disabled-hint', id: submitReasonId, text: reasonText }));
  }

  function renderLibrary() {
    const pane = refs.paneLibrary;
    if (!pane) return;
    pane.replaceChildren();

    // Filter bar
    const qIn = el('input', { class: 'pa-input', id: 'pa-lib-search', placeholder: '搜索标签/来源/许可/文件名/ID…', value: filters.q, style: 'flex:1 1 180px' });
    const kindSel = el('select', { class: 'pa-select', id: 'pa-lib-kind', 'aria-label': '类型筛选', style: 'width:auto' },
      el('option', { value: 'all', text: '全部类型' }),
      el('option', { value: 'image', text: '图片' }),
      el('option', { value: 'actor', text: '人物' }),
      el('option', { value: 'scene', text: '场景' }),
      el('option', { value: 'prop', text: '道具' }),
      el('option', { value: 'audio', text: '音频' }),
    );
    kindSel.value = filters.kind;
    const originSel = el('select', { class: 'pa-select', id: 'pa-lib-origin', 'aria-label': '来源筛选', style: 'width:auto' },
      el('option', { value: 'all', text: '全部来源' }),
      el('option', { value: 'original', text: '原图' }),
      el('option', { value: 'imported', text: '本地导入' }),
      el('option', { value: 'derived', text: '派生版本' }),
      el('option', { value: 'generated_candidate', text: '生成候选' }),
    );
    originSel.value = filters.origin;
    const statusSel = el('select', { class: 'pa-select', id: 'pa-lib-status', 'aria-label': '状态筛选', style: 'width:auto' },
      el('option', { value: 'all', text: '全部状态' }),
      el('option', { value: 'referenced', text: '已引用' }),
      el('option', { value: 'candidate', text: '候选' }),
      el('option', { value: 'protected', text: '受保护' }),
      el('option', { value: 'orphan', text: '可清理孤儿' }),
    );
    statusSel.value = filters.status;
    const applyFilter = () => {
      filters = { ...filters, q: qIn.value, kind: kindSel.value, origin: originSel.value, status: statusSel.value };
      void loadLibrary();
    };
    const searchBtn = el('button', { type: 'button', class: 'pa-btn primary', id: 'pa-lib-search-btn', text: '筛选', onclick: applyFilter });
    pane.append(el('div', { class: 'pa-card' },
      el('div', { class: 'pa-row' }, qIn, kindSel, originSel, statusSel, searchBtn),
    ));

    // Humane multi-file standalone local import card (works offline with zero model provider)
    const limits = activeImportLimits();
    const ctx = currentGetContext();
    const ctxText = contextLabel(ctx);
    const projectName = currentProjectSummary();
    const fileIn = el('input', {
      type: 'file',
      id: 'pa-import-file',
      class: 'pa-file-input-native',
      multiple: true,
      accept: limits.acceptMimes.join(','),
      'aria-label': '选择一张或多张本地图片',
      onchange: (ev) => {
        const files = ev.target?.files;
        if (files?.length) {
          enqueueImportFiles(files);
          ev.target.value = '';
        }
      },
    });
    const labelIn = el('input', {
      class: 'pa-input',
      id: 'pa-import-label',
      value: importDefaultLabel,
      placeholder: '默认使用文件名（可在队列逐项改名）',
      oninput: (ev) => { importDefaultLabel = ev.target.value; },
    });
    const licenseIn = el('input', {
      class: 'pa-input',
      id: 'pa-import-license',
      value: importDefaultLicense,
      placeholder: '许可信息',
      oninput: (ev) => { importDefaultLicense = ev.target.value; },
    });
    const originIn = el('select', {
      class: 'pa-select',
      id: 'pa-import-origin',
      onchange: (ev) => { importDefaultOrigin = safeOriginValue(ev.target.value); },
    },
      el('option', { value: 'original', text: '原图（受保护）' }),
      el('option', { value: 'imported', text: '本地导入' }),
      el('option', { value: 'derived', text: '派生版本' }),
    );
    originIn.value = safeOriginValue(importDefaultOrigin);

    const dropzone = el('div', {
      class: 'pa-dropzone',
      id: 'pa-import-dropzone',
      ondragover: (ev) => {
        ev.preventDefault();
        dropzone.classList.add('is-dragover');
      },
      ondragleave: (ev) => {
        if (!dropzone.contains(ev.relatedTarget)) dropzone.classList.remove('is-dragover');
      },
      ondrop: (ev) => {
        ev.preventDefault();
        dropzone.classList.remove('is-dragover');
        if (ev.dataTransfer?.files?.length) {
          enqueueImportFiles(ev.dataTransfer.files);
        }
      },
    },
      el('div', { class: 'pa-dropzone-title', text: '拖入一张或多张图片到此处，或点击下方按钮选择' }),
      el('label', { class: 'pa-btn pa-file-picker-label', for: 'pa-import-file' },
        fileIn,
        el('span', { text: '选择本地图片（支持多选）' }),
      ),
      el('div', {
        class: 'pa-dropzone-hint',
        text: `支持 PNG / JPEG / WebP / GIF · 单文件上限 ${formatBytes(limits.maxAssetBytes)}（接口请求体上限 ${formatBytes(limits.maxBodyBytes)}）· 仅本地保存，不上传外部`,
      }),
    );

    refs.importLive = el('div', {
      class: 'pa-sr-only',
      id: 'pa-import-live',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      text: importLiveMessage,
    });
    refs.importQueueHost = el('div', { class: 'pa-grid', style: 'grid-template-columns:1fr;gap:8px' });

    pane.append(el('div', { class: 'pa-card pa-import-card', id: 'pa-import-panel' },
      el('strong', { text: '批量本地导入（无需生图模型 · 原图只读保护）' }),
      el('div', { class: 'pa-import-context', id: 'pa-import-context' },
        el('strong', { text: `当前工程：${projectName}` }),
        el('span', { text: `当前上下文：${ctxText}` }),
        el('span', { text: '导入不会自动采用或绑定到角色/作品' }),
      ),
      el('div', { class: 'pa-defaults-grid' },
        el('label', { class: 'pa-field', text: '默认名称（单文件直接使用）' }, labelIn),
        el('label', { class: 'pa-field', text: '默认来源分类' }, originIn),
        el('label', { class: 'pa-field', text: '默认许可/版权标记' }, licenseIn),
      ),
      dropzone,
      refs.importLive,
      refs.importQueueHost,
    ));
    renderImportQueueSection();

    // Asset list
    const grid = el('div', { class: 'pa-grid', id: 'pa-lib-grid' });
    if (!libraryItems.length) {
      grid.append(el('div', { class: 'pa-empty-box', style: 'grid-column:1 / -1' },
        el('strong', { text: '当前筛选条件下暂无素材' }),
        el('div', { text: '你可以先在上方拖入或选择一张或多张本地图片导入（无需连接任何模型）。已有素材时也可切换筛选条件查看原图、本地导入或生成候选。' }),
      ));
    }
    const hasAdoptTarget = Boolean(ctx?.workId || ctx?.actorId);
    for (const item of libraryItems) {
      const m = item.meta || {};
      const usagesEl = item.usages?.length
        ? el('ul', { class: 'pa-usages' }, ...item.usages.map((u) =>
            el('li', {}, u.href ? el('a', { href: u.href, text: u.label }) : document.createTextNode(u.label))))
        : el('div', { class: 'pa-meta', text: '暂无采用引用' });
      const card = el('div', { class: 'pa-card', 'data-asset-id': item.assetId },
        item.mime?.startsWith('image/') ? el('img', { class: 'pa-thumb', src: item.url, alt: m.label || item.filename || '素材预览' }) : null,
        el('div', { class: 'pa-row' },
          el('strong', { class: 'pa-card-title', text: m.label || item.filename || '未命名素材' }),
          el('span', { class: `pa-badge${m.origin === 'original' ? ' ok' : m.candidate ? ' warn' : ''}`, text: ORIGIN_ZH[m.origin] || m.origin || '导入' }),
          item.protected ? el('span', { class: 'pa-badge ok', text: '受保护' }) : null,
        ),
        el('div', { class: 'pa-meta', text: `版本 v${m.version || 1} · 许可：${m.license || '未标注'} · 大小：${formatBytes(item.sizeBytes)}` }),
        usagesEl,
        makeTechDetails('技术信息（ID / 来源 / 作用域）', [
          ['素材 ID', item.assetId],
          ['来源引用', m.source || '-'],
          ['作用域', m.scope || 'project'],
          ['MIME', item.mime || '-'],
          ['哈希/指纹', m.sha256 || m.hash || item.sha256 || ''],
        ]),
        hasAdoptTarget ? el('div', { class: 'pa-row' },
          el('button', {
            type: 'button',
            class: 'pa-btn primary',
            text: ctx.actorId ? '采用到此角色' : '采用到当前镜头/片段',
            onclick: () => void previewAndAdopt({ assetId: item.assetId }),
          }),
        ) : el('div', { class: 'pa-disabled-hint', text: '当前为独立素材库浏览，未绑定角色或镜头目标，暂不显示直接采用按钮。' }),
      );
      grid.append(card);
    }
    pane.append(grid);
  }

  function renderAssistant() {
    const pane = refs.paneAssistant;
    if (!pane) return;
    pane.replaceChildren();
    const p = statusInfo?.provider || { configured: false, mode: 'offline', label: '未启用生图适配器' };
    const ctx = currentGetContext();

    pane.append(el('div', { class: `pa-notice${p.configured ? ' ok' : ' warn'}` },
      el('strong', { text: p.mode === 'local_mock' ? '本地模拟模式：' : p.mode === 'external' ? '外部适配器已连接：' : '仅本地模式：' }),
      document.createTextNode(p.label),
    ));

    const intentIn = el('textarea', {
      class: 'pa-textarea',
      id: 'pa-assistant-intent',
      placeholder: '输入创作意图，例如：为当前雨夜广场镜头生成 1 张夜景背景，横构图，保留原图',
    });
    intentIn.value = draftIntent;
    intentIn.addEventListener('input', () => { draftIntent = intentIn.value; });

    const kindSel = el('select', { class: 'pa-select', id: 'pa-assistant-kind' },
      el('option', { value: '', text: '自动识别' }),
      el('option', { value: 'actor', text: '人物/立绘（actor）' }),
      el('option', { value: 'scene', text: '场景/背景（scene）' }),
      el('option', { value: 'prop', text: '道具（prop）' }),
    );
    kindSel.value = draftKind;
    kindSel.addEventListener('change', () => { draftKind = kindSel.value; });

    const capIn = el('input', { class: 'pa-input', id: 'pa-assistant-cap', type: 'number', min: '0', step: '0.05', value: draftCap });
    capIn.addEventListener('input', () => { draftCap = capIn.value; });

    const planBtn = el('button', {
      type: 'button',
      class: 'pa-btn primary',
      id: 'pa-assistant-plan-btn',
      text: '解析意图并生成计划（不执行/不计费）',
      onclick: async () => {
        const r = await apiJson('/api/production/assistant/plan', {
          method: 'POST',
          body: JSON.stringify({
            intent: intentIn.value,
            assetKind: kindSel.value || undefined,
            costCap: Number(capIn.value || 0.2),
            target: currentGetContext(),
          }),
        });
        if (!r.ok) {
          setNotice(`计划解析失败：${r.data?.message || r.data?.code || r.status}`, 'err');
          return;
        }
        lastPlan = r.data;
        pendingPlanCommand = {
          commandId: makeCommandId('job'),
          projectId: r.data.projectId || statusInfo?.projectId || 'default',
          epoch: r.data.epoch || statusInfo?.epoch || 'initial',
        };
        renderAssistant();
      },
    });

    pane.append(el('div', { class: 'pa-card' },
      el('div', { class: 'pa-meta', text: `绑定目标：${contextLabel(ctx)}` }),
      el('label', { class: 'pa-field', text: '制作意图描述' }, intentIn),
      el('div', { class: 'pa-grid' },
        el('label', { class: 'pa-field', text: '目标类型（可选）' }, kindSel),
        el('label', { class: 'pa-field', text: '费用上限（估算）' }, capIn),
      ),
      el('div', { class: 'pa-row' }, planBtn),
    ));

    if (lastPlan?.plan) {
      const pl = lastPlan.plan;
      const ce = pl.costEstimate || {};
      const needUnknownAck = Boolean(ce.requiresUnknownPriceAck);
      const confirmChk = el('input', { type: 'checkbox', id: 'pa-confirm-check' });
      const unknownAckChk = needUnknownAck ? el('input', { type: 'checkbox', id: 'pa-unknown-price-ack' }) : null;
      const capDisclaimerChk = needUnknownAck ? el('input', { type: 'checkbox', id: 'pa-cap-disclaimer-ack' }) : null;
      const updateSubmitEnabled = () => {
        const ackOk = !needUnknownAck || (unknownAckChk.checked && capDisclaimerChk.checked);
        const canSubmit = Boolean(confirmChk.checked && ackOk && pl.canExecute);
        runBtn.disabled = !canSubmit;
        if (canSubmit) {
          submitReason.textContent = '';
          submitReason.hidden = true;
        } else if (!pl.canExecute) {
          submitReason.textContent = '暂不可提交：当前请求暂不支持执行或缺少可用执行能力，请查看上方提示。';
          submitReason.hidden = false;
        } else if (needUnknownAck && (!unknownAckChk.checked || !capDisclaimerChk.checked)) {
          submitReason.textContent = '暂不可提交：请先勾选未知价格与预算上限免责声明确认框。';
          submitReason.hidden = false;
        } else if (!confirmChk.checked) {
          submitReason.textContent = '暂不可提交：请先勾选下方显式确认框以核对目标快照与费用说明。';
          submitReason.hidden = false;
        }
      };
      const submitReason = el('div', { class: 'pa-disabled-hint', id: 'pa-submit-disabled-reason' });
      const runBtn = el('button', {
        type: 'button',
        class: 'pa-btn primary',
        id: 'pa-assistant-submit-btn',
        text: '确认并提交后台任务',
        disabled: true,
        'aria-describedby': 'pa-submit-disabled-reason',
        onclick: async () => {
          if (!confirmChk.checked) { setNotice('请先勾选显式确认框。', 'warn'); return; }
          if (needUnknownAck && (!unknownAckChk.checked || !capDisclaimerChk.checked)) {
            setNotice('外部价格未知：请先勾选未知价格确认与预算上限免责声明。', 'warn');
            return;
          }
          const scope = pendingPlanCommand || {
            commandId: makeCommandId('job'),
            projectId: lastPlan.projectId || statusInfo?.projectId || 'default',
            epoch: lastPlan.epoch || statusInfo?.epoch || 'initial',
          };
          pendingPlanCommand = scope;
          const r = await apiJson('/api/production/jobs', {
            method: 'POST',
            body: JSON.stringify({
              confirmed: true,
              commandId: scope.commandId,
              projectId: scope.projectId,
              epoch: scope.epoch,
              prompt: pl.rawIntent,
              assetKind: pl.assetKind,
              costCap: ce.cap,
              unknownPriceAcknowledged: needUnknownAck ? Boolean(unknownAckChk.checked) : false,
              userCapDisclaimerAccepted: needUnknownAck ? Boolean(capDisclaimerChk.checked) : false,
              target: lastPlan.targetSnapshot || currentGetContext(),
            }),
          });
          if (!r.ok) {
            setNotice(`任务提交失败：${r.data?.message || r.data?.code || r.status}`, 'err');
            return;
          }
          pendingPlanCommand = null;
          const replayTag = r.data.replayed ? '（幂等重放，未重复创建任务）' : '';
          setNotice(`已创建任务 ${r.data.job.jobId}${replayTag}，目标已按快照锁定（不会自动覆盖）。`, 'ok');
          switchTab('jobs');
        },
      });
      confirmChk.addEventListener('change', updateSubmitEnabled);
      if (unknownAckChk) unknownAckChk.addEventListener('change', updateSubmitEnabled);
      if (capDisclaimerChk) capDisclaimerChk.addEventListener('change', updateSubmitEnabled);

      updateSubmitEnabled();
      pane.append(el('div', { class: 'pa-card', id: 'pa-plan-card' },
        el('strong', { text: '执行计划预览（待确认 · 未写回）' }),
        el('div', { class: 'pa-meta', text: pl.parserNotice }),
        el('div', { class: 'pa-meta', text: `类型：${KIND_ZH[pl.assetKind] || pl.assetKind} · 尺寸：${pl.size} · 数量：${pl.count} · ${formatCostSummary(ce)}` }),
        el('div', { class: 'pa-meta', text: ce.note || '' }),
        pl.understood?.length ? el('div', {}, el('div', { class: 'pa-meta', text: '已理解：' }), el('ul', { class: 'pa-plan-list' }, ...pl.understood.map((u) => el('li', { text: u })))) : null,
        pl.constraints?.length ? el('div', {}, el('div', { class: 'pa-meta', text: '约束：' }), el('ul', { class: 'pa-plan-list' }, ...pl.constraints.map((c) => el('li', { text: c })))) : null,
        pl.allowedReferences?.length ? el('div', { class: 'pa-meta', text: `允许的参考素材：${pl.allowedReferences.map((x) => x.label).join('、')}` }) : el('div', { class: 'pa-meta', text: '允许的参考素材：无' }),
        pl.unknowns?.length ? el('div', { class: 'pa-notice warn' }, el('strong', { text: '未识别/需注意：' }), el('ul', { class: 'pa-plan-list' }, ...pl.unknowns.map((u) => el('li', { text: u })))) : null,
        needUnknownAck ? el('label', { class: 'pa-row', style: 'cursor:pointer' }, unknownAckChk, el('span', { text: '我已知晓当前外部适配器未提供单价，本次费用为未知（unknown）。' })) : null,
        needUnknownAck ? el('label', { class: 'pa-row', style: 'cursor:pointer' }, capDisclaimerChk, el('span', { text: '我理解本地预算上限仅作提醒，本系统无法承诺在外部适配器侧强制拦截账单。' })) : null,
        el('label', { class: 'pa-row', style: 'cursor:pointer' }, confirmChk, el('span', { text: '我已核对目标快照、数量、约束与费用说明，确认提交任务（无自动重试）。' })),
        el('div', { class: 'pa-row' }, runBtn),
        submitReason,
        makeTechDetails('技术信息（提供者 / 作用域）', [
          ['提供者模式', ce.providerMode || statusInfo?.provider?.mode || 'offline'],
          ['目标类型', pl.assetKind || '-'],
          ['命令编号', pendingPlanCommand?.commandId || '-'],
          ['工程 ID', pendingPlanCommand?.projectId || statusInfo?.projectId || 'default'],
        ]),
      ));
    }
  }

  function renderJobs() {
    const pane = refs.paneJobs;
    if (!pane) return;
    pane.replaceChildren();
    pane.append(el('div', { class: 'pa-row' },
      el('strong', { text: `后台任务与候选（当前工程 ${jobsList.length} 条）` }),
      el('button', { type: 'button', class: 'pa-btn', id: 'pa-jobs-refresh', text: '刷新状态', onclick: () => void loadJobs() }),
    ));
    if (!jobsList.length) {
      pane.append(el('div', { class: 'pa-card' }, el('div', { class: 'pa-meta', text: '暂无任务记录。前往「生产助手」可创建任务，或前往「素材库」直接导入本地图片。' })));
      return;
    }
    for (const job of jobsList) {
      const badgeKind = job.status === 'ready' ? 'ok' : job.status === 'failed' || job.status === 'cancelled' ? 'err' : 'warn';
      const snap = job.targetSnapshot || {};
      const snapText = snap.targetType === 'actor'
        ? `角色 ${snap.label || snap.actorId}（快照 rev ${snap.actorRev ?? '?'}）`
        : snap.workId
          ? `作品 ${snap.label || snap.workId.slice(0, 8)} · 镜头 ${snap.shotId || '-'} · 片段 ${snap.clipId || '-'}（快照 rev ${snap.workRev ?? '?'}）`
          : '素材库';

      const actions = el('div', { class: 'pa-row' });
      if (job.status === 'queued' || job.status === 'running') {
        actions.append(el('button', {
          type: 'button',
          class: 'pa-btn danger',
          text: '取消任务',
          onclick: async () => {
            const r = await apiJson(`/api/production/jobs/${encodeURIComponent(job.jobId)}/cancel`, { method: 'POST', body: '{}' });
            if (!r.ok) { setNotice(`取消失败：${r.data?.code || r.status}`, 'err'); return; }
            setNotice(r.data.disclosure || '已标记取消；若外部已开始生成，无法保证停止外部计费。', 'warn');
            await loadJobs();
          },
        }));
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        const retryReasonId = `pa-retry-reason-${job.jobId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
        actions.append(el('button', {
          type: 'button',
          class: 'pa-btn',
          'aria-describedby': retryReasonId,
          text: '显式重试（新任务）',
          onclick: async () => {
            const scope = await ensureScope();
            let retryCmd = pendingRetryCommands.get(job.jobId);
            if (!retryCmd || retryCmd.projectId !== scope.projectId || retryCmd.epoch !== scope.epoch) {
              retryCmd = { commandId: makeCommandId('retry'), projectId: scope.projectId, epoch: scope.epoch };
              pendingRetryCommands.set(job.jobId, retryCmd);
            }
            const r = await apiJson(`/api/production/jobs/${encodeURIComponent(job.jobId)}/retry`, {
              method: 'POST',
              body: JSON.stringify({
                confirmed: true,
                commandId: retryCmd.commandId,
                projectId: retryCmd.projectId,
                epoch: retryCmd.epoch,
              }),
            });
            if (!r.ok) {
              if (r.status >= 400 && r.status < 500) pendingRetryCommands.delete(job.jobId);
              setNotice(`重试失败：${r.data?.message || r.data?.code || r.status}`, 'err');
              return;
            }
            pendingRetryCommands.delete(job.jobId);
            const replayTag = r.data.replayed ? '（幂等重放）' : '';
            setNotice(`已发起显式重试任务 ${r.data.job.jobId}${replayTag}，原任务与候选已保留。`, 'ok');
            await loadJobs();
          },
        }),
        el('span', {
          class: 'pa-disabled-hint',
          id: retryReasonId,
          text: '会创建新任务并保留原任务记录与候选（无自动重试）。',
        }));
      }

      const candGrid = el('div', { class: 'pa-cand-grid' });
      const jobBlockedReason = job.status === 'cancelled'
        ? '该任务已取消，但已生成的候选仍保留，核对后可显式采用或另起新任务。'
        : job.status === 'failed'
          ? '该任务执行失败，请检查错误说明或发起显式重试。'
          : '';
      for (const [idx, cand] of (job.candidates || []).entries()) {
        const rawCandName = String(cand.label || '').trim();
        const candLabel = rawCandName || `候选图 ${idx + 1}`;
        const adoptReasonId = `pa-adopt-reason-${job.jobId}-${cand.assetId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
        candGrid.append(el('div', { class: 'pa-card', 'data-candidate-id': cand.assetId },
          el('img', { class: 'pa-thumb', src: cand.url, alt: candLabel }),
          el('div', { class: 'pa-row' },
            el('strong', { class: 'pa-card-title', text: candLabel }),
            el('span', { class: 'pa-badge warn', text: '候选 · 受保护' }),
          ),
          el('div', { class: 'pa-row' },
            el('button', {
              type: 'button',
              class: 'pa-btn primary',
              'data-adopt-candidate': cand.assetId,
              'aria-describedby': adoptReasonId,
              text: '核对并采用',
              onclick: () => void previewAndAdopt({ assetId: cand.assetId, jobId: job.jobId, targetSnapshot: job.targetSnapshot }),
            }),
          ),
          el('div', {
            class: 'pa-disabled-hint',
            id: adoptReasonId,
            text: jobBlockedReason || '采用前会校验目标快照与锁定状态，避免静默覆盖。',
          }),
          makeTechDetails('技术信息（候选 ID / 来源）', [
            ['候选 ID', cand.assetId],
            ['任务 ID', job.jobId],
            ['文件名', cand.filename || '-'],
            ['来源引用', cand.sourceRef || cand.source || '-'],
          ]),
        ));
      }

      const jobStateCls = job.status === 'failed' ? ' is-failed' : job.status === 'cancelled' ? ' is-cancelled' : '';
      const jobHeading = `${KIND_ZH[job.assetKind] || '制作'}任务 · ${summarizePrompt(job.prompt)}`;
      pane.append(el('div', { class: `pa-card${jobStateCls}`, 'data-job-id': job.jobId },
        el('div', { class: 'pa-row' },
          el('strong', { class: 'pa-card-title', text: jobHeading }),
          el('span', { class: `pa-badge ${badgeKind}`, text: STATUS_ZH[job.status] || job.status }),
          el('span', { class: 'pa-badge', text: KIND_ZH[job.assetKind] || job.assetKind || '图片素材' }),
        ),
        el('div', { class: 'pa-meta', text: `目标快照：${snapText}` }),
        el('div', { class: 'pa-meta', text: `完整意图：${job.prompt}` }),
        job.cancelDisclosure ? el('div', { class: 'pa-notice warn', text: job.cancelDisclosure }) : null,
        job.errorMessage ? el('div', { class: 'pa-notice err', text: `${job.errorCode === 'CANCELLED' ? '已取消' : '执行失败'}：${job.errorMessage}` }) : null,
        actions,
        job.candidates?.length ? candGrid : el('div', { class: 'pa-meta', text: '暂无候选图片。' }),
        makeTechDetails('技术信息（任务 ID / 错误码 / 提供者）', [
          ['任务 ID', job.jobId],
          ['错误码', job.errorCode || ''],
          ['提供者', job.providerMode || statusInfo?.provider?.mode || 'offline'],
          ['命令编号', job.commandId || ''],
          ['工程 ID', job.projectId || statusInfo?.projectId || 'default'],
        ]),
      ));
    }
  }

  function switchTab(tab) {
    activeTab = tab;
    for (const [k, btn] of Object.entries(refs.tabs)) {
      btn.setAttribute('aria-selected', k === tab ? 'true' : 'false');
    }
    refs.paneLibrary.hidden = tab !== 'library';
    refs.paneAssistant.hidden = tab !== 'assistant';
    refs.paneJobs.hidden = tab !== 'jobs';
    if (tab === 'library') void loadLibrary();
    if (tab === 'assistant') { void loadStatus().then(renderAssistant); }
    if (tab === 'jobs') void loadJobs();
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el('dialog', { class: 'pa-dialog', id: 'p1-production-dialog', 'aria-label': '素材库与生产助手' });
    refs.contextPill = el('span', { class: 'pa-context-pill', id: 'pa-context-pill' });
    const closeBtn = el('button', {
      type: 'button',
      class: 'pa-close',
      id: 'pa-close',
      text: '返回原处',
      onclick: () => dialog.close(),
    });
    const header = el('div', { class: 'pa-header' },
      el('h2', { text: '素材库与生产助手' }),
      refs.contextPill,
      closeBtn,
    );
    refs.tabs = {
      library: el('button', { type: 'button', role: 'tab', class: 'pa-tab', id: 'pa-tab-library', text: '素材库', onclick: () => switchTab('library') }),
      assistant: el('button', { type: 'button', role: 'tab', class: 'pa-tab', id: 'pa-tab-assistant', text: '生产助手', onclick: () => switchTab('assistant') }),
      jobs: el('button', { type: 'button', role: 'tab', class: 'pa-tab', id: 'pa-tab-jobs', text: '任务与候选', onclick: () => switchTab('jobs') }),
    };
    const tabsBar = el('div', { class: 'pa-tabs', role: 'tablist' }, refs.tabs.library, refs.tabs.assistant, refs.tabs.jobs);
    refs.notice = el('div', { class: 'pa-notice', id: 'pa-notice', role: 'status', hidden: true });
    refs.freshAdoptBox = el('div', { class: 'pa-card pa-stale-box', id: 'pa-fresh-adopt-box', hidden: true, style: 'margin:10px 16px 0' });
    refs.paneLibrary = el('div', { class: 'pa-body', id: 'pa-pane-library' });
    refs.paneAssistant = el('div', { class: 'pa-body', id: 'pa-pane-assistant', hidden: true });
    refs.paneJobs = el('div', { class: 'pa-body', id: 'pa-pane-jobs', hidden: true });

    dialog.append(header, tabsBar, refs.notice, refs.freshAdoptBox, refs.paneLibrary, refs.paneAssistant, refs.paneJobs);
    dialog.addEventListener('close', () => {
      stopPoll();
      if (lastFocus && typeof lastFocus.focus === 'function') {
        try { lastFocus.focus(); } catch { /* ignore */ }
      }
    });
    document.body.append(dialog);
    return dialog;
  }

  return {
    async open({ tab = 'library', getContext, onAdopted } = {}) {
      lastFocus = document.activeElement;
      if (typeof getContext === 'function') currentGetContext = getContext;
      currentOnAdopted = typeof onAdopted === 'function' ? onAdopted : null;
      const d = ensureDialog();
      setNotice(lastNotice.text, lastNotice.kind);
      if (refs.freshAdoptBox) refs.freshAdoptBox.hidden = true;
      updateContextHeader();
      if (!d.open) d.showModal();
      void loadStatus().then(() => { if (activeTab === 'assistant') renderAssistant(); });
      switchTab(tab);
    },
    close() {
      stopPoll();
      if (dialog?.open) dialog.close();
    },
  };
}

if (typeof window !== 'undefined') {
  window.p1ProductionAssistant = createDrawer();
}
