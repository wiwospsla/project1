// src/ui/static/studio_store.js - Single client state store + Undo/Redo ring stack (cap 30).
// Eliminates dual-state drift between blocks_shell.js and cube_shell.js.
// Pure browser ESM, zero external deps.

const MAX_UNDO = 30;
const SKIP_UNDO_OPS = new Set([
  'select_focus', 'why', 'scrub', 'fork_compare', 'slot_refs',
  'cube_sample_tick', 'cube_resolve_cast', 'dispatch_preview', 'export_capsule',
]);

export function createStudioStore() {
  let snap = null;
  let lastActionResult = null;
  let undoStack = [];
  let redoStack = [];
  let selected = { kind: '', id: '' };
  let activeCat = 'monitor'; // monitor | play | actors | scenes | stocks | switches | memories | iceberg | bundle | art | rules | flows | sift | fork | pov | composite | plugins
  let playheadTick = 0;
  let timelineOpen = true;
  let notice = { text: '', kind: 'info' };
  const listeners = new Set();

  function emit() {
    for (const fn of listeners) {
      try { fn(getState()); } catch (e) { console.error('studio_store listener error:', e); }
    }
  }

  function getState() {
    return {
      snap,
      lastActionResult,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      undoCount: undoStack.length,
      redoCount: redoStack.length,
      selected,
      activeCat,
      playheadTick,
      timelineOpen,
      notice,
    };
  }

  async function refresh() {
    const r = await fetch('/api/studio/state', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok) throw new Error(d.code || `HTTP_${r.status}`);
    snap = d;
    emit();
    return d;
  }

  async function dispatch(body, { skipUndo = false, silentNotice = false } = {}) {
    const op = String(body?.op || '');
    const savePrev = snap && !skipUndo && !SKIP_UNDO_OPS.has(op);
    const prevSnap = savePrev ? JSON.parse(JSON.stringify(snap)) : null;

    const scoped = ['launch_gamelet','resume_gamelet','step_gamelet'].includes(op);
    if (scoped) {
      if (!snap?.projectId || !snap.epoch) throw new Error('请刷新工作台后再试');
      body = { projectId:snap.projectId, epoch:snap.epoch, expectedRev:snap.studioRev,
        ...(op === 'step_gamelet' && {instanceId:snap.activeGamelet?.instanceId ?? null}),
        commandId:crypto.randomUUID(), ...body };
    }
    const payload = JSON.stringify(body);
    const submit = () => fetch('/api/studio/action', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body:payload,
    });
    let r;
    try { r = await submit(); }
    catch (e) {
      if (!scoped || !(e instanceof TypeError)) throw e;
      r = await submit(); // Resend the same command, never a new action.
    }
    const d = await r.json();
    if (scoped && snap && (snap.projectId !== body.projectId || snap.epoch !== body.epoch ||
        (r.ok && snap.studioRev > d.studioRev))) return d;
    if (!r.ok) {
      const err = new Error(d.code || `HTTP_${r.status}`);
      err.payload = d;
      if (!silentNotice) {
        notice = { text: humanizeCode(d.code || `HTTP_${r.status}`), kind: 'warn' };
        emit();
      }
      throw err;
    }

    if (savePrev && prevSnap) {
      undoStack.push({ snap: prevSnap, body });
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack = [];
    }
    snap = d;
    lastActionResult = d.actionResult || null;
    if (d.rpRestored || d.actionResult?.restoredSlices?.includes('cube')) window.dispatchEvent(new Event('p1:branch-restored'));
    if (!silentNotice) {
      if (d.lastResult?.kind === 'scene_traveled') {
        notice = { text: `已前往目标场景（推进 ${d.lastResult.costTicks} 拍）`, kind: 'ok' };
      } else if (d.lastResult?.kind === 'material_dispatched') {
        notice = { text: `已分拣入库 ${d.actionResult?.addedCount ?? 0} 项`, kind: 'ok' };
      } else if (d.lastResult?.kind === 'iceberg_stepped') {
        notice = { text: `冰山已推进（状态变化 ${d.lastResult.transitions || 0} 条）`, kind: 'ok' };
      } else if (!SKIP_UNDO_OPS.has(op)) {
        notice = { text: '', kind: 'info' };
      }
    }
    emit();
    return d;
  }

  // Server-authoritative undo/redo via dedicated restore_snapshot op or local client snapshot replay.
  async function undo() {
    if (!undoStack.length) return;
    const prev = undoStack.pop();
    const curSnapshot = snap ? JSON.parse(JSON.stringify(snap)) : null;
    if (curSnapshot) redoStack.push({ snap: curSnapshot });
    // Restore via server snapshot endpoint if available; fallback to client view + notice.
    try {
      const r = await fetch('/api/studio/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'restore_snapshot', snapshot: prev.snap }),
      });
      if (r.ok) {
        snap = await r.json();
        notice = { text: '已撤销上一步操作', kind: 'ok' };
        emit();
        return;
      }
    } catch {}
    snap = prev.snap;
    notice = { text: '已回退本地视图（撤销）', kind: 'ok' };
    emit();
  }

  async function redo() {
    if (!redoStack.length) return;
    const next = redoStack.pop();
    if (snap) undoStack.push({ snap: JSON.parse(JSON.stringify(snap)) });
    try {
      const r = await fetch('/api/studio/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op: 'restore_snapshot', snapshot: next.snap }),
      });
      if (r.ok) {
        snap = await r.json();
        notice = { text: '已重做操作', kind: 'ok' };
        emit();
        return;
      }
    } catch {}
    snap = next.snap;
    notice = { text: '已重做本地视图', kind: 'ok' };
    emit();
  }

  function setCat(cat) { activeCat = cat; emit(); }
  function setSelected(kind, id) { selected = { kind, id }; emit(); }
  function setPlayhead(t) { playheadTick = Math.max(0, Number(t) || 0); emit(); }
  function setTimelineOpen(open) { timelineOpen = Boolean(open); emit(); }
  function setNotice(text, kind = 'info') { notice = { text, kind }; emit(); }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return {
    getState, refresh, dispatch, undo, redo,
    setCat, setSelected, setPlayhead, setTimelineOpen, setNotice, subscribe,
  };
}

export function humanizeCode(code) {
  const map = {
    EXIT_LOCKED: '这条路被门锁开关锁住了，请先关掉对应开关',
    EXIT_NOT_CONNECTED: '这两个地方还没有连接路径',
    HAS_ACTIVE_REFS: '还有别的规则或牵线正引用这一格，请在右侧确认是否连引用删除',
    INVALID_MIME: '图片格式不支持（支持 PNG/JPG/WebP/GIF）',
    INVALID_SLOT: '上传槽位非法',
    INVALID_DATA_URL: '图片编码读取失败',
    ASSET_TOO_LARGE: '图片超过 2MB 上限',
    EMPTY_MATERIAL: '请先输入文字或素材文件名',
    UNKNOWN_STUDIO_OP: '暂不支持这个操作',
  };
  return map[code] || `操作未完成：${code}`;
}
