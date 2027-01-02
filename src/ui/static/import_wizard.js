// Standalone 3-step .p1pack import wizard: pick -> preview -> confirm (isolated copy only).
// Reuses style_tokens_client.js and context_inspector.js exports; dark DTCG tokens only.
import {
  INSPECTOR_CONTAINER_ID,
  ensureInspectorStyles,
  wireInspectorEntries,
} from './context_inspector.js';

const ERROR_MESSAGES = {
  PRIVATE_ENTRY_IN_PUBLIC_PACK: '这是公开包但含私有条目，已拒绝导入。',
  SECRET_DETECTED: '检测到疑似密钥或凭证内容，已拒绝导入。',
  HASH_MISMATCH: '条目 SHA-256 校验和不匹配，文件可能已损坏。',
  SIZE_MISMATCH: '条目大小与 manifest 清单不一致。',
  INVALID_MANIFEST: '包的 manifest.json 结构无效。',
  UNSUPPORTED_SCHEMA: '不支持的包 manifest schema。',
  FUTURE_SCHEMA: '包版本高于当前系统支持的版本。',
  INVALID_PACK_KIND: '不支持的包类型。',
  PACK_KIND_MISMATCH: '包类型与期望类型不一致。',
  SCHEMA_KIND_MISMATCH: 'sourceSchema 与包类型不匹配。',
  FORBIDDEN_PUBLIC_ENTRY: '公开包禁止包含私有数据库条目。',
  ENTRY_NOT_IN_PUBLIC_ALLOWLIST: '公开包包含不在允许白名单内的条目。',
  ENTRY_NOT_IN_ALLOWLIST: '包内包含不在该类型白名单内的条目。',
  MISSING_MANIFEST: '包缺少 manifest.json。',
  INVALID_ZIP: '无法解压该 ZIP 包文件。',
  PORTABLE_TOO_LARGE: '包体积超出系统上限。',
  NON_ISOLATED_KEY: '拒绝写入隔离命名空间以外的位置。',
};

