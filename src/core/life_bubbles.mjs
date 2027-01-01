export const ALLOWED_OPS = new Set([
  'step', 'localStep', 'soloStep', 'talk', 'request', 'plan', 'answerInvite',
  'saveTask', 'toggleTask', 'deferTask', 'cancelTask', 'reopenTask', 'deleteTask',
  'recordMemory', 'scheduleDuty', 'cancelDuty',
]);

export const BUBBLE_KINDS = Object.freeze([
  'invitation',
  'task',
  'waiting',
  'activity',
  'memory',
  'idle',
]);

const KIND_RANK = Object.freeze({
  invitation: 0,
  task: 1,
  waiting: 2,
  activity: 3,
  memory: 4,
  idle: 5,
});

const DAY_SLOTS = ['morning', 'afternoon', 'dusk', 'night'];
const DEFAULT_SLOT_LABELS = Object.freeze({
  morning: '清晨',
  afternoon: '午后',
  dusk: '黄昏',
  night: '夜晚',
  any: '随时',
});

function defaultSlotForLifeTick(lifeTick) {
  const step = Math.max(0, Number.isFinite(lifeTick) ? Math.floor(lifeTick) : 0);
  return DAY_SLOTS[(step > 0 ? step - 1 : 0) % DAY_SLOTS.length];
}

function clampText(value, maxLen = 96) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function safeAction(op, label, payload) {
  if (!ALLOWED_OPS.has(op)) return null;
  return { op, label: String(label), payload: payload && typeof payload === 'object' ? { ...payload } : {} };
}

function isTaskDue(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.effectiveStatus === 'completed' || task.effectiveStatus === 'cancelled') return false;
  if (task.status === 'completed' || task.status === 'cancelled' || task.done === true) return false;
  return task.dueNow === true || task.effectiveStatus === 'due';
}

function getActiveTasks(actorSnap) {
  const active = Array.isArray(actorSnap?.activeTasks) ? actorSnap.activeTasks : null;
  if (active) return active.filter((t) => t && typeof t === 'object');
  const schedule = Array.isArray(actorSnap?.scheduleTasks) ? actorSnap.scheduleTasks : [];
  return schedule.filter((t) => {
    if (!t || typeof t !== 'object') return false;
    const status = t.effectiveStatus || t.status || (t.done ? 'completed' : 'ready');
    return status !== 'completed' && status !== 'cancelled';
  });
}

function getTimelineEntries(actorSnap) {
  if (Array.isArray(actorSnap?.timeline) && actorSnap.timeline.length > 0) return actorSnap.timeline;
  if (Array.isArray(actorSnap?.lifeLog) && actorSnap.lifeLog.length > 0) return actorSnap.lifeLog;
  return [];
}

function makeInvitationBubble(actorSnap, actorId, speaker) {
  const inv = actorSnap?.invitation;
  if (!inv || inv.status !== 'open') return null;
  const inviteId = inv.id !== undefined && inv.id !== null ? String(inv.id).trim() : '';
  const invId = inviteId || 'open';
  const text = inv.interactionId === 'train_skill'
    ? '刚才那一段，我还想和你再练一次。现在有空吗？'
    : (inv.label ? `邀请你一起：${clampText(inv.label, 48)}` : '上回一起坐着很舒服。要不要再陪我一会儿？');
  const actions = [
    safeAction('talk', '回应邀请', { actorId, note: inv.label ? `关于「${inv.label}」的邀请` : '我想回应你的邀请。' }),
    safeAction('plan', '先忙别的', { actorId, action: 'auto' }),
  ];
  if (inviteId) {
    actions.push(
      safeAction('answerInvite', '接受', { actorId, inviteId, accept: true }),
      safeAction('answerInvite', '婉拒', { actorId, inviteId, accept: false }),
    );
  }
  return {
    id: `invitation:${invId}`,
    kind: 'invitation',
    tone: 'invite',
    speaker,
    text: clampText(text),
    sourceRef: inv.sourceRef || (inviteId ? `invite:${inviteId}` : 'invitation'),
    actions: actions.filter(Boolean),
  };
}

