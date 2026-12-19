import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  PROJECTION_TYPES, createMondstadtSession, observeProjection, dispatchCommand,
} from '../src/shell/mondstadt_session.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('Z-MAP-1 kill dual-world: text_cli, rpg_theater, governor_cockpit share identical worldStateHash', () => {
  assert.deepEqual([...PROJECTION_TYPES].sort(), ['governor_cockpit', 'rpg_theater', 'text_cli']);
  const sCli = createMondstadtSession();
  const sRpg = createMondstadtSession();
  const sDiv = createMondstadtSession();

  const steps = [
    { type: 'TICK' },
    { type: 'INTERVENE', kind: 'VOUCH', targetEntityId: 'diluc', resourceKey: 'res:angel_share_stage' },
    { type: 'TICK' },
  ];
  for (const cmd of steps) {
    const r1 = dispatchCommand(sCli, 'text_cli', cmd);
    const r2 = dispatchCommand(sRpg, 'rpg_theater', cmd);
    assert.equal(r1.ok, true, 'cli dispatch must succeed');
    assert.equal(r2.ok, true, 'rpg dispatch must succeed');
    assert.equal(r1.worldHash, r2.worldHash, 'identical canonical commands must yield identical hash');
    assert.equal(r1.eventSeq, r2.eventSeq);
  }
  const vCli = observeProjection('text_cli', sCli);
  const vRpg = observeProjection('rpg_theater', sRpg);
  const vGov = observeProjection('governor_cockpit', sCli);
  assert.equal(vCli.worldHash, vRpg.worldHash);
  assert.equal(vCli.worldHash, vGov.worldHash);
  assert.equal(vRpg.zones.length, 4);
  assert.equal(vRpg.actors.length, 5);

  // Counterexample: diverging command MUST produce a different hash
  dispatchCommand(sDiv, 'text_cli', { type: 'TICK' });
  dispatchCommand(sDiv, 'text_cli', {
    type: 'INTERVENE', kind: 'CHALLENGE', targetEntityId: 'diluc', resourceKey: 'res:angel_share_stage',
  });
  const rDiv = dispatchCommand(sDiv, 'text_cli', { type: 'TICK' });
  assert.notEqual(rDiv.worldHash, vCli.worldHash, 'tampered command sequence must diverge hash');
});

test('Z-MAP-2 kill fake intervention: param patch commits, re-projects all 3 types, isolates profiles, and undoes', () => {
  const s = createMondstadtSession();
  const beforeHash = observeProjection('governor_cockpit', s).worldHash;
  const kaeyaBefore = s.paramsByEntity.kaeya.thresholds.claimMinScore;
  assert.equal(s.paramsByEntity.venti.thresholds.claimMinScore, 35);

  const patched = dispatchCommand(s, 'rpg_theater', {
    type: 'PATCH_PARAM', targetEntityId: 'venti', paramPath: 'thresholds.claimMinScore', newValue: 60,
  });
  assert.equal(patched.ok, true);
  assert.equal(s.paramVersion, 1);
  assert.equal(s.paramsByEntity.venti.thresholds.claimMinScore, 60);
  assert.equal(s.paramsByEntity.kaeya.thresholds.claimMinScore, kaeyaBefore, 'must not mutate Kaeya');

  const pCli = observeProjection('text_cli', s);
  const pRpg = observeProjection('rpg_theater', s);
  const pGov = observeProjection('governor_cockpit', s);
  assert.equal(pCli.paramVersion, 1);
  assert.equal(pRpg.paramVersion, 1);
  assert.equal(pGov.paramVersion, 1);
  assert.equal(pRpg.actors.find((a) => a.id === 'venti').params.thresholds.claimMinScore, 60);

  const ticked = dispatchCommand(s, 'rpg_theater', { type: 'TICK' });
  assert.equal(ticked.ok, true);
  assert.equal(s.world.tick, 1);

  // Undo tick, then undo param patch
  const u1 = dispatchCommand(s, 'governor_cockpit', { type: 'UNDO' });
  assert.equal(u1.ok, true);
  assert.equal(s.world.tick, 0);
  const u2 = dispatchCommand(s, 'text_cli', { type: 'UNDO' });
  assert.equal(u2.ok, true);
  assert.equal(s.paramsByEntity.venti.thresholds.claimMinScore, 35);
  assert.equal(observeProjection('governor_cockpit', s).worldHash, beforeHash);
});

test('Z-MAP-3 kill fake theater: disableContention, anonymize/shuffle, live HTTP server, and UI Bible redlines', async () => {
  const quiet = createMondstadtSession({ disableContention: true });
  dispatchCommand(quiet, 'rpg_theater', { type: 'TICK' });
  const qView = observeProjection('rpg_theater', quiet);
  assert.equal(qView.contentionBubbles.length, 0, 'disableContention must clear contention bubbles');

  const anon = createMondstadtSession({ anonymize: true, shuffleOrder: [4, 2, 0, 3, 1] });
  const aTick = dispatchCommand(anon, 'rpg_theater', { type: 'TICK' });
  assert.equal(aTick.ok, true);
  const aView = observeProjection('rpg_theater', anon);
  assert.equal(aView.actors.length, 5);
  assert.ok(aView.actors.some((a) => a.id === 'actor_0'), 'must work with anonymized IDs');

  // Static UI redlines: zero innerHTML, zero range slider, zero external CDN
  const staticDir = join(ROOT, 'src', 'ui', 'static');
  for (const name of ['mondstadt_rpg.html', 'mondstadt_rpg.css', 'mondstadt_rpg.js']) {
    const full = join(staticDir, name);
    assert.equal(existsSync(full), true, `${name} must exist`);
    const src = readFileSync(full, 'utf8');
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(src), false, `${name} forbids innerHTML`);
    assert.equal(/type\s*=\s*["']range["']|['"]range['"]/.test(src), false, `${name} forbids range slider`);
    assert.equal(/https?:\/\//i.test(src), false, `${name} forbids external CDN URLs`);
  }

  // Live HTTP server check with physically separated config and user_data
  const tmp = mkdtempSync(join(tmpdir(), 'p1-rpg-'));
  const configPath = join(tmp, 'app_config.json');
  const dataPath = join(tmp, 'user_data.json');
  const srv = createMondstadtRpgServer({ configPath, dataPath });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const snap0 = await (await fetch(`${base}/snapshot`)).json();
    assert.equal(snap0.ok, true);
    assert.equal(snap0.rpg.zones.length, 4);
    assert.equal(snap0.rpg.actors.length, 5);
    assert.equal(snap0.governor.score, undefined, 'no combined A+B score');

    const cmdRes = await (await fetch(`${base}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mappingType: 'rpg_theater', command: { type: 'TICK' } }),
    })).json();
    assert.equal(cmdRes.ok, true);
    const snap1 = await (await fetch(`${base}/snapshot`)).json();
    assert.equal(snap1.rpg.tick, 1);
    assert.equal(existsSync(configPath), true, 'config file persisted separately');
    assert.equal(existsSync(dataPath), true, 'user data persisted separately');
  } finally {
    await srv.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});
