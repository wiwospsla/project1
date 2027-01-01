import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import { compileQualityPanelReport } from '../src/core/author_preference.mjs';
import { makeBoard } from '../src/core/direction.mjs';

const AUTH = { observer: 'author' };
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;

async function startTempServer() {
  const dir = mkdtempSync(join(tmpdir(), 'p1-bb-life-'));
  const srv = createMondstadtRpgServer({ dataDir: dir, dbPath: join(dir, 'test.sqlite'), safeMode: true });
  const { port } = await srv.start(0);
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, path, body = null) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: body !== null ? { 'Content-Type': 'application/json' } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const close = async () => {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { req, close };
}

test('backbone status reports authoritative 01-12 module codes and strict contract levels', async () => {
  const { req, close } = await startTempServer();
  try {
    const st = await req('GET', '/api/backbone/status');
    assert.equal(st.status, 200);
    assert.equal(st.data.ok, true);
    assert.equal(st.data.summary.total, 12);
    assert.equal(st.data.summary.fullContract, 2);
    assert.equal(st.data.summary.domainPlanContract, 5);
    assert.equal(st.data.summary.partialContract, 4);
    assert.equal(st.data.summary.readonlyContract, 1);

    const byId = Object.fromEntries(st.data.modules.map((m) => [m.id, m]));
    assert.equal(byId.story.contractLevel, 'full');
    assert.equal(byId.gamelet.contractLevel, 'full');
    assert.equal(byId.gamelet.moduleCode, '07');
    assert.equal(byId.activity.moduleCode, '07');
    assert.equal(byId.terra_atlas.moduleCode, '06-atlas');
    assert.equal(byId.terra_atlas.contractLevel, 'readonly');
    assert.equal(byId.rp.contractLevel, 'partial');
    assert.equal(byId.production.contractLevel, 'domain_plan');
    assert.equal(byId.preference.contractLevel, 'domain_plan');
    assert.equal(byId.asset.contractLevel, 'partial');
    assert.equal(byId.backup.contractLevel, 'partial');
  } finally {
    await close();
  }
});

