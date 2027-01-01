// test/p1-t24-blind-draft-pair.test.mjs
// Targeted T24 tests for deterministic same-public-facts readable draft pairs,
// blinded pairwise review/rating/unblind, revocation, stale snapshot/work rejection,
// zero auto-preference write, and safe director work copy adoption preserving original work.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';
import {
  generateSameFactsDraftPair,
  sanitizeBlindPairView,
  registerBlindPairInStore,
  applyBlindPairRating,
  revokeBlindPairEval,
  computeFactsSnapshotHash,
} from '../src/core/author_preference.mjs';

const FORBIDDEN_PORTS = new Set([53292, 53293, 53294, 53295]);

async function startGuardedServer(dir) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const srv = createMondstadtRpgServer({
      configPath: join(dir, 'config', 'app_config.json'),
      dataPath: join(dir, 'data', 'user_data.json'),
      dbPath: join(dir, 'p1.sqlite'),
      assetsDir: join(dir, 'assets'),
    });
    const { port } = await srv.start(0, '127.0.0.1');
    if (!FORBIDDEN_PORTS.has(port)) {
      const base = `http://127.0.0.1:${port}`;
      const req = async (method, path, body = null) => {
        const opts = { method, headers: {} };
        if (body !== null) {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        const r = await fetch(`${base}${path}`, opts);
        const data = await r.json();
        return { status: r.status, ok: r.ok, data };
      };
      return { srv, port, base, req };
    }
    await srv.stop();
  }
  throw new Error('Failed to bind port outside forbidden range');
}

const cmdId = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;

