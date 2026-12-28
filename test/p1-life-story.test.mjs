import test from 'node:test';
import assert from 'node:assert/strict';
import { lifeWorld, lifeAction, lifeSnapshot } from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';

const world = () => lifeWorld(createEmptyStudioState(), createRpWorldState());

test('shared memories follow the witness and exclude withdrawn or obsolete facts', () => {
  const rp = createRpWorldState({history:[
    {role:'narrator',witness:'venti',turn:1,content:'在广场听歌'},
    {role:'narrator',witness:'amber',turn:2,content:'在城外巡逻'},
    {role:'narrator',witness:'venti',turn:3,content:'已撤回',loreRefs:[{id:'gone'}]},
    {role:'narrator',witness:'venti',turn:4,content:'已过期',loreIds:['lore_poem']},
  ]});
  const {actors} = lifeSnapshot(world(),rp);
  const memories = id => actors.find(a => a.id === id).memories.map(m => m.text);
  assert.deepEqual(memories('venti'),['在广场听歌']);
  assert.deepEqual(memories('amber'),['在城外巡逻']);
  assert.deepEqual(memories('flora'),[]);
  assert.equal(rp.history.length,4);
});
function go(state, op, options = {}) {
  const r = lifeAction(state, {actorId:'venti', op, ...options});
  assert.ok(r.ok, r.code);
  return r.state;
}

test('fatigue defers a commission, serialized commission returns a report and preserves the plan', () => {
  const s = structuredClone(world());
  s.actors.venti.dynamics.stocks['venti.fatigue'].value = 72;
  const planned = go(s,'plan',{action:'train'});
  const pending = go(planned,'request');
  assert.equal(lifeAction(pending,{op:'request',actorId:'venti'}).code, 'ALREADY_REQUESTED');
  const rest = go(pending,'step');
  assert.equal(rest.actors.venti.life.activity,'休息');
  assert.equal(rest.actors.venti.life.request.status,'pending');
  const report = go(JSON.parse(JSON.stringify(rest)),'step');
  assert.equal(report.actors.venti.life.request.status,'done');
  assert.equal(report.actors.venti.life.plan,'train');
  const spoken = go(report,'talk',{note:'打听到什么消息？'});
  assert.ok(spoken.actors.venti.life.log.at(-1).text.includes(report.actors.venti.life.request.report));
  assert.match(go(spoken,'step').actors.venti.life.activity,/练习/);
});

test('leaving the location pauses the request until return or explicit cancellation', () => {
  const s = go(world(),'request');
  const plaza = s.scenes.windblume_plaza;
  plaza.occupants = plaza.occupants.filter(id => id !== 'venti');
  s.scenes.floral_whisper.occupants.push('venti');
  const away = go(s,'step');
  const info = lifeSnapshot(away,createRpWorldState()).actors.find(a=>a.id==='venti');
  assert.match(info.request.delay,/已离开风花广场/);
  assert.equal(info.request.status,'pending');
  const cancelled = go(away,'cancel');
  assert.equal(go(cancelled,'request').actors.venti.life.request.sceneId,'floral_whisper');
  away.scenes.floral_whisper.occupants = ['flora'];
  away.scenes.windblume_plaza.occupants.push('venti');
  assert.equal(go(away,'step').actors.venti.life.request.status,'done');
});

test('local conditions change the report and private questions stay with the intended recipient', () => {
  const s = world();
  const noisy = structuredClone(s);
  noisy.scenes.windblume_plaza.dynamics.stocks['windblume_plaza.noise'].value = 88;
  const report = w => go(go(w,'request'),'step').actors.venti.life.request.report;
  assert.notEqual(report(s),report(noisy));
  const spoken = go(s,'talk',{note:'你累吗？'});
  assert.match(spoken.actors.venti.life.log[0].text,/我还有精神/);
  assert.deepEqual(spoken.actors.amber,s.actors.amber);
  assert.equal(spoken.tick,s.tick);
});
