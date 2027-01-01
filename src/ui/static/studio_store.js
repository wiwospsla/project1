// src/ui/static/studio_store.js - Single client state store + Undo/Redo ring stack (cap 30).
// Eliminates dual-state drift between blocks_shell.js and cube_shell.js.
// Pure browser ESM, zero external deps.

const MAX_UNDO = 30;
const PREVIEW_OPS = new Set([
  'why', 'scrub', 'fork_compare', 'slot_refs',
  'cube_sample_tick', 'cube_resolve_cast', 'dispatch_preview',
  'activity_discover', 'activity_plan', 'backbone_plan_gamelet',
  'iceberg_diagnose', 'iceberg_explain', 'iceberg_replay',
  'nle_overlaps', 'nle_export_script',
]);
const SKIP_UNDO_OPS = new Set([
  'select_focus', 'why', 'scrub', 'fork_compare', 'slot_refs',
  'cube_sample_tick', 'cube_resolve_cast', 'dispatch_preview', 'export_capsule',
  'activity_discover', 'activity_plan', 'backbone_plan_gamelet',
  'iceberg_diagnose', 'iceberg_explain', 'iceberg_replay',
  'nle_overlaps', 'nle_export_script',
]);

export function formatStudioContextSummary(state = {}) {
  const snap = state?.snap || null;
  const presetLabels = { windblume: '风花之刻', dsmp_s2: 'DSMP·第二季' };
  const projectId = snap?.projectId ? String(snap.projectId) : '';
  const presetRaw = snap?.preset ? String(snap.preset) : '';
  const presetLabel = presetRaw ? (presetLabels[presetRaw] || presetRaw) : '未加载';
  const rev = Number.isFinite(Number(snap?.studioRev)) ? `r${Number(snap.studioRev)}` : '—';
  const selKind = state?.selected?.kind ? String(state.selected.kind) : '';
  const selId = state?.selected?.id ? String(state.selected.id) : '';
  const undoCount = Number.isFinite(Number(snap?.undoCount)) ? Number(snap.undoCount) : Number(state?.undoCount || 0);
  const redoCount = Number.isFinite(Number(snap?.redoCount)) ? Number(snap.redoCount) : Number(state?.redoCount || 0);

  let selectedLabel = '未选中对象';
  if (selKind && selId) {
    const kindLabels = {
      actor: '角色',
      scene: '场景',
      stock: '数值',
      iceberg: '暗线',
      bundle: '结合体',
      clip: '剪辑块',
      plugin: '插件',
      rule_new: '新规矩',
    };
    let name = selId;
    if (selKind === 'actor') {
      name = snap?.actors?.find((a) => a.id === selId)?.name || selId;
    } else if (selKind === 'scene') {
      name = snap?.scenes?.find((s) => s.id === selId)?.name || selId;
    } else if (selKind === 'iceberg') {
      name = snap?.cube?.icebergNodes?.[selId]?.label || selId;
    } else if (selKind === 'bundle') {
      name = snap?.cube?.facetBundles?.[selId]?.label || selId;
    } else if (selKind === 'stock') {
      name = snap?.slots?.find((s) => s.uid === selId)?.zhLabel || selId;
    } else if (selKind === 'plugin') {
      name = snap?.pluginRegistry?.plugins?.[selId]?.name || selId;
    } else if (selKind === 'clip') {
      const clip = snap?.cube?.timelinePlacements?.find((c) => c.id === selId);
      if (clip) {
        name = snap?.cube?.facetBundles?.[clip.refId]?.label
          || snap?.cube?.icebergNodes?.[clip.refId]?.label
          || clip.refId
          || selId;
      }
    }
    selectedLabel = `${kindLabels[selKind] || selKind}：${name}`;
  }

  const lastActivity = state?.lastActivity || null;
  let writeState = { phase: 'none', label: '尚未加载修订', detail: '加载后会显示服务端当前修订；面板草稿需按各处提示保存，未启用全局自动保存' };
  if (lastActivity?.phase === 'preview') {
    writeState = {
      phase: 'preview',
      label: '只读预演（未写回）',
      detail: lastActivity.label || '最近操作仅做只读预演，未改变服务端修订',
    };
  } else if (lastActivity?.phase === 'confirmed') {
    writeState = {
      phase: 'confirmed',
      label: '已确认写入',
      detail: lastActivity.label || `已提交至服务端修订 ${rev}`,
    };
  } else if (lastActivity?.phase === 'error') {
    writeState = {
      phase: 'error',
      label: '上次操作未完成',
      detail: lastActivity.label || '服务端未确认写入，当前显示最近已加载修订',
    };
  } else if (snap) {
    writeState = {
      phase: 'synced',
      label: '已载入当前修订',
      detail: `当前修订 ${rev}；面板草稿需按各处提示保存，未启用全局自动保存`,
    };
  }

  const noticeText = state?.notice?.text ? String(state.notice.text) : '';
  const noticeKind = state?.notice?.kind ? String(state.notice.kind) : 'info';
  const contextNoticeText = noticeText
    ? '操作提示见下方'
    : (snap ? `当前修订 ${rev}；面板草稿需按各处提示保存` : '尚未加载修订；面板草稿需按各处提示保存');

  return {
    projectId: projectId || '—',
    projectLabel: projectId || '未加载',
    presetRaw: presetRaw || '',
    presetLabel,
    rev,
    hasSnapshot: Boolean(snap),
    selectedKind: selKind,
    selectedId: selId,
    selectedLabel,
    undoCount,
    redoCount,
    writeState,
    noticeText,
    noticeKind,
    contextNoticeText,
    dirtyTrackingAvailable: false,
  };
}