test(
  'pure core: same-public-facts draft pair produces distinct readable text, hides mapping while blind, rejects stale hash/workRev',
  () => {
  const facts = {
    scene: '风花节广场',
    companion: '温迪',
    visibleAction: '在石阶前停步观察来人',
    fabula: [
      { id: 'f1', tick: 1, fact: '广场钟声刚刚敲响三下。', visibility: 'public', knowers: ['player', 'venti'] },
      { id: 'f2', tick: 2, fact: '石阶边留着一枚压扁的风车雏菊。', visibility: 'public', knowers: ['player', 'venti'] },
      { id: 'f_secret', tick: 3, fact: '秘密线索绝不应出现在草稿里', visibility: 'private', knowers: ['venti'] },
    ],
    causalLinks: [],
  };

  const p1 = generateSameFactsDraftPair({
    factsSnapshot: facts,
    styleA: 'subtle',
    styleB: 'direct',
    action: '在石阶前停步观察来人',
    projectId: 'default',
    actorId: 'venti',
    workId: 'w1',
    workBaseRev: 2,
    swapOverride: false,
  });
  const p2 = generateSameFactsDraftPair({
    factsSnapshot: facts,
    styleA: 'subtle',
    styleB: 'direct',
    action: '在石阶前停步观察来人',
    projectId: 'default',
    actorId: 'venti',
    workId: 'w1',
    workBaseRev: 2,
    swapOverride: false,
  });

  // Deterministic when swapOverride is fixed
  assert.equal(p1.pairId, p2.pairId);
  assert.equal(p1.factsHash, p2.factsHash);
  assert.equal(p1.slots.left.contentHash, p2.slots.left.contentHash);
  assert.equal(p1.slots.right.contentHash, p2.slots.right.contentHash);
  assert.equal(p1.distinctText, true);
  assert.equal(p1.sameFactsHash, true);
  assert.notEqual(p1.slots.left.text, p1.slots.right.text);
  assert.notEqual(p1.slots.left.contentHash, p1.slots.right.contentHash);
  // Candidate IDs must NOT leak style name
  assert.ok(!/subtle|direct|echo/.test(p1.slots.left.candidateId), `Candidate ID leaked style: ${p1.slots.left.candidateId}`);
  assert.ok(!/subtle|direct|echo/.test(p1.slots.right.candidateId), `Candidate ID leaked style: ${p1.slots.right.candidateId}`);
  // No private fact leak
  assert.ok(!p1.slots.left.text.includes('秘密线索'));
  assert.ok(!p1.slots.right.text.includes('秘密线索'));
  // Sanitized blind view hides style/source/reasons & localizes status/scene
  const blindView = sanitizeBlindPairView(p1);
  assert.equal(blindView.unblinded, false);
  assert.equal(blindView.revealedMapping, undefined);
  assert.equal(blindView.slots.left.revealedStyle, undefined);
  assert.equal(blindView.slots.right.revealedReason, undefined);
  assert.equal(blindView.statusLabel, '盲评进行中');
  assert.equal(blindView.sceneLabel, '风花节广场');
  assert.ok(!/subtle|direct|echo/.test(blindView.slots.left.candidateId));
  assert.ok(!/subtle|direct|echo/.test(blindView.slots.right.candidateId));

  // Default CSPRNG ordering & random style pairing produces both slot orders across draws
  const seenSwaps = new Set();
  for (let i = 0; i < 64; i += 1) {
    const sample = generateSameFactsDraftPair({
      factsSnapshot: { ...facts, scene: 'windblume_plaza' },
      action: '在石阶前停步观察来人',
      projectId: 'default',
    });
    assert.equal(sample.sceneLabel, '风花广场');
    assert.ok(!sample.slots.left.text.includes('windblume_plaza'));
    assert.ok(!sample.slots.right.text.includes('windblume_plaza'));
    assert.equal(sample.sealedMapping.orderMethod, 'csprng');
    assert.ok(!/subtle|direct|echo/.test(sample.slots.left.candidateId));
    assert.ok(!/subtle|direct|echo/.test(sample.slots.right.candidateId));
    seenSwaps.add(sample.sealedMapping.swapped);
    if (seenSwaps.size === 2) break;
  }
  assert.equal(seenSwaps.size, 2, 'CSPRNG slot randomization should produce both left/right orders');

  const reg = registerBlindPairInStore(null, p1);
  assert.equal(reg.ok, true);

  // Stale facts hash rejected
  const staleFacts = applyBlindPairRating(reg.store, {
    pairId: p1.pairId, outcome: 'prefer_left',
  }, { currentFactsHash: 'deadbeef', currentWorkRev: 2, projectId: 'default' });
  assert.equal(staleFacts.ok, false);
  assert.equal(staleFacts.code, 'STALE_FACTS_SNAPSHOT');

  // Stale work base rev rejected
  const staleWork = applyBlindPairRating(reg.store, {
    pairId: p1.pairId, outcome: 'prefer_left',
  }, { currentFactsHash: p1.factsHash, currentWorkRev: 3, projectId: 'default' });
  assert.equal(staleWork.ok, false);
  assert.equal(staleWork.code, 'STALE_WORK_VERSION');

  // Verify legacy sanitized candidateId redacts style hints even for stored pairs
  const legacyPair = structuredClone(p1);
  legacyPair.slots.left.candidateId = 'draft_subtle_abcdef123456';
  legacyPair.slots.right.candidateId = 'draft_direct_654321fedcba';
  const legacyBlindView = sanitizeBlindPairView(legacyPair);
  assert.ok(!/subtle|direct|echo/.test(legacyBlindView.slots.left.candidateId));
  assert.ok(!/subtle|direct|echo/.test(legacyBlindView.slots.right.candidateId));

  // Valid rating reveals mapping & does NOT write any preference scope
  const rated = applyBlindPairRating(reg.store, {
    pairId: p1.pairId, outcome: 'prefer_right', note: 'test note', explanations: ['author_choice'],
  }, { currentFactsHash: p1.factsHash, currentWorkRev: 2, projectId: 'default', turn: 5 });
  assert.equal(rated.ok, true);
  assert.deepEqual(rated.store.scopes, {});
  assert.equal(rated.evalRecord.factsHash, p1.factsHash);
  assert.equal(rated.evalRecord.rulesRev, p1.rulesRev);
  assert.equal(rated.evalRecord.providerRev, p1.providerRev);
  assert.equal(rated.evalRecord.contentHashes.left, p1.slots.left.contentHash);
  assert.equal(rated.evalRecord.contentHashes.right, p1.slots.right.contentHash);
  assert.equal(rated.evalRecord.autoPreferenceWrite, false);
  assert.equal(rated.evalRecord.verdictLabel, '倾向草稿乙');
  assert.ok(!/pair_/.test(rated.evalRecord.label));

  const unblindedView = sanitizeBlindPairView(rated.pair);
  assert.equal(unblindedView.unblinded, true);
  assert.equal(unblindedView.statusLabel, '已提交盲评');
  assert.equal(unblindedView.review.outcomeLabel, '倾向草稿乙');
  assert.equal(unblindedView.review.winnerSlotLabel, '草稿乙');
  assert.ok(unblindedView.revealedMapping.left.style);
  assert.ok(unblindedView.revealedMapping.right.style);

  // Revoke marks eval revoked without mutating scopes
  const revoked = revokeBlindPairEval(rated.store, { pairId: p1.pairId }, { projectId: 'default', turn: 6 });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.pair.status, 'revoked');
  assert.equal(revoked.store.evalRecords[0].revoked, true);
  assert.deepEqual(revoked.store.scopes, {});
  assert.equal(computeFactsSnapshotHash(facts), p1.factsHash);
});

