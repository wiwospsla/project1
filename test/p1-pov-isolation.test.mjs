import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createActorCard, createSceneCard } from '../src/core/entity_cards.mjs';
import { compileStudioSteeringForRp } from '../src/core/studio_rp_bridge.mjs';
import { createRpWorldState, applyRpTurn, companionView, buildRpPrompt } from '../src/core/rp_engine.mjs';

test('private conversations and commitments survive serialization only for their witness', () => {
  const initial = createRpWorldState({ history: [{ role: 'narrator', content: '未标记的旧记录' }] });
  const next = applyRpTurn(initial, { playerAction: '秘密口令', turnResult: {
    narration: '只对同行说', memoryAdd: '私下记忆', promiseAdd: '秘密承诺', companion: '琴' } });
  const saved = createRpWorldState(JSON.parse(JSON.stringify(next)));
  const prompt = state => JSON.stringify(buildRpPrompt(companionView(state), '观察'));
  assert.doesNotMatch(prompt(saved), /秘密口令|只对同行说|私下记忆|秘密承诺|未标记的旧记录/);
  const back = prompt({ ...saved, companion: initial.companion });
  for (const text of ['秘密口令', '只对同行说', '私下记忆', '秘密承诺']) assert.ok(back.includes(text));
  assert.doesNotMatch(back, /未标记的旧记录/);
  assert.equal(saved.history[0].content, '未标记的旧记录');
});

test('private information and remote encounters do not change the current actor projection', () => {
  const s = createEmptyStudioState();
  const rpState = { companion: '甲', scene: 'sc_1' };
  s.actors.oc_1.name = '甲';
  const project = () => compileStudioSteeringForRp(s, { rpState });
  const before = project();
  s.actors.b = createActorCard({ id: 'b', name: '乙', beliefs: { knows: ['另一条秘密'] } });
  s.scenes.far = createSceneCard({ id: 'far', name: '远处' });
  s.activeGamelet = { actorId: 'b', sceneId: 'sc_1', title: '未公开的谈判' };
  assert.equal(project(), before);
  s.activeGamelet = { ...s.activeGamelet, actorId: 'oc_1', sceneId: 'far' };
  assert.equal(project(), before);
  s.activeGamelet.sceneId = 'sc_1';
  assert.match(project(), /未公开的谈判/);
});

test('45 authored lore entries survive a restart with distinct IDs and visibility intact', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-lore-'));
  const open = () => createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  let app = open();
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  let address = await app.start(0, '127.0.0.1');
  const endpoint = method => `http://127.0.0.1:${address.port}/api/rp/${method}`;
  const read = async () => (await (await fetch(endpoint('state'))).json()).state.lorebook;
  const original = await read();
  const added = [];
  for (let i = 0; i < 45; i++) {
    const res = await fetch(endpoint('lore'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['回声'], content: `记录${i}`, visibility: i ? 'public' : 'author' }) });
    assert.ok(res.ok);
    added.push((await res.json()).entry);
  }
  await app.stop();
  app = open();
  address = await app.start(0, '127.0.0.1');
  const restored = await read();
  assert.deepEqual(restored, [...original, ...added]);
  assert.equal(new Set(restored.map(l => l.id)).size, restored.length);
  assert.equal(restored[original.length].visibility, 'author');
});

test('actual RP gateway excludes author secrets and ignores unrelated actor overrides', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-pov-'));
  let messages;
  const mock = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    messages = JSON.parse(raw).messages;
    const content = JSON.stringify({ narration: '风吹过广场。', companion: '温迪', speaker: '温迪', memoryAdd: '仅对同行说的暗号' });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  const app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  t.after(async () => { await app.stop(); mock.close(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  for (const [visibility, content] of [['public', '公开口信'], ['actor', '同行密语'], ['author', '后台真相']]) {
    const added = await fetch(`http://127.0.0.1:${port}/api/rp/lore`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['广场', '骑士团的安排'], visibility, content, actorId: 'venti' }) });
    assert.equal((await added.json()).entry.visibility, visibility);
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/rp/turn`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    body: JSON.stringify({ llmBaseUrl: `http://127.0.0.1:${mock.address().port}`, action: '看看广场', actorId: 'jean' }) });
  const out = await response.json();
  assert.equal(out.mode, 'llm_live');
  assert.equal(out.turn.narration, '风吹过广场。');
  const prompt = messages[0].content;
  assert.equal(/隐藏底牌|认知盲区|夜巡戒严能防骚乱|导演候选钩子/.test(prompt), false);
  assert.match(prompt, /真相不能靠训令灌输/);
  assert.match(prompt, /公开口信/);
  assert.match(prompt, /同行密语/);
  assert.doesNotMatch(prompt, /后台真相/);
  assert.doesNotMatch(JSON.stringify(out.activeLore), /同行密语|后台真相/);
  const second = await fetch(`http://127.0.0.1:${port}/api/rp/turn`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    body: JSON.stringify({ llmBaseUrl: `http://127.0.0.1:${mock.address().port}`, action: '去问琴关于骑士团的安排' }) });
  const redirected = await second.json();
  assert.match(messages[0].content, /夜巡戒严能防骚乱/);
  assert.doesNotMatch(JSON.stringify(messages), /仅对同行说的暗号|真相不能靠训令灌输|同行密语|后台真相/);
  assert.match(messages[0].content, /公开口信/);
  assert.doesNotMatch(redirected.turn.narration, /同行密语|后台真相/);
  assert.equal(redirected.llmError, 'SPEAKER_MISMATCH');
  assert.equal(redirected.state.companion, '琴');
  assert.equal(redirected.state.history.at(-1).witness, 'jean');
  assert.equal(redirected.turn.speaker, '琴');
  assert.notEqual(redirected.turn.narration, out.turn.narration);
  const post = (method, body) => fetch(`http://127.0.0.1:${port}/api/rp/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const privateId = out.state.lorebook.find(l => l.content === '同行密语').id;
  const patch = { id: privateId, keys: ['回声'], content: '私信新内容' };
  const edited = await (await post('lore', patch)).json();
  assert.equal(edited.entry.visibility, 'actor');
  assert.equal(edited.entry.actorId, 'venti');
  assert.equal((await post('lore', { ...patch, actorId: 'unknown' })).status, 400);
  const local = await (await post('turn', { action: '回声', offline: true })).json();
  assert.doesNotMatch(local.turn.narration, /私信新内容/);
  assert.equal(local.activeLore.some(l => l.id === privateId), false);
  const switched = await (await post('preset', { preset: 'dsmp_s2' })).json();
  assert.equal(switched.state.lorebook.some(l => l.content === patch.content), false);
  assert.equal((await post('lore', { ...patch, visibility: 'actor', actorId: 'venti' })).status, 400);
});
