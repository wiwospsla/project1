import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lifeWorld, lifeAction, lifeSnapshot, planSharedInvitation } from '../src/core/life.mjs';
import { createEmptyStudioState } from '../src/core/unified_studio_store.mjs';
import { createRpWorldState } from '../src/core/rp_engine.mjs';
import { experienceView } from '../src/core/experience_view.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

const rp = createRpWorldState();
const makeState = () => lifeWorld(createEmptyStudioState(), rp);

function withRelation(state, actorId, rel) {
  const actor = state.actors[actorId];
  return {
    ...state,
    actors: {
      ...state.actors,
      [actorId]: {
        ...actor,
        relations: {
          ...actor.relations,
          player: { ...actor.relations.player, ...rel },
        },
      },
    },
  };
}

function withActorLife(state, actorId, patch) {
  const actor = state.actors[actorId];
  return {
    ...state,
    actors: {
      ...state.actors,
      [actorId]: {
        ...actor,
        life: { ...actor.life, ...patch },
      },
    },
  };
}

function doShared(state, actorId = 'venti', interactionId = 'train_skill', extra = {}) {
  const r = lifeAction(state, { op: 'interact', actorId, interactionId, ...extra }, { rp });
  assert.equal(r.ok, true);
  return r.state;
}

test(
  'planSharedInvitation differs by relationship (trust vs resentment), never mutates input, '
  + 'and hides private hold_back motive from public timeline',
  () => {
  const base = doShared(makeState(), 'venti', 'train_skill');
  const warm = withRelation(base, 'venti', { trust: 80, resentment: 5 });
  const tense = withRelation(base, 'venti', { trust: 20, resentment: 75 });
  const neutral = withRelation(base, 'venti', { trust: 50, resentment: 10 });

  const beforeWarm = JSON.stringify(warm);
  const snapWarm = lifeSnapshot(warm, rp);
  assert.equal(JSON.stringify(warm), beforeWarm, 'preview snapshot must not mutate state');
  const warmPreview = snapWarm.actors.find(a => a.id === 'venti').invitationPreview;
  assert.equal(warmPreview.offer, true);
  assert.equal(warmPreview.disposition, 'offer_warm');

  const snapNeutral = lifeSnapshot(neutral, rp);
  const neutralPreview = snapNeutral.actors.find(a => a.id === 'venti').invitationPreview;
  assert.equal(neutralPreview.offer, true);
  assert.equal(neutralPreview.disposition, 'offer');

  const snapTense = lifeSnapshot(tense, rp);
  const tensePreview = snapTense.actors.find(a => a.id === 'venti').invitationPreview;
  assert.equal(tensePreview.offer, false);
  assert.equal(tensePreview.disposition, 'hold_back');
  assert.equal(tensePreview.visibility, 'private');
  assert.equal(tensePreview.reason, undefined, 'private hold_back motive must not be exposed on public invitationPreview');

  const steppedWarm = lifeAction(warm, { op: 'step' }, { rp }).state;
  assert.equal(steppedWarm.actors.venti.life?.invitation?.status, 'open');
  assert.equal(steppedWarm.actors.venti.life?.invitation?.disposition, 'offer_warm');

  const steppedTense = lifeAction(tense, { op: 'step' }, { rp }).state;
  assert.equal(steppedTense.actors.venti.life?.invitation ?? null, null);
  assert.equal(steppedTense.actors.venti.life?.sharedActivity ?? null, null);
  const publicEntries = steppedTense.actors.venti.life.log.filter(e => e.visibility !== 'private' && !e.private);
  const privateEntries = steppedTense.actors.venti.life.log.filter(e => e.visibility === 'private' || e.private);
  assert.ok(publicEntries.every(e => !/心结/.test(e.text)), 'hold_back motive must NOT leak into public timeline');
  assert.ok(privateEntries.some(e => /心结/.test(e.text)), 'hold_back motive should be retained privately for author/self');
});

