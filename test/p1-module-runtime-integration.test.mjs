import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  resolveCanonicalProviderState,
  evaluateProviderGate,
  PROVIDER_KEYS,
  LEGACY_DISABLED_KEYS,
} from '../src/core/module_runtime.mjs';

test('pure module_runtime: legacy migration fallback & canonical precedence', () => {
  const defaults = { enabled: true, providerId: 'studio.world', version: '1.0.0', label: 'World' };

  // Absent canonical + legacy disabled=true -> disabled via legacy_flag
  const migratedOff = resolveCanonicalProviderState({
    canonical: null,
    legacyDisabled: true,
    defaults,
  });
  assert.equal(migratedOff.enabled, false);
  assert.equal(migratedOff.source, 'legacy_flag');

  // Absent canonical + legacy disabled=false -> enabled via legacy_flag
  const migratedOn = resolveCanonicalProviderState({
    canonical: null,
    legacyDisabled: false,
    defaults,
  });
  assert.equal(migratedOn.enabled, true);
  assert.equal(migratedOn.source, 'legacy_flag');

  // Canonical enabled=true MUST WIN over legacy disabled=true
  const canonicalWinsOn = resolveCanonicalProviderState({
    canonical: { enabled: true, providerId: 'studio.world', version: '1.0.0', label: 'World' },
    legacyDisabled: true,
    defaults,
  });
  assert.equal(canonicalWinsOn.enabled, true);
  assert.equal(canonicalWinsOn.source, 'canonical');

  // Canonical enabled=false MUST WIN over legacy disabled=false
  const canonicalWinsOff = resolveCanonicalProviderState({
    canonical: { enabled: false, providerId: 'studio.world', version: '1.0.0', label: 'World' },
    legacyDisabled: false,
    defaults,
  });
  assert.equal(canonicalWinsOff.enabled, false);
  assert.equal(canonicalWinsOff.source, 'canonical');

  // Incompatible version exposes honest reason and 409 status
  const mismatch = evaluateProviderGate(
    { enabled: true, providerId: 'studio.world.v9', version: '9.0.0', label: 'World v9' },
    '1.0.0',
    ['apply', 'step'],
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.code, 'PROVIDER_VERSION_MISMATCH');
  assert.match(mismatch.reason, /9\.0\.0/);
  assert.match(mismatch.reason, /1\.x/);
});

