import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

import { planOrphanGc } from '../src/core/asset_pipeline.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createKvPartsStore, readKvJsonForAnyKey } from '../src/infrastructure/kv_parts_store.mjs';

test('GC protects live and historical sources and frees actual orphans', () => {
  const assets = ['live', 'page', 'common', 'history', 'free'].map(assetId => ({ assetId, url: `/assets/${assetId}.ogg` }));
  const state = { stageAudio: { url: assets[0].url }, pages: [{ commands: [{ op: 'play_bgm', url: assets[1].url }] }],
    commonEvents: { a: [{ op: 'play_bgm', url: assets[2].url }] }, restoreSources: [{ stageAudio: { url: assets[3].url } }] };
  assert.deepEqual(planOrphanGc(assets, state).deletableIds, ['free']);
});

async function session(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-continuity-'));
  let app, url;
  const restart = async () => {
    await app?.stop();
    app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
      dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
    url = `http://127.0.0.1:${(await app.start(0, '127.0.0.1')).port}/api/`;
  };
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  await restart();
  const api = async (p, body) => {
    const res = await fetch(url + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) } : {});
    const out = await res.json();
    assert.ok(res.ok, JSON.stringify(out).slice(0, 120));
    return out;
  };
  const turn = action => api('rp/turn', { action, offline: true, delta: { tension: 4 } });
  const undoStatus = async () => (await fetch(url + 'rp/undo', { method: 'POST', body: '{}' })).json();
  let gameSeq = 0;
  const gameApi = async (body) => {
    const s = await api('studio/state');
    return api('studio/action', {
      projectId: s.projectId,
      epoch: s.epoch,
      expectedRev: s.studioRev,
      commandId: `cont-${++gameSeq}`,
      ...(body.op === 'step_gamelet' ? { instanceId: s.activeGamelet?.instanceId ?? null } : {}),
      ...body,
    });
  };
  return { api, gameApi, turn, restart, undoStatus, dbPath: join(dir, 'data/db.sqlite') };
}

test('undo cannot overwrite subsequent edits and scene/frame slots can be released', async t => {
  const { api, turn, undoStatus } = await session(t);
  await turn('前往花店');
  await api('rp/set-var', { key: 'tension', value: 78 });
  assert.equal((await undoStatus()).code, 'NOTHING_TO_UNDO');
  assert.equal((await api('rp/state')).state.variables.tension, 78);
  const dataBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  for (const slot of ['scene_floral_whisper', 'frame_p1']) {
    const up = await api('assets/upload', { slot, filename: 'a.png', mime: 'image/png', dataBase64 });
    assert.ok(up.url);
    const clear = await api('assets/clear', { slot });
    assert.equal(clear.cleared, true);
    assert.equal(Object.hasOwn(clear.slots, slot), false);
  }
});

test('offline HTTP turn respects questions, negation and conditional scope before committing a move', async t => {
  const { api } = await session(t);
  const before = (await api('rp/state')).state;
  for (const action of ['去酒馆？', '如果下雨，我去酒馆', '我没有拆开诗签', '我想弹琴']) {
    const { state } = await api('rp/turn', { action, offline: true });
    assert.equal(state.scene, before.scene, action);
    assert.equal(state.companion, before.companion, action);
    assert.deepEqual(state.quests, before.quests, action);
  }
  const moved = await api('rp/turn', { action: '去酒馆？我还是去花店。', offline: true });
  assert.equal(moved.state.scene, 'floral_whisper');
});

test('legacy saves restore preset, retain studio, and preserve absolute index from history', async t => {
  const { api, turn, dbPath } = await session(t);
  await turn('前往花店');
  await api('rp/save-slot', { slot: 1 });
  const db = new DatabaseSync(dbPath);
  try {
    const old = readKvJsonForAnyKey(db, 'rp_quicksave_1').value;
    delete old.world;
    delete old.rpState.turn;
    old.rpState.history.at(-1).turn = 82;
    createKvPartsStore(db).write('rp_quicksave_1', old, {
      selectKv: db.prepare('SELECT value FROM rp_kv WHERE key=?'),
      selectKvShardKeys: db.prepare('SELECT key FROM rp_kv WHERE key >= ? AND key < ?'),
      deleteKv: db.prepare('DELETE FROM rp_kv WHERE key=?'),
    });
  } finally { db.close(); }
  await api('rp/preset', { preset: 'dsmp_s2' });
  await api('rp/lore', { keys: ['雪'], content: '冬天' });
  assert.equal((await api('rp/state')).preset, 'dsmp_s2');
  const before = await api('studio/state');
  await api('rp/load-slot', { slot: 1 });
  assert.equal((await api('rp/state')).state.turn, 82);
  assert.equal((await api('studio/state')).tick, before.tick);
  assert.equal((await turn('观察')).state.turn, 83);
});

test('duel actor, prior, regret and consequences replay identically after restart and load', async t => {
  const { api, gameApi, restart } = await session(t);
  const step = playerMove => gameApi({ op: 'step_gamelet', playerMove });
  await gameApi({ op: 'launch_gamelet', type: 'wits_duel' });
  await step('press');
  const second = await step('reframe');
  assert.equal(second.activeGamelet.lastExchange.prior.press, 0.4);
  await api('rp/save-slot', { slot: 2 });
  const third = await step('guard');
  await restart();
  await api('rp/load-slot', { slot: 2 });
  const restored = await api('studio/state');
  assert.deepEqual(restored.activeGamelet, second.activeGamelet);
  const replay = await step('guard');
  assert.deepEqual(replay.activeGamelet, third.activeGamelet);
  assert.ok(replay.actors);
  assert.deepEqual(replay.actors, third.actors);
});

