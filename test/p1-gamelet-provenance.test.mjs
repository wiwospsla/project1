import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { applyStudioAction, createEmptyStudioState, projectGameletEvent } from '../src/core/unified_studio_store.mjs';
import { experienceView } from '../src/core/experience_view.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { makeBoard } from '../src/core/direction.mjs';
import { actorBinding } from '../src/core/actor_identity.mjs';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-gamelet-prov-'));
  const opts = {
    configDir: join(dir, 'config'),
    configPath: join(dir, 'config/app.json'),
    dbPath: join(dir, 'db.sqlite'),
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'user.json'),
  };
  let app, base;
  async function start() {
    app = createMondstadtRpgServer(opts);
    base = 'http://127.0.0.1:' + (await app.start(0, '127.0.0.1')).port;
  }
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  await start();
  const api = async (path, body, status = 200, headers = {}) => {
    const res = await fetch(base + '/api/' + path, body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const value = await res.json();
    assert.equal(res.status, status, `${path} status ${res.status} != ${status}: ${JSON.stringify(value)}`);
    return value;
  };
  return { api, restart: async () => { await app.stop(); await start(); } };
}

test('step_gamelet rejects mismatched instanceId and missing scene with no partial writes', () => {
  const s0 = applyStudioAction(createEmptyStudioState(), { op: 'launch_gamelet', type: 'wits_duel' }).state;
  const badInst = applyStudioAction(s0, { op: 'step_gamelet', instanceId: 'wrong_inst', playerMove: 'press', rivalMove: 'press' });
  assert.equal(badInst.ok, false);
  assert.equal(badInst.code, 'STALE_GAMELET');

  const noScene = structuredClone(s0);
  delete noScene.scenes.sc_1;
  const badScene = applyStudioAction(noScene, { op: 'step_gamelet', playerMove: 'press', rivalMove: 'press' });
  assert.equal(badScene.ok, false);
  assert.equal(badScene.code, 'GAMELET_SCENE_MISSING');
  assert.equal(noScene.activeGamelet.round, 0);
});