function makeTaskBubbles(actorSnap, actorId, speaker) {
  const tasks = getActiveTasks(actorSnap);
  const due = [];
  const upcoming = [];
  for (const t of tasks) {
    if (isTaskDue(t)) due.push(t);
    else upcoming.push(t);
  }
  due.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
  upcoming.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
  const out = [];
  for (const t of [...due, ...upcoming]) {
    const taskId = String(t.id || 'unknown');
    const title = clampText(t.title || '待办事项', 48);
    const isDue = isTaskDue(t);
    const statusText = isDue ? '当前待办' : (t.effectiveStatus === 'deferred' || t.status === 'deferred' ? '已延后' : '待安排');
    const actions = [
      safeAction('toggleTask', '标记完成', { actorId, taskId, done: true }),
      safeAction('deferTask', '稍后处理', { actorId, taskId }),
      safeAction('cancelTask', '取消日程', { actorId, taskId }),
    ].filter(Boolean);
    out.push({
      id: `task:${isDue ? '0_due' : '1_ready'}:${taskId}`,
      kind: 'task',
      tone: 'task',
      speaker,
      text: clampText(`${statusText}：${title}`),
      sourceRef: `task:${taskId}`,
      actions,
    });
  }
  return out;
}

function makeWaitingBubble(actorSnap, actorId, speaker, opts) {
  const waitText = String(
    opts?.waiting
    || actorSnap?.waiting
    || actorSnap?.localReason
    || (actorSnap?.bubble?.tone === 'wait' ? actorSnap.bubble.text : '')
    || '',
  ).trim();
  if (!waitText) return null;
  const actions = [
    safeAction('talk', '问问近况', { actorId, note: '现在情况怎么样？' }),
  ].filter(Boolean);
  if (actorSnap?.sceneId && actorSnap?.localScene) {
    actions.unshift(safeAction('localStep', '推进本地一步', { actorId, sceneId: actorSnap.sceneId }));
  }
  return {
    id: `waiting:${actorId}`,
    kind: 'waiting',
    tone: 'wait',
    speaker,
    text: clampText(waitText),
    sourceRef: 'waiting',
    actions,
  };
}

function makeActivityBubble(actorSnap, actorId, speaker) {
  const preview = actorSnap?.nextStepPreview;
  const rawActivity = typeof actorSnap?.activity === 'string' ? actorSnap.activity.trim() : '';
  const hasRealActivity = Boolean(rawActivity && rawActivity !== '自由活动');
  const latestActivity = getTimelineEntries(actorSnap).slice().reverse()
    .find((e) => e && e.text && e.kind !== 'memory' && e.kind !== 'private_note' && !e.private);
  if (!hasRealActivity && !preview?.activity && !latestActivity?.text) return null;
  const text = hasRealActivity
    ? `正在${clampText(rawActivity, 60)}${actorSnap?.reason && actorSnap.reason !== '还没有安排' ? `（${clampText(actorSnap.reason, 24)}）` : ''}`
    : (preview?.activity ? `下一步：${clampText(preview.activity, 60)}` : clampText(latestActivity.text, 80));
  const actions = [
    safeAction('soloStep', '推进独立生活', { actorId }),
    safeAction('talk', '聊聊当前事', { actorId, note: '最近在忙什么？' }),
  ].filter(Boolean);
  return {
    id: `activity:${actorId}`,
    kind: 'activity',
    tone: 'activity',
    speaker,
    text: clampText(text),
    sourceRef: preview?.sourceRef || latestActivity?.sourceRef || latestActivity?.id || `activity:${actorId}`,
    actions,
  };
}

function makeMemoryBubble(actorSnap, actorId, speaker) {
  const timeline = getTimelineEntries(actorSnap);
  const memEntry = timeline.slice().reverse().find((e) => e && e.kind === 'memory' && e.text && !e.private);
  const fallbackMem = Array.isArray(actorSnap?.memories)
    ? actorSnap.memories.slice().reverse().find((m) => m && m.text)
    : null;
  const text = memEntry?.text || fallbackMem?.text || '';
  if (!text) return null;
  const memId = String(memEntry?.id || (fallbackMem?.turn !== undefined ? `turn_${fallbackMem.turn}` : 'latest'));
  const actions = [
    safeAction('recordMemory', '补记一条手记', { actorId, text: `回想起：${clampText(text, 48)}` }),
    safeAction('talk', '提起这件事', { actorId, note: `你还记得「${clampText(text, 24)}」吗？` }),
  ].filter(Boolean);
  return {
    id: `memory:${memId}`,
    kind: 'memory',
    tone: 'activity',
    speaker,
    text: clampText(`记忆：${text}`),
    sourceRef: memEntry?.sourceRef || `memory:${memId}`,
    actions,
  };
}

