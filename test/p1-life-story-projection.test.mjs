import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  createStoryProcessState,
  ensureStoryWorkbenchState,
  storyProcessRevision,
  lifeEventSourceRev,
  projectLifeEventCandidates,
  buildAdoptLifeEventPatch,
  verifyLifeEventSourceCurrent,
  compileDirectorDraftFromStory,
  planStoryEdit,
  applyStoryPlan,
} from '../src/core/story_process.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createKvPartsStore, readKvJsonForAnyKey } from '../src/infrastructure/kv_parts_store.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-life-story-proj-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const dataPath = path.join(dir, 'user_data.json');
  const configPath = path.join(dir, 'app_config.json');
  const assetsDir = path.join(dir, 'assets');
  return { dir, dbPath, dataPath, configPath, assetsDir };
}

function makeServer(env) {
  return createMondstadtRpgServer({
    dbPath: env.dbPath,
    dataPath: env.dataPath,
    configPath: env.configPath,
    assetsDir: env.assetsDir,
  });
}

async function reqJson(baseUrl, urlPath, method = 'GET', body = undefined) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, data: await res.json() };
}

function makeUnitStudio({
  preset = 'windblume',
  actorId = 'act_lyre',
  actorName = '琴声旅人',
  linkedOcId = 'oc_lyre_01',
  branch = 'windblume',
  timeline = [],
  otherActors = {},
  gameletEvents = [],
  scenes = null,
} = {}) {
  const base = createEmptyStudioState();
  const card = {
    ...createActorCard({ id: actorId, name: actorName, archetype: '吟游旅人' }),
    linkedOcId,
    lifePreset: preset,
    life: {
      branch,
      witness: linkedOcId,
      scheduleTasks: [],
      timeline,
      log: [],
      plan: 'auto',
    },
  };
  const defaultScenes = scenes || {
    sc_pub: {
      ...createSceneCard({ id: 'sc_pub', name: '风花广场', visibility: 'public' }),
      lifePreset: preset,
      occupants: [actorId],
      traces: [{ id: 'tr_pub_1', kind: 'activity_outcome', text: '公开活动余韵' }],
    },
  };
  return {
    ...base,
    preset,
    actors: { [actorId]: card, ...otherActors },
    scenes: defaultScenes,
    gameletEvents,
  };
}

// ============================================================================
// 1. Unit tests on src/core/story_process.mjs
// ============================================================================

test('unit: lifeEventSourceRev is deterministic and changes on text/branch/visibility/tick mutations', () => {
  const base = {
    id: 'ev_1',
    text: '在广场聆听旧民谣',
    kind: 'memory',
    tick: 5,
    lifeTick: 5,
    worldTick: 5,
    branch: 'windblume',
    visibility: 'public',
    witness: 'self',
    sceneId: 'sc_pub',
    sceneName: '风花广场',
  };
  const revBase = lifeEventSourceRev(base, 'act_1');
  const revRepeat = lifeEventSourceRev({ ...base }, 'act_1');
  assert.equal(revBase, revRepeat, 'same input must yield identical sourceRev');
  assert.match(revBase, /^le_[0-9a-f]{12}$/);

  assert.notEqual(lifeEventSourceRev({ ...base, text: '在广场修改了旧民谣' }, 'act_1'), revBase, 'text change must alter sourceRev');
  assert.notEqual(lifeEventSourceRev({ ...base, branch: 'alt_branch' }, 'act_1'), revBase, 'branch change must alter sourceRev');
  assert.notEqual(lifeEventSourceRev({ ...base, visibility: 'private' }, 'act_1'), revBase, 'visibility change must alter sourceRev');
  assert.notEqual(
    lifeEventSourceRev({ ...base, tick: 6, lifeTick: 6, worldTick: 6 }, 'act_1'),
    revBase,
    'tick change must alter sourceRev',
  );
  assert.notEqual(lifeEventSourceRev(base, 'act_2'), revBase, 'actorId change must alter sourceRev');
});