test('branch scope blocks cross-branch offer and acceptance even when body.branch is omitted or old branch is supplied', () => {
  const s = doShared(makeState(), 'venti', 'tend_quiet', { branch: 'branch_a' });
  const scene = Object.values(s.scenes).find(sc => sc.occupants.includes('venti'));
  const wrongBranch = planSharedInvitation(s, s.actors.venti, scene, { branch: 'branch_b', preset: 'windblume', rp });
  assert.equal(wrongBranch.eligible, false);
  assert.equal(wrongBranch.offer, false);

  const onBranchA = withActorLife(s, 'venti', { branch: 'branch_a' });
  const stepped = lifeAction(onBranchA, { op: 'step', branch: 'branch_a' }, { rp }).state;
  const inv = stepped.actors.venti.life?.invitation;
  assert.equal(inv?.status, 'open');
  assert.equal(inv?.branch, 'branch_a');

  // Explicit cross-branch rejected
  const crossAccept = lifeAction(stepped, {
    op: 'answerInvite', actorId: 'venti', inviteId: inv.id, accept: true, branch: 'branch_b',
  }, { rp });
  assert.equal(crossAccept.ok, false);
  assert.equal(crossAccept.code, 'STALE_INVITATION');

  // Actor switches branch to branch_b -> omitted body.branch AND old body.branch both rejected
  const switched = withActorLife(stepped, 'venti', { branch: 'branch_b' });
  assert.equal(lifeAction(switched, {
    op: 'answerInvite', actorId: 'venti', inviteId: inv.id, accept: true,
  }, { rp }).code, 'STALE_INVITATION');
  assert.equal(lifeAction(switched, {
    op: 'answerInvite', actorId: 'venti', inviteId: inv.id, accept: true, branch: 'branch_a',
  }, { rp }).code, 'STALE_INVITATION');

  // planTogether book/cancel also blocked on switched branch
  assert.equal(lifeAction(switched, {
    op: 'planTogether', actorId: 'venti', inviteId: inv.id, action: 'book',
  }, { rp }).code, 'STALE_INVITATION');
  assert.equal(lifeAction(switched, {
    op: 'planTogether', actorId: 'venti', inviteId: inv.id, action: 'book', branch: 'branch_a',
  }, { rp }).code, 'STALE_INVITATION');

  // Snapshot hides wrong-branch invitation
  const snapSwitched = lifeSnapshot(switched, rp).actors.find(a => a.id === 'venti');
  assert.equal(snapSwitched.invitation, null);

  // experience_view hides wrong-branch booked agreement
  const bookedA = lifeAction(stepped, { op: 'planTogether', actorId: 'venti', inviteId: inv.id, action: 'book' }, { rp }).state;
  const viewA = experienceView(bookedA, { ...rp, companion: rp.relationships.venti.name });
  assert.ok(viewA.some(v => v.kind === 'agreement'));
  const bookedSwitched = withActorLife(bookedA, 'venti', { branch: 'branch_b' });
  const viewB = experienceView(bookedSwitched, { ...rp, companion: rp.relationships.venti.name });
  assert.equal(viewB.some(v => v.kind === 'agreement'), false);
});

test('witness binding rejects mismatched witness and preserves legacy invitations without branch/witness', () => {
  const s = doShared(makeState(), 'venti', 'train_skill');
  const stepped = lifeAction(s, { op: 'step' }, { rp }).state;
  const inv = stepped.actors.venti.life.invitation;
  assert.equal(inv.witness, 'venti');

  // Mismatched explicit witness blocked
  const badWitness = lifeAction(stepped, {
    op: 'answerInvite', actorId: 'venti', inviteId: inv.id, accept: true, witness: 'amber',
  }, { rp });
  assert.equal(badWitness.ok, false);
  assert.equal(badWitness.code, 'STALE_INVITATION');

  // Tampered invitation witness blocked on answer and snapshot
  const tampered = withActorLife(stepped, 'venti', {
    invitation: { ...inv, witness: 'amber' },
  });
  assert.equal(lifeAction(tampered, {
    op: 'answerInvite', actorId: 'venti', inviteId: inv.id, accept: true,
  }, { rp }).code, 'STALE_INVITATION');
  assert.equal(lifeSnapshot(tampered, rp).actors.find(a => a.id === 'venti').invitation, null);

  // Legacy invitation missing branch and witness still works
  const legacyInv = { ...inv };
  delete legacyInv.branch;
  delete legacyInv.witness;
  const legacyState = withActorLife(stepped, 'venti', { invitation: legacyInv });
  assert.ok(lifeSnapshot(legacyState, rp).actors.find(a => a.id === 'venti').invitation);
  const legacyAccept = lifeAction(legacyState, {
    op: 'answerInvite', actorId: 'venti', inviteId: legacyInv.id, accept: true,
  }, { rp });
  assert.equal(legacyAccept.ok, true);
  assert.equal(legacyAccept.state.actors.venti.life.invitation.status, 'accepted');
});

