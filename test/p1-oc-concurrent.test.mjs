import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('two OC editors cannot overwrite a newer profile even after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-oc-concurrent-'));
  const open = () => createMondstadtRpgServer({ port: 0, configDir: join(dir, 'config'), configPath: join(dir, 'config/app_config.json'),
    dataPath: join(dir, 'data/user_data.json'), dbPath: join(dir, 'data/db.sqlite'), assetsDir: join(dir, 'assets') });
  let app = open();
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  let address = await app.start(0, '127.0.0.1');
  const request = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, body && { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, ...await r.json() };
  };
  const studio = await request('studio/action', { op: 'link_actor_oc', actorId: 'oc_1', ocId: 'jean' });
  const lab = await request('oc-sim/state');
  const edit = (expectedOcRev, defense, opts = {}) => request('oc-sim/edit', {
    op: 'update_node', nodeId: 'jean', propagate: false, expectedOcRev, defense, ...opts });
  const link = { linkedActorId: 'oc_1', expectedRev: studio.studioRev };
  const latest = await edit(lab.ocRev, '先听证人');
  assert.equal(latest.status, 200);
  assert.equal(latest.graph.tick, lab.graph.tick);
  assert.equal(latest.propagation, null);
  assert.notEqual(latest.ocRev, lab.ocRev);
  assert.deepEqual(latest.graph.nodes.filter(n => n.id !== 'jean'), lab.graph.nodes.filter(n => n.id !== 'jean'));
  assert.equal((await edit(studio.ocRev, '过期修改', link)).status, 409);
  await app.stop(); app = open(); address = await app.start(0, '127.0.0.1');
  const fresh = await request('studio/state');
  assert.equal(fresh.ocRev, latest.ocRev);
  assert.equal(fresh.canonical.actors[0].ocTexts.defense, '先听证人');
  assert.equal((await edit(fresh.ocRev, '核查证词', link)).status, 200);
  assert.equal((await edit(lab.ocRev, '旧实验室')).code, 'STALE_OC_GRAPH');
  for (const route of ['reset', 'propagate']) {
    assert.equal((await request('oc-sim/' + route, { expectedOcRev: latest.ocRev })).status, 409);
  }
  assert.equal((await request('oc-sim/state')).graph.nodes.find(n => n.id === 'jean').defense, '核查证词');
});