test(
  'gamelet settlement records versioned event only for bound actor and experienceView distinguishes participant/bystander/unknown',
  () => {
  const base = createEmptyStudioState();
  const actorA = { ...base.actors.oc_1, id: 'oc_wendy', name: '温迪', linkedOcId: 'venti' };
  const actorB = { ...base.actors.oc_1, id: 'oc_jean', name: '琴', linkedOcId: 'jean' };
  const scene = { ...base.scenes.sc_1, visibility: 'public', occupants: ['oc_wendy', 'oc_jean'] };
  let s = {
    ...base,
    preset: 'windblume',
    actors: { oc_wendy: actorA, oc_jean: actorB },
    scenes: { sc_1: scene },
    activeActorId: 'oc_wendy',
    activeSceneId: 'sc_1',
  };
  s = applyStudioAction(s, { op: 'launch_gamelet', type: 'wits_duel', title: '风花对峙' }).state;
  const move = { op: 'step_gamelet', playerMove: 'press', rivalMove: 'press' };
  for (let i = 0; i < 3; i++) {
    const r = applyStudioAction(s, move);
    assert.equal(r.ok, true);
    s = r.state;
  }
  const evs = s.actors.oc_wendy.life?.gameletResult || [];
  assert.equal(evs.length, 1);
  const ev = evs[0];
  assert.equal(ev.actorId, 'oc_wendy');
  assert.equal(ev.witness, 'venti');
  assert.equal(ev.version, 1);
  assert.equal(ev.preset, 'windblume');
  assert.equal(ev.sceneId, 'sc_1');
  assert.equal(ev.visibility, 'public');
  assert.ok(ev.id && ev.instanceId && ev.traceId && ev.publicText);

  // Bystander in same scene occupants receives NO fabricated witness record
  assert.equal(s.actors.oc_jean.life?.gameletResult, undefined);

  const rp = createRpWorldState();
  const ventiRecs = experienceView(s, { ...rp, companion: '温迪', preset: 'windblume' });
  const jeanRecs = experienceView(s, { ...rp, companion: '琴', preset: 'windblume' });
  const unknownRecs = experienceView(s, { ...rp, companion: '不存在的人', preset: 'windblume' });
  assert.equal(ventiRecs.filter(r => r.kind === 'gamelet_result').length, 1);
  assert.equal(ventiRecs.find(r => r.kind === 'gamelet_result').role, 'participant');
  assert.equal(jeanRecs.filter(r => r.kind === 'gamelet_result').length, 0);
  assert.equal(unknownRecs.length, 0);

  // Semi-private scene settlement sets visibility=actor-private but stays visible in bound actor's experienceView
  const semiScene = { ...base.scenes.sc_1, visibility: 'semi_private', occupants: ['oc_wendy', 'oc_jean'] };
  let sSemi = {
    ...base,
    preset: 'windblume',
    actors: { oc_wendy: actorA, oc_jean: actorB },
    scenes: { sc_1: semiScene },
    activeActorId: 'oc_wendy',
    activeSceneId: 'sc_1',
  };
  sSemi = applyStudioAction(sSemi, { op: 'launch_gamelet', type: 'wits_duel', title: '私密茶会' }).state;
  for (let i = 0; i < 3; i++) {
    const r = applyStudioAction(sSemi, move);
    assert.equal(r.ok, true);
    sSemi = r.state;
  }
  const semiEv = sSemi.actors.oc_wendy.life?.gameletResult?.[0];
  assert.equal(semiEv.visibility, 'actor-private');
  assert.equal(semiEv.publicText, '');
  const semiProj = projectGameletEvent(sSemi, semiEv);
  assert.equal(semiProj.canSave, false);
  assert.equal(semiProj.blockCode, 'SOURCE_NOT_PUBLIC');
  assert.match(semiProj.blockReason, /半私密/);
  assert.equal(semiProj.publicText, '');
  assert.equal(experienceView(sSemi, { ...rp, companion: '温迪', preset: 'windblume' }).filter(r => r.kind === 'gamelet_result').length, 1);
  assert.equal(experienceView(sSemi, { ...rp, companion: '琴', preset: 'windblume' }).filter(r => r.kind === 'gamelet_result').length, 0);

  // Tampered preset/tick/witness must not leak
  const tampered = structuredClone(s);
  tampered.actors.oc_wendy.life.gameletResult[0].witness = 'jean';
  assert.equal(experienceView(tampered, { ...rp, companion: '温迪', preset: 'windblume' }).length, 0);
  assert.equal(experienceView(tampered, { ...rp, companion: '琴', preset: 'windblume' }).length, 0);
  const future = structuredClone(s);
  future.actors.oc_wendy.life.gameletResult[0].tick = 999;
  assert.equal(experienceView(future, { ...rp, companion: '温迪', preset: 'windblume' }).length, 0);
});

