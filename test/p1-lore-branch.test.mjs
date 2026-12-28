import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { companionView, buildRpPrompt } from '../src/core/rp_engine.mjs';

test('shared lore survives switching while branch answers and witnessed dialogue replay together', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-branch-'));
  const app = createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await app.start(0, '127.0.0.1');
  const api = async (route, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${route}`, body && { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json();
    assert.equal(r.status, 200, data.code);
    return data;
  };
  const op = (op,id) => api('studio/action', {op,id});
  const lore = content => api('rp/lore', {id:'key', keys:['石塔'], origin:'branch',content});
  const turn = () => api('rp/turn', {offline:true,action:'检查石塔'});
  await api('studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'jean' });
  const intent = intention => api('story-process/update', { op: 'bdi', id: 'jean', intention });
  await intent('查井底');
  await lore('井底');
  await turn();
  await op('save_au_branch','A');
  await intent('看守城门');
  await lore('城门');
  await turn();
  await op('save_au_branch','B');
  await api('rp/lore',{keys:['公共'],content:'共同背景'});
  const check = async expected => {
    const s = (await api('rp/state')).state;
    assert.deepEqual(s.lorebook.filter(l => l.origin === 'branch').map(l => l.content), [expected]);
    assert.ok(s.lorebook.some(l => l.content === '共同背景'));
    assert.match(s.history.at(-1).content, new RegExp(expected));
    if (expected === '井底') assert.doesNotMatch(JSON.stringify(buildRpPrompt(companionView(s),'检查石塔')), /城门/);
  };
  const shownIntent = response => response.canonical.actors.find(a => a.actorId === 'oc_1').storyBdi.intention;
  assert.equal(shownIntent(await op('load_au_branch','A')), '查井底'); await check('井底');
  assert.equal(shownIntent(await op('studio_undo')), '看守城门'); await check('城门');
  assert.equal(shownIntent(await op('studio_redo')), '查井底'); await check('井底');
  await api('rp/save-slot',{slot:1});
  await op('load_au_branch','B'); await check('城门');
  await api('rp/load-slot',{slot:1}); await check('井底');
  assert.match((await turn()).turn.narration, /井底/);
  await op('load_au_branch', 'B');
  const advanced = (await turn()).state;
  const stale = await fetch(`http://127.0.0.1:${port}/api/studio/action`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'studio_undo' }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'STALE_BRANCH_HISTORY');
  assert.deepEqual((await api('rp/state')).state, advanced);
  await op('save_au_branch', 'same');
  await api('studio/action', { op: 'create_actor', name: '过客' });
  await op('load_au_branch', 'same');
  const later = (await turn()).state;
  const rejected = await fetch(`http://127.0.0.1:${port}/api/studio/action`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'studio_undo' }) });
  assert.equal(rejected.status, 409);
  assert.deepEqual((await api('rp/state')).state, later);
});
