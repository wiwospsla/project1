import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  createStoryProcessState,
  ensureStoryWorkbenchState,
  storyProcessRevision,
  projectStoryForObserver,
  inspectCausalOrder,
  auditStoryProcess,
  resolveStoryWorkbench,
  planStoryEdit,
  applyStoryPlan,
  compileDirectorDraftFromStory,
  projectActivityEventCandidates,
  buildAdoptActivityEventPatch,
} from '../src/core/story_process.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { handleOcStoryRoute } from '../src/ui/routes/oc_story_routes.mjs';
import { handleBoard } from '../src/ui/routes/board_routes.mjs';

const require = createRequire(import.meta.url);

function createMemoryCtx() {
  const kv = new Map();
  const dbRows = new Map();
  const ctx = {
    db: {
      prepare(sql) {
        if (sql.includes('INSERT INTO rp_kv')) {
          return {
            run(key, value) {
              dbRows.set(key, value);
              kv.set(key, JSON.parse(value));
            },
          };
        }
        throw new Error(`unexpected sql: ${sql}`);
      },
    },
    getKv(key, fallback = null) {
      return kv.has(key) ? structuredClone(kv.get(key)) : fallback;
    },
    setKv(key, val) {
      kv.set(key, structuredClone(val));
    },
    getOcGraph() {
      return { nodes: [], edges: [], tick: 0 };
    },
    transaction(fn) {
      return fn();
    },
    sendJson(res, status, payload) {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    },
    async readBody(req) {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    },
  };
  return ctx;
}