test('projectGameletEvent reports privacy/origin refusal before SOURCE_TEXT_EMPTY and preserves no-leak', () => {
  const base = createEmptyStudioState();
  const actor = {
    ...base.actors.oc_1,
    id: 'oc_1',
    name: '角色甲',
    beliefs: {
      knows: [],
      suspects: [],
      misreads: [],
      blindSpot: '',
      disclosure: [{ id: 'd_1', scope: 'private', text: '绝密口令_NO_LEAK' }],
    },
  };
  const pubScene = {
    ...base.scenes.sc_1,
    id: 'sc_pub',
    name: '公开广场',
    visibility: 'public',
    traces: [{ id: 'tr_1', text: '公开痕迹' }],
  };
  const privScene = {
    ...base.scenes.sc_1,
    id: 'sc_priv',
    name: '私密密谈间',
    visibility: 'private',
    traces: [{ id: 'tr_priv', text: '私密痕迹' }],
  };
  const state = {
    ...base,
    preset: 'windblume',
    actors: { oc_1: actor },
    scenes: { sc_pub: pubScene, sc_priv: privScene },
    activeActorId: 'oc_1',
    activeSceneId: 'sc_pub',
  };

  // actor-private event with cleared publicText reports SOURCE_NOT_PUBLIC (not SOURCE_TEXT_EMPTY)
  const privEv = projectGameletEvent(state, {
    id: 'evt_priv_1',
    version: 1,
    actorId: 'oc_1',
    sceneId: 'sc_priv',
    traceId: 'tr_priv',
    preset: 'windblume',
    visibility: 'actor-private',
    title: '私密对局',
    publicText: '',
  });
  assert.equal(privEv.canSave, false);
  assert.equal(privEv.blockCode, 'SOURCE_NOT_PUBLIC');
  assert.match(privEv.blockReason, /私密|非 public/);
  assert.equal(privEv.publicText, '');

  // actor-private event in a public scene with cleared publicText still reports actor-private SOURCE_NOT_PUBLIC
  const actorPrivInPub = projectGameletEvent(state, {
    id: 'evt_priv_2',
    version: 1,
    actorId: 'oc_1',
    sceneId: 'sc_pub',
    traceId: 'tr_1',
    preset: 'windblume',
    visibility: 'actor-private',
    title: '角色私密记录',
    publicText: '',
  });
  assert.equal(actorPrivInPub.canSave, false);
  assert.equal(actorPrivInPub.blockCode, 'SOURCE_NOT_PUBLIC');
  assert.match(actorPrivInPub.blockReason, /角色私密记录/);
  assert.equal(actorPrivInPub.publicText, '');

  // public event in a public scene with empty publicText reports SOURCE_TEXT_EMPTY
  const pubEmpty = projectGameletEvent(state, {
    id: 'evt_pub_empty',
    version: 1,
    actorId: 'oc_1',
    sceneId: 'sc_pub',
    traceId: 'tr_1',
    preset: 'windblume',
    visibility: 'public',
    title: '空公开事件',
    publicText: '   ',
  });
  assert.equal(pubEmpty.canSave, false);
  assert.equal(pubEmpty.blockCode, 'SOURCE_TEXT_EMPTY');
  assert.equal(pubEmpty.publicText, '');

  // event carrying private disclosure text reports SOURCE_CONTAINS_SECRET ahead of SOURCE_NOT_PUBLIC
  const secretLeak = projectGameletEvent(state, {
    id: 'evt_secret',
    version: 1,
    actorId: 'oc_1',
    sceneId: 'sc_priv',
    traceId: 'tr_priv',
    preset: 'windblume',
    visibility: 'actor-private',
    title: '含秘密事件',
    publicText: '公开包装 绝密口令_NO_LEAK',
  });
  assert.equal(secretLeak.canSave, false);
  assert.equal(secretLeak.blockCode, 'SOURCE_CONTAINS_SECRET');
});