function makeIdleBubble(actorSnap, actorId, speaker) {
  const rawText = actorSnap?.bubble?.text
    || (actorSnap?.location && actorSnap.location !== '尚未入场'
      ? `在${actorSnap.location}安静地待着。`
      : '还没入场，随时可以开始独立生活。');
  const actions = [
    safeAction('soloStep', '开始独立生活', { actorId }),
    safeAction('talk', '打个招呼', { actorId, note: '最近在忙什么？' }),
  ].filter(Boolean);
  return {
    id: `idle:${actorId}`,
    kind: 'idle',
    tone: 'idle',
    speaker,
    text: clampText(rawText),
    sourceRef: `idle:${actorId}`,
    actions,
  };
}

export function collectActorBubbles(actorSnap, opts = {}) {
  if (!actorSnap || typeof actorSnap !== 'object') return [];
  const rawMax = Number(opts?.maxBubbles);
  const maxBubbles = Number.isSafeInteger(rawMax) && rawMax >= 0 ? rawMax : 5;
  if (maxBubbles === 0) return [];
  const actorId = String(actorSnap.id || actorSnap.actorId || '');
  const speaker = String(actorSnap.name || actorSnap.bubble?.speaker || actorId || '角色');
  const candidates = [];
  const inv = makeInvitationBubble(actorSnap, actorId, speaker);
  if (inv) candidates.push(inv);
  candidates.push(...makeTaskBubbles(actorSnap, actorId, speaker));
  const wait = makeWaitingBubble(actorSnap, actorId, speaker, opts);
  if (wait) candidates.push(wait);
  const act = makeActivityBubble(actorSnap, actorId, speaker);
  if (act) candidates.push(act);
  const mem = makeMemoryBubble(actorSnap, actorId, speaker);
  if (mem) candidates.push(mem);
  if (!candidates.length) {
    candidates.push(makeIdleBubble(actorSnap, actorId, speaker));
  }
  candidates.sort((a, b) => {
    const rankDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (rankDiff !== 0) return rankDiff;
    return String(a.id).localeCompare(String(b.id));
  });
  return candidates.slice(0, maxBubbles);
}

export function buildTodayView(actorSnaps, opts = {}) {
  const list = Array.isArray(actorSnaps) ? actorSnaps.filter((a) => a && typeof a === 'object') : [];
  const slotLabels = opts?.slotLabels && typeof opts.slotLabels === 'object' ? opts.slotLabels : DEFAULT_SLOT_LABELS;
  const slotFn = typeof opts?.slotForLifeTick === 'function' ? opts.slotForLifeTick : defaultSlotForLifeTick;
  const fallbackSlot = opts?.lifeTick !== undefined ? slotFn(opts.lifeTick) : (list[0]?.currentSlot || slotFn(0));
  const slot = typeof opts?.slot === 'string' && opts.slot ? opts.slot : fallbackSlot;
  const slotLabel = String(slotLabels[slot] || DEFAULT_SLOT_LABELS[slot] || slot);
  let totalDueTasks = 0;
  let totalBubbles = 0;
  const entries = list.map((actor) => {
    const bubbles = Array.isArray(actor.bubbles) ? actor.bubbles : collectActorBubbles(actor, opts);
    const dueTasks = getActiveTasks(actor).filter(isTaskDue).length;
    totalDueTasks += dueTasks;
    totalBubbles += bubbles.length;
    return {
      actorId: String(actor.id || actor.actorId || ''),
      name: String(actor.name || actor.id || ''),
      activity: String(actor.activity || '自由活动'),
      bubbleCount: bubbles.length,
      topBubble: bubbles[0] || null,
      dueTasks,
    };
  });
  return {
    slot,
    slotLabel,
    entries,
    counts: {
      actors: entries.length,
      dueTasks: totalDueTasks,
      bubbles: totalBubbles,
    },
  };
}
