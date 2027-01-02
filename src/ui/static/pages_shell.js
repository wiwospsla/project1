// Shared bootstrap for the standalone R12 Phase 1 page shells (/life, /assets, /style, /assistant).
// Reuses existing self-mounting panels and the single #ctx-inspector container without new features.
import { renderStylePackPanel } from './style_pack_panel.js';
import {
  INSPECTOR_CONTAINER_ID,
  ensureInspectorStyles,
  wireInspectorEntries,
} from './context_inspector.js';

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else n.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    n.append(typeof c === 'object' && c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
}

function setStatus(msg) {
  const node = document.getElementById('p1-page-status');
  if (node) node.textContent = msg;
}

function showEmpty(host, message, href, label) {
  const box = el('div', { class: 'p1-page-empty' },
    el('p', {}, message),
    el('a', { class: 'p1-page-btn primary', href }, label),
  );
  host.replaceChildren(box);
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  return { res, data };
}

async function bootLife(host) {
  const openBtn = document.getElementById('p1-life-open');
  const openPanel = () => {
    window.dispatchEvent(new CustomEvent('p1:life-open', { detail: {} }));
    const dlg = document.getElementById('life-panel');
    if (dlg && !dlg.open && typeof dlg.showModal === 'function') dlg.showModal();
  };
  openBtn?.addEventListener('click', openPanel);
  try {
    const { res, data } = await getJson('/api/life');
    const actors = Array.isArray(data?.actors) ? data.actors : [];
    if (!res.ok || !actors.length) {
      setStatus('暂无可展示的人物生活数据');
      showEmpty(host, '当前世界还没有人物生活记录，可前往人物馆查看或新建角色。', '/oc-gallery', '打开人物馆');
      return;
    }
    setStatus(`已读取 ${actors.length} 位人物的生活状态`);
    const list = el('div', { class: 'p1-page-list' });
    for (const actor of actors) {
      const card = el('div', { class: 'p1-page-item' },
        el('strong', {}, String(actor.name || actor.id || '未命名角色')),
        el('p', { class: 'p1-page-muted' }, String(actor.sceneName || actor.scene || '当前场景未知')),
        el('a', { class: 'p1-page-btn', href: `/oc/${encodeURIComponent(actor.id)}` }, '查看人物档案'),
      );
      list.append(card);
    }
    host.replaceChildren(list);
  } catch {
    setStatus('读取人物生活失败');
    showEmpty(host, '暂时无法读取人物生活状态，请返回人物馆或稍后重试。', '/oc-gallery', '打开人物馆');
  }
}

async function bootAssets(host) {
  const checkBtn = document.getElementById('p1-assets-refresh');
  const load = async () => {
    setStatus('正在读取素材与备份状态…');
    try {
      const [assetsResp, backupResp] = await Promise.all([
        getJson('/api/assets/audit'),
        getJson('/api/ops/full-backups'),
      ]);
      const items = Array.isArray(assetsResp.data?.index)
        ? assetsResp.data.index
        : [
          ...(Array.isArray(assetsResp.data?.referenced) ? assetsResp.data.referenced : []),
          ...(Array.isArray(assetsResp.data?.orphans) ? assetsResp.data.orphans : []),
        ];
      const totalCount = Number.isFinite(assetsResp.data?.totalCount) ? assetsResp.data.totalCount : items.length;
      const orphanCount = Number.isFinite(assetsResp.data?.orphanCount)
        ? assetsResp.data.orphanCount
        : (Array.isArray(assetsResp.data?.orphans) ? assetsResp.data.orphans.length : 0);
      const backups = Array.isArray(backupResp.data?.backups) ? backupResp.data.backups : [];
      if (!totalCount && !backups.length) {
        setStatus('当前暂无素材或备份记录');
        showEmpty(host, '尚无已登记的素材或备份快照，可前往导出与发布或打开制作助手。', '/publish', '前往导出与发布');
        return;
      }
      setStatus(`素材 ${totalCount} 项（待清理 ${orphanCount}）· 本机备份 ${backups.length} 份`);
      const list = el('div', { class: 'p1-page-list' });
      list.append(el('div', { class: 'p1-page-item' },
        el('strong', {}, '已登记素材'),
        el('p', { class: 'p1-page-muted' }, `共 ${totalCount} 项 · 孤立 ${orphanCount} 项`),
        el('a', { class: 'p1-page-btn', href: '/publish' }, '打开导出与发布'),
      ));
      list.append(el('div', { class: 'p1-page-item' },
        el('strong', {}, '私有全量备份'),
        el('p', { class: 'p1-page-muted' }, `本机共 ${backups.length} 份备份`),
        el('a', { class: 'p1-page-btn', href: '/?studioCat=assets_audit' }, '在工作台管理备份'),
      ));
      host.replaceChildren(list);
    } catch {
      setStatus('读取素材状态失败');
      showEmpty(host, '暂时无法读取素材状态，请稍后刷新或进入工作台查看。', '/?studioCat=assets_audit', '进入工作台素材页');
    }
  };
  checkBtn?.addEventListener('click', load);
  await load();
}