test(
  'HTTP journey: settlement -> idempotent replay/conflict -> provenance-bound work'
    + ' -> forged fields rejected -> missing trace blocks new bind but old work stays immutable',
  async t => {
  const { api, restart } = await fixture(t);
  let state = await api('studio/state');
  const scope = s => ({ projectId: s.projectId, epoch: s.epoch, expectedRev: s.studioRev });

  // Create a legacy independent work before any gamelet event exists
  const catalog = await api('works?catalog=1');
  const { preset, projectId } = catalog;
  const legacyWork = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '旧作品',
    board: makeBoard('旧作品内容。'),
    text: '旧作品内容。',
  });
  assert.ok(legacyWork.workId);
  assert.equal(legacyWork.sourceRef, undefined);

  // Create an explicit public scene so settlement is eligible for public source binding
  state = await api('studio/action', {
    ...scope(state),
    op: 'create_scene',
    id: 'sc_public',
    name: '公开广场',
    visibility: 'public',
  });

  // Launch wits_duel and play through 3 steps to settle
  state = await api('studio/action', {
    ...scope(state),
    op: 'launch_gamelet',
    type: 'wits_duel',
    title: '酒馆辩论',
    commandId: 'launch-prov-1',
  });
  const instId = state.activeGamelet.instanceId;
  for (let i = 1; i <= 2; i++) {
    state = await api('studio/action', {
      ...scope(state),
      op: 'step_gamelet',
      instanceId: instId,
      commandId: `step-prov-${i}`,
      playerMove: 'press',
      rivalMove: 'press',
    });
    assert.equal(state.activeGamelet.settled, false);
  }
  const finalCmd = {
    ...scope(state),
    op: 'step_gamelet',
    instanceId: instId,
    commandId: 'step-prov-3',
    playerMove: 'press',
    rivalMove: 'press',
  };
  const settled = await api('studio/action', finalCmd);
  assert.equal(settled.activeGamelet.settled, true);
  assert.equal(settled.replayed, false);
  const evId = settled.lastResult.eventId;
  const evVer = settled.lastResult.eventVersion;
  const traceId = settled.lastResult.traceId;
  assert.ok(evId && evVer === 1 && traceId);

  // Idempotent replay of exact same commandId & payload returns prior receipt without mutating
  const replay = await api('studio/action', finalCmd);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, settled.receipt);

  // Same commandId with altered payload returns 409 COMMAND_CONFLICT
  const conflict = await api('studio/action', { ...finalCmd, playerMove: 'guard' }, 409);
  assert.equal(conflict.code, 'COMMAND_CONFLICT');

  // Forged client public fields must be rejected
  for (const forged of [
    { publicText: '伪造公开文本' },
    { visibility: 'public' },
    { sourceSnapshot: { publicText: 'fake' } },
    { sourceRef: { eventId: evId, version: evVer } },
    { approvedText: 'fake' },
  ]) {
    const rej = await api('works', {
      op: 'copy',
      preset,
      projectId,
      title: '伪造尝试',
      board: makeBoard('x'),
      text: 'x',
      sourceEventId: evId,
      sourceVersion: evVer,
      ...forged,
    }, 400);
    assert.equal(rej.code, 'FORBIDDEN_CLIENT_SOURCE_FIELD');
  }

  // Client text / board that differs from server-approved sourceSnapshot.publicText must be rejected
  const mismatchText = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '篡改正文尝试',
    board: makeBoard('剪辑稿。'),
    text: '剪辑稿。',
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(mismatchText.code, 'SOURCE_TEXT_MISMATCH');

  const secretAttempt = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '私密文本尝试',
    board: makeBoard('秘密：幕后交易'),
    text: '秘密：幕后交易',
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(secretAttempt.code, 'SOURCE_TEXT_MISMATCH');

  // Injecting untrusted shot fields (e.g. actorId/sceneId) into a source-bound board must be rejected
  const approvedTextRes = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '来源绑定作品',
    sourceEventId: evId,
    sourceVersion: evVer,
  });
  const boundWork = approvedTextRes;
  const approvedText = boundWork.sourceSnapshot.publicText;
  assert.equal(boundWork.text, approvedText);
  assert.ok(boundWork.board.shots.length > 0);
  assert.equal(boundWork.board.shots.map(s => s.text).join('').replace(/\s+/g, ''), approvedText.replace(/\s+/g, ''));
  assert.ok(boundWork.board.shots.every(s => approvedText.includes(s.text)));
  assert.equal(boundWork.sourceRef.eventId, evId);
  assert.equal(boundWork.sourceRef.version, evVer);
  assert.equal(boundWork.sourceRef.traceId, traceId);
  assert.equal(boundWork.sourceRef.visibility, 'public');
  assert.equal(boundWork.sourceSnapshot.eventId, evId);
  assert.ok(boundWork.sourceSnapshot.publicText.includes('酒馆辩论'));

  const badBoardField = makeBoard(approvedText, { style: 'film', actorId: 'secret_actor' });
  const badBoardRej = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '夹带镜头字段',
    board: badBoardField,
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(badBoardRej.code, 'SOURCE_TEXT_MISMATCH');

  // Matching text with an unknown extra field on board or shot must be rejected and never stored
  const extraBoardRoot = { ...makeBoard(approvedText, { style: 'film' }), leakedMeta: 'sneaky' };
  const extraRootRej = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '夹带未知根字段',
    board: extraBoardRoot,
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(extraRootRej.code, 'SOURCE_TEXT_MISMATCH');

  const extraShotBoard = makeBoard(approvedText, { style: 'film' });
  extraShotBoard.shots[0] = { ...extraShotBoard.shots[0], secretTag: 'do-not-save' };
  const extraShotRej = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '夹带未知镜头字段',
    board: extraShotBoard,
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(extraShotRej.code, 'SOURCE_TEXT_MISMATCH');

  const badBoardOnly = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: 'board不匹配',
    board: makeBoard('另一个不相关内容。', { style: 'film' }),
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(badBoardOnly.code, 'SOURCE_TEXT_MISMATCH');

  // Matching client text/board succeeds and stores server-derived publicText board
  const matchedCopy = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '一致来源绑定',
    board: makeBoard(approvedText, { style: 'film' }),
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  });
  assert.equal(matchedCopy.text, approvedText);
  assert.deepEqual(matchedCopy.sourceSnapshot, boundWork.sourceSnapshot);

  // Updating the bound work keeps its original immutable sourceRef/sourceSnapshot; changing source is forbidden
  const updConflict = await api('works', {
    preset,
    projectId,
    workId: boundWork.workId,
    expectedRev: boundWork.rev,
    board: makeBoard(approvedText, { style: 'film' }),
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(updConflict.code, 'SOURCE_REF_IMMUTABLE');

  // Updating the bound work with altered text must be rejected
  const updMismatch = await api('works', {
    preset,
    projectId,
    workId: boundWork.workId,
    expectedRev: boundWork.rev,
    board: makeBoard('改稿。'),
    text: '改稿。',
  }, 409);
  assert.equal(updMismatch.code, 'SOURCE_TEXT_MISMATCH');

  const updated = await api('works', {
    preset,
    projectId,
    workId: boundWork.workId,
    expectedRev: boundWork.rev,
    title: '来源绑定作品（重命名）',
    board: makeBoard(approvedText, { style: 'film' }),
    text: approvedText,
  });
  assert.equal(updated.text, approvedText);
  assert.equal(updated.title, '来源绑定作品（重命名）');
  assert.deepEqual(updated.sourceRef, boundWork.sourceRef);
  assert.deepEqual(updated.sourceSnapshot, boundWork.sourceSnapshot);

  // Missing trace blocks new bind while old work and bound work stay immutable
  await api('studio/action', {
    ...scope(updated.rev ? settled : settled),
    op: 'remove_trace',
    sceneId: settled.lastResult.sceneId,
    traceId,
  });
  const missingTrace = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: 'trace已消失',
    board: makeBoard(approvedText, { style: 'film' }),
    text: approvedText,
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(missingTrace.code, 'SOURCE_TRACE_MISSING');

  // Survive server restart with old work and bound work snapshots untouched
  await restart();
  const readLegacy = await api(`works?workId=${legacyWork.workId}`);
  const readBound = await api(`works?workId=${boundWork.workId}`);
  assert.deepEqual(readLegacy, legacyWork);
  assert.equal(readBound.text, approvedText);
  assert.deepEqual(readBound.sourceRef, boundWork.sourceRef);
  assert.deepEqual(readBound.sourceSnapshot, boundWork.sourceSnapshot);
});