test(
  'all 6 newly gated route domains enforce 503 disabled / 409 mismatch / no-write / recover '
  + 'while keeping read-only and safe recovery intact',
  async () => {
  const { req, close } = await startTempServer();
  try {
    const setProv = async (moduleId, op, extra = {}) => {
      const res = await req('POST', '/api/backbone/provider', {
        authorization: AUTH,
        moduleId,
        op,
        ...extra,
      });
      assert.equal(res.status, 200, `${moduleId} ${op} failed: ${JSON.stringify(res.data)}`);
      return res.data;
    };

    // Seed baseline state: one work draft, one asset, one RP save slot, one gallery OC.
    const rpInit = await req('GET', '/api/rp/state');
    assert.equal(rpInit.status, 200);
    const projectId = rpInit.data.projectId;
    const preset = rpInit.data.preset;
    const epoch = rpInit.data.epoch;
    const baseTurn = rpInit.data.state.turn;

    const save0 = await req('POST', '/api/rp/save-slot', { slot: 1 });
    assert.equal(save0.status, 200);

    const gInit = await req('GET', '/api/gallery');
    assert.equal(gInit.status, 200);
    const ocCreated = await req('POST', '/api/gallery', {
      op: 'create',
      preset: gInit.data.preset,
      projectId: gInit.data.projectId,
      name: '独立守卫者',
      expectedRev: gInit.data.rev,
    });
    assert.equal(ocCreated.status, 200);

    const workText = '风花广场上的第一段旧草稿。';
    const workCreated = await req('POST', '/api/works', {
      op: 'copy',
      commandId: 'seed_work_1',
      projectId,
      preset,
      epoch,
      title: '基线旧作品',
      text: workText,
      board: makeBoard(workText, { style: 'film' }),
    });
    assert.equal(workCreated.status, 200, JSON.stringify(workCreated.data));
    const workId = workCreated.data.workId;

    // 1. production_routes: disable 503, mismatch 409, no-write, read-only status/library & plan intact, recover ok
    const prodBefore = await req('GET', '/api/production/library');
    assert.equal(prodBefore.status, 200);
    await setProv('production', 'disable');
    const prodDisImport = await req('POST', '/api/production/library/import', {
      filename: 'blocked.png',
      dataUrl: PNG_1X1_DATA_URL,
    });
    assert.equal(prodDisImport.status, 503);
    assert.equal(prodDisImport.data.code, 'PROVIDER_DISABLED');
    assert.equal((await req('GET', '/api/production/status')).status, 200);
    assert.equal((await req('GET', '/api/production/library')).data.totalCount, prodBefore.data.totalCount);
    assert.equal((await req('POST', '/api/production/assistant/plan', { intent: '导入一张背景图' })).status, 200);
    // Cancel on unknown job should pass gate (returns 404 JOB_NOT_FOUND, not 503).
    assert.equal((await req('POST', '/api/production/jobs/job_missing01/cancel', {})).status, 404);

    await setProv('production', 'replace', { providerId: 'alt.prod', version: '2.0.0' });
    const prodVerJob = await req('POST', '/api/production/jobs', { confirmed: true, prompt: 'test' });
    assert.equal(prodVerJob.status, 409);
    assert.equal(prodVerJob.data.code, 'PROVIDER_VERSION_MISMATCH');
    await setProv('production', 'recover');
    const prodOkImport = await req('POST', '/api/production/library/import', {
      filename: 'ok.png',
      dataUrl: PNG_1X1_DATA_URL,
    });
    assert.equal(prodOkImport.status, 200);
    const importedAssetId = prodOkImport.data.assetId;

    // 2. asset_routes: disable 503, mismatch 409, audit & dryRun GC stay 200, recover ok
    const auditBefore = await req('GET', '/api/assets/audit');
    assert.equal(auditBefore.status, 200);
    await setProv('asset', 'disable');
    const assetDisUp = await req('POST', '/api/assets/upload', { slot: 'bg', dataUrl: PNG_1X1_DATA_URL, filename: 'x.png' });
    assert.equal(assetDisUp.status, 503);
    assert.equal(assetDisUp.data.code, 'PROVIDER_DISABLED');
    assert.equal((await req('POST', '/api/assets/gc', { dryRun: true, assetIds: [importedAssetId] })).status, 200);
    const assetDisGc = await req('POST', '/api/assets/gc', { dryRun: false, assetIds: [importedAssetId] });
    assert.equal(assetDisGc.status, 503);
    assert.equal(assetDisGc.data.code, 'PROVIDER_DISABLED');
    assert.equal((await req('GET', '/api/assets/audit')).status, 200);

    await setProv('asset', 'replace', { providerId: 'alt.asset', version: '3.0.0' });
    const assetVerClr = await req('POST', '/api/assets/clear', { slot: 'bg' });
    assert.equal(assetVerClr.status, 409);
    assert.equal(assetVerClr.data.code, 'PROVIDER_VERSION_MISMATCH');
    await setProv('asset', 'recover');

    // 3. story_style.mjs (preference): disable 503, mismatch 409, quality/preview GET/POST stay 200, non-persisted pair allowed, recover ok
    const prefBefore = await req('GET', '/api/preferences');
    assert.equal(prefBefore.status, 200);
    const baseStoreRev = prefBefore.data.storeRev;
    await setProv('preference', 'disable');
    const styleDis = await req('POST', '/api/story/style', { op: 'toggle', enabled: true, scope: preset, expectedRev: 0 });
    assert.equal(styleDis.status, 503);
    assert.equal(styleDis.data.code, 'PROVIDER_DISABLED');
    const prefDis = await req('POST', '/api/preferences', { commandId: 'pref_dis_1', projectId, epoch });
    assert.equal(prefDis.status, 503);
    assert.equal(prefDis.data.code, 'PROVIDER_DISABLED');
    const pairDis = await req('POST', '/api/preferences/pair', { persist: true, action: '观察广场' });
    assert.equal(pairDis.status, 503);
    assert.equal(pairDis.data.code, 'PROVIDER_DISABLED');
    assert.equal((await req('GET', '/api/preferences/quality')).status, 200);
    assert.equal((await req('POST', '/api/preferences/preview', { action: '观察广场' })).status, 200);
    assert.equal((await req('POST', '/api/preferences/pair', { persist: false, action: '观察广场' })).status, 200);
    assert.equal((await req('GET', '/api/preferences')).data.storeRev, baseStoreRev);

    await setProv('preference', 'replace', { providerId: 'alt.pref', version: '2.1.0' });
    const prefVer = await req('POST', '/api/preferences/pair/rate', {});
    assert.equal(prefVer.status, 409);
    assert.equal(prefVer.data.code, 'PROVIDER_VERSION_MISMATCH');
    await setProv('preference', 'recover');

    // 4. ops_routes (backup): disable 503, mismatch 409, health/list/verify stay readable, recover ok
    await setProv('backup', 'disable');
    assert.equal((await req('POST', '/api/ops/checkpoint', {})).status, 503);
    assert.equal((await req('POST', '/api/ops/backup', {})).status, 503);
    assert.equal((await req('POST', '/api/ops/full-backup', { label: 'blocked' })).status, 503);
    assert.equal((await req('POST', '/api/ops/full-backup/import', {})).status, 503);
    assert.equal((await req('POST', '/api/ops/full-backup/restore', { backupId: 'missing', confirm: true })).status, 503);
    assert.equal((await req('GET', '/api/health')).status, 200);
    assert.equal((await req('GET', '/api/ops/backups')).status, 200);
    assert.equal((await req('GET', '/api/ops/full-backups')).status, 200);

    await setProv('backup', 'replace', { providerId: 'alt.backup', version: '5.0.0' });
    const bkVer = await req('POST', '/api/ops/full-backup', { label: 'blocked_ver' });
    assert.equal(bkVer.status, 409);
    assert.equal(bkVer.data.code, 'PROVIDER_VERSION_MISMATCH');
    await setProv('backup', 'recover');

    // 5. subject_routes (terra_atlas pure read-only): 503/409 unavailable, POST remains 405, recover ok
    const atlasOk = await req('GET', '/api/terra-atlas/resolve');
    assert.equal(atlasOk.status, 200);
    await setProv('terra_atlas', 'disable');
    const atlasDis = await req('GET', '/api/terra-atlas/resolve');
    assert.equal(atlasDis.status, 503);
    assert.equal(atlasDis.data.code, 'PROVIDER_DISABLED');
    assert.equal(atlasDis.data.unavailable, true);
    assert.equal(atlasDis.data.readOnly, true);
    assert.equal((await req('GET', '/api/terra-atlas/detail')).status, 503);
    assert.equal((await req('POST', '/api/terra-atlas/resolve', {})).status, 405);

    await setProv('terra_atlas', 'replace', { providerId: 'alt.atlas', version: '2.0.0' });
    const atlasVer = await req('GET', '/api/terra-atlas/resolve');
    assert.equal(atlasVer.status, 409);
    assert.equal(atlasVer.data.code, 'PROVIDER_VERSION_MISMATCH');
    assert.equal(atlasVer.data.unavailable, true);
    await setProv('terra_atlas', 'recover');
    assert.equal((await req('GET', '/api/terra-atlas/resolve')).status, 200);

    // 6. rp_routes: disable 503, mismatch 409, state/slots & safe recovery (load-slot) stay ok, no turn write, recover ok
    await setProv('rp', 'disable');
    const rpTurnDis = await req('POST', '/api/rp/turn', { action: '打招呼', offline: true });
    assert.equal(rpTurnDis.status, 503);
    assert.equal(rpTurnDis.data.code, 'PROVIDER_DISABLED');
    assert.equal((await req('POST', '/api/rp/set-var', { key: 'trust', value: 99 })).status, 503);
    assert.equal((await req('POST', '/api/rp/lore', { keys: ['k'], content: 'c' })).status, 503);
    assert.equal((await req('POST', '/api/rp/preset', { preset: 'dsmp_s2' })).status, 503);
    assert.equal((await req('GET', '/api/rp/state')).data.state.turn, baseTurn);
    assert.equal((await req('GET', '/api/rp/slots')).status, 200);
    assert.equal((await req('POST', '/api/rp/load-slot', { slot: 1 })).status, 200);

    await setProv('rp', 'replace', { providerId: 'alt.rp', version: '4.0.0' });
    const rpTurnVer = await req('POST', '/api/rp/turn', { action: '打招呼', offline: true });
    assert.equal(rpTurnVer.status, 409);
    assert.equal(rpTurnVer.data.code, 'PROVIDER_VERSION_MISMATCH');
    await setProv('rp', 'recover');
    const rpTurnOk = await req('POST', '/api/rp/turn', {
      commandId: 'rp_recover_turn_1',
      projectId,
      epoch: (await req('GET', '/api/rp/state')).data.epoch,
      action: '挥手致意',
      offline: true,
    });
    assert.equal(rpTurnOk.status, 200);
    assert.equal(rpTurnOk.data.state.turn, baseTurn + 1);

    // Cross-module survival assertions: old work draft & gallery OC remained completely intact.
    const worksAfter = await req('GET', '/api/works?catalog=1');
    assert.equal(worksAfter.status, 200, JSON.stringify(worksAfter.data));
    const worksList = worksAfter.data.works || worksAfter.data.items || worksAfter.data.catalog || [];
    assert.ok(worksList.some((w) => w.workId === workId && w.title === '基线旧作品'), JSON.stringify(worksAfter.data));
    const gAfter = await req('GET', '/api/gallery');
    assert.equal(gAfter.status, 200);
    const charList = gAfter.data.characters || gAfter.data.items || gAfter.data.actors || [];
    assert.ok(charList.some((c) => c.name === '独立守卫者'), JSON.stringify(gAfter.data));
    const lifeAfter = await req('GET', '/api/life');
    assert.equal(lifeAfter.status, 200);
  } finally {
    await close();
  }
});

test('quality report humanizes raw f1 fact IDs in prose while preserving technicalIds for collapsed details', () => {
  const report = compileQualityPanelReport({
    storyAudit: {
      warnings: ['因果时间倒置（CAUSAL_TIME_REVERSED）：f1（拍 5）晚于 f2（拍 2）'],
    },
    causalReport: {
      hasCycle: true,
      cycleNodes: ['f1', 'f2'],
    },
    fabula: [
      { id: 'f1', text: '琴团长收到匿名信' },
      { id: 'f2', text: '广场钟声提前响起' },
    ],
  });
  assert.doesNotMatch(report.mechanicalViolations[0].message, /\bf1\b/);
  assert.match(report.mechanicalViolations[0].message, /琴团长收到匿名信/);
  assert.match(report.mechanicalViolations[0].message, /广场钟声提前响起/);
  assert.deepEqual(report.mechanicalViolations[0].technicalIds, ['f1', 'f2']);
  assert.doesNotMatch(report.causalViolations[0].message, /\bf1\b/);
  assert.match(report.causalViolations[0].message, /琴团长收到匿名信/);
  assert.deepEqual(report.causalViolations[0].technicalIds, ['f1', 'f2']);
});
