import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TERRA_ATLAS_SCHEMA,
  TERRA_ATLAS_DETAIL_SCHEMA,
  normalizeAtlasQuery,
  resolveAtlasSnapshot,
  resolveAtlasDetail,
  buildAtlasHref,
} from '../src/core/terra_atlas.mjs';
import { createMondstadtRpgServer } from '../src/ui/mondstadt_rpg_server.mjs';

function makeSources(overrides = {}) {
  const subjectIndex = {
    current: { scene: 'plaza', slot: 'dusk', actorId: 'jean' },
    subjects: [
      {
        kind: 'scene',
        id: 'plaza',
        cardId: 'plaza',
        name: '风花广场',
        summary: '节庆中心',
        needsCard: false,
        links: [{ kind: 'actor', id: 'jean', label: '在场人物 · 琴' }],
      },
      {
        kind: 'scene',
        id: 'tavern',
        cardId: 'tavern',
        name: '天使的馈赠',
        summary: '夜谈酒馆',
        needsCard: false,
        links: [{ kind: 'actor', id: 'diluc', label: '在场人物 · 迪卢克' }],
      },
      {
        kind: 'actor',
        id: 'jean',
        name: '琴',
        summary: '巡防协调',
        needsCard: false,
        links: [{ kind: 'scene', id: 'plaza', label: '所在地点 · 风花广场' }],
      },
      {
        kind: 'actor',
        id: 'diluc',
        name: '迪卢克',
        summary: '核查旧账',
        needsCard: false,
        links: [{ kind: 'scene', id: 'tavern', label: '所在地点 · 天使的馈赠' }],
      },
      {
        kind: 'event',
        id: 'ev_unknown',
        name: '未知时刻传闻',
        summary: '没有记录发生时间',
        links: [{ kind: 'scene', id: 'tavern', label: '关联地点 · 天使的馈赠' }],
      },
    ],
  };
  const studio = {
    studioRev: 5,
    scenes: {
      plaza: { id: 'plaza', name: '风花广场', occupants: ['jean'], exits: [{ toSceneId: 'tavern' }] },
      tavern: { id: 'tavern', name: '天使的馈赠', occupants: ['diluc'], exits: [] },
    },
    actors: {
      jean: { id: 'jean', name: '琴', life: { activity: '巡查', tick: 2 }, relations: { diluc: '同事' } },
      diluc: { id: 'diluc', name: '迪卢克', life: { activity: '盘点', tick: 4 }, relations: {} },
    },
    cube: {
      facetBundles: {
        ev_unknown: { id: 'ev_unknown', label: '未知时刻传闻', form: 'dialogue', visibility: 'public' },
      },
    },
  };
  const storyProcess = {
    rev: 3,
    fabula: [
      {
        id: 'f_pub',
        tick: 1,
        label: '公开摊位争执',
        fact: '行会要求减税',
        public: true,
        visibility: 'public',
        knowers: ['jean'],
        sceneIds: ['plaza'],
        actorIds: ['jean'],
        tags: ['商贸'],
      },
      {
        id: 'f_priv',
        tick: 5,
        label: '密室旧约',
        fact: '秘密失约凭证藏于酒馆二楼',
        public: false,
        visibility: 'restricted',
        knowers: ['diluc'],
        sceneIds: ['tavern'],
        actorIds: ['diluc'],
        tags: ['暗线'],
      },
    ],
    causalLinks: [
      { id: 'l1', from: 'f_pub', to: 'f_priv', kind: 'enables', visibility: 'private' },
    ],
  };
  return {
    projectId: 'proj_a',
    preset: 'windblume',
    branch: 'windblume',
    epoch: 'run-1',
    studioRev: 5,
    studio,
    subjectIndex,
    storyProcess,
    worldSim: { tick: 5, nodes: [], edges: [] },
    works: [{ workId: 'w1', title: '风花序幕', preset: 'windblume', rev: 2 }],
    ...overrides,
  };
}

test('terra_atlas: normalizeAtlasQuery swaps inverted bounds and keeps defaults', () => {
  const q = normalizeAtlasQuery({ timeFrom: '9', timeTo: '2', observer: '' });
  assert.equal(q.observer, 'author');
  assert.equal(q.timeFrom, 2);
  assert.equal(q.timeTo, 9);
  assert.equal(q.timeRangeSwapped, true);
  assert.equal(q.includeUnknownTime, true);
});