export function createStudioStore() {
  let snap = null;
  let lastActionResult = null;
  let lastActivity = null;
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
      lastActivity,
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
    if (!r.ok) {
      lastActivity = { phase: 'error', op: 'refresh', label: humanizeCode(d.code || `HTTP_${r.status}`) };
      emit();
      throw new Error(d.code || `HTTP_${r.status}`);
    }
    snap = d;
    if (!lastActivity || lastActivity.phase === 'error') {
      lastActivity = { phase: 'synced', op: 'refresh', label: `已同步修订 r${Number(d.studioRev ?? 0)}` };
    }
    emit();
    return d;
  }

  async function dispatch(body, { skipUndo = false, silentNotice = false } = {}) {
    const op = String(body?.op || '');
    const savePrev = snap && !skipUndo && !SKIP_UNDO_OPS.has(op);
    const prevSnap = savePrev ? JSON.parse(JSON.stringify(snap)) : null;

    const scoped = [
      'launch_gamelet','resume_gamelet','step_gamelet','backbone_apply_gamelet',
      'activity_commit','activity_start','activity_suspend','activity_resume','activity_decline',
    ].includes(op);
    if (scoped) {
      if (!snap?.projectId || !snap.epoch) throw new Error('请刷新工作台后再试');
      body = { projectId:snap.projectId, epoch:snap.epoch, expectedRev:snap.studioRev,
        ...(op === 'step_gamelet' && {instanceId:snap.activeGamelet?.instanceId ?? null}),
        commandId:crypto.randomUUID(), ...body };
    }
    if (op === 'step_gamelet' && body.instanceId) {
      const {projectId,epoch,expectedRev,instanceId,commandId,op:ignored,...input}=body;
      const context={projectId,epoch,expectedRev};
      const response=await fetch('/api/studio/action',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...context,op:'backbone_plan_gamelet',input}),
      });
      const result=await response.json();
      if(!response.ok || !result.ok || result.plan?.ref?.id!==instanceId || snap.projectId!==projectId ||
          snap.epoch!==epoch || snap.studioRev!==expectedRev){
        const code=result.code||'STALE_GAMELET';
        if(!silentNotice){notice={text:humanizeCode(code),kind:'warn'};emit();}
        throw new Error(code);
      }
      body={...context,instanceId,commandId,op:'backbone_apply_gamelet',plan:result.plan,planId:result.planId};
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
      lastActivity = { phase: 'error', op, label: humanizeCode(d.code || `HTTP_${r.status}`) };
      if (!silentNotice) {
        notice = { text: humanizeCode(d.code || `HTTP_${r.status}`), kind: 'warn' };
      }
      emit();
      throw err;
    }

    const prevRev = snap?.studioRev;
    if (savePrev && prevSnap) {
      undoStack.push({ snap: prevSnap, body });
      if (undoStack.length > MAX_UNDO) undoStack.shift();
      redoStack = [];
    }
    snap = d;
    lastActionResult = d.actionResult || null;
    if (PREVIEW_OPS.has(op) || (d.readOnly === true)) {
      lastActivity = { phase: 'preview', op, label: '只读预演未改变修订' };
    } else if (op === 'studio_undo') {
      lastActivity = {
        phase: d.actionResult?.undone ? 'confirmed' : 'synced',
        op,
        label: d.actionResult?.undone ? `已撤销并写入 r${d.studioRev ?? 0}` : '无更多可撤销步骤',
      };
    } else if (op === 'studio_redo') {
      lastActivity = {
        phase: d.actionResult?.redone ? 'confirmed' : 'synced',
        op,
        label: d.actionResult?.redone ? `已重做并写入 r${d.studioRev ?? 0}` : '无更多可重做步骤',
      };
    } else if (op !== 'select_focus' && (Number.isFinite(Number(d.studioRev)) && (prevRev === undefined || Number(d.studioRev) !== Number(prevRev) || !SKIP_UNDO_OPS.has(op)))) {
      lastActivity = { phase: 'confirmed', op, label: `已确认写入 r${Number(d.studioRev ?? 0)}` };
    }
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
        lastActivity = { phase: 'confirmed', op: 'restore_snapshot', label: `已撤销并写入 r${Number(snap?.studioRev ?? 0)}` };
        notice = { text: '已撤销上一步操作', kind: 'ok' };
        emit();
        return;
      }
    } catch {}
    snap = prev.snap;
    lastActivity = { phase: 'preview', op: 'local_undo', label: '仅回退本地视图，未确认服务端写入' };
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
        lastActivity = { phase: 'confirmed', op: 'restore_snapshot', label: `已重做并写入 r${Number(snap?.studioRev ?? 0)}` };
        notice = { text: '已重做操作', kind: 'ok' };
        emit();
        return;
      }
    } catch {}
    snap = next.snap;
    lastActivity = { phase: 'preview', op: 'local_redo', label: '仅重做本地视图，未确认服务端写入' };
    notice = { text: '已重做本地视图', kind: 'ok' };
    emit();
  }

  function setCat(cat) { activeCat = cat; emit(); }
  function setSelected(kind, id) { selected = { kind, id }; emit(); }
  function setPlayhead(t) { playheadTick = Math.max(0, Number(t) || 0); emit(); }
  function setTimelineOpen(open) { timelineOpen = Boolean(open); emit(); }
  function setNotice(text, kind = 'info') { notice = { text, kind }; emit(); }
  function setActivity(phase, label = '', op = '') {
    lastActivity = phase ? { phase, op, label } : null;
    emit();
  }
  function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  return {
    getState, refresh, dispatch, undo, redo,
    setCat, setSelected, setPlayhead, setTimelineOpen, setNotice, setActivity, subscribe,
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
