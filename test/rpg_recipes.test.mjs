// test/rpg_recipes.test.mjs - Composable RPG recipes (Lego builder): each recipe wires real stocks/switches/pages/cube
// items through existing ops, lints clean, is idempotent on re-apply, and unknown recipe ids fail closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStudioAction,
  buildStudioSnapshot,
  createEmptyStudioState,
} from '../src/core/unified_studio_store.mjs';
import { executeVmCommands, lintEventPages } from '../src/core/world_vm.mjs';

const EXPECT = {
  shop_item: { stocks: ['gold', 'hp', 'potion'], switches: ['shop_open'], pages: 2, icebergs: [], clips: 0 },
  quest_hidden: {
    stocks: ['reputation'], switches: ['quest_letter_open', 'quest_letter_done', 'quest_secret_clue'],
    pages: 2, icebergs: ['ice_recipe_old_letter'], clips: 1,
  },
  day_night_cycle: {
    stocks: ['clock_hour'], switches: ['is_night', 'is_raining'], pages: 2, icebergs: ['ice_recipe_night_fog'], clips: 0,
  },
  dice_check: { stocks: ['courage', 'tension'], switches: ['check_passed', 'check_fumbled'], pages: 2, icebergs: [], clips: 1 },
  custom_stat_decay: { stocks: ['sanity'], switches: ['sanity_low'], pages: 1, icebergs: ['ice_recipe_mind_crack'], clips: 0 },
};

function apply(st, recipeId) {
  const r = applyStudioAction(st, { op: 'apply_recipe', recipeId });
  assert.equal(r.ok, true, `${recipeId} failed: ${r.code}`);
  return r;
}

function placementIds(st) {
  return (st.cube?.timelinePlacements || []).map((p) => p.id);
}

for (const [recipeId, exp] of Object.entries(EXPECT)) {
  test(`recipe ${recipeId} wires real stocks/switches/pages/icebergs/clips and lints clean`, () => {
    const base = createEmptyStudioState();
    const basePages = base.pages.length;
    const { state: st, added } = apply(base, recipeId);
    const actor = st.actors[st.activeActorId];
    for (const key of exp.stocks) {
      assert.ok(actor.dynamics.stocks[`${actor.id}.${key}`], `missing stock ${key}`);
    }
    for (const key of exp.switches) assert.notEqual(st.switches[key], undefined, `missing switch ${key}`);
    assert.equal(st.pages.length - basePages, exp.pages);
    assert.equal(added.pages, exp.pages);
    for (const id of exp.icebergs) assert.ok(st.cube.icebergNodes[id], `missing iceberg ${id}`);
    assert.equal(added.clips, exp.clips);
    if (exp.clips) assert.equal(placementIds(st).filter((id) => id.startsWith('pl_recipe_')).length, exp.clips);
    const lint = lintEventPages(st.pages, { actors: st.actors, scenes: st.scenes });
    assert.equal(lint.ok, true);
    assert.equal(lint.issueCount, 0, JSON.stringify(lint.issues));
  });

  test(`recipe ${recipeId} is idempotent on double-apply`, () => {
    const { state: once } = apply(createEmptyStudioState(), recipeId);
    const second = apply(once, recipeId);
    const zero = Object.values(second.added).every((n) => n === 0);
    assert.equal(zero, true, `second apply added ${JSON.stringify(second.added)}`);
    assert.deepEqual(second.state.pages, once.pages);
    assert.deepEqual(second.state.switches, once.switches);
    assert.deepEqual(second.state.cube.icebergNodes, once.cube.icebergNodes);
    assert.deepEqual(second.state.cube.timelinePlacements, once.cube.timelinePlacements);
    assert.deepEqual(second.state.actors, once.actors);
  });
}

test('all five recipes compose into one project with clean lint', () => {
  let st = createEmptyStudioState();
  const basePages = st.pages.length;
  for (const id of Object.keys(EXPECT)) st = apply(st, id).state;
  const expectedPages = Object.values(EXPECT).reduce((s, e) => s + e.pages, 0);
  assert.equal(st.pages.length - basePages, expectedPages);
  const lint = lintEventPages(st.pages, { actors: st.actors, scenes: st.scenes });
  assert.equal(lint.issueCount, 0, JSON.stringify(lint.issues));
});

test('snapshot exposes exactly 5 recipe metadata entries with wiring summaries', () => {
  const snap = buildStudioSnapshot(createEmptyStudioState());
  assert.equal(snap.recipes.length, 5);
  assert.deepEqual(snap.recipes.map((r) => r.id).sort(), Object.keys(EXPECT).sort());
  for (const r of snap.recipes) {
    assert.ok(r.label && r.desc && Array.isArray(r.tags), `bad metadata for ${r.id}`);
    assert.ok(r.wires && Array.isArray(r.wires.stocks) && Array.isArray(r.wires.switches), `bad wires for ${r.id}`);
  }
});