test('terra_atlas: distinguishes times, scenes, actors and filters private events by observer', () => {
  const src = makeSources();
  const authorView = resolveAtlasSnapshot(src, { observer: 'author' });
  assert.equal(authorView.ok, true);
  assert.equal(authorView.schema, TERRA_ATLAS_SCHEMA);
  assert.equal(authorView.disclosures.hasGeographicCoordinates, false);
  assert.equal(authorView.events.some((e) => e.rawId === 'f_priv'), true);
  assert.equal(authorView.causalLinks.length, 1);

  const playerView = resolveAtlasSnapshot(src, { observer: 'player' });
  assert.equal(playerView.events.some((e) => e.rawId === 'f_priv'), false);
  assert.equal(playerView.events.some((e) => e.rawId === 'f_pub'), true);
  assert.equal(playerView.visibility.hiddenEventCount, 1);
  assert.equal(playerView.causalLinks.length, 0);

  const dilucView = resolveAtlasSnapshot(src, { observer: 'diluc' });
  assert.equal(dilucView.events.some((e) => e.rawId === 'f_priv'), true);

  const jeanView = resolveAtlasSnapshot(src, { observer: 'jean' });
  assert.equal(jeanView.events.some((e) => e.rawId === 'f_priv'), false);

  const plazaOnly = resolveAtlasSnapshot(src, { observer: 'author', sceneId: 'plaza', includeUnknownTime: '0' });
  assert.deepEqual(plazaOnly.events.map((e) => e.rawId), ['f_pub']);

  const lateOnly = resolveAtlasSnapshot(src, { observer: 'author', timeFrom: 4, timeTo: 6, includeUnknownTime: '0' });
  assert.deepEqual(lateOnly.events.map((e) => e.rawId), ['f_priv']);
});

test('terra_atlas: unknown time is explicit and witnesses are never invented', () => {
  const src = makeSources();
  const view = resolveAtlasSnapshot(src, { observer: 'author', includeUnknownTime: '1' });
  const unk = view.events.find((e) => e.rawId === 'ev_unknown');
  assert.ok(unk);
  assert.equal(unk.tick, null);
  assert.equal(unk.timeStatus, 'unknown');
  assert.equal(unk.timeSource, 'unknown');
  assert.deepEqual(unk.knowers, []);

  const excluded = resolveAtlasSnapshot(src, { observer: 'author', includeUnknownTime: '0' });
  assert.equal(excluded.events.some((e) => e.rawId === 'ev_unknown'), false);
  assert.equal(view.tickRange.unknownCount, 1);
});

test('terra_atlas: rejects foreign project/preset/epoch/branch and preserves returnTo href', () => {
  const src = makeSources();
  assert.equal(resolveAtlasSnapshot(src, { projectId: 'other' }).code, 'PROJECT_SCOPE_MISMATCH');
  assert.equal(resolveAtlasSnapshot(src, { preset: 'dsmp_s2' }).code, 'PRESET_SCOPE_MISMATCH');
  assert.equal(resolveAtlasSnapshot(src, { epoch: 'stale-epoch' }).code, 'EPOCH_SCOPE_MISMATCH');
  assert.equal(resolveAtlasSnapshot(src, { branch: 'alt' }).code, 'BRANCH_SCOPE_MISMATCH');

  const href = buildAtlasHref('story', {
    factId: 'f_pub',
    returnTo: '/?studioCat=terra_atlas&atlasScene=plaza&selectedId=f_pub',
  });
  assert.ok(href.includes('studioCat=story_process'));
  assert.ok(href.includes('factId=f_pub'));
  assert.ok(href.includes(encodeURIComponent('atlasScene=plaza')));
});