test('unit: projectLifeEventCandidates requires explicit actorId or unique actorBinding; rejects display name match', () => {
  const studio = makeUnitStudio({
    actorId: 'act_lyre',
    actorName: '独特的展示名',
    linkedOcId: 'oc_unique_bind',
    timeline: [
      { id: 'ev_pub_1', tick: 3, text: '公开记事', branch: 'windblume', visibility: 'public' },
    ],
  });
  const storyState = ensureStoryWorkbenchState(createStoryProcessState('windblume'));

  // Passing display name returns []
  assert.deepEqual(
    projectLifeEventCandidates(studio, { observer: 'author', actorId: '独特的展示名', preset: 'windblume', storyState }),
    [],
  );

  // Passing explicit actorId succeeds
  const byActorId = projectLifeEventCandidates(studio, { observer: 'author', actorId: 'act_lyre', preset: 'windblume', storyState });
  assert.equal(byActorId.length, 1);
  assert.equal(byActorId[0].actorId, 'act_lyre');
  assert.equal(byActorId[0].linkedOcId, 'oc_unique_bind');

  // Passing unique linkedOcId (actorBinding) succeeds
  const byBinding = projectLifeEventCandidates(studio, { observer: 'author', actorId: 'oc_unique_bind', preset: 'windblume', storyState });
  assert.equal(byBinding.length, 1);
  assert.equal(byBinding[0].actorId, 'act_lyre');

  // Duplicate actorBinding across two actors is ambiguous and must return []
  const dupStudio = makeUnitStudio({
    actorId: 'act_lyre',
    actorName: '旅人A',
    linkedOcId: 'shared_oc',
    timeline: [{ id: 'ev_pub_1', tick: 3, text: '公开记事', branch: 'windblume', visibility: 'public' }],
    otherActors: {
      act_other: {
        ...createActorCard({ id: 'act_other', name: '旅人B', archetype: '诗人' }),
        linkedOcId: 'shared_oc',
        lifePreset: 'windblume',
        life: {
          branch: 'windblume',
          timeline: [{ id: 'ev_o1', tick: 1, text: '另一人记事', branch: 'windblume', visibility: 'public' }],
          log: [],
        },
      },
    },
  });
  assert.deepEqual(
    projectLifeEventCandidates(dupStudio, { observer: 'author', actorId: 'shared_oc', preset: 'windblume', storyState }),
    [],
  );
  // Missing actorId returns []
  assert.deepEqual(
    projectLifeEventCandidates(studio, { observer: 'author', actorId: '', preset: 'windblume', storyState }),
    [],
  );
});

test('unit: projectLifeEventCandidates filters strictly to public events for selected actor and branch (author and player)', () => {
  const studio = makeUnitStudio({
    actorId: 'act_main',
    actorName: '主角色',
    linkedOcId: 'oc_main',
    branch: 'windblume',
    timeline: [
      { id: 'ev_public', tick: 10, text: '公开事件：广场点灯', branch: 'windblume', visibility: 'public' },
      { id: 'ev_private', tick: 11, text: '私密事件：绝不可投影', branch: 'windblume', visibility: 'private' },
      { id: 'ev_secret', tick: 12, text: '机密事件：secret', branch: 'windblume', secret: true },
      { id: 'ev_witness', tick: 13, text: '目击者限定事件：witness', branch: 'windblume', visibility: 'witness' },
      { id: 'ev_hidden_flag', tick: 14, text: '隐藏标记事件：hidden', branch: 'windblume', hidden: true },
      { id: 'ev_visible_false', tick: 15, text: '不可见事件：visible false', branch: 'windblume', visible: false },
      { id: 'ev_other_branch', tick: 16, text: '他分支事件：不可出现', branch: 'branch_alt', visibility: 'public' },
    ],
    otherActors: {
      act_neighbor: {
        ...createActorCard({ id: 'act_neighbor', name: '邻居', archetype: '市民' }),
        linkedOcId: 'oc_neighbor',
        lifePreset: 'windblume',
        life: {
          branch: 'windblume',
          timeline: [{ id: 'ev_neighbor_pub', tick: 20, text: '非目标角色的公开事件', branch: 'windblume', visibility: 'public' }],
          log: [],
        },
      },
    },
  });
  const storyState = ensureStoryWorkbenchState(createStoryProcessState('windblume'));

  const authorCands = projectLifeEventCandidates(studio, { observer: 'author', actorId: 'act_main', preset: 'windblume', storyState });
  assert.deepEqual(authorCands.map((c) => c.eventId), ['ev_public']);
  assert.equal(authorCands[0].adoptable, true);
  assert.equal(authorCands[0].visibility, 'public');

  const playerCands = projectLifeEventCandidates(studio, { observer: 'player', actorId: 'act_main', preset: 'windblume', storyState });
  assert.deepEqual(playerCands.map((c) => c.eventId), ['ev_public']);
  assert.equal(playerCands[0].adoptable, false);
});