test(
  'HTTP module runtime: toggle consistency, legacy sim/oc guards, auth fail-closed, unsupported version, recovery & standalone life',
  async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-mod-rt-'));
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath: join(dir, 'test.sqlite'), safeMode: true });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  try {
    // 0. Create an independent OC in gallery so we can verify solo life survives all provider faults.
    const gInit = await req('GET', '/api/gallery');
    assert.equal(gInit.status, 200);
    const created = await req('POST', '/api/gallery', {
      op: 'create',
      preset: gInit.data.preset,
      projectId: gInit.data.projectId,
      name: '独立旅人阿青',
      role: '旅人',
    });
    assert.equal(created.status, 200);
    const soloActorId = created.data.createdId;
    assert.ok(soloActorId);

    // 1. Disable world via /api/world-model/provider -> life & gallery MUST reflect disabled.
    const wDis = await req('POST', '/api/world-model/provider', { op: 'disable' });
    assert.equal(wDis.status, 200);
    assert.equal(wDis.data.provider.enabled, false);
    assert.equal(wDis.data.status, 'disabled');

    const lifeAfterWDis = await req('GET', '/api/life');
    assert.equal(lifeAfterWDis.status, 200);
    assert.equal(lifeAfterWDis.data.providers.world, 'disabled');
    assert.equal(lifeAfterWDis.data.providers.story, 'active');
    assert.equal(lifeAfterWDis.data.providers.life, 'active');

    const galAfterWDis = await req('GET', '/api/gallery');
    assert.equal(galAfterWDis.status, 200);
    assert.equal(galAfterWDis.data.providers.world, 'disabled');
    assert.equal(galAfterWDis.data.providers.story, 'active');

    // Story resolve/plan/apply/replay MUST remain independent while world is disabled.
    const simBeforeStory = await req('GET', '/api/sim/state');
    assert.equal(simBeforeStory.status, 200);

    const storyResWhileWDis = await req('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(storyResWhileWDis.status, 200);
    assert.equal(storyResWhileWDis.data.ok, true);
    assert.equal(storyResWhileWDis.data.provider.ok, true);
    const storyProvWhileWDis = await req('GET', '/api/story-process/provider');
    assert.equal(storyProvWhileWDis.status, 200);
    assert.equal(storyProvWhileWDis.data.status, 'active');
    const storyRevBefore = storyResWhileWDis.data.storyRev;
    const storyEpoch = storyResWhileWDis.data.epoch;
    const storyProjectId = storyResWhileWDis.data.projectId;
    const factId = 'f_world_disabled_story_independent';
    const initialFactCount = storyResWhileWDis.data.view.fabula.length;
    assert.equal(storyResWhileWDis.data.view.fabula.filter((f) => f.id === factId).length, 0);

    const storyPlan = await req('POST', '/api/story-process/plan', {
      observer: 'author',
      expectedStoryRev: storyRevBefore,
      patch: {
        op: 'upsert_fact',
        id: factId,
        tick: 6,
        fact: '世界禁用期间故事仍可独立写入事实。',
        visibility: 'public',
      },
    });
    assert.equal(storyPlan.status, 200);
    assert.equal(storyPlan.data.previewOnly, true);
    const storyAfterPlan = await req('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(storyAfterPlan.status, 200);
    assert.equal(storyAfterPlan.data.storyRev, storyRevBefore);
    assert.equal(storyAfterPlan.data.view.fabula.length, initialFactCount);

    const storyCmdId = 'rt_story_world_disabled_1';
    const storyApply = await req('POST', '/api/story-process/apply', {
      plan: storyPlan.data.plan,
      commandId: storyCmdId,
      projectId: storyProjectId,
      epoch: storyEpoch,
      expectedStoryRev: storyRevBefore,
      authorization: { observer: 'author' },
    });
    assert.equal(storyApply.status, 200);
    assert.equal(storyApply.data.ok, true);
    assert.equal(storyApply.data.replayed, false);
    const storyRevAfter = storyApply.data.storyRev;
    assert.notEqual(storyRevAfter, storyRevBefore);
    assert.equal(storyApply.data.storyProcess.fabula.length, initialFactCount + 1);
    assert.equal(storyApply.data.storyProcess.fabula.filter((f) => f.id === factId).length, 1);

    const storyReplay = await req('POST', '/api/story-process/apply', {
      plan: storyPlan.data.plan,
      commandId: storyCmdId,
      projectId: storyProjectId,
      epoch: storyEpoch,
      expectedStoryRev: storyRevBefore,
      authorization: { observer: 'author' },
    });
    assert.equal(storyReplay.status, 200);
    assert.equal(storyReplay.data.replayed, true);
    assert.equal(storyReplay.data.storyRev, storyRevAfter);

    const storyAfterReplay = await req('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(storyAfterReplay.status, 200);
    assert.equal(storyAfterReplay.data.storyRev, storyRevAfter);
    assert.equal(storyAfterReplay.data.view.fabula.length, initialFactCount + 1);
    assert.equal(storyAfterReplay.data.view.fabula.filter((f) => f.id === factId).length, 1);

    // World MUST remain disabled and untouched after story apply & replay.
    const wProvStillDis = await req('GET', '/api/world-model/provider');
    assert.equal(wProvStillDis.status, 200);
    assert.equal(wProvStillDis.data.status, 'disabled');
    assert.equal(wProvStillDis.data.provider.enabled, false);
    const simAfterStory = await req('GET', '/api/sim/state');
    assert.equal(simAfterStory.status, 200);
    assert.deepEqual(simAfterStory.data.sim, simBeforeStory.data.sim);

    // Legacy /api/sim mutations blocked with 503 and zero state mutation.
    const simBefore = await req('GET', '/api/sim/state');
    const simInjectBlocked = await req('POST', '/api/sim/inject', { text: '长老院颁布禁酒令导致紧张' });
    assert.equal(simInjectBlocked.status, 503);
    assert.equal(simInjectBlocked.data.code, 'PROVIDER_DISABLED');
    const simStepBlocked = await req('POST', '/api/sim/step', { ticks: 2 });
    assert.equal(simStepBlocked.status, 503);
    assert.equal(simStepBlocked.data.code, 'PROVIDER_DISABLED');
    const simResetBlocked = await req('POST', '/api/sim/reset');
    assert.equal(simResetBlocked.status, 503);
    assert.equal(simResetBlocked.data.code, 'PROVIDER_DISABLED');
    const simAfter = await req('GET', '/api/sim/state');
    assert.deepEqual(simAfter.data.sim, simBefore.data.sim);

    // Independent solo life still works while world is disabled!
    const soloStep1 = await req('POST', '/api/life', { op: 'soloStep', actorId: soloActorId });
    assert.equal(soloStep1.status, 200);
    const soloAfter1 = soloStep1.data.actors.find((a) => a.id === soloActorId);
    assert.ok(soloAfter1.timelineTotal >= 1);

    // 2. Re-enable world via /api/life setProviders -> /api/world-model/provider & /api/gallery MUST reflect active.
    const lifeEnableW = await req('POST', '/api/life', { op: 'setProviders', worldDisabled: false });
    assert.equal(lifeEnableW.status, 200);
    assert.equal(lifeEnableW.data.providers.world, 'active');
    const wGetAfterLife = await req('GET', '/api/world-model/provider');
    assert.equal(wGetAfterLife.status, 200);
    assert.equal(wGetAfterLife.data.provider.enabled, true);
    assert.equal(wGetAfterLife.data.status, 'active');
    const galAfterLife = await req('GET', '/api/gallery');
    assert.equal(galAfterLife.data.providers.world, 'active');

    // Legacy /api/sim step works again when active.
    const simStepOk = await req('POST', '/api/sim/step', { ticks: 1 });
    assert.equal(simStepOk.status, 200);
    assert.equal(simStepOk.data.sim.tick, simBefore.data.sim.tick + 1);

    // 3. Disable story via /api/life setProviders -> /api/story-process/provider, /api/gallery & /api/story-process/resolve agree.
    const lifeDisS = await req('POST', '/api/life', { op: 'setProviders', storyDisabled: true });
    assert.equal(lifeDisS.status, 200);
    assert.equal(lifeDisS.data.providers.story, 'disabled');
    const sProv = await req('GET', '/api/story-process/provider');
    assert.equal(sProv.data.provider.enabled, false);
    const sRes = await req('POST', '/api/story-process/resolve', { observer: 'author' });
    assert.equal(sRes.status, 503);
    assert.equal(sRes.data.code, 'PROVIDER_DISABLED');
    const galDisS = await req('GET', '/api/gallery');
    assert.equal(galDisS.data.providers.story, 'disabled');

    // Recover story via /api/story-process/provider -> life & gallery agree.
    const sRec = await req('POST', '/api/story-process/provider', { op: 'recover' });
    assert.equal(sRec.status, 200);
    assert.equal(sRec.data.provider.enabled, true);
    const lifeAfterSRec = await req('GET', '/api/life');
    assert.equal(lifeAfterSRec.data.providers.story, 'active');
    const galAfterSRec = await req('GET', '/api/gallery');
    assert.equal(galAfterSRec.data.providers.story, 'active');

    // 4. Replace world with unsupported v2.0.0 -> 409 on world-model & legacy sim, honest reason, zero mutation.
    const wRep = await req('POST', '/api/world-model/provider', { op: 'replace', providerId: 'studio.world.v2', version: '2.0.0' });
    assert.equal(wRep.status, 200);
    assert.equal(wRep.data.status, 'version_mismatch');
    assert.equal(wRep.data.compatible, false);
    assert.match(wRep.data.reason, /2\.0\.0/);

    const lifeWMismatch = await req('GET', '/api/life');
    assert.equal(lifeWMismatch.data.providers.world, 'version_mismatch');
    assert.equal(lifeWMismatch.data.providerDetails.world.compatible, false);
    const galWMismatch = await req('GET', '/api/gallery');
    assert.equal(galWMismatch.data.providers.world, 'version_mismatch');

    const simBeforeMismatch = await req('GET', '/api/sim/state');
    const simStepMismatch = await req('POST', '/api/sim/step', { ticks: 1 });
    assert.equal(simStepMismatch.status, 409);
    assert.equal(simStepMismatch.data.code, 'PROVIDER_VERSION_MISMATCH');
    assert.match(simStepMismatch.data.reason, /2\.0\.0/);
    const simAfterMismatch = await req('GET', '/api/sim/state');
    assert.deepEqual(simAfterMismatch.data.sim, simBeforeMismatch.data.sim);

    // Recover world back to original v1.0.0
    const wRec = await req('POST', '/api/world-model/provider', { op: 'recover' });
    assert.equal(wRec.status, 200);
    assert.equal(wRec.data.status, 'active');
    assert.equal(wRec.data.provider.version, '1.0.0');

    // 5. OC provider disable & unsupported version guard legacy /api/oc-sim edit/propagate/reset with zero mutation.
    const ocBefore = await req('GET', '/api/oc-sim/state');
    const firstOcId = ocBefore.data.graph.nodes[0].id;
    await req('POST', '/api/oc-sim/provider', { op: 'disable' });
    const ocEditBlocked = await req('POST', '/api/oc-sim/edit', { op: 'update_node', nodeId: firstOcId, values: { autonomy: 99 } });
    assert.equal(ocEditBlocked.status, 503);
    assert.equal(ocEditBlocked.data.code, 'PROVIDER_DISABLED');
    const ocPropBlocked = await req('POST', '/api/oc-sim/propagate', { sourceId: firstOcId, impulse: 20 });
    assert.equal(ocPropBlocked.status, 503);
    assert.equal(ocPropBlocked.data.code, 'PROVIDER_DISABLED');
    const ocResetBlocked = await req('POST', '/api/oc-sim/reset');
    assert.equal(ocResetBlocked.status, 503);
    assert.equal(ocResetBlocked.data.code, 'PROVIDER_DISABLED');
    const ocAfterDis = await req('GET', '/api/oc-sim/state');
    assert.deepEqual(ocAfterDis.data.graph, ocBefore.data.graph);

    await req('POST', '/api/oc-sim/provider', { op: 'replace', providerId: 'studio.oc.v3', version: '3.0.0' });
    const ocEditMismatch = await req('POST', '/api/oc-sim/edit', { op: 'update_node', nodeId: firstOcId, values: { autonomy: 11 } });
    assert.equal(ocEditMismatch.status, 409);
    assert.equal(ocEditMismatch.data.code, 'PROVIDER_VERSION_MISMATCH');
    assert.match(ocEditMismatch.data.reason, /3\.0\.0/);
    const ocAfterMismatch = await req('GET', '/api/oc-sim/state');
    assert.deepEqual(ocAfterMismatch.data.graph, ocBefore.data.graph);

    // Recover OC provider -> edit & propagate work again
    await req('POST', '/api/oc-sim/provider', { op: 'recover' });
    const ocEditOk = await req('POST', '/api/oc-sim/edit', {
      op: 'update_node', nodeId: firstOcId, values: { autonomy: 77 }, propagate: false,
    });
    assert.equal(ocEditOk.status, 200);
    assert.equal(ocEditOk.data.ok, true);

    // 6. Verify fail-closed authorization on world-model/apply & oc-sim/apply (missing & non-author rejected with 403).
    const wRes = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    const wPlan = await req('POST', '/api/world-model/plan', {
      edit: { op: 'update_node_rule', nodeId: 'inst_knights', pressure: 44 },
      expectedSimRev: wRes.data.simRev,
    });
    assert.equal(wPlan.status, 200);
    const wNoAuth = await req('POST', '/api/world-model/apply', { plan: wPlan.data.plan, commandId: 'rt_w_noauth' });
    assert.equal(wNoAuth.status, 403);
    assert.equal(wNoAuth.data.code, 'AUTHORIZATION_REQUIRED');
    const wBadAuth = await req('POST', '/api/world-model/apply', {
      plan: wPlan.data.plan, commandId: 'rt_w_badauth', authorization: { observer: 'rival' },
    });
    assert.equal(wBadAuth.status, 403);
    assert.equal(wBadAuth.data.code, 'AUTHORIZATION_REQUIRED');
    const wAfterBadAuth = await req('POST', '/api/world-model/resolve', { nodeId: 'inst_knights', observer: 'author' });
    assert.equal(wAfterBadAuth.data.simRev, wRes.data.simRev, 'rejected apply must not mutate world');

    const wGoodAuth = await req('POST', '/api/world-model/apply', {
      plan: wPlan.data.plan, commandId: 'rt_w_good', expectedSimRev: wPlan.data.currentRev, authorization: { observer: 'author' },
    });
    assert.equal(wGoodAuth.status, 200);
    assert.equal(wGoodAuth.data.replayed, false);

    const ocRes = await req('POST', '/api/oc-sim/resolve', { observer: 'author' });
    const ocPlan = await req('POST', '/api/oc-sim/plan', {
      patch: { op: 'update_node', nodeId: ocRes.data.ref.id, values: { autonomy: 65 }, propagate: false },
      expectedOcGraphRev: ocRes.data.ocGraphRev,
    });
    assert.equal(ocPlan.status, 200);
    const ocNoAuth = await req('POST', '/api/oc-sim/apply', { plan: ocPlan.data.plan, commandId: 'rt_oc_noauth' });
    assert.equal(ocNoAuth.status, 403);
    assert.equal(ocNoAuth.data.code, 'AUTHORIZATION_REQUIRED');
    const ocBadAuth = await req('POST', '/api/oc-sim/apply', {
      plan: ocPlan.data.plan, commandId: 'rt_oc_badauth', authorization: { observer: 'ally' },
    });
    assert.equal(ocBadAuth.status, 403);
    assert.equal(ocBadAuth.data.code, 'AUTHORIZATION_REQUIRED');
    const ocGoodAuth = await req('POST', '/api/oc-sim/apply', {
      plan: ocPlan.data.plan, commandId: 'rt_oc_good', expectedOcGraphRev: ocPlan.data.currentRev, authorization: { observer: 'author' },
    });
    assert.equal(ocGoodAuth.status, 200);
    assert.equal(ocGoodAuth.data.replayed, false);

    // 7. Standalone solo life survived every world/story/oc toggle and version fault.
    const lifeFinal = await req('GET', '/api/life');
    const soloFinal = lifeFinal.data.actors.find((a) => a.id === soloActorId);
    assert.ok(soloFinal);
    assert.ok(soloFinal.timelineTotal >= 1);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP migration: legacy booleans migrate when canonical absent, canonical wins when both present', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-mod-mig-'));
  const dbPath = join(dir, 'test.sqlite');
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath, safeMode: true });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  const directDb = new DatabaseSync(dbPath);
  const putKv = (k, v) => directDb
    .prepare('INSERT INTO rp_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(k, JSON.stringify(v));

  try {
    // Write ONLY legacy disabled flags (canonical keys absent)
    putKv(LEGACY_DISABLED_KEYS.world, true);
    putKv(LEGACY_DISABLED_KEYS.story, true);
    const lifeMig = await req('GET', '/api/life');
    assert.equal(lifeMig.data.providers.world, 'disabled');
    assert.equal(lifeMig.data.providers.story, 'disabled');
    const wProvMig = await req('GET', '/api/world-model/provider');
    assert.equal(wProvMig.data.provider.enabled, false);
    assert.equal(wProvMig.data.provider.source, 'legacy_flag');
    const sProvMig = await req('GET', '/api/story-process/provider');
    assert.equal(sProvMig.data.provider.enabled, false);
    assert.equal(sProvMig.data.provider.source, 'legacy_flag');

    // Now write canonical enabled=true while leaving legacy disabled=true -> canonical MUST win!
    putKv(PROVIDER_KEYS.world, { enabled: true, providerId: 'studio.world', version: '1.0.0', label: '内置世界沙盘引擎' });
    putKv(PROVIDER_KEYS.story, { enabled: true, providerId: 'studio.story_workbench', version: '1.0.0', label: '内置故事图谱与编排引擎' });
    const lifeWin = await req('GET', '/api/life');
    assert.equal(lifeWin.data.providers.world, 'active');
    assert.equal(lifeWin.data.providers.story, 'active');
    const galWin = await req('GET', '/api/gallery');
    assert.equal(galWin.data.providers.world, 'active');
    assert.equal(galWin.data.providers.story, 'active');
    const wProvWin = await req('GET', '/api/world-model/provider');
    assert.equal(wProvWin.data.provider.enabled, true);
    assert.equal(wProvWin.data.provider.source, 'canonical');
    const sProvWin = await req('GET', '/api/story-process/provider');
    assert.equal(sProvWin.data.provider.enabled, true);
    assert.equal(sProvWin.data.provider.source, 'canonical');
  } finally {
    directDb.close();
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