test('terra_atlas HTTP: GET /api/terra-atlas/resolve enforces scope and is read-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-atlas-http-'));
  const server = createMondstadtRpgServer({ dataDir: dir });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const before = await fetch(`${base}/api/studio/state`).then((r) => r.json());
    const okRes = await fetch(`${base}/api/terra-atlas/resolve?observer=player`);
    assert.equal(okRes.status, 200);
    const view = await okRes.json();
    assert.equal(view.ok, true);
    assert.equal(view.schema, TERRA_ATLAS_SCHEMA);
    assert.equal(view.disclosures.hasGeographicCoordinates, false);
    assert.equal(view.visibility.observer, 'player');

    const foreignProject = await fetch(`${base}/api/terra-atlas/resolve?projectId=foreign_proj`);
    assert.equal(foreignProject.status, 409);
    const fpBody = await foreignProject.json();
    assert.equal(fpBody.code, 'PROJECT_SCOPE_MISMATCH');

    const foreignPreset = await fetch(`${base}/api/terra-atlas/resolve?preset=dsmp_s2`);
    assert.equal(foreignPreset.status, 409);
    const fpreBody = await foreignPreset.json();
    assert.equal(fpreBody.code, 'PRESET_SCOPE_MISMATCH');

    const foreignEpoch = await fetch(`${base}/api/terra-atlas/resolve?epoch=wrong-epoch`);
    assert.equal(foreignEpoch.status, 409);

    const postReject = await fetch(`${base}/api/terra-atlas/resolve`, { method: 'POST' });
    assert.equal(postReject.status, 405);

    const after = await fetch(`${base}/api/studio/state`).then((r) => r.json());
    assert.equal(after.studioRev, before.studioRev);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('terra_atlas navigation: cleans atlas URL params on view leave and consumes sessionStorage return context once', () => {
  const shell = readFileSync(new URL('../src/ui/static/studio_shell.js', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../src/ui/static/terra_atlas_panel.js', import.meta.url), 'utf8');
  assert.match(shell, /function clearAtlasUrlIfPresent\(\)/);
  assert.match(shell, /if \(prevSubscribedCat === 'terra_atlas' && st\.activeCat !== 'terra_atlas'\)/);
  assert.match(shell, /history\.replaceState\(history\.state, '',/);
  assert.doesNotMatch(panel, /history\.replaceState\(null,/);
  assert.match(shell, /sessionStorage\.removeItem\(STUDIO_CTX_KEY\)/);
});

test('terra_atlas detail: returns story-fact causal context, explicit unknowns, provenance, and strict visibility filtering', () => {
  const src = makeSources();

  // Author sees private story fact + its incoming causal link from f_pub.
  const privAuthor = resolveAtlasDetail(src, {
    kind: 'event',
    id: 'story_fact:f_priv',
    observer: 'author',
    sceneId: 'tavern',
    timeFrom: '1',
    timeTo: '6',
  });
  assert.equal(privAuthor.ok, true);
  assert.equal(privAuthor.schema, TERRA_ATLAS_DETAIL_SCHEMA);
  assert.equal(privAuthor.baseSchema, TERRA_ATLAS_SCHEMA);
  assert.equal(privAuthor.readOnly, true);
  assert.equal(privAuthor.time.tick, 5);
  assert.equal(privAuthor.time.status, 'known');
  assert.equal(privAuthor.provenance.source, 'story_process_state.fabula');
  assert.equal(privAuthor.provenance.version, 3);
  assert.equal(privAuthor.causal.incoming.length, 1);
  assert.equal(privAuthor.causal.incoming[0].peerRawId, 'f_pub');
  assert.deepEqual(privAuthor.visibility.knowers, ['diluc']);
  assert.ok(privAuthor.links.returnTo.includes('atlasScene=tavern'));
  assert.ok(privAuthor.links.returnTo.includes('atlasFrom=1'));
  assert.ok(privAuthor.links.returnTo.includes('selectedId=f_priv'));
  assert.ok(privAuthor.links.storyHref.includes('studioCat=story_process'));
  assert.ok(privAuthor.links.actorHref.includes('studioCat=actors'));

  // Player is denied private fact with 403 and zero leakage of private summary/causes.
  const privPlayer = resolveAtlasDetail(src, { kind: 'event', id: 'f_priv', observer: 'player' });
  assert.equal(privPlayer.ok, false);
  assert.equal(privPlayer.code, 'DETAIL_FORBIDDEN');
  assert.equal(privPlayer.status, 403);
  assert.equal(JSON.stringify(privPlayer).includes('秘密失约凭证'), false);

  // Non-knower actor (jean) is denied; knower actor (diluc) is allowed (but private causal link stays hidden to non-author).
  const privJean = resolveAtlasDetail(src, { kind: 'event', id: 'f_priv', observer: 'jean' });
  assert.equal(privJean.ok, false);
  assert.equal(privJean.code, 'DETAIL_FORBIDDEN');

  const privDiluc = resolveAtlasDetail(src, { kind: 'event', id: 'f_priv', observer: 'diluc' });
  assert.equal(privDiluc.ok, true);
  assert.equal(privDiluc.causal.incoming.length, 0);
  assert.equal(privDiluc.causal.status, 'none_visible_for_observer');

  // Unknown-time event explicitly reports tick null and never invents witnesses or causes.
  const unkDetail = resolveAtlasDetail(src, { kind: 'event', id: 'ev_unknown', observer: 'author' });
  assert.equal(unkDetail.ok, true);
  assert.equal(unkDetail.time.tick, null);
  assert.equal(unkDetail.time.status, 'unknown');
  assert.deepEqual(unkDetail.visibility.knowers, []);
  assert.equal(unkDetail.visibility.knowersRecorded, false);
  assert.ok(unkDetail.unknowns.some((u) => u.reason === 'OCCURRENCE_TICK_UNKNOWN'));
  assert.ok(unkDetail.unknowns.some((u) => u.reason === 'WITNESSES_UNRECORDED'));
  assert.equal(unkDetail.causal.status, 'not_tracked_for_source_kind');

  // Actor detail filters timeline strictly by observer visibility.
  const dilucActorAuthor = resolveAtlasDetail(src, { kind: 'actor', id: 'diluc', observer: 'author' });
  assert.equal(dilucActorAuthor.ok, true);
  assert.equal(dilucActorAuthor.actorTimelines[0].eventCount, 1);
  const dilucActorPlayer = resolveAtlasDetail(src, { kind: 'actor', id: 'diluc', observer: 'player' });
  assert.equal(dilucActorPlayer.ok, true);
  assert.equal(dilucActorPlayer.actorTimelines[0].eventCount, 0);
  assert.ok(dilucActorPlayer.unknowns.some((u) => u.reason === 'NO_VISIBLE_EVENTS'));

  // Negative controls: invalid selection, missing item, foreign scope.
  assert.equal(resolveAtlasDetail(src, { kind: 'bogus', id: 'x' }).code, 'INVALID_DETAIL_SELECTION');
  assert.equal(resolveAtlasDetail(src, { kind: 'event', id: 'does_not_exist' }).code, 'DETAIL_NOT_FOUND');
  assert.equal(resolveAtlasDetail(src, { kind: 'event', id: 'f_pub', projectId: 'other' }).code, 'PROJECT_SCOPE_MISMATCH');
  assert.equal(resolveAtlasDetail(src, { kind: 'event', id: 'f_pub', preset: 'dsmp_s2' }).code, 'PRESET_SCOPE_MISMATCH');
});

test('terra_atlas: gamelet event privacy, publicText summary, and directorHref gating', () => {
  const base = makeSources();
  const src = {
    ...base,
    gameletEvents: [
      {
        id: 'ev_pub_ok',
        version: 1,
        title: '公开集市',
        summary: '内部摘要不应覆盖公开正文',
        publicText: '获准公开的正文',
        visibility: 'public',
        canSave: true,
        actorId: 'jean',
        sceneId: 'plaza',
        tick: 2,
      },
      {
        id: 'ev_pub_nosave',
        version: 1,
        title: '公开但不可另存',
        summary: '内部摘要',
        publicText: '公开正文',
        visibility: 'public',
        canSave: false,
        actorId: 'jean',
        sceneId: 'plaza',
        tick: 3,
      },
      {
        id: 'ev_priv',
        version: 1,
        title: '私密密谈',
        summary: '私密摘要绝不外泄',
        publicText: '伪造公开文本不应生效',
        visibility: 'witness-only',
        canSave: true,
        actorId: 'diluc',
        sceneId: 'tavern',
        tick: 4,
      },
    ],
  };

  // Author view: public uses publicText (not summary), private shows summary, only public+canSave gets directorHref.
  const authorSnap = resolveAtlasSnapshot(src, { observer: 'author' });
  const aPubOk = authorSnap.events.find((e) => e.id === 'gamelet:ev_pub_ok');
  const aPubNoSave = authorSnap.events.find((e) => e.id === 'gamelet:ev_pub_nosave');
  const aPriv = authorSnap.events.find((e) => e.id === 'gamelet:ev_priv');
  assert.equal(aPubOk.summary, '获准公开的正文');
  assert.ok(aPubOk.links.directorHref.includes('/director?'));
  assert.equal(aPubNoSave.summary, '公开正文');
  assert.equal(aPubNoSave.links.directorHref, '');
  assert.equal(aPriv.summary, '私密摘要绝不外泄');
  assert.equal(aPriv.links.directorHref, '');

  // Public detail for player: preserves canonical nested returnTo inside directorHref.
  const pubDetailPlayer = resolveAtlasDetail(src, {
    kind: 'event',
    id: 'gamelet:ev_pub_ok',
    observer: 'player',
    sceneId: 'plaza',
  });
  assert.equal(pubDetailPlayer.ok, true);
  assert.equal(pubDetailPlayer.summary, '获准公开的正文');
  assert.ok(pubDetailPlayer.links.directorHref.includes(`returnTo=${encodeURIComponent(pubDetailPlayer.links.returnTo)}`));
  const parsedReturn = new URL(pubDetailPlayer.links.returnTo, 'http://localhost');
  assert.equal(parsedReturn.searchParams.get('selectedKind'), 'gamelet');
  assert.equal(parsedReturn.searchParams.get('selectedId'), 'ev_pub_ok');
  assert.equal(parsedReturn.searchParams.get('eventKey'), 'ev_pub_ok@1');

  // Entitled non-author actor viewing private detail: sees redacted summary and NO public directorHref even if canSave was forged true.
  const privDetailDiluc = resolveAtlasDetail(src, {
    kind: 'event',
    id: 'gamelet:ev_priv',
    observer: 'diluc',
  });
  assert.equal(privDetailDiluc.ok, true);
  assert.equal(privDetailDiluc.summary, '');
  assert.equal(privDetailDiluc.links.directorHref, '');
  assert.equal(JSON.stringify(privDetailDiluc).includes('私密摘要绝不外泄'), false);
  assert.equal(JSON.stringify(privDetailDiluc).includes('伪造公开文本'), false);

  // Unentitled player is blocked with 403.
  const privDetailPlayer = resolveAtlasDetail(src, {
    kind: 'event',
    id: 'gamelet:ev_priv',
    observer: 'player',
  });
  assert.equal(privDetailPlayer.ok, false);
  assert.equal(privDetailPlayer.status, 403);
  assert.equal(privDetailPlayer.code, 'DETAIL_FORBIDDEN');
});

test('terra_atlas HTTP detail: GET /api/terra-atlas/detail enforces scope, privacy, and read-only contract', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-atlas-detail-http-'));
  const server = createMondstadtRpgServer({ dataDir: dir });
  const { port } = await server.start(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const before = await fetch(`${base}/api/studio/state`).then((r) => r.json());
    const snap = await fetch(`${base}/api/terra-atlas/resolve?observer=author`).then((r) => r.json());
    assert.ok(snap.ok);
    const firstScene = snap.scenes[0];
    assert.ok(firstScene, 'at least one scene should exist in default studio');

    const sceneIdParam = encodeURIComponent(firstScene.id);
    const sceneRes = await fetch(
      `${base}/api/terra-atlas/detail?kind=scene&id=${sceneIdParam}&observer=player&sceneId=${sceneIdParam}`,
    );
    assert.equal(sceneRes.status, 200);
    const sceneDetail = await sceneRes.json();
    assert.equal(sceneDetail.ok, true);
    assert.equal(sceneDetail.schema, TERRA_ATLAS_DETAIL_SCHEMA);
    assert.equal(sceneDetail.readOnly, true);
    assert.ok(sceneDetail.unknowns.some((u) => u.reason === 'NO_GEOGRAPHIC_COORDINATES'));
    assert.ok(sceneDetail.links.returnTo.includes(`atlasScene=${encodeURIComponent(firstScene.id)}`));

    if (snap.actors[0]) {
      const actorRes = await fetch(`${base}/api/terra-atlas/detail?kind=actor&id=${encodeURIComponent(snap.actors[0].id)}&observer=author`);
      assert.equal(actorRes.status, 200);
      const actorDetail = await actorRes.json();
      assert.equal(actorDetail.ok, true);
      assert.equal(actorDetail.kind, 'actor');
      assert.ok(Array.isArray(actorDetail.actorTimelines));
    }

    const privateStoryFact = snap.events.find((e) => e.sourceKind === 'story_fact' && e.visibility !== 'public');
    if (privateStoryFact) {
      const privId = encodeURIComponent(privateStoryFact.id);
      const denyRes = await fetch(`${base}/api/terra-atlas/detail?kind=event&id=${privId}&observer=player`);
      assert.equal(denyRes.status, 403);
      const denyBody = await denyRes.json();
      assert.equal(denyBody.code, 'DETAIL_FORBIDDEN');
    }

    const badKind = await fetch(`${base}/api/terra-atlas/detail?kind=invalid&id=foo`);
    assert.equal(badKind.status, 400);

    const notFound = await fetch(`${base}/api/terra-atlas/detail?kind=event&id=nonexistent_id_xyz`);
    assert.equal(notFound.status, 404);

    const foreignScope = await fetch(
      `${base}/api/terra-atlas/detail?kind=scene&id=${sceneIdParam}&projectId=foreign_proj`,
    );
    assert.equal(foreignScope.status, 409);

    const postReject = await fetch(`${base}/api/terra-atlas/detail`, { method: 'POST' });
    assert.equal(postReject.status, 405);

    const after = await fetch(`${base}/api/studio/state`).then((r) => r.json());
    assert.equal(after.studioRev, before.studioRev);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