test('a partially fired iceberg resumes after restart and load without repeating the first event', async t => {
  const { api, restart } = await session(t);
  const act = body => api('studio/action', body);
  await act({ op: 'cube_upsert_iceberg', id: 'ice', emergence: 74, ratePerTick: 2 });
  for (const id of ['first', 'second']) {
    await act({ op: 'cube_upsert_bundle', id, icebergRef: 'ice',
      triggerFacet: { condition: id === 'second' ? { switchTrue: 'witness' } : {} },
      effectFacet: { commands: [{ op: 'add_trace', text: id }] } });
  }
  const partial = await act({ op: 'cube_step_iceberg' });
  assert.deepEqual(partial.cube.emergenceProgress.ice.completed, ['first']);
  await api('rp/save-slot', { slot: 3 });
  await restart();
  await api('rp/load-slot', { slot: 3 });
  await act({ op: 'run_vm', commands: [{ op: 'set_switch', key: 'witness', value: true }] });
  const final = await act({ op: 'tick_world', ticks: 1 });
  assert.equal(final.cube.icebergNodes.ice.waterLevel, 'aftermath');
  assert.deepEqual(final.scenes[0].traces.map(x => x.text), ['first', 'second']);
});

test('two icebergs queue behind the live duel and survive save, restart and load', async t => {
  const { api, gameApi, restart } = await session(t);
  const act = body => ['launch_gamelet', 'step_gamelet', 'resume_gamelet'].includes(body?.op) ? gameApi(body) : api('studio/action', body);
  await act({ op: 'launch_gamelet', type: 'wits_duel', title: '原局' });
  const first = await act({ op: 'step_gamelet', playerMove: 'guard' });
  for (const id of ['a', 'b']) {
    await act({ op: 'cube_upsert_iceberg', id, emergence: 74, ratePerTick: 2 });
    const commands = [{ op: 'launch_gamelet', title: id, gameletType: 'wits_duel' }];
    await act({ op: 'cube_upsert_bundle', id: `event_${id}`, icebergRef: id, effectFacet: { commands } });
  }
  const queued = await act({ op: 'tick_world', ticks: 1 });
  assert.deepEqual(queued.activeGamelet, first.activeGamelet);
  assert.deepEqual(queued.pendingGamelets.map(g => g.title), ['a', 'b']);
  await api('rp/save-slot', { slot: 1 });
  const select = instanceId => act({ op: 'resume_gamelet', instanceId });
  const second = await select(queued.pendingGamelets[0].instanceId);
  assert.equal(second.activeGamelet.title, 'a');
  const undone = await act({ op: 'studio_undo' });
  assert.deepEqual(undone.pendingGamelets, queued.pendingGamelets);
  assert.deepEqual(undone.activeGamelet, first.activeGamelet);
  await api('rp/preset', { preset: 'dsmp_s2' });
  const fresh = await api('studio/state');
  assert.equal(fresh.activeGamelet, null);
  assert.deepEqual(fresh.pendingGamelets, []);
  await restart();
  await api('rp/load-slot', { slot: 1 });
  const third = await select(queued.pendingGamelets[1].instanceId);
  assert.equal(third.activeGamelet.title, 'b');
  const back = await select(first.activeGamelet.instanceId);
  assert.deepEqual(back.activeGamelet, first.activeGamelet);
  assert.deepEqual(back.pendingGamelets, queued.pendingGamelets);
});

test('absolute RP turn survives bounded history, restart and load', async t => {
  const { api, turn, restart } = await session(t);
  for (let i = 1; i <= 100; i++) assert.equal((await turn('观察')).state.turn, i);
  await api('rp/save-slot', { slot: 2 });
  await restart();
  const s = (await api('rp/state')).state;
  assert.equal(s.turn, 100);
  assert.equal(s.history.length, 60);
  await turn('继续');
  assert.equal((await api('rp/load-slot', { slot: 2 })).state.turn, 100);
  assert.equal((await turn('继续')).state.turn, 101);
});

test('undo restores RP, sim and studio, load restores OC after preset switch', async t => {
  const { api, turn, restart } = await session(t);
  await api('rp/preset', { preset: 'windblume' });
  const capture = async () => ({ rp: (await api('rp/state')).state, sim: (await api('sim/state')).sim,
    oc: (await api('oc-sim/state')).graph, tick: (await api('studio/state')).tick });
  await turn('前往花语花店');
  const before = await capture();
  await api('rp/save-slot', { slot: 1 });
  await turn('前往天使的馈赠');
  await restart();
  await api('rp/undo', {});
  assert.deepEqual(await capture(), before);
  await api('rp/preset', { preset: 'dsmp_s2' });
  assert.notDeepEqual((await capture()).oc, before.oc);
  await api('rp/load-slot', { slot: 1 });
  assert.deepEqual(await capture(), before);
});
