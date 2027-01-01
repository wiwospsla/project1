// src/core/gamelet_event_projection.mjs - Pure gamelet event projection helpers.
// Zero-dependency leaf module extracted from unified_studio_store to keep core import DAG acyclic.
// Pure zero-dependency ESM (no clock, no randomness, no IO, <= 140 cols, no raw newline split).

const FALLBACK_STUDIO_STATE = {
  schema: 'p1.studio_state.v1',
  preset: 'windblume',
  actors: {},
  scenes: {},
  gameletEvents: [],
};

const normalizeState = (state) => (
  state && state.schema === 'p1.studio_state.v1' ? state : FALLBACK_STUDIO_STATE
);

export function projectGameletEvent(state, ev) {
  const st = normalizeState(state);
  if (!ev || typeof ev !== 'object') return null;
  const hasSecretText = (text) => {
    if (typeof text !== 'string' || !text) return false;
    return Object.values(st.actors || {}).some(a =>
      a?.beliefs?.disclosure?.some(r => r && r.scope !== 'public' && r.text && text.includes(r.text))
    );
  };
  const evScene = st.scenes?.[ev.sceneId];
  const traceExists = Boolean(
    ev.sceneId && ev.traceId && Array.isArray(evScene?.traces) && evScene.traces.some(t => t && t.id === ev.traceId),
  );
  const publicText = typeof ev.publicText === 'string' && ev.publicText.trim() ? ev.publicText.trim() : '';
  const hasSecret = hasSecretText(publicText);
  const isPublic = ev.visibility === 'public' && evScene?.visibility === 'public';
  let canSave = true;
  let blockCode = '';
  let blockReason = '';
  if (!ev.actorId || !st.actors?.[ev.actorId]) {
    canSave = false;
    blockCode = 'ACTOR_MISSING';
    blockReason = '无绑定角色事件，无法从角色上下文另存';
  } else if (!ev.id || !Number.isSafeInteger(ev.version) || ev.version < 1) {
    canSave = false;
    blockCode = 'INVALID_SOURCE_REF';
    blockReason = '事件来源标识或版本无效';
  } else if (ev.preset && ev.preset !== (st.preset || 'windblume')) {
    canSave = false;
    blockCode = 'SOURCE_SCOPE_MISMATCH';
    blockReason = '事件所属剧本与当前工作台不一致';
  } else if (hasSecret) {
    canSave = false;
    blockCode = 'SOURCE_CONTAINS_SECRET';
    blockReason = '正文包含非公开/私密内容，已禁止另存为公开作品';
  } else if (!isPublic) {
    canSave = false;
    blockCode = 'SOURCE_NOT_PUBLIC';
    blockReason = evScene?.visibility && evScene.visibility !== 'public'
      ? `场景为${evScene.visibility === 'private' ? '私密' : '半私密'}，非 public 事件不可另存为公开独立作品`
      : '事件为角色私密记录（非 public），不可另存为公开独立作品';
  } else if (!publicText) {
    canSave = false;
    blockCode = 'SOURCE_TEXT_EMPTY';
    blockReason = '事件没有获准的公开片段正文';
  } else if (!traceExists) {
    canSave = false;
    blockCode = 'SOURCE_TRACE_MISSING';
    blockReason = '对应的场景痕迹来源已缺失或被删除，无法新建绑定作品（旧作品不受影响）';
  }
  return {
    id: ev.id,
    version: ev.version,
    kind: ev.kind || 'gamelet_result',
    ...(ev.activityId ? { activityId: ev.activityId } : {}),
    ...(ev.activityKind ? { activityKind: ev.activityKind } : {}),
    ...(ev.actionId ? { actionId: ev.actionId } : {}),
    ...(ev.activityInstanceId ? { activityInstanceId: ev.activityInstanceId } : {}),
    ...(ev.partnerId !== undefined ? { partnerId: ev.partnerId } : {}),
    actorId: ev.actorId || null,
    witness: ev.witness || null,
    instanceId: ev.instanceId || null,
    sceneId: ev.sceneId || null,
    sceneName: evScene?.name || ev.sceneId || '',
    sceneVisibility: evScene?.visibility || 'unknown',
    traceId: ev.traceId || null,
    traceExists,
    preset: ev.preset || st.preset || 'windblume',
    tick: ev.tick ?? 0,
    title: ev.title || '',
    summary: ev.summary || publicText,
    gameletType: ev.gameletType || '',
    publicText,
    visibility: ev.visibility || 'actor-private',
    canSave,
    blockCode,
    blockReason,
  };
}

export function projectGameletEvents(state) {
  const st = normalizeState(state);
  const rawGameletEvents = [];
  const seenGameletIds = new Set();
  for (const ev of (Array.isArray(st.gameletEvents) ? st.gameletEvents : [])) {
    if (ev?.id && !seenGameletIds.has(`${ev.id}@${ev.version}`)) {
      seenGameletIds.add(`${ev.id}@${ev.version}`);
      rawGameletEvents.push(ev);
    }
  }
  for (const actor of Object.values(st.actors || {})) {
    const list = Array.isArray(actor?.life?.gameletResult)
      ? actor.life.gameletResult
      : (actor?.life?.gameletResult ? [actor.life.gameletResult] : []);
    for (const ev of list) {
      if (ev?.id && !seenGameletIds.has(`${ev.id}@${ev.version}`)) {
        seenGameletIds.add(`${ev.id}@${ev.version}`);
        rawGameletEvents.push(ev);
      }
    }
  }
  return rawGameletEvents.map((ev) => projectGameletEvent(st, ev)).filter(Boolean);
}