const wizardState = {
  file: null,
  zipBase64: '',
  plan: null,
  importId: '',
  commandId: '',
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else node.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === 'object' && c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

function setStatus(text) {
  const node = document.getElementById('iw-status');
  if (node) node.textContent = text;
}

function formatBytes(n) {
  const val = Number(n) || 0;
  if (val >= 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(2)} MB`;
  if (val >= 1024) return `${(val / 1024).toFixed(1)} KB`;
  return `${val} B`;
}

function describeError(data) {
  const code = String(data?.code || '');
  const base = ERROR_MESSAGES[code] || String(data?.error || '导入校验未通过。');
  const offenders = Array.isArray(data?.offenders) && data.offenders.length
    ? `涉及条目：${data.offenders.join('、')}`
    : '';
  return offenders ? `${base}（${offenders}）` : base;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function ensureUniqueInspector(doc = document) {
  let node = doc.getElementById(INSPECTOR_CONTAINER_ID);
  if (!node) {
    node = doc.createElement('section');
    node.id = INSPECTOR_CONTAINER_ID;
    node.hidden = true;
    node.setAttribute('data-empty', '1');
    node.setAttribute('aria-label', '上下文检视器');
    (doc.querySelector('.p1-page-main') || doc.body)?.append(node);
  }
  return node;
}

function renderEmpty(panel, fileInput) {
  const pickBtn = el('button', { type: 'button', class: 'p1-page-btn primary' }, '选择包文件');
  pickBtn.addEventListener('click', () => fileInput?.click());
  panel.className = 'p1-page-empty';
  panel.replaceChildren(
    el('p', {}, '尚未选择任何包文件。点击下方按钮选择文件，或前往素材与备份页查看本机备份。'),
    el('div', { class: 'p1-page-actions' },
      pickBtn,
      el('a', { class: 'p1-page-btn', href: '/assets' }, '返回素材与备份'),
    ),
  );
}

function renderPreview(panel, data) {
  const plan = data.plan;
  const entries = Array.isArray(plan?.preview?.entries) ? plan.preview.entries : [];
  const warnings = Array.isArray(plan?.preview?.warnings) ? plan.preview.warnings : [];
  panel.className = '';
  const list = el('ul', {});
  for (const item of entries) {
    list.append(el('li', {}, `${item.path} · ${formatBytes(item.bytes)}`));
  }
  const children = [
    el('p', {}, `包类型：${plan.kind} · 条目数：${plan.entryCount} · 总大小：${formatBytes(plan.totalBytes)}`),
    el('p', { class: 'p1-page-muted' }, `隔离目标：${plan.targetNamespace} · 校验和：${plan.preview?.checksumOk ? '通过' : '需核对'}`),
  ];
  if (warnings.length) {
    children.push(el('p', { class: 'p1-page-muted' }, `警告：${warnings.join('；')}`));
  }
  children.push(list);
  panel.replaceChildren(...children);
}

function renderReceipt(panel, data) {
  const files = Array.isArray(data?.files) ? data.files : [];
  const receipt = data?.receipt || {};
  panel.className = '';
  const list = el('ul', {});
  for (const f of files) {
    list.append(el('li', {}, `${f.path} · ${formatBytes(f.bytes)}`));
  }
  panel.replaceChildren(
    el('p', {}, data.replayed ? '已命中幂等重放，未重复写入。' : '已安全写入隔离副本（未改动在线库）。'),
    el('p', { class: 'p1-page-muted' }, `隔离副本 ID：${data.importId} · commandId：${receipt.commandId || ''}`),
    el('p', { class: 'p1-page-muted' }, `目录：${data.isolatedDir || `imports/${data.importId}`} · 共 ${files.length} 个文件`),
    list,
  );
}

function boot() {
  const fileInput = document.getElementById('iw-file-input');
  const previewBtn = document.getElementById('iw-preview-btn');
  const applyBtn = document.getElementById('iw-apply-btn');
  const emptyPick = document.getElementById('iw-empty-pick');
  const panel = document.getElementById('iw-panel');
  if (!fileInput || !previewBtn || !applyBtn || !panel) return;

  try {
    ensureInspectorStyles(document);
    ensureUniqueInspector(document);
  } catch { /* ignore */ }
  wireInspectorEntries(document);

  emptyPick?.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0] || null;
    wizardState.file = file;
    wizardState.plan = null;
    wizardState.importId = '';
    wizardState.zipBase64 = '';
    wizardState.commandId = '';
    applyBtn.disabled = true;
    if (!file) {
      setStatus('未选择文件。');
      renderEmpty(panel, fileInput);
      return;
    }
    const buf = await file.arrayBuffer();
    wizardState.zipBase64 = arrayBufferToBase64(buf);
    setStatus(`已选择 ${file.name}（${formatBytes(file.size)}），请点击“开始预览”。`);
    panel.className = 'p1-page-empty';
    const nextBtn = el('button', { type: 'button', class: 'p1-page-btn primary' }, '开始预览');
    nextBtn.addEventListener('click', () => previewBtn.click());
    panel.replaceChildren(
      el('p', {}, `已读取文件：${file.name}（${formatBytes(file.size)}）`),
      el('div', { class: 'p1-page-actions' }, nextBtn),
    );
  });

  previewBtn.addEventListener('click', async () => {
    if (!wizardState.zipBase64) {
      setStatus('请先选择一个包文件。');
      fileInput.click();
      return;
    }
    setStatus('正在校验并生成预览…');
    applyBtn.disabled = true;
    try {
      const res = await fetch('/api/ops/pack-import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zipBase64: wizardState.zipBase64 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        const msg = describeError(data);
        setStatus(`预览未通过：${msg}`);
        panel.className = 'p1-page-empty';
        panel.replaceChildren(
          el('p', {}, msg),
          el('div', { class: 'p1-page-actions' },
            el('button', { type: 'button', class: 'p1-page-btn primary', id: 'iw-retry-pick' }, '重新选择文件'),
          ),
        );
        panel.querySelector('#iw-retry-pick')?.addEventListener('click', () => fileInput.click());
        return;
      }
      wizardState.plan = data.plan;
      wizardState.importId = data.importId;
      wizardState.commandId = `cmd_${data.importId}_${Date.now()}`;
      applyBtn.disabled = false;
      setStatus(`预览通过：共 ${data.plan.entryCount} 条目，可确认导入隔离副本。`);
      renderPreview(panel, data);
    } catch {
      setStatus('预览请求失败，请确认本机服务可用。');
    }
  });

  applyBtn.addEventListener('click', async () => {
    if (!wizardState.plan || !wizardState.zipBase64) {
      setStatus('请先完成预览校验。');
      return;
    }
    setStatus('正在写入隔离副本…');
    applyBtn.disabled = true;
    try {
      const res = await fetch('/api/ops/pack-import/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan: wizardState.plan,
          zipBase64: wizardState.zipBase64,
          commandId: wizardState.commandId,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        const msg = describeError(data);
        setStatus(`导入失败：${msg}`);
        applyBtn.disabled = false;
        return;
      }
      setStatus(`导入完成：隔离副本 ${data.importId}（在线库未修改）。`);
      renderReceipt(panel, data);
      applyBtn.disabled = false;
    } catch {
      setStatus('导入请求失败，请稍后重试。');
      applyBtn.disabled = false;
    }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