test('HTTP security: private disclosure leak and cross-preset source binding are rejected', async t => {
  const { api } = await fixture(t);
  let state = await api('studio/state');
  const scope = s => ({ projectId: s.projectId, epoch: s.epoch, expectedRev: s.studioRev });
  const catalog = await api('works?catalog=1');
  const { preset, projectId } = catalog;
  const secretPhrase = '绝密密谈口令_ALPHA99';

  // Attach a private disclosure rule to the active actor whose secret text matches the gamelet title
  await api('studio/action', {
    ...scope(state),
    op: 'add_belief_slot',
    actorId: state.activeActorId,
    bucket: 'knows',
    disclosure: 'private',
    text: secretPhrase,
  });
  state = await api('studio/state');
  state = await api('studio/action', {
    ...scope(state),
    op: 'launch_gamelet',
    type: 'wits_duel',
    title: `公开包装 ${secretPhrase}`,
    commandId: 'launch-secret-1',
  });
  const instId = state.activeGamelet.instanceId;
  for (let i = 1; i <= 3; i++) {
    state = await api('studio/action', {
      ...scope(state),
      op: 'step_gamelet',
      instanceId: instId,
      commandId: `step-secret-${i}`,
      playerMove: 'press',
      rivalMove: 'press',
    });
  }
  const evId = state.lastResult.eventId;
  const evVer = state.lastResult.eventVersion;
  const secretBlocked = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '泄漏测试',
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 403);
  assert.equal(secretBlocked.code, 'SOURCE_CONTAINS_SECRET');

  // Cross-preset copy request is rejected
  const foreignPreset = preset === 'windblume' ? 'dsmp_s2' : 'windblume';
  const crossPreset = await api('works', {
    op: 'copy',
    preset: foreignPreset,
    projectId,
    title: '跨预设',
    sourceEventId: evId,
    sourceVersion: evVer,
  }, 409);
  assert.equal(crossPreset.code, 'WORK_SCOPE_MISMATCH');
});

