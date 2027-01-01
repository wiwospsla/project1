// test/p1-module-11-preference-quality.test.mjs
// Real API + local mock prompt capture tests for Module 11 author preference & quality workflow.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  createEmptyPreferenceStore,
  applyPreferenceCommand,
  resolveEffectivePreferencePolicy,
  buildPolicyComparison,
  compileQualityPanelReport,
} from '../src/core/author_preference.mjs';

async function startLocalMockLlm() {
  const captured = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    captured.push({ url: req.url, messages: body.messages || [], model: body.model });
    const content = JSON.stringify({
      speaker: '温迪',
      companion: '温迪',
      narration: '风吹过石阶，他轻轻笑了笑，没有催促你。',
      choices: [{ label: '继续观察', action: '继续观察四周。' }],
      memoryAdd: '',
      promiseAdd: '',
      usedLore: [],
      scene: 'windblume_plaza',
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock-m11',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    captured,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function createTestServer(dir) {
  const configPath = join(dir, 'config', 'app_config.json');
  const dataPath = join(dir, 'data', 'user_data.json');
  const dbPath = join(dir, 'p1.sqlite');
  const assetsDir = join(dir, 'assets');
  const srv = createMondstadtRpgServer({ configPath, dataPath, dbPath, assetsDir });
  const { port } = await srv.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null, headers = {}) => {
    const opts = { method, headers: { ...headers } };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(`${base}${path}`, opts);
    const data = await r.json();
    return { status: r.status, ok: r.ok, data };
  };
  return { srv, base, configPath, dataPath, dbPath, assetsDir, req };
}

test('pure core: scopes precedence, multi-explanation, custom dimensions, undo/revoke, zero profiling', () => {
  let store = createEmptyPreferenceStore();
  let res = applyPreferenceCommand(store, {
    op: 'set_preference', scopeType: 'project', scopeRef: 'p1', dimension: 'style', value: 'subtle',
    explanations: ['genre', 'author_choice'],
  }, { projectId: 'p1', turn: 1 });
  assert.equal(res.ok, true);
  store = res.store;

  res = applyPreferenceCommand(store, {
    op: 'set_preference', scopeType: 'actor', scopeRef: 'jean', dimension: 'style', value: 'direct',
  }, { projectId: 'p1', turn: 2 });
  assert.equal(res.ok, true);
  store = res.store;
  // Unspecified explanation stays 'unknown', never invented personality
  assert.deepEqual(store.scopes['actor:jean'].values.style.explanations, ['unknown']);

  res = applyPreferenceCommand(store, {
    op: 'set_preference', scopeType: 'work', scopeRef: 'w1', dimension: 'style', value: 'echo',
    explanations: ['current_intent'],
  }, { projectId: 'p1', turn: 3 });
  store = res.store;

  const pol = resolveEffectivePreferencePolicy(store, {
    projectId: 'p1', actorId: 'jean', workId: 'w1', preset: 'windblume',
    legacyProfile: { enabled: true, preferred: 'subtle', rev: 1, history: [{ style: 'subtle', turn: 0 }] },
  });
  assert.equal(pol.preferredStyle, 'echo');
  assert.equal(pol.activeScope.scopeType, 'work');
  assert.equal(pol.personalityInference, false);
  assert.ok(pol.shadowed.some((s) => s.overriddenScope === 'actor' && s.winnerScope === 'work'));
  assert.ok(pol.shadowed.some((s) => s.overriddenScope === 'project' && s.winnerScope === 'actor'));

  // Single-request override beats work without mutating store
  const ephem = resolveEffectivePreferencePolicy(store, {
    projectId: 'p1', actorId: 'jean', workId: 'w1', preset: 'windblume',
    requestOverride: { style: 'subtle' },
  });
  assert.equal(ephem.preferredStyle, 'subtle');
  assert.equal(ephem.activeScope.scopeType, 'request');
  assert.equal(ephem.activeScope.ephemeral, true);

  // Single-request explicit auto MUST override persistent/work/legacy style without mutating store
  const explicitAuto = resolveEffectivePreferencePolicy(store, {
    projectId: 'p1', actorId: 'jean', workId: 'w1', preset: 'windblume',
    legacyProfile: { enabled: true, preferred: 'echo', rev: 1, history: [{ style: 'echo', turn: 0 }] },
    requestOverride: { style: 'auto' },
  });
  assert.equal(explicitAuto.preferredStyle, 'auto');
  assert.equal(explicitAuto.activeScope.scopeType, 'request');
  assert.equal(explicitAuto.activeScope.ephemeral, true);
  assert.ok(explicitAuto.shadowed.some((s) => s.overriddenScope === 'work' && s.winnerScope === 'request' && s.winnerValue === 'auto'));

  // Exact feedbackId provenance revocation: revoking older duplicate must NOT delete newer active value;
  // revoking latest restores previous explicit preference.
  let fbStore = createEmptyPreferenceStore();
  fbStore = applyPreferenceCommand(fbStore, {
    op: 'set_preference', scopeType: 'project', scopeRef: 'p_fb', dimension: 'style', value: 'subtle',
    explanations: ['author_choice'],
  }, { projectId: 'p_fb', turn: 1 }).store;
  const fb1 = applyPreferenceCommand(fbStore, {
    op: 'feedback', scopeType: 'project', scopeRef: 'p_fb', rating: 'adopt', dimension: 'style', value: 'echo',
    applyAsPreference: true,
  }, { projectId: 'p_fb', turn: 2 });
  fbStore = fb1.store;
  const fb2 = applyPreferenceCommand(fbStore, {
    op: 'feedback', scopeType: 'project', scopeRef: 'p_fb', rating: 'adopt', dimension: 'style', value: 'echo',
    applyAsPreference: true,
  }, { projectId: 'p_fb', turn: 3 });
  fbStore = fb2.store;
  assert.equal(fbStore.scopes['project:p_fb'].values.style.feedbackId, fb2.feedback.id);

  // Revoke older duplicate (fb1) -> newer fb2 stays active!
  const revOld = applyPreferenceCommand(fbStore, {
    op: 'revoke_feedback', scopeType: 'project', scopeRef: 'p_fb', feedbackId: fb1.feedback.id,
  }, { projectId: 'p_fb', turn: 4 });
  assert.equal(revOld.ok, true);
  fbStore = revOld.store;
  assert.equal(fbStore.scopes['project:p_fb'].values.style.value, 'echo');
  assert.equal(fbStore.scopes['project:p_fb'].values.style.feedbackId, fb2.feedback.id);

  // Revoke latest (fb2) -> restores previous explicit preference ('subtle')!
  const revNew = applyPreferenceCommand(fbStore, {
    op: 'revoke_feedback', scopeType: 'project', scopeRef: 'p_fb', feedbackId: fb2.feedback.id,
  }, { projectId: 'p_fb', turn: 5 });
  assert.equal(revNew.ok, true);
  fbStore = revNew.store;
  assert.equal(fbStore.scopes['project:p_fb'].values.style.value, 'subtle');
  assert.equal(fbStore.scopes['project:p_fb'].values.style.source, 'explicit');

  // Add arbitrary custom dimension beyond defaults
  const addDim = applyPreferenceCommand(store, {
    op: 'add_dimension', id: 'metaphor_density', label: '隐喻密度', options: ['克制', '适中'],
  });
  assert.equal(addDim.ok, true);
  store = addDim.store;
  assert.ok(store.dimensions.some((d) => d.id === 'metaphor_density'));

  // Same facts comparison keeps identical hash
  const facts = { fabula: [{ id: 'f1', tick: 1, fact: '钟声响了', visibility: 'public', knowers: [] }], scene: 'plaza' };
  const cmp = buildPolicyComparison({
    candidates: [
      { id: 'c1', style: 'subtle', label: '含蓄', baseScore: 95 },
      { id: 'c2', style: 'direct', label: '直白', baseScore: 95 },
    ],
    factsSnapshot: facts,
    policyA: resolveEffectivePreferencePolicy(store, { projectId: 'p1', preset: 'windblume' }),
    policyB: resolveEffectivePreferencePolicy(store, { projectId: 'p1', actorId: 'jean', preset: 'windblume' }),
  });
  assert.equal(cmp.sameFactsHash, true);
  assert.equal(cmp.policyA.topCandidateId, 'c1');
  assert.equal(cmp.policyB.topCandidateId, 'c2');

  // Quality separation keeps mechanical vs causal vs subjective separate
  const q = compileQualityPanelReport({
    storyAudit: {
      warnings: [
        '缺少阻碍',
        { code: 'DANGLING_FORESHADOWS' },
        { code: 'CAUSAL_TIME_REVERSED' },
        { code: 'DANGLING_FORESHADOWS', msg: '当前有 3 条伏笔尚未回收，谨防“挖坑不填”。' },
        '因果时间倒置（CAUSAL_TIME_REVERSED）：f_act_abc（拍 232）晚于 f1（拍 0）。',
      ],
      missingBlindSpots: ['琴'],
    },
    causalReport: { hasCycle: true, cycleNodes: ['f1', 'f2'] },
    knowledgeViolations: [{ message: '角色提前得知私密线索' }],
    storeRaw: store,
  });
  assert.equal(q.separatesObjectiveFromSubjective, true);
  assert.equal(q.mechanicalViolations.length, 6);
  assert.equal(q.causalViolations.length, 1);
  assert.equal(q.knowledgeViolations.length, 1);
  const rawTokenRe = new RegExp(
    'DANGLING_FORESHADOWS|CAUSAL_TIME_REVERSED|NO_HIDDEN_FACT_FOR_IRONY'
    + '|OMNISCIENT_RISK|STORY_GRID_INCOMPLETE|MISSING_MCKEE_GAP|f_act_',
  );
  for (const mv of q.mechanicalViolations) {
    assert.ok(!rawTokenRe.test(mv.message),
      `Quality violation message leaked raw token: ${mv.message}`);
  }
  assert.ok(q.mechanicalViolations[1].message.includes('伏笔'), 'DANGLING_FORESHADOWS must map to Chinese explanation');
  assert.ok(q.mechanicalViolations[2].message.includes('因果'), 'CAUSAL_TIME_REVERSED must map to Chinese explanation');
});

test('real API: project isolation, OC isolation, work precedence, single-request non-persistence, '
  + 'prompt capture, conflicts, backup/share', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-m11-'));
  const mockLlm = await startLocalMockLlm();
  const { srv, req } = await createTestServer(dir);
  try {
    // 0. Check historical blind eval file untouched & readable as read-only summary
    const blindBefore = readFileSync(resolve(process.cwd(), 'docs/review-10258726/blind.json'), 'utf8');
    const q0 = await req('GET', '/api/preferences/quality');
    assert.equal(q0.status, 200);
    assert.equal(q0.data.historicalBlindRecord.readOnly, true);
    assert.equal(q0.data.historicalBlindRecord.cardCount, 12);

    // 1. Legacy preset fallback honest labelling
    const legGet = await req('GET', '/api/story/style');
    assert.equal(legGet.status, 200);
    assert.equal(legGet.data.legacyPreset.isLegacyFallback, true);
    const legSet = await req('POST', '/api/story/style', {
      op: 'prefer', style: 'echo', scope: legGet.data.scope, expectedRev: legGet.data.rev,
    });
    assert.equal(legSet.status, 200);
    const legCheck = await req('GET', '/api/preferences');
    assert.equal(legCheck.data.policy.activeScope.isLegacyFallback, true);
    assert.equal(legCheck.data.policy.preferredStyle, 'echo');

    // Helper to attach required commandId/projectId/epoch for modern POST /api/preferences
    let cmdSeq = 1;
    let activeProj = 'default';
    const postPref = async (body, opts = {}) => {
      const state = await req('GET', '/api/preferences');
      const projectId = opts.projectId ?? activeProj;
      const epoch = opts.epoch ?? state.data.epoch;
      const commandId = opts.commandId ?? `cmd_m11_${cmdSeq++}`;
      return req('POST', '/api/preferences', {
        commandId,
        projectId,
        epoch,
        ...body,
      });
    };

    // 2. Reject modern preference writes missing commandId / projectId / epoch
    const missCmd = await req('POST', '/api/preferences', {
      op: 'set_preference', scopeType: 'project', scopeRef: 'default', dimension: 'style', value: 'subtle',
    });
    assert.equal(missCmd.status, 400);
    assert.equal(missCmd.data.code, 'INVALID_COMMAND_ID');

    const missProj = await req('POST', '/api/preferences', {
      commandId: 'cmd_miss_proj', epoch: legCheck.data.epoch,
      op: 'set_preference', scopeType: 'project', scopeRef: 'default', dimension: 'style', value: 'subtle',
    });
    assert.equal(missProj.status, 400);
    assert.equal(missProj.data.code, 'MISSING_PROJECT_ID');

    const missEpoch = await req('POST', '/api/preferences', {
      commandId: 'cmd_miss_epoch', projectId: 'default',
      op: 'set_preference', scopeType: 'project', scopeRef: 'default', dimension: 'style', value: 'subtle',
    });
    assert.equal(missEpoch.status, 400);
    assert.equal(missEpoch.data.code, 'MISSING_EPOCH');

    const staleEpoch = await req('POST', '/api/preferences', {
      commandId: 'cmd_stale_epoch', projectId: 'default', epoch: 'wrong_epoch',
      op: 'set_preference', scopeType: 'project', scopeRef: 'default', dimension: 'style', value: 'subtle',
    });
    assert.equal(staleEpoch.status, 409);
    assert.equal(staleEpoch.data.code, 'STALE_RUN');

    // Reject foreign project scope & invalid sceneRef
    const foreignProjScope = await postPref({
      op: 'set_preference', scopeType: 'project', scopeRef: 'other_project', dimension: 'style', value: 'subtle',
    });
    assert.equal(foreignProjScope.status, 403);
    assert.equal(foreignProjScope.data.code, 'FOREIGN_PROJECT_SCOPE');

    const badScene = await postPref({
      op: 'set_preference', scopeType: 'project', scopeRef: 'default', dimension: 'style', value: 'subtle',
      sceneRef: 'nonexistent_scene_xyz',
    });
    assert.equal(badScene.status, 400);
    assert.equal(badScene.data.code, 'INVALID_SCENE_REF');

    // 2b. Project A sets explicit project=subtle, overriding legacy fallback
    const projAEpoch = legCheck.data.epoch;
    const pA = await req('POST', '/api/preferences', {
      op: 'set_preference', scopeType: 'project', scopeRef: 'default',
      dimension: 'style', value: 'subtle', explanations: ['genre', 'author_choice'],
      commandId: 'cmd_m11_projA_1', projectId: 'default', epoch: projAEpoch,
    });
    assert.equal(pA.status, 200);
    assert.equal(pA.data.policy.preferredStyle, 'subtle');
    assert.equal(pA.data.policy.activeScope.scopeType, 'project');

    // Idempotent replay with same commandId succeeds with replayed=true; mutated body -> 409 COMMAND_CONFLICT
    const replay = await req('POST', '/api/preferences', {
      op: 'set_preference', scopeType: 'project', scopeRef: 'default',
      dimension: 'style', value: 'subtle', explanations: ['genre', 'author_choice'],
      commandId: 'cmd_m11_projA_1', projectId: 'default', epoch: projAEpoch,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.replayed, true);
    const conflict = await req('POST', '/api/preferences', {
      op: 'set_preference', scopeType: 'project', scopeRef: 'default',
      dimension: 'style', value: 'direct', explanations: ['genre'],
      commandId: 'cmd_m11_projA_1', projectId: 'default', epoch: projAEpoch,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'COMMAND_CONFLICT');
    // Mutating any other field (e.g. note) with same commandId MUST also fail fingerprint check
    const conflictNote = await req('POST', '/api/preferences', {
      op: 'set_preference', scopeType: 'project', scopeRef: 'default',
      dimension: 'style', value: 'subtle', explanations: ['genre', 'author_choice'], note: 'mutated',
      commandId: 'cmd_m11_projA_1', projectId: 'default', epoch: projAEpoch,
    });
    assert.equal(conflictNote.status, 409);
    assert.equal(conflictNote.data.code, 'COMMAND_CONFLICT');

    // Stale scope rev -> 409 STALE_SCOPE_PREFERENCE
    const stale = await postPref({
      op: 'set_preference', scopeType: 'project', scopeRef: 'default',
      dimension: 'style', value: 'direct', expectedScopeRev: 0,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'STALE_SCOPE_PREFERENCE');

    // 3. Two OCs in same project have different style, no cross-contamination
    // Ensure studio card oc_wendy maps to canonical venti!
    const oc1 = await postPref({
      op: 'set_preference', scopeType: 'actor', scopeRef: 'oc_wendy', dimension: 'style', value: 'echo',
      explanations: ['character_fit'],
    });
    assert.equal(oc1.status, 200);
    assert.equal(oc1.data.scope.scopeRef, 'venti', 'oc_wendy must resolve to canonical venti');
    const oc2 = await postPref({
      op: 'set_preference', scopeType: 'actor', scopeRef: 'jean', dimension: 'style', value: 'direct',
      explanations: ['character_fit'],
    });
    assert.equal(oc2.status, 200);
    const gVenti = await req('GET', '/api/preferences?actorId=venti');
    const gWendy = await req('GET', '/api/preferences?actorId=oc_wendy');
    const gJean = await req('GET', '/api/preferences?actorId=jean');
    assert.equal(gVenti.data.policy.preferredStyle, 'echo');
    assert.equal(gWendy.data.policy.preferredStyle, 'echo');
    assert.equal(gJean.data.policy.preferredStyle, 'direct');

    // 3b. Addressed audience in RP turn beats cur.companion (jean vs venti) AND oc_wendy affects stable venti speaker
    const factsBeforeTurn = (await req('GET', '/api/preferences')).data.factsSnapshotHash;
    const turnVenti = await req('POST', '/api/rp/turn', {
      action: '问温迪近况如何？',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnVenti.status, 200);
    assert.equal(turnVenti.data.preferencePolicy.preferredStyle, 'echo', 'oc_wendy preference must affect stable venti speaker');
    assert.equal(turnVenti.data.preferencePolicy.activeScope.scopeType, 'actor');
    assert.ok(mockLlm.captured.at(-1).messages[0]?.content?.includes('style=echo'));

    // Explicitly address Jean in action (statement, not question) while current companion is Venti -> must resolve Jean's policy (direct)
    const turnJean = await req('POST', '/api/rp/turn', {
      action: '找琴谈谈骑士团的情况。',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnJean.status, 200);
    assert.equal(turnJean.data.preferencePolicy.preferredStyle, 'direct', 'addressed audience (jean) must override cur companion (venti)');
    assert.equal(turnJean.data.preferencePolicy.activeScope.scopeRef, 'jean');
    assert.ok(mockLlm.captured.at(-1).messages[0]?.content?.includes('style=direct'));

    // Explicit modern requestPreferenceOverride: { style: 'auto' } MUST suppress actor/project/legacy style once
    const turnAuto = await req('POST', '/api/rp/turn', {
      action: '问温迪近况如何？',
      requestPreferenceOverride: { style: 'auto' },
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnAuto.status, 200);
    assert.equal(turnAuto.data.preferencePolicy.preferredStyle, 'auto', 'explicit modern auto must NOT fall back to actor/legacy echo');
    assert.equal(turnAuto.data.preferencePolicy.activeScope.scopeType, 'request');
    assert.equal(turnAuto.data.preferencePolicy.ephemeral, true);
    assert.ok(mockLlm.captured.at(-1).messages[0]?.content?.includes('style=auto'));
    assert.equal(
      (await req('GET', '/api/preferences')).data.factsSnapshotHash,
      factsBeforeTurn,
      'Preference evaluation must not alter world facts',
    );

    // Non-persistence check: subsequent omitted-style turn inherits saved actor preference (echo) again
    const turnInheritOmitted = await req('POST', '/api/rp/turn', {
      action: '问温迪近况如何？',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnInheritOmitted.status, 200);
    assert.equal(turnInheritOmitted.data.preferencePolicy.preferredStyle, 'echo', 'omitted style must inherit saved actor preference');
    assert.equal(turnInheritOmitted.data.preferencePolicy.activeScope.scopeType, 'actor');
    assert.equal(turnInheritOmitted.data.preferencePolicy.ephemeral, false);

    // Backward compatibility control: legacy storyStyle: 'auto' inherits saved preference (does NOT suppress)
    const turnLegacyAuto = await req('POST', '/api/rp/turn', {
      action: '问温迪近况如何？',
      storyStyle: 'auto',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnLegacyAuto.status, 200);
    assert.equal(turnLegacyAuto.data.preferencePolicy.preferredStyle, 'echo', 'legacy storyStyle auto must inherit saved preference');
    assert.equal(turnLegacyAuto.data.preferencePolicy.activeScope.scopeType, 'actor');
    assert.equal(turnLegacyAuto.data.preferencePolicy.ephemeral, false);

    // 4. Create independent work & verify work precedence beats actor and project without mutating old work
    const rpState = (await req('GET', '/api/rp/state')).data;
    const work = await req('POST', '/api/works', {
      op: 'copy', projectId: 'default', preset: rpState.preset, title: 'M11 旧作',
      text: '风从城门吹来。',
      board: {
        version: 1,
        style: 'vn',
        shots: [{
          id: 's1', text: '风从城门吹来。', caption: '风从城门吹来。', speaker: '',
          camera: 'medium', duration: 4, wait: false, locked: false, sceneId: '', actorId: '', sound: '',
        }],
        resumed: [],
      },
    });
    assert.equal(work.status, 200);
    const workId = work.data.workId;
    const workBefore = await req('GET', `/api/works?workId=${encodeURIComponent(workId)}`);

    // Reject unknown workId
    const unknownWork = await postPref({
      op: 'set_preference', scopeType: 'work', scopeRef: 'no_such_work_id', dimension: 'style', value: 'subtle',
    });
    assert.equal(unknownWork.status, 404);
    assert.equal(unknownWork.data.code, 'WORK_NOT_FOUND');

    const wSet = await postPref({
      op: 'set_preference', scopeType: 'work', scopeRef: workId, dimension: 'style', value: 'subtle',
      explanations: ['current_intent'],
    });
    assert.equal(wSet.status, 200);
    const wPol = await req('GET', `/api/preferences?actorId=jean&workId=${encodeURIComponent(workId)}`);
    assert.equal(wPol.data.policy.preferredStyle, 'subtle');
    assert.equal(wPol.data.policy.activeScope.scopeType, 'work');
    assert.ok(wPol.data.policy.whyEffective.some((l) => l.includes('覆盖说明')));

    // 5. Real RP turn with local mock captures actual prompt containing scoped preference & philosophy separation
    const turnRes = await req('POST', '/api/rp/turn', {
      action: '问温迪近况如何？',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
      workId,
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnRes.status, 200);
    assert.equal(turnRes.data.preferencePolicy.preferredStyle, 'subtle');
    assert.equal(turnRes.data.preferencePolicy.activeScope.scopeType, 'work');
    assert.ok(mockLlm.captured.length >= 1);
    const sysPrompt = mockLlm.captured.at(-1).messages[0]?.content || '';
    assert.ok(sysPrompt.includes('style=subtle'), `Expected prompt to include style=subtle, got: ${sysPrompt.slice(-300)}`);
    assert.ok(sysPrompt.includes('边界规则'), 'Prompt must enforce boundary priority over preference');

    // Single-request override affects prompt once without persisting
    const turnOnce = await req('POST', '/api/rp/turn', {
      action: '请直接告诉我。',
      storyStyle: 'direct',
      llmBaseUrl: mockLlm.baseUrl,
      model: 'mock-local',
      workId,
    }, { Authorization: 'Bearer local-test-only' });
    assert.equal(turnOnce.status, 200);
    assert.equal(turnOnce.data.preferencePolicy.preferredStyle, 'direct');
    assert.equal(turnOnce.data.preferencePolicy.ephemeral, true);
    const sysPrompt2 = mockLlm.captured.at(-1).messages[0]?.content || '';
    assert.ok(sysPrompt2.includes('style=direct'));
    assert.ok(sysPrompt2.includes('单次临时'));

    const afterOnce = await req('GET', `/api/preferences?actorId=jean&workId=${encodeURIComponent(workId)}`);
    assert.equal(afterOnce.data.policy.preferredStyle, 'subtle', 'Single-request override must NOT persist');

    // 6. Preview & compare keep exact same fact snapshot hash; undo/clear changes next preview
    const prev1 = await req('POST', '/api/preferences/preview', { actorId: 'jean', workId, action: '聊聊近况' });
    assert.equal(prev1.data.ranked[0].style, 'subtle');
    await postPref({ op: 'clear_scope', scopeType: 'work', scopeRef: workId });
    const prev2 = await req('POST', '/api/preferences/preview', { actorId: 'jean', workId, action: '聊聊近况' });
    assert.equal(prev2.data.factsSnapshotHash, prev1.data.factsSnapshotHash, 'Withdrawing preference must NOT alter fact hash');
    assert.equal(prev2.data.ranked[0].style, 'direct', 'Fallback to actor=jean(direct) after clearing work scope');

    // 7. Create Project B with same preset 'windblume' -> isolated from Project A!
    const projB = await req('POST', '/api/projects/import', {
      id: 'proj_m11_b', name: '工程B同预设', preset: 'windblume',
    });
    assert.equal(projB.status, 200);
    activeProj = 'proj_m11_b';
    const bPref = await req('GET', '/api/preferences');
    assert.equal(
      bPref.data.policy.preferredStyle,
      'echo',
      'Project B should not inherit Project A explicit project preference (only legacy fallback)',
    );

    // Reject accessing Project A's work from Project B!
    const foreignWorkGet = await req('GET', `/api/preferences?workId=${encodeURIComponent(workId)}`);
    assert.equal(foreignWorkGet.status, 403);
    assert.equal(foreignWorkGet.data.code, 'FOREIGN_WORK_SCOPE');
    const foreignWorkPost = await postPref({
      op: 'set_preference', scopeType: 'work', scopeRef: workId, dimension: 'style', value: 'direct',
    });
    assert.equal(foreignWorkPost.status, 403);
    assert.equal(foreignWorkPost.data.code, 'FOREIGN_WORK_SCOPE');

    await postPref({
      op: 'set_preference', scopeType: 'project', scopeRef: 'proj_m11_b', dimension: 'style', value: 'direct',
      explanations: ['author_choice'],
    });
    await req('POST', '/api/projects/switch', { id: 'default' });
    activeProj = 'default';
    const aAfter = await req('GET', '/api/preferences');
    assert.equal(aAfter.data.policy.preferredStyle, 'subtle', 'Project A preference stays intact');

    // 7b. Same-name / alias-collision ambiguity control (reject AMBIGUOUS_ACTOR_ID instead of silently merging)
    const addDup1 = await req('POST', '/api/studio/action', {
      op: 'add_actor', name: '重名测试',
    });
    const addDup2 = await req('POST', '/api/studio/action', {
      op: 'add_actor', name: '重名测试',
    });
    if (addDup1.ok && addDup2.ok) {
      const ambigGet = await req('GET', `/api/preferences?actorId=${encodeURIComponent('重名测试')}`);
      assert.equal(ambigGet.status, 409);
      assert.equal(ambigGet.data.code, 'AMBIGUOUS_ACTOR_ID');
    }

    // 8. Private full backup retains preference domain; public work response omits private feedback history
    const backup = await req('POST', '/api/ops/full-backup', { label: 'm11_test' });
    assert.equal(backup.status, 200);
    assert.equal(backup.data.manifest.coverage.domains.preferences, true);

    const workAfter = await req('GET', `/api/works?workId=${encodeURIComponent(workId)}`);
    assert.deepEqual(workAfter.data.board, workBefore.data.board);
    assert.equal(workAfter.data.text, workBefore.data.text);
    assert.equal(workAfter.data.feedback, undefined, 'Public work response must NOT leak private feedback');
    assert.equal(workAfter.data.authorPreferences, undefined, 'Public work response must NOT leak author preferences');

    // Verify historical blind eval record unchanged byte-for-byte
    const blindAfter = readFileSync(resolve(process.cwd(), 'docs/review-10258726/blind.json'), 'utf8');
    assert.equal(blindAfter, blindBefore);
  } finally {
    await srv.stop();
    await mockLlm.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