async function startRouteServer(ctx) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await handleOcStoryRoute({
      method: req.method,
      pathname: url.pathname,
      request: req,
      response: res,
      ctx,
    });
    if (handled) return;
    if (url.pathname === '/api/works') {
      await handleBoard({ method: req.method, request: req, response: res, ctx, independent: true });
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const reqJson = async (method, p, body = null) => {
    const r = await fetch(base + p, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  return { server, reqJson };
}

test('core: editable facts, causal links distinct from presentation order, observer knowledge filtering', () => {
  const initial = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  assert.equal(initial.schema, 'p1.story_process.v2');
  assert.ok(initial.fabula.length >= 3);
  assert.ok(initial.causalLinks.length >= 2);

  // Author sees hidden facts and private causal links
  const authorView = projectStoryForObserver(initial, { observer: 'author' });
  assert.equal(authorView.hiddenFactCount, 0);
  const playerView = projectStoryForObserver(initial, { observer: 'player' });
  assert.ok(playerView.hiddenFactCount > 0, 'player must not see author-private facts');
  assert.ok(playerView.fabula.every((f) => f.public === true));
  assert.ok(playerView.causalLinks.every((l) => l.visibility === 'public'));

  // Preview presentation reorder without mutating original state or causal order
  const rev0 = storyProcessRevision(initial);
  const reorderPlan = planStoryEdit(initial, {
    op: 'set_presentation_order',
    order: ['f3', 'f2', 'f1'],
  }, { expectedStoryRev: rev0, observer: 'author' });
  assert.equal(reorderPlan.ok, true);
  assert.equal(reorderPlan.previewOnly, true);
  assert.equal(reorderPlan.diff.presentationChanged, true);
  assert.ok(reorderPlan.diff.invertedRevealDelta >= 0);
  assert.equal(reorderPlan.causalReportAfter.causalDistinctFromPresentation, true);
  // Ensure preview caused ZERO mutation
  assert.equal(storyProcessRevision(initial), rev0);

  // Apply reorder with version check & idempotent command replay
  const applied = applyStoryPlan(initial, {
    plan: reorderPlan.plan,
    commandId: 'cmd_reorder_1',
    expectedStoryRev: rev0,
    authorization: { observer: 'author' },
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.replayed, false);
  assert.deepEqual(applied.state.presentationOrder, ['f3', 'f2', 'f1']);
  // Causal links remain intact & distinct from presentation order
  const orderCheck = inspectCausalOrder(applied.state);
  assert.equal(orderCheck.causalDistinctFromPresentation, true);
  assert.ok(orderCheck.invertedReveals.length > 0);
  assert.deepEqual(applied.state.causalLinks, initial.causalLinks);

  // Undo restores previous presentation order
  const rev1 = storyProcessRevision(applied.state);
  const undoPlan = planStoryEdit(applied.state, { op: 'undo' }, { expectedStoryRev: rev1, observer: 'author' });
  assert.equal(undoPlan.ok, true);
  const undone = applyStoryPlan(applied.state, {
    plan: undoPlan.plan,
    commandId: 'cmd_undo_1',
    expectedStoryRev: rev1,
    authorization: { observer: 'author' },
  });
  assert.equal(undone.ok, true);
  assert.deepEqual(undone.state.presentationOrder, initial.presentationOrder);

  // Restricted knower sees only public facts plus facts explicitly shared with them
  const addSecretPlan = planStoryEdit(undone.state, {
    op: 'upsert_fact',
    id: 'f_secret_jean',
    tick: 4,
    fact: '只有琴知道的旧钥匙编号',
    visibility: 'restricted',
    knowers: ['jean'],
  }, { expectedStoryRev: storyProcessRevision(undone.state), observer: 'author' });
  const withSecret = applyStoryPlan(undone.state, {
    plan: addSecretPlan.plan,
    commandId: 'cmd_secret_1',
    expectedStoryRev: storyProcessRevision(undone.state),
    authorization: { observer: 'author' },
  });
  assert.equal(withSecret.ok, true);
  const jeanView = projectStoryForObserver(withSecret.state, { observer: 'jean' });
  const dilucView = projectStoryForObserver(withSecret.state, { observer: 'diluc' });
  assert.ok(jeanView.fabula.some((f) => f.id === 'f_secret_jean'));
  assert.ok(!dilucView.fabula.some((f) => f.id === 'f_secret_jean'));
});

test('core: standalone hand-authored mode, cycle warning, stale conflict, authorization guard & draft provenance', () => {
  let state = ensureStoryWorkbenchState({
    preset: 'windblume',
    standaloneMode: true,
    fabula: [
      { id: 'a', tick: 0, fact: '手写开场：信使敲响门扉。', public: true },
      { id: 'b', tick: 1, fact: '手写转折：封印 wax 碎裂。', public: true },
    ],
    causalLinks: [{ id: 'ab', from: 'a', to: 'b', kind: 'causes', visibility: 'public' }],
  });

  // Cycle link still previews with explicit warning
  const cycPlan = planStoryEdit(state, {
    op: 'upsert_causal_link',
    id: 'ba',
    from: 'b',
    to: 'a',
    kind: 'contradicts',
  }, { expectedStoryRev: storyProcessRevision(state), observer: 'author' });
  assert.equal(cycPlan.ok, true);
  assert.equal(cycPlan.diff.hasCycleAfter, true);
  assert.ok(cycPlan.warnings.some((w) => w.includes('环路')));

  // Non-author cannot plan or apply
  const deniedPlan = planStoryEdit(state, { op: 'upsert_fact', fact: '偷改' }, { observer: 'player' });
  assert.equal(deniedPlan.ok, false);
  assert.equal(deniedPlan.code, 'FORBIDDEN_OBSERVER');

  const deniedApply = applyStoryPlan(state, {
    plan: cycPlan.plan,
    commandId: 'cmd_denied',
    expectedStoryRev: storyProcessRevision(state),
    authorization: { observer: 'player' },
  });
  assert.equal(deniedApply.ok, false);
  assert.equal(deniedApply.code, 'AUTHORIZATION_REQUIRED');

  // Stale version conflict rejected
  const staleRes = applyStoryPlan(state, {
    plan: cycPlan.plan,
    commandId: 'cmd_stale',
    expectedStoryRev: 'sp_999_stale',
    authorization: { observer: 'author' },
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.code, 'STALE_STORY_PROCESS');

  // Compile director draft preserves standaloneMode and fact IDs provenance
  const draft = compileDirectorDraftFromStory(state, { title: '独立手写测试稿' });
  assert.equal(draft.ok, true);
  assert.equal(draft.sourceMeta.standaloneMode, true);
  assert.deepEqual(draft.sourceMeta.factIds, ['a', 'b']);
});

test('http: resolve/plan/apply idempotency, provider disable/replace/recover, undo & independent director work provenance', async () => {
  const ctx = createMemoryCtx();
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    // 1. Resolve author & player views
    const authRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.data.ok, true);
    const rev0 = authRes.data.storyRev;
    const epoch = authRes.data.epoch;
    const projectId = authRes.data.projectId;

    const plyRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'player' });
    assert.equal(plyRes.status, 200);
    assert.ok(plyRes.data.view.hiddenFactCount > 0);

    // 2. Plan fact addition (must NOT write to DB)
    const planRes = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: {
        op: 'upsert_fact',
        id: 'f_http_test',
        tick: 5,
        fact: 'HTTP 测试事实：钟声在子夜停顿了一拍。',
        visibility: 'public',
      },
    });
    assert.equal(planRes.status, 200);
    assert.equal(planRes.data.previewOnly, true);

    const checkNoWrite = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(checkNoWrite.data.storyRev, rev0);

    // 3. Apply plan once, then replay exact same commandId + projectId + epoch + payload
    const apply1 = await reqJson('POST', '/api/story-process/apply', {
      plan: planRes.data.plan,
      commandId: 'http_story_cmd_1',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.data.ok, true);
    assert.equal(apply1.data.replayed, false);
    const rev1 = apply1.data.storyRev;
    assert.notEqual(rev1, rev0);

    const applyReplay = await reqJson('POST', '/api/story-process/apply', {
      plan: planRes.data.plan,
      commandId: 'http_story_cmd_1',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(applyReplay.status, 200);
    assert.equal(applyReplay.data.replayed, true);
    assert.equal(applyReplay.data.storyRev, rev1);

    // 4. Conflicting payload with same commandId returns 409
    const conflictRes = await reqJson('POST', '/api/story-process/apply', {
      plan: { ...planRes.data.plan, planId: 'different_plan_id' },
      commandId: 'http_story_cmd_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(conflictRes.status, 409);

    // 5. Provider disable -> 503, replace v2 -> 409, recover -> 200
    await reqJson('POST', '/api/story-process/provider', { op: 'disable' });
    const disRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(disRes.status, 503);

    await reqJson('POST', '/api/story-process/provider', { op: 'replace', providerId: 'studio.story.alt', version: '2.0.0' });
    const repRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(repRes.status, 409);

    await reqJson('POST', '/api/story-process/provider', { op: 'recover' });
    const recRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.data.storyRev, rev1);

    // 6. Export draft and save as independent editable director work with provenance
    const draftRes = await reqJson('POST', '/api/story-process/export-draft', {
      title: '模块05-06联动作品',
      observer: 'author',
      exportMode: 'author_draft',
    });
    assert.equal(draftRes.status, 200);
    assert.ok(draftRes.data.text.includes('钟声在子夜停顿了一拍'));

    const workRes = await reqJson('POST', '/api/works', {
      op: 'copy',
      projectId: draftRes.data.projectId,
      preset: draftRes.data.preset,
      title: draftRes.data.title,
      text: draftRes.data.text,
      board: {
        version: 1,
        style: 'vn',
        shots: [{
          id: 's1', text: '第一镜', caption: '第一镜', speaker: '', camera: 'medium',
          duration: 3, wait: false, lock: false, sceneId: '', actorId: '', sound: '',
        }],
        resumed: [],
      },
      storyDraftRef: draftRes.data.sourceMeta,
    });
    assert.equal(workRes.status, 200);
    assert.equal(workRes.data.storyDraftProvenance.kind, 'story_process_draft');
    assert.equal(workRes.data.storyDraftProvenance.authorEditable, true);

    // Author can continue editing the independent work while provenance persists
    const editWork = await reqJson('POST', '/api/works', {
      workId: workRes.data.workId,
      projectId: draftRes.data.projectId,
      preset: draftRes.data.preset,
      expectedRev: workRes.data.rev,
      title: workRes.data.title,
      text: `${draftRes.data.text}\n作者追加台词`,
      board: workRes.data.board,
    });
    assert.equal(editWork.status, 200);
    assert.equal(editWork.data.rev, 2);
    assert.equal(editWork.data.storyDraftProvenance.storyRev, draftRes.data.sourceMeta.storyRev);

    // 7. Undo via plan+apply restores rev0 content
    const undoPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: { op: 'undo' },
    });
    assert.equal(undoPlan.status, 200);
    const undoApply = await reqJson('POST', '/api/story-process/apply', {
      plan: undoPlan.data.plan,
      commandId: 'http_story_undo_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(undoApply.status, 200);
    assert.ok(!undoApply.data.storyProcess.fabula.some((f) => f.id === 'f_http_test'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('security: tampered plan with unchanged planId is rejected without mutating state or receipts', async () => {
  const ctx = createMemoryCtx();
  const receiptKey = (projectId, cmdId) => JSON.stringify(['story-process-receipt-v1', projectId, cmdId]);
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    const authRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    const rev0 = authRes.data.storyRev;
    const epoch = authRes.data.epoch;
    const projectId = authRes.data.projectId;
    const stateBefore = ctx.getKv('story_process_state');

    const planned = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      seed: 'tamper-seed-1',
      patch: {
        op: 'upsert_fact',
        id: 'f_orig',
        tick: 6,
        fact: '原始内容：门扉保持紧闭。',
        visibility: 'public',
      },
    });
    assert.equal(planned.status, 200);
    const validPlan = planned.data.plan;

    // Tampered cases all keep the original planId intact.
    const tamperedCases = [
      ['modified patch', { ...validPlan, input: { ...validPlan.input, patch: { ...validPlan.input.patch, fact: '篡改内容：强制改写' } } }],
      ['modified ref', { ...validPlan, ref: { ...validPlan.ref, id: 'other_story' } }],
      ['modified scope', { ...validPlan, scope: 'other_scope' }],
      ['modified providerId', { ...validPlan, providerId: 'evil.provider' }],
      ['modified providerVersion', { ...validPlan, providerVersion: '9.9.9' }],
      ['modified ruleVersion', { ...validPlan, ruleVersion: '9.9.9' }],
      ['modified seed', { ...validPlan, seed: 'evil-seed' }],
      ['modified at', { ...validPlan, at: validPlan.at + 1 }],
    ];

    for (let i = 0; i < tamperedCases.length; i += 1) {
      const [label, forgedPlan] = tamperedCases[i];
      const cmdId = `tamper_cmd_${i}`;
      const res = await reqJson('POST', '/api/story-process/apply', {
        plan: forgedPlan,
        commandId: cmdId,
        projectId,
        epoch,
        expectedStoryRev: rev0,
        authorization: { observer: 'author' },
      });
      assert.equal(res.status, 409, `${label} must be rejected with 409`);
      assert.equal(res.data.code, 'PLAN_TAMPERED', `${label} must return PLAN_TAMPERED`);
      assert.equal(ctx.getKv(receiptKey(projectId, cmdId)), null, `${label} must not persist receipt`);
      assert.deepEqual(ctx.getKv('story_process_state'), stateBefore, `${label} must not mutate state`);
    }

    // Core direct call also rejects forged plan with unchanged planId
    const initial = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
    const corePlan = planStoryEdit(initial, {
      op: 'upsert_fact',
      id: 'f_core_orig',
      fact: '原核心事实',
    }, { expectedStoryRev: storyProcessRevision(initial), observer: 'author' });
    const coreTampered = {
      ...corePlan.plan,
      input: { ...corePlan.plan.input, patch: { ...corePlan.plan.input.patch, fact: '被篡改的核心事实' } },
    };
    const coreRes = applyStoryPlan(initial, {
      plan: coreTampered,
      commandId: 'core_tamper_1',
      expectedStoryRev: storyProcessRevision(initial),
      authorization: { observer: 'author' },
    });
    assert.equal(coreRes.ok, false);
    assert.equal(coreRes.code, 'PLAN_TAMPERED');
    assert.equal(storyProcessRevision(coreRes.state), storyProcessRevision(initial));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('security: apply requires current projectId/epoch, rejects unauthorized replay, fingerprints full payload', async () => {
  const ctx = createMemoryCtx();
  ctx.setKv('rp_projects_index', { activeId: 'proj_a' });
  ctx.setKv('rp_run_epoch', 'epoch_1');
  const receiptKey = (projectId, cmdId) => JSON.stringify(['story-process-receipt-v1', projectId, cmdId]);
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    const authRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    const rev0 = authRes.data.storyRev;
    const planRes = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: { op: 'upsert_fact', id: 'f_scope_1', tick: 7, fact: '作用域测试事实', visibility: 'public' },
    });
    assert.equal(planRes.status, 200);
    const plan = planRes.data.plan;

    // Missing projectId -> 400
    const noProj = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_missing_proj', epoch: 'epoch_1', expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(noProj.status, 400);
    assert.equal(noProj.data.code, 'PROJECT_ID_REQUIRED');

    // Wrong projectId -> 409 STALE_PROJECT
    const wrongProj = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_wrong_proj', projectId: 'proj_other', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(wrongProj.status, 409);
    assert.equal(wrongProj.data.code, 'STALE_PROJECT');

    // Missing epoch -> 400
    const noEpoch = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_missing_epoch', projectId: 'proj_a', expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(noEpoch.status, 400);
    assert.equal(noEpoch.data.code, 'EPOCH_REQUIRED');

    // Stale epoch -> 409 STALE_RUN
    const staleEpoch = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_stale_epoch', projectId: 'proj_a', epoch: 'epoch_old',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(staleEpoch.status, 409);
    assert.equal(staleEpoch.data.code, 'STALE_RUN');

    // Nothing mutated or persisted yet
    assert.equal(ctx.getKv('story_process_state'), null);

    // Valid commit
    const okApply = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(okApply.status, 200);
    assert.equal(okApply.data.replayed, false);
    const rev1 = okApply.data.storyRev;
    const receiptBefore = ctx.getKv(receiptKey('proj_a', 'cmd_replay_sec'));

    // Exact replay after state advanced still returns 200 replayed:true (before expectedStoryRev check)
    const goodReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(goodReplay.status, 200);
    assert.equal(goodReplay.data.replayed, true);
    assert.equal(goodReplay.data.storyRev, rev1);

    // Unauthorized replay with same commandId MUST be rejected with 403
    const unauthReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'player' },
    });
    assert.equal(unauthReplay.status, 403);
    assert.equal(unauthReplay.data.code, 'AUTHORIZATION_REQUIRED');

    // Same commandId with changed expectedStoryRev -> 409 COMMAND_CONFLICT (payload fingerprint includes expectedStoryRev)
    const changedRevReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev1, authorization: { observer: 'author' },
    });
    assert.equal(changedRevReplay.status, 409);
    assert.equal(changedRevReplay.data.code, 'COMMAND_CONFLICT');

    // Same commandId with extra authorization metadata -> 409 COMMAND_CONFLICT (payload fingerprint includes full authorization)
    const changedAuthReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author', role: 'extra' },
    });
    assert.equal(changedAuthReplay.status, 409);
    assert.equal(changedAuthReplay.data.code, 'COMMAND_CONFLICT');

    // Stale project / epoch replay must be rejected even if commandId existed
    ctx.setKv('rp_projects_index', { activeId: 'proj_b' });
    const staleProjReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(staleProjReplay.status, 409);
    assert.equal(staleProjReplay.data.code, 'STALE_PROJECT');

    ctx.setKv('rp_projects_index', { activeId: 'proj_a' });
    ctx.setKv('rp_run_epoch', 'epoch_2');
    const staleEpochReplay = await reqJson('POST', '/api/story-process/apply', {
      plan, commandId: 'cmd_replay_sec', projectId: 'proj_a', epoch: 'epoch_1',
      expectedStoryRev: rev0, authorization: { observer: 'author' },
    });
    assert.equal(staleEpochReplay.status, 409);
    assert.equal(staleEpochReplay.data.code, 'STALE_RUN');

    // Receipt in storage remained unchanged throughout failed replays
    assert.deepEqual(ctx.getKv(receiptKey('proj_a', 'cmd_replay_sec')), receiptBefore);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('security: public/actor export never leaks scriptDraft, hidden facts, or private provenance metadata', async () => {
  const secretFact = '绝对机密：黑塔暗门的真实暗号是赤风。';
  const draftSecret = '作者私密草稿：不要在公开分享稿中泄漏这段内容。';
  const state = ensureStoryWorkbenchState({
    preset: 'windblume',
    scriptDraft: draftSecret,
    provenance: { mode: 'hybrid', linkedWorldNodeId: 'secret_node_99', linkedActorId: 'secret_actor_7' },
    fabula: [
      { id: 'pub_1', tick: 0, fact: '公开事实：广场挂满风之花。', visibility: 'public', public: true },
      { id: 'priv_1', tick: 1, fact: secretFact, visibility: 'author', public: false },
      { id: 'rest_1', tick: 2, fact: '琴独知线索：钟楼钥匙缺一齿。', visibility: 'restricted', public: false, knowers: ['jean'] },
    ],
    causalLinks: [
      { id: 'l_priv', from: 'priv_1', to: 'pub_1', kind: 'enables', visibility: 'author' },
    ],
  });

  // Author draft export keeps full author-editable draft & provenance
  const authorDraft = compileDirectorDraftFromStory(state, { observer: 'author', exportMode: 'author_draft' });
  assert.equal(authorDraft.ok, true);
  assert.equal(authorDraft.exportMode, 'author_draft');
  assert.equal(authorDraft.sourceMeta.kind, 'story_process_draft');
  assert.ok(authorDraft.sourceMeta.storyRev);
  assert.ok(authorDraft.text.includes(secretFact));

  // Public share export requested by player/public or author(public_share) NEVER leaks hidden facts/scriptDraft/private provenance
  const publicShare = compileDirectorDraftFromStory(state, { observer: 'player', factIds: ['priv_1'] });
  assert.equal(publicShare.ok, false);
  assert.equal(publicShare.code, 'NO_SHAREABLE_PUBLIC_FACTS');

  const publicOk = compileDirectorDraftFromStory(state, { observer: 'author', exportMode: 'public_share' });
  assert.equal(publicOk.ok, true);
  assert.equal(publicOk.exportMode, 'public_share');
  assert.equal(publicOk.sourceMeta.kind, 'story_process_public_share');
  assert.ok(!publicOk.text.includes(secretFact));
  assert.ok(!publicOk.text.includes(draftSecret));
  assert.ok(!publicOk.text.includes('钟楼钥匙'));
  assert.equal(publicOk.sourceMeta.hiddenFactExcluded, undefined);
  assert.equal(publicOk.sourceMeta.storyRev, undefined);
  assert.equal(publicOk.sourceMeta.causalLinkCount, undefined);

  // Restricted actor view strips private provenance metadata and hides other secrets
  const jeanView = projectStoryForObserver(state, { observer: 'jean' });
  assert.ok(!jeanView.scriptDraft.includes(draftSecret));
  assert.ok(!jeanView.scriptDraft.includes(secretFact));
  assert.equal(jeanView.provenance.linkedWorldNodeId, undefined);
  assert.equal(jeanView.provenance.linkedActorId, undefined);

  // Player cannot escalate exportMode to author_draft
  const deniedMode = compileDirectorDraftFromStory(state, { observer: 'player', exportMode: 'author_draft' });
  assert.equal(deniedMode.ok, false);
  assert.equal(deniedMode.code, 'FORBIDDEN_EXPORT_MODE');

  // Verify HTTP endpoint enforces the same separation
  const ctx = createMemoryCtx();
  ctx.setKv('story_process_state', state);
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    const denyRes = await reqJson('POST', '/api/story-process/export-draft', { observer: 'player', exportMode: 'author_draft' });
    assert.equal(denyRes.status, 403);

    const shareRes = await reqJson('POST', '/api/story-process/export-draft', { observer: 'player' });
    assert.equal(shareRes.status, 200);
    assert.equal(shareRes.data.exportMode, 'public_share');
    assert.ok(!shareRes.data.text.includes(secretFact));
    assert.ok(!shareRes.data.text.includes(draftSecret));
    assert.equal(shareRes.data.epoch, undefined);
    assert.equal(shareRes.data.sourceMeta.hiddenFactExcluded, undefined);

    const fallbackLeak = await reqJson('POST', '/api/story-process/export-draft', { observer: 'player', factIds: ['priv_1'] });
    assert.equal(fallbackLeak.status, 400);
    assert.equal(fallbackLeak.data.code, 'NO_SHAREABLE_PUBLIC_FACTS');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test(
  'bridge: public committed activity event -> candidate -> author preview -> apply with provenance -> replay once -> export',
  async () => {
  const studio = createEmptyStudioState();
  studio.preset = 'windblume';
  studio.scenes.sc_pub = {
    id: 'sc_pub',
    name: '风花广场',
    visibility: 'public',
    occupants: ['oc_1'],
    traces: [{ id: 'tr_pub_1', kind: 'activity_outcome', text: '公开钟声余韵' }],
    dynamics: { stocks: {}, switches: {}, history: [] },
  };
  studio.scenes.sc_priv = {
    id: 'sc_priv',
    name: '密室',
    visibility: 'private',
    occupants: ['oc_1'],
    traces: [{ id: 'tr_priv_1', kind: 'activity_outcome', text: '私密档案' }],
    dynamics: { stocks: {}, switches: {}, history: [] },
  };
  studio.gameletEvents = [
    {
      id: 'evt_act_pub',
      version: 2,
      kind: 'activity_result',
      actorId: 'oc_1',
      sceneId: 'sc_pub',
      traceId: 'tr_pub_1',
      preset: 'windblume',
      tick: 9,
      title: '广场合唱',
      summary: '广场合唱圆满落幕',
      publicText: '公开活动结果：风花广场合唱圆满落幕。',
      visibility: 'public',
    },
    {
      id: 'evt_act_priv',
      version: 1,
      kind: 'activity_result',
      actorId: 'oc_1',
      sceneId: 'sc_priv',
      traceId: 'tr_priv_1',
      preset: 'windblume',
      tick: 10,
      title: '密室私谈',
      summary: '私密结果',
      publicText: '密室私谈绝不可泄漏给玩家。',
      visibility: 'actor-private',
    },
    {
      id: 'evt_act_no_trace',
      version: 1,
      kind: 'activity_result',
      actorId: 'oc_1',
      sceneId: 'sc_pub',
      traceId: 'tr_missing',
      preset: 'windblume',
      tick: 11,
      title: '缺痕迹事件',
      summary: '无痕迹',
      publicText: '缺少痕迹来源的事件不可采纳。',
      visibility: 'public',
    },
    {
      id: 'evt_act_other_preset',
      version: 1,
      kind: 'activity_result',
      actorId: 'oc_1',
      sceneId: 'sc_pub',
      traceId: 'tr_pub_1',
      preset: 'dsmp_s2',
      tick: 12,
      title: '跨剧本事件',
      summary: '跨剧本',
      publicText: '跨剧本事件不应出现。',
      visibility: 'public',
    },
  ];

  // Core candidate projection: non-author sees only public & canSave events in scope
  const baseStory = ensureStoryWorkbenchState(createStoryProcessState('windblume'));
  const authorCands = projectActivityEventCandidates(studio, { observer: 'author', preset: 'windblume', storyState: baseStory });
  assert.equal(authorCands.length, 3, 'author sees in-scope events excluding other preset');
  assert.equal(authorCands.find((c) => c.eventId === 'evt_act_pub')?.adoptable, true);
  assert.equal(authorCands.find((c) => c.eventId === 'evt_act_priv')?.adoptable, false);
  assert.equal(authorCands.find((c) => c.eventId === 'evt_act_no_trace')?.adoptable, false);

  const playerCands = projectActivityEventCandidates(studio, { observer: 'player', preset: 'windblume', storyState: baseStory });
  assert.deepEqual(playerCands.map((c) => c.eventId), ['evt_act_pub']);
  assert.equal(playerCands[0].adoptable, false);

  const missingProviderCands = projectActivityEventCandidates(null, { observer: 'author', preset: 'windblume', storyState: baseStory });
  assert.deepEqual(missingProviderCands, []);

  // Build patch ignores client-only extras and rejects non-public
  assert.equal(buildAdoptActivityEventPatch(authorCands.find((c) => c.eventId === 'evt_act_priv'), baseStory).ok, false);

  // HTTP route end-to-end
  const ctx = createMemoryCtx();
  ctx.setKv('rp_mainline_state', { preset: 'windblume' });
  ctx.setKv('unified_studio_state', studio);
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    // Missing provider fallback verified on fresh context separately below; here studio is present.
    const resAuthor = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(resAuthor.status, 200);
    assert.ok(resAuthor.data.activityCandidates.some((c) => c.eventId === 'evt_act_pub' && c.adoptable === true));
    const rev0 = resAuthor.data.storyRev;
    const epoch = resAuthor.data.epoch;
    const projectId = resAuthor.data.projectId;

    const resPlayer = await reqJson('POST', '/api/story-process/resolve', { observer: 'player' });
    assert.equal(resPlayer.status, 200);
    assert.deepEqual(resPlayer.data.activityCandidates.map((c) => c.eventId), ['evt_act_pub']);

    // Non-author cannot plan adoption
    const denyPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'player',
      expectedStoryRev: rev0,
      patch: { op: 'adopt_activity_event', eventId: 'evt_act_pub', version: 2 },
    });
    assert.equal(denyPlan.status, 403);
    assert.equal(denyPlan.data.code, 'FORBIDDEN_OBSERVER');

    // Author cannot adopt private event
    const privPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: { op: 'adopt_activity_event', eventId: 'evt_act_priv', version: 1 },
    });
    assert.equal(privPlan.status, 400);

    // Author plans adoption with client-supplied spoofed text -> server ignores client text!
    const adoptPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: {
        op: 'adopt_activity_event',
        eventId: 'evt_act_pub',
        version: 2,
        fact: '客户端伪造正文',
        source: { type: 'spoofed', id: 'fake@99' },
      },
    });
    assert.equal(adoptPlan.status, 200);
    assert.equal(adoptPlan.data.previewOnly, true);
    assert.equal(adoptPlan.data.plan.input.patch.fact, '公开活动结果：风花广场合唱圆满落幕。');
    assert.equal(adoptPlan.data.plan.input.patch.source.type, 'activity_event');
    assert.equal(adoptPlan.data.plan.input.patch.source.id, 'evt_act_pub@2');

    // Plan is strictly read-only: storyRev unchanged
    const revCheck = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(revCheck.data.storyRev, rev0);

    // Apply once
    const apply1 = await reqJson('POST', '/api/story-process/apply', {
      plan: adoptPlan.data.plan,
      commandId: 'cmd_adopt_act_1',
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
      (f) => f?.source?.type === 'activity_event' && f?.source?.id === 'evt_act_pub@2',
    );
    assert.ok(adoptedFact, 'adopted fact must preserve activity_event provenance');
    assert.equal(adoptedFact.fact, '公开活动结果：风花广场合唱圆满落幕。');

    // Repeated same command replays once without advancing rev or duplicating facts
    const applyReplay = await reqJson('POST', '/api/story-process/apply', {
      plan: adoptPlan.data.plan,
      commandId: 'cmd_adopt_act_1',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(applyReplay.status, 200);
    assert.equal(applyReplay.data.replayed, true);
    assert.equal(applyReplay.data.storyRev, rev1);

    // Re-planning adoption of already adopted event is blocked to avoid duplicates
    const dupPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: { op: 'adopt_activity_event', eventId: 'evt_act_pub', version: 2 },
    });
    assert.equal(dupPlan.status, 409);
    assert.equal(dupPlan.data.code, 'ALREADY_ADOPTED');

    const resAfter = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    const pubAfter = resAfter.data.activityCandidates.find((c) => c.eventId === 'evt_act_pub');
    assert.equal(pubAfter.alreadyAdopted, true);
    assert.equal(pubAfter.adoptable, false);

    // Export director draft includes adopted public fact
    const exported = await reqJson('POST', '/api/story-process/export-draft', {
      observer: 'author',
      exportMode: 'author_draft',
      title: '活动联动导出',
    });
    assert.equal(exported.status, 200);
    assert.ok(exported.data.text.includes('风花广场合唱圆满落幕'));

    // Public share export also sees the public adopted fact without private event leak
    const publicExport = await reqJson('POST', '/api/story-process/export-draft', {
      observer: 'player',
      exportMode: 'public_share',
    });
    assert.equal(publicExport.status, 200);
    assert.ok(publicExport.data.text.includes('风花广场合唱圆满落幕'));
    assert.ok(!publicExport.data.text.includes('密室私谈'));
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Missing studio provider returns empty candidates while standalone story still resolves
  const emptyCtx = createMemoryCtx();
  const emptySrv = await startRouteServer(emptyCtx);
  try {
    const res = await emptySrv.reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.activityCandidates, []);
    assert.ok(res.data.view.fabula.length >= 1);
  } finally {
    await new Promise((r) => emptySrv.server.close(r));
  }
});

