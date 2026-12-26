// Round 6: world-model stacked predict, wm branch persistence vs non-wm AU branches, VM lint and VM trace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { lintEventPages } from '../src/core/world_vm.mjs';
import { createEmptyStudioState, applyStudioAction } from '../src/core/unified_studio_store.mjs';

const makeServer = (tmp) => createMondstadtRpgServer({
  configPath: path.join(tmp, 'config', 'app_config.json'),
  dataPath: path.join(tmp, 'data', 'user_data.json'),
  dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
  assetsDir: path.join(tmp, 'assets'),
});
const jsonInit = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('WM-AU-1: stacked policy + event interventions return ordered, compounding incremental steps', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-wmau1-'));
  const srv = makeServer(tmp);
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const predict = async (body) => {
      const r = await fetch(`${base}/api/world-model/predict`, jsonInit('POST', body));
      assert.equal(r.status, 200);
      return r.json();
    };
    const policy = { text: '颁布全面禁酒令', kind: 'policy', delayTicks: 2 };
    const event = { text: '酒馆爆发剧烈冲突，引发危机', kind: 'event', delayTicks: 4 };
    const stacked = await predict({ interventions: [policy, event], ticks: 30 });
    assert.equal(stacked.ok, true);
    assert.equal(stacked.stackedSteps.length, 2);
    const [s1, s2] = stacked.stackedSteps;
    assert.deepEqual([s1.step, s2.step], [1, 2]);
    assert.equal(s1.kind, 'policy');
    assert.equal(s2.kind, 'event');
    const r2 = (v) => Math.round(v * 100) / 100;
    for (const k of ['tension', 'order', 'stress']) {
      assert.equal(s1.incremental[k], s1.cumulative[k]);
      assert.equal(r2(s1.cumulative[k] + s2.incremental[k]), s2.cumulative[k]);
    }
    assert.equal(stacked.diff.tension, s2.cumulative.tension);
    const single = await predict({ interventions: [event], ticks: 30 });
    assert.equal(single.stackedSteps.length, 1);
    const compound = ['tension', 'order', 'stress'].some((k) => s2.incremental[k] !== 0);
    assert.ok(compound, 'second stacked step must change macro state beyond step one');
    const differs = ['tension', 'order', 'stress'].some((k) => s2.cumulative[k] !== single.stackedSteps[0].cumulative[k]);
    assert.ok(differs, 'stacked policy+event must not equal the event alone');
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('WM-AU-2: wm branches persist across restart, keep non-wm AU branch, stale tick 409, delete scoped', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-wmau2-'));
  let srv = makeServer(tmp);
  try {
    let base = `http://127.0.0.1:${(await srv.start(0)).port}`;
    const studio = (body) => fetch(`${base}/api/studio/action`, jsonInit('POST', body));
    const saved = await studio({ op: 'save_au_branch', id: 'au_keep', label: '保留的AU分叉' });
    assert.equal(saved.status, 200);
    const auIds = async () => (await (await fetch(`${base}/api/studio/state`)).json()).auBranches.map((b) => b.id);
    assert.deepEqual(await auIds(), ['au_keep']);

    const created = await fetch(`${base}/api/world-model/branches`, jsonInit('POST', {
      text: '颁布全面禁酒令', kind: 'policy', label: 'wm甲',
    }));
    assert.equal(created.status, 200);
    const cj = await created.json();
    assert.equal(cj.ok, true);
    assert.equal(cj.branch.kind, 'world_model');
    const wmId = cj.branch.id;
    assert.deepEqual((await auIds()).sort(), ['au_keep', wmId].sort());

    const listed = await (await fetch(`${base}/api/world-model/branches`)).json();
    assert.deepEqual(listed.branches.map((b) => b.id), [wmId]);

    await srv.stop();
    srv = makeServer(tmp);
    base = `http://127.0.0.1:${(await srv.start(0)).port}`;
    const after = await (await fetch(`${base}/api/world-model/branches`)).json();
    assert.deepEqual(after.branches.map((b) => b.id), [wmId]);
    assert.deepEqual((await auIds()).sort(), ['au_keep', wmId].sort());

    const staleBody = { text: '颁布全面禁酒令', expectedTick: 987654 };
    const stale = await fetch(`${base}/api/world-model/branches`, jsonInit('POST', staleBody));
    assert.equal(stale.status, 409);
    const sj = await stale.json();
    assert.equal(sj.code, 'STALE_TICK');
    assert.equal((await (await fetch(`${base}/api/world-model/branches`)).json()).branches.length, 1);

    const del = await fetch(`${base}/api/world-model/branches?id=${encodeURIComponent(wmId)}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).deleted, wmId);
    assert.deepEqual(await auIds(), ['au_keep']);

    const delAu = await fetch(`${base}/api/world-model/branches?id=au_keep`, { method: 'DELETE' });
    assert.equal(delAu.status, 404);
    assert.equal((await delAu.json()).code, 'BRANCH_NOT_FOUND');
    assert.deepEqual(await auIds(), ['au_keep']);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VM-LINT-1: lintEventPages flags a broken page and reports zero issues once fixed', () => {
  const st = createEmptyStudioState();
  const ctx = { actors: st.actors, scenes: st.scenes };
  const broken = [{
    id: 'pg_broken',
    commands: [
      { op: 'teleport_actor', targetId: 'oc_1' },
      { op: 'pulse_stock', scope: 'scene', targetId: 'sc_missing', key: 'tension', delta: 5 },
      { op: 'add_belief', actorId: 'ghost_actor', text: 'x' },
    ],
  }];
  const bad = lintEventPages(broken, ctx);
  assert.equal(bad.ok, false);
  const codes = bad.issues.map((i) => i.code).sort();
  assert.deepEqual(codes, ['DANGLING_ACTOR_REF', 'DANGLING_SCENE_REF', 'UNKNOWN_VM_OP']);
  assert.ok(bad.issues.every((i) => i.pageId === 'pg_broken'));
  const fixed = [{
    id: 'pg_broken',
    commands: [
      { op: 'set_switch', key: 'alarm', value: true },
      { op: 'pulse_stock', scope: 'scene', targetId: 'sc_1', key: 'tension', delta: 5 },
      { op: 'add_belief', actorId: 'oc_1', text: 'x' },
    ],
  }];
  const good = lintEventPages(fixed, ctx);
  assert.equal(good.ok, true);
  assert.equal(good.issueCount, 0);
  assert.deepEqual(good.issues, []);
});

test('VM-TRACE-1: run_vm returns deterministic non-empty vmTrace reflecting real state mutation', () => {
  const commands = [
    { op: 'set_switch', key: 'alarm', value: true },
    { op: 'pulse_stock', scope: 'actor', targetId: 'oc_1', key: 'arousal', delta: 20, reason: 'test' },
    { op: 'add_belief', actorId: 'oc_1', bucket: 'suspects', text: '有人动过账本' },
    { op: 'no_such_op' },
  ];
  const run = () => applyStudioAction(createEmptyStudioState(), { op: 'run_vm', commands });
  const a = run();
  const b = run();
  assert.equal(a.ok, true);
  assert.ok(Array.isArray(a.vmTrace) && a.vmTrace.length === 4);
  assert.deepEqual(a.vmTrace, b.vmTrace);
  assert.deepEqual(a.vmTrace.map((t) => t.op), ['set_switch', 'pulse_stock', 'add_belief', 'no_such_op']);
  assert.equal(a.vmTrace[1].target, 'oc_1.arousal');
  assert.equal(a.vmTrace[3].code, 'UNKNOWN_VM_OP');
  const before = createEmptyStudioState();
  assert.equal(before.switches.alarm, undefined);
  assert.equal(a.state.switches.alarm, true);
  assert.deepEqual(a.state.actors.oc_1.beliefs.suspects, ['有人动过账本']);
  assert.notDeepEqual(a.state.actors.oc_1.dynamics, before.actors.oc_1.dynamics);
  assert.equal(a.state.lastResult.kind, 'vm_run');
  assert.equal(a.state.lastResult.steps, 4);
  assert.deepEqual(a.state.actors, b.state.actors);
});
