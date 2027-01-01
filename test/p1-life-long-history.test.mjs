import test from 'node:test';
import assert from 'node:assert/strict';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import {
  lifeAction,
  lifeSnapshot,
  mergeTimelineEntries,
  queryLifeTimeline,
  searchLifeTimeline,
} from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { createLifeController } from '../src/ui/routes/life_routes.mjs';

function makeMockCtx() {
  const kv = new Map();
  const assets = {};
  return {
    kv,
    ctx: {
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
    },
  };
}

function makeRes() {
  const headers = {};
  return {
    headers,
    setHeader: (k, v) => { headers[k] = v; },
    end: () => {},
  };
}

test('Long OC history retains every event beyond 600 entries across JSON round-trip and restart', async () => {
  const { ctx, kv } = makeMockCtx();
  const rp = createRpWorldState();
  let st = createEmptyStudioState();
  const oc = {
    ...createActorCard({ id: 'oc_long', name: '顾屿', archetype: '灯塔守望者' }),
    independent: true,
    linkedOcId: null,
    life: { branch: 'harbor_branch', witness: 'oc_long', scheduleTasks: [], timeline: [], log: [] },
  };
  st = { ...st, actors: { ...st.actors, [oc.id]: oc } };

  // Record a unique genesis memory before 620 autonomous solo steps.
  let r = lifeAction(st, {
    op: 'recordMemory',
    actorId: oc.id,
    text: '起点事件：点燃第一盏守望灯',
    branch: 'harbor_branch',
    witness: 'oc_long',
    tags: ['genesis'],
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  for (let i = 1; i <= 620; i++) {
    r = lifeAction(st, { op: 'soloStep', actorId: oc.id }, { rp });
    assert.equal(r.ok, true);
    st = r.state;
  }

  // Record a milestone memory in the middle/end as well.
  r = lifeAction(st, {
    op: 'recordMemory',
    actorId: oc.id,
    text: '终点事件：第六百二十次潮汐记录',
    tags: ['milestone'],
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  // Short legacy log remains a 24-entry projection only.
  assert.equal(st.actors[oc.id].life.log.length, 24);
  // Full timeline retains all 622 events without any silent slice(-500) truncation.
  assert.equal(st.actors[oc.id].life.timeline.length, 622);

  // Simulate full JSON persistence + restart via a brand-new controller.
  const persistedJson = JSON.stringify(st);
  const reloadedState = JSON.parse(persistedJson);
  kv.set('rp_mainline_state', JSON.parse(JSON.stringify(rp)));
  kv.set('unified_studio_state', reloadedState);

  const life = createLifeController(ctx);
  try {
    const res = makeRes();
    await life.handle('GET', { url: `/api/life?actorId=${oc.id}&q=点燃第一盏守望灯` }, res);
    assert.equal(res._status, 200);
    const viewActor = res._data.actors.find((a) => a.id === oc.id);
    assert.equal(viewActor.timelineTotal, 622);
    assert.equal(viewActor.lifeLog.length, 24);
    assert.equal(viewActor.timeline.length, 622);
    assert.equal(res._data.timelineResults.length, 1);
    assert.match(res._data.timelineResults[0].text, /点燃第一盏守望灯/);

    // Verify paged query covers the full 622-entry history accurately without duplicates.
    const seenIds = new Set();
    let offset = 0;
    let totalSeen = 0;
    while (offset !== null) {
      const page = queryLifeTimeline(viewActor.timeline, { offset, limit: 100 });
      assert.equal(page.total, 622);
      for (const item of page.items) {
        assert.equal(seenIds.has(item.id), false, `duplicate id ${item.id}`);
        seenIds.add(item.id);
        totalSeen++;
      }
      offset = page.nextOffset;
    }
    assert.equal(totalSeen, 622);
  } finally {
    life.stop();
  }
});

test('Old life.log entries merge cleanly into timeline without duplication', () => {
  const actor = {
    ...createActorCard({ id: 'oc_legacy', name: '沈清', archetype: '花店店主' }),
    life: {
      branch: 'old_save_branch',
      witness: 'oc_legacy',
      timeline: [
        { id: 'ev_1', tick: 1, lifeTick: 1, worldTick: 1, text: '已有事件一', kind: 'life', branch: 'old_save_branch', witness: 'oc_legacy' },
        { id: 'ev_2', tick: 2, lifeTick: 2, worldTick: 2, text: '已有事件二', kind: 'life', branch: 'old_save_branch', witness: 'oc_legacy' },
      ],
      log: [
        // Exact duplicate by id.
        { id: 'ev_1', tick: 1, lifeTick: 1, worldTick: 1, text: '已有事件一', kind: 'life' },
        // Duplicate by fingerprint (no id in legacy save).
        { tick: 2, lifeTick: 2, worldTick: 2, text: '已有事件二', kind: 'life' },
        // Truly missing legacy entry from older version that only wrote life.log.
        { id: 'legacy_only_3', tick: 3, lifeTick: 3, worldTick: 3, text: '旧档独有日志条目', kind: 'life' },
        // Legacy entry without id that is genuinely unique.
        { tick: 4, lifeTick: 4, worldTick: 4, text: '旧档无编号独有条目', kind: 'life' },
      ],
    },
  };

  const merged = mergeTimelineEntries(actor, 'windblume');
  assert.equal(merged.length, 4);
  assert.equal(merged.filter((e) => e.text === '已有事件一').length, 1);
  assert.equal(merged.filter((e) => e.text === '已有事件二').length, 1);
  assert.ok(merged.some((e) => e.text === '旧档独有日志条目'));
  assert.ok(merged.some((e) => e.text === '旧档无编号独有条目'));

  // Subsequent mark retains merged legacy entries in immutable timeline.
  const r = lifeAction(
    { ...createEmptyStudioState(), preset: 'windblume', tick: 5, lifeTick: 5, worldTick: 5, actors: { [actor.id]: actor } },
    { op: 'recordMemory', actorId: actor.id, text: '迁移后的新记录' },
    { rp: createRpWorldState() },
  );
  assert.equal(r.ok, true);
  const nextTimeline = r.state.actors[actor.id].life.timeline;
  assert.equal(nextTimeline.length, 5);
  assert.equal(nextTimeline.filter((e) => e.text === '旧档独有日志条目').length, 1);
  assert.equal(nextTimeline.filter((e) => e.text === '旧档无编号独有条目').length, 1);
  assert.equal(nextTimeline.at(-1).branch, 'old_save_branch');
  assert.equal(nextTimeline.at(-1).witness, 'oc_legacy');
});

test('Every life mark carries existing branch and witness metadata instead of defaulting to main/self', () => {
  const rp = createRpWorldState();
  let st = createEmptyStudioState();
  const scene = { ...createSceneCard({ id: 'sc_harbor', name: '海港' }), occupants: ['oc_meta'] };
  const oc = {
    ...createActorCard({ id: 'oc_meta', name: '陆遥', archetype: '侦察兵' }),
    independent: true,
    linkedOcId: 'linked_lu',
    life: { branch: 'alt_arc', witness: 'witness_lu', scheduleTasks: [], timeline: [], log: [] },
  };
  st = { ...st, preset: 'custom_world', tick: 1, lifeTick: 1, worldTick: 1, actors: { [oc.id]: oc }, scenes: { [scene.id]: scene } };

  // talk
  let r = lifeAction(st, { op: 'talk', actorId: oc.id, note: '今天风怎么样？' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  // request + cancel
  r = lifeAction(st, { op: 'request', actorId: oc.id }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  r = lifeAction(st, { op: 'cancel', actorId: oc.id }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  // interact with quiet note (must remain private, not public)
  r = lifeAction(st, { op: 'interact', actorId: oc.id, interactionId: 'tend_quiet', note: '私密便签：雨夜灯塔' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  const quietEntry = st.actors[oc.id].life.timeline.at(-1);
  assert.equal(quietEntry.branch, 'alt_arc');
  assert.equal(quietEntry.witness, 'witness_lu');
  assert.equal(quietEntry.visibility, 'private');
  assert.equal(quietEntry.private, true);

  // planTogether (book + cancel)
  st.actors[oc.id].life.invitation = { id: 'inv_m', label: '安静陪坐', interactionId: 'tend_quiet', sceneId: scene.id, status: 'open' };
  r = lifeAction(st, { op: 'planTogether', actorId: oc.id, inviteId: 'inv_m', action: 'book' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  r = lifeAction(st, { op: 'planTogether', actorId: oc.id, inviteId: 'inv_m', action: 'cancel' }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  // answerInvite decline
  st.actors[oc.id].life.invitation = { id: 'inv_d', label: '安静陪坐', interactionId: 'tend_quiet', sceneId: scene.id, status: 'open' };
  r = lifeAction(st, { op: 'answerInvite', actorId: oc.id, inviteId: 'inv_d', accept: false }, { rp });
  assert.equal(r.ok, true);
  st = r.state;
  assert.equal(st.actors[oc.id].life.timeline.at(-1).branch, 'alt_arc');
  assert.equal(st.actors[oc.id].life.timeline.at(-1).witness, 'witness_lu');

  // Verify none of the emitted entries fell back to main/self.
  for (const e of st.actors[oc.id].life.timeline) {
    assert.equal(e.branch, 'alt_arc');
    assert.equal(e.witness, 'witness_lu');
  }
});

test('Private memory and quiet notes stay scoped away from unrelated viewers and public timeline queries', () => {
  const rp = createRpWorldState();
  let st = createEmptyStudioState();
  const oc = {
    ...createActorCard({ id: 'oc_priv', name: '白露', archetype: '吟游诗人' }),
    independent: true,
    linkedOcId: null,
    life: { branch: 'main_arc', witness: 'oc_priv', scheduleTasks: [], timeline: [], log: [] },
  };
  st = { ...st, actors: { ...st.actors, [oc.id]: oc } };

  let r = lifeAction(st, {
    op: 'recordMemory',
    actorId: oc.id,
    text: '公开演出：在广场唱了风车歌谣',
    visibility: 'public',
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  r = lifeAction(st, {
    op: 'recordMemory',
    actorId: oc.id,
    text: '私密独白：只有阿岚知道的旧信',
    witness: 'oc_alan',
    visibility: 'private',
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  // Quiet note without publishNote is private.
  r = lifeAction(st, {
    op: 'interact',
    actorId: oc.id,
    interactionId: 'tend_quiet',
    note: '未公开手记：窗台上的干花',
    publishNote: false,
  }, { rp });
  assert.equal(r.ok, true);
  st = r.state;

  // Unrelated viewer sees only public entry.
  const outsider = searchLifeTimeline(st.actors[oc.id], '', { viewer: 'stranger' });
  assert.equal(outsider.length, 1);
  assert.match(outsider[0].text, /公开演出/);

  // Designated witness sees public + their witnessed private memory, NOT the actor's quiet note.
  const alanView = searchLifeTimeline(st.actors[oc.id], '', { viewer: 'oc_alan' });
  assert.equal(alanView.length, 2);
  assert.ok(alanView.some((e) => e.text.includes('旧信')));
  assert.ok(!alanView.some((e) => e.text.includes('窗台上的干花')));

  // Self/author sees all three entries.
  const selfView = searchLifeTimeline(st.actors[oc.id], '', { viewer: 'self' });
  assert.equal(selfView.length, 3);

  // Snapshot respects viewer option when building timelinePage.
  const snapStranger = lifeSnapshot(st, rp, null, { viewer: 'stranger' });
  const strangerActor = snapStranger.actors.find((a) => a.id === oc.id);
  assert.equal(strangerActor.timelinePage.total, 1);
  assert.match(strangerActor.timelinePage.items[0].text, /公开演出/);
});