test('experience_view handles diverged lifeTick vs worldTick for fulfilled agreement and blocks bystander', () => {
  const base = doShared(makeState(), 'venti', 'train_skill');
  const stepped = lifeAction(base, { op: 'step' }, { rp }).state;
  const inv = stepped.actors.venti.life.invitation;
  const booked = lifeAction(stepped, { op: 'planTogether', actorId: 'venti', inviteId: inv.id, action: 'book' }, { rp }).state;

  const diverged = {
    ...booked,
    lifeTick: (booked.lifeTick ?? booked.tick) + 3,
    worldTick: booked.worldTick ?? booked.tick,
  };
  const attended = lifeAction(diverged, { op: 'planTogether', actorId: 'venti', inviteId: inv.id, action: 'attend' }, { rp }).state;
  const invAfter = attended.actors.venti.life.invitation;
  assert.equal(invAfter.status, 'accepted');
  assert.equal(invAfter.answeredLifeTick, diverged.lifeTick);
  assert.equal(invAfter.answeredWorldTick, diverged.worldTick);

  const view = experienceView(attended, { ...rp, companion: rp.relationships.venti.name });
  const agreement = view.find(v => v.kind === 'agreement');
  assert.ok(agreement, 'participant should see fulfilled agreement when lifeTick > worldTick');
  assert.equal(agreement.phase, 'fulfilled');

  const bystanderView = experienceView(attended, { ...rp, companion: rp.relationships.amber.name });
  assert.equal(bystanderView.some(v => v.kind === 'agreement' && v.id === inv.id), false);
});

test('HTTP invite command replay returns receipt once and rejects changed payload with 409', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-inv-replay-'));
  const app = createMondstadtRpgServer({
    configDir: join(dir, 'config'),
    configPath: join(dir, 'config/app.json'),
    dbPath: join(dir, 'db.sqlite'),
    assetsDir: join(dir, 'assets'),
    dataPath: join(dir, 'user.json'),
  });
  t.after(async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = await app.start(0, '127.0.0.1');
  async function api(path, body, expectedStatus = 200) {
    const r = await fetch(`http://127.0.0.1:${port}/api/${path}`, body && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    assert.equal(r.status, expectedStatus, `${path} status mismatch: ${JSON.stringify(data)}`);
    if (path === 'life' && r.ok) {
      data.studioRev = Number(r.headers.get('X-P1-Life-Revision'));
      data.epoch = r.headers.get('X-P1-Life-Epoch');
    }
    return data;
  }

  await api('life', { op: 'interact', actorId: 'venti', interactionId: 'tend_quiet' });
  const opened = await api('life', { op: 'step' });
  const inv = opened.actors.find(a => a.id === 'venti').invitation;
  assert.equal(inv.status, 'open');

  const cmdId = 'inv_replay_test_001';
  const payload = {
    op: 'answerInvite',
    actorId: 'venti',
    inviteId: inv.id,
    accept: true,
    commandId: cmdId,
    projectId: opened.projectId,
    preset: opened.preset,
    epoch: opened.epoch,
    expectedRev: opened.studioRev,
  };
  const first = await api('life', payload, 200);
  assert.equal(first.replayed, false);
  assert.ok(first.receipt);
  const revAfterFirst = first.studioRev;

  // Exact replay succeeds idempotently without advancing studioRev
  const replay = await api('life', payload, 200);
  assert.equal(replay.replayed, true);
  assert.equal(replay.studioRev, revAfterFirst);
  assert.deepEqual(replay.receipt, first.receipt);

  // Same commandId with changed payload returns 409 conflict
  const conflict = await api('life', { ...payload, accept: false }, 409);
  assert.equal(conflict.ok, false);
  assert.ok(conflict.code);
});