test('unit: handles >600 timeline entries cleanly (bounded <= 40, newest first, does not copy timeline into story state)', () => {
  const bigTimeline = Array.from({ length: 650 }, (_, i) => ({
    id: `ev_bulk_${i}`,
    tick: i,
    lifeTick: i,
    worldTick: i,
    text: `公开记录 #${i}`,
    branch: 'windblume',
    visibility: 'public',
  }));
  const studio = makeUnitStudio({ timeline: bigTimeline });
  const storyState = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  const beforeKeys = Object.keys(storyState);

  const cands = projectLifeEventCandidates(studio, { observer: 'author', actorId: 'act_lyre', preset: 'windblume', storyState });
  assert.equal(cands.length, 40, 'default candidate projection cap must be <= 40');
  assert.equal(cands[0].eventId, 'ev_bulk_649', 'must be newest first');
  assert.equal(cands[39].eventId, 'ev_bulk_610');
  assert.deepEqual(Object.keys(storyState), beforeKeys);
  assert.equal(storyState.timeline, undefined);
  assert.equal(storyState.timelineArchive, undefined);
});

test('unit: preserves existing activityCandidates unchanged alongside lifeCandidates', async () => {
  const studio = makeUnitStudio({
    actorId: 'act_lyre',
    timeline: [{ id: 'ev_life_1', tick: 2, text: '生活事件', branch: 'windblume', visibility: 'public' }],
    gameletEvents: [{
      id: 'evt_act_keep',
      version: 1,
      kind: 'activity_result',
      actorId: 'act_lyre',
      sceneId: 'sc_pub',
      traceId: 'tr_pub_1',
      preset: 'windblume',
      tick: 4,
      title: '风花合影',
      summary: '风花合影完成',
      publicText: '公开活动结果：风花合影完成。',
      visibility: 'public',
    }],
  });
  const storyState = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  const lifeCands = projectLifeEventCandidates(studio, { observer: 'author', actorId: 'act_lyre', preset: 'windblume', storyState });
  assert.equal(lifeCands.length, 1);

  const { resolveStoryWorkbench } = await import('../src/core/story_process.mjs');
  const resolved = resolveStoryWorkbench(storyState, {
    observer: 'author',
    actorId: 'act_lyre',
    studioState: studio,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.activityCandidates.length, 1);
  assert.equal(resolved.activityCandidates[0].eventId, 'evt_act_keep');
  assert.equal(resolved.lifeCandidates.length, 1);
  assert.equal(resolved.lifeCandidates[0].eventId, 'ev_life_1');
});

test('unit: buildAdoptLifeEventPatch rejects non-public, branch mismatch, and duplicate adoption (exact and same actorId+eventId)', () => {
  const validCand = {
    actorId: 'act_lyre',
    cardId: 'act_lyre',
    linkedOcId: 'oc_lyre_01',
    eventId: 'ev_1',
    sourceRev: 'le_111111111111',
    kind: 'memory',
    title: '公开记事',
    summary: '公开记事',
    factText: '公开记事正文',
    tick: 5,
    lifeTick: 5,
    worldTick: 5,
    branch: 'windblume',
    sceneId: 'sc_pub',
    sceneName: '风花广场',
    visibility: 'public',
  };

  // Non-public rejected
  const nonPub = buildAdoptLifeEventPatch({ ...validCand, visibility: 'private' });
  assert.equal(nonPub.ok, false);
  assert.equal(nonPub.code, 'LIFE_EVENT_NOT_PUBLIC');

  // Branch mismatch rejected
  const branchBad = buildAdoptLifeEventPatch(validCand, null, { expectedBranch: 'branch_other' });
  assert.equal(branchBad.ok, false);
  assert.equal(branchBad.code, 'LIFE_EVENT_BRANCH_MISMATCH');

  // Exact duplicate sourceKey rejected
  const baseStory = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  const built = buildAdoptLifeEventPatch(validCand, baseStory);
  assert.equal(built.ok, true);
  const rev0 = storyProcessRevision(baseStory);
  const p = planStoryEdit(baseStory, built.patch, { observer: 'author', expectedStoryRev: rev0 });
  assert.equal(p.ok, true);
  const applied = applyStoryPlan(baseStory, {
    plan: p.plan,
    commandId: 'unit_adopt_1',
    expectedStoryRev: rev0,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);

  const dupExact = buildAdoptLifeEventPatch(validCand, applied.state);
  assert.equal(dupExact.ok, false);
  assert.equal(dupExact.code, 'ALREADY_ADOPTED');

  // Same (actorId, eventId) with DIFFERENT sourceRev also rejected
  const dupDiffRev = buildAdoptLifeEventPatch({ ...validCand, sourceRev: 'le_222222222222' }, applied.state);
  assert.equal(dupDiffRev.ok, false);
  assert.equal(dupDiffRev.code, 'ALREADY_ADOPTED');
});

test('unit: verifyLifeEventSourceCurrent rejects missing actor, missing event, private event, branch change, and stale sourceRev', () => {
  const pubEvent = {
    id: 'ev_pub',
    tick: 3,
    lifeTick: 3,
    worldTick: 3,
    kind: 'life',
    text: '公开记事',
    branch: 'windblume',
    visibility: 'public',
    witness: 'oc_lyre_01',
  };
  const privEvent = {
    id: 'ev_priv',
    tick: 4,
    lifeTick: 4,
    worldTick: 4,
    kind: 'life',
    text: '私密记事',
    branch: 'windblume',
    visibility: 'private',
    witness: 'oc_lyre_01',
  };
  const studio = makeUnitStudio({
    actorId: 'act_v',
    branch: 'windblume',
    timeline: [pubEvent, privEvent],
  });
  const pubRev = lifeEventSourceRev(pubEvent, 'act_v');
  const privRev = lifeEventSourceRev(privEvent, 'act_v');

  // Missing actor
  assert.equal(
    verifyLifeEventSourceCurrent(studio, {
      type: 'life_event',
      actorId: 'act_missing',
      eventId: 'ev_pub',
      sourceRev: pubRev,
      branch: 'windblume',
    }).code,
    'LIFE_ACTOR_NOT_FOUND',
  );
  // Missing event
  assert.equal(
    verifyLifeEventSourceCurrent(studio, {
      type: 'life_event',
      actorId: 'act_v',
      eventId: 'ev_missing',
      sourceRev: pubRev,
      branch: 'windblume',
    }).code,
    'LIFE_EVENT_NOT_FOUND',
  );
  // Private event
  assert.equal(
    verifyLifeEventSourceCurrent(studio, {
      type: 'life_event',
      actorId: 'act_v',
      eventId: 'ev_priv',
      sourceRev: privRev,
      branch: 'windblume',
    }).code,
    'LIFE_EVENT_NOT_PUBLIC',
  );
  // Branch change
  assert.equal(
    verifyLifeEventSourceCurrent(studio, {
      type: 'life_event',
      actorId: 'act_v',
      eventId: 'ev_pub',
      sourceRev: pubRev,
      branch: 'old_branch',
    }).code,
    'LIFE_EVENT_BRANCH_MISMATCH',
  );
  // Stale sourceRev
  assert.equal(
    verifyLifeEventSourceCurrent(studio, {
      type: 'life_event',
      actorId: 'act_v',
      eventId: 'ev_pub',
      sourceRev: 'le_000000000000',
      branch: 'windblume',
    }).code,
    'LIFE_EVENT_STALE',
  );
  // Current valid source passes
  const ok = verifyLifeEventSourceCurrent(studio, {
    type: 'life_event', actorId: 'act_v', eventId: 'ev_pub', sourceRev: pubRev, branch: 'windblume',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.sourceRev, pubRev);
});

test('unit: compileDirectorDraftFromStory emits sourceMeta.factSources for author_draft (full) and public_share (public-only)', () => {
  const baseStory = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  const cand = {
    actorId: 'act_lyre',
    cardId: 'act_lyre',
    linkedOcId: 'oc_lyre_01',
    eventId: 'ev_export_1',
    sourceRev: 'le_abcdef123456',
    factText: '公开生活事实：旅人在风花广场系上青色缎带。',
    tick: 8,
    lifeTick: 8,
    worldTick: 8,
    branch: 'windblume',
    sceneId: 'sc_pub',
    sceneName: '风花广场',
    visibility: 'public',
  };
  const patchOut = buildAdoptLifeEventPatch(cand, baseStory);
  assert.equal(patchOut.ok, true);
  const rev0 = storyProcessRevision(baseStory);
  const planOut = planStoryEdit(baseStory, patchOut.patch, { observer: 'author', expectedStoryRev: rev0 });
  const applied = applyStoryPlan(baseStory, {
    plan: planOut.plan,
    commandId: 'unit_export_adopt',
    expectedStoryRev: rev0,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);

  const authorDraft = compileDirectorDraftFromStory(applied.state, { observer: 'author', exportMode: 'author_draft', title: '作者导出稿' });
  assert.equal(authorDraft.ok, true);
  assert.equal(authorDraft.sourceMeta.factSources.length, 1);
  assert.equal(authorDraft.sourceMeta.factSources[0].source.type, 'life_event');
  assert.equal(authorDraft.sourceMeta.factSources[0].source.actorId, 'act_lyre');
  assert.equal(authorDraft.sourceMeta.factSources[0].source.cardId, 'act_lyre');
  assert.equal(authorDraft.sourceMeta.factSources[0].source.linkedOcId, 'oc_lyre_01');
  assert.equal(authorDraft.sourceMeta.factSources[0].source.eventId, 'ev_export_1');
  assert.equal(authorDraft.sourceMeta.factSources[0].source.sourceRev, 'le_abcdef123456');
  assert.ok(authorDraft.sourceMeta.storyRev);
  assert.equal(typeof authorDraft.sourceMeta.rev, 'number');
  assert.equal(typeof authorDraft.sourceMeta.causalLinkCount, 'number');
  assert.equal(typeof authorDraft.sourceMeta.hiddenFactExcluded, 'number');

  const publicShare = compileDirectorDraftFromStory(applied.state, { observer: 'player', exportMode: 'public_share', title: '公开分享稿' });
  assert.equal(publicShare.ok, true);
  assert.equal(publicShare.sourceMeta.factSources.length, 1);
  assert.equal(publicShare.sourceMeta.factSources[0].sourceType, 'life_event');
  assert.equal(publicShare.sourceMeta.factSources[0].actorId, 'act_lyre');
  assert.equal(publicShare.sourceMeta.factSources[0].eventId, 'ev_export_1');
  assert.equal(publicShare.sourceMeta.factSources[0].sourceRev, 'le_abcdef123456');
  assert.equal(publicShare.sourceMeta.factSources[0].branch, 'windblume');
  assert.equal(publicShare.sourceMeta.factSources[0].visibility, 'public');
  assert.equal(publicShare.sourceMeta.storyRev, undefined);
  assert.equal(publicShare.sourceMeta.rev, undefined);
  assert.equal(publicShare.sourceMeta.causalLinkCount, undefined);
  assert.equal(publicShare.sourceMeta.hiddenFactExcluded, undefined);
});

// ============================================================================
// 2. Real HTTP API integration tests via createMondstadtRpgServer (temp DB, port 0)
// ============================================================================

test(
  'http: full life-to-story projection, privacy, idempotent replay, stale rejections, standalone mode & director provenance',
  async () => {
  const env = makeTempEnv();
  const srv = makeServer(env);
  try {
    const addr = await srv.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${addr.port}`;

    // Seed explicit actor via /api/gallery
    const galleryInit = await reqJson(base, '/api/gallery');
    assert.equal(galleryInit.status, 200);
    const created = await reqJson(base, '/api/gallery', 'POST', {
      op: 'create',
      preset: galleryInit.data.preset,
      projectId: galleryInit.data.projectId,
      name: '风铃测试角色',
      role: '旅人',
      branch: 'windblume',
    });
    assert.equal(created.status, 200);
    const actorId = created.data.createdId;
    assert.ok(actorId);

    // Seed 1 public life event and 1 private life event via POST /api/life (op: "recordMemory")
    const pubMem1 = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：在喷泉边捡到风之花书签。',
      visibility: 'public',
      branch: 'windblume',
    });
    assert.equal(pubMem1.status, 200);

    const privMem = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '私密生活记事：不可投影到故事候选的秘密。',
      visibility: 'private',
      branch: 'windblume',
    });
    assert.equal(privMem.status, 200);

    // Verify actor timeline has both via GET /api/life?actorId=...&viewer=self
    const lifeGet = await reqJson(base, `/api/life?actorId=${encodeURIComponent(actorId)}&viewer=self`);
    assert.equal(lifeGet.status, 200);
    const targetActor = lifeGet.data.actors.find((a) => a.id === actorId);
    assert.ok(targetActor, 'created actor must exist in /api/life');
    const pubEv1 = targetActor.timeline.find((e) => e.text.includes('喷泉边捡到风之花书签'));
    const privEv = targetActor.timeline.find((e) => e.text.includes('不可投影到故事候选的秘密'));
    assert.ok(pubEv1, 'public memory must exist in actor timeline');
    assert.ok(privEv, 'private memory must exist in actor timeline');

    // Resolve as author shows public event and omits private event
    const resAuthor = await reqJson(base, '/api/story-process/resolve', 'POST', {
      observer: 'author',
      actorId,
    });
    assert.equal(resAuthor.status, 200);
    const rev0 = resAuthor.data.storyRev;
    const epoch = resAuthor.data.epoch;
    const projectId = resAuthor.data.projectId;
    assert.ok(resAuthor.data.lifeCandidates.some((c) => c.eventId === pubEv1.id && c.adoptable === true));
    assert.ok(!resAuthor.data.lifeCandidates.some((c) => c.eventId === privEv.id));
    const pubCand1 = resAuthor.data.lifeCandidates.find((c) => c.eventId === pubEv1.id);

    // Resolve as player also omits private event and sets adoptable: false
    const resPlayer = await reqJson(base, '/api/story-process/resolve', 'POST', {
      observer: 'player',
      actorId,
    });
    assert.equal(resPlayer.status, 200);
    assert.ok(resPlayer.data.lifeCandidates.some((c) => c.eventId === pubEv1.id && c.adoptable === false));
    assert.ok(!resPlayer.data.lifeCandidates.some((c) => c.eventId === privEv.id));

    // Passing display name instead of explicit ID returns empty lifeCandidates
    const resByName = await reqJson(base, '/api/story-process/resolve', 'POST', {
      observer: 'author',
      actorId: '风铃测试角色',
    });
    assert.equal(resByName.status, 200);
    assert.deepEqual(resByName.data.lifeCandidates, []);

    // Plan adopt_life_event targeting private event returns 403 LIFE_EVENT_NOT_PUBLIC
    const privPlan = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: privEv.id,
        branch: 'windblume',
      },
    });
    assert.equal(privPlan.status, 403);
    assert.equal(privPlan.data.code, 'LIFE_EVENT_NOT_PUBLIC');

    // Plan with observer: "player" returns 403 FORBIDDEN_OBSERVER
    const playerPlan = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'player',
      expectedStoryRev: rev0,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEv1.id,
        sourceRev: pubCand1.sourceRev,
        branch: 'windblume',
      },
    });
    assert.equal(playerPlan.status, 403);
    assert.equal(playerPlan.data.code, 'FORBIDDEN_OBSERVER');

    // Plan adopt_life_event targeting public event returns 200 and does NOT mutate storyRev or state
    const stateBeforePlan = await reqJson(base, '/api/story-process/state');
    const pubPlan = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEv1.id,
        sourceRev: pubCand1.sourceRev,
        branch: 'windblume',
      },
    });
    assert.equal(pubPlan.status, 200);
    assert.equal(pubPlan.data.previewOnly, true);
    const stateAfterPlan = await reqJson(base, '/api/story-process/state');
    assert.equal(stateAfterPlan.data.storyRev, rev0);
    assert.deepEqual(stateAfterPlan.data.storyProcess, stateBeforePlan.data.storyProcess);

    // Apply creates story fact with full source provenance
    const apply1 = await reqJson(base, '/api/story-process/apply', 'POST', {
      plan: pubPlan.data.plan,
      commandId: 'cmd_life_adopt_1',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.data.replayed, false);
    const rev1 = apply1.data.storyRev;
    assert.notEqual(rev1, rev0);
    const adoptedFact = apply1.data.storyProcess.fabula.find(
      (f) => f?.source?.type === 'life_event' && f?.source?.eventId === pubEv1.id,
    );
    assert.ok(adoptedFact, 'adopted fact must exist in fabula');
    assert.equal(adoptedFact.source.type, 'life_event');
    assert.equal(adoptedFact.source.actorId, actorId);
    assert.equal(adoptedFact.source.cardId, actorId);
    assert.equal(adoptedFact.source.linkedOcId, null);
    assert.equal(adoptedFact.source.eventId, pubEv1.id);
    assert.equal(adoptedFact.source.sourceRev, pubCand1.sourceRev);
    assert.equal(adoptedFact.source.branch, 'windblume');
    assert.equal(typeof adoptedFact.source.tick, 'number');
    assert.equal(adoptedFact.source.visibility, 'public');

    // Replaying exact same apply with same commandId is idempotent (replayed: true, no duplicate)
    const replay1 = await reqJson(base, '/api/story-process/apply', 'POST', {
      plan: pubPlan.data.plan,
      commandId: 'cmd_life_adopt_1',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(replay1.status, 200);
    assert.equal(replay1.data.replayed, true);
    assert.equal(replay1.data.storyRev, rev1);
    const stateAfterReplay = await reqJson(base, '/api/story-process/state');
    assert.equal(
      stateAfterReplay.data.storyProcess.fabula.filter((f) => f?.source?.type === 'life_event' && f?.source?.eventId === pubEv1.id).length,
      1,
    );

    // Planning/applying same life event a SECOND time with a new commandId -> 409 ALREADY_ADOPTED
    const dupPlan = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEv1.id,
        sourceRev: pubCand1.sourceRev,
        branch: 'windblume',
      },
    });
    assert.equal(dupPlan.status, 409);
    assert.equal(dupPlan.data.code, 'ALREADY_ADOPTED');

    // Stale rejection (event removed): plan adopting a second public event, delete it from temp SQLite, apply -> 404 LIFE_EVENT_NOT_FOUND
    const pubMemRemove = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：待删除的临时路标。',
      visibility: 'public',
      branch: 'windblume',
    });
    assert.equal(pubMemRemove.status, 200);
    const lifeGetRemove = await reqJson(base, `/api/life?actorId=${encodeURIComponent(actorId)}&viewer=self`);
    const pubEvRemove = lifeGetRemove.data.actors
      .find((a) => a.id === actorId)
      .timeline.find((e) => e.text.includes('待删除的临时路标'));
    assert.ok(pubEvRemove);
    const resBeforeRemove = await reqJson(base, '/api/story-process/resolve', 'POST', { observer: 'author', actorId });
    const candRemove = resBeforeRemove.data.lifeCandidates.find((c) => c.eventId === pubEvRemove.id);
    assert.ok(candRemove);
    const planRemove = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEvRemove.id,
        sourceRev: candRemove.sourceRev,
        branch: 'windblume',
      },
    });
    assert.equal(planRemove.status, 200);

    // Directly remove that event from disposable temp SQLite kv table (never touching 53292-53295)
    const rawDb = new DatabaseSync(env.dbPath);
    try {
      const found = readKvJsonForAnyKey(rawDb, 'unified_studio_state');
      assert.ok(found.hit && found.value);
      const st = found.value;
      const target = st.actors[actorId];
      target.life.timeline = (target.life.timeline || []).filter((e) => e.id !== pubEvRemove.id);
      target.life.timelineArchive = (target.life.timelineArchive || []).filter((e) => e.id !== pubEvRemove.id);
      target.life.log = (target.life.log || []).filter((e) => e.id !== pubEvRemove.id && !String(e.text || '').includes('待删除的临时路标'));
      createKvPartsStore(rawDb).write('unified_studio_state', st, {
        selectKv: rawDb.prepare('SELECT value FROM rp_kv WHERE key = ?'),
        selectKvShardKeys: rawDb.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
        deleteKv: rawDb.prepare('DELETE FROM rp_kv WHERE key = ?'),
      });
    } finally {
      rawDb.close();
    }

    const applyRemoved = await reqJson(base, '/api/story-process/apply', 'POST', {
      plan: planRemove.data.plan,
      commandId: 'cmd_life_removed_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(applyRemoved.status, 404);
    assert.equal(applyRemoved.data.code, 'LIFE_EVENT_NOT_FOUND');

    // Stale rejection (branch change): seed second public event on windblume, plan adopting it,
    // switch actor branch, apply old plan -> 409 LIFE_EVENT_BRANCH_MISMATCH
    const pubMem2 = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：分支变更前的约定。',
      visibility: 'public',
      branch: 'windblume',
    });
    assert.equal(pubMem2.status, 200);
    const lifeGet2 = await reqJson(base, `/api/life?actorId=${encodeURIComponent(actorId)}&viewer=self`);
    const pubEv2 = lifeGet2.data.actors
      .find((a) => a.id === actorId)
      .timeline.find((e) => e.text.includes('分支变更前的约定'));
    assert.ok(pubEv2);
    const resBeforeBranch = await reqJson(base, '/api/story-process/resolve', 'POST', { observer: 'author', actorId });
    const cand2 = resBeforeBranch.data.lifeCandidates.find((c) => c.eventId === pubEv2.id);
    assert.ok(cand2);
    const plan2 = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: pubEv2.id,
        sourceRev: cand2.sourceRev,
        branch: 'windblume',
      },
    });
    assert.equal(plan2.status, 200);

    // Change actor's active branch via POST /api/life (recordMemory with a new branch)
    const switchBranch = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：切换至新分支。',
      visibility: 'public',
      branch: 'alt_timeline',
    });
    assert.equal(switchBranch.status, 200);

    // Applying old plan fails with 409 LIFE_EVENT_BRANCH_MISMATCH and leaves storyRev unchanged
    const applyBranchMismatch = await reqJson(base, '/api/story-process/apply', 'POST', {
      plan: plan2.data.plan,
      commandId: 'cmd_life_branch_stale_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(applyBranchMismatch.status, 409);
    assert.equal(applyBranchMismatch.data.code, 'LIFE_EVENT_BRANCH_MISMATCH');
    const stateAfterMismatch = await reqJson(base, '/api/story-process/state');
    assert.equal(stateAfterMismatch.data.storyRev, rev1);

    // Standalone independence: disable world provider via POST /api/world-model/provider { op: "disable" }
    const disableWorld = await reqJson(base, '/api/world-model/provider', 'POST', { op: 'disable' });
    assert.equal(disableWorld.status, 200);

    // Add a fresh public life event on the new branch and confirm story resolve/plan/apply still work
    const pubMem3 = await reqJson(base, '/api/life', 'POST', {
      op: 'recordMemory',
      actorId,
      text: '公开生活记事：世界模型关闭后仍可投影。',
      visibility: 'public',
      branch: 'alt_timeline',
    });
    assert.equal(pubMem3.status, 200);
    const resNoWorld = await reqJson(base, '/api/story-process/resolve', 'POST', { observer: 'author', actorId });
    assert.equal(resNoWorld.status, 200);
    const cand3 = resNoWorld.data.lifeCandidates.find((c) => c.factText.includes('世界模型关闭后仍可投影'));
    assert.ok(cand3, 'resolve must still return lifeCandidates when world provider is disabled');
    const planNoWorld = await reqJson(base, '/api/story-process/plan', 'POST', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'adopt_life_event',
        actorId,
        eventId: cand3.eventId,
        sourceRev: cand3.sourceRev,
        branch: 'alt_timeline',
      },
    });
    assert.equal(planNoWorld.status, 200);
    const applyNoWorld = await reqJson(base, '/api/story-process/apply', 'POST', {
      plan: planNoWorld.data.plan,
      commandId: 'cmd_life_standalone_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(applyNoWorld.status, 200);
    assert.equal(applyNoWorld.data.replayed, false);
    const rev2 = applyNoWorld.data.storyRev;
    assert.notEqual(rev2, rev1);

    // Director export provenance: export-draft includes sourceMeta.factSources referencing the adopted life_event
    const exported = await reqJson(base, '/api/story-process/export-draft', 'POST', {
      observer: 'author',
      exportMode: 'author_draft',
      title: '生活投影联动作品',
    });
    assert.equal(exported.status, 200);
    assert.ok(Array.isArray(exported.data.sourceMeta.factSources));
    const lifeFactSource = exported.data.sourceMeta.factSources.find(
      (fsItem) => fsItem?.source?.type === 'life_event' && fsItem?.source?.eventId === pubEv1.id,
    );
    assert.ok(lifeFactSource, 'export-draft sourceMeta.factSources must reference adopted life_event');

    // POST /api/works { op: "copy", storyDraftRef: sourceMeta, ... } persists storyDraftProvenance.factSources
    const workCopy = await reqJson(base, '/api/works', 'POST', {
      op: 'copy',
      projectId: exported.data.projectId,
      preset: exported.data.preset,
      title: exported.data.title,
      text: exported.data.text,
      board: {
        version: 1,
        style: 'vn',
        shots: [{
          id: 's1',
          text: '开场镜头',
          caption: '开场镜头',
          speaker: '',
          camera: 'medium',
          duration: 3,
          wait: false,
          lock: false,
          sceneId: '',
          actorId: '',
          sound: '',
        }],
        resumed: [],
      },
      storyDraftRef: exported.data.sourceMeta,
    });
    assert.equal(workCopy.status, 200);
    const workId = workCopy.data.workId;
    assert.ok(workId);
    assert.ok(Array.isArray(workCopy.data.storyDraftProvenance?.factSources));

    // Verify via GET /api/works?workId=...
    const workGetByParam = await reqJson(base, `/api/works?workId=${encodeURIComponent(workId)}`);
    assert.equal(workGetByParam.status, 200);
    assert.ok(Array.isArray(workGetByParam.data.storyDraftProvenance?.factSources));
    const persistedSrc = workGetByParam.data.storyDraftProvenance.factSources.find(
      (item) => item.sourceType === 'life_event' && item.eventId === pubEv1.id,
    );
    assert.ok(persistedSrc, 'GET work must persist life_event provenance in storyDraftProvenance.factSources');
    assert.equal(persistedSrc.actorId, actorId);
    assert.equal(persistedSrc.sourceRev, pubCand1.sourceRev);
    assert.equal(persistedSrc.branch, 'windblume');
    assert.equal(persistedSrc.visibility, 'public');
  } finally {
    await srv.stop();
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});