test('unknown recipeId fails closed with UNKNOWN_RECIPE and does not mutate state', () => {
  const empty = createEmptyStudioState();
  const before = JSON.stringify(empty);
  const r = applyStudioAction(empty, { op: 'apply_recipe', recipeId: 'no_such_recipe' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'UNKNOWN_RECIPE');
  assert.equal(JSON.stringify(empty), before);
});

test('play_bgm pure VM updates stageAudio, empty url fades out cleanly, blank url warns EMPTY_BGM_URL', () => {
  const st = createEmptyStudioState();
  const base = { actors: st.actors, scenes: st.scenes, switches: st.switches };
  const res = executeVmCommands({
    ...base,
    commands: [{ op: 'play_bgm', url: '/assets/bgm/night.mp3', fadeMs: 800, label: '夜色主题' }],
    tick: 3,
  });
  assert.equal(res.ok, true);
  assert.equal(res.stageAudio.url, '/assets/bgm/night.mp3');
  assert.equal(res.stageAudio.fadeMs, 800);
  assert.equal(res.stageAudio.tick, 3);
  assert.equal(res.trace.length, 1);
  assert.equal(res.trace[0].op, 'play_bgm');
  assert.equal(res.trace[0].ok, true);
  const fade = executeVmCommands({
    ...base,
    commands: [{ op: 'play_bgm', url: '', fadeMs: 900, label: '淡出停乐', stop: true }],
  });
  assert.equal(fade.stageAudio.url, '');
  assert.equal(fade.stageAudio.fadeMs, 900);
  assert.equal(fade.trace[0].ok, true);
  const clean = lintEventPages([
    { id: 'pg_a', commands: [{ op: 'play_bgm', url: '/assets/bgm/a.mp3', fadeMs: 500 }] },
    { id: 'pg_b', commands: [{ op: 'play_bgm', url: '', fadeMs: 900, stop: true }] },
  ]);
  assert.equal(clean.ok, true);
  assert.equal(clean.issueCount, 0, JSON.stringify(clean.issues));
  const blank = lintEventPages([{ id: 'pg_c', commands: [{ op: 'play_bgm', fadeMs: 600 }] }]);
  assert.equal(blank.ok, true);
  assert.equal(blank.issueCount, 1);
  assert.equal(blank.issues[0].code, 'EMPTY_BGM_URL');
  assert.equal(blank.issues[0].level, 'warn');
  assert.equal(blank.issues[0].pageId, 'pg_c');
});

test('upsert_page with play_bgm command surfaces stageAudio and vmTrace through run_vm', () => {
  const base = createEmptyStudioState();
  const st = { ...base, switches: { ...base.switches, bgm_on: true } };
  const up = applyStudioAction(st, {
    op: 'upsert_page', id: 'pg_bgm_test', label: '入夜切曲', priority: 60, trigger: 'autorun',
    condition: { switchTrue: 'bgm_on' },
    commands: [{ op: 'play_bgm', url: '/assets/bgm/night.mp3', fadeMs: 750, label: '夜色主题' }],
  });
  assert.equal(up.ok, true, up.code);
  const page = up.state.pages.find((p) => p.id === 'pg_bgm_test');
  assert.equal(page.commands[0].op, 'play_bgm');
  assert.equal(page.commands[0].url, '/assets/bgm/night.mp3');
  const lint = lintEventPages(up.state.pages, { actors: up.state.actors, scenes: up.state.scenes });
  assert.equal(lint.issueCount, 0, JSON.stringify(lint.issues));
  const run = applyStudioAction(up.state, { op: 'run_vm' });
  assert.equal(run.ok, true, run.code);
  assert.equal(run.vmTrace.length, 1);
  assert.equal(run.vmTrace[0].op, 'play_bgm');
  assert.equal(run.vmTrace[0].ok, true);
  assert.equal(run.vmTrace[0].url, '/assets/bgm/night.mp3');
  assert.equal(run.state.stageAudio.url, '/assets/bgm/night.mp3');
  assert.equal(run.state.stageAudio.fadeMs, 750);
  const snap = buildStudioSnapshot(run.state);
  assert.equal(snap.stageAudio.url, '/assets/bgm/night.mp3');
  assert.equal(snap.lastVmTrace[0].op, 'play_bgm');
  const off = applyStudioAction(run.state, {
    op: 'upsert_page', id: 'pg_bgm_off', label: '停乐', priority: 70, trigger: 'autorun',
    condition: { switchTrue: 'bgm_on' },
    commands: [{ op: 'play_bgm', url: '', fadeMs: 900, label: '淡出', stop: true }],
  });
  assert.equal(off.ok, true, off.code);
  const run2 = applyStudioAction(off.state, { op: 'run_vm' });
  assert.equal(run2.ok, true, run2.code);
  assert.equal(run2.vmTrace[0].op, 'play_bgm');
  assert.equal(run2.state.stageAudio.url, '');
  assert.equal(run2.state.stageAudio.fadeMs, 900);
});