test(
  'reconnect causal link: preview zero-write, apply persists new endpoint '
  + 'without altering presentation order, replay once, stale rejects',
  async () => {
  const ctx = createMemoryCtx();
  const { server, reqJson } = await startRouteServer(ctx);
  try {
    const authRes = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(authRes.status, 200);
    const rev0 = authRes.data.storyRev;
    const epoch = authRes.data.epoch;
    const projectId = authRes.data.projectId;
    const order0 = authRes.data.view.presentationOrder;
    const targetLink = authRes.data.view.causalLinks.find((l) => l.id === 'cl_f1_f2');
    assert.ok(targetLink, 'default link cl_f1_f2 should exist');
    assert.equal(targetLink.from, 'f1');
    assert.equal(targetLink.to, 'f2');

    // Add a 4th fact f4 so we can reconnect cl_f1_f2 -> (f1 -> f4) without self-loop or colliding with existing edges
    const addPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev0,
      patch: { op: 'upsert_fact', id: 'f4', tick: 3, fact: 'Reconnect 目标节点：灯塔钟声敲响。', visibility: 'public' },
    });
    assert.equal(addPlan.status, 200);
    const addApplied = await reqJson('POST', '/api/story-process/apply', {
      plan: addPlan.data.plan,
      commandId: 'cmd_reconnect_add_f4',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(addApplied.status, 200);
    const rev1 = addApplied.data.storyRev;
    const orderAfterAdd = addApplied.data.storyProcess.presentationOrder;
    assert.deepEqual(orderAfterAdd.slice(0, order0.length), order0);

    // Self-loop reconnect is rejected cleanly without mutating state
    const selfLoopPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'upsert_causal_link',
        id: targetLink.id,
        from: 'f1',
        to: 'f1',
        kind: targetLink.kind,
        visibility: targetLink.visibility,
        note: targetLink.note,
      },
    });
    assert.equal(selfLoopPlan.status, 400);
    assert.equal(selfLoopPlan.data.code, 'INVALID_CAUSAL_LINK');

    // Preview reconnect of existing link endpoint (f1 -> f2 becomes f1 -> f4)
    const reconnectPlan = await reqJson('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: rev1,
      patch: {
        op: 'upsert_causal_link',
        id: targetLink.id,
        from: targetLink.from,
        to: 'f4',
        kind: targetLink.kind,
        visibility: targetLink.visibility,
        note: targetLink.note,
      },
    });
    assert.equal(reconnectPlan.status, 200);
    assert.equal(reconnectPlan.data.previewOnly, true);
    assert.equal(reconnectPlan.data.diff.presentationChanged, false, 'reconnect must keep presentation order untouched');
    assert.equal(reconnectPlan.data.diff.linkDelta, 0, 'reconnecting an existing link must update it in place');

    // Preview must NOT mutate storyRev or stored edge
    const afterPreview = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(afterPreview.data.storyRev, rev1);
    assert.equal(afterPreview.data.view.causalLinks.find((l) => l.id === targetLink.id)?.to, 'f2');

    // Stale version apply is rejected without mutating
    const staleApply = await reqJson('POST', '/api/story-process/apply', {
      plan: reconnectPlan.data.plan,
      commandId: 'cmd_reconnect_stale',
      projectId,
      epoch,
      expectedStoryRev: rev0,
      authorization: { observer: 'author' },
    });
    assert.equal(staleApply.status, 409);
    assert.equal(staleApply.data.code, 'STALE_STORY_PROCESS');

    // Confirm apply persists reconnected edge while preserving presentation order
    const apply1 = await reqJson('POST', '/api/story-process/apply', {
      plan: reconnectPlan.data.plan,
      commandId: 'cmd_reconnect_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(apply1.status, 200);
    assert.equal(apply1.data.replayed, false);
    const rev2 = apply1.data.storyRev;
    assert.notEqual(rev2, rev1);
    const updatedLink = apply1.data.storyProcess.causalLinks.find((l) => l.id === targetLink.id);
    assert.equal(updatedLink?.from, 'f1');
    assert.equal(updatedLink?.to, 'f4');
    assert.deepEqual(apply1.data.storyProcess.presentationOrder, orderAfterAdd);

    // Same command replay executes once (idempotent)
    const replay = await reqJson('POST', '/api/story-process/apply', {
      plan: reconnectPlan.data.plan,
      commandId: 'cmd_reconnect_1',
      projectId,
      epoch,
      expectedStoryRev: rev1,
      authorization: { observer: 'author' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.storyRev, rev2);

    // Re-resolving confirms persisted edge and old unrelated link untouched
    const persisted = await reqJson('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(persisted.data.storyRev, rev2);
    assert.equal(persisted.data.view.causalLinks.find((l) => l.id === targetLink.id)?.to, 'f4');
    assert.equal(persisted.data.view.causalLinks.find((l) => l.id === 'cl_f2_f3')?.from, 'f2');
    assert.equal(persisted.data.view.causalLinks.find((l) => l.id === 'cl_f2_f3')?.to, 'f3');
    assert.deepEqual(persisted.data.view.presentationOrder, orderAfterAdd);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test(
  'causal temporal validation: detects tick reversal (232 -> 0), allows valid/equal/unknown ticks and flashback presentation order',
  () => {
  // 1. Inverted causal link: later tick 232 causes earlier tick 0
  const base = createStoryProcessState('windblume');
  const invertedState = ensureStoryWorkbenchState({
    ...base,
    fabula: [
      { id: 'f_early', tick: 0, fact: '最初发生的事件。', public: true },
      { id: 'f_late', tick: 232, fact: '很久之后发生的事件。', public: true },
      { id: 'f_same', tick: 232, fact: '同拍并列事件。', public: true },
      { id: 'f_unknown', tick: null, fact: '时间未知事件。', public: true },
    ],
    causalLinks: [
      { id: 'cl_back', from: 'f_late', to: 'f_early', kind: 'causes', visibility: 'public' },
      { id: 'cl_equal', from: 'f_late', to: 'f_same', kind: 'enables', visibility: 'public' },
    ],
    presentationOrder: ['f_early', 'f_late', 'f_same', 'f_unknown'],
  });
  const report = inspectCausalOrder(invertedState);
  assert.equal(report.hasCycle, false, 'DAG without cycle must keep hasCycle false');
  assert.equal(report.hasTemporalAnomaly, true);
  assert.equal(report.temporalAnomalies.length, 1);
  assert.deepEqual(report.temporalAnomalies[0].linkId, 'cl_back');
  assert.equal(report.temporalAnomalies[0].from, 'f_late');
  assert.equal(report.temporalAnomalies[0].to, 'f_early');
  assert.equal(report.temporalAnomalies[0].fromTick, 232);
  assert.equal(report.temporalAnomalies[0].toTick, 0);
  assert.ok(report.temporalAnomalies[0].reason.includes('232'));
  assert.ok(report.temporalAnomalies[0].reason.includes('0'));

  // auditStoryProcess emits CAUSAL_TIME_REVERSED with separate temporal data
  const audit = auditStoryProcess(invertedState);
  assert.equal(audit.temporalAnomalyCount, 1);
  assert.equal(audit.temporalAnomalies.length, 1);
  const revWarn = audit.warnings.find((w) => w.code === 'CAUSAL_TIME_REVERSED');
  assert.ok(revWarn, 'audit warnings must include CAUSAL_TIME_REVERSED');
  assert.equal(revWarn.fromTick, 232);
  assert.equal(revWarn.toTick, 0);
  assert.equal(revWarn.linkId, 'cl_back');

  // resolveStoryWorkbench exposes separate temporal report to author, counts only to player
  const authorResolved = resolveStoryWorkbench(invertedState, { observer: 'author' });
  assert.equal(authorResolved.causalReport.hasTemporalAnomaly, true);
  assert.equal(authorResolved.causalReport.temporalAnomalies.length, 1);
  assert.ok(authorResolved.audit.warnings.some((w) => w.code === 'CAUSAL_TIME_REVERSED'));
  const playerResolved = resolveStoryWorkbench(invertedState, { observer: 'player' });
  assert.equal(playerResolved.causalReport.hasTemporalAnomaly, true);
  assert.equal(playerResolved.causalReport.temporalAnomalyCount, 1);
  assert.equal(playerResolved.causalReport.temporalAnomalies, undefined);
  assert.equal(playerResolved.audit.warnings, undefined);

  // planStoryEdit warns when adding a temporally inverted causal link
  const validStart = ensureStoryWorkbenchState({
    ...base,
    fabula: [
      { id: 'f_early', tick: 0, fact: '最初发生的事件。', public: true },
      { id: 'f_late', tick: 232, fact: '很久之后发生的事件。', public: true },
    ],
    causalLinks: [],
    presentationOrder: ['f_early', 'f_late'],
  });
  const backPlan = planStoryEdit(validStart, {
    op: 'upsert_causal_link',
    id: 'cl_back_plan',
    from: 'f_late',
    to: 'f_early',
    kind: 'causes',
  }, { expectedStoryRev: storyProcessRevision(validStart), observer: 'author' });
  assert.equal(backPlan.ok, true);
  assert.equal(backPlan.diff.hasTemporalAnomalyAfter, true);
  assert.equal(backPlan.diff.temporalAnomalyDelta, 1);
  assert.ok(backPlan.warnings.some((w) => w.includes('CAUSAL_TIME_REVERSED')));

  // 2. Valid chronology with flashback presentation order must NOT trigger temporal anomaly warning
  const flashbackState = ensureStoryWorkbenchState({
    ...base,
    fabula: [
      { id: 'f_a', tick: 0, fact: '起因：旧约立下。', public: true },
      { id: 'f_b', tick: 10, fact: '结果：今夜履行。', public: true },
      { id: 'f_c', tick: 10, fact: '同拍旁证：钟声响起。', public: true },
    ],
    causalLinks: [
      { id: 'cl_ab', from: 'f_a', to: 'f_b', kind: 'causes', visibility: 'public' },
      { id: 'cl_bc', from: 'f_b', to: 'f_c', kind: 'enables', visibility: 'public' },
    ],
    presentationOrder: ['f_b', 'f_c', 'f_a'],
  });
  const fbReport = inspectCausalOrder(flashbackState);
  assert.equal(fbReport.hasCycle, false);
  assert.equal(fbReport.hasTemporalAnomaly, false);
  assert.equal(fbReport.temporalAnomalies.length, 0);
  assert.ok(fbReport.invertedReveals.length > 0, 'flashback presentation reversal is still tracked separately');
  assert.equal(fbReport.causalDistinctFromPresentation, true);
  const fbAudit = auditStoryProcess(flashbackState);
  assert.equal(fbAudit.temporalAnomalyCount, 0);
  assert.ok(!fbAudit.warnings.some((w) => w.code === 'CAUSAL_TIME_REVERSED'));

  // 3. Unknown / non-finite raw tick must NOT trigger false temporal anomaly
  const unknownTickRaw = {
    ...base,
    fabula: [
      { id: 'u_late', tick: 232, fact: '已知晚拍事件。', public: true },
      { id: 'u_unknown', tick: undefined, fact: '未知拍号事件。', public: true },
      { id: 'u_nan', tick: Number.NaN, fact: '非有限拍号事件。', public: true },
    ],
    causalLinks: [
      { id: 'cl_u1', from: 'u_late', to: 'u_unknown', kind: 'causes', visibility: 'public' },
      { id: 'cl_u2', from: 'u_late', to: 'u_nan', kind: 'causes', visibility: 'public' },
    ],
    presentationOrder: ['u_late', 'u_unknown', 'u_nan'],
  };
  const unknownReport = inspectCausalOrder(unknownTickRaw);
  assert.equal(unknownReport.hasTemporalAnomaly, false);
  assert.equal(unknownReport.temporalAnomalies.length, 0);
  const unknownResolved = resolveStoryWorkbench(unknownTickRaw, { observer: 'author' });
  assert.equal(unknownResolved.causalReport.hasTemporalAnomaly, false);
  assert.equal(unknownResolved.audit.temporalAnomalyCount, 0);
});