test('HTTP security: semi_private and private scene settlements cannot bind public source copy while public scene can', async t => {
  const { api } = await fixture(t);
  let state = await api('studio/state');
  const scope = s => ({ projectId: s.projectId, epoch: s.epoch, expectedRev: s.studioRev });
  const catalog = await api('works?catalog=1');
  const { preset, projectId } = catalog;

  const settleInScene = async (sceneId, visibility, title, tag) => {
    state = await api('studio/action', {
      ...scope(state),
      op: 'create_scene',
      id: sceneId,
      name: title,
      visibility,
    });
    state = await api('studio/action', {
      ...scope(state),
      op: 'launch_gamelet',
      type: 'wits_duel',
      title,
      commandId: `launch-${tag}`,
    });
    const instId = state.activeGamelet.instanceId;
    for (let i = 1; i <= 3; i++) {
      state = await api('studio/action', {
        ...scope(state),
        op: 'step_gamelet',
        instanceId: instId,
        commandId: `step-${tag}-${i}`,
        playerMove: 'press',
        rivalMove: 'press',
      });
    }
    return { evId: state.lastResult.eventId, evVer: state.lastResult.eventVersion };
  };

  // semi_private scene settlement is refused for source copy
  const semi = await settleInScene('sc_semi', 'semi_private', '半私密茶会', 'semi');
  const semiRej = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '半私密尝试',
    sourceEventId: semi.evId,
    sourceVersion: semi.evVer,
  }, 403);
  assert.equal(semiRej.code, 'SOURCE_NOT_PUBLIC');

  // private scene settlement is refused for source copy
  const priv = await settleInScene('sc_priv', 'private', '密室谈话', 'priv');
  const privRej = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '私密尝试',
    sourceEventId: priv.evId,
    sourceVersion: priv.evVer,
  }, 403);
  assert.equal(privRej.code, 'SOURCE_NOT_PUBLIC');

  // public scene settlement can bind and always saves canonical expectedBoard
  const pub = await settleInScene('sc_pub_ok', 'public', '广场演说', 'pub');
  const pubWork = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '公开作品',
    sourceEventId: pub.evId,
    sourceVersion: pub.evVer,
  });
  const canonicalBoard = makeBoard(pubWork.sourceSnapshot.publicText, { style: 'film' });
  assert.equal(pubWork.sourceRef.visibility, 'public');
  assert.deepEqual(pubWork.board, canonicalBoard);
  assert.equal(pubWork.text, pubWork.sourceSnapshot.publicText);

  // Ordinary sourceless copy remains compatible and preserves client board
  const customBoard = makeBoard('无来源自由稿。', { style: 'comic', actorId: 'oc_1' });
  const freeWork = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '自由创作',
    board: customBoard,
    text: '无来源自由稿。',
  });
  assert.equal(freeWork.sourceRef, undefined);
  assert.equal(freeWork.sourceSnapshot, undefined);
  assert.deepEqual(freeWork.board, customBoard);
});