test('real API: pair -> blind review -> rate (no auto pref) -> safe copy-work adopt preserves original -> revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-t24-pair-api-'));
  const { srv, req } = await startGuardedServer(dir);
  try {
    const init = await req('GET', '/api/preferences');
    assert.equal(init.status, 200);
    assert.ok(init.data.labelMaps?.status?.blind_open);
    assert.ok(init.data.labelMaps?.outcome?.prefer_left);
    assert.ok(init.data.labelMaps?.style?.subtle);
    const epoch = init.data.epoch;

    // Create original independent work first
    const origWork = await req('POST', '/api/works', {
      op: 'copy',
      commandId: cmdId('orig_work'),
      projectId: 'default',
      preset: 'windblume',
      epoch,
      title: '原始作品甲',
      text: '原始作品正文，必须原封不动保留。',
      board: { style: 'film', shots: [] },
    });
    assert.equal(origWork.status, 200);
    const origWorkId = origWork.data.workId;
    const origRev = origWork.data.rev;

    // 1. Generate blinded same-public-facts pair scoped to original work
    const pairRes = await req('POST', '/api/preferences/pair', {
      workId: origWorkId,
      action: '在石阶前停下脚步',
    });
    assert.equal(pairRes.status, 200);
    const pair = pairRes.data.pair;
    assert.equal(pair.unblinded, false);
    assert.equal(pair.distinctText, true);
    assert.equal(pair.sameFactsHash, true);
    assert.equal(pair.statusLabel, '盲评进行中');
    assert.equal(pair.sceneLabel, '风花广场');
    assert.ok(!pair.slots.left.text.includes('windblume_plaza'));
    assert.ok(!pair.slots.right.text.includes('windblume_plaza'));
    assert.ok(!/subtle|direct|echo/.test(pair.slots.left.candidateId));
    assert.ok(!/subtle|direct|echo/.test(pair.slots.right.candidateId));
    assert.equal(pair.revealedMapping, undefined);
    assert.equal(pair.slots.left.revealedStyle, undefined);
    assert.equal(pair.slots.right.revealedStyle, undefined);
    assert.equal(pair.workBaseRev, origRev);

    // 2. Reject adopt before rating
    const earlyAdopt = await req('POST', '/api/preferences/pair/adopt', {
      commandId: cmdId('early_adopt'),
      projectId: 'default',
      epoch,
      pairId: pair.pairId,
      slot: 'left',
    });
    assert.equal(earlyAdopt.status, 409);
    assert.equal(earlyAdopt.data.code, 'MUST_RATE_BEFORE_ADOPT');

    // 3. Rate blindly -> unblinds, does NOT write preference scopes
    const rateRes = await req('POST', '/api/preferences/pair/rate', {
      commandId: cmdId('rate'),
      projectId: 'default',
      epoch,
      pairId: pair.pairId,
      outcome: 'prefer_left',
      note: ' blind pair api test ',
      expectedFactsHash: pair.factsHash,
      expectedWorkBaseRev: origRev,
    });
    assert.equal(rateRes.status, 200);
    assert.equal(rateRes.data.autoPreferenceWrite, false);
    assert.equal(rateRes.data.pair.unblinded, true);
    assert.ok(rateRes.data.pair.revealedMapping?.left?.style);

    const afterRate = await req('GET', '/api/preferences');
    assert.deepEqual(afterRate.data.scopes, {});
    assert.equal(afterRate.data.evalRecords.at(-1).pairId, pair.pairId);
    assert.equal(afterRate.data.evalRecords.at(-1).factsHash, pair.factsHash);

    // 4. Explicit adopt creates a NEW separate work copy and leaves original work untouched
    const adoptRes = await req('POST', '/api/preferences/pair/adopt', {
      commandId: cmdId('adopt'),
      projectId: 'default',
      epoch,
      pairId: pair.pairId,
      slot: 'left',
      title: '采纳盲评草稿副本',
    });
    assert.equal(adoptRes.status, 200);
    const adoptedWorkId = adoptRes.data.adoptedWork.workId;
    assert.notEqual(adoptedWorkId, origWorkId);
    assert.equal(adoptRes.data.adoptedWork.rev, 1);

    const checkOrig = await req('GET', `/api/works?workId=${encodeURIComponent(origWorkId)}`);
    assert.equal(checkOrig.status, 200);
    assert.equal(checkOrig.data.rev, origRev);
    assert.equal(checkOrig.data.text, '原始作品正文，必须原封不动保留。');

    const checkAdopted = await req('GET', `/api/works?workId=${encodeURIComponent(adoptedWorkId)}`);
    assert.equal(checkAdopted.status, 200);
    assert.equal(checkAdopted.data.text, pair.slots.left.text);
    assert.equal(checkAdopted.data.storyDraftProvenance?.kind, 'story_process_draft');

    // 5. Modify original work -> new adopt attempt on stale workBaseRev must reject 409
    const bumpOrig = await req('POST', '/api/works', {
      workId: origWorkId,
      projectId: 'default',
      preset: 'windblume',
      expectedRev: origRev,
      title: '原始作品甲（更新）',
      text: '原始作品更新后正文。',
      board: { style: 'film', shots: [] },
    });
    assert.equal(bumpOrig.status, 200);
    assert.equal(bumpOrig.data.rev, origRev + 1);

    const staleAdopt = await req('POST', '/api/preferences/pair/adopt', {
      commandId: cmdId('stale_adopt'),
      projectId: 'default',
      epoch,
      pairId: pair.pairId,
      slot: 'right',
    });
    assert.equal(staleAdopt.status, 409);
    assert.equal(staleAdopt.data.code, 'STALE_WORK_VERSION');

    // 6. Revoke blind evaluation cleanly
    const revokeRes = await req('POST', '/api/preferences/pair/revoke', {
      commandId: cmdId('revoke'),
      projectId: 'default',
      epoch,
      pairId: pair.pairId,
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.data.pair.status, 'revoked');
    const afterRevoke = await req('GET', '/api/preferences');
    assert.equal(afterRevoke.data.evalRecords.at(-1).revoked, true);
    assert.deepEqual(afterRevoke.data.scopes, {});
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
