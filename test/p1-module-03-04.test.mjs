import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createActorCard } from '../src/core/entity_cards.mjs';
import { lifeAction, lifeSnapshot, searchLifeTimeline, slotForLifeTick, evaluateTaskLifecycle } from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createLifeController } from '../src/ui/routes/life_routes.mjs';
import { handleGallery } from '../src/ui/routes/gallery_routes.mjs';

function makeMockCtx() {
  const kv = new Map();
  const assets = {};
  const ctx = {
    getKv: (k) => kv.get(k),
    setKv: (k, v) => kv.set(k, v),
    transaction: (fn) => fn(),
    getAssetSlots: () => assets,
    portraitSlotFor: (id) => `actor_${id}`,
    diag: { record: () => {} },
    sendJson: (res, status, data) => {
      res._status = status;
      res._data = data;
      return data;
    },
    readBody: async (req) => req._body || {},
    writeAsset: (slot, meta) => { assets[slot] = meta; },
  };
  return { ctx, kv, assets };
}

function makeRes() {
  const headers = {};
  return {
    headers,
    setHeader: (k, v) => { headers[k] = v; },
    end: () => {},
  };
}

test('Module 03-04: independent OC life, >24 persistent searchable timeline, distinct ticks, editable tasks, decline invite', () => {
  let st = createEmptyStudioState();
  const rp = createRpWorldState();
  const oc = {
    ...createActorCard({ id: 'oc_alan', name: '阿岚', archetype: '花店店主' }),
    independent: true,
    linkedOcId: null,
    life: { branch: 'solo_branch', scheduleTasks: [], timeline: [], log: [] },
  };
  st = { ...st, actors: { ...st.actors, [oc.id]: oc } };

  // 1. Editable schedule task CRUD (add, unrelated task, edit, verify metadata & timeline)
  let r = lifeAction(st, { op: 'saveTask', actorId: oc.id, slot: 'morning', title: '修剪月季', action: 'work', note: '先浇水' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const task1Created = st.actors[oc.id].life.scheduleTasks[0];
  const taskId = task1Created.id;
  assert.equal(task1Created.title, '修剪月季');
  // Create-task default branch behavior remains unchanged (inherits actor.life.branch)
  assert.equal(task1Created.branch, 'solo_branch');

  r = lifeAction(st, { op: 'saveTask', actorId: oc.id, slot: 'afternoon', title: '核对账本', action: 'observe', note: '保留任务' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const task2Before = structuredClone(st.actors[oc.id].life.scheduleTasks[1]);
  assert.equal(task2Before.title, '核对账本');

  // Advance lifeTick before editing so timeline mark captures current distinct tick
  r = lifeAction(st, { op: 'soloStep', actorId: oc.id, branch: 'solo_branch', witness: 'self' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const editLifeTick = st.lifeTick;
  const editWorldTick = st.worldTick ?? st.tick ?? 0;
  assert.equal(editLifeTick, 1);

  const task1BeforeEdit = structuredClone(st.actors[oc.id].life.scheduleTasks[0]);
  const timelineBeforeEdit = st.actors[oc.id].life.timeline.length;

  // Edit task omitting note and branch -> keeps id, createdAtTick, done, note, branch
  r = lifeAction(st, { op: 'saveTask', actorId: oc.id, taskId, slot: 'dusk', title: '扎风车菊花束', action: 'train' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const task1AfterEdit = st.actors[oc.id].life.scheduleTasks[0];
  assert.equal(task1AfterEdit.id, task1BeforeEdit.id);
  assert.equal(task1AfterEdit.createdAtTick, task1BeforeEdit.createdAtTick);
  assert.equal(task1AfterEdit.done, task1BeforeEdit.done);
  assert.equal(task1AfterEdit.note, task1BeforeEdit.note);
  assert.equal(task1AfterEdit.branch, task1BeforeEdit.branch);
  assert.equal(task1AfterEdit.title, '扎风车菊花束');
  assert.equal(task1AfterEdit.slot, 'dusk');
  assert.equal(task1AfterEdit.action, 'train');
  assert.deepEqual(st.actors[oc.id].life.scheduleTasks[1], task2Before);

  // Creates exactly one timeline record for the edit with matching taskId and current ticks
  assert.equal(st.actors[oc.id].life.timeline.length, timelineBeforeEdit + 1);
  const editEntry = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(editEntry.kind, 'task');
  assert.equal(editEntry.taskId, taskId);
  assert.equal(editEntry.branch, task1BeforeEdit.branch);
  assert.equal(editEntry.lifeTick, editLifeTick);
  assert.equal(editEntry.worldTick, editWorldTick);
  assert.match(editEntry.text, /更新日程 · 扎风车菊花束（先浇水）/);

  // Explicit empty title is rejected without mutating state
  const stateBeforeReject = structuredClone(st);
  const badEdit = lifeAction(st, { op: 'saveTask', actorId: oc.id, taskId, slot: 'night', title: '   ', action: 'rest' }, { rp });
  assert.equal(badEdit.ok, false);
  assert.equal(badEdit.code, 'EMPTY_TASK_TITLE');
  assert.deepEqual(st, stateBeforeReject);

  // Regression: after actor.life.branch diverges (e.g. solo memory), omitted branch/note still preserve task metadata
  r = lifeAction(st, { op: 'recordMemory', actorId: oc.id, text: '分支漂移记忆', branch: 'diverged_branch', witness: 'self' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.branch, 'diverged_branch');
  const timelineBeforeDivergedEdit = st.actors[oc.id].life.timeline.length;
  r = lifeAction(st, { op: 'saveTask', actorId: oc.id, taskId, slot: 'night', title: '夜里修剪花枝', action: 'observe' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const task1AfterDivergedEdit = st.actors[oc.id].life.scheduleTasks[0];
  assert.equal(task1AfterDivergedEdit.id, task1BeforeEdit.id);
  assert.equal(task1AfterDivergedEdit.createdAtTick, task1BeforeEdit.createdAtTick);
  assert.equal(task1AfterDivergedEdit.done, task1BeforeEdit.done);
  assert.equal(task1AfterDivergedEdit.note, task1BeforeEdit.note);
  assert.equal(task1AfterDivergedEdit.branch, 'solo_branch');
  assert.equal(task1AfterDivergedEdit.title, '夜里修剪花枝');
  assert.equal(task1AfterDivergedEdit.slot, 'night');
  assert.equal(task1AfterDivergedEdit.action, 'observe');
  assert.equal(st.actors[oc.id].life.branch, 'diverged_branch');
  assert.deepEqual(st.actors[oc.id].life.scheduleTasks[1], task2Before);
  assert.equal(st.actors[oc.id].life.timeline.length, timelineBeforeDivergedEdit + 1);
  const divergedEditEntry = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(divergedEditEntry.taskId, taskId);
  assert.equal(divergedEditEntry.branch, 'solo_branch');
  assert.match(divergedEditEntry.text, /更新日程 · 夜里修剪花枝（先浇水）/);

  // Explicit note/branch edit updates those fields while keeping id/createdAtTick/done
  r = lifeAction(
    st,
    {
      op: 'saveTask',
      actorId: oc.id,
      taskId,
      slot: 'dusk',
      title: '扎风车菊花束',
      action: 'train',
      note: '新配色',
      branch: 'alt_edit_branch',
    },
    { rp },
  );
  assert.equal(r.ok, true);
  st = r.state;
  const task1AfterExplicit = st.actors[oc.id].life.scheduleTasks[0];
  assert.equal(task1AfterExplicit.id, task1BeforeEdit.id);
  assert.equal(task1AfterExplicit.createdAtTick, task1BeforeEdit.createdAtTick);
  assert.equal(task1AfterExplicit.done, task1BeforeEdit.done);
  assert.equal(task1AfterExplicit.note, '新配色');
  assert.equal(task1AfterExplicit.branch, 'alt_edit_branch');
  assert.equal(st.actors[oc.id].life.branch, 'alt_edit_branch');
  assert.deepEqual(st.actors[oc.id].life.scheduleTasks[1], task2Before);

  // Explicit empty note clears note while preserving omitted branch
  r = lifeAction(st, { op: 'saveTask', actorId: oc.id, taskId, slot: 'dusk', title: '扎风车菊花束', action: 'train', note: '' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const task1AfterClearNote = st.actors[oc.id].life.scheduleTasks[0];
  assert.equal(task1AfterClearNote.note, '');
  assert.equal(task1AfterClearNote.branch, 'alt_edit_branch');
  assert.deepEqual(st.actors[oc.id].life.scheduleTasks[1], task2Before);

  // Restore original branch on actor so subsequent steps continue on solo_branch
  st.actors[oc.id].life.branch = 'solo_branch';

  // 2. Distinct lifeTick vs worldTick: soloStep advances lifeTick without moving worldTick
  const worldTickBefore = st.worldTick ?? st.tick ?? 0;
  for (let i = 0; i < 27; i++) {
    r = lifeAction(st, { op: 'soloStep', actorId: oc.id, branch: 'solo_branch', witness: 'self' }, { rp });
    assert.equal(r.ok, true);
    st = r.state;
  }
  assert.equal(st.lifeTick, 28);
  assert.equal(st.worldTick, worldTickBefore);

  // 3. Persistent searchable timeline keeps >24 events (even though legacy short log caps at 24)
  assert.equal(st.actors[oc.id].life.log.length, 24);
  assert.ok(st.actors[oc.id].life.timeline.length > 28);

  // Add a branch-scoped & witness-scoped private memory
  r = lifeAction(st, {
    op: 'recordMemory',
    actorId: oc.id,
    text: '秘密约定：午夜在喷泉边听风',
    branch: 'alt_branch',
    witness: 'oc_friend',
    visibility: 'private',
    tags: ['secret'],
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  // Search works across older events (before the 24-log cutoff): initial saveTask + the soloStep that ran it
  const earlyHits = searchLifeTimeline(st.actors[oc.id], '修剪月季', { viewer: 'self' });
  assert.equal(earlyHits.length, 2);
  assert.ok(earlyHits.every((e) => e.branch === 'solo_branch'));
  assert.equal(earlyHits.filter((e) => e.kind === 'task').length, 1);

  // Witness scoping hides private memory from unrelated viewer
  const outsiderHits = searchLifeTimeline(st.actors[oc.id], '秘密约定', { viewer: 'stranger' });
  assert.equal(outsiderHits.length, 0);
  const witnessHits = searchLifeTimeline(st.actors[oc.id], '秘密约定', { viewer: 'oc_friend', branch: 'alt_branch' });
  assert.equal(witnessHits.length, 1);

  // 4. Toggle & delete task
  r = lifeAction(st, { op: 'toggleTask', actorId: oc.id, taskId, done: true }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.scheduleTasks[0].done, true);

  r = lifeAction(st, { op: 'deleteTask', actorId: oc.id, taskId }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.scheduleTasks.length, 1);
  // task2 ('afternoon') was executed and completed deterministically at lifeTick 2 during the 27 soloStep calls above
  const task2After = st.actors[oc.id].life.scheduleTasks[0];
  assert.equal(task2After.id, task2Before.id);
  assert.equal(task2After.slot, task2Before.slot);
  assert.equal(task2After.title, task2Before.title);
  assert.equal(task2After.action, task2Before.action);
  assert.equal(task2After.note, task2Before.note);
  assert.equal(task2After.branch, task2Before.branch);
  assert.equal(task2After.createdAtTick, task2Before.createdAtTick);
  assert.equal(task2After.status, 'completed');
  assert.equal(task2After.done, true);
  assert.equal(task2After.completedAtTick, 2);
  assert.equal(task2After.executedAtTick, 2);

  // 5. Decline an open invitation cleanly
  st.actors[oc.id].life.invitation = { id: 'inv_1', label: '安静陪坐', interactionId: 'tend_quiet', status: 'open' };
  r = lifeAction(st, { op: 'answerInvite', actorId: oc.id, inviteId: 'inv_1', accept: false }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.invitation.status, 'declined');
  assert.ok(st.actors[oc.id].life.timeline.some((e) => e.text.includes('婉拒')));

  // 6. Snapshot exposes active bubble, optional links, identity/branch/witness scopes & fallback mode
  const snap = lifeSnapshot(st, rp, null, { worldDisabled: true, storyDisabled: true });
  const viewActor = snap.actors.find((a) => a.id === oc.id);
  assert.equal(snap.fallbackMode, 'standalone_life');
  assert.equal(snap.providers.world, 'disabled');
  assert.equal(snap.providers.story, 'disabled');
  assert.equal(viewActor.optionalLinks.stage, null);
  assert.equal(viewActor.optionalLinks.story, null);
  assert.ok(viewActor.optionalLinks.gallery.includes(oc.id));
  assert.ok(viewActor.timelineTotal > 28);
  assert.ok(viewActor.bubble?.text);
});

test('Module 03-04 routes: create independent OC, disable world/story providers, search timeline, restart restore', async () => {
  const { ctx, kv } = makeMockCtx();
  kv.set('rp_mainline_state', createRpWorldState());
  kv.set('unified_studio_state', createEmptyStudioState());

  // Create independent OC via /api/gallery with no RPG/world setup required
  const resCreate = makeRes();
  await handleGallery({
    method: 'POST',
    request: { _body: { op: 'create', name: '林汐', role: '画师', preset: 'windblume' } },
    response: resCreate,
    ctx,
  });
  assert.equal(resCreate._status, 200);
  const createdId = resCreate._data.createdId;
  assert.ok(createdId);

  const life = createLifeController(ctx);

  // Disable world & story providers
  const resProv = makeRes();
  await life.handle('POST', { url: '/api/life', _body: { op: 'setProviders', worldDisabled: true, storyDisabled: true } }, resProv);
  assert.equal(resProv._status, 200);
  assert.equal(resProv._data.fallbackMode, 'standalone_life');

  // Step 26 independent life ticks
  for (let i = 0; i < 26; i++) {
    const resStep = makeRes();
    await life.handle('POST', { url: '/api/life', _body: { op: 'soloStep', actorId: createdId } }, resStep);
    assert.equal(resStep._status, 200);
  }

  // Record a unique memory and search via query param
  const resMem = makeRes();
  await life.handle('POST', { url: '/api/life', _body: { op: 'recordMemory', actorId: createdId, text: '在画室调制群青颜料' } }, resMem);
  assert.equal(resMem._status, 200);

  // Simulate restart by creating a fresh life controller reading the same persisted KV store
  const lifeAfterRestart = createLifeController(ctx);
  const resSearch = makeRes();
  await lifeAfterRestart.handle('GET', { url: `/api/life?actorId=${createdId}&q=群青` }, resSearch);
  assert.equal(resSearch._status, 200);
  assert.equal(resSearch._data.fallbackMode, 'standalone_life');
  assert.equal(resSearch._data.lifeTick, 26);
  assert.equal(resSearch._data.worldTick, 0);
  assert.equal(resSearch._data.timelineResults.length, 1);
  assert.match(resSearch._data.timelineResults[0].text, /群青颜料/);
  const actorAfter = resSearch._data.actors.find((a) => a.id === createdId);
  assert.ok(actorAfter.timelineTotal >= 27);
  life.stop();
  lifeAfterRestart.stop();
});

test(
  'Module 03-04 routes: inline saveTask edit preserves metadata, records one timeline entry, '
  + 'leaves unrelated task untouched, and persists across restart',
  async () => {
  const { ctx, kv } = makeMockCtx();
  kv.set('rp_mainline_state', createRpWorldState());
  kv.set('unified_studio_state', createEmptyStudioState());

  const resCreate = makeRes();
  await handleGallery({
    method: 'POST',
    request: { _body: { op: 'create', name: '澄音', role: '琴师', preset: 'windblume' } },
    response: resCreate,
    ctx,
  });
  assert.equal(resCreate._status, 200);
  const createdId = resCreate._data.createdId;
  assert.ok(createdId);

  const life = createLifeController(ctx);

  // Add primary task with note and branch, plus an unrelated second task
  const resAdd1 = makeRes();
  await life.handle('POST', {
    url: '/api/life',
    _body: { op: 'saveTask', actorId: createdId, slot: 'morning', title: '调音检查', action: 'work', note: '先调低音弦', branch: 'windblume' },
  }, resAdd1);
  assert.equal(resAdd1._status, 200);

  const resAdd2 = makeRes();
  await life.handle('POST', {
    url: '/api/life',
    _body: { op: 'saveTask', actorId: createdId, slot: 'night', title: '整理曲谱', action: 'observe', note: '不动任务', branch: 'windblume' },
  }, resAdd2);
  assert.equal(resAdd2._status, 200);

  // Advance lifeTick twice and switch actor.life.branch via solo memory so omitted branch would have drifted before the fix
  for (let i = 0; i < 2; i++) {
    const resStep = makeRes();
    await life.handle('POST', { url: '/api/life', _body: { op: 'soloStep', actorId: createdId } }, resStep);
    assert.equal(resStep._status, 200);
  }
  const resBranchDrift = makeRes();
  await life.handle('POST', {
    url: '/api/life',
    _body: { op: 'recordMemory', actorId: createdId, text: '独处分支记忆', branch: 'solo_branch', witness: 'self' },
  }, resBranchDrift);
  assert.equal(resBranchDrift._status, 200);

  const resBefore = makeRes();
  await life.handle('GET', { url: '/api/life' }, resBefore);
  assert.equal(resBefore._status, 200);
  const actorBefore = resBefore._data.actors.find((a) => a.id === createdId);
  assert.equal(actorBefore.branch, 'solo_branch');
  const task1Before = structuredClone(actorBefore.scheduleTasks[0]);
  const task2Before = structuredClone(actorBefore.scheduleTasks[1]);
  assert.equal(task1Before.branch, 'windblume');
  assert.equal(task1Before.note, '先调低音弦');
  const timelineCountBefore = actorBefore.timeline.length;
  const revBefore = kv.get('unified_studio_state').studioRev;
  const editLifeTick = resBefore._data.lifeTick;
  const editWorldTick = resBefore._data.worldTick;
  assert.equal(editLifeTick, 2);
  assert.equal(editWorldTick, 0);

  // Simulate UI cancel: no write call is dispatched -> API state revision, tasks, and timeline remain unchanged
  const resAfterCancel = makeRes();
  await life.handle('GET', { url: '/api/life' }, resAfterCancel);
  assert.equal(resAfterCancel._status, 200);
  assert.equal(kv.get('unified_studio_state').studioRev, revBefore);
  assert.deepEqual(resAfterCancel._data.actors.find((a) => a.id === createdId).scheduleTasks, [task1Before, task2Before]);
  assert.equal(resAfterCancel._data.actors.find((a) => a.id === createdId).timeline.length, timelineCountBefore);

  // Edit task1 via /api/life omitting BOTH branch and note (partial edit must preserve existing task.branch and task.note)
  const resEdit = makeRes();
  await life.handle('POST', {
    url: '/api/life',
    _body: { op: 'saveTask', actorId: createdId, taskId: task1Before.id, slot: 'dusk', title: '傍晚试奏新曲', action: 'train' },
  }, resEdit);
  assert.equal(resEdit._status, 200);
  assert.equal(kv.get('unified_studio_state').studioRev, revBefore + 1);

  // Restart controller and verify persistence of edited task, preserved fields, unrelated task, and single timeline mark
  life.stop();
  const lifeAfterRestart = createLifeController(ctx);
  const resAfter = makeRes();
  await lifeAfterRestart.handle('GET', { url: `/api/life?actorId=${createdId}&q=${encodeURIComponent('傍晚试奏新曲')}` }, resAfter);
  assert.equal(resAfter._status, 200);
  const actorAfter = resAfter._data.actors.find((a) => a.id === createdId);
  assert.equal(actorAfter.branch, 'solo_branch');
  assert.equal(actorAfter.scheduleTasks.length, 2);
  const task1After = actorAfter.scheduleTasks.find((t) => t.id === task1Before.id);
  const task2After = actorAfter.scheduleTasks.find((t) => t.id === task2Before.id);
  assert.ok(task1After);
  assert.equal(task1After.id, task1Before.id);
  assert.equal(task1After.createdAtTick, task1Before.createdAtTick);
  assert.equal(task1After.done, task1Before.done);
  assert.equal(task1After.note, '先调低音弦');
  assert.equal(task1After.branch, 'windblume');
  assert.equal(task1After.slot, 'dusk');
  assert.equal(task1After.title, '傍晚试奏新曲');
  assert.equal(task1After.action, 'train');
  assert.deepEqual(task2After, task2Before);

  assert.equal(actorAfter.timeline.length, timelineCountBefore + 1);
  assert.equal(resAfter._data.timelineResults.length, 1);
  const editMark = resAfter._data.timelineResults[0];
  assert.equal(editMark.kind, 'task');
  assert.equal(editMark.taskId, task1Before.id);
  assert.equal(editMark.branch, 'windblume');
  assert.equal(editMark.lifeTick, editLifeTick);
  assert.equal(editMark.worldTick, editWorldTick);
  assert.match(editMark.text, /更新日程 · 傍晚试奏新曲（先调低音弦）/);

  lifeAfterRestart.stop();
});

test(
  'Module 03-04 lifecycle: deterministic due-now slot eligibility, defer/cancel/reopen transitions, '
  + 'active vs history, legacy compatibility, and restart persistence',
  async () => {
  // Deterministic 4-slot cycle: step 0/1 -> morning, 2 -> afternoon, 3 -> dusk, 4 -> night, 5 -> morning
  assert.equal(slotForLifeTick(0), 'morning');
  assert.equal(slotForLifeTick(1), 'morning');
  assert.equal(slotForLifeTick(2), 'afternoon');
  assert.equal(slotForLifeTick(3), 'dusk');
  assert.equal(slotForLifeTick(4), 'night');
  assert.equal(slotForLifeTick(5), 'morning');

  assert.equal(evaluateTaskLifecycle({ slot: 'night', status: 'ready', done: false }, 1).eligible, false);
  assert.equal(evaluateTaskLifecycle({ slot: 'night', status: 'ready', done: false }, 1).status, 'ready');
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'ready', done: false }, 1).eligible, true);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'ready', done: false }, 1).status, 'due');
  assert.equal(evaluateTaskLifecycle({ slot: 'any', status: 'ready', done: false }, 3).eligible, true);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'deferred', done: false, deferredUntilTick: 4 }, 1).eligible, false);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'deferred', done: false, deferredUntilTick: 4 }, 4).eligible, true);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'deferred', done: false, deferredUntilTick: null }, 10).eligible, false);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'cancelled', done: false }, 1).eligible, false);
  assert.equal(evaluateTaskLifecycle({ slot: 'morning', status: 'completed', done: true }, 1).eligible, false);

  // Core state tests including legacy task without `status` field
  let st = createEmptyStudioState();
  const rp = { ...createRpWorldState(), worldDisabled: true, storyDisabled: true };
  const oc = {
    ...createActorCard({ id: 'oc_lifecycle', name: '青禾', archetype: '独立花匠' }),
    independent: true,
    linkedOcId: null,
    life: {
      branch: 'garden_branch',
      witness: 'witness_self',
      scheduleTasks: [
        // Legacy task format: no status/updatedAtTick/cancelledAtTick/deferredUntilTick/executedAtTick
        {
          id: 'legacy_done',
          slot: 'morning',
          title: '旧已完成任务',
          action: 'work',
          note: '旧档',
          done: true,
          branch: 'garden_branch',
          createdAtTick: 0,
          completedAtTick: 0,
        },
        {
          id: 'legacy_open',
          slot: 'afternoon',
          title: '旧待办任务',
          action: 'observe',
          note: '旧档待办',
          done: false,
          branch: 'garden_branch',
          createdAtTick: 0,
          completedAtTick: null,
        },
      ],
      timeline: [],
      log: [],
    },
  };
  st = { ...st, actors: { ...st.actors, [oc.id]: oc } };

  // Snapshot separates activeTasks vs historyTasks and enriches effectiveStatus
  let snap = lifeSnapshot(st, rp, null, { worldDisabled: true, storyDisabled: true });
  let snapActor = snap.actors.find((a) => a.id === oc.id);
  assert.equal(snap.currentSlot, 'morning');
  assert.equal(snapActor.activeTasks.length, 1);
  assert.equal(snapActor.activeTasks[0].id, 'legacy_open');
  assert.equal(snapActor.activeTasks[0].effectiveStatus, 'ready');
  assert.equal(snapActor.historyTasks.length, 1);
  assert.equal(snapActor.historyTasks[0].id, 'legacy_done');
  assert.equal(snapActor.historyTasks[0].effectiveStatus, 'completed');

  // Add a morning task (due at step 1), a morning task to defer, and an any-slot task to cancel
  let r = lifeAction(
    st,
    {
      op: 'saveTask',
      actorId: oc.id,
      slot: 'morning',
      title: '修剪晨露花枝',
      action: 'work',
      note: '清晨必做',
      witness: 'w_1',
    },
    { rp },
  );
  assert.equal(r.ok, true);
  st = r.state;
  const deferTaskId = st.actors[oc.id].life.scheduleTasks.at(-1).id;

  r = lifeAction(st, { op: 'saveTask', actorId: oc.id, slot: 'any', title: '取消的杂务', action: 'work', note: '不再执行', witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const cancelTaskId = st.actors[oc.id].life.scheduleTasks.at(-1).id;

  r = lifeAction(
    st,
    {
      op: 'saveTask',
      actorId: oc.id,
      slot: 'morning',
      title: '晨间浇水',
      action: 'train',
      note: '当前到期',
      witness: 'w_1',
    },
    { rp },
  );
  assert.equal(r.ok, true);
  st = r.state;
  const dueTaskId = st.actors[oc.id].life.scheduleTasks.at(-1).id;

  // Defer task to tick 4 -> appends exactly 1 timeline event with stable taskId/branch/witness/ticks
  let tlBefore = st.actors[oc.id].life.timeline.length;
  r = lifeAction(st, { op: 'deferTask', actorId: oc.id, taskId: deferTaskId, deferredUntilTick: 4, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.length, tlBefore + 1);
  const deferEvt = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(deferEvt.kind, 'task');
  assert.equal(deferEvt.taskId, deferTaskId);
  assert.equal(deferEvt.branch, 'garden_branch');
  assert.equal(deferEvt.witness, 'w_1');
  assert.equal(deferEvt.lifeTick, 0);
  assert.equal(deferEvt.worldTick, 0);
  assert.match(deferEvt.text, /延后日程 · 修剪晨露花枝/);

  // Cancel task -> appends exactly 1 timeline event and moves it out of activeTasks
  tlBefore = st.actors[oc.id].life.timeline.length;
  r = lifeAction(st, { op: 'cancelTask', actorId: oc.id, taskId: cancelTaskId, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.length, tlBefore + 1);
  const cancelEvt = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(cancelEvt.kind, 'task');
  assert.equal(cancelEvt.taskId, cancelTaskId);
  assert.equal(cancelEvt.branch, 'garden_branch');
  assert.equal(cancelEvt.witness, 'w_1');
  assert.match(cancelEvt.text, /取消日程 · 取消的杂务/);

  // soloStep #1 (lifeTick=1, morning): skips deferred & cancelled & afternoon; executes ONLY dueTaskId
  tlBefore = st.actors[oc.id].life.timeline.length;
  r = lifeAction(st, { op: 'soloStep', actorId: oc.id, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.lifeTick, 1);
  assert.equal(st.actors[oc.id].life.timeline.length, tlBefore + 1);
  const execEvt1 = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(execEvt1.taskId, dueTaskId);
  assert.equal(execEvt1.branch, 'garden_branch');
  assert.equal(execEvt1.witness, 'w_1');
  assert.equal(execEvt1.lifeTick, 1);
  assert.equal(execEvt1.worldTick, 0);
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === dueTaskId).status, 'completed');
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === deferTaskId).status, 'deferred');
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === cancelTaskId).status, 'cancelled');
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === 'legacy_open').status, 'ready');

  // Verify completed & cancelled moved to historyTasks while activeTasks keeps legacy_open + deferred
  snap = lifeSnapshot(st, rp, null, { worldDisabled: true, storyDisabled: true });
  snapActor = snap.actors.find((a) => a.id === oc.id);
  assert.deepEqual(snapActor.activeTasks.map((t) => t.id).sort(), [deferTaskId, 'legacy_open'].sort());
  assert.deepEqual(snapActor.historyTasks.map((t) => t.id).sort(), [cancelTaskId, dueTaskId, 'legacy_done'].sort());

  // soloStep #2 (lifeTick=2, afternoon): executes legacy_open only
  r = lifeAction(st, { op: 'soloStep', actorId: oc.id, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).taskId, 'legacy_open');
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === 'legacy_open').status, 'completed');

  // soloStep #3 (lifeTick=3, dusk): deferred task (due at 4) & cancelled task do NOT execute
  r = lifeAction(st, { op: 'soloStep', actorId: oc.id, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).taskId, null);
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === deferTaskId).status, 'deferred');

  // soloStep #4 (lifeTick=4, night): deferred task reaches deferredUntilTick=4 and executes now
  r = lifeAction(st, { op: 'soloStep', actorId: oc.id, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).taskId, deferTaskId);
  assert.equal(st.actors[oc.id].life.scheduleTasks.find((t) => t.id === deferTaskId).status, 'completed');

  // Reopen cancelled task -> appends 1 timeline event and moves back to activeTasks
  tlBefore = st.actors[oc.id].life.timeline.length;
  r = lifeAction(st, { op: 'reopenTask', actorId: oc.id, taskId: cancelTaskId, witness: 'w_1' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.length, tlBefore + 1);
  const reopenEvt = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(reopenEvt.kind, 'task');
  assert.equal(reopenEvt.taskId, cancelTaskId);
  assert.equal(reopenEvt.branch, 'garden_branch');
  assert.equal(reopenEvt.witness, 'w_1');
  assert.equal(reopenEvt.lifeTick, 4);
  assert.equal(reopenEvt.worldTick, 0);
  assert.match(reopenEvt.text, /重新开启日程 · 取消的杂务/);

  snap = lifeSnapshot(st, rp, null, { worldDisabled: true, storyDisabled: true });
  snapActor = snap.actors.find((a) => a.id === oc.id);
  assert.deepEqual(snapActor.activeTasks.map((t) => t.id), [cancelTaskId]);
  assert.equal(snapActor.activeTasks[0].effectiveStatus, 'due');

  // Verify API routes + restart preserve deferTask/cancelTask/reopenTask state with providers disabled
  const { ctx, kv } = makeMockCtx();
  kv.set('rp_mainline_state', createRpWorldState());
  kv.set('unified_studio_state', createEmptyStudioState());
  const life = createLifeController(ctx);

  const resCreate = makeRes();
  await handleGallery({
    method: 'POST',
    request: { _body: { op: 'create', name: '小舟', role: '守夜人', preset: 'windblume', projectId: 'default' } },
    response: resCreate,
    ctx,
  });
  assert.equal(resCreate._status, 200);
  const cid = resCreate._data.createdId;

  const resOff = makeRes();
  await life.handle('POST', { url: '/api/life', _body: { op: 'setProviders', worldDisabled: true, storyDisabled: true } }, resOff);
  assert.equal(resOff._status, 200);

  const resTask = makeRes();
  await life.handle(
    'POST',
    {
      url: '/api/life',
      _body: { op: 'saveTask', actorId: cid, slot: 'morning', title: '点亮风车灯', action: 'work', witness: 'self' },
    },
    resTask,
  );
  assert.equal(resTask._status, 200);
  const resSnap1 = makeRes();
  await life.handle('GET', { url: '/api/life' }, resSnap1);
  const tId = resSnap1._data.actors.find((a) => a.id === cid).scheduleTasks[0].id;

  const resDefer = makeRes();
  await life.handle(
    'POST',
    {
      url: '/api/life',
      _body: { op: 'deferTask', actorId: cid, taskId: tId, deferredUntilTick: null, witness: 'self' },
    },
    resDefer,
  );
  assert.equal(resDefer._status, 200);

  // Indefinite defer must not execute on soloStep
  const resStep = makeRes();
  await life.handle('POST', { url: '/api/life', _body: { op: 'soloStep', actorId: cid } }, resStep);
  assert.equal(resStep._status, 200);

  life.stop();
  const life2 = createLifeController(ctx);
  const resAfter = makeRes();
  await life2.handle('GET', { url: '/api/life' }, resAfter);
  assert.equal(resAfter._status, 200);
  assert.equal(resAfter._data.fallbackMode, 'standalone_life');
  const actorAfter = resAfter._data.actors.find((a) => a.id === cid);
  const tAfter = actorAfter.scheduleTasks.find((t) => t.id === tId);
  assert.equal(tAfter.status, 'deferred');
  assert.equal(tAfter.effectiveStatus, 'deferred');
  assert.equal(tAfter.dueNow, false);
  assert.equal(tAfter.eligible, false);
  assert.equal(actorAfter.activeTasks.length, 1);
  assert.equal(actorAfter.historyTasks.length, 0);
  assert.equal(actorAfter.timeline.at(-1).taskId, null);
  life2.stop();
});
