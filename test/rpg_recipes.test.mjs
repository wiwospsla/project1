// test/rpg_recipes.test.mjs - Composable RPG recipes (Lego builder): each recipe wires real stocks/switches/pages/cube
// items through existing ops, lints clean, is idempotent on re-apply, and unknown recipe ids fail closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStudioAction,
  buildStudioSnapshot,
  createEmptyStudioState,
} from '../src/core/unified_studio_store.mjs';
import { lintEventPages } from '../src/core/world_vm.mjs';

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
