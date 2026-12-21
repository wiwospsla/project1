// test/project_hub_and_qol.test.mjs - RPG Maker Project Import/Export/Switch + Save/Load Slot + Undo tests
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

test('PROJECT-HUB-1 imports new game project, exports JSON, switches zero-leak, saves/loads slot & undoes turn', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-proj-hub-'));
  const srv = createMondstadtRpgServer({
    configPath: path.join(tmp, 'config', 'app_config.json'),
    dataPath: path.join(tmp, 'data', 'user_data.json'),
    dbPath: path.join(tmp, 'data', 'rp_store.sqlite'),
    assetsDir: path.join(tmp, 'assets'),
  });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;

    // 1. Import a brand-new custom game project (like RPG Maker New Project)
    const imp = await (await fetch(`${base}/api/projects/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '雪岭新传说', companion: 'Philza', openingText: '暴风雪停在木屋窗前，Philza 递来一张旧地图。',
      }),
    })).json();
    assert.equal(imp.ok, true);
    assert.equal(imp.state.companion, 'Philza');
    assert.ok(imp.turn.narration.includes('旧地图'));

    // 2. Quick-save slot 1, take a turn, undo back, reload slot 1
    const sv = await (await fetch(`${base}/api/rp/save-slot`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 1 }),
    })).json();
    assert.equal(sv.ok, true);

    const t1 = await (await fetch(`${base}/api/rp/turn`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: '查看旧地图背面' }),
    })).json();
    assert.equal(t1.ok, true);
    assert.ok(t1.state.history.length >= 3);

    const ud = await (await fetch(`${base}/api/rp/undo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(ud.ok, true);
    assert.equal(ud.state.turn, 1);

    const ld = await (await fetch(`${base}/api/rp/load-slot`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slot: 1 }),
    })).json();
    assert.equal(ld.ok, true);
    assert.equal(ld.state.companion, 'Philza');

    // 3. Export JSON package & confirm schema
    const exp = await (await fetch(`${base}/api/projects/export`)).json();
    assert.equal(exp.ok, true);
    assert.equal(exp.schema, 'p1.game_project.v1');

    // 4. Import a second project (DSMP) & switch back to first with zero bleed
    const imp2 = await (await fetch(`${base}/api/projects/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DSMP独立档', preset: 'dsmp_s2' }),
    })).json();
    assert.equal(imp2.ok, true);
    assert.equal(imp2.state.companion, 'Technoblade');

    const sw = await (await fetch(`${base}/api/projects/switch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: imp.activeId }),
    })).json();
    assert.equal(sw.ok, true);
    assert.equal(sw.state.companion, 'Philza');
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