async function bootStyle(host) {
  const refreshBtn = document.getElementById('p1-style-refresh');
  const load = async () => {
    setStatus('正在读取风格包目录…');
    try {
      const [packsResp, selResp] = await Promise.all([
        getJson('/api/style/packs'),
        getJson('/api/style/selection'),
      ]);
      const catalog = Array.isArray(packsResp.data?.packs) ? packsResp.data.packs : [];
      if (!packsResp.res.ok || !catalog.length) {
        setStatus('未读取到风格包');
        showEmpty(host, '风格包目录暂时为空，可前往人物馆查看角色外观与风格设置。', '/oc-gallery', '打开人物馆');
        return;
      }
      setStatus(`已加载 ${catalog.length} 个风格包`);
      host.replaceChildren();
      renderStylePackPanel(host, {
        catalog,
        selection: selResp.data?.selection || null,
        scope: { level: 'project' },
        capabilities: { canEdit: false, canRollback: false },
        callbacks: {},
      });
    } catch {
      setStatus('读取风格包失败');
      showEmpty(host, '暂时无法读取风格包目录，请前往人物馆或稍后重试。', '/oc-gallery', '打开人物馆');
    }
  };
  refreshBtn?.addEventListener('click', load);
  await load();
}

function bootAssistant(host) {
  const openBtn = document.getElementById('p1-assistant-open');
  const openDrawer = () => {
    if (window.p1ProductionAssistant && typeof window.p1ProductionAssistant.open === 'function') {
      window.p1ProductionAssistant.open({ tab: 'generate' });
      setStatus('已打开制作助手抽屉');
      return;
    }
    setStatus('制作助手脚本尚未就绪');
  };
  openBtn?.addEventListener('click', openDrawer);
  setStatus('制作助手已就绪，点击按钮打开任务抽屉');
  showEmpty(host, '从这里打开制作助手，查看素材生成候选与导入记录。', '/assets', '查看素材体检');
}

function ensureUniqueInspector(doc = document) {
  if (!doc || typeof doc.getElementById !== 'function') return null;
  let node = doc.getElementById(INSPECTOR_CONTAINER_ID);
  if (!node && typeof doc.createElement === 'function') {
    node = doc.createElement('aside');
    node.id = INSPECTOR_CONTAINER_ID;
    node.hidden = true;
    node.setAttribute('aria-label', '统一检视器');
    const mount = doc.querySelector('.p1-page-main') || doc.body;
    mount?.append(node);
  }
  return node;
}

function boot() {
  const kind = document.body?.dataset?.pageKind || '';
  const host = document.getElementById('p1-page-root');
  if (!host) return;
  try {
    ensureInspectorStyles(document);
    ensureUniqueInspector(document);
  } catch { /* ignore */ }
  wireInspectorEntries(document);
  if (kind === 'life') bootLife(host);
  else if (kind === 'assets') bootAssets(host);
  else if (kind === 'style') bootStyle(host);
  else if (kind === 'assistant') bootAssistant(host);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