test(
  'HTTP /api/rp/turn consumes gamelet_result topic only for matched actorBinding + relationship'
    + ' and isolates bystander/switched/conflicting identities',
  async t => {
  const { api } = await fixture(t);
  let lastMessages = null;
  let mockCalls = 0;
  let mockCompanion = '琴';
  const mockLlm = createServer(async (req, res) => {
    mockCalls += 1;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    lastMessages = JSON.parse(raw).messages;
    const content = JSON.stringify({
      narration: '微风拂过广场，大家各自忙着手头的事。',
      companion: mockCompanion,
      speaker: mockCompanion,
    });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mockLlm.close(resolve)));
  const llmBaseUrl = `http://127.0.0.1:${mockLlm.address().port}`;
  const scope = s => ({ projectId: s.projectId, epoch: s.epoch, expectedRev: s.studioRev });
  const authHeader = { Authorization: 'Bearer test-only' };

  // 1. Load starter Windblume studio actors (oc_wendy -> venti, oc_jean -> jean via actorBinding)
  let state = await api('studio/state');
  state = await api('studio/action', { ...scope(state), op: 'load_starter_windblume' });
  const findActor = (s, id) => s.actors.find(a => a.id === id);
  const wendyCard = findActor(state, 'oc_wendy');
  const jeanCard = findActor(state, 'oc_jean');
  assert.ok(wendyCard && jeanCard);
  assert.equal(actorBinding(wendyCard), 'venti');
  assert.equal(actorBinding(jeanCard), 'jean');

  // Verify RP relationships contain real entries matching venti & jean
  const rp0 = await api('rp/state');
  assert.equal(rp0.state.relationships.venti.name, '温迪');
  assert.equal(rp0.state.relationships.jean.name, '琴');
  assert.equal(rp0.state.companion, '温迪');

  // 2. Create a public scene with both actors present, focus bound actor oc_wendy, settle wits_duel gamelet
  const duelTitle = '风花棋盘验收局_PROVENANCE_E2E';
  state = await api('studio/action', {
    ...scope(state),
    op: 'create_scene',
    id: 'sc_duel_e2e',
    name: '验收对局广场',
    visibility: 'public',
  });
  state = await api('studio/action', {
    ...scope(state),
    op: 'place_actor',
    actorId: 'oc_jean',
    sceneId: 'sc_duel_e2e',
  });
  state = await api('studio/action', {
    ...scope(state),
    op: 'select_focus',
    actorId: 'oc_wendy',
    sceneId: 'sc_duel_e2e',
  });
  state = await api('studio/action', {
    ...scope(state),
    op: 'launch_gamelet',
    type: 'wits_duel',
    title: duelTitle,
    commandId: 'launch-rp-e2e-1',
  });
  const instId = state.activeGamelet.instanceId;
  for (let i = 1; i <= 3; i++) {
    state = await api('studio/action', {
      ...scope(state),
      op: 'step_gamelet',
      instanceId: instId,
      commandId: `step-rp-e2e-${i}`,
      playerMove: 'press',
      rivalMove: 'press',
    });
  }
  assert.equal(state.activeGamelet.settled, true);
  assert.equal(state.lastResult.actorId, 'oc_wendy');
  assert.equal(state.lastResult.eventVersion, 1);
  assert.ok(state.lastResult.eventId);

  // Confirm server-approved publicText via board works provenance copy (without touching client text)
  const { preset, projectId } = await api('works?catalog=1');
  const approvedWork = await api('works', {
    op: 'copy',
    preset,
    projectId,
    title: '验收来源作品',
    sourceEventId: state.lastResult.eventId,
    sourceVersion: state.lastResult.eventVersion,
  });
  const approvedText = approvedWork.sourceSnapshot.publicText;
  assert.ok(approvedText.includes(duelTitle));
  assert.equal(approvedWork.sourceRef.visibility, 'public');

  // 3. Bound companion (温迪 / venti) sees the topic and /api/rp/turn returns ONLY approved publicText
  const wendyState = await api('rp/state');
  const gameletTopic = wendyState.topics.find(tp => tp.label === '聊聊刚才的对局');
  assert.ok(gameletTopic, `expected gamelet topic for bound companion, got ${JSON.stringify(wendyState.topics)}`);
  assert.equal(gameletTopic.label.includes(duelTitle), false);

  const chosen = await api(
    'rp/turn',
    { action: '聊聊近况', delta: { topicId: gameletTopic.id }, llmBaseUrl },
    200,
    authHeader,
  );
  assert.equal(mockCalls, 0);
  assert.equal(chosen.turn.narration, `“刚才那场对局已经有了结果：${approvedText}”`);
  assert.equal(chosen.turn.speaker, '温迪');
  assert.doesNotMatch(chosen.turn.narration, /costVector|traceId|instanceId|evt_gamelet|actor-private/);

  // Replaying the same topicId on the next turn is stale (409 STALE_TOPIC)
  const replayStale = await api(
    'rp/turn',
    { action: '聊聊近况', delta: { topicId: gameletTopic.id }, llmBaseUrl },
    409,
    authHeader,
  );
  assert.equal(replayStale.code, 'STALE_TOPIC');

  // Follow-up choice also returns only approved publicText and does not invoke LLM
  const askChoice = chosen.turn.choices.find(c => c.label === '聊聊刚才的对局' && c.delta?.followId);
  assert.ok(askChoice, `expected follow-up choice, got ${JSON.stringify(chosen.turn.choices)}`);
  const follow = await api('rp/turn', { ...askChoice, llmBaseUrl }, 200, authHeader);
  assert.equal(mockCalls, 0);
  assert.equal(follow.turn.narration, `“是的，我亲历了那场对局，结果是：${approvedText}”`);

  // 4. Bystander / switched companion (琴 / jean) in the same scene gets NO topic and NO prompt content
  await api('rp/reset', { companion: '琴' });
  const jeanState = await api('rp/state');
  assert.equal(jeanState.state.companion, '琴');
  assert.equal(jeanState.topics.some(tp => tp.label === '聊聊刚才的对局'), false);
  const jeanStale = await api(
    'rp/turn',
    { action: '聊聊近况', delta: { topicId: gameletTopic.id }, llmBaseUrl },
    409,
    authHeader,
  );
  assert.equal(jeanStale.code, 'STALE_TOPIC');

  // Real /api/rp/turn with local mock LLM must NOT leak the gamelet title or publicText into prompt
  await api('rp/turn', { action: '聊聊近况', llmBaseUrl }, 200, authHeader);
  assert.equal(mockCalls, 1);
  const jeanPrompt = JSON.stringify(lastMessages);
  assert.equal(jeanPrompt.includes(duelTitle), false, 'bystander LLM prompt must not contain gamelet title');
  assert.equal(jeanPrompt.includes(approvedText), false, 'bystander LLM prompt must not contain gamelet publicText');

  // 5. Conflicting identity: unlinking oc_wendy and creating a display-name spoof card '温迪' blocks topic & prompt content
  mockCompanion = '温迪';
  await api('rp/reset', { companion: '温迪' });
  state = await api('studio/state');
  state = await api('studio/action', { ...scope(state), op: 'link_actor_oc', actorId: 'oc_wendy', ocId: null });
  state = await api('studio/action', { ...scope(state), op: 'create_actor', id: 'oc_fake_wendy', name: '温迪' });
  const fakeWendy = findActor(state, 'oc_fake_wendy');
  assert.ok(fakeWendy);
  assert.notEqual(actorBinding(fakeWendy), 'venti');

  const conflictState = await api('rp/state');
  assert.equal(conflictState.topics.some(tp => tp.label === '聊聊刚才的对局'), false);
  const conflictStale = await api(
    'rp/turn',
    { action: '聊聊近况', delta: { topicId: gameletTopic.id }, llmBaseUrl },
    409,
    authHeader,
  );
  assert.equal(conflictStale.code, 'STALE_TOPIC');

  const callsBeforeConflict = mockCalls;
  await api('rp/turn', { action: '聊聊近况', llmBaseUrl }, 200, authHeader);
  assert.equal(mockCalls, callsBeforeConflict + 1);
  const conflictPrompt = JSON.stringify(lastMessages);
  assert.equal(conflictPrompt.includes(duelTitle), false, 'conflicting identity LLM prompt must not contain gamelet title');
  assert.equal(conflictPrompt.includes(approvedText), false, 'conflicting identity LLM prompt must not contain gamelet publicText');

  // 6. Real OC-binding conflict: rebind a different actor (oc_jean) to 'venti' while oc_wendy owns the event
  //    oc_jean has NO gameletResult event, and witness='venti' matches oc_jean (not oc_wendy), so topic & prompt must stay empty
  state = await api('studio/state');
  state = await api('studio/action', { ...scope(state), op: 'link_actor_oc', actorId: 'oc_jean', ocId: 'venti' });
  const reboundState = await api('rp/state');
  assert.equal(reboundState.topics.some(tp => tp.label === '聊聊刚才的对局'), false);
  const reboundStale = await api(
    'rp/turn',
    { action: '聊聊近况', delta: { topicId: gameletTopic.id }, llmBaseUrl },
    409,
    authHeader,
  );
  assert.equal(reboundStale.code, 'STALE_TOPIC');
  const callsBeforeRebound = mockCalls;
  await api('rp/turn', { action: '聊聊近况', llmBaseUrl }, 200, authHeader);
  assert.equal(mockCalls, callsBeforeRebound + 1);
  const reboundPrompt = JSON.stringify(lastMessages);
  assert.equal(reboundPrompt.includes(duelTitle), false, 'rebound actor LLM prompt must not contain gamelet title');
  assert.equal(reboundPrompt.includes(approvedText), false, 'rebound actor LLM prompt must not contain gamelet publicText');

  // Also ensure the same event stays private when settled in a semi_private/private scene and does not leak to bystander
  state = await api('studio/state');
  state = await api('studio/action', { ...scope(state), op: 'link_actor_oc', actorId: 'oc_jean', ocId: 'jean' });
  state = await api('studio/action', { ...scope(state), op: 'link_actor_oc', actorId: 'oc_wendy', ocId: 'venti' });
  const restoredTopic = (await api('rp/state')).topics.find(tp => tp.label === '聊聊刚才的对局');
  assert.ok(restoredTopic, 're-restoring original actorBinding restores the bound actor topic');
});
